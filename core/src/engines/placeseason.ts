import fs from 'node:fs';
import path from 'node:path';
import type { ArrClient } from './arr.ts';
import { HttpError } from './http.ts';
import { LOOK_MS, type Episode, type LookItem, type Store } from './manualimport.ts';
import { importedNames, matchByTitle, PLEX_ASK_MS, titleBySize, titleInName, placeProposal, plexNumbering, sizeIndex, type ImportRecord, type PlaceFile, type PlaceProposal, type PlacedEpisode, type PlexAsk, type SizeIndex, type TorrentAsk, type TorrentFile } from './placebytitle.ts';
import { SEASON_PLACE_KEY } from './seasonopen.ts';
import { sameTitleWords } from './episodecheck.ts';
import { compareNumbering } from './numbering.ts';
import { aboutShow, type SeriesPackJob } from './seriespacks.ts';
import { readFile, type EpisodeFile, type LibEpisode } from './shiftedseasons.ts';
import { makeDirOnDiskAsync, volumeMounted, withLimit } from '../system/disks.ts';
import { CORE_DISK_DIR } from '../stack/layout.ts';

export { SEASON_PLACE_KEY };

/**
 * "Put each file in its own episode" from the show's page (Nov 28): a season the report names in "Seasons whose files may
 * sit in the wrong episodes" (engines/shiftedseasons.ts), its files read by the TITLE their own names carry.
 *
 * (a) The season's pack is still in the shows engine's queue: the pack's own sheet, as on Home (engines/placebytitle.ts,
 *     as it is: the pack's files are linked in by their titles).
 * (b) Otherwise the library's own files are put in place. The shows engine cannot do that where they lie: Sonarr 4.0.20's
 *     `ManualImportService.Execute` treats a file inside the series' folder as an existing file (`existingFile =
 *     series.Path.IsParentPath(file.Path)`), and `ImportApprovedEpisodes.Import` with `newDownload: false` neither moves
 *     nor renames it: it only points the episode at it, and deletes the database records of that path (which sends the
 *     subtitles beside it to the recycle bin, `ExtraFileService.Handle(EpisodeFileDeletedEvent)`). The files would keep
 *     their old names, and Plex, which reads the names, would go on showing them in the wrong episodes. So it is done in
 *     two steps, every step saved first (rule 1):
 *       1. `moving`: each file to send (and the subtitles beside it, set aside in `subtitles/`) is moved into a holding
 *          folder on the SAME disk (`<disk>/.cineharbor/placing/…`, made with `makeDirOnDiskAsync`), under the name that
 *          carries its title (so its import record says what it is). A move on one disk (a second name, then the first
 *          one let go: never over another file) keeps the bytes and every link (a seeding torrent's file stays as it was).
 *       2. `sending` → `sent`: the engine's episodes read again (a file that came into a target meanwhile: everything back),
 *          and nothing sent while the engine itself handles downloads or the disk (`engineAtWork`); then ONE ManualImport
 *          command, `importMode: Move`, each file with its episode ids; it must have started at the first look, else it
 *          is cancelled and everything goes back (a cancel not confirmed is asked again, the run kept open). From
 *          outside the series' folder it is a new
 *          download (`newDownload: true`): `UpgradeEpisodeFile` deletes the target episode's old file only if it is still
 *          on the disk (`if (_diskProvider.FileExists(episodeFilePath))`) - and every target's old file is one of this
 *          batch, already in the holding folder - then moves the file in under the library's name. A chain (E02's file
 *          to E04 while E04's to E05) loses nothing.
 *     A file is sent only when the file now in each of its target episodes moves with it (or there is none): a file that
 *     stays would be deleted by the engine. Never anything deleted by Core; any read that fails moves nothing; while
 *     Plex's numbering cannot be asked, nothing moves either.
 *   Told only by its size (Nov 28): a file none of whose names carries a title, the same bytes as one titled file of the
 *   show's torrents still in the download program (`readFile`'s size reader). A file whose title names both parts of a
 *   two-part story and that sits in one of them (a pack's joined first story) goes to both, when nothing else takes the
 *   other part.
 *   Set aside (Nov 28, the owner's season: one other release in the middle blocked the whole chain): a file that cannot be
 *   told, standing in an episode a file of the plan would go to, is offered to the owner to be set aside. Ticked, it is
 *   moved FIRST into the holding folder's `set aside/` (the same move, recorded in the run), never imported, and stays
 *   there (`end: 'aside'`, a plain count in State now, named in the report and on the season) until "Put it back"
 *   (`seasonPutBack`) returns it to its old place, only while that place and its episodes are free. An import that did
 *   not go ahead puts it back with the others. A file whose library name says the very episode the incoming file holds
 *   (another release of it) holds that episode already: the incoming one is not sent unless the owner sets that one aside.
 *   Then: `done` - each file seen in its episode, or put back where it was (a file the engine left in the holding folder,
 *   only into a place still free in an episode with no other file), the series rescanned, and Plex asked to scan the
 *   show's folder. A restart in `moving` puts everything back; in `sending` the engine's command list, and the holding
 *   folder itself, tell whether it ran; in `sent` the command is followed to its end. A disk that is away or does not
 *   answer leaves the run open: it is carried on when the disk is back, never closed as "put back" on a guess.
 */

/** "Delete" of a file set aside: kept in the trash this long, then removed for good; State now's `!!` a day later. */
export const TRASH_KEEP_MS = 7 * 86_400_000;
const TRASH_LATE_MS = 8 * 86_400_000;
/** How long a run's record is kept (the show's page and the report read it); a run with files left held is kept. */
const KEEP_MS = 30 * 86_400_000;
/** A disk's answer: one file moved, one folder read (a sleeping disk spins up in about 15 s). */
const DISK_MS = 30_000;
/** State now's `!!`: a step that should take seconds still on after this long. */
const STUCK_MS = 30 * 60_000;
/** A command still running this long is said in State now (it is still followed: put back only once it ended). */
const COMMAND_LONG_MS = 2 * 3_600_000;
/**
 * A move or a put-back that did not answer in time may still end on the disk: nothing is decided about the run until this
 * long after it (a later tick), never "put back" on a guess.
 */
export const PENDING_MS = 2 * 60_000;
/**
 * The engine's own commands that import downloads or touch the series' files (Sonarr 4.0.20's command classes): while one
 * is queued or running, a download could come into an episode of ours, which our import would then delete as an upgrade.
 */
const ENGINE_AT_WORK = new Set(['downloadedepisodesscan', 'processmonitoreddownloads', 'refreshmonitoreddownloads', 'checkforfinisheddownload', 'manualimport', 'rescanseries', 'refreshseries', 'renamefiles', 'renameseries', 'moveseries', 'bulkmoveseries']);
/** A failure that may be only slow: the operation can still end on the disk afterwards. */
const timedOut = (err: unknown) => /did not answer within|timed out|ETIMEDOUT/i.test(err instanceof Error ? err.message : String(err));
const SUBS = /\.(srt|ass|ssa|sub|idx|vtt|sup)$/i;
const VIDEO_EXT = /\.(mkv|mp4|avi|m4v|ts|m2ts|wmv|mov)$/i;
/** The engine's refusals that say a file is no whole episode. */
const NOT_EPISODE = /sample|unpack|partial|incomplete|not (?:yet )?finished|still downloading|locked|in use/i;
/** A sample, a trailer or an extra, by a name or a folder of its path: never brought in as an episode. */
const EXTRA = /(?:^|[/ ._\-[(])(?:sample|trailer|teaser|featurettes?|extras?|bonus|behind[ ._-]the[ ._-]scenes|deleted[ ._-]scenes|interviews?)(?=$|[/ ._\-\])])/i;
/** A subtitle's base: its name without the subtitle extension and its language or kind tags (".he", ".en-us", ".forced"). */
const subBase = (n: string) => {
  let b = n.replace(SUBS, '');
  for (let i = 0; i < 3; i++) b = b.replace(/\.(?:[a-z]{2,3}(?:[-_][a-z]{2,4})?|forced|sdh|hi|cc|default|full)$/i, '');
  return b;
};

type Ep = { id: number; season: number; number: number; title: string | null };
const ie = (e: Episode): Ep => ({ id: e.id, season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? null });
const pe = (e: Episode): PlacedEpisode => ({ season: e.seasonNumber, number: e.episodeNumber, title: e.title ?? '' });
const label = (x: { season: number; number: number }) => `S${String(x.season).padStart(2, '0')}E${String(x.number).padStart(2, '0')}`;
/**
 * A name that says what a file holds, for one told only by its pack's count: "Show - S01E03 - Title", or for a joined
 * two-part story "Show - S01E01E02 - Title" (its part marks taken off). Its import record then carries the title.
 */
function titledName(show: string | null, to: Ep[]): string {
  const eps = [...to].sort((a, b) => a.number - b.number);
  const nums = `S${String(eps[0].season).padStart(2, '0')}${eps.map((e) => `E${String(e.number).padStart(2, '0')}`).join('')}`;
  const title = (eps[0].title ?? '').replace(eps.length > 1 ? /\s*\(\d\)\s*$|,?\s*part\s*\d\s*$/i : /$^/, '');
  return [show, nums, title].filter(Boolean).join(' - ');
}

type LibFile = EpisodeFile & { quality?: unknown; languages?: unknown; releaseGroup?: string; releaseType?: string };

/** A line of the season's sheet: the library's own file, where it sits, what its name says it holds. */
export interface SeasonFile extends PlaceFile {
  /** The episodes the library has it in now. */
  at: Ep[];
  /** The name that carries its title (its scene name, the file it was imported from…), or null. */
  told: string | null;
  /** Held back: the file now in one of its target episodes is not moved with it, and the engine would delete it. */
  stays?: true;
  /** Episodes it sits in now that no file of the plan fills: they will have no file afterwards. */
  leaves: Ep[];
  /** `told` is the name of a torrent file of exactly its size (no name of its own carries a title). */
  bySize?: true;
  /**
   * `told` is a file of a season pack whose name carries no title: what it holds is the pack's own count (a two-part
   * story counted as one, placebytitle.ts `packCount`). Held under a name made from the episodes it holds.
   */
  byCount?: true;
  /** Its quality as the engine has it ("HDTV-1080p"), for words only. */
  quality?: string | null;
  /** Kept: the episode whose file stays (`stays`). */
  staysAt?: number;
  /** Kept: the file there is, by its library name, the same episode this one holds (another release of it). */
  same?: { quality: string | null };
  /** It cannot be told and stands where a file of the plan would go: the owner may set it aside. */
  asideOffer?: true;
  /** Set aside in this plan (the owner ticked it): moved to the holding folder first, never imported. */
  aside?: true;
  /** Offered: by its library name it is the very episode the file meant for it holds, in `quality`; that one is `incoming`. */
  asideSame?: { quality: string | null; incoming: string | null };
  /** It sits in one part of the two-part story its title names: it goes to both, when nothing else takes the other. */
  widen?: true;
}
export interface SeasonProposal extends Omit<PlaceProposal, 'files'> {
  source: 'library';
  seriesId: number;
  season: number;
  files: SeasonFile[];
  /** Episodes that end with no file, each of which a torrent still in the download program holds (by its title). */
  bring: BringOffer[];
  /** Plex could not be asked how it counts the season: what may be brought is not checked with Plex (said on the sheet). */
  bringPlexUnknown?: true;
  /** Files of a download that name a missing episode but are not offered, each with why. */
  bringRefused?: BringRefused[];
}

/**
 * "Bring it from the download" (Nov 29): an episode of the season that ends with no file (none now and none of the plan,
 * or its file moves away or is set aside), whose story is a file of a torrent still in the download program (the season
 * pack seeding), matched by the TITLE in that file's name within the season, never by its number. Brought in by the shows
 * engine's import as Copy (a hard link): the torrent keeps its file and goes on seeding.
 */
export interface BringOffer {
  /** `<hash>/<file name>`: what the owner ticks. */
  key: string;
  hash: string;
  name: string;
  size: number;
  episode: Ep;
  /** The episode ends with no file in this plan: it can be brought now. */
  ready: boolean;
  /** The file now in the episode stays unless the owner sets it aside: its path (the tick). */
  needsAside?: string;
  /** The download (the torrent's top folder, or its one file) it is in: "this download" on the private site's row. */
  download?: string;
}
/** A torrent's file as the shows engine's manual import knows it (its path, quality, languages, group). */
type BringSource = { hash: string; name: string; size: number; path: string; download?: string; quality?: unknown; languages?: unknown; releaseGroup?: string };
export type SeasonAnswer =
  | { ok: true; source: 'pack'; hash: string; proposal: PlaceProposal }
  | { ok: true; source: 'library'; proposal: SeasonProposal }
  | { ok: false; why: 'unknown' | 'no_files' | 'no_title' };

export type HeldFile = {
  /** The file in the library (on the Mac), and where it is held meanwhile; the same two as the engine names them. */
  from: string;
  held: string;
  engineFrom: string;
  engineHeld: string;
  name: string;
  size: number;
  /** The engine's record of the file, and the episodes it was in (a put-back goes only where nothing took its place). */
  fileId: number;
  atIds: number[];
  episodeIds: number[];
  /** For the report: "S01E02 → S01E04" ("S01E05 → set aside"). */
  line: string;
  /** Set aside by the owner's choice: held in `set aside/`, not imported; it stays there after the run (`end: 'aside'`). */
  aside?: true;
  /** "Put it back" asked (saved before the move): a restart in between is settled by the disk at the next tick. */
  returning?: number;
  /** Set aside: subtitles of the same episode under another name, left where they were (not its own). */
  subsLeft?: number;
  subs: { from: string; held: string }[];
  quality?: unknown;
  languages?: unknown;
  releaseGroup?: string;
  /**
   * How it ended: seen in its episodes, moved but not seen there, put back, left in the holding folder (its place taken,
   * or its episode has another file), or seen nowhere (`lost`: neither in the holding folder nor at its old place).
   * `aside`: set aside by the owner's choice, kept in the holding folder (not a fault).
   */
  end?: 'placed' | 'moved' | 'putBack' | 'held' | 'lost' | 'aside' | 'trashed' | 'deleted' | 'usedInstead';
  /**
   * "Delete" of a file set aside (engines/asidetrash.ts): saved before the move to the trash on the same disk
   * (`trashing`), or back from it (`untrashing`); `trash` says where it went and since when (removed after 7 days).
   */
  trashing?: number;
  untrashing?: number;
  trash?: { dir: string; file: string; subs: { from: string; to: string }[]; at: number };
  /** "Use this one instead": the swap run (its `at`) that takes this file set aside into an episode. */
  swapping?: number;
  /** In a swap run: the file set aside by an earlier run (its `at` and record) that goes into the episode. */
  swapOf?: { at: number; fileId: number };
  /** Where a swap that did not end left it (the report says where). */
  nowAt?: string;
  /** Set aside: the episodes its names told it holds (not its library name alone); none: what it holds was never told. */
  holds?: number[];
  /** Set aside by "Use this one instead" taken on the owner's word: the number of the episode whose new file nobody checked. */
  unchecked?: number;
};
export type RunPhase = 'moving' | 'sending' | 'sent' | 'done' | 'putBack';
export interface SeasonRun {
  seriesId: number;
  season: number;
  show: string;
  at: number;
  phase: RunPhase;
  phaseAt: number;
  hold: string;
  /** The show's folder on the Mac: Plex is asked to scan it afterwards. */
  showFolder: string;
  files: HeldFile[];
  commandId?: number | null;
  /**
   * Why it ended put back: `interrupted` (a restart while moving), `move_failed`, `not_sent` (the engine has no such
   * command), `changed` (a file came into a target before the import), `not_started` (the import waited in the queue).
   * While still open, the reason it is to be put back for.
   */
  why?: string;
  endedAt?: number;
  /** A move or put-back did not answer in time: nothing is decided before this (it may still end on the disk). */
  pendingUntil?: number;
  /** The import was found waiting in the engine's queue and its cancel is not confirmed yet: asked again each tick. */
  cancelWanted?: boolean;
  /** Episodes brought from a download (Nov 29): sent once the files' own import ended, as a second import (Copy). */
  bring?: BringItem[];
  /** Saved right before the second import is sent (a restart in between: the engine's command list decides). */
  bringSentAt?: number;
  bringCommandId?: number | null;
  /** The first try to send it: the engine at work keeps it waiting at most `BRING_WAIT_MS`. */
  bringFirstAt?: number;
}
/**
 * A file brought from a download: its torrent and name, the engine's path of it, its episode. How it ended: `placed`
 * (the episode's file has its size), `notIn` (the import ended without it), `taken` (the episode got another file
 * first: nothing is put over it), `notFound` (the download no longer has it), `notSent` (the engine stayed at work).
 */
export type BringItem = { key: string; hash: string; name: string; size: number; path: string; episodeIds: number[]; line: string; quality?: unknown; languages?: unknown; releaseGroup?: string; end?: 'placed' | 'notIn' | 'taken' | 'notFound' | 'notSent'; via?: BringVia; why?: string };
/**
 * Where the owner asked for it (Nov 29, for the report): the season's sheet, the missing episode's row, the private site's
 * "Download" of a pack that is already in the download program, or "Download all missing" / "Download season".
 */
export type BringVia = 'sheet' | 'episode' | 'already' | 'downloadAll';
const VIA_WORDS: Record<BringVia, string> = { sheet: "the season's sheet", episode: "the episode's row", already: 'the download that was already there', downloadAll: 'Download all missing' };
/** Why a brought episode ended as it did, for the report's line. */
const BRING_WHY: Record<NonNullable<BringItem['end']>, string> = {
  placed: 'its episode has the file',
  notIn: "the shows engine's import ended without it",
  taken: 'the episode got another file first: nothing put over it',
  notFound: 'the download no longer has it',
  notSent: "the shows engine stayed at work; nothing sent",
};
/** How long the second import waits for the engine to stop working on its own before it is given up. */
const BRING_WAIT_MS = 30 * 60_000;

/** The Mac's side, replaced by tests (a fake disk). */
export interface Disk {
  /** Moves a file to a new name on the same disk, never over another file (fails with EEXIST). */
  rename: (from: string, to: string) => Promise<void>;
  stat: (p: string) => Promise<{ size: number } | null>;
  list: (dir: string) => Promise<string[]>;
  makeDir: (dir: string) => Promise<void>;
  /** Removes an EMPTY folder only (the holding folder once everything left it). */
  removeEmptyDir: (dir: string) => Promise<void>;
  mounted: (p: string) => boolean;
  /** Its real path (links followed) and whether it is itself a link; null when it is not there ("Delete", asidetrash.ts). */
  real?: (p: string) => Promise<{ path: string; link: boolean } | null>;
  /** Removes one FILE for good (a trash past its week, asidetrash.ts). */
  remove?: (p: string) => Promise<void>;
}
/**
 * A move that never writes over a file: a second name first (`link` fails when the name is taken), then the first one let
 * go. A disk with no links (a file system that has none): the place is asked first, then renamed, all within one run.
 */
async function moveNoReplace(a: string, b: string): Promise<void> {
  try {
    await fs.promises.link(a, b);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw err;
    const there = await fs.promises.stat(b).then(() => true, (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : Promise.reject(e)));
    if (there) throw Object.assign(new Error(`EEXIST: ${b}`), { code: 'EEXIST' });
    await fs.promises.rename(a, b);
    return;
  }
  await fs.promises.unlink(a);
}
export const realDisk: Disk = {
  rename: (a, b) => withLimit(moveNoReplace(a, b), DISK_MS),
  stat: async (p) => {
    try {
      const s = await withLimit(fs.promises.stat(p), DISK_MS);
      return { size: s.size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  },
  list: (dir) => withLimit(fs.promises.readdir(dir), DISK_MS),
  makeDir: (dir) => withLimit(makeDirOnDiskAsync(dir), DISK_MS),
  removeEmptyDir: (dir) => withLimit(fs.promises.rmdir(dir), DISK_MS),
  mounted: volumeMounted,
  real: async (p) => {
    try {
      const [l, r] = await withLimit(Promise.all([fs.promises.lstat(p), fs.promises.realpath(p)]), DISK_MS);
      return { path: r, link: l.isSymbolicLink() };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  },
  remove: (p) => withLimit(fs.promises.unlink(p), DISK_MS),
};

export interface SeasonDeps {
  engine: Pick<ArrClient, 'get' | 'post'> & Partial<Pick<ArrClient, 'delete'>>;
  store: Store;
  /** An engine's path on the Mac (null: no library folder set, or a path on no library disk). */
  hostPath: (enginePath: string) => string | null;
  plex?: PlexAsk;
  /** Why no file may move now (a library copy, items moving, Stop everything, the engines held, somebody watching…). */
  busy?: () => string | null;
  /** Plex asked to scan the show's folder (written down first, so a restart sends it). */
  scan?: (hostFolder: string) => Promise<unknown>;
  log: (m: string) => void;
  /** The files of the show's torrents in the download program (a library file with no name told by its size). */
  torrents?: TorrentAsk;
  disk?: Disk;
  now?: () => number;
}

const runs = (store: Store) => store.get<SeasonRun[]>(SEASON_PLACE_KEY) ?? [];
const same = (a: SeasonRun, b: Pick<SeasonRun, 'seriesId' | 'season' | 'at'>) => a.seriesId === b.seriesId && a.season === b.season && a.at === b.at;
const open = (r: SeasonRun) => r.phase === 'moving' || r.phase === 'sending' || r.phase === 'sent';
/** Files still in a holding folder, or seen nowhere: their record is never forgotten while they are. */
const owes = (r: SeasonRun) => r.files.some((f) => f.end === 'held' || f.end === 'lost' || f.end === 'aside' || f.end === 'trashed' || f.returning || f.trashing || f.untrashing || f.swapping);
/** Writes one run back, re-reading the list first (rule 3): only this run changes. */
function put(store: Store, run: SeasonRun, now: number) {
  const others = runs(store).filter((r) => !same(r, run) && (open(r) || owes(r) || now - (r.endedAt ?? r.at) < KEEP_MS));
  store.set(SEASON_PLACE_KEY, [...others, run]);
}
/** The runs as stored, and one written back (for engines/asidetrash.ts, which owns only its own fields of a file). */
export const seasonRuns = (store: Store) => runs(store);
export const putSeasonRun = (store: Store, run: SeasonRun, now: number) => put(store, run, now);
/** A tap of the show on its way here ("OK", "Put it back", "Use this one instead"). */
export const seasonFlightBusy = (seriesId: number) => running.has(seriesId);
export const seasonRunOf = (store: Store | undefined, seriesId: number, season: number): SeasonRun | null =>
  (store ? runs(store).filter((r) => r.seriesId === seriesId && r.season === season).sort((a, b) => b.at - a.at)[0] : null) ?? null;

/** One OK per show at a time (two taps, two devices, two seasons of one show); one tick at a time. */
const running = new Set<number>();
let ticking = false;

type Read = { series: { title?: string; year?: number; path?: string; runtime?: number }; eps: LibEpisode[]; files: LibFile[]; importedAs: Map<number, string[]> };
async function readAll(engine: Pick<ArrClient, 'get'>, seriesId: number): Promise<Read | null> {
  const [series, eps, files, history] = await Promise.all([
    engine.get<Read['series']>(`/series/${seriesId}`, LOOK_MS).catch(() => null),
    engine.get<LibEpisode[]>(`/episode?seriesId=${seriesId}`, LOOK_MS).catch(() => null),
    engine.get<LibFile[]>(`/episodefile?seriesId=${seriesId}`, LOOK_MS).catch(() => null),
    engine.get<ImportRecord[]>(`/history/series?seriesId=${seriesId}&eventType=3`, LOOK_MS).catch(() => null),
  ]);
  // Every read, or nothing moves: a file's names are what tells what it holds.
  if (!series || !Array.isArray(eps) || !Array.isArray(files) || !Array.isArray(history)) return null;
  return { series, eps, files, importedAs: importedNames(history) };
}

/** The library's own files of the season, each to the episode its title names; what may be sent, and why not. */
const qualityOf = (f: LibFile) => ((f.quality as { quality?: { name?: string } } | undefined)?.quality?.name ?? null);
function planLibrary(r: Read, seriesId: number, season: number, sizes?: SizeIndex | null): SeasonFile[] {
  const { eps, files: all, importedAs } = r;
  const seriesPath = (r.series.path ?? '').replace(/\/+$/, '');
  const pathOf = (f: LibFile) => f.path || `${seriesPath}/${f.relativePath ?? ''}`;
  const files: (SeasonFile & { fileId: number })[] = [];
  for (const f of all) {
    const at = eps.filter((e) => e.episodeFileId === f.id).sort((a, b) => a.episodeNumber - b.episodeNumber);
    if (!at.length || at[0].seasonNumber !== season) continue;
    const read = readFile(f, at, eps, importedAs, sizes);
    const base: SeasonFile & { fileId: number } = { fileId: f.id, path: pathOf(f), name: path.posix.basename(pathOf(f)), size: f.size ?? null, to: [], named: label(pe(at[0])), state: 'unsure', replaces: [], engineSays: null, at: at.map(ie), told: null, leaves: [], quality: qualityOf(f) };
    if (!read || read === 'noTitle') {
      files.push({ ...base, why: 'its names carry no single episode title' });
      continue;
    }
    const told = { ...base, told: read.name, ...(read.bySize ? { bySize: true as const } : {}), ...(read.byCount ? { byCount: true as const } : {}) };
    if (read.holds.some((h) => h.seasonNumber !== season)) files.push({ ...told, why: 'its title is of an episode of another season' });
    else if (read.holds.some((h) => at.some((a) => a.id === h.id))) {
      // Its title names more episodes than it sits in (a joined two-part story in one part): it may go to all of them.
      const extra = read.holds.some((h) => !at.some((a) => a.id === h.id));
      files.push({ ...told, to: read.holds.map(ie), state: 'inPlace', ...(extra ? { widen: true as const } : {}) });
    } else files.push({ ...told, to: read.holds.map(ie), state: 'send' });
  }
  // Two files to one episode: neither is sure. (A joined story counts only the episodes it sits in yet.)
  const counted = (f: SeasonFile) => (f.widen ? f.to.filter((e) => f.at.some((a) => a.id === e.id)) : f.to);
  const count = new Map<number, number>();
  for (const f of files.filter((x) => x.state === 'send' || x.state === 'inPlace')) for (const e of counted(f)) count.set(e.id, (count.get(e.id) ?? 0) + 1);
  for (const f of files) {
    if ((f.state === 'send' || f.state === 'inPlace') && counted(f).some((e) => (count.get(e.id) ?? 0) > 1)) {
      f.state = 'unsure';
      delete f.widen;
      f.why = 'another file of the season goes to the same episode';
    }
  }
  // A joined story goes to its other part too, unless another file of the plan takes that part (then it stays in place).
  for (const f of files.filter((x) => x.widen)) {
    if (f.state !== 'inPlace') continue;
    // Every other file that says it holds that part counts, an unsure one too (review, Nov 28): two files saying "Part 2"
    // are each unsure, and the joined story must not be put over what one of them may be.
    const taken = f.to.some((e) => !f.at.some((a) => a.id === e.id) && files.some((g) => g !== f && g.to.some((x) => x.id === e.id)));
    if (taken) {
      f.to = f.to.filter((e) => f.at.some((a) => a.id === e.id));
      delete f.widen;
    } else f.state = 'send';
  }
  return files;
}

/**
 * What each sent file replaces, and which must stay: the file now in a target episode must be one of the files sent (it
 * leaves for the holding folder first), one the owner sets aside (`aside`), or none; else the engine would delete it.
 * Asked again until nothing changes.
 */
function settle(files: SeasonFile[], eps: LibEpisode[], fileIdOf: Map<string, number>, aside: Set<string>) {
  const byId = new Map(eps.map((e) => [e.id, e]));
  const byFile = new Map(files.map((f) => [fileIdOf.get(f.path)!, f]));
  for (let changed = true; changed; ) {
    changed = false;
    const moving = new Map(files.filter((f) => f.state === 'send' || aside.has(f.path)).map((f) => [fileIdOf.get(f.path)!, f]));
    for (const f of files.filter((x) => x.state === 'send')) {
      const own = fileIdOf.get(f.path);
      const targets = f.to.map((x) => byId.get(x.id)!);
      const stays = targets.find((e) => e.episodeFileId && !moving.has(e.episodeFileId));
      if (stays) {
        changed = true;
        if (f.widen) {
          // The joined story stays where it is (its other part keeps its file).
          f.state = 'inPlace';
          f.to = f.to.filter((e) => f.at.some((a) => a.id === e.id));
          f.replaces = [];
          delete f.widen;
          continue;
        }
        f.state = 'kept';
        f.stays = true;
        f.staysAt = stays.id;
        f.replaces = [];
        // The file there, by its library name, is this very episode (another release of it): it holds it already.
        const there = byFile.get(stays.episodeFileId!);
        const named = there && !there.told ? matchByTitle(path.posix.basename(there.path), eps) : null;
        if (named?.sure && named.episodes.some((e) => e.id === stays.id)) {
          f.same = { quality: there!.quality ?? null };
          f.why = `the file now in ${label(pe(stays))} is, by its library name, the same episode${there!.quality ? ` (${there!.quality})` : ''}: this one is not sent`;
        } else f.why = `the file now in ${label(pe(stays))} is not moved with it, and the shows engine would delete it`;
        continue;
      }
      f.replaces = targets
        .filter((e) => e.episodeFileId !== own)
        .map((e) => {
          const there = e.episodeFileId ? moving.get(e.episodeFileId)! : null;
          if (there && aside.has(there.path)) return { episode: ie(e), holds: null, aside: true as const };
          return { episode: ie(e), holds: there ? there.to.map((x) => ({ season: x.season, number: x.number, title: x.title ?? '' })) : [] };
        });
    }
  }
  const filled = new Set(files.filter((f) => f.state === 'send' || f.state === 'inPlace').flatMap((f) => f.to.map((e) => e.id)));
  for (const f of files) f.leaves = f.state === 'send' || aside.has(f.path) ? f.at.filter((e) => !filled.has(e.id)) : [];
}

/**
 * The plan with the files the owner asked to set aside: only a file that cannot be told, and only while a file of the
 * plan goes to its episode (else setting it aside would move it for nothing). Asked again until that holds.
 */
function settleWithAside(initial: SeasonFile[], eps: LibEpisode[], fileIdOf: Map<string, number>, asked: string[], bringable: Set<number> = new Set()): { files: SeasonFile[]; aside: Set<string> } {
  // A file that cannot be told; or (Nov 29) any unsure file standing in an episode a file of a download can be brought
  // into (a second copy of another story, e.g. an HDTV release that came separately, in the place of a story the library
  // does not have at all).
  const untold = (f: SeasonFile) => f.state === 'unsure' && (!f.told || f.at.some((a) => bringable.has(a.id)));
  const bringsTo = (t: SeasonFile) => t.at.some((a) => bringable.has(a.id));
  let active = new Set(asked.filter((p) => initial.some((f) => f.path === p && untold(f))));
  for (;;) {
    const files = structuredClone(initial);
    settle(files, eps, fileIdOf, active);
    const goesTo = (t: SeasonFile) => files.some((g) => g.state === 'send' && g.to.some((e) => t.at.some((a) => a.id === e.id)));
    const used = new Set([...active].filter((p) => goesTo(files.find((f) => f.path === p)!) || bringsTo(files.find((f) => f.path === p)!)));
    if (used.size === active.size) {
      for (const t of files.filter(untold)) {
        const meant = files.find((g) => (g.state === 'send' || (g.stays && g.staysAt != null)) && g.to.some((e) => t.at.some((a) => a.id === e.id)) && (g.state === 'send' || t.at.some((a) => a.id === g.staysAt)));
        if (!meant && bringsTo(t)) t.asideOffer = true;
        if (meant) {
          t.asideOffer = true;
          // Said plainly when it is, by its library name, the same episode in another (maybe better) quality.
          const named = matchByTitle(path.posix.basename(t.path), eps);
          if (named.sure && named.episodes.some((e) => meant.to.some((x) => x.id === e.id))) t.asideSame = { quality: t.quality ?? null, incoming: meant.quality ?? null };
        }
        if (active.has(t.path)) t.aside = true;
      }
      return { files, aside: active };
    }
    active = used;
  }
}

/**
 * The folder the shows engine is asked about for a file of a torrent it let go: the file's own folder when the torrent has
 * folders (never the whole downloads folder, which a torrent of one file lies in: then the file itself is asked, which
 * the engine reads as one file). A path with `..` or not absolute: none.
 */
function oneFolder(t: TorrentFile): string | null {
  const p = t.enginePath!;
  if (!p.startsWith('/') || p.split('/').includes('..')) return null;
  const inside = (t.path ?? '').includes('/');
  return inside ? path.posix.dirname(p) : p;
}

/**
 * The torrent files that are the only copy of an episode of the season: the name's title is that one episode (within the
 * season its name says, `matchByTitle`), its size is no library file's (a file of the library already is it), and the
 * shows engine's manual import knows it in that download (`/manualimport?downloadId=`, so it can be imported from
 * there), or, once the engine let the download go from its queue, in the folder the file lies in (`folder=`). The
 * largest such file per episode. The engine silent for a download: nothing offered from it (rule 6).
 */
/**
 * Why a file of a download that names a missing episode (by its title) is not offered to bring it: said on the sheet, on
 * the episode's row and in the report (Nov 29, 0.9.339: the owner saw nothing and could not tell why).
 */
export type BringRefusal = 'waiting_run' | 'not_whole' | 'progress_unknown' | 'too_small' | 'other_show' | 'not_known' | 'not_episode' | 'inside_show' | 'other_disk' | 'plex_other' | 'number_unsure';
/** `size` and `others` (the smallest and largest of its pack's other videos): said for a file the engine calls a sample. */
export type BringRefused = { episode: Ep; name: string; why: BringRefusal; size?: number; others?: [number, number] };
const REFUSAL_WORDS: Record<BringRefusal, string> = {
  waiting_run: 'waits for the bring before it (one run per show at a time)',
  not_whole: 'not downloaded whole yet',
  progress_unknown: 'the download program did not say whether it is downloaded whole',
  other_show: "the shows engine says it belongs to another show",
  too_small: 'too small to be the whole episode',
  not_known: "the shows engine's manual import does not list it",
  not_episode: 'the shows engine calls it a sample or an unfinished file',
  inside_show: "it lies inside the show's own folder",
  other_disk: "it is on another disk than the show (it would be copied whole, not linked)",
  plex_other: 'Plex counts this season otherwise than the shows engine',
  number_unsure: "its name carries the episode's number but no title, and that number cannot be trusted here (Plex not known to count the show as the shows engine, or the pack's files not one episode each)",
};
export const refusalWords = (w: BringRefusal) => REFUSAL_WORDS[w];

const middle = (sorted: number[]) => (sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0);
/** Below this much per minute of the episode's running time no standard-definition file is a whole episode (an old 4:3
 * XviD rip runs about 4 MB a minute; half of that is still an episode, a few minutes of it is not). */
const SD_BYTES_PER_MINUTE = 2 * 1024 * 1024;
const SD_NAME = /(?:^|[^a-z0-9])(?:dvd ?rip|dvd(?:5|9)?|xvid|divx|480p|576p|sdtv|pdtv)(?:$|[^a-z0-9])/i;
const HD_NAME = /(?:^|[^a-z0-9])(?:720p|1080p|2160p|4k|uhd)(?:$|[^a-z0-9])/i;
/**
 * The size below which a download's file is a cut, not the episode. A file of a pack (three or more other videos in its
 * torrent) is measured against its own pack: half their middle size (one encode, one making). A single file whose name
 * says standard definition, by the episode's running time. Anything else, as before: half the season's library files.
 */
function smallest(t: TorrentFile & { path: string }, all: TorrentFile[], libMedian: number, runtime?: number): number {
  const sibling = all
    .filter((x) => x.hash === t.hash && (x.path ?? x.name) !== t.path && VIDEO_EXT.test(x.name) && !EXTRA.test(x.path ?? x.name))
    .map((x) => x.size)
    .sort((a, b) => a - b);
  if (sibling.length >= 3) return middle(sibling) / 2;
  const name = t.path;
  if (runtime && runtime > 0 && SD_NAME.test(name) && !HD_NAME.test(name)) return runtime * SD_BYTES_PER_MINUTE;
  return libMedian / 2;
}

/** One episode number in a name: its season and number; null with none, or with two ("S04E04E05", "S04E04-05"). */
const ONE_EP = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})/gi;
export function oneEpisode(name: string): { season: number; number: number } | null {
  const all = [...name.matchAll(ONE_EP)];
  if (all.length !== 1) return null;
  const m = all[0];
  const after = name.slice(m.index! + m[0].length);
  if (/^[ ._&-]*e\d{1,3}/i.test(after) || /^[ ._]?-[ ._]?\d{1,3}(?![\dpi])/i.test(after)) return null;
  return { season: Number(m[1]), number: Number(m[2]) };
}
/** An episode the shows engine knows no title of yet ("TBA", "TBD" or none). */
const untitled = (t?: string | null) => !t?.trim() || /^(?:tba|tbd)$/i.test(t.trim());
const gb = (b: number) => (b / 1024 ** 3).toFixed(2);

/**
 * The videos of a torrent beside one file (its pack's other videos, never a sample or an extra), by size: the smallest and
 * the largest, when there are three or more of them.
 */
function packRange(t: TorrentFile & { path: string }, all: TorrentFile[]): [number, number] | null {
  const others = all.filter((x) => x.hash === t.hash && (x.path ?? x.name) !== t.path && VIDEO_EXT.test(x.name) && !EXTRA.test(x.path ?? x.name)).map((x) => x.size);
  return others.length >= 3 ? [Math.min(...others), Math.max(...others)] : null;
}

/**
 * Whether a file of a torrent may be read by the number in its name (Dec 6, the owner's Israeli show: two private site season
 * packs named "<Show>.S04E01.1080p.WEB-DL…", no title in any name, and every episode of those seasons "TBA" in the shows
 * engine, so no title can ever match). Only when every one of these holds; `why` says which did not, for a file that
 * would otherwise have been read so:
 *  - the name carries one SxxEyy of this season and no title after it, and the engine has no title for any episode of the
 *    season (where titles exist, the title rule alone decides);
 *  - the torrent is a whole-show or season pack job of THIS show (`packs.series`: the owner's take, or packs first), and
 *    its release is about the show (`aboutShow`: its words first, no other show's year);
 *  - each of the pack's videos (never a sample or an extra) names one episode, and no two of a season the same number.
 * Plex counting the show as the engine is asked in `plan` (one Plex ask for the season). The guards of every bring then
 * apply as they are: a whole file of a sane size, known to the engine's look and not a sample (but see `sampleButWhole`),
 * on the show's disk, into an episode with no file, a Copy import.
 */
function byNumber(store: Store, seriesId: number, r: Read, season: number, t: TorrentFile & { path: string }, all: TorrentFile[]): { ok: true } | { ok: false; why: string } | null {
  const one = oneEpisode(t.name);
  if (!one || one.season !== season || titleInName(t.name)) return null;
  const inSeason = r.eps.filter((x) => x.seasonNumber === season);
  if (!inSeason.length || !inSeason.every((x) => untitled(x.title))) return null;
  const show = r.series.title ?? '';
  const job = (store.get<SeriesPackJob[]>('packs.series') ?? []).find((j) => j.seriesId === seriesId && j.hash?.toLowerCase() === t.hash?.toLowerCase());
  if (!job) return null; // not a pack of this show: never read by number (no refusal: it was never this show's pack)
  if (!aboutShow(job.title, show, r.series.year)) return { ok: false, why: 'the pack is not about this show by its name' };
  const videos = all.filter((x) => x.hash === t.hash && VIDEO_EXT.test(x.name) && !EXTRA.test(x.path ?? x.name));
  const seen = new Set<string>();
  for (const v of videos) {
    const e = oneEpisode(path.posix.basename(v.name));
    if (!e) return { ok: false, why: `the pack's file ${path.posix.basename(v.name)} does not name one episode` };
    const k = `${e.season}:${e.number}`;
    if (seen.has(k)) return { ok: false, why: `two files of the pack name S${String(e.season).padStart(2, '0')}E${String(e.number).padStart(2, '0')}` };
    seen.add(k);
  }
  return { ok: true };
}

async function bringCandidates(deps: SeasonDeps, seriesId: number, r: Read, season: number, tf: TorrentFile[]): Promise<{ cands: Map<number, BringSource>; refused: BringRefused[]; numbered: Set<number> }> {
  const numbered = new Set<number>();
  const libSizes = new Set(r.files.map((f) => f.size).filter((x): x is number => typeof x === 'number'));
  const now = (deps.now ?? Date.now)();
  // Every file that names the episode, the largest first: one refused (another show's) leaves the next its chance.
  const want = new Map<number, TorrentFile[]>();
  const refused: BringRefused[] = [];
  // A file smaller than half the season's usual episode file is no episode (a cut, a preview): review, Nov 29. "Usual" is
  // judged among files of the same making (Dec 3, the owner's 1990 show: a whole-series DVD pack of 350 MB XviD files was
  // refused episode by episode, measured against the season's 1080p library files of 3-4 GB).
  const seasonSizes = r.files.filter((f) => f.seasonNumber === season && typeof f.size === 'number').map((f) => f.size!).sort((a, b) => a - b);
  const median = middle(seasonSizes);
  const tooSmall = (t: TorrentFile & { path: string }) => t.size < smallest(t, tf, median, r.series.runtime);
  for (const raw of tf) {
    const t = { ...raw, name: path.posix.basename(raw.name), path: raw.path ?? raw.name };
    if (!t.hash || !VIDEO_EXT.test(t.name) || libSizes.has(t.size)) continue;
    // Never a sample, a trailer or an extra (by its name or its folder).
    if (EXTRA.test(raw.path ?? raw.name)) continue;
    // A name with two episode numbers is a joined file of two stories: never brought as one episode (review, Nov 29).
    if (/(?:^|[^a-z0-9])s\d{1,2}[ ._-]?e\d{1,3}[ ._&-]*e\d{1,3}/i.test(t.name)) continue;
    const m = matchByTitle(t.name, r.eps);
    let e = (m.sure && m.episodes.length === 1 ? m.episodes[0] : null) as (LibEpisode & { airDateUtc?: string | null }) | null;
    if (!e && m.titles === 0) {
      // No title of the season found in it at all: the same title written another way (a leading "The", a censored word,
      // accents, "a" for "the", "QLess" for "Q-Less"), the same words only - never "one starts the other" ("Homecoming"
      // is not "Homecoming Day"). Exactly one episode of the season, or none. A name with two titles is never read so.
      const told = titleInName(t.name);
      const same = told && told.season === season ? r.eps.filter((x) => x.seasonNumber === season && x.title && sameTitleWords(told.title, x.title)) : [];
      if (same.length === 1) e = same[0];
    }
    if (!e && m.titles === 0) {
      const n = byNumber(deps.store, seriesId, r, season, t, tf);
      const one = n ? oneEpisode(t.name)! : null;
      const at = one ? r.eps.find((x) => x.seasonNumber === season && x.episodeNumber === one.number) : undefined;
      // Never over a file: only an episode the engine has no file for is read by number.
      if (n && at && !at.episodeFileId && !at.hasFile) {
        if (n.ok) {
          e = at;
          numbered.add(at.id);
          deps.log(`Put each file in its own episode: ${t.name} read as ${label(pe(at))} by the number in its name (the season's titles are not known; the pack is this show's)`);
        } else {
          refused.push({ episode: ie(at), name: t.name, why: 'number_unsure' });
          deps.log(`Put each file in its own episode: ${t.name} not read by its number: ${n.why}`);
          continue;
        }
      }
    }
    if (!e) continue;
    if (e.seasonNumber !== season || (e.airDateUtc && Date.parse(e.airDateUtc) > now)) continue;
    // Only a file downloaded whole, and long enough to be the episode: else said why.
    if (t.progress !== 1 || tooSmall(t)) {
      refused.push({ episode: ie(e), name: t.name, why: typeof t.progress !== 'number' ? 'progress_unknown' : t.progress < 1 ? 'not_whole' : 'too_small' });
      continue;
    }
    want.set(e.id, [...(want.get(e.id) ?? []), t].sort((a, b) => b.size - a.size));
  }
  const out = new Map<number, BringSource>();
  const looks = new Map<string, LookItem[] | null>();
  const failed = new Map<string, string>();
  // Never with the series' id: Sonarr 4.0.20's GET /manualimport, given a series id, answers that show's files ALREADY IN
  // THE LIBRARY whatever folder or download is named (`ManualImportController.GetMediaFiles`; manualimport.ts `look` says
  // so since Nov 27). That is why 0.9.335 to 0.9.339 never offered the owner's three episodes (Nov 29, 16:08): the
  // download's file was never in the answer. The import itself names the series and the episode.
  const look = async (key: string, q: string) => {
    if (!looks.has(key)) {
      const items = await deps.engine.get<LookItem[]>(`/manualimport?${q}&filterExistingFiles=false`, LOOK_MS).catch((err: unknown) => {
        failed.set(key, err instanceof HttpError ? `HTTP ${err.status}` : err instanceof Error ? err.message.slice(0, 80) : String(err));
        return null;
      });
      looks.set(key, Array.isArray(items) ? items : null);
    }
    return looks.get(key) ?? null;
  };
  const seriesPath = (r.series.path ?? '').replace(/\/+$/, '');
  for (const [epId, ts] of want) for (const t of ts) {
    if (out.has(epId)) break;
    const hash = t.hash!;
    const e = r.eps.find((x) => x.id === epId)!;
    const refuse = (why: BringRefusal) => {
      refused.push({ episode: ie(e), name: t.name, why });
      deps.log(`Put each file in its own episode: ${t.name} (${label(pe(e))}) not offered to bring: ${REFUSAL_WORDS[why]}`);
    };
    // The engine's own look must not call it a sample or an unfinished file. Its other refusals ("already imported",
    // "matches another episode", "unknown series") are expected here: the file is sent with the series and episode named.
    const named = (items: LookItem[] | null) => items?.find((i) => path.posix.basename(i.path) === t.name && (i.size == null || i.size === t.size));
    const whole = (i: LookItem | undefined) => (i && !(i.rejections ?? []).some((x) => NOT_EPISODE.test(x.reason ?? '')) ? i : undefined);
    let seen = named(await look(`id:${hash}`, `downloadId=${encodeURIComponent(hash.toUpperCase())}`));
    // Not listed by its download (a download the engine already imported or let go, tracked again after its restart, has
    // no import path kept, and the look fails): asked by the folder the file lies in, as the engines see it (no download
    // id, so nothing counts the torrent as handled). Only a folder on a library disk outside the show's own folder.
    const folder = !seen && t.enginePath ? oneFolder(t) : null;
    if (folder && diskRootOf(folder) && !(seriesPath && (folder === seriesPath || folder.startsWith(`${seriesPath}/`)))) {
      seen = named(await look(`folder:${folder}`, `folder=${encodeURIComponent(folder)}`));
      if (seen && seen.path !== t.enginePath) seen = undefined; // the very file of the torrent, nothing else of that name
      const why = failed.get(`id:${hash}`);
      if (why && !failed.has(`said:${hash}`)) {
        failed.set(`said:${hash}`, '');
        deps.log(`Put each file in its own episode: the shows engine's look at download ${hash.slice(0, 8)} failed (${why}); its folder asked instead`);
      }
    }
    if (!seen) {
      refuse('not_known');
      continue;
    }
    // The looks name no series (review, Nov 29): the engine's reading of the file must not be another show's (a spin-off
    // whose name starts with this show's, with the same episode title).
    const said = (seen as LookItem & { series?: { id?: number } }).series?.id;
    if (said != null && said !== seriesId) {
      refuse('other_show');
      continue;
    }
    let item = whole(seen);
    if (!item) {
      // The engine calls a file a sample by the running time it reads in it (Dec 6: the owner's S02E01, a file of its pack's
      // size, called "Sample"). Not believed only when that is its one such reason and its size is within its pack's other
      // videos (90 % of the smallest to 110 % of the largest, three of them at least); else refused, its size said.
      const range = packRange({ ...t, path: t.path ?? t.name }, tf);
      const notEp = (seen.rejections ?? []).map((x) => x.reason ?? '').filter((x) => NOT_EPISODE.test(x));
      const sampleOnly = notEp.length > 0 && notEp.every((x) => /^sample$/i.test(x.trim()));
      if (sampleOnly && range && t.size >= range[0] * 0.9 && t.size <= range[1] * 1.1) {
        deps.log(`Put each file in its own episode: the shows engine calls ${t.name} a sample, but its size (${gb(t.size)} GB) is within its pack's other files (${gb(range[0])}-${gb(range[1])} GB): offered as the episode`);
        item = seen;
      } else {
        refused.push({ episode: ie(e), name: t.name, why: 'not_episode', size: t.size, ...(range ? { others: range } : {}) });
        deps.log(`Put each file in its own episode: ${t.name} (${label(pe(e))}) not offered to bring: ${REFUSAL_WORDS.not_episode} (its size ${gb(t.size)} GB${range ? `; the pack's other files ${gb(range[0])}-${gb(range[1])} GB` : ''})`);
        continue;
      }
    }
    // Never a file inside the show's own folder, however it was found: the engine would take it for a library file and
    // import it where it lies, never moved nor renamed.
    if (seriesPath && (item.path === seriesPath || item.path.startsWith(`${seriesPath}/`))) {
      refuse('inside_show');
      continue;
    }
    // Only from the show's own disk: Copy is then a link (no room taken, the download keeps sharing). From another disk
    // the engine would copy the whole file, with no check of the room on the show's disk (review, Nov 29).
    if (!diskRootOf(item.path) || diskRootOf(item.path) !== diskRootOf(seriesPath)) {
      refuse('other_disk');
      continue;
    }
    out.set(epId, { hash, name: t.name, size: t.size, path: item.path, download: (t.path ?? '').includes('/') ? t.path!.split('/')[0] : t.name.replace(VIDEO_EXT, ''), quality: item.quality, languages: item.languages, releaseGroup: item.releaseGroup });
  }
  // A refusal of an episode that another file of a download does bring is no refusal.
  return { cands: out, refused: refused.filter((x) => !out.has(x.episode.id)), numbered: new Set([...numbered].filter((id) => out.has(id))) };
}

/** The offers of the plan: each candidate whose episode ends with no file, or would if the file there were set aside. */
function bringOffers(files: SeasonFile[], eps: LibEpisode[], aside: Set<string>, cands: Map<number, BringSource>): BringOffer[] {
  const filled = new Set(files.filter((f) => f.state === 'send' || f.state === 'inPlace').flatMap((f) => f.to.map((e) => e.id)));
  const out: BringOffer[] = [];
  for (const [epId, c] of cands) {
    if (filled.has(epId)) continue;
    const e = eps.find((x) => x.id === epId);
    if (!e) continue;
    const occ = files.find((f) => f.at.some((a) => a.id === epId));
    if (e.episodeFileId && !occ) continue; // a file of the library not read here: nothing is put over it
    const empty = !e.episodeFileId || (!!occ && (occ.state === 'send' || aside.has(occ.path)));
    const maybe = !empty && !!occ && occ.state === 'unsure' && !!occ.asideOffer;
    if (!empty && !maybe) continue;
    out.push({ key: `${c.hash}/${c.name}`, hash: c.hash, name: c.name, size: c.size, episode: ie(e), ready: empty, ...(c.download ? { download: c.download } : {}), ...(maybe ? { needsAside: occ!.path } : {}) });
  }
  return out.sort((a, b) => a.episode.number - b.episode.number);
}

/** Plex's numbering of the season differs from the engine's (`compareNumbering`); not asked or silent: false. */
async function plexEpisodesOf(plex: PlexAsk, read: Read) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), PLEX_ASK_MS)));
  const series = read.series as { title?: string; year?: number; tvdbId?: number };
  return Promise.race([plex({ tvdbId: series.tvdbId ?? null, title: series.title ?? null, year: series.year ?? null }).catch(() => null), late]).finally(() => clearTimeout(timer));
}
/**
 * Whether Plex counts the season otherwise than the engine (`season`), and whether it is KNOWN to count the show as the
 * engine (`alike`: at least one season compared by its titles, and none that differs). A season the engine has no titles
 * for cannot be compared itself, nor can one with no file in Plex; Plex counts a show in one order, so its other seasons
 * stand for it. Asked once.
 */
async function plexCounts(plex: PlexAsk, read: Read, season: number): Promise<{ season: 'yes' | 'no' | 'unknown'; alike: boolean }> {
  const eps = await plexEpisodesOf(plex, read);
  if (!eps) return { season: 'unknown', alike: false };
  const cmp = compareNumbering(read.eps, eps);
  return { season: cmp.find((x) => x.season === season)?.differs ? 'yes' : 'no', alike: cmp.some((x) => x.comparable) && !cmp.some((x) => x.differs) };
}

async function plan(deps: SeasonDeps, seriesId: number, season: number, asked: string[] = []): Promise<{ ok: true; proposal: SeasonProposal; read: Read; fileIdOf: Map<string, number>; aside: Set<string>; bringSources: Map<number, BringSource> } | { ok: false; why: 'unknown' | 'no_files' }> {
  const read = await readAll(deps.engine, seriesId);
  if (!read) return { ok: false, why: 'unknown' };
  // The show's torrents' files (not answered: only those ways of telling are missing): a file no name of which carries a
  // title is told by its size, and an episode that ends with no file may be brought from one of them.
  const tf = deps.torrents ? await deps.torrents(read.series.title ?? '').catch(() => null) : null;
  const initial = planLibrary(read, seriesId, season, tf ? sizeIndex(tf, read.eps) : null);
  const fileIdOf = new Map((initial as (SeasonFile & { fileId: number })[]).map((f) => [f.path, f.fileId]));
  for (const f of initial) delete (f as { fileId?: number }).fileId;
  const found = tf ? await bringCandidates(deps, seriesId, read, season, tf) : { cands: new Map<number, BringSource>(), refused: [] as BringRefused[], numbered: new Set<number>() };
  // A season with no file in the library has nothing to put in place, but its episodes may still be brought from a
  // download (Dec 6: a season pack whose import took none of its five files); with neither, there is no sheet.
  if (!initial.length && !found.cands.size && !found.refused.length) return { ok: false, why: 'no_files' };
  const cands = found.cands;
  const refused = found.refused;
  // Brought under the engine's number, a file shows in Plex at that number: where Plex counts the season otherwise, it
  // would show under another story. Plex not asked or silent: the engine's title alone (the library's name follows it).
  const counts = cands.size && deps.plex ? await plexCounts(deps.plex, read, season) : null;
  const plexOn = cands.size ? (counts?.season ?? 'unknown') : 'no';
  // A file read by its number alone (no title to follow) only where Plex is KNOWN to count the show as the engine.
  if (plexOn !== 'yes' && !counts?.alike && found.numbered.size) {
    deps.log(`Put each file in its own episode: ${read.series.title ?? seriesId} season ${season} - Plex is not known to count the show as the shows engine (${counts ? 'no season compared alike' : 'not asked or silent'}); nothing brought by its number`);
    for (const id of found.numbered) {
      refused.push({ episode: ie(read.eps.find((x) => x.id === id)!), name: cands.get(id)!.name, why: 'number_unsure' });
      cands.delete(id);
    }
  }
  if (plexOn === 'yes') {
    deps.log(`Put each file in its own episode: Plex counts ${read.series.title ?? seriesId} season ${season} otherwise than the shows engine; nothing brought from a download until they count the same way`);
    for (const [id, c] of cands) refused.push({ episode: ie(read.eps.find((x) => x.id === id)!), name: c.name, why: 'plex_other' });
    cands.clear();
  }
  if (plexOn === 'unknown') deps.log(`Put each file in its own episode: Plex could not be asked how it counts ${read.series.title ?? seriesId} season ${season}; what may be brought is not checked with Plex`);
  const settled = settleWithAside(initial, read.eps, fileIdOf, asked, new Set(cands.keys()));
  const files = settled.files;
  let aside = settled.aside;
  // Plex first: when Plex already shows each file to send as the episode its title names, moving them would put it out
  // of step (placebytitle.ts `plexNumbering`, matched by the name that carries the title, and the file's size).
  const plexSays = await plexNumbering(deps.engine, seriesId, files.map((f) => ({ ...f, name: f.told ?? f.name, at: f.at })), deps.plex, { eps: read.eps, at: (f) => ((f as { at?: Ep[] }).at ?? []).map((e) => e.number) });
  if (plexSays.held.includes(season)) {
    for (const f of files.filter((x) => x.state === 'send')) {
      f.state = 'kept';
      f.plexRight = true;
      f.replaces = [];
      f.why = 'Plex already shows this file as the episode its title names: moving it would put Plex out of step';
    }
    // Nothing moves: nothing is set aside either.
    aside = new Set();
    for (const f of files) {
      delete f.aside;
      delete f.asideOffer;
    }
    settle(files, read.eps, fileIdOf, aside);
  }
  const title = read.series.title ?? null;
  const bring = plexSays.held.includes(season) ? [] : bringOffers(files, read.eps, aside, cands);
  // Refused only for an episode with no file now (the sheet and its row say why); kept for the report (rule: say why).
  const bringRefused = refused.filter((x) => !read.eps.find((e) => e.id === x.episode.id)?.episodeFileId);
  noteRefused(deps.store, seriesId, season, read.series.title ?? null, bringRefused, (deps.now ?? Date.now)());
  return { ok: true, read, fileIdOf, aside, bringSources: cands, proposal: { kind: 'tv', source: 'library', hash: '', seriesId, season, title, files, plexHeld: plexSays.held, ...(plexSays.unknown ? { plexUnknown: true as const } : {}), ...(plexSays.renumbering ? { plexRenumbering: true as const } : {}), bring, ...(plexOn === 'unknown' && bring.length ? { bringPlexUnknown: true as const } : {}), ...(bringRefused.length ? { bringRefused } : {}) } };
}

/** The last refusals of each season (what a download has but cannot be brought, and why), for the report; 7 days. */
export const BRING_REFUSED_KEY = 'bring.refused';
type RefusedNote = { seriesId: number; season: number; show: string | null; at: number; items: BringRefused[] };
export function noteRefused(store: Store, seriesId: number, season: number, show: string | null, items: BringRefused[], now: number) {
  const all = store.get<RefusedNote[]>(BRING_REFUSED_KEY) ?? [];
  const others = all.filter((x) => !(x.seriesId === seriesId && x.season === season) && now - x.at < 7 * 86_400_000);
  if (!items.length && others.length === all.length) return;
  store.set(BRING_REFUSED_KEY, items.length ? [...others, { seriesId, season, show, at: now, items }] : others);
}
/** The report's lines: each season's files a download has for a missing episode, not offered, with the reason. */
export function bringRefusedReport(get: <T>(key: string) => T | null): string {
  const all = (get<RefusedNote[]>(BRING_REFUSED_KEY) ?? []).sort((a, b) => b.at - a.at);
  if (!all.length) return 'none in 7 days';
  return all.flatMap((n) => [`${new Date(n.at).toISOString().slice(0, 16)}Z ${n.show ?? n.seriesId} ${sNN(n.season)}: ${n.items.length} file(s) of a download not offered to bring`, ...n.items.map((x) => `  ${label(x.episode)}: ${x.name} — ${REFUSAL_WORDS[x.why]}${x.size != null ? ` (its size ${gb(x.size)} GB${x.others ? `; the pack's other files ${gb(x.others[0])}-${gb(x.others[1])} GB` : ''})` : ''}`)]).join('\n');
}

/**
 * What "Bring it from the download" needs of the season's plan (engines/bringfrom.ts): the episodes that can be brought
 * now, and whether files of the library would move first (then only the season's sheet does it, with the owner's OK).
 */
export type SeasonPlan = Awaited<ReturnType<typeof plan>>;
export async function seasonBringPlan(deps: SeasonDeps, seriesId: number, season: number): Promise<{ ok: true; ready: BringOffer[]; refused: BringRefused[]; sending: number; title: string | null; planned: SeasonPlan } | { ok: false; why: 'unknown' | 'no_files' }> {
  const p = await plan(deps, seriesId, season);
  if (!p.ok) return p;
  return { ok: true, ready: p.proposal.bring.filter((b) => b.ready), refused: p.proposal.bringRefused ?? [], sending: p.proposal.files.filter((f) => f.state === 'send').length, title: p.proposal.title ?? null, planned: p };
}
/** The open run of a show and the episodes it is bringing from a download (none: null). */
export function openBringOf(store: Store, seriesId: number): { season: number; at: number; episodeIds: number[] } | null {
  const r = runs(store).find((x) => x.seriesId === seriesId && open(x));
  return r ? { season: r.season, at: r.at, episodeIds: (r.bring ?? []).filter((b) => !b.end).flatMap((b) => b.episodeIds) } : null;
}
/** A run by its show, season and start (null: forgotten); for what a bring ended as. */
export const seasonRunAt = (store: Store, seriesId: number, season: number, at: number): SeasonRun | null => runs(store).find((r) => r.seriesId === seriesId && r.season === season && r.at === at) ?? null;
/** Whether a run of the show is open now (one at a time per show, `seasonConfirm`). */
export const showRunOpen = (store: Store, seriesId: number) => runs(store).some((r) => r.seriesId === seriesId && open(r));
export const runIsOpen = (r: SeasonRun) => open(r);

/** The pack of this season still in the shows engine's queue, if any (its files are linked in by their titles). */
async function packOf(deps: SeasonDeps, seriesId: number, season: number): Promise<string | null | 'unknown'> {
  const q = await deps.engine.get<{ records?: { downloadId?: string; seriesId?: number; seasonNumber?: number; episode?: { seasonNumber?: number } }[] }>('/queue?pageSize=2000', LOOK_MS).catch(() => null);
  if (!q || !Array.isArray(q.records)) return 'unknown';
  const mine = q.records.filter((r) => r.seriesId === seriesId && r.downloadId && (r.seasonNumber ?? r.episode?.seasonNumber) === season);
  // A pack: one download that is more than one episode of the season.
  const n = new Map<string, number>();
  for (const r of mine) n.set(r.downloadId!.toLowerCase(), (n.get(r.downloadId!.toLowerCase()) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1]).find(([, c]) => c > 1)?.[0] ?? null;
}

const fileLine = (f: SeasonFile) =>
  `  ${f.name} [${f.at.map(label).join('+')}] holds ${f.to.map(label).join('+') || '?'}${f.told ? ` (by ${f.bySize ? 'its size, the same as ' : ''}"${f.told}"${f.byCount ? ', counted in its pack' : ''})` : ''}: ${f.state}${f.aside ? ' (set aside by the owner)' : f.asideOffer ? ' (may be set aside)' : ''}${f.replaces.length ? ` (replaces: ${f.replaces.map((r) => `${label(r.episode)} holds ${r.holds?.map(label).join('+') || 'nothing'}`).join(', ')})` : ''}${f.leaves.length ? ` (leaves ${f.leaves.map(label).join('+')} with no file)` : ''}${f.why ? ` - ${f.why}` : ''}`;

/** The sheet of a season: the pack's when it is still in the queue, else the library's own files. Nothing is moved. */
export async function seasonProposal(deps: SeasonDeps, seriesId: number, season: number, aside: string[] = []): Promise<SeasonAnswer> {
  const pack = await packOf(deps, seriesId, season);
  if (pack === 'unknown') return { ok: false, why: 'unknown' };
  if (pack) {
    const a = await placeProposal(deps.engine, pack, deps.log, deps.plex, deps.store);
    if (a.ok) return { ok: true, source: 'pack', hash: pack, proposal: a.proposal };
    if (a.why === 'unknown') return { ok: false, why: 'unknown' };
    // Gone meanwhile, or no files: the library's own files.
  }
  const p = await plan(deps, seriesId, season, aside);
  if (!p.ok) {
    deps.log(`Put each file in its own episode (season ${seriesId}/${season}): no sheet (${p.why})`);
    return p;
  }
  const n = (st: string) => p.proposal.files.filter((f) => f.state === st).length;
  deps.log(`Put each file in its own episode, from the library: ${p.proposal.title ?? seriesId} S${String(season).padStart(2, '0')} - ${p.proposal.files.length} file(s): ${n('send')} to move, ${n('inPlace')} in place, ${n('unsure')} unsure, ${n('kept')} held back${p.aside.size ? `, ${p.aside.size} set aside` : ''}`);
  if (p.proposal.plexHeld.length) deps.log('  Plex already shows the season rightly, each file as the episode its title names: held back whole');
  if (p.proposal.plexUnknown) deps.log('  Plex could not be asked how it numbers these episodes: planned without it');
  for (const f of p.proposal.files) deps.log(fileLine(f));
  for (const b of p.proposal.bring) deps.log(`  ${label(b.episode)} ends with no file: may be brought from the download (${b.name})${b.ready ? '' : ' once the file there is set aside'}`);
  return { ok: true, source: 'library', proposal: p.proposal };
}


export type SeasonConfirm = { ok: true; files: number; already?: true; bring?: number } | { ok: false; why: 'engine_busy'; atWork: AtWork; show: string } | { ok: false; why: 'unknown' | 'no_files' | 'changed' | 'refused' | 'busy' | 'disk_away' | 'disk_unread' | 'move_failed' | 'plex_unknown' | 'engine_busy' | string };

/** The engine's view of the disk the series is on: `/data` (the main library disk) or `/disks/<slug>`. */
const diskRootOf = (enginePath: string) => (/^\/data(\/|$)/.test(enginePath) ? '/data' : (/^\/disks\/[^/]+/.exec(enginePath)?.[0] ?? null));
/** A name a file can have: no slash, no leading dot, not empty. */
const safeName = (s: string) => s.replace(/[/\\:\0]/g, ' ').replace(/^\.+/, '').trim() || 'file';
const sNN = (n: number) => `S${String(n).padStart(2, '0')}`;

/**
 * Steps 1 and 2 of a run (`seasonConfirm`, and "Use this one instead", `seasonSwap`): the intent saved, every file moved
 * into the holding folder on the same disk (those set aside into its `set aside/`), the episodes read again, then ONE
 * ManualImport command. Called inside the show's single flight.
 */
async function launch(deps: SeasonDeps, x: { seriesId: number; season: number; show: string; at: number; hold: string; showFolder: string; files: HeldFile[]; bringing: BringItem[]; before?: (run: SeasonRun) => void }): Promise<SeasonConfirm> {
  const disk = deps.disk ?? realDisk;
  const now = deps.now ?? Date.now;
  const { seriesId, season, show, at, hold, showFolder, files, bringing, before } = x;
  {
    // Step 1, the intent first (rule 1): a restart from here on finds the run and puts the files back.
    const run: SeasonRun = { seriesId, season, show, at, phase: 'moving', phaseAt: at, hold, showFolder, files, commandId: null, ...(bringing.length ? { bring: bringing } : {}) };
    before?.(run);
    put(deps.store, run, at);
    try {
      await disk.makeDir(hold);
      if (files.some((f) => f.subs.length && !f.aside)) await disk.makeDir(path.join(hold, 'subtitles'));
      if (files.some((f) => f.aside)) await disk.makeDir(path.join(hold, 'set aside'));
      for (const f of files) {
        // The disk asked again right before each move: it can drop off meanwhile.
        if (!disk.mounted(f.from)) throw new Error('disk_missing');
        await disk.rename(f.from, f.held);
        for (const s of f.subs) await disk.rename(s.from, s.held);
      }
    } catch (err) {
      run.why = 'move_failed';
      if (timedOut(err)) {
        // It may still end on the disk: decided at a later tick, once it had time to (never closed on a guess).
        deps.log(`Put each file in its own episode, from the library: a move did not answer in time (${err instanceof Error ? err.message : String(err)}); the files are put back in a few minutes`);
        run.pendingUntil = now() + PENDING_MS;
        put(deps.store, run, now());
        return { ok: false, why: 'move_failed' };
      }
      deps.log(`Put each file in its own episode, from the library: a move failed (${err instanceof Error ? err.message : String(err)}); putting back what moved`);
      await putBack(deps, run, run.files, 'move_failed');
      return { ok: false, why: 'move_failed' };
    }
    // Step 2. The episodes read again first (rule 3): a file that came into a target meanwhile would be deleted.
    const free = await targetsFree(deps.engine, run);
    const work = free === 'ok' ? await engineWork(deps.engine, seriesId, [...run.files.flatMap((f) => f.episodeIds), ...bringing.flatMap((b) => b.episodeIds)], now()) : null;
    if (work === 'silent' || (work && atWorkBusy(work))) {
      deps.log(`Put each file in its own episode, from the library: the shows engine ${work === 'silent' ? 'did not answer' : 'is importing or working on the disk now'}; putting the files back`);
      run.why = work === 'silent' ? 'engine_silent' : 'engine_at_work';
      await putBack(deps, run, run.files, run.why);
      return work === 'silent' ? { ok: false, why: 'unknown' } : { ok: false, why: 'engine_busy', atWork: work, show };
    }
    if (free !== 'ok') {
      deps.log(`Put each file in its own episode, from the library: ${free === 'silent' ? 'the shows engine did not answer' : 'a file came into one of the episodes meanwhile'}; putting the files back`);
      run.why = free === 'silent' ? 'engine_silent' : 'changed';
      await putBack(deps, run, run.files, run.why);
      return { ok: false, why: free === 'silent' ? 'unknown' : 'changed' };
    }
    const sentN = files.filter((f) => !f.aside).length;
    if (!sentN) {
      // Nothing of the library moves (only files set aside, and episodes to bring): no first import; the tick sends the
      // second one (`settleSent`, with no command to wait for).
      Object.assign(run, { phase: 'sent', phaseAt: now(), commandId: null });
      put(deps.store, run, now());
      deps.log(`Put each file in its own episode, from the library: ${run.show} ${sNN(season)} - ${bringing.length} episode(s) to bring from a download (linked, never moved)${files.length ? `; ${files.length} set aside` : ''}`);
      return { ok: true, files: 0, ...(bringing.length ? { bring: bringing.length } : {}) };
    }
    // The command, its intent saved first.
    run.phase = 'sending';
    run.phaseAt = now();
    put(deps.store, run, now());
    const cmd = await deps.engine
      .post<{ id?: number }>('/command', { name: 'ManualImport', importMode: 'Move', files: files.filter((f) => !f.aside).map((f) => ({ path: f.engineHeld, seriesId, episodeIds: f.episodeIds, quality: f.quality, languages: f.languages, releaseGroup: f.releaseGroup, indexerFlags: 0, releaseType: f.episodeIds.length > 1 ? 'multiEpisode' : 'singleEpisode' })) }, LOOK_MS)
      .catch((err: unknown) => {
        deps.log(`Put each file in its own episode, from the library: the shows engine did not take the import (${err instanceof Error ? err.message : String(err)}); its command list will tell`);
        return null;
      });
    if (cmd?.id != null) {
      run.phase = 'sent';
      run.commandId = cmd.id;
      run.phaseAt = now();
      put(deps.store, run, now());
      // It must have started at the first look: while it waits in the queue, a download into one of its episodes would be
      // deleted by it. Waiting: cancelled, and the files go back; a cancel not confirmed keeps the run open.
      const first = await statusOf(deps.engine, cmd.id);
      if (first === null || first === 'queued') {
        const after = await cancelQueued(deps, cmd.id);
        if (after === 'cancelled' || after === 'gone') {
          deps.log('Put each file in its own episode, from the library: the import waited in the shows engine\'s queue and was cancelled; putting the files back');
          run.why = 'not_started';
          await putBack(deps, run, run.files, 'not_started', 'putBack');
          // The engine's own queue held the import back: it is at work on something of its own.
          return { ok: false, why: 'engine_busy', atWork: { targets: [], commands: ['queue'], downloads: [] }, show };
        }
        if (after === null || after === 'queued') {
          deps.log('Put each file in its own episode, from the library: the import waits in the shows engine\'s queue and its cancel is not confirmed; asked again until it is');
          run.cancelWanted = true;
          run.why = 'not_started';
          put(deps.store, run, now());
          return { ok: false, why: 'engine_busy', atWork: { targets: [], commands: ['queue'], downloads: [] }, show };
        }
      }
      deps.log(`Put each file in its own episode, from the library: ${run.show} ${sNN(season)} - ${sentN} file(s) held on the same disk and sent to the shows engine by their titles (moved, never copied or deleted)${files.length > sentN ? `; ${files.length - sentN} set aside in the same holding folder, not imported` : ''}`);
      return { ok: true, files: sentN };
    }
    // Not known whether it was sent: the engine's command list and the holding folder decide (now, else at the next tick).
    await settleSending(deps, run);
    const after = seasonRunOf(deps.store, seriesId, season);
    if (after && same(after, run) && after.phase === 'putBack') return { ok: false, why: 'refused' };
    return { ok: true, files: sentN };
  }
}

/**
 * The episodes the import goes to, read again right before it is sent (rule 3): each must have no file, or one of the
 * files held for it. A download that came into one meanwhile would be deleted by the import (`changed`).
 */
async function targetsFree(engine: Pick<ArrClient, 'get'>, run: SeasonRun): Promise<'ok' | 'changed' | 'silent'> {
  const eps = await engine.get<LibEpisode[]>(`/episode?seriesId=${run.seriesId}`, LOOK_MS).catch(() => null);
  if (!Array.isArray(eps)) return 'silent';
  const ours = new Set(run.files.map((f) => f.fileId));
  for (const f of run.files) {
    for (const id of f.episodeIds) {
      const e = eps.find((x) => x.id === id);
      if (!e || (e.episodeFileId && !ours.has(e.episodeFileId))) return 'changed';
    }
  }
  return 'ok';
}

/**
 * What the shows engine is at work on, said so the owner learns what and until when (Dec 5): its own commands of
 * `ENGINE_AT_WORK` queued or running, and each download in its queue for a target episode, with when it should end (the
 * queue's `estimatedCompletionTime`, else `timeleft`), how much of it is in, and whether it is downloading, being added
 * to the library, or stuck there (blocked or failed: it may never end). `targets` are the episodes asked about.
 */
export type QueueDownload = { episodeId: number; season: number | null; number: number | null; endsAt: number | null; progress: number | null; state: 'downloading' | 'adding' | 'stuck' };
export type AtWork = { targets: { id: number; season: number; number: number }[]; commands: string[]; downloads: QueueDownload[] };
type QueueRow = { seriesId?: number; episodeId?: number; timeleft?: string; estimatedCompletionTime?: string; size?: number; sizeleft?: number; trackedDownloadState?: string; status?: string };
/** Sonarr's `timeleft`, a .NET TimeSpan: "hh:mm:ss" or "d.hh:mm:ss". */
const spanMs = (s: string | undefined) => {
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(s ?? '');
  return m ? (((Number(m[1] ?? 0) * 24 + Number(m[2])) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : null;
};
function queueDownload(r: QueueRow, now: number): QueueDownload {
  const eta = r.estimatedCompletionTime ? Date.parse(r.estimatedCompletionTime) : NaN;
  const span = spanMs(r.timeleft);
  const st = r.trackedDownloadState ?? '';
  const progress = r.size && r.size > 0 && r.sizeleft != null ? Math.round(((r.size - r.sizeleft) / r.size) * 100) / 100 : null;
  return {
    episodeId: r.episodeId!,
    season: null,
    number: null,
    endsAt: Number.isFinite(eta) ? eta : span != null ? now + span : null,
    progress,
    state: /^(importBlocked|failedPending|failed)$/.test(st) ? 'stuck' : /^import(Pending|ing)$/.test(st) || r.sizeleft === 0 ? 'adding' : 'downloading',
  };
}
/** The engine's work numbered with the season's episodes (the queue's records carry only ids). */
export function numbered(w: AtWork, targets: AtWork['targets']): AtWork {
  return { ...w, targets, downloads: w.downloads.map((d) => { const e = targets.find((t) => t.id === d.episodeId); return { ...d, season: e?.season ?? null, number: e?.number ?? null }; }) };
}
export async function engineWork(engine: Pick<ArrClient, 'get'>, seriesId: number, episodeIds: number[], now: number = Date.now()): Promise<AtWork | 'silent'> {
  const [cmds, queue] = await Promise.all([
    engine.get<Command[]>('/command', LOOK_MS).catch(() => null),
    engine.get<{ records?: QueueRow[] }>('/queue?pageSize=2000', LOOK_MS).catch(() => null),
  ]);
  if (!Array.isArray(cmds) || !queue || !Array.isArray(queue.records)) return 'silent';
  const commands = cmds.filter((c) => ['queued', 'started'].includes((c.status ?? '').toLowerCase()) && ENGINE_AT_WORK.has((c.name ?? '').toLowerCase())).map((c) => c.name ?? '');
  const ids = new Set(episodeIds);
  const downloads = queue.records.filter((r) => r.seriesId === seriesId && r.episodeId != null && ids.has(r.episodeId)).map((r) => queueDownload(r, now));
  return { targets: [], commands, downloads };
}
export const atWorkBusy = (w: AtWork) => w.commands.length > 0 || w.downloads.length > 0;
/**
 * The shows engine at work on its own: a command of `ENGINE_AT_WORK` queued or running, or a download in its queue for
 * one of the target episodes. Its command list carries each command's body (Sonarr 4.0.20: `CommandResource.Body` is
 * written with the command's own type, `PolymorphicWriteOnlyJsonConverter<Command>`), read in `settleSending` too.
 */
async function engineAtWork(engine: Pick<ArrClient, 'get'>, seriesId: number, episodeIds: number[]): Promise<'ok' | 'busy' | 'silent'> {
  const w = await engineWork(engine, seriesId, episodeIds);
  return w === 'silent' ? 'silent' : atWorkBusy(w) ? 'busy' : 'ok';
}

/**
 * The owner's OK for exactly the files the sheet said would move (`paths`, the engine's paths of the library's files).
 * Everything is read again (rule 3) and planned again; another plan moves nothing (`changed`). Then step 1 and the
 * command; what follows runs in `seasonTick`.
 */
export async function seasonConfirm(deps: SeasonDeps, seriesId: number, season: number, paths: string[], asideAsked: string[] = [], bringAsked: string[] = [], via: BringVia = 'sheet', planned?: SeasonPlan): Promise<SeasonConfirm> {
  const disk = deps.disk ?? realDisk;
  const now = deps.now ?? Date.now;
  if (running.has(seriesId)) return { ok: false, why: 'busy' };
  running.add(seriesId);
  try {
    const last = seasonRunOf(deps.store, seriesId, season);
    if (last && open(last)) return { ok: true, files: last.files.filter((f) => !f.aside).length, already: true };
    // One open run per show, asked inside the single flight (two seasons of one show share the engine's records).
    if (runs(deps.store).some((r) => r.seriesId === seriesId && open(r))) return { ok: false, why: 'busy' };
    if (!paths.length && !bringAsked.length) return { ok: false, why: 'no_files' };
    const notNow = deps.busy?.();
    if (notNow) return { ok: false, why: notNow };
    // A plan made a moment ago by the same caller (a bring with no file to move and nothing set aside, engines/bringfrom.ts)
    // is used as it is: the bring itself reads the episodes again right before its import (rule 3).
    const p = planned && !paths.length && !asideAsked.length ? planned : await plan(deps, seriesId, season, asideAsked);
    if (!p.ok) return p;
    // Plex not asked: whether it already shows the season rightly is not known, and moving could put it out of step.
    if (p.proposal.plexUnknown) return { ok: false, why: 'plex_unknown' };
    const sending = p.proposal.files.filter((f) => f.state === 'send');
    if (sending.length !== new Set(paths).size || !sending.every((f) => paths.includes(f.path))) return { ok: false, why: 'changed' };
    // Exactly the files the owner ticked to set aside, each still one the plan sets aside (rule 3).
    if (p.aside.size !== new Set(asideAsked).size || !asideAsked.every((x) => p.aside.has(x))) return { ok: false, why: 'changed' };
    // Exactly the episodes the owner ticked to bring from a download, each one the plan, read again, can bring now (its
    // episode ends with no file: nothing is put over a file that stays).
    const ready = new Set(p.proposal.bring.filter((b) => b.ready).map((b) => b.key));
    if (!bringAsked.every((k) => ready.has(k))) return { ok: false, why: 'changed' };
    const bringing: BringItem[] = p.proposal.bring
      .filter((b) => bringAsked.includes(b.key))
      .map((b) => {
        const src = p.bringSources.get(b.episode.id)!;
        return { key: b.key, hash: b.hash, name: b.name, size: b.size, path: src.path, episodeIds: [b.episode.id], line: `download → ${label(b.episode)}`, quality: src.quality, languages: src.languages, releaseGroup: src.releaseGroup, via };
      });
    const asideFiles = p.proposal.files.filter((f) => f.aside);
    // Where it all is on the Mac: the show's folder, the disk it is on, the holding folder on that same disk.
    const seriesPath = (p.read.series.path ?? '').replace(/\/+$/, '');
    const root = diskRootOf(seriesPath);
    const rootHost = root ? deps.hostPath(root) : null;
    const showFolder = seriesPath ? deps.hostPath(seriesPath) : null;
    if (!root || !rootHost || !showFolder || !showFolder.startsWith(`${rootHost}/`)) return { ok: false, why: 'unknown' };
    if (!disk.mounted(showFolder)) return { ok: false, why: 'disk_away' };
    const at = now();
    const holdEngine = `${root}/${CORE_DISK_DIR}/placing/${seriesId}-s${season}-${at}`;
    const hold = deps.hostPath(holdEngine);
    if (!hold) return { ok: false, why: 'unknown' };
    // Every file looked at on the disk before anything moves: there, the size the engine says; and what lies beside it.
    const files: HeldFile[] = [];
    const used = new Set<string>();
    const libOf = new Map(p.read.files.map((f) => [f.path || `${seriesPath}/${f.relativePath ?? ''}`, f]));
    try {
      // The files set aside first (they leave the episodes the others go to), each under its own name in `set aside/`.
      for (const f of [...asideFiles, ...sending]) {
        const from = deps.hostPath(f.path);
        if (!from || !from.startsWith(`${showFolder}/`)) return { ok: false, why: 'unknown' };
        const st = await disk.stat(from);
        if (!st || (f.size != null && st.size !== f.size)) return { ok: false, why: 'changed' };
        const ext = path.extname(from);
        // A file told by its pack's count is held under a name that says what it holds (the pack's own says another number).
        const told = safeName((f.aside ? f.name : f.byCount ? titledName(p.proposal.title, f.to) : (f.told ?? f.name)).replace(VIDEO_EXT, ''));
        const dir = f.aside ? 'set aside/' : '';
        let name = `${dir}${told}${ext}`;
        for (let i = 2; used.has(name); i++) name = `${dir}${told} (${i})${ext}`;
        used.add(name);
        const stem = path.basename(from, ext);
        const all = (await disk.list(path.dirname(from))).filter((n) => SUBS.test(n));
        // Its own subtitles: the same base once language and kind tags are off. Others of the same episode (another name,
        // e.g. of an older file) are left where they are; for a file set aside they are counted (the report says so).
        const beside = all.filter((n) => subBase(n) === stem);
        const subsLeft = f.aside && f.at.length ? all.filter((n) => subBase(n) !== stem && n.toUpperCase().includes(label(f.at[0]))).length : 0;
        const lib = libOf.get(f.path);
        files.push({
          from,
          held: path.join(hold, name),
          engineFrom: f.path,
          engineHeld: `${holdEngine}/${name}`,
          name: f.name,
          size: st.size,
          fileId: p.fileIdOf.get(f.path)!,
          atIds: f.at.map((e) => e.id),
          episodeIds: f.aside ? [] : f.to.map((e) => e.id),
          line: `${f.at.map(label).join('+')} → ${f.aside ? 'set aside' : f.to.map(label).join('+')}`,
          // A file set aside keeps its subtitles beside it (they belong to it); the others' were fetched for the wrong episode.
          subs: beside.map((n) => ({ from: path.join(path.dirname(from), n), held: f.aside ? path.join(hold, 'set aside', n) : path.join(hold, 'subtitles', `${files.length + 1} ${n}`) })),
          ...(f.aside ? { aside: true as const } : {}),
          // What it holds as its names told it (a scene name, an import record, a download's file of its size); never the
          // library name of its own place alone. "Delete" and "Use this one instead" say so (engines/asidetrash.ts).
          ...(f.aside && f.told && f.to.length ? { holds: f.to.map((e) => e.id) } : {}),
          ...(subsLeft ? { subsLeft } : {}),
          quality: lib?.quality,
          languages: lib?.languages,
          releaseGroup: lib?.releaseGroup,
        });
      }
    } catch (err) {
      deps.log(`Put each file in its own episode, from the library: the disk could not be read, nothing moved (${err instanceof Error ? err.message : String(err)})`);
      return { ok: false, why: 'disk_unread' };
    }
    // The engine itself importing a download or working on the disk, or a download of one of our target episodes in its
    // queue: nothing moves now (the import could delete what it brings in).
    // Said with the episodes' numbers, and which they are (the waiting request asks the engine about them again).
    const targetIds = [...new Set([...sending.flatMap((f) => f.to.map((e) => e.id)), ...bringing.flatMap((b) => b.episodeIds)])];
    const targets = targetIds.map((id) => p.read.eps.find((e) => e.id === id)).filter((e) => !!e).map((e) => ({ id: e.id, season: e.seasonNumber, number: e.episodeNumber }));
    const show = `${p.proposal.title ?? `show ${seriesId}`}${p.read.series.year ? ` (${p.read.series.year})` : ''}`;
    const work = await engineWork(deps.engine, seriesId, targetIds, now());
    if (work === 'silent') return { ok: false, why: 'unknown' };
    if (atWorkBusy(work)) return { ok: false, why: 'engine_busy', atWork: numbered(work, targets), show };
    const a = await launch(deps, { seriesId, season, show, at, hold, showFolder, files, bringing });
    return !a.ok && 'atWork' in a ? { ...a, atWork: numbered(a.atWork, targets) } : a;
  } finally {
    running.delete(seriesId);
  }
}

type Command = { id?: number; name?: string; status?: string; body?: { files?: { path?: string }[] } };
const ENDED = new Set(['completed', 'failed', 'aborted', 'cancelled', 'orphaned']);
/** The command's status in lower case; `gone` when the engine has no such command (404); null when it did not answer. */
async function statusOf(engine: Pick<ArrClient, 'get'>, id: number): Promise<string | null> {
  try {
    const c = await engine.get<Command>(`/command/${id}`, LOOK_MS);
    return (c?.status ?? '').toLowerCase() || null;
  } catch (err) {
    return err instanceof HttpError && err.status === 404 ? 'gone' : null;
  }
}
/** Cancels a command still queued (the engine cancels only queued ones); what it is then. */
async function cancelQueued(deps: SeasonDeps, id: number): Promise<string | null> {
  if (!deps.engine.delete) return null;
  await deps.engine.delete(`/command/${id}`).catch(() => null);
  return statusOf(deps.engine, id);
}

/**
 * Puts files back where they were: only a file that is in the holding folder, whose old place is free, whose folder is
 * still there (no folder is made: a library disk's folder made in its absence is how it comes back as "<name> 1"), and -
 * once the engine may have imported (`eps`) - whose episodes have no other file now (else there would be two). What
 * cannot go back stays in the holding folder (`held`), said in State now. Never overwrites, never deletes.
 *
 * A disk that is away, or a look that fails, decides nothing: the run stays open as it is, and the next tick tries again.
 * Returns whether the run was closed.
 */
async function putBack(deps: SeasonDeps, run: SeasonRun, which: HeldFile[], why?: string, closeAs?: 'done' | 'putBack', eps?: LibEpisode[]): Promise<'closed' | 'open'> {
  const disk = deps.disk ?? realDisk;
  const now = deps.now ?? Date.now;
  const keepOpen = () => {
    put(deps.store, run, now());
    return 'open' as const;
  };
  if (!disk.mounted(run.hold) || !disk.mounted(run.showFolder)) return keepOpen();
  let undecided = false;
  for (const f of which) {
    if (f.end === 'putBack') continue; // back on an earlier try
    try {
      const inHold = await disk.stat(f.held);
      const atFrom = await disk.stat(f.from);
      if (inHold && !atFrom) {
        const alone = !eps || f.atIds.every((id) => {
          const e = eps.find((x) => x.id === id);
          return !e || !e.episodeFileId || e.episodeFileId === f.fileId;
        });
        const folder = await disk.stat(path.dirname(f.from));
        if (alone && folder) {
          try {
            await disk.rename(f.held, f.from);
            f.end = 'putBack';
          } catch (err) {
            if (timedOut(err)) {
              // It may still end on the disk: decided at a later tick (no false "held").
              run.pendingUntil = now() + PENDING_MS;
              undecided = true;
              continue;
            }
            // Taken meanwhile (the move never writes over a file), or the disk failed: asked again below.
            const [h, a] = [await disk.stat(f.held), await disk.stat(f.from)];
            f.end = !h && a ? 'putBack' : h ? 'held' : 'lost';
          }
        } else f.end = 'held';
      } else if (inHold) f.end = 'held';
      else if (atFrom) f.end = 'putBack';
      else f.end = 'lost';
    } catch {
      undecided = true;
      continue;
    }
    if (f.end === 'putBack') {
      for (const s of f.subs) {
        try {
          if ((await disk.stat(s.held)) && !(await disk.stat(s.from))) await disk.rename(s.held, s.from);
        } catch {
          // A subtitle that cannot go back stays set aside in the holding folder (counted in State now).
        }
      }
    }
  }
  if (undecided) return keepOpen();
  const closed = closeAs ?? (run.phase === 'sent' || run.phase === 'done' ? 'done' : 'putBack');
  Object.assign(run, { phase: closed, phaseAt: now(), endedAt: now(), ...(why ? { why } : {}) });
  put(deps.store, run, now());
  await disk.removeEmptyDir(path.join(run.hold, 'subtitles')).catch(() => {});
  await disk.removeEmptyDir(path.join(run.hold, 'set aside')).catch(() => {});
  await disk.removeEmptyDir(run.hold).catch(() => {});
  return 'closed';
}

/**
 * `sending`: whether the engine has the command (its list), adopted. Not in its list: the holding folder tells whether
 * an import ran (the engine trims its list after a few minutes): a file gone from it was taken, and the run is settled as
 * ended; all still there, nothing ran, and all is put back. The engine or the disk silent: as it was.
 */
async function settleSending(deps: SeasonDeps, run: SeasonRun) {
  const disk = deps.disk ?? realDisk;
  if (!disk.mounted(run.hold)) return;
  const list = await deps.engine.get<Command[]>('/command', LOOK_MS).catch(() => null);
  if (!Array.isArray(list)) return;
  const mine = new Set(run.files.map((f) => f.engineHeld));
  const found = list.find((c) => (c.name ?? '').toLowerCase() === 'manualimport' && (c.body?.files ?? []).some((f) => f.path && mine.has(f.path)));
  const now = (deps.now ?? Date.now)();
  if (found?.id != null) {
    Object.assign(run, { phase: 'sent', commandId: found.id, phaseAt: now });
    put(deps.store, run, now);
    return;
  }
  let taken = false;
  try {
    for (const f of run.files) if (!(await disk.stat(f.held)) && !(await disk.stat(f.from))) taken = true;
  } catch {
    return;
  }
  if (taken) {
    deps.log(`Put each file in its own episode, from the library: the import of ${run.show} ${sNN(run.season)} ran (its files left the holding folder); settling it`);
    Object.assign(run, { phase: 'sent', commandId: null, phaseAt: now });
    put(deps.store, run, now);
    await settleSent(deps, run);
    return;
  }
  deps.log(`Put each file in its own episode, from the library: the shows engine has no such import; putting the files back (${run.show} ${sNN(run.season)})`);
  await putBack(deps, run, run.files, 'not_sent');
}

/**
 * The second import: each episode to bring from a download, as Copy (a hard link; the torrent keeps its file). Before it
 * is sent, the episodes read again (rule 3): one that got a file meanwhile that is not one of this run's (held or moved)
 * is `taken` (nothing is put over it), and the engine must not be at work on its own; busy or silent, it waits for a later
 * tick, `BRING_WAIT_MS` at most (rule 7). Saved before it is sent (rule 1); a restart before its id was saved: the
 * engine's command list, then each episode's file, decide. Returns 'wait' while it is not over.
 */
async function bringStep(deps: SeasonDeps, run: SeasonRun): Promise<'wait' | 'done'> {
  const now = (deps.now ?? Date.now)();
  const pending = run.bring!.filter((b) => !b.end);
  const settleBy = async (): Promise<'wait' | 'done'> => {
    const [eps, efiles] = await Promise.all([deps.engine.get<LibEpisode[]>(`/episode?seriesId=${run.seriesId}`, LOOK_MS).catch(() => null), deps.engine.get<LibFile[]>(`/episodefile?seriesId=${run.seriesId}`, LOOK_MS).catch(() => null)]);
    if (!Array.isArray(eps) || !Array.isArray(efiles)) return 'wait';
    const sizeOf = new Map(efiles.map((f) => [f.id, f.size]));
    for (const b of pending) b.end = b.episodeIds.every((id) => { const e = eps.find((x) => x.id === id); return !!e?.episodeFileId && sizeOf.get(e.episodeFileId) === b.size; }) ? 'placed' : 'notIn';
    put(deps.store, run, now);
    deps.log(`Put each file in its own episode, from the library: ${run.show} ${sNN(run.season)} - brought from a download: ${run.bring!.filter((b) => b.end === 'placed').length} of ${run.bring!.length}`);
    return 'done';
  };
  if (run.bringCommandId != null) {
    const st = await statusOf(deps.engine, run.bringCommandId);
    if (st == null) return 'wait';
    if (st === 'queued') {
      // Waiting in the engine's queue: cancelled, as the first import (a download into its episode would be replaced).
      const after = await cancelQueued(deps, run.bringCommandId);
      if (after === 'cancelled' || after === 'gone') {
        for (const b of pending) Object.assign(b, { end: 'notSent', why: "the import waited in the shows engine's queue and was cancelled" });
        put(deps.store, run, now);
        return 'done';
      }
      return 'wait';
    }
    if (!ENDED.has(st) && st !== 'gone') return 'wait';
    return settleBy();
  }
  if (run.bringSentAt != null) {
    // Sent, its id not saved (a restart, or the answer lost): the engine's list says; trimmed from it, the episodes do.
    const list = await deps.engine.get<Command[]>('/command', LOOK_MS).catch(() => null);
    if (!Array.isArray(list)) return 'wait';
    const mine = new Set(pending.map((b) => b.path));
    const found = list.find((c) => (c.name ?? '').toLowerCase() === 'manualimport' && (c.body?.files ?? []).some((f) => f.path && mine.has(f.path)));
    if (found?.id != null) {
      run.bringCommandId = found.id;
      put(deps.store, run, now);
      return 'wait';
    }
    if (now - run.bringSentAt < PENDING_MS) return 'wait';
    return settleBy();
  }
  const first = run.bringFirstAt ?? now;
  if (run.bringFirstAt == null) {
    run.bringFirstAt = now;
    put(deps.store, run, now);
  }
  const giveUp = () => {
    for (const b of pending) Object.assign(b, { end: 'notSent', why: `the shows engine stayed at work for ${Math.round(BRING_WAIT_MS / 60_000)} minutes` });
    put(deps.store, run, now);
    deps.log(`Put each file in its own episode, from the library: ${run.show} ${sNN(run.season)} - the shows engine stayed at work for ${Math.round(BRING_WAIT_MS / 60_000)} minutes; nothing brought from the download`);
    return 'done' as const;
  };
  const eps = await deps.engine.get<LibEpisode[]>(`/episode?seriesId=${run.seriesId}`, LOOK_MS).catch(() => null);
  if (!Array.isArray(eps)) return now - first > BRING_WAIT_MS ? giveUp() : 'wait';
  const ours = new Set(run.files.map((f) => f.fileId));
  for (const b of pending) {
    if (b.episodeIds.some((id) => { const e = eps.find((x) => x.id === id); return !e || (!!e.episodeFileId && !ours.has(e.episodeFileId)); })) b.end = 'taken';
  }
  const go = pending.filter((b) => !b.end);
  if (!go.length) {
    put(deps.store, run, now);
    return 'done';
  }
  const atWork = await engineAtWork(deps.engine, run.seriesId, go.flatMap((b) => b.episodeIds));
  if (atWork !== 'ok') return now - first > BRING_WAIT_MS ? giveUp() : 'wait';
  run.bringSentAt = now;
  put(deps.store, run, now);
  const cmd = await deps.engine
    .post<{ id?: number }>('/command', { name: 'ManualImport', importMode: 'Copy', files: go.map((b) => ({ path: b.path, seriesId: run.seriesId, episodeIds: b.episodeIds, quality: b.quality, languages: b.languages, releaseGroup: b.releaseGroup, indexerFlags: 0, releaseType: 'singleEpisode' })) }, LOOK_MS)
    .catch((err: unknown) => {
      deps.log(`Put each file in its own episode, from the library: the shows engine did not take the import from the download (${err instanceof Error ? err.message : String(err)}); its command list will tell`);
      return null;
    });
  if (cmd?.id != null) {
    run.bringCommandId = cmd.id;
    put(deps.store, run, now);
    deps.log(`Put each file in its own episode, from the library: ${run.show} ${sNN(run.season)} - ${go.length} episode(s) brought from a download by a link (the download keeps its files and goes on sharing)`);
  }
  return 'wait';
}

/** `sent`: once the command ended, each file is seen in its episodes, or put back; then a rescan and Plex. */
async function settleSent(deps: SeasonDeps, run: SeasonRun) {
  const disk = deps.disk ?? realDisk;
  const now = (deps.now ?? Date.now)();
  if (!disk.mounted(run.showFolder) || !disk.mounted(run.hold)) return;
  const status = run.commandId == null ? 'gone' : await statusOf(deps.engine, run.commandId);
  if (status == null) return;
  if (status === 'queued') {
    // Waiting in the engine's queue (its cancel not confirmed, or a restart cut the OK): cancelled, so that a download into
    // one of its episodes is never deleted by it. Asked again each tick until the engine says so; the next tick finds it
    // ended and puts the files back.
    const after = await cancelQueued(deps, run.commandId!);
    Object.assign(run, { why: 'not_started', cancelWanted: after !== 'cancelled' && after !== 'gone' });
    put(deps.store, run, now);
    return;
  }
  if (run.cancelWanted) {
    run.cancelWanted = false;
    put(deps.store, run, now);
  }
  if (!ENDED.has(status) && status !== 'gone') return;
  // The episodes to bring from a download: their own import, once the files' import ended (it may have filled one of
  // their places); the files set aside wait for it in the holding folder.
  if (run.bring?.some((b) => !b.end) && (await bringStep(deps, run)) === 'wait') return;
  const [eps, efiles] = await Promise.all([deps.engine.get<LibEpisode[]>(`/episode?seriesId=${run.seriesId}`, LOOK_MS).catch(() => null), deps.engine.get<LibFile[]>(`/episodefile?seriesId=${run.seriesId}`, LOOK_MS).catch(() => null)]);
  if (!Array.isArray(eps) || !Array.isArray(efiles)) return;
  const sizeOf = new Map(efiles.map((f) => [f.id, f.size]));
  const left: HeldFile[] = [];
  for (const f of run.files) {
    if (f.end) continue; // decided on an earlier try
    let there: { size: number } | null;
    let atFrom: { size: number } | null = null;
    try {
      there = await disk.stat(f.held);
      if (f.aside && !there) atFrom = await disk.stat(f.from);
    } catch {
      return; // the disk did not answer: asked again at the next tick
    }
    if (f.aside) {
      // Set aside: it stays so once a file of the import took its episode; else (the import did not fill it) it goes back.
      if (!there) f.end = atFrom ? 'putBack' : 'lost';
      else if (f.atIds.every((id) => { const e = eps.find((x) => x.id === id); return !e || !e.episodeFileId || e.episodeFileId === f.fileId; })) left.push(f);
      else f.end = 'aside';
      continue;
    }
    if (there) left.push(f);
    else f.end = f.episodeIds.every((id) => { const e = eps.find((x) => x.id === id); return !!e?.episodeFileId && sizeOf.get(e.episodeFileId) === f.size; }) ? 'placed' : 'moved';
  }
  // A file set aside goes back only while the engine is not at work (as "Put it back"): an import meanwhile could bring a
  // file into its episode. Busy or silent: the run waits for a later tick.
  const asideBack = left.filter((f) => f.aside);
  if (asideBack.length) {
    const atWork = await engineAtWork(deps.engine, run.seriesId, asideBack.flatMap((f) => f.atIds));
    if (atWork !== 'ok') {
      deps.log(`Put each file in its own episode, from the library: ${asideBack.length} file(s) set aside to go back, but the shows engine ${atWork === 'busy' ? 'is at work' : 'did not answer'}; asked again at the next tick`);
      return;
    }
  }
  if (left.length) deps.log(`Put each file in its own episode, from the library: the shows engine left ${left.length} file(s) in the holding folder (command ${status}); putting back those whose place is free`);
  if ((await putBack(deps, run, left, run.why, 'done', eps)) === 'open') return;
  // After the files are where they stay: the engine's records of the files that left (and came back), then Plex.
  await deps.engine.post('/command', { name: 'RescanSeries', seriesId: run.seriesId }, LOOK_MS).catch(() => null);
  if (deps.scan) await deps.scan(run.showFolder).catch(() => null);
  const n = (e: HeldFile['end']) => run.files.filter((f) => f.end === e).length;
  deps.log(`Put each file in its own episode, from the library: ${run.show} ${sNN(run.season)} done - ${n('placed')} in their episodes, ${n('moved')} moved but not seen there yet, ${n('putBack')} put back, ${n('held')} left in the holding folder${n('aside') ? `, ${n('aside')} set aside (kept in ${path.join(run.hold, 'set aside')})` : ''}${n('lost') ? `, ${n('lost')} seen nowhere` : ''}`);
}

/**
 * Carries every open run on (the server's timer, the start after a restart, and right after an OK): `moving` (a restart
 * cut it, or a disk that was away) is put back; `sending` asks the engine's command list and the holding folder; `sent`
 * waits for the command's end. One at a time.
 */
export async function seasonTick(deps: SeasonDeps): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    for (const run of runs(deps.store).filter(open)) {
      if (running.has(run.seriesId)) continue; // its OK is still on its way
      if (run.pendingUntil && (deps.now ?? Date.now)() < run.pendingUntil) continue; // a move that may still end
      if (run.phase === 'moving') {
        if (!(deps.disk ?? realDisk).mounted(run.hold)) continue;
        deps.log(`Put each file in its own episode, from the library: a run was left while moving files (${run.show} ${sNN(run.season)}); putting them back`);
        await putBack(deps, run, run.files, run.why ?? 'interrupted');
      } else if (run.phase === 'sending') await settleSending(deps, run);
      else await settleSent(deps, run);
    }
    // A file set aside "used instead": its old record follows what its swap run did.
    settleSwaps(deps);
    // A "Put it back" a restart (or a slow disk) cut: the disk tells where the file is.
    for (const run of runs(deps.store).filter((r) => !open(r) && r.files.some((f) => f.returning))) {
      if (running.has(run.seriesId)) continue;
      await settleReturning(deps, run);
    }
    // The owner's OKs that wait for the engine to finish its work on their episodes (engines/seasonwait.ts): after the
    // runs, so a run that just ended lets its show's request go ahead.
    const { seasonWaitTick } = await import('./seasonwait.ts');
    await seasonWaitTick(deps);
  } finally {
    ticking = false;
  }
}

async function settleReturning(deps: SeasonDeps, run: SeasonRun) {
  const disk = deps.disk ?? realDisk;
  const now = (deps.now ?? Date.now)();
  if (!disk.mounted(run.hold) || !disk.mounted(run.showFolder)) return;
  let back = false;
  for (const f of run.files.filter((x) => x.returning)) {
    if (now - f.returning! < PENDING_MS) continue; // a move that may still end on the disk
    try {
      const [h, a] = [await disk.stat(f.held), await disk.stat(f.from)];
      if (a && !h) {
        f.end = 'putBack';
        back = true;
      } else if (h && !a) f.end = 'aside';
      else if (!h && !a) f.end = 'lost';
      else continue; // both names there (cut between the link and the unlink): left as it is, State now says so
      delete f.returning;
    } catch {
      continue;
    }
  }
  put(deps.store, run, now);
  if (back) await deps.engine.post('/command', { name: 'RescanSeries', seriesId: run.seriesId }, LOOK_MS).catch(() => null);
}

export type PutBackAnswer = { ok: true } | { ok: false; why: 'gone' | 'not_free' | 'busy' | 'unknown' | 'disk_away' | 'disk_unread' | 'engine_busy' | 'move_failed' | string };
/**
 * "Put it back": a file set aside returns to its old place, only when nothing took that place on the disk, its folder is
 * still there (no folder is made), and none of the episodes it was in has a file now (else there would be two). Not
 * free: it stays set aside (`not_free`); nothing is ever overwritten or deleted. The intent is saved first (rule 1);
 * then the engine rescans the show (it finds the file under its name) and Plex is asked to scan the folder.
 */
export async function seasonPutBack(deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number): Promise<PutBackAnswer> {
  const disk = deps.disk ?? realDisk;
  const now = deps.now ?? Date.now;
  if (running.has(seriesId)) return { ok: false, why: 'busy' };
  running.add(seriesId);
  try {
    const find = () => {
      const run = runs(deps.store).find((r) => r.seriesId === seriesId && r.season === season && r.at === at);
      return { run, f: run?.files.find((x) => x.fileId === fileId && x.end === 'aside' && !x.returning) };
    };
    const first = find();
    if (!first.run || !first.f) return { ok: false, why: 'gone' };
    if (runs(deps.store).some((r) => r.seriesId === seriesId && open(r))) return { ok: false, why: 'busy' };
    const notNow = deps.busy?.();
    if (notNow) return { ok: false, why: notNow };
    if (!disk.mounted(first.run.hold) || !disk.mounted(first.run.showFolder)) return { ok: false, why: 'disk_away' };
    const eps = await deps.engine.get<LibEpisode[]>(`/episode?seriesId=${seriesId}`, LOOK_MS).catch(() => null);
    if (!Array.isArray(eps)) return { ok: false, why: 'unknown' };
    const freeOf = (x: HeldFile) => x.atIds.every((id) => { const e = eps.find((y) => y.id === id); return !e || !e.episodeFileId || e.episodeFileId === x.fileId; });
    if (!freeOf(first.f)) return { ok: false, why: 'not_free' };
    // The engine importing or rescanning meanwhile could bring a file into its episode: not now.
    const atWork = await engineAtWork(deps.engine, seriesId, first.f.atIds);
    if (atWork !== 'ok') return { ok: false, why: atWork === 'silent' ? 'unknown' : 'engine_busy' };
    // Re-read after the awaits (rule 3).
    const { run, f } = find();
    if (!run || !f) return { ok: false, why: 'gone' };
    try {
      const [h, a, folder] = [await disk.stat(f.held), await disk.stat(f.from), await disk.stat(path.dirname(f.from))];
      if (!h) return { ok: false, why: 'gone' };
      if (a || !folder) return { ok: false, why: 'not_free' };
    } catch {
      return { ok: false, why: 'disk_unread' };
    }
    f.returning = now();
    put(deps.store, run, now());
    try {
      await disk.rename(f.held, f.from);
    } catch (err) {
      if (timedOut(err)) {
        // It may still end on the disk: the tick decides, once it had the time to.
        deps.log(`Put back a file set aside: the move did not answer in time (${f.name}); the disk tells in a few minutes`);
        return { ok: false, why: 'move_failed' };
      }
      // What the disk now holds decides (review, Nov 28): never "not free" on a guess, never two names left unsaid.
      let h: { size: number } | null = null;
      let a: { size: number } | null = null;
      try {
        [h, a] = [await disk.stat(f.held), await disk.stat(f.from)];
      } catch {
        deps.log(`Put back a file set aside: not moved and the disk did not answer (${f.name}); the disk tells at a later tick`);
        return { ok: false, why: 'disk_unread' };
      }
      if (h && a) {
        // The second name was made, the first not let go: kept `returning`, State now says so after 30 minutes.
        deps.log(`Put back a file set aside: ${f.name} has both its old place and the holding folder now (the move stopped half-way); left as it is and named in State now`);
        return { ok: false, why: 'two_names' };
      }
      if (a && !h) {
        delete f.returning;
        f.end = 'putBack';
        put(deps.store, run, now());
        await deps.engine.post('/command', { name: 'RescanSeries', seriesId }, LOOK_MS).catch(() => null);
        return { ok: true };
      }
      if (!a && !h) {
        delete f.returning;
        f.end = 'lost';
        put(deps.store, run, now());
        return { ok: false, why: 'gone' };
      }
      delete f.returning;
      put(deps.store, run, now());
      deps.log(`Put back a file set aside: not moved (${err instanceof Error ? err.message : String(err)}); it stays set aside`);
      return { ok: false, why: 'not_free' };
    }
    delete f.returning;
    f.end = 'putBack';
    for (const sub of f.subs) {
      try {
        if ((await disk.stat(sub.held)) && !(await disk.stat(sub.from))) await disk.rename(sub.held, sub.from);
      } catch {
        // A subtitle that cannot go back stays in the side folder.
      }
    }
    put(deps.store, run, now());
    await disk.removeEmptyDir(path.join(run.hold, 'set aside')).catch(() => {});
    await disk.removeEmptyDir(run.hold).catch(() => {});
    await deps.engine.post('/command', { name: 'RescanSeries', seriesId }, LOOK_MS).catch(() => null);
    if (deps.scan) await deps.scan(run.showFolder).catch(() => null);
    deps.log(`Put back a file set aside: ${f.name} is in its old place again (${run.show} ${sNN(run.season)})`);
    return { ok: true };
  } finally {
    running.delete(seriesId);
  }
}

/**
 * "Use this one instead" (Nov 29, the owner: the HDTV-1080p copy of an episode set aside while the library kept the 480p
 * one). A file set aside by an earlier run whose library name says ONE episode of the season for sure (the same title
 * rules), that episode having a file of another quality: a new run of the same machinery, saved first - the episode's
 * current file (and its own subtitles) set aside into the new holding folder's `set aside/`, the file set aside moved into
 * the holding folder, then ONE ManualImport (Move, on the same disk) with that episode's id named. A step that does not go
 * ahead puts both back where they were (the current file into its episode, the other into its old set-aside folder);
 * whatever cannot go back stays in the holding folder and the report says where. Refused while Plex counts the season
 * otherwise than the shows engine or cannot be asked (the file would show under another story), while the download's
 * files tell, by size, that it is another episode, and whenever `seasonConfirm` would be.
 */
export async function seasonSwap(deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number, o: { unsure?: boolean } = {}): Promise<SeasonConfirm> {
  const disk = deps.disk ?? realDisk;
  const now = deps.now ?? Date.now;
  if (running.has(seriesId)) return { ok: false, why: 'busy' };
  running.add(seriesId);
  try {
    const old = runs(deps.store).find((r) => r.seriesId === seriesId && r.season === season && r.at === at);
    const a = old?.files.find((x) => x.fileId === fileId && x.aside && x.end === 'aside' && !x.returning && !x.trashing && !x.untrashing && !x.swapping);
    if (!old || !a) return { ok: false, why: 'gone' };
    if (runs(deps.store).some((r) => r.seriesId === seriesId && open(r))) return { ok: false, why: 'busy' };
    const notNow = deps.busy?.();
    if (notNow) return { ok: false, why: notNow };
    const read = await readAll(deps.engine, seriesId);
    if (!read) return { ok: false, why: 'unknown' };
    const m = matchByTitle(a.name, read.eps);
    const e = m.sure && m.episodes.length === 1 ? (m.episodes[0] as LibEpisode) : null;
    if (!e || e.seasonNumber !== season) return { ok: false, why: 'no_single_title' };
    const there = read.files.find((f) => f.id === e.episodeFileId);
    if (!e.episodeFileId || !there) return { ok: false, why: 'no_file' };
    // The file there is in that episode alone (a joined file is not swapped).
    if (read.eps.filter((x) => x.episodeFileId === there.id).length !== 1) return { ok: false, why: 'changed' };
    const q = /\[([^\]]+)\]\.[a-z0-9]{2,4}$/i.exec(a.name)?.[1] ?? null;
    if (q && (qualityOf(there) ?? /\[([^\]]+)\]\.[a-z0-9]{2,4}$/i.exec(path.posix.basename(there.path ?? ''))?.[1]) === q) return { ok: false, why: 'same_quality' };
    // A download's file of exactly its size that names another episode: it holds that one, not what its name says.
    const tf = deps.torrents ? await deps.torrents(read.series.title ?? '').catch(() => null) : null;
    const bySize = tf ? titleBySize(a.size, sizeIndex(tf, read.eps), read.eps) : null;
    if (bySize && !bySize.holds.some((h) => h.id === e.id)) return { ok: false, why: 'told_other' };
    const plexEps = deps.plex ? await plexEpisodesOf(deps.plex, read) : null;
    if (!plexEps) return { ok: false, why: 'plex_unknown' };
    if (compareNumbering(read.eps, plexEps).find((x) => x.season === season)?.differs) return { ok: false, why: 'plex_other' };
    // What it holds, told by more than its library name (review, Nov 29: in a shifted season that name is the engine's old
    // guess): a download's file of its size naming that episode, an import record of it naming it, what its names told
    // when it was set aside, or Plex showing a file of its size as that episode. None: only on the owner's word.
    const names = (id: number) => (read.importedAs.get(id) ?? []).some((n) => { const x = matchByTitle(n, read.eps); return x.sure && x.episodes.length === 1 && x.episodes[0].id === e.id; });
    const told = (!!bySize && bySize.holds.some((h) => h.id === e.id)) || names(a.fileId) || !!a.holds?.includes(e.id) || plexEps.some((p) => p.season === season && p.index === e.episodeNumber && p.sizes.includes(a.size));
    if (!told && !o.unsure) return { ok: false, why: 'not_told' };
    // The file there: told, by the same evidence, to be that episode (else what it holds is not known either).
    const thereRead = readFile(there, [e], read.eps, read.importedAs, tf ? sizeIndex(tf, read.eps) : null);
    const thereHolds = thereRead && thereRead !== 'noTitle' ? thereRead.holds.map((h) => h.id) : [];
    const seriesPath = (read.series.path ?? '').replace(/\/+$/, '');
    const root = diskRootOf(seriesPath);
    const rootHost = root ? deps.hostPath(root) : null;
    const showFolder = seriesPath ? deps.hostPath(seriesPath) : null;
    if (!root || !rootHost || !showFolder || !showFolder.startsWith(`${rootHost}/`)) return { ok: false, why: 'unknown' };
    // The file set aside must be on the show's disk, in its old run's own set-aside folder.
    if (!a.held.startsWith(`${path.join(old.hold, 'set aside')}/`) || !old.hold.startsWith(`${rootHost}/`)) return { ok: false, why: 'unknown' };
    if (!disk.mounted(showFolder) || !disk.mounted(old.hold)) return { ok: false, why: 'disk_away' };
    const enginePathOf = (f: LibFile) => f.path || `${seriesPath}/${f.relativePath ?? ''}`;
    const from = deps.hostPath(enginePathOf(there));
    if (!from || !from.startsWith(`${showFolder}/`)) return { ok: false, why: 'unknown' };
    const when = now();
    const holdEngine = `${root}/${CORE_DISK_DIR}/placing/${seriesId}-s${season}-${when}`;
    const hold = deps.hostPath(holdEngine);
    if (!hold) return { ok: false, why: 'unknown' };
    let files: HeldFile[];
    try {
      const [st, sa] = [await disk.stat(from), await disk.stat(a.held)];
      if (!st || (there.size != null && st.size !== there.size) || !sa || sa.size !== a.size) return { ok: false, why: 'changed' };
      const ext = path.extname(from);
      const stem = path.basename(from, ext);
      const beside = (await disk.list(path.dirname(from))).filter((n) => SUBS.test(n) && subBase(n) === stem);
      const name = safeName(path.basename(from));
      const heldA = path.basename(a.held);
      files = [
        // The episode's current file, set aside with its own subtitles (first: it leaves the episode the other goes to).
        { from, held: path.join(hold, 'set aside', name), engineFrom: enginePathOf(there), engineHeld: `${holdEngine}/set aside/${name}`, name: path.basename(from), size: st.size, fileId: there.id, atIds: [e.id], episodeIds: [], line: `${label(pe(e))} → set aside`, subs: beside.map((n) => ({ from: path.join(path.dirname(from), n), held: path.join(hold, 'set aside', n) })), aside: true, quality: there.quality, languages: there.languages, releaseGroup: there.releaseGroup, ...(thereHolds.length ? { holds: thereHolds } : {}), ...(told ? {} : { unchecked: e.episodeNumber }) },
        // The file set aside, into the holding folder and then into the episode (its own subtitles stay set aside).
        { from: a.held, held: path.join(hold, heldA), engineFrom: a.engineHeld, engineHeld: `${holdEngine}/${heldA}`, name: a.name, size: a.size, fileId: 0, atIds: [], episodeIds: [e.id], line: `set aside → ${label(pe(e))}`, subs: [], swapOf: { at: old.at, fileId: a.fileId }, quality: a.quality, languages: a.languages, releaseGroup: a.releaseGroup },
      ];
    } catch {
      return { ok: false, why: 'disk_unread' };
    }
    const atWork = await engineAtWork(deps.engine, seriesId, [e.id]);
    if (atWork !== 'ok') return { ok: false, why: atWork === 'silent' ? 'unknown' : 'engine_busy' };
    // The old record says where its file is going, saved with the new run (rule 1); settled when that run ends.
    const show = `${read.series.title ?? `show ${seriesId}`}${read.series.year ? ` (${read.series.year})` : ''}`;
    deps.log(`Use this one instead: ${a.name} into ${label(pe(e))}; the file there (${path.basename(from)}) set aside (${show})`);
    return await launch(deps, {
      seriesId, season, show, at: when, hold, showFolder, files, bringing: [],
      before: () => {
        a.swapping = when;
        put(deps.store, old, when);
      },
    });
  } finally {
    running.delete(seriesId);
  }
}

/**
 * The old record of a file "used instead", once its swap run ended: brought into its episode (`usedInstead`), back in its
 * set-aside folder (as it was), or left in the swap's holding folder or seen nowhere (said, with where).
 */
function settleSwaps(deps: SeasonDeps) {
  const now = (deps.now ?? Date.now)();
  for (const old of runs(deps.store).filter((r) => r.files.some((f) => f.swapping))) {
    let changed = false;
    for (const f of old.files.filter((x) => x.swapping)) {
      const swap = runs(deps.store).find((r) => r.seriesId === old.seriesId && r.at === f.swapping);
      if (swap && open(swap)) continue;
      const h = swap?.files.find((x) => x.swapOf && x.swapOf.at === old.at && x.swapOf.fileId === f.fileId);
      if (h?.end === 'placed' || h?.end === 'moved') f.end = 'usedInstead';
      else if (h?.end === 'held' || h?.end === 'lost') Object.assign(f, { end: h.end, nowAt: h.end === 'held' ? h.held : undefined });
      delete f.swapping;
      changed = true;
    }
    if (changed) put(deps.store, old, now);
  }
}

/** Follows a run just sent: asked every 20 seconds for up to 20 minutes (the timer goes on after that). */
export async function followSeason(deps: SeasonDeps, seriesId: number, season: number, wait = (ms: number) => new Promise((r) => setTimeout(r, ms).unref())): Promise<void> {
  const until = Date.now() + 20 * 60_000;
  while (Date.now() < until) {
    await wait(20_000);
    await seasonTick(deps);
    const r = seasonRunOf(deps.store, seriesId, season);
    if (!r || !open(r)) return;
  }
}

/** Subtitle files set aside in a run's holding folder that never went back (they were fetched for the wrong episodes). */
const subsAside = (r: SeasonRun) => (r.phase === 'done' ? r.files.filter((f) => f.end !== 'putBack').reduce((n, f) => n + f.subs.length, 0) : 0);

/**
 * State now's line: the last 30 days' runs; `!!` for a step stuck, a command that does not end, files left held or seen
 * nowhere. The subtitles set aside are a plain count.
 */
export function seasonPlaceLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const all = get<SeasonRun[]>(SEASON_PLACE_KEY) ?? [];
  const last = [...all].sort((a, b) => b.at - a.at)[0];
  const broken: string[] = [];
  for (const r of all) {
    const name = `${r.show} ${sNN(r.season)}`;
    if ((r.phase === 'moving' || r.phase === 'sending') && now - r.phaseAt > STUCK_MS) broken.push(`${name}: still ${r.phase} since ${new Date(r.phaseAt).toISOString()}${r.why ? ` (to be put back: ${r.why})` : ''}`);
    if (r.phase === 'sent' && now - r.phaseAt > COMMAND_LONG_MS) broken.push(`${name}: the shows engine's import (command ${r.commandId}) has not ended in ${Math.round((now - r.phaseAt) / 3_600_000)} h; its files wait in the holding folder`);
    if (r.cancelWanted && open(r)) broken.push(`${name}: the import (command ${r.commandId}) waits in the shows engine's queue and its cancel is not confirmed; asked again every 2 minutes`);
    const held = r.files.filter((f) => f.end === 'held').length;
    if (held) broken.push(`${name}: ${held} file(s) left in the holding folder ${r.hold}`);
    const lost = r.files.filter((f) => f.end === 'lost').length;
    if (lost) broken.push(`${name}: ${lost} file(s) seen neither in the holding folder ${r.hold} nor at their old place`);
    // An episode brought from a download: sent and not ended, or waiting for the engine past its own limit (it gives up
    // after BRING_WAIT_MS by itself; still open well after that, nothing is finishing it).
    const bringing = (r.bring ?? []).filter((b) => !b.end).length;
    if (bringing && open(r) && r.bringSentAt != null && now - r.bringSentAt > COMMAND_LONG_MS) broken.push(`${name}: ${bringing} episode(s) brought from a download (command ${r.bringCommandId ?? 'not known'}) not ended in ${Math.round((now - r.bringSentAt) / 3_600_000)} h`);
    else if (bringing && open(r) && r.bringSentAt == null && now - (r.bringFirstAt ?? r.phaseAt) > BRING_WAIT_MS + STUCK_MS) broken.push(`${name}: ${bringing} episode(s) to bring from a download still not sent since ${new Date(r.bringFirstAt ?? r.phaseAt).toISOString()}`);
    // "Delete" of files set aside (engines/asidetrash.ts): a move stuck halfway, or a trash past its week.
    for (const f of r.files) {
      if ((f.trashing && now - f.trashing > STUCK_MS) || (f.untrashing && now - f.untrashing > STUCK_MS)) broken.push(`${name}: a ${f.trashing ? 'delete' : 'undo'} of ${f.name} stopped halfway (${f.trash?.dir ?? r.hold}); the disk did not settle it`);
      if (f.end === 'trashed' && f.trash && now - f.trash.at > TRASH_LATE_MS) broken.push(`${name}: ${f.name} has been in the trash ${Math.round((now - f.trash.at) / 86_400_000)} days (${f.trash.dir}); it should have been removed after 7`);
    }
    const returning = r.files.filter((f) => f.returning && now - f.returning > STUCK_MS).length;
    if (returning) broken.push(`${name}: ${returning} file(s) set aside asked to be put back more than 30 minutes ago, still not settled: a file with both its old place and the holding folder (the move stopped half-way), or a disk that does not answer (${r.hold})`);
  }
  const subs = all.reduce((n, r) => n + subsAside(r), 0);
  // Files the owner set aside: kept on purpose, a plain count.
  const aside = all.reduce((n, r) => n + r.files.filter((f) => f.end === 'aside').length, 0);
  return {
    machine: 'Seasons put in their own episodes (library)',
    state: last ? `${last.show} ${sNN(last.season)}: ${last.phase}${last.why ? ` (${last.why})` : ''} · 30 d: ${all.length} run(s)${aside ? ` · ${aside} file(s) set aside by the owner, kept in holding folders` : ''}${subs ? ` · ${subs} subtitle file(s) set aside in holding folders` : ''}` : 'none in 30 d',
    ...(last ? { since: new Date(last.phaseAt).toISOString() } : {}),
    broken,
  };
}

/** The report's lines: each run of the last 30 days (and older ones that still hold files), file by file. */
export function seasonPlaceReport(get: <T>(key: string) => T | null): string {
  const all = (get<SeasonRun[]>(SEASON_PLACE_KEY) ?? []).sort((a, b) => b.at - a.at);
  if (!all.length) return 'none in 30 days';
  const out: string[] = [];
  for (const r of all) {
    const n = (e: HeldFile['end']) => r.files.filter((f) => f.end === e).length;
    out.push(`${new Date(r.at).toISOString().slice(0, 16)}Z ${r.show} ${sNN(r.season)}: ${r.phase}${r.why ? ` (${r.why})` : ''} since ${new Date(r.phaseAt).toISOString().slice(0, 16)}Z · ${r.files.length} file(s): ${n('placed')} in their episodes, ${n('moved')} moved not seen, ${n('putBack')} put back, ${n('held')} left held, ${n('lost')} seen nowhere${n('aside') ? `, ${n('aside')} set aside` : ''}${r.commandId != null ? ` · command ${r.commandId}` : ''} · holding folder ${r.hold}`);
    for (const b of r.bring ?? []) out.push(`  ${b.line}: ${b.name} — ${b.end ?? 'on its way'}${b.via ? ` (asked from ${VIA_WORDS[b.via]})` : ''}${b.end ? `: ${b.why ?? BRING_WHY[b.end]}` : ''}`);
    const endWords = (f: HeldFile) => (f.end === 'usedInstead' ? 'used instead of the file of its episode' : f.end === 'trashed' ? `deleted: in the trash ${f.trash?.file ?? ''} until ${f.trash ? new Date(f.trash.at + TRASH_KEEP_MS).toISOString().slice(0, 10) : '?'}` : f.end === 'deleted' ? 'deleted (removed from the trash for good)' : (f.end ?? 'on its way'));
    for (const f of r.files) out.push(`  ${f.line}: ${f.name}${f.subs.length ? ` (+${f.subs.length} subtitle file(s)${f.end === 'putBack' ? '' : ' set aside'})` : ''} — ${endWords(f)}${f.end === 'aside' ? ` (kept in ${f.held})` : ''}${f.nowAt ? ` (left in ${f.nowAt})` : ''}${f.trashing ? ' (being deleted)' : ''}${f.untrashing ? ' (being brought back from the trash)' : ''}${f.swapping ? ' (being used instead)' : ''}${f.subsLeft ? ` (${f.subsLeft} subtitle file(s) of the same episode left beside its old place)` : ''}${f.returning ? ' (being put back)' : ''}`);
  }
  return out.join('\n');
}
