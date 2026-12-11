import { readViewingAnswer } from './viewing.ts';
import type { SeasonWaitView } from './seasonwait.ts';
import type { TitleFacts } from './facts.ts';
import type { UseBody } from './vpnpicture.ts';
import { vpnAnswer } from './vpnanswer.ts';
import type { FileTiming } from './subtiming.ts';
import { notKnownOf } from './pollflight.ts';
import { answerFits, restartedFit, staleOfHeaders, type StaleMarks } from './stale.ts';

export interface Settings {
  setupComplete: boolean;
  /** Only on a Mac that handed over to a new one (core/src/system/handedover.ts): its page is all Core serves there. */
  handedOver?: { at: number | null; idKnown: boolean; backupDir: string | null };
  autoDiagnostics?: boolean;
  language: 'he' | 'en';
  contentLanguage: 'he' | 'en';
  libraryRoot: string | null;
  vpn: { provider: 'nordvpn' | 'other' | 'none' | null; otherProvider?: string; serverCountries?: string; serverCity?: string };
  devices: string[];
  rules: Rules;
}

/**
 * `excludedLanguages` (TMDB original-language codes) is optional on read: a Core from before the rule answers
 * without it, and the page then sends nothing for it.
 */
export interface Rules {
  movies: { enabled: boolean; minImdbRating: number; minImdbVotes: number; excludedGenres: number[]; excludedLanguages?: string[]; lookbackDays: number };
  tv: { enabled: boolean; minImdbRating: number; minImdbVotes: number; excludedGenres: number[]; excludedLanguages?: string[]; networks: number[]; lookbackDays: number };
}

export type Reason =
  | { code: 'genre_excluded'; genre: string; genreId: number }
  | { code: 'language_excluded'; language: string }
  | { code: 'rating_below'; rating: number; min: number }
  | { code: 'votes_below'; votes: number; min: number }
  | { code: 'no_imdb_rating' }
  | { code: 'network_not_followed'; networks: string[] }
  | { code: 'not_released_digitally' }
  | { code: 'auto_disabled' };

export interface Candidate {
  id: number;
  kind: Kind;
  tmdbId: number;
  imdbId: string | null;
  title: string;
  titleHe: string | null;
  year: number | null;
  overview: string | null;
  overviewHe: string | null;
  poster: string | null;
  backdrop: string | null;
  imdbUrl: string | null;
  genres: { id: number; name: string }[];
  networks: { id: number; name: string }[];
  releaseDate: string | null;
  imdbRating: number | null;
  imdbVotes: number | null;
  reasons: Reason[];
  status: string;
  error: string | null;
}

export interface DiscoveryStatus {
  running: boolean;
  lastRun: string | null;
  lastError: string | null;
  lastResult: { movies: number; shows: number; added: number } | null;
  ratingsUpdated: string | null;
  counts: { kind: Kind; decision: string; status: string; n: number }[];
}

export interface UpdateStatus {
  enabled: boolean;
  current: string;
  latest: string | null;
  available: boolean;
  notes: string | null;
  changes: { he: string[]; en: string[] } | null;
  state: 'idle' | 'checking' | 'downloading' | 'installing' | 'restarting' | 'error';
  error: string | null;
  lastCheck: string | null;
  autoUpdate: boolean;
  /** 'beta': this Mac takes new versions before everyone else (the box in the Updates card). */
  channel: 'stable' | 'beta';
  rolledBack: string | null;
  /** What the automatic install, or a restart that is due, waits for now (an older Core sends nothing). */
  waitingFor?: 'viewing' | 'organize_running' | 'library_switch_running' | 'disk_erase_running' | 'selftest_running' | 'host_switch_running' | null;
}

export interface OrganizeItem {
  id: number;
  kind: 'movie' | 'tv' | 'junk' | 'unknown';
  path: string;
  size: number;
  title: string | null;
  year: number | null;
  episode: string | null;
  quality: string | null;
  poster: string | null;
  imdbRating: number | null;
  imdbVotes: number | null;
  action: 'import' | 'delete' | 'keep';
  reason: string;
  selected: boolean;
  status: 'pending' | 'done' | 'error';
  error: string | null;
}

export interface CleanupSuggestion {
  kind: 'movie' | 'tv';
  id: number;
  title: string;
  year: number | null;
  poster: string | null;
  size: number;
  reason: 'watched_long_ago' | 'never_watched';
  lastViewed: string | null;
  added: string | null;
}

export interface Disk {
  device: string;
  mountPoint: string;
  name: string;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  external: boolean;
  libraryRoot: string;
  fsType: string | null;
  readOnly: boolean;
}

export class ApiError extends Error {
  /** `info`: whatever else Core's answer carried besides the code (for example `hours` with `hnr_risk`). */
  constructor(public status: number, public code: string, public info: Record<string, unknown> = {}) {
    super(code);
  }
}

/**
 * No answer from CineHarbor itself: the connection failed (away from home, the Mac off or restarting), or
 * something on the way (the tunnel) answered for it with a bare status and no error code of Core's.
 */
export const isNoAnswer = (e: unknown) => e instanceof TypeError || (e instanceof ApiError && e.status >= 500 && /^\d+$/.test(e.code));

/** What to tell the viewer when adding a title failed. */
export function addErrorText(t: (k: string, o?: Record<string, unknown>) => string, e: unknown): string {
  const code = e instanceof Error ? e.message : String(e);
  const key =
    code === 'metadata_unavailable'
      ? 'preview.metadataUnavailable'
      : code === 'engines_unavailable'
        ? 'preview.enginesUnavailable'
        : code === 'no_room'
          ? 'preview.noRoom'
          : code === 'placement_unknown'
            ? 'preview.disksUnknown'
            : 'preview.failed';
  return t(key, { error: failReason(t, e) });
}

/**
 * Why an action failed, in plain words, from Core's error code. Never the engine's raw text (it is in the
 * log): an unknown code becomes "an unexpected error".
 */
export function failReason(t: (k: string) => string, e: unknown): string {
  // fetch() itself failed: no answer at all from the Mac at home.
  if (e instanceof TypeError) return t('failure.unreachable');
  const code = e instanceof ApiError ? e.code : '';
  if (code === 'engines_unavailable') return t('failure.engines');
  if (code === 'address_refused') return t('failure.addressRefused');
  if (code === 'downloads_paused') return t('failure.paused');
  if (code === 'moved_lately') return t('failure.movedLately');
  if (/timeout|timed out|aborted/i.test(code)) return t('failure.timeout');
  // An engine that is up but not ready ("Request failed with status code 503").
  if (/status code 50[234]|HTTP 50[234]/.test(code)) return t('failure.engines');
  return t('failure.unexpected');
}

/**
 * Why removing from the library failed, as one plain sentence. Shared by "Remove from library" and the
 * Organize page, so both say it the same way. `res` is null when the Mac at home did not answer at all.
 */
export function removeFailText(t: (k: string, o?: Record<string, unknown>) => string, res: Response | null, code: string, body: { tv?: string } = {}): string {
  // Refused because it plays now (the TV's name isolated in the sentence): wherever no "stop and remove" is offered,
  // the sentence says to stop it there, or to keep the files (RemoveFromLibrary offers more when it can).
  if (code === 'playing') return t('stopRemove.playingElsewhere', { tv: `\u2068${body.tv ?? ''}\u2069` });
  if (code === 'in_queue') return t('remove.inQueue');
  if (code === 'folder_not_found') return t('remove.folderNotFound');
  if (code === 'other_disk') return t('remove.otherDisk');
  if (code === 'queue_unavailable') return t('remove.notChecked');
  if (code === 'disk_missing') return t('remove.organizeDiskAway');
  if (code === 'delete_unconfirmed') return t('remove.notConfirmed');
  if (code === 'removed_not_moved') return t('remove.removedNotMoved');
  if (/EACCES|EPERM|permission/i.test(code)) return t('remove.noPermission');
  return t('remove.failed', { reason: res ? failReason(t, new ApiError(res.status, code)) : t('failure.unreachable') });
}

/**
 * What goes under "Details" after a failed removal: the folder of files that could not be moved (the owner
 * needs it to find them), nothing for a failure that already has its own sentence, the raw words otherwise.
 */
export function removeFailDetail(body: { error?: string; folder?: string }): string | null {
  const code = body.error ?? '';
  if (code === 'removed_not_moved') return body.folder ?? null;
  return ['in_queue', 'folder_not_found', 'other_disk', 'queue_unavailable', 'disk_missing', 'delete_unconfirmed', 'playing'].includes(code) ? null : code || null;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json', ...init?.headers } : init?.headers,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? String(res.status), body);
  }
  return res.json() as Promise<T>;
}

export type { SubtitleSite } from './subsites.ts';
import type { SubtitleSite } from './subsites.ts';
export type Kind = 'movie' | 'tv';
export type TvMonitor = 'future' | 'latestSeason' | 'all';

export interface LibraryItem {
  kind: Kind;
  /** Downloaded, but Bazarr has no Hebrew subtitles for it yet. */
  noHebrewSubs?: boolean;
  id: number | null;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  title: string;
  year: number;
  overview: string;
  poster: string | null;
  fanart: string | null;
  imdbRating: number | null;
  imdbVotes: number | null;
  imdbUrl: string | null;
  genres: string[];
  network?: string;
  inLibrary: boolean;
  downloaded: boolean;
  /** `unknown`: in the library, but the library could not be read for this search result: no status is shown. */
  status: 'downloaded' | 'partial' | 'downloading' | 'wanted' | 'not_in_library' | 'unknown';
  quality: string | null;
  sizeOnDisk: number;
  episodes?: { have: number; total: number };
  progress?: number;
  /** In the library and whole, with another version in the download queue (`progress` is that download's). */
  upgrading?: boolean;
  titleHe?: string | null;
  overviewHe?: string | null;
  releaseDate?: string | null;
  addedAt?: string | null;
  /** The Movies and TV lists only: TMDB's code of the language it was made in; null when not known, absent from a Core from before. */
  originalLanguage?: string | null;
}

interface TmdbExtra {
  titleHe?: string | null;
  overviewHe?: string | null;
  overviewEn?: string | null;
  backdrop: string | null;
  /** Where it was made, its language, who made it; missing from a Core from before. */
  facts?: TitleFacts;
}

export interface MovieDetail extends LibraryItem, TmdbExtra, StaleMarks {
  /** 'downloads': the downloads' part of this page is not known right now (the download program, or the queue, did not answer). */
  notKnown?: string[];
  runtime: number | null;
  certification: string | null;
  file: { name: string; size: number; quality: string; hdr: string | null; video: string | null; audio: string | null; embeddedSubtitles: string | null; added: string } | null;
  queue: { id: number; release: string; quality: string | null; progress: number; size: number; status: string; timeleft: string | null }[];
}

export interface EpisodeRow {
  id: number;
  number: number;
  /** Its file (null: none known); one file can hold two episodes ("stop and remove" says so). */
  fileId?: number | null;
  title: string;
  airDate: string | null;
  overview: string;
  monitored: boolean;
  status: 'downloaded' | 'downloading' | 'upcoming' | 'wanted' | 'skipped';
  quality: string | null;
  hdr: string | null;
  size: number | null;
  progress: number | null;
  /** Its download in the queue, if it is downloading. */
  queueId?: number | null;
  hash?: string | null;
  download?: { release: string; indexer: string | null; quality: string | null; timeleft: string | null; problem: string | null } | null;
}

export interface ShowDetail extends LibraryItem, TmdbExtra, StaleMarks {
  /** As on a film's page. */
  notKnown?: string[];
  seriesStatus: string | null;
  /** DVD/SD quality allowed for this show (it was never made in HD). */
  dvd?: boolean;
  seasons: { number: number; monitored: boolean; have: number; total: number; aired: number; sizeOnDisk: number; episodes: EpisodeRow[] }[];
  /** The specials (season 0), not shown as a season: "stop and remove" finds one that plays. */
  specials?: { id: number; number: number; fileId: number | null }[];
}

export interface Release {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  size: number;
  seeders: number | null;
  quality: string;
  score: number;
  rejected: boolean;
  rejections: string[];
  ageHours: number | null;
  /** The season packs list: a pack of several seasons (taken the whole-show way, never by the engine's grab). */
  multi?: { from: number; to: number } | 'all' | null;
  downloadUrl?: string;
  magnetUrl?: string;
}

export interface SubtitleResult {
  provider: string;
  subtitle: string;
  language: string;
  hi: boolean;
  forced: boolean;
  score: number;
  releases: string[];
  uploader: string | null;
  matches: string[];
  missing: string[];
  originalFormat: boolean;
}

/** A translation's state as Core tells it (routes/subtitles.ts, `viewOf`). */
export interface TranslationJob {
  status: string;
  progress: number;
  max: number;
  message: string;
  stuck: boolean;
  codec?: string | null;
  words?: string;
  /** Waiting in CineHarbor's line (`status: 'queued'`): how many translations are ahead of it. */
  place?: number;
}
/** How a reading of a film's built-in English picture subtitles stands (routes/subtitles.ts, `/ocr`; docs 9.27). */
export interface OcrStatus {
  /** This Core reads picture subtitles at all. */
  available: boolean;
  /** The title's English subtitles inside the video are known to be pictures (Blu-ray ones). */
  pictures: boolean | null;
  state: 'none' | 'waiting' | 'extract' | 'ocr' | 'clean' | 'ready' | 'handed' | 'failed';
  percent: number | null;
  held: 'turn' | 'watching' | 'paused' | 'disk' | 'engine' | null;
  reason: string | null;
  words: string | null;
  handed: 'asked' | 'in_line' | 'no_key' | 'hebrew_present' | 'hebrew_kept' | 'file_there' | 'hebrew_read' | null;
  lines: number | null;
  /** `he`: the film's Hebrew pictures are read, for an offline copy (no English pictures to read and translate); missing from an older Core. */
  lang?: 'he';
  /** The English file made can be downloaded. */
  file: boolean;
  /** The card's step, how far that step is, since when it runs, the time it may still take, and since when it waits. */
  step?: 'wait' | 'extract' | 'read' | 'clean' | 'translate' | null;
  stepPercent?: number | null;
  since?: number | null;
  etaMs?: number | null;
  heldSince?: number | null;
  /** In the translation step: how the translation it asked stands (`queued`, `starting`, `pending`, `running`). */
  translation?: string | null;
  /** The film's English picture tracks (best first), the one read, and whether an older reader read it. */
  tracks?: { index: number; title: string | null; deaf: boolean; frames: number | null }[];
  track?: number | null;
  older?: boolean;
  /** Handed, and the title's Hebrew was translated afterwards by a request of its own (from another English file, maybe). */
  later?: boolean;
}
export interface TranslationStatus {
  hebrew: boolean;
  job: TranslationJob | null;
  /** The engine's job list could not be read: `job` is what Core's record saw last. */
  engineSilent?: boolean;
  /** The list was read, and the engine does not show this translation yet (Core asked it, and it answered). */
  notShown?: boolean;
  /** The re-time to the sound owed after a translation made from an English file (routes/subtiming.ts). */
  retime?: RetimeAfter | null;
}
export interface RetimeAfter {
  state: 'owed' | 'running' | 'done';
  end: string | null;
  ms: number | null;
  progress: number | null;
}

/**
 * One translation asked from here (GET /api/subtitles/translations, Core's record): `state` `running` / `waiting` (in
 * CineHarbor's line, or in the engine's) / `starting` / `paused` (subtitles stopped on purpose: `reason` says why) /
 * `done` / `failed` (`reason` a code the window has a sentence for). The one with the engine first, then those waiting
 * in the order they were asked, then the ended ones, newest first.
 */
export interface TranslationRow {
  key: string;
  kind: 'movie' | 'episode';
  id: number;
  title: string;
  page: string | null;
  state: 'running' | 'waiting' | 'starting' | 'paused' | 'done' | 'failed' | 'reading';
  progress: number | null;
  /** A reading of the title's picture subtitles: its step (`progress` is that step's percent). */
  step?: string | null;
  reason: string | null;
  words: string | null;
  codec: string | null;
  askedAt: number;
  endedAt: number | null;
  /** The re-time to the sound owed after it (shown under "Translated"). */
  retime?: RetimeAfter | null;
}

/**
 * Punctuation in Hebrew subtitles as Core tells it (routes/submarks.ts): `wrap` (every Hebrew line marked) or `off`;
 * a whole pass running with how far it is and why it waits; and after it what the last whole pass counted.
 */
export interface SubtitleMarksView {
  mode: 'wrap' | 'off';
  phase: 'idle' | 'running';
  done: number | null;
  total: number | null;
  /** `list`: the list of subtitle files could not be read. `disk`: a library disk that is there does not answer in time. */
  waiting: 'viewing' | 'unknown' | 'stopped' | 'locked' | 'engines' | 'list' | 'short' | 'disk' | null;
  /** `listed`: how many Hebrew subtitle files there are; `files`: those that hold Hebrew lines and are as the mode wants them. */
  last: { at: number; listed: number; files: number; skipped: number; away: number; failed: number; later: number } | null;
}

/** The punctuation trial as Core's record has it (routes/rtltrial.ts): the title, and the four files by their letters. */
export interface SubtitleTrialView {
  kind: 'movie';
  id: number;
  at: number;
  /** `writing`: cut in the middle of its writing (the files may not all be there). */
  state: 'writing' | 'written';
  files: { letter: string; label: string; name: string }[];
}

export interface SubtitleStatus {
  present: { code2: string; name: string; path: string | null; forced: boolean; hi: boolean; file_size?: number }[];
  missing: { code2: string; name: string }[];
  /**
   * Hebrew and English `.srt` files beside the video that the subtitle engine does not list (a file that came with the
   * download under a name such as "Film.Hebrew.srt"): only their timing can be changed. None from an older Core.
   */
  beside?: { code2: string; path: string }[];
  /** False: the video's folder could not be read just now (the disk asleep or away), so `beside` tells nothing. */
  besideRead?: false;
  /** Of the files beside the video, the one of each language a copy for the phone takes (their paths). */
  phonePlays?: string[];
}

/** Where a whole-show pack is, from its stored job (Core's `packPhase`). `orphan`: a pack torrent no job follows. */
export type PackPhase = 'choosing' | 'downloading' | 'importing' | 'dvdWait' | 'kept' | 'keptUnchecked' | 'orphan';

/** Only the owner will end it (Core's `verdictOf`, the table in docs/STATE-MACHINES.md 12.5). */
export type VerdictNeed = 'packKept' | 'packUnchecked' | 'packOrphan' | 'packDead' | 'notUpgradeGone' | 'notUpgradePrivate' | 'unclear' | 'unclearMovie' | 'filesGone' | 'noVideo' | 'engineSays' | 'fakePrivate' | 'packNumbering';
/** It ends by itself, or it waits: said calmly. */
export type VerdictNote = 'keptSeeding' | 'packBringing' | 'noSourcesPrivate' | 'packWaits' | 'cleanerRemoves' | 'fakeRemoves' | 'cleanerReleases' | 'notUpgradeSeeding' | 'notUpgrade' | 'noSources' | 'movieImport' | 'movieImportSent' | 'enginePending' | 'packOrphanSeeding' | 'packNothingNeeded' | 'packNothingTaken' | 'heldNotNeeded';
/**
 * What Core says about a download (the same on every record of it). Absent: nothing beyond the status; null: not known
 * right now. `waits`: what the note's promise waits for - downloads to resume (paused), or the library disk (away while
 * downloads run). Core decides it from what it holds; the page's own pause poll decides no line.
 */
/** An episode a verdict names (a season, a number, the engine's title for it). */
export type VerdictEpisode = { season: number; number: number; title: string };
/**
 * `episodes` with a need: the episodes it is about. With `cleanerReleases`: `joined`, how many files the library keeps
 * joined (two parts in one file); `seed`, for a private site's torrent, the minutes it still owes the site (`left`, 0 when done),
 * `ratio` when downloaded in part, empty when that cannot be told. `placed`: how many files "Put each file in its own
 * episode" sent and saw come in; `tried` with a need: it was tried, and `episodes` did not come in (with `names`: the
 * files that did not, out of `of` sent, `placed` of them in). A kept whole-show
 * pack: `left`, its named episodes still not in the library (`episodes`), `unnamed`, its videos that name none;
 * `packBringing` with `count`: they are being brought from the download now.
 */
export type Verdict =
  | { need: VerdictNeed; episodes?: VerdictEpisode[]; tried?: true; placed?: number; of?: number; names?: string[]; left?: number; unnamed?: number; counted?: true; says?: string; owes?: true }
  | { note: VerdictNote; waits?: 'resume' | 'disk'; joined?: number; placed?: number; seed?: { left?: number; ratio?: true }; count?: number }
  | null;

/** Home's list (`GET /api/activity`). Kept on disk across a restart: a change here changes its shape (core/src/engines/keptshape.ts). */
export type ActivityAnswer = { downloadSpeed: number | null; uploadSpeed: number | null; items: ActivityItem[]; engines?: 'ok' | 'starting' | 'held' | 'down' | 'silent'; sources?: { movies: boolean; tv: boolean; torrents: boolean } } & StaleMarks;

export interface ActivityItem {
  verdict?: Verdict;
  /** Whose download it is: the movies' queue, the shows' queue, or a whole-show pack CineHarbor follows itself. */
  source: 'movies' | 'tv' | 'pack';
  /** From a private site, by what Core knows at once (the site in the record, the tracker, a pack's job); null: not known right now. */
  privateSite: boolean | null;
  /** Something can be searched for in its place: a movie, an episode (a whole-show pack: never). */
  searchable: boolean;
  /** The engine grabbed it itself from a site it names (one CineHarbor took itself names none). */
  grabbed: boolean;
  /** A whole-show pack: where it is. */
  phase?: PackPhase;
  /** A whole-show pack CineHarbor fetches itself: 'missing', 'all' or 'season:N'. */
  seriesPack?: string;
  /** The seasons that pack's torrent holds, from its name (one, or a run: [1, 2, 3]); absent: the whole show, or not known. */
  packSeasons?: number[];
  /** A season pack shown as one card: all its episodes. */
  episodeIds?: number[];
  id: string;
  queueId: number;
  kind: Kind;
  libraryId: number | null;
  episodeId: number | null;
  hash: string | null;
  /**
   * Not known (null) on a whole-show pack Core sends from its stored job while qBittorrent's list was not read
   * (`sources.torrents` false), as are `progress` and `size`.
   */
  speed: number | null;
  seeds: number | null;
  position: number | null;
  title: string;
  subtitle: string | null;
  poster: string | null;
  release: string;
  quality: string | null;
  progress: number | null;
  size: number | null;
  status: string;
  timeleft: string | null;
  error: string | null;
  /** "Add to the library" was asked for this download in the last 15 minutes: the engine is adding it. */
  adding?: boolean;
  /** "Add to the library" was asked, its time is over, and the download still waits: the engine did not carry it out. */
  notAdded?: boolean;
  /** A season's files waiting for this download before they are put in their own episodes (core/src/engines/seasonwait.ts). */
  seasonWait?: number;
}

/** What "Share" gets from Core (GET /api/share): the text to share, or why there is nothing to share. */
export type ShareAnswer = { ok: true; title: string; magnet: string; text: string } | { ok: false; why: 'private' | 'gone' | 'unknown' };

/** "Add to the library": the engine's match per file (GET /api/import/proposal, core/src/engines/manualimport.ts). */
export interface ImportEpisode {
  id: number;
  season: number;
  number: number;
  title: string | null;
}
export interface ImportProposal {
  kind: Kind;
  hash: string;
  title: string | null;
  files: { path: string; name: string; size: number | null; episodes: ImportEpisode[]; movie?: { id: number; title: string | null }; refused: string | null }[];
  choices: ImportEpisode[];
  /** Nothing to add: the engine refuses every file because the library already has those episodes. */
  inLibrary?: boolean;
}
/** "Put each file in its own episode" (GET /api/import/place, core/src/engines/placebytitle.ts): each file by its title. */
export type PlacedEpisode = { season: number; number: number; title: string };
export interface PlaceFile {
  path: string;
  name: string;
  size: number | null;
  to: ImportEpisode[];
  named: string | null;
  /** `send`: goes to `to`; `inPlace`: already there; `unsure`: its title matches no episode, or two; `kept`: what it would replace cannot be told, or would be lost. */
  state: 'send' | 'inPlace' | 'unsure' | 'kept';
  /** Per episode it goes to: what the library's file there holds now (empty: no file). */
  replaces: { episode: ImportEpisode; holds: PlacedEpisode[] | null; aside?: true }[];
  engineSays: string | null;
  /** Why it is unsure or held back, in English for Core's log (the sheet says it in its own words). */
  why?: string;
  /** Held back because Plex already shows it as the episode its title names. */
  plexRight?: true;
  /** A pack's file with no title in its name, and the pack's own count does not tell it for sure: not sent. */
  noTitle?: true;
  /** From the library's own files (the show's page): the episodes it sits in now. */
  at?: ImportEpisode[];
  /** The name that carries its title (its scene name, the file it came from), or null. */
  told?: string | null;
  /** Held back: the file now in its episode stays, and would be deleted. */
  stays?: true;
  /** Episodes it sits in now that will have no file afterwards. */
  leaves?: ImportEpisode[];
  /** `told` is the name of a file of the download program with exactly its size. */
  bySize?: true;
  /** `told` is a file of a download whose name carries no title: what it holds is that download's own count. */
  byCount?: true;
  /** Its quality as the engine has it ("HDTV-1080p"). */
  quality?: string | null;
  /** Held back: the file there is, by its library name, the same episode (another release of it). */
  same?: { quality: string | null };
  /** It cannot be told and stands where another file would go: it may be set aside. */
  asideOffer?: true;
  /** Set aside in this plan (ticked): kept on the disk in a side folder, not put in any episode. */
  aside?: true;
  /** Offered: by its library name it is the same episode the file meant for it holds, in `quality` (that one: `incoming`). */
  asideSame?: { quality: string | null; incoming: string | null };
}
export interface PlaceProposal {
  kind: 'tv';
  hash: string;
  title: string | null;
  files: PlaceFile[];
  /** Seasons held back whole: Plex already shows each of their files as its own episode. */
  plexHeld?: number[];
  /** Plex could not be asked: planned without it. */
  plexUnknown?: true;
  /** Plex was set to count like the download program and has not renumbered the show yet. */
  plexRenumbering?: true;
  /** The season's sheet: Plex did not answer, so what may be brought was not checked with it. */
  bringPlexUnknown?: true;
  /** The season's sheet: files a download has for a missing episode that are not offered, and why. */
  bringRefused?: { episode: { id: number; season: number; number: number; title: string | null }; name: string; why: BringRefusal }[];
  /** The library's sheet: episodes that end with no file, each in a download still sharing (core/src/engines/placeseason.ts). */
  bring?: BringOffer[];
}
export interface BringOffer {
  key: string;
  name: string;
  size: number;
  episode: { id: number; season: number; number: number; title: string | null };
  /** It can be brought now; else the file there must be set aside first (`needsAside`, its path). */
  ready: boolean;
  needsAside?: string;
}
/** GET /api/show/:id/numbering (core/src/routes/numbering.ts): how Plex numbers the show against the download program. */
export interface ShowNumbering {
  plex: 'off' | 'engineSilent' | 'notKnown' | 'notInPlex' | 'read';
  ordering: string | null;
  seasons: { season: number; plex: number; engine: number; differs: boolean; comparable: boolean }[];
  differs: boolean;
  run: { phase: 'setting' | 'refreshing' | 'checking' | 'marks' | 'done' | 'failed'; at: number; from: string; to: string; restore: boolean; verdict: 'same' | 'differs' | 'notKnown' | null; why: string | null; marksBack: { watched: number; unwatched: number; progress: number; failed: number; unmatched?: number } | null; marksPending?: boolean; watchedSaved: number } | null;
  canRestore: boolean;
  /** The owner hid this card (core/src/engines/showcards.ts); it comes back by itself when something new happens to the show. */
  hidden?: boolean;
}
/** "Check every episode" (core/src/engines/episodecheck.ts). */
export interface EpisodeCheck {
  seriesId: number;
  show: string;
  at: number;
  plex: 'read' | 'notInPlex' | 'notKnown' | 'off';
  seasons: { season: number; right: number; wrong: number; plex: number; unknown: number; items: { season: number; number: number; title: string; state: 'right' | 'wrong' | 'plex' | 'unknown'; holds?: string; plexTitle?: string | null; named?: true }[] }[];
}
/** GET /api/show/:id/place (core/src/engines/placeseason.ts): the season's pack still in the queue, or the library's own files. */
export type SeasonPlaceAnswer = { ok: true; source: 'pack'; hash: string; proposal: PlaceProposal } | { ok: true; source: 'library'; proposal: PlaceProposal & { seriesId: number; season: number } } | { ok: false; why: 'unknown' | 'no_files' | 'no_title' };
/** GET /api/show/:id/shifted: the seasons whose files may sit in the wrong episodes, and the runs that put them in place. */
/** Why a file of a download that names a missing episode is not offered (core/src/engines/placeseason.ts `BringRefusal`). */
export type BringRefusal = 'waiting_run' | 'not_whole' | 'progress_unknown' | 'too_small' | 'other_show' | 'not_known' | 'not_episode' | 'inside_show' | 'other_disk' | 'plex_other' | 'number_unsure';

/** GET /api/show/:id/bring: the missing episodes of a season that a download already in the download program has (by title). */
export interface BringOffers {
  ok: true;
  season: number;
  offers: { episodeId: number; number: number; title: string | null; name: string; download: string | null; key: string }[];
  /** Files a download has for a missing episode (by title) that are not offered, and why (absent from an older Core). */
  refused?: { episodeId: number; number: number; name: string; why: BringRefusal }[];
  /** Files of the season would move first: that is the season's own "Check where each file belongs". */
  placeFirst: boolean;
  /** Episodes being brought now. */
  onTheWay: number[];
  /** "Download all missing" of this show on its way: bring first, then search the rest (absent from an older Core). */
  search?: { phase: 'planning' | 'packs' | 'searching' | 'waiting'; brought: number; searched: number | null; /** Packs first: the whole-show pack's decision (absent from an older Core). */ pack?: 'looking' | 'taken' | 'none' | null } | null;
}

/** A file set aside in a season, by any run (core/src/engines/asidetrash.ts `AsideItem`). Older Cores send only the first three. */
export interface AsideFile {
  fileId: number;
  name: string;
  returning: boolean;
  at?: number;
  size?: number;
  quality?: string | null;
  number?: number | null;
  hint?: { has: boolean; number: number; told?: boolean; unchecked?: true } | null;
  state?: 'aside' | 'returning' | 'trashing' | 'trashed' | 'swapping';
  swap?: { number: number; quality: string | null; unsure?: boolean };
  until?: number;
}

export interface ShiftedSeasons {
  seasons: { season: number; other: number; noTitle: number }[];
  /** The shows engine did not answer: nothing is said either way. */
  unknown: boolean;
  runs: { season: number; phase: 'moving' | 'sending' | 'sent' | 'done' | 'putBack'; at: number; files: number; bring?: { name: string; end: 'placed' | 'notIn' | 'taken' | 'notFound' | 'notSent' | null }[]; placed: number; putBack: number; held: number; why: string | null; aside?: AsideFile[] }[];
  /** The owner's OKs waiting for the download program, one per season (core/src/engines/seasonwait.ts). Older Cores send none. */
  waits?: SeasonWaitView[];  /** A download's files put in their own episodes that did not all come in (core/src/engines/placebytitle.ts): per season, how many did and the names of the files that did not. */
  partly?: { season: number; placed: number; of: number; names: string[] }[];
}
export type PlaceAnswer = { ok: true; proposal: PlaceProposal } | { ok: false; why: 'gone' | 'no_title' | 'no_files' | 'unknown' };
export type ImportProposalAnswer = { ok: true; proposal: ImportProposal } | { ok: false; why: 'gone' | 'no_title' | 'no_files' | 'unknown' };

export interface StackStatus extends StaleMarks {
  /** The engines' host did not answer just now: the containers are as last seen (`seenAt`); the phase, the message, the error and the holds are Core's own, live. */
  hostSilent?: boolean;
  /** The host answered and its list of the engines did not come back: `containers` is as last seen (`seenAt`), or empty. */
  listNotKnown?: boolean;
  seenAt?: string;
  phase: 'idle' | 'installing_docker' | 'waiting_for_host' | 'starting_docker' | 'pulling' | 'starting' | 'configuring' | 'ready' | 'error';
  message: string;
  error: string | null;
  log: string[];
  dockerInstalled: boolean;
  dockerRunning: boolean;
  containers: { service: string; state: string; health: string }[];
  /** Why the engines stay stopped on purpose (library_switch, stop_everything, disk_disconnected:<slug>). */
  holds?: string[];
  /** A start runs now (the phase may still be the one from before it). */
  applying?: boolean;
}

export interface VpnStatus {
  /** Core could not ask the VPN's container just now: the rest is its answer from before, so nothing is said as known. */
  notKnown?: boolean;
  enabled: boolean;
  connected: boolean;
  /** The Mac itself is on a VPN (CineHarbor's VPN then runs inside it). */
  hostVpn?: boolean;
  ip?: string;
  country?: string;
  /** Port the VPN forwards to us (Proton VPN etc.); null while waiting, absent when not supported. */
  forwardedPort?: number | null;
}

/** A heavy job that waits for the end of a viewing (Organize's Apply, a move between disks, moving to the Trash). */
export type ViewingJob = 'organize' | 'move' | 'cleanup';

/** What keeps the jobs on the waiting list from starting (GET /api/viewing `waitingFor`). */
export type ViewingBlock = 'viewing' | 'stop_everything' | 'switch' | 'disconnected' | 'move';

/** One entry of GET /api/viewing `waiting`. A move also says what it moves and where, so its page finds it again. */
export interface ViewingWaiting {
  id: string;
  job: ViewingJob;
  at: string;
  kind?: Kind;
  n?: number;
  to?: string;
  ids?: number[];
  /** A cleanup's titles, from every tap folded into it (the Disk space card shows them as waiting). */
  items?: { kind: Kind; id: number }[];
  /**
   * What this line waits for whatever else holds the list: a cleanup, a move between disks (`'move'`); a move,
   * a cleanup from the list that is still moving titles to the Trash (`'cleanup'`). An Organize never has it.
   */
  waitsFor?: 'move' | 'cleanup';
}

/** One of the last results of what waited (`done`, the last 24 hours). */
export interface ViewingDone {
  id: string;
  job: ViewingJob;
  at: string;
  outcome: 'starting' | 'started' | 'failed' | 'expired' | 'cancelled' | 'interrupted';
  error?: string;
  summary?: { ok: number; failed: number };
  /** A cleanup that did not move every title: the distinct refusal codes of those left (five at most). */
  errors?: string[];
}

/**
 * GET /api/viewing, answered from Core's store (never waits on Plex or the download program).
 * `up`/`down` are the chosen speeds (bytes/s, 0 = don't slow); `upInForce`/`downInForce` what was written while slowed.
 */
export interface ViewingStatus {
  enabled: boolean;
  up: number | null;
  down: number | null;
  state: 'off' | 'nobody' | 'watching' | 'unknown' | 'restoring';
  since: string | null;
  seenAt: string | null;
  slowed: boolean;
  upInForce: number | null;
  downInForce: number | null;
  restoring: boolean;
  /**
   * Why the waiting list starts nothing now: someone watches, Stop everything, the library's disk switch, a disk
   * disconnected on purpose; null when nothing is in the way (the next job starts within minutes). Absent from
   * a Core older than this field.
   */
  waitingFor?: ViewingBlock | null;
  waiting: ViewingWaiting[];
  done: ViewingDone[];
}

/** The switch "When a file has several sound tracks, choose English", and how many files were set to English so far. */
export type PlexSound = { enabled: boolean; chosen: number };

/** An answer Core gave, read as a viewing status: what the page does not know is left out, never trusted. */
async function viewingReq(url: string, init?: RequestInit): Promise<ViewingStatus> {
  const v = readViewingAnswer(await req<unknown>(url, init));
  if (!v) throw new ApiError(502, 'bad_answer');
  return v;
}

/** The Movies and TV list with what Core could not find out for it (its header), and its marks from memory. */
async function libraryAnswer(kind: Kind): Promise<{ items: LibraryItem[]; notKnown: string[] } & StaleMarks> {
  const res = await fetch(`/api/library/${kind}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? String(res.status), body);
  }
  // `stale`: the list Core knew a moment ago, given at once while it asks again (stale.ts).
  return { items: (await res.json()) as LibraryItem[], notKnown: notKnownOf(res.headers.get('x-cineharbor-not-known')), ...staleOfHeaders(res.headers) };
}

/**
 * A kept page's answer, never one from before CineHarbor restarted that this page cannot read (stale.ts): asked
 * again meanwhile, and "not answering" if it never comes in a shape the page reads.
 */
export async function readable<T>(ask: () => Promise<T>, fits: (x: unknown) => boolean): Promise<T> {
  const x = await restartedFit(ask, fits);
  if (x === null) throw new ApiError(503, 'engines_unavailable');
  return x;
}

/** The engines' host (core/src/stack/hostswitch.ts): GET /api/stack/host. */
export type HostId = 'orbstack' | 'docker-desktop';
export interface HostSwitchRecord {
  from: HostId;
  to: HostId;
  phase: 'stopping' | 'quitting' | 'starting' | 'up' | 'rolling_back' | 'done';
  at: number;
  phaseAt: number;
  why?: string;
  outcome?: 'switched' | 'rolled_back' | 'failed';
  failedAt?: string;
  steps: string[];
  endedAt?: number;
  /** Ended with the engines held: Core keeps trying to open the chosen host. */
  retry?: { tries: number; nextAt: number; lastAt?: number; recoveredAt?: number };
}
export interface EngineHost {
  chosen: HostId;
  /** Docker Desktop, and OrbStack only while the engines still run there. */
  hosts: { id: HostId; name: string; installed: boolean; running: boolean | null }[];
  switch: (HostSwitchRecord & { auto?: true }) | null;
  working: boolean;
  /** A Mac still on OrbStack: where its move to Docker Desktop stands (null: not on OrbStack). */
  leaving: { state: 'install' | 'waiting' | 'moving' | 'due' | 'approve' | 'stopped' | 'held' | 'terms'; why?: string; nextAt?: number; last?: { at: number; outcome?: string; why?: string } } | null;
  other: { at: number; host: HostId; installed: boolean; running: boolean | null; ours?: string[] | null; removedAt?: number } | null;
  install: { host: HostId; phase: 'downloading' | 'waiting_for_drag' | 'installed' | 'failed'; at: number; error?: string } | null;
}

export const api = {
  engineHost: () => req<EngineHost>('/api/stack/host'),
  installHost: () => req<{ ok: true; joined?: true }>('/api/stack/host/install', { method: 'POST', body: '{}' }),
  /** The owner's one tap for the move off the old program: an approval, or one more try (409 `not_answering`, `not_now`...). */
  moveHost: () => req<{ ok: true; begun?: true; joined?: true }>('/api/stack/host/move', { method: 'POST', body: '{}' }),
  share: (kind: Kind, id: number, episodeId?: number | null) => req<ShareAnswer>(`/api/share?kind=${kind}&id=${id}${episodeId ? `&episodeId=${episodeId}` : ''}`),
  importProposal: (kind: Kind, hash: string) => req<ImportProposalAnswer>(`/api/import/proposal?kind=${kind}&hash=${encodeURIComponent(hash)}`),
  /** 409 `busy`/`changed`, 503 `unknown`/`refused`, 422 `no_title`/`no_files`. */
  importConfirm: (kind: Kind, hash: string, files: { path: string; episodeIds?: number[] }[]) =>
    req<{ ok: true; files?: number; already?: true; gone?: true }>('/api/import/confirm', { method: 'POST', body: JSON.stringify({ kind, hash, files }) }),
  placeProposal: (hash: string) => req<PlaceAnswer>(`/api/import/place?hash=${encodeURIComponent(hash)}`),
  /** 409 `busy`/`changed`, 503 `unknown`/`refused`, 422 `no_title`/`no_files`. */
  placeConfirm: (hash: string, paths: string[]) => req<{ ok: true; files?: number; already?: true; gone?: true }>('/api/import/place', { method: 'POST', body: JSON.stringify({ hash, paths }) }),
  shiftedSeasons: (id: number) => req<ShiftedSeasons>(`/api/show/${id}/shifted`),
  seasonPlace: (id: number, season: number, aside: string[] = []) => req<SeasonPlaceAnswer>(`/api/show/${id}/place?season=${season}${aside.map((a) => `&aside=${encodeURIComponent(a)}`).join('')}`),
  /** 409 `busy`/`changed`/`disk_away`/`disk_unread`/`move_failed`/a reason the library is busy, 503 `unknown`/`refused`. */
  /** The OK; with the download program at work for those episodes, kept as a waiting request (`waiting`). */
  seasonPlaceConfirm: (id: number, season: number, paths: string[], aside: string[] = [], bring: string[] = []) => req<{ ok: true; files?: number; already?: true; bring?: number; waiting?: SeasonWaitView }>(`/api/show/${id}/place`, { method: 'POST', body: JSON.stringify({ season, paths, aside, bring }) }),
  /** "Do not wait": 404 `gone`, 409 `starting` (it is being carried out right now). */
  seasonWaitCancel: (id: number, season: number) => req<{ ok: true }>(`/api/show/${id}/place/wait/cancel`, { method: 'POST', body: JSON.stringify({ season }) }),
  /** "Bring it from the download" (core/src/engines/bringfrom.ts): what the season can bring now, and the tap. */
  bringOffers: (id: number, season: number) => req<BringOffers>(`/api/show/${id}/bring?season=${season}`),
  /** 409 `busy`/`none`/`place_first`/`changed`/a reason the library is busy, 503 `unknown`. */
  bring: (id: number, season: number, episodeIds: number[], via: 'episode' | 'already' = 'episode') => req<{ ok: true; brought: number[]; already?: true }>(`/api/show/${id}/bring`, { method: 'POST', body: JSON.stringify({ season, episodeIds, via }) }),
  showNumbering: (id: number) => req<ShowNumbering>(`/api/show/${id}/numbering`),
  showNumberingSet: (id: number, restore = false) => req<{ ok: true; already?: true; run: ShowNumbering['run'] }>(`/api/show/${id}/numbering`, { method: 'POST', body: JSON.stringify({ restore }) }),
  episodesCheck: (id: number, fresh = false) => req<{ check: EpisodeCheck | null; hidden?: boolean }>(`/api/show/${id}/episodes-check${fresh ? '?fresh=1' : ''}`),
  /** "Hide" on a grey card of the show's page: 409 `running` while Plex is counting the show again. */
  showCardHide: (id: number, card: 'numbering' | 'check') => req<{ ok: true }>(`/api/show/${id}/cards/hide`, { method: 'POST', body: JSON.stringify({ card }) }),
  episodeCheckMarks: () => req<{ ids: number[] }>('/api/episode-check/marks'),
  /** "Put it back" of a file set aside: 409 `not_free`/`busy`/`engine_busy`/a reason the library is busy, 404 `gone`, 503 `unknown`. */
  seasonPutBack: (id: number, season: number, at: number, fileId: number) => req<{ ok: true }>(`/api/show/${id}/aside`, { method: 'POST', body: JSON.stringify({ season, at, fileId }) }),
  /** "Delete" (to a trash on the same disk, 7 days), its "Undo", and "Use this one instead" of a file set aside. */
  asideTap: (what: 'delete' | 'undo' | 'swap', id: number, season: number, at: number, fileId: number, unsure = false) => req<{ ok: true; until?: number; files?: number }>(`/api/show/${id}/aside/${what}`, { method: 'POST', body: JSON.stringify({ season, at, fileId, ...(unsure ? { unsure: true } : {}) }) }),
  settings: (signal?: AbortSignal) => req<Settings>('/api/settings', { signal }),
  updateSettings: (patch: Partial<Settings>) =>
    req<Settings>('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  disks: () =>
    req<{ disks: Disk[]; suggestedMountPoint: string | null; suggestedLibraryRoot: string | null }>(
      '/api/system/disks',
    ),
  version: () => req<{ version: string }>('/api/version'),
  stackStatus: () => req<StackStatus>('/api/stack/status'),
  /** Only the phase of the library copy (the card in Settings reads the whole answer itself). */
  libraryMovePhase: () => req<{ phase: string }>('/api/library-move'),
  /** `button`: the owner's own tap. A start the page asks for by itself (the setup's first one) does not say so. */
  applyStack: (signal?: AbortSignal, button = false) => req<{ ok: true; held?: string[] }>('/api/stack/apply', { method: 'POST', signal, body: JSON.stringify({ button }) }),
  vpnLocations: () => req<{ name: string; code: string; cities: string[] }[]>('/api/vpn/locations'),
  vpnStatus: () => req<VpnStatus>('/api/vpn/status'),
  /** The VPN read: the stored choice, which keys are stored and whose, home's tag, the holds. Never a key. */
  vpnRead: (signal?: AbortSignal) => req<unknown>('/api/vpn/credentials', { signal }).then(vpnAnswer),
  /** The one request that stores a VPN choice with its keys (or a place) and applies it (core/src/routes/stack.ts). */
  useVpn: (body: UseBody, signal?: AbortSignal) => req<unknown>('/api/vpn/use', { method: 'POST', body: JSON.stringify(body), signal }).then(vpnAnswer),
  search: (kind: Kind, q: string, signal?: AbortSignal) => req<LibraryItem[]>(`/api/search?kind=${kind}&q=${encodeURIComponent(q)}`, { signal }),
  library: (kind: Kind) => req<LibraryItem[]>(`/api/library/${kind}`),
  /**
   * The same list for the Movies and TV pages, with what Core could not find out for it (its header): 'downloads'
   * (the downloads' part is not known right now), 'library' (the list is the last one seen).
   */
  libraryPage: (kind: Kind): Promise<{ items: LibraryItem[]; notKnown: string[] } & StaleMarks> => readable(() => libraryAnswer(kind), answerFits.library),
  addMovie: (tmdbId: number) => req<LibraryItem>('/api/library/movie', { method: 'POST', body: JSON.stringify({ tmdbId }) }),
  addShow: (tvdbId: number, monitor: TvMonitor) =>
    req<LibraryItem>('/api/library/tv', { method: 'POST', body: JSON.stringify({ tvdbId, monitor }) }),
  tmdbKey: () => req<{ hasKey: boolean }>('/api/tmdb/key'),
  saveTmdbKey: (key: string) => req<{ ok: true }>('/api/tmdb/key', { method: 'POST', body: JSON.stringify({ key }) }),
  discoveryStatus: () => req<DiscoveryStatus>('/api/discovery/status'),
  runDiscovery: (lookbackDays?: number) => req<{ ok: true }>('/api/discovery/run', { method: 'POST', body: JSON.stringify({ lookbackDays }) }),
  /** `expected`: the rules the draft started from; CineHarbor refuses (rules_changed) when they changed meanwhile. */
  saveRules: (rules: Rules, expected?: Rules) => req<Rules>('/api/rules', { method: 'PUT', body: JSON.stringify({ ...rules, expected }) }),
  skipped: (kind: Kind) => req<Candidate[]>(`/api/skipped?kind=${kind}`),
  downloadSkipped: (id: number, monitor?: TvMonitor) =>
    req<{ ok: true }>(`/api/skipped/${id}/download`, { method: 'POST', body: JSON.stringify({ monitor }) }),
  dismissSkipped: (id: number) => req<{ ok: true }>(`/api/skipped/${id}/dismiss`, { method: 'POST' }),
  movie: (id: number) => readable(() => req<MovieDetail>(`/api/movie/${id}`), answerFits.movie),
  show: (id: number) => readable(() => req<ShowDetail>(`/api/show/${id}`), answerFits.show),
  releases: (q: { movieId?: number; episodeId?: number }) =>
    req<Release[]>(`/api/releases?${q.movieId ? `movieId=${q.movieId}` : `episodeId=${q.episodeId}`}`),
  grab: (kind: Kind, r: Release, ids: { movieId?: number; episodeId?: number } = {}) =>
    req<{ ok: true; paused?: boolean; pending?: boolean }>('/api/releases/grab', { method: 'POST', body: JSON.stringify({ kind, guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, size: r.size, ...ids }) }),
  /** "Stop looking for this episode" / "Look for it again" (core/src/engines/follow.ts). */
  followEpisodes: (episodeIds: number[], followed: boolean) => req<{ ok: true; followed: boolean; episodeIds: number[] }>('/api/episodes/follow', { method: 'POST', body: JSON.stringify({ episodeIds, followed }) }),
  /** `bringing`: a show's or season's search first brings what downloads already here have, then searches the rest. */
  searchNow: (body: { kind: Kind; movieId?: number; seriesId?: number; seasonNumber?: number; episodeIds?: number[] }) =>
    req<{ ok: true; bringing?: true }>('/api/search-now', { method: 'POST', body: JSON.stringify(body) }),
  /** `seen`: qBittorrent's list showed the move before Core answered (absent from a Core from before). */
  moveInQueue: (hash: string | string[], where: 'top' | 'bottom' | 'up' | 'down') =>
    req<{ ok: true; seen?: boolean }>('/api/queue/move', { method: 'POST', body: JSON.stringify(Array.isArray(hash) ? { hashes: hash, where } : { hash, where }) }),
  /**
   * `gone`: no record of the download was left in the queue (imported, cancelled before, the other device): nothing
   * was changed or searched. `searching`: a search for another version was really started. `hash` names the download,
   * so a season pack whose tapped record left is still cancelled through another record of it.
   */
  removeFromQueue: (item: { kind: Kind; queueId: number; libraryId: number | null; episodeId: number | null; episodeIds?: number[]; hash?: string | null }, blocklist: boolean, force = false) =>
    req<{ ok: true; gone?: true; searching?: boolean }>('/api/queue/remove', {
      method: 'POST',
      body: JSON.stringify({ kind: item.kind, queueId: item.queueId, hash: item.hash ?? null, blocklist, movieId: item.kind === 'movie' ? item.libraryId : null, episodeId: item.episodeId, episodeIds: item.episodeIds, force }),
    }),
  /**
   * "Remove from the list": a private site's download that only stays to finish its sharing leaves the engine's queue. Its
   * torrent and files are not touched, nothing is blocklisted or searched. 409 `not_private`: not from a private site (it is
   * cancelled with its copy instead); 503 `queue_unavailable`: something could not be read, nothing changed.
   */
  removeFromList: (item: { kind: Kind; queueId: number; hash?: string | null }) =>
    req<{ ok: true; gone?: true; listOnly?: true }>('/api/queue/remove', { method: 'POST', body: JSON.stringify({ kind: item.kind, queueId: item.queueId, hash: item.hash ?? null, listOnly: true }) }),
  /**
   * Cancel a whole-show pack by its torrent. `gone`: its torrent is not in qBittorrent's list (nothing changed).
   * 409 `hnr_risk` (with `hours`, `untilRatio`): a private site's pack still owing its seeding. 503 `engines_unavailable`: the
   * list was empty or did not answer, so it could not be told (nothing deleted); 502: the delete itself failed.
   */
  /**
   * "Bring them from the download" on a kept whole-show pack: its own bring again (core/src/engines/bringfrom.ts
   * `startPackBring`). `already`: it is on its way. 404 `gone`: no kept pack of that torrent; 409 `none` (nothing left
   * out) or `busy` (another bring or search of the show is on its way).
   */
  bringPack: (hash: string) => req<{ ok: true; already?: true }>('/api/series-packs/bring', { method: 'POST', body: JSON.stringify({ hash }) }),
  cancelSeriesPack: (hash: string, force: boolean) => req<{ ok: true; gone?: true }>('/api/series-packs/cancel', { method: 'POST', body: JSON.stringify({ hash, force }) }),
  subtitleStatus: (kind: Kind, id: number) => req<SubtitleStatus>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}`),
  searchSubtitles: (kind: Kind, id: number) => req<SubtitleResult[]>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/search`),
  /** The subtitle sites now: which the engine asks and which rest (an older Core has no such route: 404). */
  subtitleSites: () => req<{ sites: SubtitleSite[] }>('/api/subtitles/sites'),
  downloadSubtitle: (kind: Kind, id: number, r: SubtitleResult, seriesId?: number) =>
    req<{ ok: true }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/download`, {
      method: 'POST',
      body: JSON.stringify({ seriesId, provider: r.provider, subtitle: r.subtitle, hi: r.hi, forced: r.forced, originalFormat: r.originalFormat, language: r.language }),
    }),
  saveGeminiKey: (key: string) => req<{ ok: true; model: string | null; applied?: boolean }>('/api/subtitles/gemini', { method: 'POST', body: JSON.stringify({ key }) }),
  /**
   * `job.status` `starting` (the start is out, `message` 'extracting' while the English track is taken out of the
   * video), `pending`, `running`, `completed` or `failed` (`message` a code the window has a sentence for, or the
   * engine's own words; `words` the engine's words for "Details"; `codec` the track's format).
   */
  translationStatus: (kind: Kind, id: number) => req<TranslationStatus>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/translate`),
  translations: () => req<TranslationRow[]>('/api/subtitles/translations'),
  /** The timing of each `.srt` file of a title (subtiming.ts). */
  subtitleTiming: (kind: Kind, id: number) => req<{ files: FileTiming[]; folderRead?: false }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/timing`),
  /** A step or "back": the TOTAL the file should stand at, from the count that began at `origin` (Core asks only the difference). */
  moveSubtitle: (kind: Kind, id: number, path: string, total: number, origin: number | null) =>
    req<{ ok: true; timing: FileTiming }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/timing`, { method: 'POST', body: JSON.stringify({ path, total, origin }) }),
  retimeSubtitle: (kind: Kind, id: number, path: string) =>
    req<{ ok: true; timing: FileTiming }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/timing/retime`, { method: 'POST', body: JSON.stringify({ path }) }),
  /** Punctuation in Hebrew subtitles: the mode, the whole pass and what the last one counted. */
  subtitleMarks: () => req<SubtitleMarksView>('/api/subtitles/marks'),
  /** The switch: saved at home, answered at once; the files are brought to it in the background. */
  setSubtitleMarks: (mode: 'wrap' | 'off') => req<SubtitleMarksView & { ok: true; already?: true }>('/api/subtitles/marks', { method: 'POST', body: JSON.stringify({ mode }) }),
  /** The one punctuation trial there can be (null: none). */
  subtitleTrial: () => req<{ trial: SubtitleTrialView | null }>('/api/subtitles/trial'),
  /** Removes the trial's files, whichever film they are on. `found` false: none was where it should be (nothing was deleted). */
  removeSubtitleTrial: () => req<{ ok: true; already?: true; removed: number; found?: boolean }>('/api/subtitles/trial/remove', { method: 'POST' }),
  ocrStatus: (kind: Kind, id: number) => req<OcrStatus>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/ocr`),
  /** Answers at once; the reading runs in the background, and `ocrStatus` tells how it goes. */
  startOcr: (kind: Kind, id: number, about?: { title: string; page: string; track?: number; again?: boolean }) =>
    req<{ ok: true; starting?: boolean; alreadyRunning?: boolean }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/ocr`, { method: 'POST', body: JSON.stringify(about ?? {}) }),
  /** "Stop reading": the reading ends, its tool and its work folder with it. */
  stopOcr: (kind: Kind, id: number) => req<{ ok: true; stopped?: boolean }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/ocr/stop`, { method: 'POST' }),
  /** The English file a reading made (a download). */
  ocrFileUrl: (kind: Kind, id: number) => `/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/ocr/file`,
  restartTranslations: () => req<{ ok: true }>('/api/subtitles/translate/restart', { method: 'POST' }),
  deleteSubtitle: (kind: Kind, id: number, path: string, seriesId?: number) =>
    req<{ ok: true }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/delete`, { method: 'POST', body: JSON.stringify({ path, seriesId }) }),
  /** Answers at once (`starting`); the start runs in the background and the status tells how it went. `title` and `page` are shown on Home. */
  translateSubtitles: (kind: Kind, id: number, about?: { title: string; page: string }) =>
    req<{ ok: true; starting?: boolean; queued?: boolean; alreadyRunning?: boolean; phase?: string }>(`/api/subtitles/${kind === 'movie' ? 'movie' : 'episode'}/${id}/translate`, { method: 'POST', body: JSON.stringify(about ?? {}) }),
  subtitleAccounts: () => req<{ opensubtitles: boolean; opensubtitlesUsername: string; ktuvit: boolean; ktuvitEmail: string; subdl: boolean; subsource: boolean; gemini: boolean; geminiModel: string | null }>('/api/subtitles/accounts'),
  saveSubtitleAccounts: (body: { opensubtitlesUsername?: string; opensubtitlesPassword?: string; ktuvitEmail?: string; ktuvitHashedPassword?: string; subdlApiKey?: string; subsourceApiKey?: string }) =>
    req<{ ok: true; applied?: boolean }>('/api/subtitles/accounts', { method: 'POST', body: JSON.stringify(body) }),
  changelog: () => req<{ version: string; date: string; he: string[]; en: string[] }[]>('/api/changelog'),
  updateStatus: () => req<UpdateStatus>('/api/update/status'),
  checkUpdate: () => req<UpdateStatus>('/api/update/check', { method: 'POST' }),
  /** Answers with the version being installed: the page waits for that one to come back up. */
  installUpdate: () => req<{ ok: true; version?: string }>('/api/update/install', { method: 'POST' }),
  setAutoUpdate: (autoUpdate: boolean) => req<UpdateStatus>('/api/update/settings', { method: 'PUT', body: JSON.stringify({ autoUpdate }) }),
  /** Answers with the status after a check on the new channel (up to about 20 s). */
  setUpdateChannel: (channel: UpdateStatus['channel']) => req<UpdateStatus>('/api/update/settings', { method: 'PUT', body: JSON.stringify({ channel }) }),
  plexStatus: () =>
    req<{ connected: boolean; reachable?: boolean; server?: string; error?: string; errors?: string[]; libraries?: { title: string; type: string; locations: string[]; ours: boolean }[] }>('/api/plex/status'),
  /** The switch "When a file has several sound tracks, choose English", and how many files were set to English. */
  plexSound: () => req<PlexSound>('/api/plex/sound'),
  setPlexSound: (enabled: boolean) => req<PlexSound>('/api/plex/sound', { method: 'POST', body: JSON.stringify({ enabled }) }),
  plexPin: () => req<{ id: number; code: string; url: string }>('/api/plex/pin', { method: 'POST' }),
  plexPinStatus: (id: number) => req<{ done: boolean; created?: string[] }>(`/api/plex/pin/${id}`),
  plexEnsureLibraries: () => req<{ created: string[]; errors: string[] }>('/api/plex/libraries', { method: 'POST' }),
  plexDisconnect: () => req<{ ok: true }>('/api/plex/disconnect', { method: 'POST' }),
  indexers: () =>
    req<{ configured: { name: string; enabled: boolean; ok: boolean; disabledTill: string | null; lastFailure: string | null }[]; unavailable: string[] }>('/api/indexers'),
  telegramStatus: () =>
    req<{ configured: boolean; bot: string | null; linked: boolean; prefs: { downloaded: boolean; problems: boolean; weekly: boolean; morning: boolean; operations: boolean } }>('/api/telegram/status'),
  telegramToken: (token: string) => req<{ bot: string }>('/api/telegram/token', { method: 'POST', body: JSON.stringify({ token }) }),
  telegramLink: () => req<{ linked: boolean }>('/api/telegram/link', { method: 'POST' }),
  telegramTest: () => req<{ ok: true }>('/api/telegram/test', { method: 'POST' }),
  telegramPrefs: (p: Partial<{ downloaded: boolean; problems: boolean; weekly: boolean; morning: boolean; operations: boolean }>) =>
    req<unknown>('/api/telegram/prefs', { method: 'PUT', body: JSON.stringify(p) }),
  telegramDisconnect: () => req<{ ok: true }>('/api/telegram/disconnect', { method: 'POST' }),
  organizeRoots: () => req<{ path: string; name: string }[]>('/api/organize/roots'),
  organizeBrowse: (path?: string) =>
    req<{ path: string; parent: string | null; sameDisk: boolean; folders: { path: string; name: string }[] }>(`/api/organize/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  organizeStatus: () =>
    req<{ phase: 'idle' | 'scanning' | 'identifying' | 'ready' | 'applying' | 'done' | 'error'; progress: { done: number; total: number }; message: string; error: string | null; roots?: string[]; gen?: number }>(
      '/api/organize/status',
    ),
  /** The rows with the number of the review they belong to (sent back with ticks and Apply). */
  organizeItems: async (): Promise<{ gen: number | undefined; items: OrganizeItem[] }> => {
    const res = await fetch('/api/organize/items');
    if (!res.ok) throw new ApiError(res.status, String(res.status));
    const gen = res.headers.get('x-organize-gen');
    return { gen: gen == null ? undefined : Number(gen), items: (await res.json()) as OrganizeItem[] };
  },
  organizeScan: (roots: string[]) => req<{ ok: true }>('/api/organize/scan', { method: 'POST', body: JSON.stringify({ roots }) }),
  organizeSelect: (ids: number[], selected: boolean, gen: number | undefined) => req<{ ok: true }>('/api/organize/select', { method: 'POST', body: JSON.stringify({ ids, selected, gen }) }),
  organizeReset: () => req<{ ok: true }>('/api/organize/reset', { method: 'POST' }),
  organizeReidentify: () => req<{ ok: true }>('/api/organize/reidentify', { method: 'POST' }),
  /** `waiting`: somebody watches, so it was written down and starts by itself after the viewing (read it with `waitingIdsOf`). */
  organizeApply: (gen: number | undefined, ids: number[]) => req<{ ok: true; waiting?: { id: string } }>('/api/organize/apply', { method: 'POST', body: JSON.stringify({ gen, ids }) }),
  remoteStatus: () => req<{ configured: boolean; domain: string | null; hostname: string | null; email: string | null; error: string | null }>('/api/remote/status'),
  remoteSetup: (apiToken: string, email: string, domain: string) =>
    req<{ configured: boolean; error: string | null }>('/api/remote/setup', { method: 'POST', body: JSON.stringify({ apiToken, email, domain }) }),
  remoteSetDomain: (domain: string) => req<unknown>('/api/remote/domain', { method: 'POST', body: JSON.stringify({ domain }) }),
  remoteDisable: () => req<unknown>('/api/remote/disable', { method: 'POST' }),
  cleanupSpace: () => req<{ free: number | null; others?: { name: string; free: number }[] }>('/api/cleanup/space'),
  cleanupSuggestions: () => req<CleanupSuggestion[]>('/api/cleanup/suggestions'),
  /** `waiting` (and no `results`): somebody watches, so nothing was moved yet; it is done by itself after the viewing. */
  cleanupApply: (items: { kind: 'movie' | 'tv'; id: number }[]) =>
    req<{ results?: { kind?: 'movie' | 'tv'; id: number; ok: boolean; error?: string }[]; waiting?: { id: string } }>('/api/cleanup/apply', { method: 'POST', body: JSON.stringify({ items }) }),
  /** Viewing mode: what it does now, its settings, and the jobs that wait for the end of a viewing. */
  fetchViewing: () => viewingReq('/api/viewing'),
  /** One field at a time (another device may change the others meanwhile). Answers the same shape as the GET. */
  setViewing: (patch: { enabled?: boolean; up?: number; down?: number }) => viewingReq('/api/viewing', { method: 'POST', body: JSON.stringify(patch) }),
  /** "Start now anyway": the job is taken off the list and started at once (404 `not_waiting` when it is gone already). */
  startWaiting: (id: string) => req<{ ok: true }>(`/api/viewing/after/${encodeURIComponent(id)}/start`, { method: 'POST' }),
  /** "Don't start it" (404 `not_waiting` when it is gone already). */
  cancelWaiting: (id: string) => req<{ ok: true }>(`/api/viewing/after/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  /** `engines` other than 'ok': the engines did not answer, so `items` is unknown (not "nothing downloading"). */
  /**
   * The speeds are null when qBittorrent did not give them. `engines`: 'silent' when the engines run and neither
   * queue answered. `sources`: which of the two queues and qBittorrent's list answered (an empty list while
   * downloads or packs are followed counts as not read).
   */
  activity: () => readable(() => req<ActivityAnswer>('/api/activity'), answerFits.activity),
};

/** (A speed Core could not read, null, is drawn as 0 until the speed line leaves it out.) */
export function formatSpeed(bytesPerSec: number | null): string {
  const b = bytesPerSec ?? 0;
  const mb = b / 1024 ** 2;
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`;
}

/**
 * Sizes as macOS Finder and the disk cards count them (1 GB = 1,000,000,000 bytes), so a file and the free
 * space it is compared with use the same unit: "84 GB", "1.4 GB", "310 MB", "2.86 TB".
 * `binary` keeps the private site's own counting (its "GB" are 1024³ bytes), so its goals match the site.
 */
export function formatBytes(bytes: number, { binary = false }: { binary?: boolean } = {}): string {
  if (binary) {
    const tb = bytes / 1024 ** 4;
    if (tb >= 1) return `${tb.toFixed(1)} TB`;
    const gb = bytes / 1024 ** 3;
    // A small file is not "0 GB" (it looked empty or broken): MB below 1 GB, one decimal below 10 GB.
    if (gb < 1) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${gb.toFixed(gb < 10 ? 1 : 0)} GB`;
  }
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(2)} TB`;
  if (bytes >= 10e9) return `${(bytes / 1e9).toFixed(0)} GB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}
