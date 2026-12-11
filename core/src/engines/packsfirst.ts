/**
 * "When I ask to download a series, look for packs first" (the owner, Dec 4: "Download all missing" on an old sitcom of
 * eleven seasons, about 250 episodes missing; the shows engine grabbed about a hundred single-episode torrents, many with
 * no seeds, and the season-pack swap, every 3 hours and only for STUCK seasons, came far too late).
 *
 * The order, in the "Download all missing" job (engines/bringfrom.ts), after what a download already here can bring:
 *  1. a whole-show pack (engines/seriespacks.ts: public sites only, its own category, only the missing episodes' files),
 *     when it pays: the whole show was asked and at least two fully aired seasons are mostly missing (`showPackPays`);
 *  2. else, for each fully aired, mostly-missing season with nothing of it on its way, a season pack right away (the
 *     shows engine's own season search results, the swap's choice `packChoice`);
 *  3. else the season's search, and an episode search for the few scattered ones.
 * This file holds the rules and the words; the job's steps are in bringfrom.ts.
 */
import { names } from '../sites/index.ts';
import { isAv1 } from './av1name.ts';
import { aboutShow, packIsSd, type Mode, type PackResult } from './seriespacks.ts';

/** A season "mostly missing": more than half of its episodes have no file, and at least this many. */
export const MOSTLY_MIN = 3;
/** A whole-show pack pays when at least this many fully aired seasons are mostly missing. */
export const SHOW_PACK_SEASONS = 2;
/** A pack with fewer seeders than this is not well seeded (the season-pack swap's own floor). */
export const MIN_SEEDS = 5;
/** The public sites asked this many times without an answer: no whole-show pack (season by season instead). */
export const SITE_TRIES = 3;

type Ep = { id: number; seasonNumber: number; episodeNumber: number; episodeFileId?: number; hasFile?: boolean; airDateUtc?: string | null };
const aired = (x: Ep, now: number) => !!x.airDateUtc && Date.parse(x.airDateUtc) <= now;
const noFile = (x: Ep) => !x.episodeFileId && !x.hasFile;

/**
 * The fully aired seasons (a day ago at least, as the swap's `seasonAired`) that are mostly missing, `left` out of the
 * count (episodes being brought from a download already here): more than half of the season, `MOSTLY_MIN` at least.
 */
export function mostlyMissing(eps: Ep[], left: Set<number>, now: number, only?: number | null): number[] {
  const seasons = [...new Set(eps.filter((x) => x.seasonNumber > 0 && (only == null || x.seasonNumber === only)).map((x) => x.seasonNumber))].sort((a, b) => a - b);
  return seasons.filter((s) => {
    const all = eps.filter((x) => x.seasonNumber === s);
    if (!all.every((x) => !!x.airDateUtc && Date.parse(x.airDateUtc) < now - 86_400_000)) return false;
    const missing = all.filter((x) => noFile(x) && aired(x, now) && !left.has(x.id)).length;
    return missing >= MOSTLY_MIN && missing * 2 > all.length;
  });
}

/** The seasons that make a whole-show pack worth it (none: it does not pay). */
export function showPackPays(eps: Ep[], left: Set<number>, now: number): number[] {
  const s = mostlyMissing(eps, left, now);
  return s.length >= SHOW_PACK_SEASONS ? s : [];
}

/** The resolution a release's name says (0: not said). */
export function nameResolution(title: string): number {
  const t = title.replace(/[._]/g, ' ');
  if (/\b(2160p|4k|uhd)\b/i.test(t)) return 2160;
  if (/\b1080[pi]\b/i.test(t)) return 1080;
  if (/\b720p\b/i.test(t)) return 720;
  if (/\b(480p|576p)\b/i.test(t) || packIsSd(title)) return 480;
  return 0;
}

export type ShowPackRefusal = 'other' | 'seeds' | 'seasons' | 'quality' | 'sd' | 'av1';
export const REFUSAL_WORDS: Record<ShowPackRefusal, string> = {
  other: 'about another show',
  seeds: 'too few seeds',
  seasons: 'fewer than two of the missing seasons',
  quality: 'a quality the show does not take (or not said)',
  sd: 'SD while HD is wanted',
  av1: 'AV1, which a TV here does not play',
};

/** The seasons of `wanted` a pack holds. */
export const coveredBy = (seasons: PackResult['seasons'], wanted: number[]) => wanted.filter((s) => seasons === 'all' || (s >= seasons.from && s <= seasons.to));

/**
 * The whole-show pack to take, from the public sites' packs: about this show (its name first, no other year in it), well
 * seeded, holding two of the mostly-missing seasons at least, a resolution its name says and the show's profile
 * takes, never standard definition while HD is wanted (`sdOk`: the show's library files are all SD, so only SD exists
 * for it, or its profile takes nothing else), never AV1 while a TV here does not play it. The quality the profile ranks
 * highest first (Dec 9, `qualityRank`), then the most of the wanted seasons, then the seeds. Each refusal is counted for the log, the report and State now.
 */
export function chooseShowPack(results: PackResult[], o: { show: string; year?: number | null; seasons: number[]; allowed: number[]; sdOk: boolean; notAv1: boolean; rank?: number[] }): { pack: PackResult | null; checked: number; refused: Partial<Record<ShowPackRefusal, number>> } {
  const refused: Partial<Record<ShowPackRefusal, number>> = {};
  const no = (why: ShowPackRefusal) => ((refused[why] = (refused[why] ?? 0) + 1), false);
  const hd = o.allowed.some((r) => r >= 720);
  const ok = results.filter((r) => {
    // Asked again here, whatever found it: an automatic pick never takes a namesake.
    if (!aboutShow(r.title, o.show, o.year)) return no('other');
    if ((r.seeders ?? 0) < MIN_SEEDS) return no('seeds');
    if (coveredBy(r.seasons, o.seasons).length < SHOW_PACK_SEASONS) return no('seasons');
    if (o.notAv1 && isAv1(r.title)) return no('av1');
    const res = nameResolution(r.title);
    if (!res) return no('quality');
    if (res <= 576) return o.sdOk || !hd ? true : no('sd');
    return o.allowed.includes(res) ? true : no('quality');
  });
  const q = qualityRank(o.rank);
  ok.sort((a, b) => q(b.title) - q(a.title) || coveredBy(b.seasons, o.seasons).length - coveredBy(a.seasons, o.seasons).length || (b.seeders ?? 0) - (a.seeders ?? 0));
  return { pack: ok[0] ?? null, checked: results.length, refused };
}

/**
 * How good a pack's quality is for the show, from its name: the place of its resolution in the profile's own order
 * (`rank`: the resolutions the profile takes, best first), or, with no order given, the resolution itself. The owner,
 * Dec 9: "take the final quality from the start" - a pack of a lower quality is upgraded by the shows engine hours later,
 * which is two downloads and, on the private site, two seeding duties for one season. So the quality is asked first,
 * among the packs that already passed every other test (their seeds too), and only then how many seasons and seeds.
 */
export function qualityRank(rank?: number[]): (title: string) => number {
  return (title) => {
    const res = nameResolution(title);
    const at = rank?.indexOf(res) ?? -1;
    return rank?.length ? (at < 0 ? -1 : rank.length - at) : res;
  };
}

/** "8 checked: 5 too few seeds, 3 AV1, …" */
export function refusedWords(checked: number, refused: Partial<Record<ShowPackRefusal, number>>): string {
  const parts = (Object.keys(REFUSAL_WORDS) as ShowPackRefusal[]).filter((k) => refused[k]).map((k) => `${refused[k]} ${REFUSAL_WORDS[k]}`);
  return checked ? `${checked} checked: ${parts.join(', ')}` : 'none found on the public sites';
}

/** A release of the private site's own search (the site's hand pick its hit). */
export type PrivateHit = { id: number; name: string; size: number; seeders: number; free: boolean };
export type FreeRefusal = ShowPackRefusal | 'notFree' | 'haveAll';
const FREE_WORDS: Record<FreeRefusal, string> = { ...REFUSAL_WORDS, notFree: 'not freeleech', haveAll: 'nothing of it missing', seasons: 'not one of the missing seasons' };

/**
 * The private site's freeleech packs to take first (the owner, 7 Dec 2026: "if there are whole-series or whole-season packs
 * on the private site that are freeleech, prioritise them"), from its own search of the show; only this show (`about`: the show
 * page's `matchTitle`, the namesake and year rule). Only freeleech, well enough seeded (`minSeeds`, the site's), a resolution the show takes (not
 * SD while HD is wanted, not AV1 while a TV here does not play it), and not one whose seasons miss nothing (`haveAll`).
 * A whole-series pack (`packCovers`: a range or "complete") holding two of the mostly-missing seasons at least, when the
 * whole show was asked; else, for each mostly-missing season, the best single-season pack. The quality the profile ranks
 * highest first (Dec 9, `qualityRank`), then the most seasons, then the seeds.
 */
export function chooseFreePacks(
  hits: PrivateHit[],
  o: { seasons: number[]; whole: boolean; allowed: number[]; sdOk: boolean; notAv1: boolean; rank?: number[]; covers: (name: string) => number[] | 'all' | null; haveAll: (name: string) => boolean; about: (name: string) => boolean; minSeeds: number },
): { whole: PrivateHit | null; wholeOthers: PrivateHit[]; perSeason: { season: number; hit: PrivateHit; others: PrivateHit[] }[]; checked: number; refused: Partial<Record<FreeRefusal, number>> } {
  const refused: Partial<Record<FreeRefusal, number>> = {};
  const no = (why: FreeRefusal) => ((refused[why] = (refused[why] ?? 0) + 1), false);
  const hd = o.allowed.some((r) => r >= 720);
  const of = (h: PrivateHit) => {
    const c = o.covers(h.name);
    return c === 'all' ? o.seasons : (c ?? []).filter((s) => o.seasons.includes(s));
  };
  const ok = hits.filter((h) => {
    // Asked again here, whatever the search left: an automatic pick never takes a namesake.
    if (!o.about(h.name)) return no('other');
    if (!h.free) return no('notFree');
    if ((h.seeders ?? 0) < o.minSeeds) return no('seeds');
    if (!of(h).length) return no('seasons');
    if (o.haveAll(h.name)) return no('haveAll');
    if (o.notAv1 && isAv1(h.name)) return no('av1');
    const res = nameResolution(h.name);
    if (!res) return no('quality');
    if (res <= 576) return o.sdOk || !hd ? true : no('sd');
    return o.allowed.includes(res) ? true : no('quality');
  });
  const q = qualityRank(o.rank);
  const rank = (a: PrivateHit, b: PrivateHit) => q(b.name) - q(a.name) || of(b).length - of(a).length || b.seeders - a.seeders;
  const multi = (h: PrivateHit) => {
    const c = o.covers(h.name);
    return c === 'all' || (c != null && c.length > 1);
  };
  // `others`, `wholeOthers`: the next good packs in the same order, for a take refused for room (`takeThatFits`).
  const wholes = o.whole ? [...ok].filter((h) => multi(h) && of(h).length >= SHOW_PACK_SEASONS).sort(rank) : [];
  const whole = wholes[0] ?? null;
  const perSeason = whole
    ? []
    : o.seasons.flatMap((s) => {
        const [best, ...others] = ok.filter((h) => !multi(h) && of(h).includes(s)).sort(rank);
        return best ? [{ season: s, hit: best, others }] : [];
      });
  return { whole, wholeOthers: wholes.slice(1), perSeason, checked: hits.length, refused };
}

/**
 * Take a pack; refused because the show's disk has too little room for it (`no_room_private`): the next good pack that
 * is smaller, in the order of choice (review, Dec 9: with the quality asked first the pick is often the biggest, and a
 * pack the old choice would have brought must not be lost to it). Returns the pack taken. Any other refusal, or none
 * fitting: the first refusal is thrown, as before.
 */
export async function takeThatFits(hit: PrivateHit, others: PrivateHit[], take: (h: PrivateHit) => Promise<void>): Promise<PrivateHit> {
  try {
    await take(hit);
    return hit;
  } catch (err) {
    if (!/no_room_private/.test(err instanceof Error ? err.message : String(err))) throw err;
    for (const o of others.filter((x) => x.size < hit.size)) {
      const ok = await take(o).then(() => true, () => false);
      if (ok) return o;
    }
    throw err;
  }
}

/** "6 checked: 3 not freeleech, 1 too few seeds, …" */
export function freeRefusedWords(checked: number, refused: Partial<Record<FreeRefusal, number>>): string {
  const parts = (Object.keys(FREE_WORDS) as FreeRefusal[]).filter((k) => refused[k]).map((k) => `${refused[k]} ${FREE_WORDS[k]}`);
  return checked ? `${checked} checked: ${parts.join(', ')}` : 'none found on the private site';
}

/** A private site's search and take, as the server wires them (the site's `freePacks`); absent (not connected): not asked. */
export type FreePackAsk = {
  /** The site's own search of the show, its namesakes left out; throws when the site did not answer. */
  search: (show: string, year?: number | null) => Promise<PrivateHit[]>;
  /** The site's hand pick for "only the missing episodes" (room on the show's disk, the pause, the site's own limits: its own refusals). */
  take: (hit: PrivateHit, seriesId: number, show: string) => Promise<void>;
  /** A refusal of its take, of the site's own, after which the next pack would fare no better (a limit of the site that is used up). */
  lasting?: RegExp;
  /** Its swarms are small, but never a dead one: at least this many seeders. Not given: the strictest installed site's. */
  minSeeds?: number;
  /** A release name is about this show, by the site's own naming rules (namesakes, year). Not given: any installed site's. */
  about?: (name: string, show: string, year?: number) => boolean;
};

/** A job's freeleech step as stored, under the name the installed site gives it (`names().freeStep`, sites/index.ts). */
export const freeNoteOf = (j: object): FreePackNote | undefined => (j as Record<string, FreePackNote | undefined>)[names().freeStep];
/** The same step, to be saved on its job. */
export const freeNoteSaved = (note: FreePackNote): Record<string, FreePackNote> => ({ [names().freeStep]: note });

/** A job's freeleech step (`freeNoteOf`): looking → taking (saved before each take) → taken / none / skipped. */
export type FreePackNote = { at: number; state: 'looking' | 'taking' | 'taken' | 'none' | 'skipped'; why?: string; title?: string; taken?: string[] };

/** The whole-show pack's search and take, as the server wires them (seriespacks.ts); absent: no whole-show pack. */
export type ShowPackAsk = {
  /** Throws when the public sites did not answer (rule 6: not "no pack"). */
  search: (show: string, o: { year?: number | null; seriesId: number; season: number }) => Promise<PackResult[]>;
  take: (r: PackResult, seriesId: number, show: string, mode: Mode) => Promise<void>;
};

/** A job's whole-show pack decision, saved on it (`BringSearch.showPack`). */
export type ShowPackNote = {
  at: number;
  /** looking (asked of the sites) → taking (saved before the take) → taken; or none / skipped, with why. */
  state: 'looking' | 'taking' | 'taken' | 'none' | 'skipped';
  why?: string;
  tries?: number;
  title?: string;
  guid?: string;
  seeders?: number | null;
  seasons?: PackResult['seasons'];
  /** The missing episodes it brings (not followed, never searched while it comes). */
  eps?: number[];
  /** How its wait ended: its job gone (imported, cancelled), kept (episodes left out), or too long. */
  ended?: 'gone' | 'kept' | 'late';
};
/** A job's season packs tried right away (`BringSearch.seasonPacks`). */
/** `covered`: a pack of the show already followed brings that season (`title`), so no season pack is taken beside it. */
export type SeasonPackNote = { season: number; state: 'taken' | 'none' | 'queued' | 'silent' | 'covered'; title?: string; seeders?: number; why?: string };

/** The decisions in a line of the report. */
export function packsWords(j: { showPack?: ShowPackNote; seasonPacks?: SeasonPackNote[] }): string {
  const out: string[] = [];
  const f = freeNoteOf(j);
  if (f) out.push(`freeleech on the private site: ${f.state}${f.taken?.length ? ` ${f.taken.join(', ')}` : f.title ? ` ${f.title}` : ''}${f.why ? ` (${f.why})` : ''}`);
  const p = j.showPack;
  if (p) out.push(`whole show: ${p.state}${p.title ? ` ${p.title}` : ''}${p.seeders != null && p.title ? ` (${p.seeders} seeds)` : ''}${p.eps ? `, ${p.eps.length} episode(s) from it` : ''}${p.why ? ` (${p.why})` : ''}${p.ended ? `, ended ${p.ended}` : ''}`);
  if (j.seasonPacks?.length) out.push(`season packs: ${j.seasonPacks.map((x) => `S${String(x.season).padStart(2, '0')} ${x.state}${x.state === 'taken' ? ` (${x.seeders} seeds)` : ''}`).join(', ')}`);
  return out.join(' · ');
}

/** The report's lines: each "Download all missing" job of the week with a pack decision, and the season packs' why. */
export function packsFirstReport(get: <T>(key: string) => T | null): string {
  type J = { seriesId: number; season: number | null; at: number; phase: string; pack?: string; showPack?: ShowPackNote; seasonPacks?: SeasonPackNote[] };
  const all = (get<J[]>('bring.searches') ?? []).filter((j) => !j.pack && (j.showPack || j.seasonPacks?.length || freeNoteOf(j))).sort((a, b) => b.at - a.at);
  if (!all.length) return 'none in 7 days';
  return all
    .map((j) => [`${new Date(j.at).toISOString().slice(0, 16)}Z show ${j.seriesId}${j.season != null ? ` S${String(j.season).padStart(2, '0')}` : ''} (${j.phase}): ${packsWords(j)}`, ...(j.seasonPacks ?? []).filter((x) => x.why || x.title).map((x) => `  S${String(x.season).padStart(2, '0')} ${x.state}: ${x.title ?? x.why}`)].join('\n'))
    .join('\n');
}

/** State now: the last decision; `!!` for a pack step stuck (it waits on the sites a few minutes at most). */
const STUCK_MS = 30 * 60_000;
export function packsFirstLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  type J = { seriesId: number; at: number; phase: string; phaseAt: number; stepAt?: number; pack?: string; showPack?: ShowPackNote; seasonPacks?: SeasonPackNote[] };
  const all = (get<J[]>('bring.searches') ?? []).filter((j) => !j.pack);
  const broken = all.filter((j) => j.phase === 'packs' && now - Math.max(j.phaseAt, j.stepAt ?? 0) > STUCK_MS).map((j) => `show ${j.seriesId}: still looking for packs since ${new Date(j.phaseAt).toISOString()}`);
  const last = all.filter((j) => j.showPack || j.seasonPacks?.length || freeNoteOf(j)).sort((a, b) => b.at - a.at)[0];
  return { machine: 'Packs first (whole show, then season by season)', state: last ? `show ${last.seriesId}: ${packsWords(last)}` : 'no decision in 7 d', ...(last ? { since: new Date(last.showPack?.at ?? freeNoteOf(last)?.at ?? last.at).toISOString() } : {}), broken };
}
