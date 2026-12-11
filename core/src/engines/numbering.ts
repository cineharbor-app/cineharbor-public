import type { Episode } from './manualimport.ts';
import { matchByTitle, type PlexEpisode } from './placebytitle.ts';

/**
 * How Plex numbers a show's episodes against how the shows engine numbers them (Nov 29). The shows engine numbers by
 * TheTVDB (aired order) and renames every library file by that numbering; Plex's "Plex TV Series" agent numbers by
 * TheMovieDB unless the show's own "episode ordering" says otherwise. Where the two differ (a two-part pilot counted as
 * two episodes in one, one in the other), Plex shows files under the wrong episodes, and a season pack numbered like
 * TheMovieDB is imported shifted.
 *
 * One comparison for everybody (the report's "Seasons whose files may sit in the wrong episodes", the season's sheet, the
 * show's page and the report's own section here), so two of them can never say opposite things about one season:
 * - `compareNumbering`: Plex's episodes, by their TITLES, against the engine's at the same number. A season differs when
 *   a Plex title stands at another number in the engine. Titles from two sources are spelled a little differently
 *   ("If Wishes…" against "If Wishes Were Horses"): `sameTitle` is lenient, and a season most of whose titles match at no
 *   number at all (Plex in another language) is "not comparable", never "differs".
 * - `plexLook`: where Plex shows one library file (found by its size) against the title its name carries.
 */

export type Get = <T>(path: string, timeoutMs?: number) => Promise<T>;
/** Plex's numbering of a show; `ordering` is the show's own episode ordering ('' = the library's default, null = not read). */
export type PlexShow = PlexEpisode[] & { ordering?: string | null };
export type PlexShowAsk = (show: { tvdbId: number | null; title: string | null; year: number | null }) => Promise<PlexShow | null>;
/**
 * Plex's values for TheTVDB's aired order: how the shows engine numbers. Plex's current TV agent ("Plex Series") calls it
 * `tvdbAiring` (beside `tmdbAiring`, `tvdbDvd`, `tvdbAbsolute`); `aired` is the older value python-plexapi's docs still
 * name (Nov 29: the owner's Plex offered only the new values, and "Count them the same way" was refused as not offered).
 */
export const ENGINE_ORDERS = ['tvdbAiring', 'aired'] as const;
/** The value asked for when Plex lists no values: the current agent's. */
export const ENGINE_ORDER = 'tvdbAiring';
/** Plex counts like the shows engine with this ordering (either agent's name for it). */
export const isEngineOrder = (v: string | null | undefined): boolean => !!v && (ENGINE_ORDERS as readonly string[]).includes(v);

/** A title's words for comparing two sources: lower case, no part marks, no punctuation, no leading "the". */
export function titleWords(t: string): string {
  return ` ${t.toLowerCase().replace(/&/g, ' and ').replace(/\((\d)\)\s*$/, ' ').replace(/,?\s*part\s*\d\s*$/i, ' ').replace(/(\.\.\.|…)\s*$/, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '')} `.replace(/\s+/g, ' ');
}
const GENERIC = /^ (episode|chapter|part) ?\d* $/;
/** Two titles of one episode from two sources: the same words, or one the start of the other (at least 6 letters). */
export function sameTitle(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = titleWords(a);
  const y = titleWords(b);
  if (x.trim().length < 2 || y.trim().length < 2 || GENERIC.test(x) || GENERIC.test(y)) return false;
  if (x === y) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.replace(/ /g, '').length >= 6 && l.startsWith(s);
}

export type EngineEp = Episode & { airDateUtc?: string | null };
export interface SeasonNumbering {
  season: number;
  /** Episodes Plex has in the season, and episodes the engine counts there (those aired or with a file). */
  plex: number;
  engine: number;
  /** Plex titles found at another number in the engine. */
  moved: { index: number; title: string; engineAt: number }[];
  /** Plex titles found at the same number. */
  agree: number;
  /** Enough titles found at some number to tell (else Plex's titles are not the engine's: another language, other names). */
  comparable: boolean;
  differs: boolean;
}

/** Plex's numbering against the engine's, season by season (specials left out: numbered too loosely). */
export function compareNumbering(engine: EngineEp[], plex: PlexEpisode[], now = Date.now()): SeasonNumbering[] {
  const out: SeasonNumbering[] = [];
  for (const season of [...new Set(plex.map((p) => p.season))].filter((s) => s > 0).sort((a, b) => a - b)) {
    const inPlex = plex.filter((p) => p.season === season);
    const inEngine = engine.filter((e) => e.seasonNumber === season);
    const counted = inEngine.filter((e) => e.hasFile || (e.airDateUtc && Date.parse(e.airDateUtc) <= now)).length;
    // A title the engine has twice in the season tells nothing about a number.
    const once = (t: string) => inEngine.filter((e) => sameTitle(e.title, t)).length === 1;
    const moved: SeasonNumbering['moved'] = [];
    let agree = 0;
    for (const p of inPlex) {
      const here = inEngine.find((e) => e.episodeNumber === p.index);
      if (here && sameTitle(here.title, p.title)) {
        agree++;
        continue;
      }
      if (!once(p.title)) continue;
      const there = inEngine.find((e) => sameTitle(e.title, p.title));
      if (there && there.episodeNumber !== p.index) moved.push({ index: p.index, title: p.title, engineAt: there.episodeNumber });
    }
    const comparable = agree + moved.length >= Math.max(1, Math.ceil(inPlex.length / 2));
    out.push({ season, plex: inPlex.length, engine: counted, moved, agree, comparable, differs: comparable && moved.length > 0 });
  }
  return out;
}

/** Plex's numbering of the season is the engine's: every title Plex has there that can be found stands at the engine's number. */
export const sameNumbering = (s: SeasonNumbering | undefined) => !!s && s.comparable && !s.moved.length;

export type PlexLook = 'right' | 'asEngine' | 'other' | 'notFound';
/** One library file as the comparison reads it: the name that carries its title, its size, where the engine has it, what it holds. */
export type LookFile = { name: string; size: number | null; at: number[]; holds: { number: number; title: string }[] };

/**
 * Where Plex shows one file of a season (found by its size): `right` - under the title the file holds (by its name among
 * Plex's own titles, or Plex's title there being the engine's title of the episode it holds); else `asEngine` - at the
 * engine's number(s), under another title; `other` - elsewhere; `notFound` - no Plex episode has a file of its size.
 * Right comes first: a file Plex shows rightly is never called shifted (the report's contradiction of Nov 29).
 */
export function plexLook(f: LookFile, season: number, plex: PlexEpisode[]): PlexLook {
  const inPlex = plex.filter((p) => p.season === season);
  const holding = f.size == null ? [] : inPlex.filter((p) => p.sizes.includes(f.size!)).map((p) => p.index);
  if (!holding.length) return 'notFound';
  const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((n) => b.includes(n));
  const asEpisodes: Episode[] = inPlex.map((p) => ({ id: p.index, seasonNumber: season, episodeNumber: p.index, title: p.title }));
  const m = matchByTitle(f.name, asEpisodes);
  if (m.sure && sameSet(holding, m.episodes.map((e) => e.episodeNumber))) return 'right';
  const titleAt = (i: number) => inPlex.find((p) => p.index === i)?.title;
  const titled = holding.every((i) => f.holds.some((h) => sameTitle(titleAt(i), h.title)));
  if (f.holds.length && holding.length === f.holds.length && titled) return 'right';
  // A two-part story Plex counts as one episode: the file in that one, under the story's title.
  if (holding.length === 1 && f.holds.length > 1 && f.holds.every((h) => sameTitle(titleAt(holding[0]), h.title))) return 'right';
  if (f.at.length && sameSet(holding, f.at)) return 'asEngine';
  return 'other';
}

export type SeasonLook = 'right' | 'asEngine' | 'mixed' | 'notFound';
export function seasonLook(looks: PlexLook[]): SeasonLook {
  if (!looks.length || looks.every((l) => l === 'notFound')) return 'notFound';
  const found = looks.filter((l) => l !== 'notFound');
  if (found.every((l) => l === 'right')) return 'right';
  if (found.every((l) => l === 'asEngine')) return 'asEngine';
  return 'mixed';
}

/** The report's words for a season's look, the same in the report and the sheet's log. */
export function seasonLookWords(l: SeasonLook, total: number, found: number): string {
  if (l === 'notFound') return 'Plex shows: not known (its files are not found in Plex by size)';
  const part = found < total ? ` (${found} of ${total} found in Plex by size)` : '';
  if (l === 'right') return `Plex shows them right${part}; leave as is`;
  if (l === 'asEngine') return `Plex shows: shifted, as the shows engine${part}`;
  return `Plex shows: some right, some not${part}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The report's section and State now's count.

export const NUMBERING_KEY = 'library.plexNumbering';
export type NumberingKept = { at: number; differ: number; read: number; notInPlex: number; notComparable: number; showsLeft: number; notKnown: number; shows: { seriesId: number; seasons: number[] }[] };
type Series = { id: number; title?: string; sortTitle?: string; year?: number; tvdbId?: number; statistics?: { episodeFileCount?: number } };

const orderingWords = (o: string | null | undefined) =>
  o == null ? 'not read' : o === '' ? 'the library\'s default' : ({ aired: 'TheTVDB (aired), as the shows engine', tvdbAiring: 'TheTVDB (aired), as the shows engine', tmdbAiring: 'TheMovieDB (aired)', dvd: 'TheTVDB (DVD)', tvdbDvd: 'TheTVDB (DVD)', absolute: 'TheTVDB (absolute)', tvdbAbsolute: 'TheTVDB (absolute)' } as Record<string, string>)[o] ?? o;

/**
 * "Shows whose Plex numbering differs from the download program's": every show the engine has files of, found in Plex,
 * its seasons compared (`compareNumbering`). Read-only (GETs), a few shows at a time, all of it within `totalMs`; those
 * left are counted as not read. A show Plex or the engine did not answer for is "not known", never "the same".
 */
export async function numberingSection(get: Get, plex: PlexShowAsk | null, { now = () => Date.now(), totalMs = 25_000, callMs = 10_000, at = 4 } = {}): Promise<{ text: string; kept: NumberingKept | null }> {
  if (!plex) return { text: 'not asked (Plex not connected)', kept: null };
  const from = now();
  const left = () => totalMs - (now() - from);
  let series: Series[];
  try {
    series = await get<Series[]>('/series', Math.min(callMs, left()));
    if (!Array.isArray(series)) throw new Error('no list');
  } catch {
    return { text: 'not known (the shows engine did not answer)', kept: null };
  }
  const shows = series.filter((s) => (s.statistics?.episodeFileCount ?? 0) > 0).sort((a, b) => (a.sortTitle ?? a.title ?? '').localeCompare(b.sortTitle ?? b.title ?? ''));
  type R = { s: Series; name: string; state: 'read' | 'notInPlex' | 'notKnown'; seasons: SeasonNumbering[]; ordering?: string | null };
  const results: (R | null)[] = shows.map(() => null);
  const within = <T,>(p: Promise<T>): Promise<T | 'late'> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), Math.max(1, Math.min(callMs * 2, left())))));
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  };
  const readOne = async (s: Series): Promise<R> => {
    const name = `${s.title ?? `show ${s.id}`}${s.year ? ` (${s.year})` : ''}`;
    const [eps, p] = await Promise.all([
      get<EngineEp[]>(`/episode?seriesId=${s.id}`, Math.max(1, Math.min(callMs, left()))).catch(() => null),
      within(plex({ tvdbId: s.tvdbId ?? null, title: s.title ?? null, year: s.year ?? null }).catch(() => 'late' as const)),
    ]);
    if (!Array.isArray(eps) || p === 'late') return { s, name, state: 'notKnown', seasons: [] };
    if (!p) return { s, name, state: 'notInPlex', seasons: [] };
    return { s, name, state: 'read', seasons: compareNumbering(eps, p, now()), ordering: p.ordering };
  };
  let next = 0;
  let notRead = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, at) }, async () => {
      while (next < shows.length) {
        const i = next++;
        if (left() <= 0) {
          notRead++;
          continue;
        }
        results[i] = await readOne(shows[i]);
      }
    }),
  );
  const read = results.filter((r): r is R => r?.state === 'read');
  const differ = read.filter((r) => r.seasons.some((x) => x.differs));
  const notComparable = read.filter((r) => !r.seasons.some((x) => x.differs) && r.seasons.length > 0 && r.seasons.every((x) => !x.comparable));
  const notKnown = results.filter((r) => r?.state === 'notKnown');
  const notInPlex = results.filter((r) => r?.state === 'notInPlex');
  const partial = notRead > 0 || notKnown.length > 0;
  const out = [`Shows whose Plex numbering differs: ${partial ? 'at least ' : ''}${differ.length} (of ${read.length} shows read in Plex); not in Plex: ${notInPlex.length}; titles not comparable: ${notComparable.length}${notKnown.length ? `; not known: ${notKnown.length}` : ''}`];
  for (const r of differ) {
    const seasons = r.seasons.filter((x) => x.differs);
    out.push(`${r.name}: ${seasons.map((x) => `S${String(x.season).padStart(2, '0')} Plex ${x.plex} vs ${x.engine} (${x.moved.slice(0, 3).map((m) => `Plex E${m.index} "${m.title}" is E${m.engineAt}`).join(', ')}${x.moved.length > 3 ? ', …' : ''})`).join('; ')} — Plex ordering now: ${orderingWords(r.ordering)}`);
  }
  if (notKnown.length) out.push(`Not known (Plex or the shows engine did not answer): ${notKnown.slice(0, 15).map((r) => r!.name).join(', ')}${notKnown.length > 15 ? ', …' : ''}`);
  if (notComparable.length) out.push(`Titles not comparable (Plex's titles are not the engine's): ${notComparable.slice(0, 15).map((r) => r.name).join(', ')}${notComparable.length > 15 ? ', …' : ''}`);
  if (notRead) out.push(`not finished: ${notRead} shows not read (time was up)`);
  if (!differ.length && !partial) out.push('none: Plex numbers every show read as the shows engine does');
  return {
    text: out.join('\n'),
    kept: { at: from, differ: differ.length, read: read.length, notInPlex: notInPlex.length, notComparable: notComparable.length, showsLeft: notRead, notKnown: notKnown.length, shows: differ.map((r) => ({ seriesId: r.s.id, seasons: r.seasons.filter((x) => x.differs).map((x) => x.season) })) },
  };
}

/** State now's plain line, from the last report's count: a count, never a fault. */
export function numberingLine(k: NumberingKept | null | undefined): { machine: string; state: string; detail: string; broken: string[] } | null {
  if (!k) return null;
  const extra = [`not in Plex: ${k.notInPlex}`, `titles not comparable: ${k.notComparable}`, ...(k.showsLeft ? [`not read: ${k.showsLeft} shows`] : []), ...(k.notKnown ? [`not known: ${k.notKnown} shows`] : [])];
  return {
    machine: "Shows whose Plex numbering differs from the download program's",
    state: `${k.differ} (of ${k.read} read)`,
    detail: `${extra.join('; ')}; counted by the report at ${new Date(k.at).toISOString().slice(0, 16)}Z`,
    broken: [],
  };
}
