import type { Episode } from './manualimport.ts';
import { importedNames, sizeIndex, type ImportRecord, type TorrentAsk } from './placebytitle.ts';
import { readFile, type EpisodeFile, type LibEpisode } from './shiftedseasons.ts';
import { compareNumbering, sameTitle, type PlexShow, type PlexShowAsk } from './numbering.ts';

/**
 * "Check every episode" (Nov 29, the owner: "afterwards check that every episode is correct", and "how will I know every
 * other show is right too"). Read-only. For every episode with a file, three answers are put side by side:
 *   (a) the shows engine's episode at that number, and its title;
 *   (b) Plex's episode at that number, in Plex's CURRENT order, and its title (and where Plex shows this file, by size);
 *   (c) what the file holds, by the strongest evidence there is (engines/shiftedseasons.ts `readFile`: its scene name, the
 *       file it was imported from, its import records, the size of a torrent file still in the download program, its
 *       library path when that names another episode). None: "cannot tell".
 * Each episode is `right` (all agree), `wrong` (the file holds another story), `plex` (Plex shows another title there, or
 * this file elsewhere, or not at all) or `unknown` (nothing tells what the file holds). Plex not asked or not answering:
 * (b) is left out and said so; a season whose Plex titles match none of the engine's (another language) is compared by
 * where Plex shows each file only.
 *
 * Run from the show's page, by the report for the shows changed in the last 30 days, and by a slow sweep over every show
 * (`sweepTick`): a few shows per round, only while nobody watches and the engines are ready, each show again after 7 days
 * or once it changed. Results are kept per show with the time they were checked (`CHECK_KEY`).
 */

export const CHECK_KEY = 'library.episodeCheck';
/** A show is checked again after this long, or sooner once it changed. */
export const RECHECK_MS = 7 * 86_400_000;
/** The sweep's round: this many shows, every `SWEEP_EVERY_MS` (150 shows: about 4 hours of rounds while nobody watches). */
export const SWEEP_SHOWS = 3;
export const SWEEP_EVERY_MS = 5 * 60_000;
/** One show's reads, all of them, within this. */
export const SHOW_MS = 40_000;

export type Get = <T>(path: string, timeoutMs?: number) => Promise<T>;
export type EpisodeState = 'right' | 'wrong' | 'plex' | 'unknown';
export interface EpisodeVerdict {
  season: number;
  number: number;
  title: string;
  state: EpisodeState;
  /** `wrong`: the title(s) the file holds. */
  holds?: string;
  /** `plex`: the title Plex shows there (or where it shows this file); null when Plex does not show the file at all. */
  plexTitle?: string | null;
  /**
   * `unknown` with `plexTitle`: Plex names this one episode otherwise while the episodes beside it are named alike in
   * both, so most likely the two sources only name it differently: a quiet note, not "shown otherwise" (1 December 2026).
   */
  named?: true;
  /** What told what the file holds (a name, or "size of <torrent file>"). */
  evidence?: string;
}
export interface SeasonCheck {
  season: number;
  right: number;
  wrong: number;
  plex: number;
  unknown: number;
  /** Every episode not right. */
  items: EpisodeVerdict[];
}
export interface ShowCheck {
  seriesId: number;
  show: string;
  at: number;
  /** Plex's part: read, show not in Plex, not answering, or not set up. */
  plex: 'read' | 'notInPlex' | 'notKnown' | 'off';
  seasons: SeasonCheck[];
  /** The engine's own count when checked (`episodeFileCount:sizeOnDisk`): another count later is a change. */
  sig?: string;
}

const within = <T,>(p: Promise<T>, ms: number): Promise<T | 'late'> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), Math.max(1, ms))));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

/** Small words two sources write differently ("a" for "the"): left out when the rest of the title matches. */
const SMALL = new Set(['a', 'an', 'the', 'of']);
/** Letters or digits only (after accents are taken off); `*` and `-` stand for censored letters inside a word. */
const WORD = /[\p{L}\p{N}]+(?:[*-]+[\p{L}\p{N}]+)*[*]*/gu;
/** A title's words: accents off (NFKD), lower case, apostrophes joined ("don't" = "dont"), quotes and punctuation gone. */
function looseWords(t: string, hyphenSplits: boolean): string[] {
  let x = t.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/['\u2018\u2019`\u00b4]/g, '');
  if (hyphenSplits) x = x.replace(/-/g, ' ');
  return x.match(WORD) ?? [];
}
/** One word against another: equal, or one's `*`/`-` runs taken as up to that many letters plus one (a censored word). */
function sameWord(a: string, b: string): boolean {
  if (a === b || a.replace(/-/g, '') === b.replace(/-/g, '')) return true;
  const as = (p: string, w: string) => /[*-]/.test(p) && new RegExp(`^${p.replace(/[*-]+/g, (r) => `[\\p{L}\\p{N}]{0,${r.length + 1}}`)}$`, 'u').test(w);
  return as(a, b) || as(b, a);
}
const sameWords = (x: string[], y: string[]) => x.length === y.length && x.every((w, i) => sameWord(w, y[i]));
/**
 * Plex's title of an episode against the engine's, for "Plex shows otherwise" only (Nov 29, the owner's report: the same
 * title written another way was said to differ). Equal strings, `sameTitle` (numbering.ts), or the same words once
 * accents, case, quotes and punctuation are left out, a censored word ("F-ck", "Sh*t") is taken as the word, and the
 * small words (a, an, the, of) are left out when anything else is left. Never used for "wrong" (what the file holds).
 */
export function samePlexTitle(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.trim() === b.trim()) return true;
  // "Episode 2" is Plex's stand-in when it has no title: it says nothing either way (1 December 2026).
  if (PLACEHOLDER.test(a.trim()) || PLACEHOLDER.test(b.trim())) return true;
  if (sameTitle(a, b)) return true;
  if (sameTitleWords(a, b)) return true;
  // One letter spelled otherwise in a long word ("Impostor" / "Imposter", "Empathological" / "Empathalogical"): the same
  // title. Only here, for "Plex shows otherwise"; short words and numbers stay strict.
  if (nearWords(looseWords(a, true), looseWords(b, true))) return true;
  // A story in parts: "Name (1): Part title" from the shows engine, "Name - Part title (1)" from Plex (3 Dec 2026, the
  // owner's screen). The same part numbers, wherever written, and the same words in the same order.
  const partOf = (t: string) => ({ n: [...t.matchAll(/\((\d+)\)/g)].map((m) => m[1]).join(','), w: looseWords(t.replace(/\(\d+\)/g, ' '), true) });
  const pa = partOf(a);
  const pb = partOf(b);
  if (pa.n && pa.n === pb.n && pa.w.length > 0 && sameWords(pa.w, pb.w)) return true;
  // A small linking word swapped or left out ("Songs of Raisa" / "Songs for Raisa"), every other word the same.
  const big = (t: string) => looseWords(t, true).filter((w) => !LINKING.has(w));
  const x = big(a);
  const y = big(b);
  return x.length > 0 && x.length === y.length && x.every((w, i) => w === y[i]);
}
/** Small words two sources often write otherwise; for "Plex shows otherwise" only. */
const LINKING = new Set(['a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'at', 'and', 'with', 'from', 'by']);
const PLACEHOLDER = /^episode\s*\d+$/i;
/** The same words, at most one of them off by one letter (one letter changed, added or left out), in a word of six letters or more with no digit. */
function nearWords(x: string[], y: string[]): boolean {
  if (!x.length || x.length !== y.length) return false;
  let off = 0;
  for (let i = 0; i < x.length; i++) {
    if (x[i] === y[i]) continue;
    if (++off > 1 || /\d/.test(x[i] + y[i]) || Math.min(x[i].length, y[i].length) < 6 || !oneLetter(x[i], y[i])) return false;
  }
  return off === 1;
}
/** Whether two words differ by one letter changed, added or left out. */
function oneLetter(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/**
 * The same words once accents, case, quotes and punctuation are left out, a censored word taken as the word, and the
 * small words left out - and nothing more: no "one starts the other" (`sameTitle`). What a file's name is read by when
 * an episode is brought from a download (engines/placeseason.ts): "Homecoming" is not "Homecoming Day".
 */
export function sameTitleWords(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.trim() === b.trim()) return true;
  for (const split of [false, true]) {
    const x = looseWords(a, split);
    const y = looseWords(b, split);
    if (!x.length || !y.length) continue;
    if (sameWords(x, y)) return true;
    const xs = x.filter((w) => !SMALL.has(w));
    const ys = y.filter((w) => !SMALL.has(w));
    if (xs.length && ys.length && sameWords(xs, ys)) return true;
    // The same letters, a word written joined or apart ("QLess", "Q Less" for "Q-Less"; Nov 29, the owner's pack): all
    // of them, in order, the small words left out on both sides - never a part of the other.
    const joined = (ws: string[]) => ws.join('').replace(/[^\p{L}\p{N}]+/gu, '');
    if (xs.length && ys.length && joined(xs).length >= 4 && joined(xs) === joined(ys)) return true;
  }
  return false;
}

/** The verdict of each episode with a file (pure: the reads are given). */
export function checkEpisodes(eps: LibEpisode[], files: (EpisodeFile & { size?: number })[], importedAs: Map<number, string[]>, plex: PlexShow | null, sizes?: ReturnType<typeof sizeIndex> | null): SeasonCheck[] {
  const seasons = new Map<number, SeasonCheck>();
  const cmp = plex ? compareNumbering(eps, plex) : [];
  const title = (xs: Episode[]) => xs.map((e) => e.title ?? `E${e.episodeNumber}`).join(' + ');
  for (const f of files) {
    const at = eps.filter((e) => e.episodeFileId === f.id).sort((a, b) => a.episodeNumber - b.episodeNumber);
    if (!at.length || at[0].seasonNumber === 0) continue;
    const r = readFile(f, at, eps, importedAs, sizes);
    const told = r && r !== 'noTitle' ? r : null;
    for (const e of at) {
      const s = seasons.get(e.seasonNumber) ?? { season: e.seasonNumber, right: 0, wrong: 0, plex: 0, unknown: 0, items: [] };
      seasons.set(e.seasonNumber, s);
      const base = { season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? '' };
      const evidence = told ? (told.bySize ? `size of ${told.name}${told.byCount ? ' (counted in its pack: a two-part story as one)' : ''}` : told.name) : undefined;
      if (told && !told.holds.some((h) => h.id === e.id)) {
        s.wrong++;
        s.items.push({ ...base, state: 'wrong', holds: title(told.holds), evidence });
        continue;
      }
      if (plex) {
        const inPlex = plex.filter((p) => p.season === e.seasonNumber);
        const comparable = !!cmp.find((c) => c.season === e.seasonNumber)?.comparable;
        const holding = f.size ? inPlex.filter((p) => p.sizes.includes(f.size!)) : [];
        const here = inPlex.find((p) => p.index === e.episodeNumber);
        let plexSays: string | null | undefined;
        if (holding.length && !holding.some((p) => p.index === e.episodeNumber)) plexSays = holding.map((p) => p.title).join(' + ');
        else if (!holding.length && !here) plexSays = null; // Plex does not show the file at all
        else if (comparable && here && !samePlexTitle(here.title, e.title)) {
          // One title alone named otherwise, its neighbours alike in both and its Plex title none of theirs: a name, not a shift.
          const near = [e.episodeNumber - 1, e.episodeNumber + 1]
            .map((n) => ({ ours: eps.find((x) => x.seasonNumber === e.seasonNumber && x.episodeNumber === n), theirs: inPlex.find((p) => p.index === n) }))
            .filter((x) => x.ours && x.theirs);
          const lone = near.length > 0 && near.every((x) => samePlexTitle(x.theirs!.title, x.ours!.title) && !samePlexTitle(here.title, x.ours!.title));
          if (lone) {
            s.unknown++;
            s.items.push({ ...base, state: 'unknown', plexTitle: here.title, named: true });
            continue;
          }
          plexSays = here.title;
        }
        if (plexSays !== undefined) {
          s.plex++;
          s.items.push({ ...base, state: 'plex', plexTitle: plexSays, ...(evidence ? { evidence } : {}) });
          continue;
        }
      }
      if (told) s.right++;
      else {
        s.unknown++;
        s.items.push({ ...base, state: 'unknown' });
      }
    }
  }
  return [...seasons.values()].sort((a, b) => a.season - b.season);
}

/**
 * One show checked: the engine's episodes, files and import records, Plex's episodes in its current order, and (only
 * when a file is not told by its names) the sizes of the show's torrents' files. Null: the engine did not answer (rule
 * 6: nothing is said to be right).
 */
export async function checkShow(get: Get, plex: PlexShowAsk | null, seriesId: number, o: { torrents?: TorrentAsk | null; ms?: number; now?: () => number } = {}): Promise<ShowCheck | null> {
  const ms = o.ms ?? SHOW_MS;
  const now = o.now ?? Date.now;
  const from = now();
  const left = () => Math.max(1, ms - (now() - from));
  const [series, eps, files, history] = await Promise.all([
    get<{ title?: string; year?: number; tvdbId?: number; statistics?: { episodeFileCount?: number; sizeOnDisk?: number } }>(`/series/${seriesId}`, left()).catch(() => null),
    get<LibEpisode[]>(`/episode?seriesId=${seriesId}`, left()).catch(() => null),
    get<EpisodeFile[]>(`/episodefile?seriesId=${seriesId}`, left()).catch(() => null),
    get<ImportRecord[]>(`/history/series?seriesId=${seriesId}&eventType=3`, left()).catch(() => null),
  ]);
  if (!series || !Array.isArray(eps) || !Array.isArray(files)) return null;
  let p: PlexShow | null = null;
  let plexState: ShowCheck['plex'] = 'off';
  if (plex) {
    const a = await within(plex({ tvdbId: series.tvdbId ?? null, title: series.title ?? null, year: series.year ?? null }).catch(() => 'late' as const), left());
    plexState = a === 'late' ? 'notKnown' : a ? 'read' : 'notInPlex';
    p = a === 'late' ? null : a;
  }
  const importedAs = importedNames(history);
  let seasons = checkEpisodes(eps, files, importedAs, p);
  // Sizes only when something could not be told by names (the download program asked for this show alone, in time).
  if (o.torrents && series.title && seasons.some((s) => s.unknown) && left() > 1) {
    const tf = await within(o.torrents(series.title).catch(() => null), left());
    if (tf && tf !== 'late') seasons = checkEpisodes(eps, files, importedAs, p, sizeIndex(tf, eps));
  }
  return { seriesId, show: `${series.title ?? `show ${seriesId}`}${series.year ? ` (${series.year})` : ''}`, at: from, plex: plexState, seasons, sig: `${series.statistics?.episodeFileCount ?? ''}:${series.statistics?.sizeOnDisk ?? ''}` };
}

type Store = { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
/**
 * The report's part: the shows CineHarbor changed in the last 30 days (a numbering change, a season put in place) checked
 * again now, ~30 s at most, each kept (the show's page shows it), with the sizes of the show's torrents' files like any
 * other check. The lines to say: how many, and those not checked.
 */
export async function recheckChanged(st: Store, get: Get, plex: PlexShowAsk | null, torrents: TorrentAsk | null, o: { now?: () => number; totalMs?: number } = {}): Promise<string[]> {
  const now = o.now ?? Date.now;
  const since = now() - 30 * 86_400_000;
  const changed = [...new Set([...(st.get<{ seriesId: number; at: number }[]>('plex.showOrder') ?? []), ...(st.get<{ seriesId: number; at: number }[]>('library.seasonPlace') ?? [])].filter((r) => r.at > since).map((r) => r.seriesId))];
  const until = now() + (o.totalMs ?? 30_000);
  const out: string[] = changed.length ? [`Checked again now (changed by CineHarbor in 30 days): ${changed.length} show(s)`] : [];
  for (const id of changed) {
    if (now() > until) {
      out.push(`show ${id}: not checked again (time was up)`);
      continue;
    }
    const c = await checkShow(get, plex, id, { torrents, ms: Math.min(20_000, until - now()), now });
    if (c) keepCheck(st, c);
    else out.push(`show ${id}: not known (the shows engine did not answer)`);
  }
  return out;
}
/**
 * Each show's result under its own key (`library.episodeCheck.<id>`, review Nov 29: one growing map was written whole at
 * every show), and the list of the shows checked (`CHECK_KEY`).
 */
const showKey = (id: number | string) => `${CHECK_KEY}.${id}`;
const checkedIds = (get: <T>(k: string) => T | null) => get<number[]>(CHECK_KEY) ?? [];
export function checksOf(store: Pick<Store, 'get'>): Record<string, ShowCheck> {
  const get = <T,>(k: string) => store.get<T>(k);
  const out: Record<string, ShowCheck> = {};
  for (const id of checkedIds(get)) {
    const c = store.get<ShowCheck>(showKey(id));
    if (c) out[String(id)] = c;
  }
  return out;
}
export const checkOf = (store: Pick<Store, 'get'>, seriesId: number) => store.get<ShowCheck>(showKey(seriesId));
/** Keeps one show's result; the list re-read first (rule 3): only this show changes. */
export function keepCheck(store: Store, c: ShowCheck) {
  store.set(showKey(c.seriesId), c);
  const ids = checkedIds(<T,>(k: string) => store.get<T>(k));
  if (!ids.includes(c.seriesId)) store.set(CHECK_KEY, [...ids, c.seriesId]);
}
function forgetChecks(store: Store, gone: number[]) {
  for (const id of gone) store.set(showKey(id), null);
  store.set(CHECK_KEY, checkedIds(<T,>(k: string) => store.get<T>(k)).filter((x) => !gone.includes(x)));
}
const notAllRight = (s: SeasonCheck) => s.wrong + s.plex > 0;

/** Words for one episode not right, in plain English for the report. */
export function verdictWords(v: EpisodeVerdict): string {
  const ep = `S${String(v.season).padStart(2, '0')}E${String(v.number).padStart(2, '0')} "${v.title}"`;
  if (v.state === 'wrong') return `${ep}: wrong, holds "${v.holds}"${v.evidence ? ` (by ${v.evidence})` : ''}`;
  if (v.state === 'plex') return v.plexTitle == null ? `${ep}: Plex does not show this file` : `${ep}: Plex shows "${v.plexTitle}"`;
  return `${ep}: cannot tell`;
}
export function seasonSummary(s: SeasonCheck): string {
  return `S${String(s.season).padStart(2, '0')}: ${s.right} right, ${s.wrong} wrong, ${s.plex} Plex shows otherwise, ${s.unknown} cannot tell`;
}

/** The report's section: every season not all right, with its episodes; then the counts. Stored results only. */
export function checkReport(store: Pick<Store, 'get'>, now: number): string {
  const all = Object.values(checksOf(store)).sort((a, b) => a.show.localeCompare(b.show));
  if (!all.length) return 'none checked yet';
  const out: string[] = [checkCounts(all).text];
  for (const c of all) {
    const bad = c.seasons.filter(notAllRight);
    if (!bad.length) continue;
    out.push(`${c.show} (checked ${Math.round((now - c.at) / 3_600_000)} h ago${c.plex !== 'read' ? `; Plex: ${c.plex}` : ''}):`);
    for (const s of bad) {
      out.push(`  ${seasonSummary(s)}`);
      for (const v of s.items.filter((x) => x.state !== 'unknown').slice(0, 30)) out.push(`    ${verdictWords(v)}`);
    }
  }
  const unknown = all.flatMap((c) => c.seasons.filter((s) => !notAllRight(s) && s.unknown > 0).map((s) => `${c.show} S${String(s.season).padStart(2, '0')} (${s.unknown})`));
  if (unknown.length) out.push(`Cannot tell (no name or size says what the file holds): ${unknown.slice(0, 30).join(', ')}${unknown.length > 30 ? `, and ${unknown.length - 30} more` : ''}`);
  return out.join('\n');
}

function checkCounts(all: ShowCheck[]) {
  const seasons = all.flatMap((c) => c.seasons);
  const bad = seasons.filter(notAllRight).length;
  const unknown = seasons.filter((s) => !notAllRight(s) && s.unknown > 0).length;
  const right = seasons.length - bad - unknown;
  return { shows: all.length, right, bad, unknown, text: `Episodes checked: ${all.length} shows, ${right} seasons all right, ${bad} seasons with something not right, ${unknown} cannot tell` };
}

/** State now's line: a count of what the checks found; never `!!` (a finding about the library, not a machine's fault). */
export function checkLine(get: <T>(k: string) => T | null, now: number): { machine: string; state: string; detail?: string; broken: string[] } | null {
  const all = Object.values(checksOf({ get } as Pick<Store, 'get'>));
  if (!all.length) return null;
  const c = checkCounts(all);
  const oldest = Math.min(...all.map((x) => x.at));
  return { machine: 'Episodes checked', state: `${c.shows} shows, ${c.right} seasons all right, ${c.bad} seasons with something not right, ${c.unknown} cannot tell`, detail: `oldest check ${Math.round((now - oldest) / 86_400_000)} d ago (the sweep checks a few shows every ${SWEEP_EVERY_MS / 60_000} minutes while nobody watches)`, broken: [] };
}

/** The shows with something not right (the TV Shows list marks them). */
export const notRightShows = (store: Pick<Store, 'get'>): number[] => Object.values(checksOf(store)).filter((c) => c.seasons.some(notAllRight)).map((c) => c.seriesId);

export interface SweepDeps {
  get: Get;
  plex: PlexShowAsk | null;
  store: Store;
  torrents?: TorrentAsk | null;
  /** Why the sweep may not run now (somebody watching, the engines not ready…): null when it may. */
  busy: () => string | null;
  /** When each show last changed by CineHarbor's own hand (a numbering change, a season put in place). */
  changedAt?: (seriesId: number) => number | null;
  log: (m: string) => void;
  now?: () => number;
}
let sweeping = false;

/**
 * One round of the sweep: the shows due (never checked, checked over `RECHECK_MS` ago, changed since — by their count of
 * files, or by CineHarbor's own hand), oldest first, `SWEEP_SHOWS` of them, one after another. Read-only. Busy: nothing
 * this round. A show the engine did not answer for keeps its last result.
 */
export async function sweepTick(d: SweepDeps): Promise<number> {
  if (sweeping || d.busy()) return 0;
  sweeping = true;
  try {
    const now = d.now ?? Date.now;
    const series = await d.get<{ id: number; statistics?: { episodeFileCount?: number; sizeOnDisk?: number } }[]>('/series', 20_000).catch(() => null);
    if (!Array.isArray(series)) return 0;
    const kept = checksOf(d.store);
    const due = series
      .filter((s) => (s.statistics?.episodeFileCount ?? 0) > 0)
      .map((s) => {
        const c = kept[String(s.id)];
        const sig = `${s.statistics?.episodeFileCount ?? ''}:${s.statistics?.sizeOnDisk ?? ''}`;
        const changed = !!c && ((c.sig != null && c.sig !== sig) || (d.changedAt?.(s.id) ?? 0) > c.at);
        return { id: s.id, at: c?.at ?? 0, due: !c || changed || now() - c.at > RECHECK_MS };
      })
      .filter((x) => x.due)
      .sort((a, b) => a.at - b.at)
      .slice(0, SWEEP_SHOWS);
    let n = 0;
    for (const s of due) {
      if (d.busy()) break; // somebody started watching: the rest waits for a later round
      const c = await checkShow(d.get, d.plex, s.id, { torrents: d.torrents, now });
      if (c) {
        keepCheck(d.store, c);
        n++;
      }
    }
    // Shows no longer in the library are forgotten.
    const ids = new Set(series.map((s) => s.id));
    const gone = checkedIds(<T,>(k: string) => d.store.get<T>(k)).filter((x) => !ids.has(x));
    if (gone.length) forgetChecks(d.store, gone);
    return n;
  } finally {
    sweeping = false;
  }
}

/** For the tests: a new Core. */
export const forgetSweep = () => void (sweeping = false);
