import type { Episode } from './manualimport.ts';
import { importedNames, matchByTitle, PLEX_ASK_MS, sizeIndex, titleBySize, type ImportRecord, type PlexAsk, type SizeIndex, type TorrentAsk } from './placebytitle.ts';
import { compareNumbering, isEngineOrder, plexLook, sameNumbering, seasonLook, seasonLookWords, type PlexShow } from './numbering.ts';

/**
 * For the report: the seasons whose files may sit in the wrong episodes (Nov 28). A season pack that counts a two-part
 * story as one was imported into the shows engine with every later file one episode early, and nobody saw it until the
 * owner looked. Here each library file is read by the TITLE its own names carry (its scene name, its original path, the
 * name it was imported under, and its path in the library), never by its number, with the matcher of "Put each file in
 * its own episode" (`matchByTitle`, engines/placebytitle.ts). A season is named when two or more of its files carry the
 * title of another episode (or one does, and another carries no single episode's title), with what Plex shows: Plex
 * may already show the files rightly, and then the season is best left as it is.
 *
 * A file none of whose names carries a title is told by its SIZE (Nov 28): the same bytes as exactly one title among the
 * files of the show's torrents still in the download program (a library file of a pack is a hard link to it). Asked only
 * for a show with a file not told by its names.
 *
 * The library's own path is evidence only when it names ANOTHER episode: renamed by the engine, it says only what the
 * engine already thinks. A season none of whose files can be told is counted as "could not tell", never as right.
 *
 * Read-only: GETs only, and Plex asked only for a show with a season named. Shows are read a few at a time, all of it
 * within ~25 s; those left are counted as not read. A read that failed is "not known", never "none". The counts are
 * kept (`SHIFTED_KEY`) for State now's plain line.
 */

export const SHIFTED_KEY = 'library.shiftedSeasons';
export type ShiftedKept = { at: number; flagged: number; read: number; couldNotTell: number; showsLeft: number; notKnown: number };
export type Get = <T>(path: string, timeoutMs?: number) => Promise<T>;

type Series = { id: number; title?: string; sortTitle?: string; year?: number; tvdbId?: number; statistics?: { episodeFileCount?: number } };
export type LibEpisode = Episode & { episodeFileId?: number };
export type EpisodeFile = { id: number; seasonNumber?: number; relativePath?: string; path?: string; originalFilePath?: string | null; size?: number; sceneName?: string | null };

const NOT_KNOWN = 'not known (the shows engine did not answer)';
const two = (n: number) => String(n).padStart(2, '0');
const base = (p: string | null | undefined) => (p ?? '').split('/').pop() ?? '';
const hasNumber = (n: string) => /(?:^|[^a-z0-9])s\d{1,2}[ ._-]?e\d{1,3}/i.test(n);

/** One file that carries another episode's title: where the library has it, and what its name says it is. */
type Other = { at: LibEpisode[]; holds: Episode[]; name: string; size: number | null };
export type SeasonRead = { season: number; files: number; told: number; other: Other[]; noTitle: number };
type ShowRead = { name: string; error?: true; seasons: SeasonRead[]; plex?: string };

/**
 * What a library file holds, by its names (then its size): `told` (the episodes, the name that says it, `bySize` when
 * the name is a torrent file's of the same size), `noTitle` (a numbered name, no single title), or nothing.
 */
export function readFile(f: EpisodeFile, at: LibEpisode[], eps: Episode[], importedAs: Map<number, string[]>, sizes?: SizeIndex | null): { holds: Episode[]; name: string; bySize?: true; byCount?: true } | 'noTitle' | null {
  const own = new Set(at.map((e) => e.id));
  const names = [f.sceneName ?? '', base(f.originalFilePath), ...(importedAs.get(f.id) ?? [])].filter(Boolean);
  for (const n of names) {
    const m = matchByTitle(n, eps);
    if (m.sure) return { holds: m.episodes, name: n };
  }
  const bySize = titleBySize(f.size, sizes, eps);
  if (bySize) return { ...bySize, bySize: true };
  const path = base(f.relativePath);
  const m = path ? matchByTitle(path, eps) : null;
  if (m?.sure && !m.episodes.some((e) => own.has(e.id))) return { holds: m.episodes, name: path };
  return names.some(hasNumber) ? 'noTitle' : null;
}

export function readShow(eps: LibEpisode[], files: EpisodeFile[], importedAs: Map<number, string[]>, sizes?: SizeIndex | null): SeasonRead[] {
  const seasons = new Map<number, SeasonRead>();
  for (const f of files) {
    const at = eps.filter((e) => e.episodeFileId === f.id).sort((a, b) => a.episodeNumber - b.episodeNumber);
    if (!at.length) continue; // a file no episode points to: nothing to say about its place
    const season = at[0].seasonNumber;
    if (season === 0) continue; // specials are numbered too loosely to tell
    const s = seasons.get(season) ?? { season, files: 0, told: 0, other: [], noTitle: 0 };
    seasons.set(season, s);
    s.files++;
    const r = readFile(f, at, eps, importedAs, sizes);
    if (r === 'noTitle') s.noTitle++;
    else if (r) {
      s.told++;
      // Another episode: none of the episodes it holds is one the library has it in. A joined file of a two-part story
      // kept in one of its parts is not a shift.
      if (!r.holds.some((h) => at.some((a) => a.id === h.id))) s.other.push({ at, holds: r.holds, name: r.name, size: f.size ?? null });
    }
  }
  return [...seasons.values()].sort((a, b) => a.season - b.season);
}

/**
 * The show read by its files' names, and again with the sizes of its torrents' files when a file is not told by its names
 * (the download program asked only then; not answered: the names' reading as it is).
 */
export async function readShowWithSizes(eps: LibEpisode[], files: EpisodeFile[], importedAs: Map<number, string[]>, show: string | null | undefined, torrents?: TorrentAsk | null): Promise<SeasonRead[]> {
  const first = readShow(eps, files, importedAs);
  if (!torrents || !show || first.every((s) => s.told === s.files)) return first;
  const tf = await torrents(show).catch(() => null);
  return tf ? readShow(eps, files, importedAs, sizeIndex(tf, eps)) : first;
}

export const flagged = (s: SeasonRead) => s.other.length >= 2 || (s.other.length >= 1 && s.other.length + s.noTitle >= 2);
const couldNotTell = (s: SeasonRead) => s.told === 0;

/**
 * What Plex shows of a season's misplaced files: the shared comparison (engines/numbering.ts `plexLook`), the same one the
 * season's sheet holds files back by, so the report and the sheet never say opposite things (Nov 29).
 */
function plexVerdict(season: SeasonRead, plex: PlexShow): string {
  const looks = season.other.map((o) => plexLook({ name: o.name, size: o.size, at: o.at.map((e) => e.episodeNumber), holds: o.holds.map((h) => ({ number: h.episodeNumber, title: h.title ?? '' })) }, season.season, plex));
  const l = seasonLook(looks);
  const words = seasonLookWords(l, looks.length, looks.filter((x) => x !== 'notFound').length);
  // Plex already right in an order other than the engine's: said, with what the owner can do.
  return l === 'right' && plex.ordering != null && !isEngineOrder(plex.ordering) ? `${words} (Plex counts this show otherwise than the shows engine: "Count them the same way" on the show's page, then put each file in its own episode)` : words;
}

function seasonLine(name: string, s: SeasonRead, plex: string): string {
  const ep = (e: Episode) => (e.seasonNumber === s.season ? `E${two(e.episodeNumber)}` : `S${two(e.seasonNumber)}E${two(e.episodeNumber)}`);
  const title = (xs: Episode[]) => {
    const t = xs[0]?.title ?? '';
    return xs.length > 1 ? t.replace(/\s*\(\d\)\s*$|,?\s*part\s*\d\s*$/i, '') : t;
  };
  const shown = s.other.slice(0, 5).map((o) => `${o.at.map(ep).join('+')} holds ${o.holds.map(ep).join('+')} · ${title(o.holds)}`);
  const n = s.other.length;
  return `${name} S${two(s.season)}: ${n} file${n === 1 ? ' holds' : 's hold'} another episode's title (${shown.join(', ')}${n > 5 ? ', …' : ''})${s.noTitle ? `; ${s.noTitle} carr${s.noTitle === 1 ? 'ies' : 'y'} no single episode's title` : ''} — ${plex}`;
}

export async function shiftedSeasonsSection(
  get: Get,
  plex: PlexAsk | null,
  { now = () => Date.now(), totalMs = 25_000, callMs = 10_000, plexMs = PLEX_ASK_MS, at = 4, torrents = null as TorrentAsk | null } = {},
): Promise<{ text: string; kept: ShiftedKept | null }> {
  const from = now();
  const left = () => totalMs - (now() - from);
  let series: Series[];
  try {
    series = await get<Series[]>('/series', Math.min(callMs, left()));
    if (!Array.isArray(series)) return { text: NOT_KNOWN, kept: null };
  } catch {
    return { text: NOT_KNOWN, kept: null };
  }
  const shows = series.filter((s) => (s.statistics?.episodeFileCount ?? 0) > 0).sort((a, b) => (a.sortTitle ?? a.title ?? '').localeCompare(b.sortTitle ?? b.title ?? ''));
  const results: (ShowRead | null)[] = shows.map(() => null);

  const readOne = async (s: Series): Promise<ShowRead> => {
    const name = `${s.title ?? `show ${s.id}`}${s.year ? ` (${s.year})` : ''}`;
    const ms = () => Math.max(1, Math.min(callMs, left()));
    const [eps, files, history] = await Promise.all([
      get<LibEpisode[]>(`/episode?seriesId=${s.id}`, ms()).catch(() => null),
      get<EpisodeFile[]>(`/episodefile?seriesId=${s.id}`, ms()).catch(() => null),
      // The files' own import records: not answered takes away only that way of telling.
      get<ImportRecord[]>(`/history/series?seriesId=${s.id}&eventType=3`, ms()).catch(() => null),
    ]);
    if (!Array.isArray(eps) || !Array.isArray(files)) return { name, error: true, seasons: [] };
    // The sizes only within the time left (the download program is asked for this show alone).
    const inTime: TorrentAsk | null = torrents && left() > 0
      ? (show) => {
          let timer: NodeJS.Timeout | undefined;
          const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), Math.max(1, left()))));
          return Promise.race([torrents(show).catch(() => null), late]).finally(() => clearTimeout(timer));
        }
      : null;
    const seasons = await readShowWithSizes(eps, files, importedNames(history), s.title, inTime);
    const named = seasons.filter(flagged);
    if (!named.length) return { name, seasons };
    // Plex only for a show with a season named, and only within the time left.
    let verdict: ((x: SeasonRead) => string) | null = null;
    if (!plex) verdict = () => 'Plex shows: not asked (Plex not connected)';
    else if (left() <= 0) verdict = () => 'Plex shows: not asked (time was up)';
    else {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), Math.max(1, Math.min(plexMs, left())))));
      const answer = await Promise.race([plex({ tvdbId: s.tvdbId ?? null, title: s.title ?? null, year: s.year ?? null }).catch(() => 'late' as const), late]).finally(() => clearTimeout(timer));
      if (answer === 'late') verdict = () => 'Plex shows: not known (Plex did not answer)';
      else if (!answer) verdict = () => 'Plex shows: not known (the show is not found in Plex)';
      else verdict = (x) => plexVerdict(x, answer);
    }
    return { name, seasons, plex: named.map((x) => seasonLine(name, x, verdict!(x))).join('\n') };
  };

  let next = 0;
  let notRead = 0;
  const worker = async () => {
    while (next < shows.length) {
      const i = next++;
      if (left() <= 0) {
        notRead++;
        continue;
      }
      results[i] = await readOne(shows[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, at) }, worker));

  const read = results.filter((r): r is ShowRead => !!r && !r.error);
  const failed = results.filter((r): r is ShowRead => !!r && !!r.error);
  const seasons = read.flatMap((r) => r.seasons.map((s) => ({ show: r.name, s })));
  const nFlagged = seasons.filter((x) => flagged(x.s)).length;
  const unknown = seasons.filter((x) => couldNotTell(x.s));
  const partial = failed.length > 0 || notRead > 0;
  const out = [
    `Seasons that may be shifted: ${partial ? 'at least ' : ''}${nFlagged} (of ${seasons.length} seasons read in ${read.length} shows); could not tell: ${unknown.length}${failed.length ? `; not known: ${failed.length} show${failed.length === 1 ? '' : 's'}` : ''}`,
  ];
  for (const r of results) {
    if (r?.error) out.push(`${r.name}: ${NOT_KNOWN}`);
    else if (r?.plex) out.push(r.plex);
  }
  if (!nFlagged && !partial) out.push('none: every season told holds each file in the episode its title names');
  if (unknown.length) out.push(`Could not tell (no name of their files carries a title): ${unknown.slice(0, 20).map((x) => `${x.show} S${two(x.s.season)}`).join(', ')}${unknown.length > 20 ? `, and ${unknown.length - 20} more` : ''}`);
  if (notRead) out.push(`not finished: ${notRead} shows not read (time was up)`);
  return { text: out.join('\n'), kept: { at: from, flagged: nFlagged, read: seasons.length, couldNotTell: unknown.length, showsLeft: notRead, notKnown: failed.length } };
}

/**
 * The seasons of ONE show this check would name, for the show's page (its small "put each in its own" action): the same
 * reading as the report's. Null: the shows engine did not answer (rule 6: nothing is offered then, and nothing is said to
 * be right).
 *
 * With Plex (Nov 29): a season Plex already shows rightly in its CURRENT order, while that order is the shows engine's
 * own (its titles at the engine's numbers), is not named: Plex, the engine and the files then agree, and the season's
 * amber line would say the opposite of what the owner sees. Plex silent or not found: named as before.
 */
export async function shiftedOfShow(get: Get, seriesId: number, ms = 15_000, torrents?: TorrentAsk | null, plex?: PlexAsk | null): Promise<{ season: number; other: number; noTitle: number }[] | null> {
  const [series, eps, files, history] = await Promise.all([
    torrents || plex ? get<Series>(`/series/${seriesId}`, ms).catch(() => null) : null,
    get<LibEpisode[]>(`/episode?seriesId=${seriesId}`, ms).catch(() => null),
    get<EpisodeFile[]>(`/episodefile?seriesId=${seriesId}`, ms).catch(() => null),
    get<ImportRecord[]>(`/history/series?seriesId=${seriesId}&eventType=3`, ms).catch(() => null),
  ]);
  if (!Array.isArray(eps) || !Array.isArray(files)) return null;
  const named = (await readShowWithSizes(eps, files, importedNames(history), series?.title, torrents)).filter(flagged);
  let p: PlexShow | null = null;
  if (named.length && plex && series) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), PLEX_ASK_MS)));
    p = await Promise.race([plex({ tvdbId: series.tvdbId ?? null, title: series.title ?? null, year: series.year ?? null }).catch(() => null), late]).finally(() => clearTimeout(timer));
  }
  const cmp = p ? compareNumbering(eps, p) : [];
  const agreed = (x: SeasonRead) =>
    !!p && sameNumbering(cmp.find((c) => c.season === x.season)) && seasonLook(x.other.map((o) => plexLook({ name: o.name, size: o.size, at: o.at.map((e) => e.episodeNumber), holds: o.holds.map((h) => ({ number: h.episodeNumber, title: h.title ?? '' })) }, x.season, p!))) === 'right';
  return named.filter((x) => !agreed(x)).map((x) => ({ season: x.season, other: x.other.length, noTitle: x.noTitle }));
}

/** State now's plain line, from the last report's count: a count, never a fault (no `!!`). */
export function shiftedLine(k: ShiftedKept | null | undefined): { machine: string; state: string; detail: string; broken: string[] } | null {
  if (!k) return null;
  const extra = [`could not tell: ${k.couldNotTell}`, ...(k.showsLeft ? [`not read: ${k.showsLeft} shows`] : []), ...(k.notKnown ? [`not known: ${k.notKnown} shows`] : [])];
  return {
    machine: 'Seasons that may be shifted',
    state: `${k.flagged} (of ${k.read} read)`,
    detail: `${extra.join('; ')}; counted by the report at ${new Date(k.at).toISOString().slice(0, 16)}Z (the section "Seasons whose files may sit in the wrong episodes")`,
    broken: [],
  };
}
