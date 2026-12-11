import type { ArrClient } from './arr.ts';

/**
 * "Add to the library" for a download the engine finished but would not import by itself ("Needs your decision":
 * Home's `unclear` / `unclearMovie`, e.g. Sonarr's "Found matching series via grab history, but release was matched to
 * series by ID. Automatic import is not possible."). The engine already knows which show or film it grabbed the
 * download for (its queue record names it); what it will not do alone is say which episode each file is.
 *
 * Two steps, each a request that answers at once:
 *  - `proposal`: the engine's own manual-import look at the download (GET /manualimport with the download id as the
 *    engine itself spells it, see `look`), turned into one line per video file of that download: the episode(s) it
 *    would be (the engine's match, else the SxxEyy in the file's name), or "unclear" for the owner to pick;
 *  - `confirm`: the owner's OK. Everything is read again (the queue record, the engine's look, the show's episodes)
 *    and checked against what the owner confirmed; then ONE ManualImport command is sent, with `importMode: 'Copy'`.
 *
 * Copy, never Move: the download may be from a private site and still seeding, and moving its files away is a hit and run.
 * The engines are set up with `copyUsingHardlinks: true` (provision.ts), so a "copy" on the same disk is a hardlink:
 * no second copy of the bytes, and the torrent keeps its files. The engine's own automatic import of a download that
 * qBittorrent still seeds does the same (it copies while the download client still needs the files).
 *
 * The intent is saved before the command is sent (`imports.manual`): a second tap, the other device, or Home's list
 * after a restart sees that it was asked. A record lives 15 minutes; after that, a download still waiting can be
 * added again.
 */

export const MANUAL_KEY = 'imports.manual';
/** How long a sent import counts as under way (the engine imports a pack in minutes; after that it is asked again). */
export const MANUAL_MS = 15 * 60_000;
/** One look of the engine's at a download can take long (a 67 GB pack is read file by file). */
export const LOOK_MS = 60_000;

export type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
export type ManualRecord = { hash: string; kind: 'movie' | 'tv'; at: number; files: number; commandId?: number | null; bytes?: number };
/** How long an add that the engine did not carry out is still said on Home (after that, the plain question again). */
const NOT_DONE_MS = 24 * 3_600_000;
/**
 * How long a sent import counts as under way: 15 minutes, or longer for a big one, at 60 MB/s and 5 minutes more (a copy
 * to another disk, from stage (b) on, is not a link: a 67 GB pack takes about 19 minutes; asked again before its end it
 * would be imported twice).
 */
export const manualLife = (r: Pick<ManualRecord, 'bytes'>) => Math.max(MANUAL_MS, (r.bytes ?? 0) / 60e6 * 1000 + 5 * 60_000);

export const saved = (s: Store) => s.get<ManualRecord[]>(MANUAL_KEY) ?? [];
/** A manual import asked for this download less than 15 minutes ago (Home says "being added"). */
export function manualSent(s: Store | undefined, hash: string | null | undefined, now = Date.now()): ManualRecord | null {
  if (!s || !hash) return null;
  return saved(s).find((r) => r.hash === hash.toLowerCase() && now - r.at < manualLife(r)) ?? null;
}

/**
 * An add asked for this download whose time is over (less than a day ago), while nothing newer is under way. Home asks
 * only for downloads still in the engine's queue: there it means the engine did not carry it out, and the card says so
 * instead of turning back into the same question as if nothing had been tried (Nov 27).
 */
export function manualNotDone(s: Store | undefined, hash: string | null | undefined, now = Date.now()): ManualRecord | null {
  if (!s || !hash || manualSent(s, hash, now)) return null;
  const mine = saved(s).filter((r) => r.hash === hash.toLowerCase() && now - r.at >= manualLife(r) && now - r.at < NOT_DONE_MS);
  return mine.sort((a, b) => b.at - a.at)[0] ?? null;
}

export type Episode = { id: number; seasonNumber: number; episodeNumber: number; title?: string; hasFile?: boolean; episodeFileId?: number };
type Rejection = { reason?: string };
/** One file of the engine's manual-import look (Sonarr's or Radarr's), as far as it is read. */
export interface LookItem {
  path: string;
  relativePath?: string;
  name?: string;
  size?: number;
  seasonNumber?: number;
  episodes?: Episode[];
  movie?: { id: number; title?: string };
  /** Set on a file the engine already has in the library (its look at a show or film lists those). */
  episodeFileId?: number | null;
  movieFileId?: number | null;
  quality?: unknown;
  languages?: unknown;
  releaseGroup?: string;
  indexerFlags?: number;
  releaseType?: string;
  rejections?: Rejection[];
}
export type QueueRec = { id: number; downloadId?: string; seriesId?: number; movieId?: number; episodeId?: number; trackedDownloadState?: string; title?: string; outputPath?: string };

/** A rejection about which show, film or episode it is: exactly the decision the owner makes here. */
const ABOUT_MATCH = /matched to (series|movie|episode) by ID|grab history|automatic import is not possible|manual import required|unable to (parse|identify)|unknown (series|movie|episode)|episode.*not found|no episodes? (found|matched)|was not found in the series/i;
const VIDEO = /\.(mkv|mp4|avi|m4v|ts|m2ts|wmv|mov)$/i;

export interface ProposalFile {
  path: string;
  name: string;
  size: number | null;
  /** What it would be added as: the engine's match, else the SxxEyy of its name. Empty: unclear, for the owner to pick. */
  episodes: { id: number; season: number; number: number; title: string | null }[];
  /** For a film: the film. */
  movie?: { id: number; title: string | null };
  /** The engine refuses it for another reason (not an upgrade, a sample…): it is not added. Its own words. */
  refused: string | null;
}
export interface Proposal {
  kind: 'movie' | 'tv';
  hash: string;
  title: string | null;
  files: ProposalFile[];
  /** A show's episodes, for a pick when a file is unclear (none for a film). */
  choices: { id: number; season: number; number: number; title: string | null }[];
  /**
   * Nothing can be added, and every episode the files are (a show's) already has its file in the library: the engine
   * refuses them for that. The sheet says so and what to do with the download, instead of an OK that adds nothing.
   */
  inLibrary: boolean;
}
export type ProposalAnswer = { ok: true; proposal: Proposal } | { ok: false; why: 'gone' | 'no_title' | 'no_files' | 'unknown' };

/** "S01E01", "s1e2", "S01E01E02", "S01E01-E02": the season and episodes a file's name says, or null. */
export function episodesInName(name: string): { season: number; episodes: number[] } | null {
  const m = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})((?:[ ._-]?-?[ ._-]?e\d{1,3})*)/i.exec(name);
  if (!m) return null;
  const more = [...m[3].matchAll(/e(\d{1,3})/gi)].map((x) => Number(x[1]));
  const first = Number(m[2]);
  // "E01-E03" is the range from the first to the last.
  const last = more.length ? more[more.length - 1] : first;
  const eps = /-/.test(m[3]) && last > first ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [first, ...more];
  return { season: Number(m[1]), episodes: [...new Set(eps)] };
}

const ep = (e: Episode) => ({ id: e.id, season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? null });
const nameOf = (i: LookItem) => i.relativePath || i.name || i.path.split('/').pop() || i.path;
const refusedOf = (i: LookItem) => {
  const other = (i.rejections ?? []).map((r) => r.reason ?? '').filter((r) => r && !ABOUT_MATCH.test(r));
  return other.length ? other.join('; ') : null;
};

/**
 * The engine's look at one download. Null: it did not answer.
 *
 * The download id goes as the engine itself spells it (its queue record's: in capitals for qBittorrent): it finds the
 * downloads it tracks by that exact text, and one spelled otherwise names none (an empty look; a command for "no
 * download", which never releases the queue's record). A show's look carries no series id: the shows engine's version
 * 4.0 answers a look asked with a series id with that show's files **already in the library**, whatever download is
 * named (Nov 27: those were proposed, and sent back to it, which had nothing to import). The films engine checks the
 * download first and is given the film, so its look judges the file against the right film.
 */
async function look(engine: Pick<ArrClient, 'get'>, kind: 'movie' | 'tv', downloadId: string, id: number): Promise<LookItem[] | null> {
  const which = kind === 'tv' ? '' : `&movieId=${id}`;
  return engine.get<LookItem[]>(`/manualimport?downloadId=${encodeURIComponent(downloadId)}${which}&filterExistingFiles=false`, LOOK_MS).catch(() => null);
}

/**
 * A file of the download itself: not one the engine already has in the library (its look names that file's record),
 * and inside the download's folder when the queue record names it. Whatever an engine's look returns, the library's
 * own files are never offered, nor sent back to it.
 */
function ofDownload(i: LookItem, outputPath: string | undefined): boolean {
  if ((i.episodeFileId ?? 0) > 0 || (i.movieFileId ?? 0) > 0) return false;
  if (!outputPath) return true;
  const dir = outputPath.replace(/\/+$/, '');
  return i.path === dir || i.path.startsWith(`${dir}/`);
}

/** This download's records in its engine's queue. Null: the queue did not answer (nothing is known). */
async function records(engine: Pick<ArrClient, 'get'>, hash: string): Promise<QueueRec[] | null> {
  const q = await engine.get<{ records: QueueRec[] }>('/queue?pageSize=2000', LOOK_MS).catch(() => null);
  return q ? q.records.filter((r) => r.downloadId?.toLowerCase() === hash.toLowerCase()) : null;
}

/**
 * The proposal for one download. Only the queue record says which show or film: never the page. A download no longer
 * in the queue (imported meanwhile, cancelled on the other device): `gone`. An engine that did not answer: `unknown`.
 */
export async function proposal(engine: Pick<ArrClient, 'get'>, kind: 'movie' | 'tv', hash: string): Promise<ProposalAnswer> {
  const g = await gather(engine, kind, hash);
  return g.ok ? { ok: true, proposal: g.proposal } : g;
}

export type Gathered = { ok: true; proposal: Proposal; id: number; downloadId: string; items: Map<string, LookItem> } | { ok: false; why: 'gone' | 'no_title' | 'no_files' | 'unknown' };

export async function gather(engine: Pick<ArrClient, 'get'>, kind: 'movie' | 'tv', hash: string): Promise<Gathered> {
  const recs = await records(engine, hash);
  if (!recs) return { ok: false, why: 'unknown' };
  if (!recs.length) return { ok: false, why: 'gone' };
  const id = kind === 'tv' ? recs.find((r) => r.seriesId)?.seriesId : recs.find((r) => r.movieId)?.movieId;
  if (!id) return { ok: false, why: 'no_title' };
  // The engine's own spelling of the download (see `look`); every record of it has the same.
  const downloadId = recs.find((r) => r.downloadId)!.downloadId!;
  const outputPath = recs.find((r) => r.outputPath)?.outputPath;
  const [items, eps, owner] = await Promise.all([
    look(engine, kind, downloadId, id),
    kind === 'tv' ? engine.get<Episode[]>(`/episode?seriesId=${id}`, LOOK_MS).catch(() => null) : Promise.resolve([] as Episode[]),
    engine.get<{ title?: string }>(kind === 'tv' ? `/series/${id}` : `/movie/${id}`, LOOK_MS).catch(() => null),
  ]);
  if (!items || !eps) return { ok: false, why: 'unknown' };
  const videos = items.filter((i) => ofDownload(i, outputPath) && VIDEO.test(i.path) && !/(^|[^a-z])sample([^a-z]|$)/i.test(nameOf(i)));
  if (!videos.length) return { ok: false, why: 'no_files' };
  const byNumber = new Map(eps.map((e) => [`${e.seasonNumber}:${e.episodeNumber}`, e]));
  const files: ProposalFile[] = videos.map((i) => {
    const refused = refusedOf(i);
    if (kind === 'movie') return { path: i.path, name: nameOf(i), size: i.size ?? null, episodes: [], movie: { id, title: owner?.title ?? null }, refused };
    // The engine's own match when it made one; else the name's SxxEyy, only when every episode it names exists.
    let matched = (i.episodes ?? []).filter((e) => byNumber.has(`${e.seasonNumber}:${e.episodeNumber}`)).map((e) => ep(byNumber.get(`${e.seasonNumber}:${e.episodeNumber}`)!));
    if (!matched.length) {
      const n = episodesInName(nameOf(i));
      const found = n ? n.episodes.map((x) => byNumber.get(`${n.season}:${x}`)) : [];
      if (found.length && found.every(Boolean)) matched = found.map((e) => ep(e!));
    }
    return { path: i.path, name: nameOf(i), size: i.size ?? null, episodes: matched, refused };
  });
  // A film's pick is the biggest video (the others are extras); the rest are shown, not added.
  if (kind === 'movie') {
    const main = [...files].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
    for (const f of files) if (f !== main && !f.refused) f.refused = 'extra';
  }
  const choices = eps.filter((e) => e.seasonNumber >= 0).sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber).map(ep);
  // Every file refused, and each one's episodes already in the library: there is nothing to add (a film: not told here).
  const hasFile = new Set(eps.filter((e) => e.hasFile).map((e) => e.id));
  const inLibrary = kind === 'tv' && files.every((f) => f.refused && f.episodes.length && f.episodes.every((e) => hasFile.has(e.id)));
  return { ok: true, proposal: { kind, hash: hash.toLowerCase(), title: owner?.title ?? null, files, choices, inLibrary }, id, downloadId, items: new Map(videos.map((i) => [i.path, i])) };
}

export type ConfirmFile = { path: string; episodeIds?: number[] };
export type ConfirmAnswer =
  | { ok: true; files: number; already?: true }
  | { ok: true; gone: true }
  | { ok: false; why: 'unknown' | 'no_title' | 'no_files' | 'changed' | 'refused' | 'busy' };

/** One confirm per download at a time (two taps, two devices). */
export const running = new Set<string>();

/**
 * The owner's OK. Read again first (rule 3): the queue record (still there, still the same show or film), the engine's
 * look and the show's episodes. Every file confirmed must be one the engine offers now, not refused by it, and every
 * episode one of that show's, none twice; else nothing is sent (`changed`). Then the intent is saved, and one
 * ManualImport command is sent, as Copy (see the top of this file).
 */
export async function confirm(engine: Pick<ArrClient, 'get' | 'post'>, store: Store, kind: 'movie' | 'tv', hash: string, picked: ConfirmFile[], log: (m: string) => void): Promise<ConfirmAnswer> {
  const key = hash.toLowerCase();
  if (running.has(key)) return { ok: false, why: 'busy' };
  running.add(key);
  try {
    const sent = manualSent(store, key);
    if (sent) return { ok: true, files: sent.files, already: true };
    if (!picked.length) return { ok: false, why: 'no_files' };
    const g = await gather(engine, kind, key);
    if (!g.ok) return g.why === 'gone' ? { ok: true, gone: true } : { ok: false, why: g.why };
    const { id, items, downloadId } = g;
    const offered = new Map(g.proposal.files.map((f) => [f.path, f]));
    const known = new Set(g.proposal.choices.map((c) => c.id));
    const used = new Set<number>();
    const files: Record<string, unknown>[] = [];
    for (const f of picked) {
      const o = offered.get(f.path);
      const item = items.get(f.path);
      if (!o || !item || o.refused) return { ok: false, why: 'changed' };
      const common = { path: item.path, quality: item.quality, languages: item.languages, releaseGroup: item.releaseGroup, indexerFlags: item.indexerFlags ?? 0, downloadId };
      if (kind === 'movie') {
        files.push({ ...common, movieId: id });
        continue;
      }
      const ids = [...new Set(f.episodeIds ?? [])];
      if (!ids.length || ids.some((e) => !known.has(e) || used.has(e))) return { ok: false, why: 'changed' };
      ids.forEach((e) => used.add(e));
      files.push({ ...common, seriesId: id, episodeIds: ids, releaseType: item.releaseType ?? (ids.length > 1 ? 'multiEpisode' : 'singleEpisode') });
    }
    if (!files.length) return { ok: false, why: 'no_files' };
    // The intent first: a restart between this and the command, and Home says "being added" for its 15 minutes.
    // From stage (b) only (a copy to another disk is possible then): before it, every record lives its 15 minutes.
    const { listedDiskSlugs, diskTakesTitles } = await import('./disklist.ts');
    const bytes = listedDiskSlugs().some(diskTakesTitles) ? picked.reduce((n, f) => n + (Number((items.get(f.path) as { size?: number } | undefined)?.size) || 0), 0) : 0;
    const rec: ManualRecord = { hash: key, kind, at: Date.now(), files: files.length, commandId: null, ...(bytes ? { bytes } : {}) };
    store.set(MANUAL_KEY, [...saved(store).filter((r) => r.hash !== key && Date.now() - r.at < 24 * 3_600_000), rec]);
    const cmd = await engine.post<{ id?: number }>('/command', { name: 'ManualImport', importMode: 'Copy', files }, LOOK_MS).catch((err: unknown) => {
      log(`Add to the library: the ${kind === 'tv' ? 'shows' : 'films'} engine refused the import (${err instanceof Error ? err.message : String(err)})`);
      return null;
    });
    // Re-read before writing (rule 3): only this download's own record changes.
    const now = saved(store);
    if (!cmd) {
      store.set(MANUAL_KEY, now.filter((r) => !(r.hash === key && r.at === rec.at)));
      return { ok: false, why: 'refused' };
    }
    store.set(MANUAL_KEY, now.map((r) => (r.hash === key && r.at === rec.at ? { ...r, commandId: cmd.id ?? null } : r)));
    log(`Add to the library: ${files.length} file(s) of a download sent to the ${kind === 'tv' ? 'shows' : 'films'} engine, copied (hardlinked), never moved`);
    return { ok: true, files: files.length };
  } finally {
    running.delete(key);
  }
}
