/**
 * Offline copies for a flight (the owner, 1 December 2026): films and episodes he chooses are made smaller on the Mac and
 * copied to the phone by the Android app, to watch with no internet. Only what he chose, never ahead for the library.
 *
 * The smaller copy is Plex's own conversion (the measure of step 0, offline/probe.ts: 13x the film's speed on the video
 * chip, about 0.8 GB per hour of film): Plex is asked as a phone for 1080p H.264 at 4 Mb/s with two channels, and its
 * MPEG-TS pieces are written one after the other into one .ts file. Copies live only on the fast disk (the SSD: the apfs
 * library disk that takes no new titles and no downloads), known by its volume id, in `<library folder>/.cineharbor/offline/`
 * (not a Plex library folder, so Plex never lists them twice). With that disk away, preparing waits and says so;
 * nothing falls back to another disk.
 *
 * Two owners (rule 2): Core owns the copies on the Mac (`copies`), each phone owns its own list (`items`, one per device
 * and title). A copy is kept while an item holds it, and three days after the last one was deleted (an Undo, or the
 * same title asked again, finds it still there); 30 days after it reached every phone that holds it, the Mac's file goes.
 *
 * One copy is made at a time (rule 4), only while the Mac's heavy work may run: nobody watching, no Stop everything, no
 * library move. A hold that begins stops it between two pieces; what was half made is removed and begun again later
 * (Plex's pieces of a new conversion from the middle may not carry on the old one's clock, so the file is never pieced
 * together from two). Saved before it begins (rule 1): a copy found "preparing" with nothing running was cut by a
 * restart and begins again.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { firstPlaylist, pieces, probePath, probeLine, type ProbeRecord } from './probe.ts';
import { sameVolumeId, withLimit } from '../system/disks.ts';
import { SMALL_BELOW } from '../system/placement.ts';
import { OFFLINE_CLIENT_PREFIX } from '../plex/plex.ts';
import { resolved, type DeadSub, type MendOptions, type Outcome, type SubInfo } from '../plex/stalesubs.ts';
import { insideWords, type InsideOne, type SubLang } from './offsubs.ts';
import type { FlightAsk, FlightReading } from '../engines/subocr.ts';

export const OFFLINE_KEY = 'offline.copies';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One answer of the file route at most: well inside the 100 s cut away from home, even at 1 MB/s. */
export const PIECE_MAX = 32 * 1024 * 1024;
/** The fast disk's stop line, as the other library disks have (placement.ts FLOOR_MIN). */
export const SSD_STOP_BYTES = 200e9;
/** The measure of 1 December: about 0.8 GB per hour of film. */
export const BYTES_PER_SEC = 0.8e9 / 3600;
export const KEEP_AFTER_DELETED_MS = 3 * DAY;
export const KEEP_AFTER_ON_PHONE_MS = 30 * DAY;
/** A preparation longer than this is given up (a two-hour film takes about ten minutes). */
export const PREPARE_LIMIT_MS = 6 * HOUR;
export const PLAYLIST_LIMIT_MS = 30_000;
/** One ask of Plex about a title's subtitle choice (F19). */
export const PLEX_SEL_MS = 10_000;
/** A subtitle choice of Plex's set to none this long ago and not put back: State now marks it. */
export const SUBSEL_LATE_MS = 24 * 3_600_000;
export const PIECE_LIMIT_MS = 60_000;
/** Plex failing this many times on one copy: it is said as failed (asking again starts anew). */
export const TRIES = 3;
/**
 * After a conversion was cut (a restart) or Plex refused or failed one, the copy is begun again no sooner than this (the
 * second wait twice as long). 4 Dec 2026, the owner's Mac: Plex kept the cut conversion for about three minutes and
 * refused a new one of the same film meanwhile ("session lacking decision"); asked at each round, three tries were spent
 * in two minutes and the copy was said as failed.
 */
export const PLEX_AGAIN_MS = 5 * 60_000;
export const ROUND_EVERY_MS = 60_000;
/** Plex's details of the titles of one ask, read within the request at most this long (the rest at the next round). */
export const ASK_META_MS = 15_000;
/** The pass that takes subtitles out of the video (offsubs.ts): this many tries at most, half an hour apart. */
export const INSIDE_TRIES = 4;
export const INSIDE_AGAIN_MS = 30 * 60_000;
/** The whole pass at most (the look, and up to three passes of ffmpeg of 20 minutes each). */
export const INSIDE_ALL_LIMIT_MS = 65 * 60_000;
/** A new copy whose subtitles are still to be taken out is listed as preparing at most this long after it is made. */
export const INSIDE_HOLD_MS = 30 * 60_000;
/** The subtitle files beside a library file are looked at again this often per copy (a download, a translation). */
export const SUBS_LOOK_EVERY_MS = 30 * 60_000;
/** At most this many copies are looked at again in one round (each a folder read on a library disk). */
export const SUBS_LOOK_PER_ROUND = 10;
/** A reading of picture subtitles not answered (the subtitle engine silent): asked again this long after, this many times at most. */
export const READING_AGAIN_MS = 30 * 60_000;
export const READING_TRIES = 4;
/** One ask of a reading answers at once (the subtitle engine's list read): 30 s at most. */
export const READING_ASK_LIMIT_MS = 30_000;
/** State now: a copy that follows its reading longer than this follows one that is not ending. */
export const READING_FOLLOW_MS = 2 * DAY;
/** Under the fast disk's library folder. */
export const OFFLINE_DIR = path.join('.cineharbor', 'offline');
/** Copy ids are ours: 16 small hex letters. A file is deleted only by a name built from such an id (rule 5). */
const ID_FORM = /^[0-9a-f]{16}$/;

/** Why nothing is prepared now. */
export type Held = 'viewing' | 'stop_everything' | 'library_move' | 'plex' | 'ssd_missing' | 'ssd_full' | 'no_ssd';
/** Why a copy failed (the page has words for each). */
export type Why = 'not_in_plex' | 'source_gone' | 'plex_refused' | 'plex_failed' | 'too_long';
export type CopyPhase = 'waiting' | 'preparing' | 'prepared' | 'failed';
export type ItemPhase = 'asked' | 'preparing' | 'prepared' | 'on_device' | 'watched' | 'failed';

export interface Meta {
  kind: 'movie' | 'episode';
  title: string;
  showTitle?: string;
  season?: number;
  episode?: number;
  durationSec: number;
  tmdbId?: number;
  /**
   * An episode's show, as Plex knows it (its TVDB and TMDB ids): there only once Plex answered for the show (an empty
   * object: it has none). Missing: not read yet, asked again at a later round (copies made before it was read too).
   */
  show?: { tvdbId?: number; tmdbId?: number };
  thumb?: string;
  /** The library file, as Plex has it on this Mac. */
  file: string;
}

export interface Copy {
  id: string;
  ratingKey: string;
  kind: 'movie' | 'episode';
  /** Plex's details; missing until Plex answered (nothing is prepared without them). */
  meta?: Meta;
  askedAt: number;
  phase: CopyPhase;
  progress: number;
  tries: number;
  why?: Why;
  /** Not begun again before this (a conversion cut or refused: Plex still keeps the old one for a few minutes). */
  notBefore?: number;
  startedAt?: number;
  preparedAt?: number;
  sizeBytes?: number;
  /** The volume id of the fast disk it was made on (its files are deleted only there). */
  ssd?: string;
  /** The library file when it was made. */
  source?: { size: number; mtimeMs: number };
  /**
   * The copy's subtitles: a file beside the library file (its name in that folder), or one taken out of the video
   * (`inside`: `<id>.<lang>.srt` beside the copy on the fast disk). `v`: its version (a file's size and time, or the
   * text's hash), so a phone takes a newer one; `at`: since when this version is listed.
   */
  subs?: CopySub[];
  /** The pass that takes subtitles out of the video, for a language with no file beside the library file. */
  inside?: { tries: number; at: number; done?: true; next?: number; said?: string; pictures?: SubLang[] };
  /**
   * The reading of the film's English picture subtitles asked for this copy (F16, routes/subocr.ts): `at` the intent
   * saved before the ask (rule 1), `tries` asks made; then the title asked of (`of`) and the reading's `askedAt`, or a
   * refusal (`refused`, asked again at `next` when the answer told nothing). `now`: how the reading stood at the last
   * round (`null`: it is gone); `over`: nothing more to follow.
   */
  reading?: CopyReading;
  /** When the files beside the library file were last looked at again. */
  subsLookedAt?: number;
  /**
   * A subtitle file of this copy's folder was changed through CineHarbor at this time (re-timed, moved, replaced:
   * `subsChangedIn`), and the files beside the library file are owed a look at the next round, not at the half-hour
   * one. Saved (rule 1), so a restart in between still looks; taken off by the look that began after it.
   */
  subsLookAsked?: number;
  /** The Mac's file was deleted (30 days after it reached the phones); the record stays while a phone holds it. */
  deletedAt?: number;
  /** The title's own page in CineHarbor (`/movies/12`, `/tv/7?season=1&episode=2`), once found in the engines' libraries. */
  page?: string;
  /** When the title's ids were last asked of Plex again because its details came with none (once an hour at most). */
  idsAt?: number;
  /** When the subtitle Plex would have used (the owner's choice for the title) was left out of this copy (F19). */
  subLeftOut?: number;
  /** When Plex was found to know a subtitle file of this title that is gone, and was asked about it (F19, once per copy). */
  staleScan?: number;
  /** That ask was Plex reading the title again (F20); without it (0.9.390 to 0.9.394) its folder was scanned. */
  staleRefresh?: true;
}

/**
 * Plex's subtitle choice of a title, set to none for a copy's conversion (F19), saved before it was changed (rule 1):
 * what it was (`was`, a stream id of Plex's), on which part, to be put back once the conversion ended.
 */
export interface SubSel {
  ratingKey: string;
  part: number;
  was: number;
  at: number;
  copyId: string;
  /** What `was` is (F20): its language and flags, so the same language can be chosen once Plex no longer lists it. */
  lang?: DeadSub['lang'];
  code?: string | null;
  forced?: boolean;
  hi?: boolean;
}

/** A part of a title as Plex shows it to the owner's account: the subtitle it would use, and those it lists. */
export interface PartSubs {
  part: number;
  /** The subtitle Plex uses for this account (its stream id); null: none. */
  selected: number | null;
  /** Every subtitle stream Plex lists for the part. */
  streams: number[];
  /** Those that are files beside the video (Plex serves each at `/library/streams/<id>`). */
  sidecars: number[];
  /** Each subtitle stream's language and flags (F20). */
  subs?: SubInfo[];
}

export interface CopyReading {
  at: number;
  tries: number;
  /** The language read: absent is English (read, then translated into Hebrew); `he`: the Hebrew pictures themselves. */
  lang?: 'he';
  of?: ReadingOf;
  askedAt?: number;
  refused?: string;
  next?: number;
  now?: FlightReading | null;
  over?: true;
  /** Asked once more by itself after it ended on the time self-check (6 Dec 2026: the check itself was wrong). */
  again?: true;
}

/** The title the subtitle engine knows a copy's film by (Radarr's film id, or Sonarr's episode id). */
export interface ReadingOf {
  kind: 'movie' | 'episode';
  id: number;
}

/** What is still coming for a language the copy has no subtitle of (the page's line), from the reading of the pictures. */
export interface SubComing {
  lang: SubLang;
  state: 'reading' | 'translating' | 'failed';
  why?: string;
  /** `pictures`: this language itself is read from the film's pictures (Hebrew with no English pictures, F16). */
  from?: 'pictures';
}

export interface CopySub {
  lang: 'he' | 'en';
  name: string;
  inside?: true;
  v?: string;
  at?: number;
  /** A file beside the film: when it was last written (the report sets it against the film's own file). */
  m?: number;
}

/** A subtitle file beside a library file, as the look found it. */
export interface SideSub {
  lang: 'he' | 'en';
  name: string;
  size?: number;
  mtimeMs?: number;
}

/** The version of a file beside the library file: its name, size and time. */
export const sideVersion = (s: SideSub) => `f${crypto.createHash('sha1').update(`${s.name}:${s.size ?? ''}:${Math.round(s.mtimeMs ?? 0)}`).digest('hex').slice(0, 12)}`;
const sideSub = (s: SideSub, at: number): CopySub => ({ lang: s.lang, name: s.name, v: sideVersion(s), at, ...(s.mtimeMs ? { m: Math.round(s.mtimeMs) } : {}) });

export interface DeviceItem {
  id: string;
  deviceId: string;
  copyId: string;
  askedAt: number;
  onDeviceAt?: number;
  watchedAt?: number;
  positionMs?: number;
  /** Deleted from the phone's list; the Mac's copy goes later (`KEEP_AFTER_DELETED_MS`). */
  removedAt?: number;
  /** What the phone said that Plex has not been told yet. */
  owed?: { positionMs?: number; watched?: true };
  /** The subtitles this phone took, at the version it took (the page stops saying they are coming). */
  subsGot?: Partial<Record<'he' | 'en', string>>;
}

export interface OfflineRecord {
  /** The fast disk once found: its volume id and its library folder when last seen. */
  ssd?: { uuid: string; root: string };
  copies: Copy[];
  items: DeviceItem[];
  /** Why the next copy waits, and since when (none: nothing waits, or it runs). */
  held?: { why: Held; since: number };
  /** Plex's subtitle choices set to none for a conversion, still to be put back (F19). */
  subSel?: SubSel[];
}

/** The list item of the API (the contract shared with the Android app). */
export interface OfflineItem {
  id: string;
  kind: 'movie' | 'episode';
  ratingKey: string;
  tmdbId?: number;
  showTitle?: string;
  title: string;
  season?: number;
  episode?: number;
  durationSec: number;
  posterUrl: string;
  phase: ItemPhase;
  progress: number;
  sizeBytes?: number;
  why?: Why;
  /** Added to the contract: why a copy not made yet waits (the page says it; the phone may ignore it). */
  held?: Held;
  deviceId: string;
  askedAt: number;
  preparedAt?: number;
  onDeviceAt?: number;
  watchedAt?: number;
  positionMs?: number;
  /** The title's own page in CineHarbor (the film's, or its show's at that episode); missing while not known. */
  page?: string;
  /** `version`: changes when the file does (the phone takes it again); `at`: since when that version is listed. */
  subtitles: { lang: 'he' | 'en'; url: string; version?: string; at?: number }[];
  /** The versions of the subtitles this phone took (none: it took none yet, or an older Core). */
  subsGot?: Partial<Record<'he' | 'en', string>>;
  /** Added to the contract (the page's; the phone may ignore it): subtitles being read from the film's pictures (F16). */
  subsComing?: SubComing[];
}

/**
 * The phone's copy runs (2 December 2026: a film ready on the Mac at 03:41 reached the phone only at 03:49, and nothing
 * on either side said why). The Android app keeps its last runs and sends them (POST /api/offline/phone-log); Core keeps
 * the last 20 per phone under their own key (one owner: only that route writes it, and the minute round never saves
 * over it), for the report and State now. Never a title, an address or a path: the phone sends ids and codes, and Core
 * cleans every free text again.
 */
export const PHONE_RUNS_KEY = 'offline.phoneRuns';
export const PHONE_RUNS_MAX = 20;
/** At most this many phones are kept (the oldest heard goes first). */
export const PHONE_RUNS_DEVICES = 10;
/** A run that ended in one of these went as it should (nothing ready yet is not a failure). */
export const PHONE_RUN_OK = ['copied', 'nothing_to_copy', 'busy', 'paused'];
/** A ready copy a phone on Wi-Fi has not taken this long, with its last try failed, is marked in State now. */
export const PHONE_LATE_MS = 30 * 60_000;

export interface PhoneStep {
  step: string;
  ok: boolean;
  status?: number;
  error?: string;
  ms?: number;
  item?: string;
}
export interface PhoneRun {
  /** When the run began (the phone's clock). */
  at: number;
  ms: number;
  /** What started it: copy_now, follow_up, six_hours, … */
  trigger: string;
  /** wifi, ethernet, cellular, none, other. */
  net: string;
  /** home, outside, none. */
  via: string;
  /** Why it stopped (a code: copied, nothing_to_copy, no_wifi, list_failed, sign_in, no_room, copy_failed, …). */
  end: string;
  copied: number;
  steps: PhoneStep[];
}
export type PhoneRuns = Record<string, { at: number; app?: string; runs: PhoneRun[] }>;

const CODE = /^[a-z0-9_]{1,32}$/;
/** A free text from the phone (an exception's message) with any address, host or path taken out, and short. */
export function cleanPhoneText(s: unknown): string | undefined {
  if (typeof s !== 'string' || !s) return undefined;
  return s
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<address>')
    .replace(/"[^"]*"/g, '"…"')
    .replace(/(^|\s)\/\S.*$/g, '$1<path>')
    // Lower case only: a class name (java.net.UnknownHostException) is not a host.
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b(?!\.[A-Z])/g, (h) => (/^(java|javax|android|kotlin)\b/.test(h) ? h : '<host>'))
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .slice(0, 160);
}
const code = (v: unknown, dflt: string) => (typeof v === 'string' && CODE.test(v) ? v : dflt);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/** The runs as the phone sent them, kept only in the shape above (null: not a list of runs). */
export function cleanPhoneRuns(raw: unknown): PhoneRun[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .slice(-PHONE_RUNS_MAX)
    .map((r) => ({
      at: num(r.at) ?? 0,
      ms: num(r.ms) ?? 0,
      trigger: code(r.trigger, 'unknown'),
      net: code(r.net, 'unknown'),
      via: code(r.via, 'unknown'),
      end: code(r.end, 'unknown'),
      copied: num(r.copied) ?? 0,
      steps: (Array.isArray(r.steps) ? r.steps : [])
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .slice(0, 40)
        .map((x) => {
          const status = num(x.status);
          const ms = num(x.ms);
          const error = cleanPhoneText(x.error);
          const item = typeof x.item === 'string' && ID_FORM.test(x.item) ? x.item : undefined;
          return { step: code(x.step, 'unknown'), ok: x.ok === true, ...(status !== undefined ? { status } : {}), ...(ms !== undefined ? { ms } : {}), ...(error ? { error } : {}), ...(item ? { item } : {}) };
        }),
    }));
}

/** The phone's last run (by its start). */
export const lastRun = (runs: PhoneRun[] | undefined) => (runs ?? []).reduce<PhoneRun | undefined>((a, r) => (!a || r.at >= a.at ? r : a), undefined);

export type SsdLook = { here: true; uuid: string; root: string; freeBytes: number } | { here: false; uuid: string | null; root: string | null };

export interface LibraryIds {
  movies?: { id: number; tmdbId?: number }[];
  shows?: { id: number; tvdbId?: number; tmdbId?: number }[];
}

/** How often the libraries are read again while every copy's page is known (a title removed and added again). */
export const PAGES_AGAIN_MS = 60 * 60_000;

/** A copy's page from the engines' libraries; undefined: not found, or not known (that engine did not answer). */
export function pageOf(m: Meta, lib: LibraryIds): string | undefined {
  if (m.kind === 'movie') {
    const id = m.tmdbId ? lib.movies?.find((x) => x.tmdbId === m.tmdbId)?.id : undefined;
    return id ? `/movies/${id}` : undefined;
  }
  const s = m.show;
  const show = s && lib.shows?.find((x) => (s.tvdbId && x.tvdbId === s.tvdbId) || (s.tmdbId && x.tmdbId === s.tmdbId));
  if (!show) return undefined;
  return m.season != null && m.episode != null ? `/tv/${show.id}?season=${m.season}&episode=${m.episode}` : `/tv/${show.id}`;
}

export interface OfflineDeps {
  get: <T>(k: string) => T | null;
  set: (k: string, v: unknown) => void;
  now?: () => number;
  /** CineHarbor's version (Plex is told it, as the measure told it). */
  version: string;
  /** Why the Mac's heavy work may not run now (null: it may). Read from the store only. */
  held: () => Held | null;
  /** The fast disk now, confirmed by its volume id (the kept one first). */
  ssd: (kept: { uuid: string; root: string } | null) => Promise<SsdLook>;
  /** Quick, for the page: is the kept fast disk's folder on a mounted disk, and its free room. */
  ssdQuick: (kept: { uuid: string; root: string }) => { connected: boolean; freeBytes: number | null };
  /** Plex's details of an item; null: Plex says it has no such item; throws: Plex did not answer. */
  meta: (ratingKey: string) => Promise<Meta | null>;
  /** The library file's size and time; null: not there; throws: not known. */
  stat: (file: string) => Promise<{ size: number; mtimeMs: number } | null>;
  /** Hebrew and English .srt files beside a library file (with their size and time when known). */
  subs: (video: string) => Promise<SideSub[]>;
  /**
   * Takes the text track of each language out of the library file (offsubs.ts, in the subtitle engine's container),
   * Hebrew already with the owner's direction marks. Not given: nothing is taken out.
   */
  inside?: (video: string, langs: SubLang[], copyId: string) => Promise<Partial<Record<SubLang, InsideOne>>>;
  /**
   * Reading the film's picture subtitles as text (routes/subocr.ts, docs 9.27), for a copy whose film has only picture
   * subtitles inside (F16): its English ones (then translated), or its Hebrew ones when it has no English pictures
   * (`lang: he`). `ask` answers at once (the title found by the copy's page, the subtitle engine's
   * list read); the reading itself runs in its own line, one at a time, with its own holds. A reading asked since
   * `since` is this ask's own (never a second). `now` reads the records only. Not given: nothing is asked.
   */
  reading?: {
    ask: (t: { page: string; file: string; title: string; since: number; lang: SubLang }) => Promise<{ answer: FlightAsk; of?: ReadingOf }>;
    now: (of: ReadingOf, askedAt: number) => FlightReading | null;
  };
  /** A playlist of Plex's, as the given client; throws on an error status or no answer. */
  text: (path: string, client: string, limitMs: number) => Promise<string>;
  /** One piece of Plex's, appended to `file`; its bytes. Throws on an error status, no answer, or a write that failed. */
  piece: (path: string, client: string, limitMs: number, file: string) => Promise<number>;
  /** End Plex's conversion (best effort). */
  stop: (session: string) => Promise<void>;
  files: {
    /** A folder on the fast disk (`makeDirOnDisk`: never on a disk that is not there). */
    mkdir: (dir: string) => Promise<void>;
    /** Deletes a file; one that is not there is no failure. */
    remove: (file: string) => Promise<void>;
    rename: (from: string, to: string) => Promise<void>;
    size: (file: string) => Promise<number | null>;
    /** Writes a whole file on the fast disk (never makes a folder). */
    write: (file: string, text: string) => Promise<void>;
  };
  /**
   * The engines' libraries, for each copy's page: the films (Radarr's id and TMDB id) and the shows (Sonarr's id, TVDB
   * and TMDB ids). A part missing: that engine did not answer (nothing is known of its titles); throws: neither did.
   */
  library?: () => Promise<LibraryIds>;
  /**
   * Plex's choice of subtitle for a title (F19), as the owner's account (the account the conversion is asked as): Plex
   * burns the chosen one into its conversion whatever the request says. Not given: nothing is read or changed.
   */
  plexSubs?: {
    /** The title's first part: null when Plex says it has no such title; throws when it did not answer. */
    read: (ratingKey: string) => Promise<PartSubs | null>;
    /** Sets the part's chosen subtitle (0: none), as Plex's own apps do; throws when Plex did not take it. */
    select: (part: number, stream: number) => Promise<void>;
    /** Whether Plex still has the file of a subtitle beside the video: false when it answers 404; throws: not known. */
    served: (stream: number) => Promise<boolean>;
    /** Whether somebody watches this title now; null: not known. */
    watching: (ratingKey: string) => Promise<boolean | null>;
    /**
     * Plex reads the title again (`PUT /library/metadata/<key>/refresh`): the only ask that drops a subtitle file that
     * is gone from its list (F20; a scan of the folder did not, 5 Dec 2026). Throws when Plex did not take it.
     */
    refresh?: (ratingKey: string) => Promise<void>;
    /**
     * A choice to put back whose file is gone (plex/stalesubs.ts, docs 8.20): the title read again and the subtitle of
     * the same language chosen, only where the choice is still none (ours) — never the dead stream.
     */
    mend?: (ratingKey: string, seed: NonNullable<MendOptions['seed']>) => Promise<Outcome>;
  };
  /** Plex: marked watched, and the position (as the owner's account). */
  watched: (ratingKey: string) => Promise<void>;
  position: (ratingKey: string, ms: number) => Promise<void>;
  log: (m: string) => void;
}

const newId = () => crypto.randomBytes(8).toString('hex');
/** Plex's conversion of one preparation: a client id Plex's session list is read without (plex.ts), so never taken
 *  for somebody watching; from the copy's id and its start, so a restart can still stop the one it left. */
const sessionOf = (id: string, startedAt: number) => `${OFFLINE_CLIENT_PREFIX}${id}-${startedAt.toString(36)}`;
const estimate = (c: Copy) => (c.meta?.durationSec ?? 0) * BYTES_PER_SEC;
const live = (it: DeviceItem) => it.removedAt === undefined;

/** The file names of one copy, in the offline folder of the fast disk whose library folder is `root`. */
export function copyFiles(root: string, id: string): { dir: string; done: string; part: string; sub: (lang: SubLang) => string } {
  if (!ID_FORM.test(id)) throw new Error('not a copy id');
  const dir = path.join(root, OFFLINE_DIR);
  return { dir, done: path.join(dir, `${id}.ts`), part: path.join(dir, `${id}.ts.part`), sub: (lang) => path.join(dir, `${id}.${lang}.srt`) };
}

const LANGS: SubLang[] = ['he', 'en'];
/** The languages a copy has no subtitle for. */
const missingLangs = (c: Copy) => LANGS.filter((l) => !(c.subs ?? []).some((s) => s.lang === l));

type End = 'done' | 'dropped' | 'disk' | Held | 'plex_refused' | 'plex_failed' | 'too_long';

export class OfflineCopies {
  private roundFlight: Promise<void> | null = null;
  private prepFlight: Promise<void> | null = null;
  /** The put back of Plex's subtitle choices: one at a time (rule 4). */
  private putFlight: Promise<void> | null = null;
  /** When the libraries were last read for the pages (memory: after a restart they are read once at the first round). */
  private pagesReadAt = 0;
  constructor(private d: OfflineDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  record(): OfflineRecord {
    const r = this.d.get<OfflineRecord>(OFFLINE_KEY);
    return r && typeof r === 'object' && Array.isArray(r.copies) && Array.isArray(r.items) ? r : { copies: [], items: [] };
  }

  private save(r: OfflineRecord) {
    this.d.set(OFFLINE_KEY, r);
  }

  /**
   * The page's and the phone's list: this device's items, newest first (all devices' when none is named). `deleted`
   * (a phone named only): its items deleted on the page that Core still keeps, so the phone deletes those copies and
   * no other. A phone never reads a title missing from the list as deleted: a list lost or begun anew is no delete.
   */
  list(device: string | null): { ssd: { connected: boolean; freeBytes: number | null } | null; device: { id: string } | null; items: OfflineItem[]; deleted?: string[]; phone?: { lastRun: PhoneRun } } {
    const r = this.record();
    const items = r.items
      .filter((it) => live(it) && (device === null || it.deviceId === device))
      .flatMap((it) => {
        const c = r.copies.find((x) => x.id === it.copyId);
        return c ? [this.itemOf(r, it, c)] : [];
      })
      .sort((a, b) => b.askedAt - a.askedAt || (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
    const deleted = device === null ? undefined : r.items.filter((it) => it.deviceId === device && !live(it)).map((it) => it.id);
    const last = device ? lastRun(this.phoneRuns()[device]?.runs) : undefined;
    return { ssd: r.ssd ? this.d.ssdQuick(r.ssd) : null, device: device ? { id: device } : null, items, ...(deleted ? { deleted } : {}), ...(last ? { phone: { lastRun: last } } : {}) };
  }

  /** Every phone's last copy runs (the report, State now). */
  phoneRuns(): PhoneRuns {
    const v = this.d.get<PhoneRuns>(PHONE_RUNS_KEY);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  }

  /**
   * A phone's last runs, as it sent them (the whole list each time, so a send repeated is no harm). False: not a list.
   * The phone's list replaces the one kept; at most PHONE_RUNS_DEVICES phones are kept.
   */
  phoneLog(device: string, raw: unknown, app?: unknown): boolean {
    const runs = cleanPhoneRuns(raw);
    if (!runs) return false;
    const all = this.phoneRuns();
    all[device] = { at: this.now(), ...(typeof app === 'string' && /^[0-9.]{1,16}$/.test(app) ? { app } : {}), runs };
    const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, PHONE_RUNS_DEVICES);
    this.d.set(PHONE_RUNS_KEY, Object.fromEntries(keep));
    return true;
  }

  /**
   * The subtitles this phone has taken, at their versions: those served to it since Core kept that (`subTaken`), and
   * those its own copy log says it fetched for this item after they were listed (a phone that took them before 0.9.375
   * kept nothing, and would not fetch them again; 2 December 2026). None: nothing known taken.
   */
  private subsTaken(it: DeviceItem, c: Copy): Partial<Record<'he' | 'en', string>> | undefined {
    const got: Partial<Record<'he' | 'en', string>> = { ...(it.subsGot ?? {}) };
    const runs = this.phoneRuns()[it.deviceId]?.runs ?? [];
    const fetched = runs.filter((r) => r.steps.some((x) => x.ok && x.item === it.id && (x.step === 'subtitles' || x.step === 'subtitles_mobile'))).map((r) => r.at + (r.ms ?? 0));
    const last = fetched.length ? Math.max(...fetched) : null;
    if (last !== null) for (const s of c.subs ?? []) if ((s.at ?? 0) <= last && got[s.lang] === undefined) got[s.lang] = s.v ?? '';
    return Object.keys(got).length ? got : undefined;
  }

  private itemOf(r: OfflineRecord, it: DeviceItem, c: Copy): OfflineItem {
    const phase: ItemPhase = it.watchedAt
      ? 'watched'
      : it.onDeviceAt
        ? 'on_device'
        : c.phase === 'failed'
          ? 'failed'
          : c.phase === 'prepared' && !c.deletedAt && !this.insideHolds(c)
            ? 'prepared'
            : c.phase === 'preparing' || (c.phase === 'prepared' && !c.deletedAt)
              ? 'preparing'
              : 'asked';
    const m = c.meta;
    const base = `/api/offline/${it.id}`;
    return {
      id: it.id,
      kind: c.kind,
      ratingKey: c.ratingKey,
      ...(m?.tmdbId ? { tmdbId: m.tmdbId } : {}),
      ...(m?.showTitle ? { showTitle: m.showTitle } : {}),
      title: m?.title ?? '',
      ...(m?.season != null ? { season: m.season } : {}),
      ...(m?.episode != null ? { episode: m.episode } : {}),
      durationSec: m?.durationSec ?? 0,
      posterUrl: `${base}/poster.jpg`,
      phase,
      progress: phase === 'preparing' ? (c.phase === 'prepared' ? 0.99 : c.progress) : phase === 'asked' || phase === 'failed' ? 0 : 1,
      ...(c.sizeBytes ? { sizeBytes: c.sizeBytes } : {}),
      ...(phase === 'failed' && c.why ? { why: c.why } : {}),
      ...((phase === 'asked' || phase === 'preparing') && r.held ? { held: r.held.why } : {}),
      deviceId: it.deviceId,
      askedAt: it.askedAt,
      ...(c.preparedAt ? { preparedAt: c.preparedAt } : {}),
      ...(it.onDeviceAt ? { onDeviceAt: it.onDeviceAt } : {}),
      ...(it.watchedAt ? { watchedAt: it.watchedAt } : {}),
      ...(it.positionMs !== undefined ? { positionMs: it.positionMs } : {}),
      ...(c.page ? { page: c.page } : {}),
      subtitles: (c.subs ?? []).map((s) => ({ lang: s.lang, url: `${base}/sub/${s.lang}.srt`, ...(s.v ? { version: s.v } : {}), ...(s.at ? { at: s.at } : {}) })),
      ...(() => {
        const got = this.subsTaken(it, c);
        return got ? { subsGot: got } : {};
      })(),
      ...(subsComing(c).length ? { subsComing: subsComing(c) } : {}),
    };
  }

  /**
   * A new copy whose subtitles are still to be taken out of the video is listed as preparing, so a phone takes the film
   * and its subtitles together; never longer than `INSIDE_HOLD_MS` after it was made (a viewing that goes on, a pass
   * that fails, never keeps the film from the phone). A copy made before the pass existed is listed as it was.
   */
  private insideHolds(c: Copy): boolean {
    if (!this.d.inside || c.phase !== 'prepared' || c.inside?.done || !c.preparedAt || !missingLangs(c).length) return false;
    return this.now() - c.preparedAt < INSIDE_HOLD_MS && (c.inside?.tries ?? 0) === 0;
  }

  /** The pass is due for this copy now: prepared, held by a phone, on a known fast disk, a language missing. */
  private insideDue(r: OfflineRecord, c: Copy): boolean {
    if (!this.d.inside || c.phase !== 'prepared' || c.deletedAt || !c.meta || !c.ssd || c.inside?.done) return false;
    if (!missingLangs(c).length || (c.inside?.next ?? 0) > this.now()) return false;
    return r.items.some((x) => x.copyId === c.id && live(x));
  }

  /**
   * Adds titles to a device's list (saved first, rule 1). A title already asked joins its copy; one this device deleted
   * comes back to be copied again (not as watched: the phone deleted its file); a copy that failed, or whose Mac file is
   * gone, begins anew.
   * Plex's details are read for a short while here, the rest at the next round.
   */
  async ask(device: string, wants: { kind: 'movie' | 'episode'; ratingKey: string }[]) {
    const r = this.record();
    const now = this.now();
    for (const w of wants) {
      let c = r.copies.find((x) => x.ratingKey === w.ratingKey);
      if (!c) {
        c = { id: newId(), ratingKey: w.ratingKey, kind: w.kind, askedAt: now, phase: 'waiting', progress: 0, tries: 0 };
        r.copies.push(c);
      } else if (c.phase === 'failed' || c.deletedAt) {
        Object.assign(c, { phase: 'waiting', progress: 0, tries: 0, why: undefined, notBefore: undefined, deletedAt: undefined, preparedAt: undefined, sizeBytes: undefined, staleScan: undefined, staleRefresh: undefined });
        if (!c.meta) c.askedAt = now;
      }
      const it = r.items.find((x) => x.deviceId === device && x.copyId === c.id);
      if (!it) r.items.push({ id: newId(), deviceId: device, copyId: c.id, askedAt: now });
      else if (it.removedAt !== undefined) {
        // Back on the list: the phone deleted its file with it, so it copies it again. Not "watched" either: a watched
        // item is never copied, and the owner took it again to watch it (Plex keeps its own mark; owed stays owed).
        it.removedAt = undefined;
        it.onDeviceAt = undefined;
        it.watchedAt = undefined;
      }
    }
    this.save(r);
    await this.fillMeta(ASK_META_MS);
    return this.list(device);
  }

  /** Deletes an item from this device's list; false when the device has no such item. */
  remove(device: string, id: string): boolean {
    const r = this.record();
    const it = r.items.find((x) => x.id === id && x.deviceId === device && live(x));
    if (!it) return false;
    it.removedAt = this.now();
    this.save(r);
    return true;
  }

  /** "Delete what was watched": every watched item of this device. */
  removeWatched(device: string): number {
    const r = this.record();
    const now = this.now();
    const gone = r.items.filter((x) => x.deviceId === device && live(x) && x.watchedAt);
    for (const it of gone) it.removedAt = now;
    if (gone.length) this.save(r);
    return gone.length;
  }

  /** The phone says: the copy is on it, it was watched, where it was stopped. False: no such item of this device. */
  report(device: string, id: string, s: { onDevice?: boolean; watched?: boolean; positionMs?: number }): boolean {
    const r = this.record();
    const it = r.items.find((x) => x.id === id && x.deviceId === device && live(x));
    if (!it) return false;
    const c = r.copies.find((x) => x.id === it.copyId);
    const now = this.now();
    if (s.onDevice && c?.phase === 'prepared') it.onDeviceAt ??= now;
    if (s.watched) {
      it.watchedAt ??= now;
      it.owed = { watched: true };
    } else if (typeof s.positionMs === 'number' && Number.isFinite(s.positionMs) && s.positionMs >= 0) {
      it.positionMs = Math.round(s.positionMs);
      // Watched already said: a later position does not take it back in Plex.
      if (!it.owed?.watched) it.owed = { positionMs: it.positionMs };
    }
    if (s.watched && typeof s.positionMs === 'number' && s.positionMs >= 0) it.positionMs = Math.round(s.positionMs);
    this.save(r);
    return true;
  }

  /**
   * The prepared file of an item for the file route, or null (not prepared, deleted on the Mac, the fast disk away).
   * The fast disk's place is the one the minute round last read by its volume id (`refreshSsd`): back as "<name> 1"
   * it is served from there within a minute. Not looked up here: reading a volume id asks the Mac's diskutil, which
   * can take seconds, and every piece of every copy comes through here.
   */
  fileOf(id: string): { file: string; etag: string } | null {
    const r = this.record();
    const it = r.items.find((x) => x.id === id && live(x));
    const c = it && r.copies.find((x) => x.id === it.copyId);
    if (!c || c.phase !== 'prepared' || c.deletedAt || !r.ssd || !c.ssd || !sameVolumeId(r.ssd.uuid, c.ssd)) return null;
    if (!this.d.ssdQuick(r.ssd).connected) return null;
    const etag = `"${crypto.createHash('sha1').update(`${c.sizeBytes}:${c.preparedAt}`).digest('hex').slice(0, 20)}"`;
    return { file: copyFiles(r.ssd.root, c.id).done, etag };
  }

  /** The library's own .srt beside the video, for an item; null when there is none. */
  /**
   * The phone `deviceId` took item `id`'s subtitle `lang` (its file was served to it): kept at the version listed now,
   * so the page stops saying it is coming. Another device's request is not this item's.
   */
  subTaken(deviceId: string, id: string, lang: string) {
    if (lang !== 'he' && lang !== 'en') return;
    const r = this.record();
    const it = r.items.find((x) => x.id === id && x.deviceId === deviceId && live(x));
    const s = it && r.copies.find((x) => x.id === it.copyId)?.subs?.find((x) => x.lang === lang);
    if (!it || !s) return;
    const v = s.v ?? '';
    if (it.subsGot?.[lang] === v) return;
    it.subsGot = { ...(it.subsGot ?? {}), [lang]: v };
    this.save(r);
  }

  subOf(id: string, lang: string): string | null {
    const r = this.record();
    const it = r.items.find((x) => x.id === id && live(x));
    const c = it && r.copies.find((x) => x.id === it.copyId);
    const s = c?.subs?.find((x) => x.lang === lang);
    if (!c?.meta || !s || s.name.includes('/') || !s.name.toLowerCase().endsWith('.srt')) return null;
    if (!s.inside) return path.join(path.dirname(c.meta.file), s.name);
    // Taken out of the video: beside the copy, on the fast disk its copy is on (by its volume id), as `fileOf`.
    if (s.name !== `${c.id}.${s.lang}.srt` || c.phase !== 'prepared' || c.deletedAt || !r.ssd || !c.ssd || !sameVolumeId(r.ssd.uuid, c.ssd)) return null;
    if (!this.d.ssdQuick(r.ssd).connected) return null;
    return copyFiles(r.ssd.root, c.id).sub(s.lang);
  }

  /** Plex's poster of an item (its path at Plex), or null. */
  posterOf(id: string): string | null {
    const r = this.record();
    const it = r.items.find((x) => x.id === id);
    return (it && r.copies.find((x) => x.id === it.copyId)?.meta?.thumb) ?? null;
  }

  /** Waits for a preparation under way (tests, and Core's close). */
  async idle() {
    while (this.prepFlight) await this.prepFlight;
  }

  /** Every minute: Plex told what the phones said, details read, copies due deleted, the next copy begun. One at a time. */
  round(): Promise<void> {
    if (this.roundFlight) return this.roundFlight;
    this.roundFlight = this.doRound().finally(() => (this.roundFlight = null));
    return this.roundFlight;
  }

  private async doRound() {
    await this.afterRestart();
    await this.putBackAll();
    await this.sendOwed();
    await this.fillMeta(ASK_META_MS);
    const look = await this.refreshSsd();
    await this.cleanup(look);
    await this.followReadings();
    await this.lookSubsAgain();
    this.startNext();
    // After the start: finding the pages never keeps a copy waiting.
    await this.findPages();
    await this.askReadings();
  }

  /**
   * The reading of picture subtitles is due for this copy (F16): prepared, held by a phone, its page known (the title
   * in the engines), the pass over the film done and its English found only as pictures with no English subtitle
   * listed, or else its Hebrew found only as pictures with no Hebrew listed (`readingLang`), and never asked (or asked
   * and not answered: a restart came between, or the engine was silent, `READING_TRIES` at most).
   */
  private readingDue(r: OfflineRecord, c: Copy): boolean {
    if (!this.d.reading || c.phase !== 'prepared' || c.deletedAt || !c.meta || !c.page || !readingLang(c)) return false;
    if (!r.items.some((x) => x.copyId === c.id && live(x))) return false;
    const rd = c.reading;
    if (!rd) return true;
    if (rd.askedAt !== undefined || rd.tries >= READING_TRIES) return false;
    if (rd.refused && rd.next === undefined) return false;
    return (rd.next ?? 0) <= this.now();
  }

  /**
   * Asks the reading for each copy it is due for (F16). The intent is saved first (rule 1), and its time goes with the
   * ask: a restart before the answer was saved asks again with the same time, and the reading side gives the reading
   * asked since then, never a second. A refusal is said and final; an answer that told nothing is asked again later.
   */
  private async askReadings() {
    if (!this.d.reading) return;
    const due = this.record().copies.filter((c) => this.readingDue(this.record(), c));
    for (const c0 of due.slice(0, 3)) {
      const r = this.record();
      const c = r.copies.find((x) => x.id === c0.id);
      if (!c || !this.readingDue(r, c) || !c.meta || !c.page) continue;
      const at = c.reading?.at ?? this.now();
      const tries = (c.reading?.tries ?? 0) + 1;
      // The language is decided once, with the intent, and kept with it (a restart asks the same one).
      const lang = c.reading ? (c.reading.lang ?? 'en') : readingLang(c)!;
      const he = { ...(lang === 'he' ? { lang: 'he' as const } : {}), ...(c.reading?.again ? { again: true as const } : {}) };
      c.reading = { at, tries, ...he };
      this.save(r);
      const title = c.meta.kind === 'episode' ? `${c.meta.showTitle ?? ''} ${c.meta.season ?? 0}x${c.meta.episode ?? 0}`.trim() : c.meta.title;
      const got = await withLimit(this.d.reading.ask({ page: c.page, file: c.meta.file, title, since: at, lang }), READING_ASK_LIMIT_MS, 'the subtitle engine').catch(
        (): { answer: FlightAsk; of?: ReadingOf } => ({ answer: { ok: false, why: 'engine_silent', again: true } }),
      );
      // Re-read (rule 3): deleted or made anew meanwhile, the answer is not this copy's any more.
      const r2 = this.record();
      const c2 = r2.copies.find((x) => x.id === c0.id);
      if (!c2 || c2.phase !== 'prepared' || c2.deletedAt || c2.reading?.at !== at || c2.reading.tries !== tries) continue;
      const a = got.answer;
      if (a.ok && got.of) {
        c2.reading = { at, tries, ...he, of: got.of, askedAt: a.askedAt, now: this.d.reading.now(got.of, a.askedAt) };
        this.d.log(`Offline copies: the film of ${c2.id} has only picture subtitles inside: the reading of its ${lang === 'he' ? 'Hebrew' : 'English'} pictures is asked (${got.of.kind} ${got.of.id})`);
      } else {
        const why = a.ok ? 'not_in_engine' : a.why;
        const again = !a.ok && a.again && tries < READING_TRIES;
        c2.reading = { at, tries, ...he, refused: why, ...(again ? { next: this.now() + READING_AGAIN_MS } : {}) };
        this.d.log(`Offline copies: the reading of the picture subtitles of ${c2.id} was not asked (${why})${again ? ': asked again in half an hour' : ''}`);
      }
      this.save(r2);
    }
  }

  /**
   * How each reading asked for a copy stands, kept on the copy for the page and the report. When the reading ends or
   * the Hebrew translation it handed over does, the files beside the library file are looked at in this same round
   * (they are what reaches the phone, F14), not half an hour later.
   */
  private async followReadings() {
    if (!this.d.reading) return;
    const r = this.record();
    let changed = false;
    for (const c of r.copies) {
      const rd = c.reading;
      // One that already ended on the time self-check before this version: asked once more too.
      if (rd?.over && rd.now?.phase === 'failed' && rd.now.reason === 'self_check' && !rd.again && c.phase === 'prepared' && !c.deletedAt) {
        c.reading = { at: this.now(), tries: 0, ...(rd.lang ? { lang: rd.lang } : {}), again: true };
        this.d.log(`Offline copies: the reading of ${c.id} ended on the time self-check: asked once more`);
        changed = true;
        continue;
      }
      if (!rd?.of || rd.askedAt === undefined || rd.over || c.phase !== 'prepared' || c.deletedAt) continue;
      const now = this.d.reading.now(rd.of, rd.askedAt);
      if (JSON.stringify(now) === JSON.stringify(rd.now ?? null) && rd.now !== undefined) continue;
      const was = rd.now;
      rd.now = now;
      const ended = (n: FlightReading | null | undefined) => (n ? `${n.phase === 'read' || n.phase === 'failed' ? n.phase : ''}:${n.translation && n.translation !== 'running' ? n.translation : ''}` : 'gone');
      if (ended(was) !== ended(now)) c.subsLookedAt = 0;
      if (!now || now.phase === 'failed' || (now.phase === 'read' && !(['asked', 'in_line'].includes(now.handed ?? '') && (now.translation === undefined || now.translation === 'running')))) rd.over = true;
      this.d.log(`Offline copies: the reading of the picture subtitles of ${c.id}: ${readingWords(c) || 'nothing to say'}`);
      // Ended on the time self-check: asked once more by itself (the check was wrong until 0.9.394); a second such end stays.
      if (now?.phase === 'failed' && now.reason === 'self_check' && !rd.again) {
        c.reading = { at: this.now(), tries: 0, ...(rd.lang ? { lang: rd.lang } : {}), again: true };
        this.d.log(`Offline copies: the reading of ${c.id} ended on the time self-check: asked once more`);
      }
      changed = true;
    }
    if (changed) this.save(r);
  }

  /**
   * Each copy's own page in CineHarbor (the page's poster and title lead there): an episode's show ids read from Plex
   * where they are missing (copies made before they were read too), then the films and shows found in the engines'
   * libraries. An engine that did not answer tells nothing (rule 6): its titles keep the page they had, or none, and are
   * looked for again at the next round. A page found is kept; a title not found keeps the one it had.
   */
  private async findPages() {
    if (!this.d.library) return;
    const held = (c: Copy) => this.record().items.some((x) => x.copyId === c.id && live(x));
    const until = this.now() + 15_000;
    for (const c0 of this.record().copies.filter((c) => c.meta?.kind === 'episode' && !c.meta.show && held(c))) {
      const left = until - this.now();
      if (left <= 0) break;
      const m = await withLimit(this.d.meta(c0.ratingKey), Math.min(10_000, left), 'Plex').catch(() => undefined);
      if (m === undefined) break;
      // Plex has no such item now: an answer, so it is not asked again (the copy itself is not touched).
      const show = m === null ? {} : m.show;
      if (!show) continue;
      // Re-read (rule 3).
      const r = this.record();
      const c = r.copies.find((x) => x.id === c0.id);
      if (!c?.meta || c.meta.show) continue;
      c.meta.show = show;
      this.save(r);
    }
    // Details that came with no ids at all (2 December: Plex's answer had none, so no page): asked again, once an
    // hour at most per title, within the same 15 s.
    const noIds = (c: Copy) => !c.page && (c.meta?.kind === 'movie' ? !c.meta.tmdbId : !!c.meta?.show && !c.meta.show.tvdbId && !c.meta.show.tmdbId);
    for (const c0 of this.record().copies.filter((c) => c.meta && held(c) && noIds(c) && this.now() - (c.idsAt ?? 0) >= PAGES_AGAIN_MS)) {
      const left = until - this.now();
      if (left <= 0) break;
      const m = await withLimit(this.d.meta(c0.ratingKey), Math.min(10_000, left), 'Plex').catch(() => undefined);
      if (m === undefined) break;
      // Re-read (rule 3).
      const r = this.record();
      const c = r.copies.find((x) => x.id === c0.id);
      if (!c?.meta) continue;
      c.idsAt = this.now();
      if (m?.tmdbId && c.meta.kind === 'movie') c.meta.tmdbId = m.tmdbId;
      if (m?.show && c.meta.kind === 'episode') c.meta.show = m.show;
      this.save(r);
    }
    const want = this.record().copies.filter((c) => c.meta && held(c));
    if (!want.length) return;
    if (want.every((c) => c.page) && this.now() - this.pagesReadAt < PAGES_AGAIN_MS) return;
    const lib = await withLimit(this.d.library(), 90_000, 'the engines').catch(() => null);
    if (!lib) return;
    this.pagesReadAt = this.now();
    // Re-read (rule 3).
    const r = this.record();
    let changed = false;
    for (const c of r.copies) {
      const page = c.meta ? pageOf(c.meta, lib) : undefined;
      if (page && page !== c.page) {
        c.page = page;
        changed = true;
      }
    }
    if (changed) this.save(r);
  }

  /**
   * A copy saved as preparing with nothing preparing it: Core stopped in the middle. It begins again. Plex's conversion
   * it had asked for runs on without a reader until Plex gives up on it: it is stopped (its name is from the copy's id
   * and start), once, with a limit, a failure only logged.
   */
  private async afterRestart() {
    if (this.prepFlight) return;
    const r = this.record();
    const cut = r.copies.filter((c) => c.phase === 'preparing');
    if (!cut.length) return;
    const left: string[] = [];
    for (const c of cut) {
      c.phase = 'waiting';
      c.progress = 0;
      // Cut, not refused: no try of Plex's spent. Begun again once Plex let go of the cut conversion.
      c.tries = Math.max(0, c.tries - 1);
      c.notBefore = this.now() + PLEX_AGAIN_MS;
      if (c.startedAt) left.push(sessionOf(c.id, c.startedAt));
      this.d.log(`Offline copies: a copy being prepared was cut by a restart; it begins again (${c.id})`);
    }
    // Saved first (rule 1): a stop that hangs must not leave the copy "preparing".
    this.save(r);
    for (const s of left) await withLimit(this.d.stop(s), 10_000, 'Plex').catch((err) => this.d.log(`Offline copies: the conversion left by the restart was not stopped (${err instanceof Error ? err.message : err})`));
  }

  /**
   * The fast disk's place, read again by its volume id at each round while copies are on it: a disk off the USB bus
   * comes back as "<name> 1", and every ready copy would be "not there" at the old place. Only a look that names the
   * kept volume id moves it; another volume at any place is not it (rule 5). The look is also cleanup's.
   */
  private async refreshSsd(): Promise<SsdLook | null | undefined> {
    const r0 = this.record();
    if (!r0.ssd || !r0.copies.some((c) => c.ssd && !c.deletedAt)) return undefined;
    const look = await this.d.ssd(r0.ssd).catch(() => null);
    // Re-read (rule 3).
    const r = this.record();
    if (look?.here && r.ssd && sameVolumeId(look.uuid, r.ssd.uuid) && look.root !== r.ssd.root) {
      this.d.log('Offline copies: the fast disk is at another place now (the same volume id); its copies are served from there');
      r.ssd = { uuid: r.ssd.uuid, root: look.root };
      this.save(r);
    }
    return look;
  }

  /** Plex's details of copies that have none yet, each with its limit, all within `totalMs`. */
  private async fillMeta(totalMs: number) {
    const until = this.now() + totalMs;
    for (const c0 of this.record().copies.filter((c) => !c.meta && c.phase === 'waiting')) {
      const left = until - this.now();
      if (left <= 0) break;
      const m = await withLimit(this.d.meta(c0.ratingKey), Math.min(10_000, left), 'Plex').catch(() => undefined);
      // Not answered: told nothing (rule 6), asked again at the next round.
      if (m === undefined) break;
      const r = this.record();
      const c = r.copies.find((x) => x.id === c0.id);
      if (!c || c.meta) continue;
      if (m === null) Object.assign(c, { phase: 'failed', why: 'not_in_plex' });
      else c.meta = { ...m, kind: c.kind };
      this.save(r);
    }
  }

  /** What the phones said, to Plex; kept when Plex does not answer, and sent at a later round. */
  private async sendOwed() {
    for (const it0 of this.record().items.filter((x) => x.owed)) {
      const r0 = this.record();
      const c = r0.copies.find((x) => x.id === it0.copyId);
      const owed = r0.items.find((x) => x.id === it0.id)?.owed;
      if (!c || !owed) continue;
      try {
        if (owed.watched) await withLimit(this.d.watched(c.ratingKey), 15_000, 'Plex');
        else if (owed.positionMs !== undefined) await withLimit(this.d.position(c.ratingKey, owed.positionMs), 15_000, 'Plex');
      } catch {
        return;
      }
      // Re-read (rule 3): cleared only when nothing newer came in the meantime.
      const r = this.record();
      const it = r.items.find((x) => x.id === it0.id);
      if (it && JSON.stringify(it.owed) === JSON.stringify(owed)) {
        delete it.owed;
        this.save(r);
      }
    }
  }

  /**
   * Copies no phone holds any more (three days on), or that reached every phone holding them 30 days ago. `look`: the
   * round's look at the fast disk, when it made one.
   */
  private async cleanup(look?: SsdLook | null) {
    const now = this.now();
    const ssdHere = async (uuid: string) => {
      if (look === undefined) look = await this.d.ssd(this.record().ssd ?? null).catch(() => null);
      return look && look.here && sameVolumeId(look.uuid, uuid) ? look.root : null;
    };
    for (const c0 of this.record().copies) {
      const r0 = this.record();
      const holders = r0.items.filter((x) => x.copyId === c0.id && live(x));
      let drop = false;
      let fileOnly = false;
      if (!holders.length) {
        if (c0.phase === 'preparing') continue; // its preparation sees it and stops
        // A watched mark or a position Plex has not been told yet: the record stays until it is sent (sendOwed).
        if (r0.items.some((x) => x.copyId === c0.id && x.owed)) continue;
        const lastRemoved = Math.max(c0.askedAt, ...r0.items.filter((x) => x.copyId === c0.id).map((x) => x.removedAt ?? 0));
        drop = c0.phase !== 'prepared' || !!c0.deletedAt || now - lastRemoved >= KEEP_AFTER_DELETED_MS;
      } else if (c0.phase === 'prepared' && !c0.deletedAt && holders.every((x) => x.onDeviceAt) && now - Math.max(...holders.map((x) => x.onDeviceAt!)) >= KEEP_AFTER_ON_PHONE_MS) {
        fileOnly = true;
      }
      if (!drop && !fileOnly) continue;
      // Files only when it ever began on a disk (and not deleted already); only on that very disk, by its id (rule 5).
      // The disk away: later.
      const onDisk = c0.deletedAt ? undefined : c0.ssd;
      if (onDisk) {
        const root = await ssdHere(onDisk);
        if (!root) continue;
        const f = copyFiles(root, c0.id);
        try {
          await this.d.files.remove(f.done);
          await this.d.files.remove(f.part);
          // Its own subtitles taken out of the video (by its id; a name that is not there is no failure).
          for (const l of LANGS) {
            await this.d.files.remove(f.sub(l));
            await this.d.files.remove(`${f.sub(l)}.part`);
          }
        } catch (err) {
          this.d.log(`Offline copies: a copy could not be deleted (${err instanceof Error ? err.message : err}); tried again later`);
          continue;
        }
      }
      // Re-read (rule 3): asked again meanwhile, it stays; and its file is gone now, so a ready copy is begun anew for
      // whoever wants it (never "ready" with no file), and one nobody wants is marked as deleted on the Mac.
      const r = this.record();
      const c = r.copies.find((x) => x.id === c0.id);
      if (!c) continue;
      const wanted = r.items.filter((x) => x.copyId === c.id && live(x));
      if (drop && !wanted.length && !r.items.some((x) => x.copyId === c.id && x.owed)) {
        r.copies = r.copies.filter((x) => x.id !== c.id);
        r.items = r.items.filter((x) => x.copyId !== c.id);
      } else if (onDisk && c.phase === 'prepared' && !c.deletedAt) {
        if (wanted.some((x) => !x.onDeviceAt)) {
          Object.assign(c, { phase: 'waiting', progress: 0, tries: 0, why: undefined, notBefore: undefined, preparedAt: undefined, sizeBytes: undefined });
          this.d.log(`Offline copies: a copy was asked again while its file was being deleted; it is made anew (${c.id})`);
        } else c.deletedAt = now;
      } else if (!drop) c.deletedAt ??= now;
      else continue;
      this.save(r);
    }
  }

  private setHeld(why: Held | undefined) {
    const r = this.record();
    if (r.held?.why === why) return;
    r.held = why ? { why, since: this.now() } : undefined;
    this.save(r);
  }

  /** The oldest copy a phone waits for, begun in the background when the Mac may work. */
  private startNext() {
    if (this.prepFlight) return;
    const r = this.record();
    // Subtitles of a copy already made come first: a few minutes, and the film is ready but for them.
    const subs = r.copies.filter((c) => this.insideDue(r, c)).sort((a, b) => (a.preparedAt ?? 0) - (b.preparedAt ?? 0))[0];
    const next = r.copies
      .filter((c) => c.phase === 'waiting' && c.meta && !(c.notBefore && c.notBefore > this.now()) && r.items.some((x) => x.copyId === c.id && live(x)))
      .sort((a, b) => a.askedAt - b.askedAt)[0];
    if (!next && !subs) return this.setHeld(undefined);
    const why = this.d.held();
    if (why) return this.setHeld(why);
    // One heavy work at a time (rule 4): the same flight. A copy just made has its subtitles taken out right after.
    const run = subs ? this.takeInside(subs.id) : this.prepare(next!.id).then(() => this.takeInside(next!.id));
    this.prepFlight = run
      .catch((err) => this.d.log(`Offline copies: a preparation failed (${err instanceof Error ? err.message : err})`))
      .finally(() => (this.prepFlight = null));
  }

  /**
   * Takes the subtitles of the languages a copy has no file for out of the library file, and writes them beside the
   * copy on the fast disk, known by its volume id (rule 5): away, nothing is taken out or written, and it is tried at
   * a later round (no try spent). Each try is saved before it begins (rule 1), so a restart in the middle tries again,
   * `INSIDE_TRIES` at most. Whatever fails, the copy stays ready without that subtitle, and the report says why.
   */
  private async takeInside(id: string): Promise<void> {
    const r0 = this.record();
    const c0 = r0.copies.find((x) => x.id === id);
    if (!c0 || !this.insideDue(r0, c0) || !c0.meta || !c0.ssd) return;
    const langs = missingLangs(c0);
    const look = await this.d.ssd(r0.ssd ?? null).catch(() => null);
    if (!look?.here || !sameVolumeId(look.uuid, c0.ssd)) return;
    if (this.d.held()) return;
    // Re-read (rule 3), and the try saved before it begins (rule 1).
    const r = this.record();
    const c = r.copies.find((x) => x.id === id);
    if (!c || !this.insideDue(r, c)) return;
    const tries = (c.inside?.tries ?? 0) + 1;
    const startedAt = this.now();
    c.inside = { tries, at: startedAt };
    this.save(r);
    const got: Partial<Record<SubLang, InsideOne>> = await withLimit(this.d.inside!(c0.meta.file, langs, id), INSIDE_ALL_LIMIT_MS, 'the subtitle engine').catch(
      (err) => Object.fromEntries(langs.map((l) => [l, { ok: false, why: 'extract_failed', detail: err instanceof Error ? err.message : String(err), again: true }])),
    );
    const f = copyFiles(look.root, id);
    const written: CopySub[] = [];
    let writeFailed = false;
    for (const l of langs) {
      const g = got[l];
      if (!g?.ok) continue;
      // The fast disk still at its place right before the write; a file is never made in a folder that is not there.
      if (!this.d.ssdQuick(look).connected) {
        writeFailed = true;
        break;
      }
      try {
        await withLimit(this.d.files.write(`${f.sub(l)}.part`, g.text), 30_000, 'the fast disk');
        await withLimit(this.d.files.rename(`${f.sub(l)}.part`, f.sub(l)), 30_000, 'the fast disk');
        written.push({ lang: l, name: `${id}.${l}.srt`, inside: true, v: `i${crypto.createHash('sha1').update(g.text).digest('hex').slice(0, 12)}`, at: this.now() });
      } catch {
        writeFailed = true;
        await this.d.files.remove(`${f.sub(l)}.part`).catch(() => {});
      }
    }
    // Re-read (rule 3): deleted or made anew meanwhile, what was written is not this copy's any more.
    const r2 = this.record();
    const c2 = r2.copies.find((x) => x.id === id);
    if (!c2 || c2.phase !== 'prepared' || c2.deletedAt || !sameVolumeId(c2.ssd ?? null, look.uuid) || c2.inside?.at !== startedAt) {
      for (const s of written) await this.d.files.remove(f.sub(s.lang)).catch(() => {});
      return;
    }
    // A file beside the library file that came meanwhile (the look again) is kept: it is the owner's.
    const add = written.filter((s) => !(c2.subs ?? []).some((x) => x.lang === s.lang));
    c2.subs = [...(c2.subs ?? []), ...add];
    const again = writeFailed || langs.some((l) => { const g = got[l]; return !!g && !g.ok && !!g.again; });
    const said = `${insideWords(got) || 'nothing came back'}${writeFailed ? '; the fast disk could not be written' : ''}`;
    const pictures = langs.filter((l) => { const g = got[l]; return !!g && !g.ok && g.why === 'pictures_only'; });
    c2.inside = { tries, at: startedAt, said, ...(pictures.length ? { pictures } : {}), ...(again && tries < INSIDE_TRIES ? { next: this.now() + INSIDE_AGAIN_MS } : { done: true as const }) };
    this.save(r2);
    this.d.log(`Offline copies: subtitles from inside the film of ${id}: ${said}`);
  }

  /**
   * The files beside the library file of each copy on the Mac, looked at again every half hour (a folder read, no
   * conversion): a Hebrew file downloaded or translated after the copy was made is listed with a new version, and the
   * phones take it; the film is never copied again for it. One beside the file is preferred to one taken out of the
   * video. A file that is gone is never taken off the list (a phone keeps what it has); a look that failed tells nothing.
   */
  private async lookSubsAgain() {
    const due = this.record()
      .copies.filter((c) => c.phase === 'prepared' && !c.deletedAt && c.meta && (c.subsLookAsked !== undefined || this.now() - (c.subsLookedAt ?? c.preparedAt ?? 0) >= SUBS_LOOK_EVERY_MS))
      // A look owed after a change through CineHarbor comes before the half-hour ones.
      .sort((a, b) => Number(b.subsLookAsked !== undefined) - Number(a.subsLookAsked !== undefined));
    for (const c0 of due.slice(0, SUBS_LOOK_PER_ROUND)) {
      if (!this.record().items.some((x) => x.copyId === c0.id && live(x))) {
        // No phone holds it: nothing to look for, and a look owed is let go (it must not stand first in line for ever).
        if (c0.subsLookAsked !== undefined) this.dropLookAsked(c0.id, c0.subsLookAsked);
        continue;
      }
      const found = await withLimit(this.d.subs(c0.meta!.file), 30_000, 'the library disk').catch(() => null);
      // Re-read (rule 3).
      const r = this.record();
      const c = r.copies.find((x) => x.id === c0.id);
      if (!c || c.phase !== 'prepared' || c.deletedAt) continue;
      c.subsLookedAt = this.now();
      // The look owed ends with the look that began after it was asked, whatever it found (a folder that could not
      // be read is read again at the half-hour look: nothing is tried every minute for ever, rule 7). A change told
      // while this one was reading (it may have read the old file) is looked at once more, at the next round.
      if (c.subsLookAsked === c0.subsLookAsked) c.subsLookAsked = undefined;
      const changed: string[] = [];
      for (const s of found ?? []) {
        const had = (c.subs ?? []).find((x) => x.lang === s.lang);
        const v = sideVersion(s);
        if (had && !had.inside && had.name === s.name && had.v === v) continue;
        // Listed before versions existed: the same file, given its version quietly (nothing new for the page).
        const quiet = had && !had.inside && had.name === s.name && !had.v;
        c.subs = [...(c.subs ?? []).filter((x) => x.lang !== s.lang), quiet ? { ...had, v } : sideSub(s, this.now())];
        if (!quiet) changed.push(s.lang);
      }
      this.save(r);
      if (changed.length) this.d.log(`Offline copies: new subtitles beside the film of ${c.id} (${changed.join(', ')}): the phones take them`);
    }
  }

  private dropLookAsked(id: string, asked: number) {
    const r = this.record();
    const c = r.copies.find((x) => x.id === id);
    if (!c || c.subsLookAsked !== asked) return;
    c.subsLookAsked = undefined;
    this.save(r);
  }

  /**
   * A subtitle file in `folder` (on the Mac) was just changed through CineHarbor: re-timed to the sound, moved by a
   * step, downloaded, translated, deleted. The copies whose library file is right in that folder are owed a look at
   * their subtitle files now (the owner, 9 December 2026: a Hebrew file re-timed on the Mac must reach the copy on the
   * phone soon, not at the next half-hour look). Only a folder read, at the next round (begun here, in the background);
   * no film is converted or copied for it, and the phones are told through their list as for any new version. How many
   * copies were marked.
   */
  subsChangedIn(folder: string): number {
    const same = (a: string) => a.normalize('NFC').replace(/\/+$/, '');
    const r = this.record();
    const at = this.now();
    let n = 0;
    for (const c of r.copies) {
      if (c.deletedAt || !c.meta || same(path.dirname(c.meta.file)) !== same(folder)) continue;
      if (!r.items.some((x) => x.copyId === c.id && live(x))) continue;
      c.subsLookAsked = Math.max(at, (c.subsLookAsked ?? 0) + 1);
      n++;
    }
    if (!n) return 0;
    this.save(r);
    void this.round().catch(() => {});
    return n;
  }

  /** The fast disk of a preparation is not there now (its folder not mounted, or the look by its id says away). */
  private async ssdGone(was: { uuid: string; root: string }): Promise<boolean> {
    if (!this.d.ssdQuick(was).connected) return true;
    const now = await this.d.ssd({ uuid: was.uuid, root: was.root }).catch(() => null);
    // Not found out: as Plex's failure (the folder is mounted); a wait that never ends is worse than a try spent.
    return !!now && (!now.here || !sameVolumeId(now.uuid, was.uuid) || now.root !== was.root);
  }

  private async prepare(id: string): Promise<void> {
    const c0 = this.record().copies.find((x) => x.id === id);
    if (!c0?.meta) return;
    const look = await this.d.ssd(this.record().ssd ?? null).catch(() => null);
    // Could not find out: as away (rule 5). Never another disk.
    if (!look || !look.here) return this.setHeld(look && !look.uuid ? 'no_ssd' : 'ssd_missing');
    if (look.freeBytes - estimate(c0) < SSD_STOP_BYTES) return this.setHeld('ssd_full');
    const st = await withLimit(this.d.stat(c0.meta.file), 30_000, 'the library disk').catch(() => undefined);
    if (st === undefined) return; // the library disk did not answer: next round
    const subs = st ? (await withLimit(this.d.subs(c0.meta.file), 30_000, 'the library disk').catch(() => [] as SideSub[])).map((s) => sideSub(s, this.now())) : [];
    // Re-read after the waits (rule 3).
    const r = this.record();
    const c = r.copies.find((x) => x.id === id);
    if (!c || c.phase !== 'waiting' || !r.items.some((x) => x.copyId === id && live(x))) return;
    if (st === null) {
      Object.assign(c, { phase: 'failed', why: 'source_gone' });
      return this.save(r);
    }
    const held = this.d.held();
    if (held) return this.setHeld(held);
    const startedAt = this.now();
    // Saved before Plex is asked (rule 1).
    Object.assign(c, { phase: 'preparing', startedAt, progress: 0, tries: c.tries + 1, ssd: look.uuid, source: st, subs, why: undefined, notBefore: undefined, inside: undefined, reading: undefined, subsLookedAt: undefined, subLeftOut: undefined });
    r.ssd = { uuid: look.uuid, root: look.root };
    r.held = undefined;
    this.save(r);
    const f = copyFiles(look.root, id);
    const session = sessionOf(id, startedAt);
    let end: End = 'done';
    let asked = false;
    try {
      try {
        await withLimit(this.d.files.mkdir(f.dir), 30_000, 'the fast disk');
        await this.d.files.remove(f.part);
      } catch {
        end = 'disk';
      }
      // Plex burns the subtitle it would use for the owner (his choice while watching) into the conversion whatever the
      // request says (5 Dec 2026): set to none for this conversion, his choice saved first and put back after it (F19).
      if (end === 'done') end = await this.leaveSubOut(id);
      if (end === 'done') {
        asked = true;
        const start = probePath(c.ratingKey, session, this.d.version);
        const master = await this.d.text(start, session, PLAYLIST_LIMIT_MS).catch(() => null);
        const variant = master === null ? null : firstPlaylist(master, start);
        const list = variant === null ? null : await this.d.text(variant, session, PLAYLIST_LIMIT_MS).catch(() => null);
        const all = list === null || variant === null ? [] : pieces(list, variant);
        const total = all.reduce((a, p) => a + p.sec, 0);
        if (!all.length) end = 'plex_refused';
        let done = 0;
        let savedAt = this.now();
        for (const p of all) {
          if (end !== 'done') break;
          if (this.now() - startedAt > PREPARE_LIMIT_MS) end = 'too_long';
          else {
            const h = this.d.held();
            const still = this.record().items.some((x) => x.copyId === id && live(x));
            if (h) end = h;
            else if (!still) end = 'dropped';
          }
          if (end !== 'done') break;
          const got = await this.d.piece(p.path, session, PIECE_LIMIT_MS, f.part).then(
            () => true,
            () => false,
          );
          if (!got) {
            // The fast disk gone in the middle (the piece could not be written): a wait for the disk, not a try of
            // Plex's. Its volume id is asked only when its folder still looks mounted.
            end = (await this.ssdGone(look)) ? 'disk' : 'plex_failed';
            break;
          }
          done += p.sec;
          if (this.now() - savedAt >= 5_000) {
            savedAt = this.now();
            const rr = this.record();
            const cc = rr.copies.find((x) => x.id === id);
            if (cc?.phase === 'preparing') {
              cc.progress = total ? Math.min(0.99, done / total) : 0;
              this.save(rr);
            }
          }
        }
        if (end === 'done') {
          try {
            await this.d.files.rename(f.part, f.done);
          } catch {
            end = 'disk';
          }
        }
      }
    } finally {
      await this.d.stop(session).catch(() => {});
    }
    const size = end === 'done' ? await this.d.files.size(f.done).catch(() => null) : null;
    if (end !== 'done') await this.d.files.remove(f.part).catch(() => {});
    // Plex refused a conversion while it lists a subtitle file that is gone: its folder is scanned again, once, and the
    // copy is tried again after the wait (F18), its try given back (F19). Not a try of Plex's spent on a stale file.
    const rescanned = end === 'plex_refused' && asked ? await this.scanIfStale(id).catch(() => false) : false;
    // Re-read (rule 3).
    const r2 = this.record();
    const c2 = r2.copies.find((x) => x.id === id);
    if (!c2) return;
    if (end === 'done') Object.assign(c2, { phase: 'prepared', progress: 1, preparedAt: this.now(), sizeBytes: size ?? undefined });
    else if (end === 'too_long') Object.assign(c2, { phase: 'failed', progress: 0, why: 'too_long' });
    else if (rescanned) Object.assign(c2, { phase: 'waiting', progress: 0, tries: Math.max(0, c2.tries - 1), notBefore: this.now() + PLEX_AGAIN_MS });
    else if (end === 'plex_refused' || end === 'plex_failed') Object.assign(c2, c2.tries >= TRIES ? { phase: 'failed', progress: 0, why: end } : { phase: 'waiting', progress: 0, notBefore: this.now() + PLEX_AGAIN_MS * Math.max(1, c2.tries) });
    else {
      // Held, dropped, or the disk failed: not a try of Plex's.
      Object.assign(c2, { phase: 'waiting', progress: 0, tries: Math.max(0, c2.tries - 1) });
      if (end !== 'dropped') r2.held = { why: end === 'disk' ? 'ssd_missing' : end, since: this.now() };
    }
    this.save(r2);
    this.d.log(`Offline copies: a preparation ended (${end}) after ${Math.round((this.now() - startedAt) / 1000)} s`);
    // The conversion is over (stopped above): the owner's subtitle choice goes back now.
    await this.putBackAll().catch((err) => this.d.log(`Offline copies: Plex's subtitle choice was not put back yet (${err instanceof Error ? err.message : err})`));
  }

  /**
   * Plex's subtitle choice of the copy's title set to none for its conversion (F19). Plex uses the subtitle the owner
   * chose while watching (a file beside the film, or a track inside) for any conversion of the title, and burns it in
   * when it cannot send it apart: `subtitles=none` in the request did not stop it (5 Dec 2026, Plex 1.43.5), and no
   * way of asking for no subtitle in one request is known to hold. So, as Plex's own apps change it: his choice is
   * saved first (rule 1), set to none, and put back once the conversion ended (`putBackAll`, also after a restart).
   * Not known, or not taken: the conversion is not asked (it would carry his subtitle), as a refusal of Plex's.
   */
  private async leaveSubOut(id: string): Promise<End> {
    const ps = this.d.plexSubs;
    if (!ps) return 'done';
    const rk = this.record().copies.find((x) => x.id === id)?.ratingKey;
    if (!rk) return 'dropped';
    const got = await withLimit(ps.read(rk), PLEX_SEL_MS, 'Plex').catch(() => undefined);
    if (!got) {
      this.d.log(`Offline copies: Plex did not say which subtitle it would use for ${id}: not begun, it could be burned in`);
      return 'plex_refused';
    }
    if (got.selected === null) return 'done';
    // Re-read after the wait (rule 3).
    const held = this.d.held();
    if (held) return held;
    const r = this.record();
    const c = r.copies.find((x) => x.id === id);
    if (!c || c.phase !== 'preparing') return 'dropped';
    const list = r.subSel ?? [];
    const kept = list.find((x) => x.ratingKey === rk);
    // One still to be put back is the owner's choice; one there now besides none is a choice he made since: that one.
    // What the subtitle is (its language and flags), kept with it: once Plex no longer lists it, the same language (F20).
    const info = got.subs?.find((x) => x.id === got.selected);
    const about = info ? { lang: info.lang, code: info.code, forced: info.forced, hi: info.hi } : {};
    if (kept) Object.assign(kept, { part: got.part, was: got.selected, copyId: id, ...about });
    else list.push({ ratingKey: rk, part: got.part, was: got.selected, at: this.now(), copyId: id, ...about });
    r.subSel = list;
    this.save(r);
    // A file beside the film that Plex can no longer serve: Plex's list is behind (Bazarr or the Hebrew marks rewrote it).
    if (got.sidecars.includes(got.selected) && (await withLimit(ps.served(got.selected), PLEX_SEL_MS, 'Plex').catch(() => true)) === false) await this.readAgain(id);
    const ok = await withLimit(ps.select(got.part, 0), PLEX_SEL_MS, 'Plex').then(
      () => true,
      () => false,
    );
    if (!ok) {
      this.d.log(`Offline copies: Plex did not take "no subtitle" for ${id}: not begun, its subtitle would be burned in`);
      return 'plex_refused';
    }
    const r2 = this.record();
    const c2 = r2.copies.find((x) => x.id === id);
    if (c2) {
      c2.subLeftOut = this.now();
      this.save(r2);
    }
    this.d.log(`Offline copies: Plex's selected subtitle was left out of the copy ${id}; the owner's choice is put back after it`);
    return 'done';
  }

  /**
   * Asks Plex to read the copy's title again, once per copy (saved before it is asked, rule 1). Its folder scanned
   * again left the gone file listed (5 and 6 Dec 2026): only reading the item again drops it (F20).
   */
  private async readAgain(id: string): Promise<boolean> {
    const ps = this.d.plexSubs;
    if (!ps?.refresh) return false;
    const r = this.record();
    const c = r.copies.find((x) => x.id === id);
    if (!c || c.staleScan) return false;
    c.staleScan = this.now();
    c.staleRefresh = true;
    this.save(r);
    await withLimit(ps.refresh(c.ratingKey), PLEX_SEL_MS, 'Plex').catch((err) => this.d.log(`Offline copies: Plex did not take the ask to read the title again (${err instanceof Error ? err.message : err}); the subtitle choices' round asks again`));
    this.d.log(`Offline copies: Plex knew a subtitle file that is gone: Plex was asked to read the title again (${id})`);
    return true;
  }

  /**
   * After Plex refused a conversion: a subtitle file beside the film that Plex lists and can no longer serve (404) is
   * a list behind the folder (5 Dec 2026: the conversion failed on it). Plex not answering tells nothing (rule 6).
   */
  private async scanIfStale(id: string): Promise<boolean> {
    const ps = this.d.plexSubs;
    const c = this.record().copies.find((x) => x.id === id);
    if (!ps?.refresh || !c || c.staleScan) return false;
    const got = await withLimit(ps.read(c.ratingKey), PLEX_SEL_MS, 'Plex').catch(() => null);
    if (!got) return false;
    for (const s of got.sidecars) {
      if ((await withLimit(ps.served(s), PLEX_SEL_MS, 'Plex').catch(() => true)) === false) return this.readAgain(id);
    }
    return false;
  }

  /** Every subtitle choice of Plex's still to be put back (F19): after each conversion and at every round. One at a time. */
  private putBackAll(): Promise<void> {
    if (this.putFlight) return this.putFlight;
    this.putFlight = (async () => {
      for (const e of this.record().subSel ?? []) await this.putBack(e);
    })().finally(() => (this.putFlight = null));
    return this.putFlight;
  }

  /**
   * Puts the owner's subtitle choice back (rule 2: only what was ours). Never while that title is watched, or while a
   * conversion of it runs; not known (Plex silent) is not now (rule 6). A choice there now besides none is one he made
   * since: left. The part or the subtitle gone from Plex (a new file, a scan that dropped a file that is gone): nothing
   * to put back.
   */
  private async putBack(e: SubSel) {
    const ps = this.d.plexSubs;
    if (!ps) return;
    const busy = () => this.record().copies.some((c) => c.ratingKey === e.ratingKey && c.phase === 'preparing');
    if (busy()) return;
    if ((await withLimit(ps.watching(e.ratingKey), PLEX_SEL_MS, 'Plex').catch(() => null)) !== false) return;
    const got = await withLimit(ps.read(e.ratingKey), PLEX_SEL_MS, 'Plex').catch(() => undefined);
    if (got === undefined || busy()) return;
    const drop = (why: string) => {
      // Re-read (rule 3): only this entry, as it was read.
      const r = this.record();
      r.subSel = (r.subSel ?? []).filter((x) => !(x.ratingKey === e.ratingKey && x.at === e.at));
      this.save(r);
      this.d.log(`Offline copies: Plex's subtitle choice for the title of copy ${e.copyId}: ${why}`);
    };
    if (got === null) return drop('the title is gone from Plex, nothing to put back');
    if (got.part !== e.part) return drop('its file changed since, nothing to put back');
    if (got.selected === e.was) return drop('already as it was');
    if (got.selected !== null) return drop('the owner chose another since; left as he chose');
    // A stream whose file is gone is never put back (F20, 6 Dec 2026: Plex still listed it, and every play of the title
    // failed on it). Instead: the title read again, and the subtitle of the same language, where the choice is still
    // ours (none). Plex silent about the file tells nothing: asked at the next round (rule 6).
    const listed = got.streams.includes(e.was);
    const dead = listed && got.sidecars.includes(e.was) ? await withLimit(ps.served(e.was), PLEX_SEL_MS, 'Plex').then((x) => !x, () => null) : !listed;
    if (dead === null) return;
    if (dead) {
      if (!ps.mend || !e.lang) return drop(listed ? 'its file is gone; not put back' : 'the subtitle chosen is gone from Plex, nothing to put back');
      const how = await ps.mend(e.ratingKey, { part: e.part, dead: e.was, lang: e.lang, code: e.code ?? null, forced: !!e.forced, hi: !!e.hi, noneOurs: true }).catch(() => 'unknown' as Outcome);
      if (resolved(how)) return drop(`its file is gone; ${how === 'fixed' ? 'the subtitle of the same language was chosen instead' : how === 'cleared' ? 'no subtitle of that language is left, none chosen' : how === 'left' ? 'another is chosen now, kept' : 'the title changed, nothing to put back'}`);
      return;
    }
    const ok = await withLimit(ps.select(e.part, e.was), PLEX_SEL_MS, 'Plex').then(
      () => true,
      () => false,
    );
    if (ok) drop('put back');
  }
}

/**
 * The fast disk among the library disks: an extra library disk (not the main one) formatted apfs, small enough that new
 * titles are never put on it by themselves (placement.ts SMALL_BELOW), with no downloads, mounted with its own volume
 * id. Once found it is kept by its id, never by its name: back as "<name> 1" it is the same disk, and another volume
 * under its name is not it. `mountedId`: the volume id read at the disk's folder now (null: not mounted).
 */
export function chooseSsd(
  disks: { uuid: string; root: string; extra: boolean; downloads?: string; fsType: string | null; sizeBytes: number | null; mountedId: string | null; freeBytes: number | null }[],
  kept: { uuid: string; root: string } | null,
): SsdLook {
  if (kept) {
    const d = disks.find((x) => sameVolumeId(x.uuid, kept.uuid));
    if (d && sameVolumeId(d.mountedId, kept.uuid) && d.freeBytes != null) return { here: true, uuid: kept.uuid, root: d.root, freeBytes: d.freeBytes };
    return { here: false, uuid: kept.uuid, root: kept.root };
  }
  const d = disks.find((x) => x.extra && (!x.downloads || x.downloads === 'off') && (x.fsType ?? '').toLowerCase() === 'apfs' && x.sizeBytes != null && x.sizeBytes < SMALL_BELOW && sameVolumeId(x.mountedId, x.uuid) && x.freeBytes != null);
  return d ? { here: true, uuid: d.uuid, root: d.root, freeBytes: d.freeBytes! } : { here: false, uuid: null, root: null };
}

/** The bytes one answer of the file route sends: 32 MB at most from where the phone asks. Null: not a range we serve. */
export function rangeOf(header: string | undefined, size: number): { start: number; end: number } | null {
  if (size <= 0) return null;
  let start = 0;
  let end = size - 1;
  if (header) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
    if (!m) return null;
    start = Number(m[1]);
    if (m[2]) end = Math.min(end, Number(m[2]));
    if (start >= size || end < start) return null;
  }
  return { start, end: Math.min(end, start + PIECE_MAX - 1) };
}

/**
 * Plex's own Downloads, the second way: Plex is asked to make an "Optimized for Mobile" version of a title, so the
 * download in Plex's app is small and starts at once. The request is the one Plex's apps send (as python-plexapi's
 * `Video.optimize` sends it): an item of type 42 added to the server's background-processing list.
 */
export function optimizePath(o: { playlist: string; targetTag: string; sectionUuid: string; ratingKey: string; title: string }): string {
  const q = new URLSearchParams({
    'Item[type]': '42',
    'Item[title]': o.title,
    'Item[target]': '',
    'Item[targetTagID]': o.targetTag,
    'Item[locationID]': '-1',
    'Item[Location][uri]': `library://${o.sectionUuid}/item/${encodeURIComponent(`/library/metadata/${o.ratingKey}`)}`,
    'Item[Policy][scope]': 'all',
    'Item[Policy][value]': '0',
    'Item[Policy][unwatched]': '0',
  });
  return `/playlists/${encodeURIComponent(o.playlist)}/items?${q}`;
}

export type OptimizeAnswer = { ok: boolean; pass: boolean; why?: 'no_pass' | 'plex_not_connected' | 'plex_silent' | 'not_in_plex' | 'refused'; detail?: string };

/** The last asks of Plex's own Downloads, for the report (2 December 2026: "Plex did not take the request", and why was nowhere). */
export const PLEX_ASKS_KEY = 'offline.plexAsks';
export interface PlexAsk {
  at: number;
  ratingKey: string;
  ok: boolean;
  why?: string;
  detail?: string;
}
/** python-plexapi's placeholder list (`Video.optimize`): Plex takes the request there when it has no list of its own yet. */
const PLEX_OPTIMIZE_LIST = '1111';
/** Plex's target "Optimized for Mobile" (python-plexapi's id), when Plex lists no targets yet. */
const PLEX_MOBILE_TARGET = '1';

/**
 * Asks Plex for an Optimized for Mobile version. Plex Pass first (the server's own `myPlexSubscription`): without it
 * nothing is asked. `get` answers Plex's JSON (throws on no answer), `put` sends a request.
 */
export async function askOptimize(plex: { get: <T>(p: string) => Promise<T>; put: (p: string) => Promise<void> } | null, ratingKey: string): Promise<OptimizeAnswer> {
  if (!plex) return { ok: false, pass: false, why: 'plex_not_connected' };
  type MC<T> = { MediaContainer?: T };
  const root = await plex.get<MC<{ myPlexSubscription?: unknown }>>('/').catch(() => null);
  if (!root) return { ok: false, pass: false, why: 'plex_silent' };
  const pass = root.MediaContainer?.myPlexSubscription === true || root.MediaContainer?.myPlexSubscription === 1 || root.MediaContainer?.myPlexSubscription === '1';
  if (!pass) return { ok: false, pass: false, why: 'no_pass' };
  // Each step says what failed, with Plex's own answer, so a refusal can be followed in the report.
  let at = 'the title';
  const fail = (e: unknown): OptimizeAnswer => ({ ok: false, pass, why: 'refused', detail: `${at}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) });
  try {
    const meta = await plex.get<MC<{ librarySectionUUID?: string; Metadata?: { title?: string; grandparentTitle?: string; librarySectionID?: unknown }[] }>>(`/library/metadata/${encodeURIComponent(ratingKey)}`);
    const m = meta.MediaContainer?.Metadata?.[0];
    if (!m) return { ok: false, pass, why: 'not_in_plex' };
    let uuid = meta.MediaContainer?.librarySectionUUID;
    if (!uuid) {
      at = 'the library section';
      const secs = await plex.get<MC<{ Directory?: { key?: unknown; uuid?: string }[] }>>('/library/sections');
      uuid = secs.MediaContainer?.Directory?.find((s) => String(s.key) === String(m.librarySectionID))?.uuid;
    }
    if (!uuid) return fail('no library section id');
    // A Plex that never made a mobile version has no list of them and may list no target: python-plexapi sends the
    // request to a placeholder list with the mobile target's id, and Plex makes the list. Refusing here was the
    // "Plex did not take the request" of 2 December 2026 (most likely; the report now says which step).
    at = 'the list of mobile versions';
    const lists = await plex.get<MC<{ Metadata?: { ratingKey?: unknown }[] }>>('/playlists?type=42');
    const playlist = lists.MediaContainer?.Metadata?.[0]?.ratingKey ?? PLEX_OPTIMIZE_LIST;
    at = 'the targets';
    const tags = await plex.get<MC<{ Directory?: { id?: unknown; tag?: string }[] }>>('/library/tags?type=42');
    const tag = tags.MediaContainer?.Directory?.find((t) => (t.tag ?? '').toLowerCase() === 'optimized for mobile')?.id ?? PLEX_MOBILE_TARGET;
    const title = m.grandparentTitle ? `${m.grandparentTitle} - ${m.title ?? ''}` : (m.title ?? '');
    at = 'the request';
    await plex.put(optimizePath({ playlist: String(playlist), targetTag: String(tag), sectionUuid: uuid, ratingKey, title }));
    return { ok: true, pass };
  } catch (e) {
    return fail(e);
  }
}

/** The pass over the film found this language only as pictures (copies of before: its words say so). */
export function picturesOnly(c: Copy, lang: SubLang): boolean {
  if (!c.inside?.done) return false;
  return !!c.inside.pictures?.includes(lang) || new RegExp(`(^|; )${lang} pictures only(;|$)`).test(c.inside.said ?? '');
}
export const englishPictures = (c: Copy) => picturesOnly(c, 'en');

/**
 * Which pictures a copy's reading reads (F16), null for none: the English ones when the film has them and no English
 * subtitle is listed (read, then translated: it gives better Hebrew); else the Hebrew ones when the film has them and no
 * Hebrew subtitle is listed (the owner, 2 December 2026: a film with Hebrew only as pictures got nothing).
 */
export function readingLang(c: Copy): SubLang | null {
  const listed = (l: SubLang) => (c.subs ?? []).some((s) => s.lang === l);
  if (englishPictures(c)) return listed('en') ? null : 'en';
  return picturesOnly(c, 'he') && !listed('he') ? 'he' : null;
}

/**
 * What is still coming of each language the copy has no subtitle of, from the reading it asked (F16): Hebrew first.
 * The English file read, and a Hebrew one translated, are listed by the look beside the library file; until then the
 * English is said as read only through the report, the Hebrew as being translated.
 */
export function subsComing(c: Copy): SubComing[] {
  const rd = c.reading;
  if (!rd) return [];
  const missing = new Set(LANGS.filter((l) => !(c.subs ?? []).some((s) => s.lang === l)));
  const out: SubComing[] = [];
  const add = (lang: SubLang, state: SubComing['state'], why?: string) => void (missing.has(lang) && out.push({ lang, state, ...(why ? { why } : {}) }));
  if (rd.lang === 'he') {
    // The Hebrew pictures themselves are read: only the Hebrew is coming, and nothing is translated.
    const he = (state: SubComing['state'], why?: string) => void (missing.has('he') && out.push({ lang: 'he', state, ...(why ? { why } : {}), from: 'pictures' }));
    const n = rd.now;
    if (rd.askedAt === undefined) {
      if (rd.refused && rd.next === undefined && rd.refused !== 'hebrew_present') he('failed', rd.refused);
    } else if (n === null) he('failed', 'lost');
    else if (n?.phase === 'waiting' || n?.phase === 'working') he('reading');
    else if (n?.phase === 'failed') he('failed', n.reason ?? 'failed');
    return out;
  }
  if (rd.askedAt === undefined) {
    // A refusal is said; one that waits for another ask, or an English file there already, is not.
    if (rd.refused && rd.next === undefined && rd.refused !== 'english_present') for (const l of LANGS) add(l, 'failed', rd.refused);
    return out;
  }
  const n = rd.now;
  if (n === undefined) return out;
  if (n === null) for (const l of LANGS) add(l, 'failed', 'lost');
  else if (n.phase === 'waiting' || n.phase === 'working') for (const l of LANGS) add(l, 'reading');
  else if (n.phase === 'failed') for (const l of LANGS) add(l, 'failed', n.reason ?? 'failed');
  else if (n.handed === 'no_key') add('he', 'failed', 'no_key');
  else if (n.handed === 'asked' || n.handed === 'in_line') {
    if (n.translation === 'failed') add('he', 'failed', n.translationWhy ?? 'translation_failed');
    else if (n.translation === undefined || n.translation === 'running') add('he', 'translating');
  }
  return out;
}

/** The report's words of the reading asked for a copy (F16); never a title or a path. */
export function readingWords(c: Copy): string {
  const rd = c.reading;
  if (!rd) return '';
  const he = !(c.subs ?? []).some((s) => s.lang === 'he');
  if (rd.lang === 'he') {
    // The Hebrew pictures themselves (no English pictures to read and translate).
    if (rd.askedAt === undefined) return !rd.refused ? 'he: the reading being asked' : `he: not read (${rd.refused.replace(/_/g, ' ')})${rd.next !== undefined ? `, asked again at ${new Date(rd.next).toISOString()}` : ''}`;
    const n = rd.now;
    if (n === undefined) return 'he: reading asked';
    if (n === null) return 'he: the reading is no longer known';
    if (n.phase === 'failed') return `he: reading failed (${n.reason ?? '?'})`;
    if (n.phase !== 'read') return `he: being read from pictures${n.held ? ` (waits: ${n.held})` : ''}`;
    return n.handed === 'hebrew_read' ? 'he: read from pictures' : `he: read from pictures, not written beside the film (${(n.handed ?? '?').replace(/_/g, ' ')})`;
  }
  if (rd.askedAt === undefined) {
    if (!rd.refused) return 'en: the reading being asked';
    return `en: not read (${rd.refused.replace(/_/g, ' ')})${rd.next !== undefined ? `, asked again at ${new Date(rd.next).toISOString()}` : ''}`;
  }
  const n = rd.now;
  if (n === undefined) return 'en: reading asked';
  if (n === null) return 'en: the reading is no longer known';
  if (n.phase === 'failed') return `en: reading failed (${n.reason ?? '?'})`;
  if (n.phase !== 'read') return `en: being read from pictures${n.held ? ` (waits: ${n.held})` : ''}${he ? '; he: to be translated from the English read' : ''}`;
  const heWords =
    n.handed === 'no_key'
      ? 'he: not translated (no translation key)'
      : n.handed === 'asked' || n.handed === 'in_line'
        ? n.translation === 'done'
          ? 'he: translated from it'
          : n.translation === 'failed'
            ? `he: translation failed (${n.translationWhy ?? '?'})`
            : n.translation === 'gone'
              ? 'he: its translation is no longer known'
              : 'he: being translated from it'
        : `he: not translated (${(n.handed ?? '?').replace(/_/g, ' ')})`;
  return `en: read from pictures; ${heWords}`;
}

/**
 * State now's line "Offline copies": how many wait, are prepared, are on phones, the room they take on the fast disk,
 * the copies whose picture subtitles are being read, and the measure's line of step 0. `!!` for a copy preparing for
 * over six hours (it ends itself at six), for copies listed on a fast disk that is not connected, and for a copy that
 * has followed its reading for over two days. No line before anything was asked or measured.
 */
export function offlineLine(rec: OfflineRecord | null, probe: ProbeRecord | null, now: number, mounted: (root: string) => boolean, phones: PhoneRuns | null = null): { machine: string; state: string; broken: string[]; detail?: string } | null {
  const has = rec && (rec.copies.length || rec.items.length || rec.subSel?.length);
  if (!has && !probe) return null;
  const broken: string[] = [];
  let state = 'nothing asked';
  if (rec && has) {
    const by = (p: CopyPhase) => rec.copies.filter((c) => c.phase === p && !c.deletedAt);
    const prepared = by('prepared');
    const onPhones = rec.items.filter((x) => live(x) && x.onDeviceAt).length;
    const gb = prepared.reduce((a, c) => a + (c.sizeBytes ?? 0), 0) / 1e9;
    const held = rec.held ? ` · waiting: ${rec.held.why.replace(/_/g, ' ')} since ${new Date(rec.held.since).toISOString()}` : '';
    // F16: copies whose reading of picture subtitles is still followed (asked, not over).
    const reading = prepared.filter((c) => c.reading?.askedAt !== undefined && !c.reading.over);
    const readingNote = reading.length ? ` · ${reading.length} reading picture subtitles` : '';
    // F19: Plex's subtitle choices set to none for a conversion and not put back yet.
    const sel = rec.subSel ?? [];
    const selNote = sel.length ? ` · ${sel.length} subtitle choice${sel.length === 1 ? '' : 's'} of Plex to put back` : '';
    state = `${by('waiting').length} waiting, ${by('preparing').length} preparing, ${prepared.length} ready, ${onPhones} on phones, ${by('failed').length} failed · ${gb.toFixed(1)} GB on the fast disk${readingNote}${selNote}${held}`;
    // Put back after the conversion, or at the next round nobody watches the title: a day is something that does not end.
    for (const e of sel) if (now - e.at > SUBSEL_LATE_MS) broken.push(`Plex's subtitle choice of a title was set to none for a copy ${Math.round((now - e.at) / 3_600_000)} h ago and is not put back (copy ${e.copyId})`);
    // The reading ends by itself within a day (it waits twelve hours at most, reads three hours at most): a copy that
    // follows one for two days follows something that is not ending.
    for (const c of reading) if (now - c.reading!.askedAt! > READING_FOLLOW_MS) broken.push(`a copy has followed the reading of its picture subtitles for over 2 days (${c.id})`);
    for (const c of by('preparing')) if (c.startedAt && now - c.startedAt > PREPARE_LIMIT_MS) broken.push(`a copy has been preparing for over 6 hours (${c.id})`);
    const onDisk = rec.copies.filter((c) => !c.deletedAt && (c.phase === 'prepared' || c.startedAt));
    if (onDisk.length && rec.ssd && !mounted(rec.ssd.root)) broken.push(`${onDisk.length} copies are listed on the fast disk, and the fast disk is not connected`);
    // A ready copy a phone on Wi-Fi keeps failing to take: the phone's own runs say it was on Wi-Fi and why it stopped.
    for (const [device, p] of Object.entries(phones ?? {})) {
      const last = lastRun(p.runs);
      if (!last || PHONE_RUN_OK.includes(last.end) || !['wifi', 'ethernet'].includes(last.net)) continue;
      const late = rec.items
        .filter((it) => it.deviceId === device && live(it) && !it.onDeviceAt)
        .map((it) => rec.copies.find((c) => c.id === it.copyId))
        .filter((c): c is Copy => !!c && c.phase === 'prepared' && !c.deletedAt && !!c.preparedAt && now - c.preparedAt > PHONE_LATE_MS);
      if (!late.length) continue;
      const oldest = Math.min(...late.map((c) => c.preparedAt!));
      broken.push(`${late.length} ready for ${Math.round((now - oldest) / 60_000)} min wait for phone ${device.slice(0, 6)}… on Wi-Fi, and its last copy try failed (${last.end} at ${new Date(last.at).toISOString()})`);
    }
  }
  return { machine: 'Offline copies', state, broken, ...(probe ? { detail: `the measure: ${probeLine(probe)}` } : {}) };
}

/**
 * The report's line for a copy's subtitles (the owner, 9 December 2026: one film's Hebrew ran a few seconds late on the
 * phone, and the report could not tell why): of each, whether it is a file beside the film or was taken out of the
 * film, its version, when it was listed, and for a file when it was written, set against the film's own file. A file
 * written before the film's file was made for another video; one taken out of the film has the film's own times.
 * Never a name.
 */
function subsLine(c: Copy): string | null {
  if (!c.subs?.length) return null;
  const t = (ms?: number) => (ms ? new Date(ms).toISOString() : 'not kept');
  const against = (m: number) => {
    if (!c.source?.mtimeMs) return '';
    const min = Math.round((m - c.source.mtimeMs) / 60_000);
    return ` (${Math.abs(min)} min ${min < 0 ? 'before' : 'after'} the film’s file)`;
  };
  const one = (x: CopySub) =>
    `${x.lang} ${x.inside ? 'taken out of the film' : `a file beside the film, written ${t(x.m)}${x.m ? against(x.m) : ''}`}, version ${x.v ?? 'none'}, listed ${t(x.at)}`;
  return `    its subtitles: ${c.subs.map(one).join(' · ')}`;
}

/** What a phone's item says of the subtitles it took (as Core kept it when it served them), against those listed now. */
function tookWords(i: DeviceItem, c: Copy | undefined): string {
  if (!c?.subs?.length) return '';
  const one = (x: CopySub) => {
    const got = i.subsGot?.[x.lang];
    return `${x.lang} ${got === undefined ? 'not known' : got === (x.v ?? '') ? 'the listed version' : `an older version (${got || 'none'})`}`;
  };
  return ` · subtitles this phone took: ${c.subs.map(one).join(', ')}`;
}

/** The report's section: every copy and every phone's item, with phases and times; never a title or a path. */
export function offlineSection(rec: OfflineRecord | null, phones: PhoneRuns | null = null, plexAsks: PlexAsk[] | null = null): string {
  const t = (ms?: number) => (ms ? new Date(ms).toISOString() : '-');
  const asks = (plexAsks ?? []).map((a) => `  ${t(a.at)} key ${a.ratingKey} ${a.ok ? 'taken' : (a.why ?? 'refused')}${a.detail ? ` (${a.detail})` : ''}`);
  const askLines = asks.length ? ["Plex's own downloads asked:", ...asks] : [];
  const runs = Object.entries(phones ?? {}).flatMap(([device, p]) => [
    `  phone ${device.slice(0, 6)}… (app ${p.app ?? '?'}, sent ${t(p.at)}):`,
    ...[...p.runs]
      .sort((a, b) => b.at - a.at)
      .map((r) => `    ${t(r.at)} ${r.trigger} · ${r.ms} ms · ${r.net} · ${r.via} · ${r.end} · copied ${r.copied} · ${r.steps.map((x) => `${x.step}${x.item ? ` ${x.item}` : ''} ${x.ok ? 'ok' : 'failed'}${x.status !== undefined ? ` ${x.status}` : ''}${x.ms !== undefined ? ` ${x.ms}ms` : ''}${x.error ? ` (${x.error})` : ''}`).join(', ')}`),
  ]);
  const runLines = runs.length ? ["the phones' copy tries (newest first):", ...runs] : [];
  const sel = (rec?.subSel ?? []).map((e) => `  key ${e.ratingKey} (copy ${e.copyId}): stream ${e.was} on part ${e.part}, set to none ${t(e.at)}`);
  const selLines = sel.length ? ["Plex's subtitle choices to put back (set to none for a conversion):", ...sel] : [];
  if (!rec || (!rec.copies.length && !rec.items.length)) return ['(nothing asked)', ...selLines, ...runLines, ...askLines].join('\n');
  const out = [
    `fast disk: ${rec.ssd ? 'known by its volume id' : 'not found yet'}; waiting: ${rec.held ? `${rec.held.why} since ${t(rec.held.since)}` : 'no'}`,
    'copies on the Mac:',
    ...rec.copies.flatMap((c) => [`  ${c.id} ${c.kind} ${c.phase}${c.why ? ` (${c.why})` : ''} · ${Math.round(c.progress * 100)}% · tries ${c.tries} · ${c.sizeBytes ? `${(c.sizeBytes / 1e9).toFixed(2)} GB` : 'no size'} · details ${c.meta ? 'read' : 'not read'} · subtitles ${(c.subs ?? []).map((x) => x.lang).join(',') || 'none'}${c.inside?.said ? ` (from inside the film: ${c.inside.said}${c.reading ? `; ${readingWords(c)}` : ''})` : ''} · asked ${t(c.askedAt)} · started ${t(c.startedAt)} · ready ${t(c.preparedAt)} · page ${c.page ? 'found' : c.meta?.kind === 'movie' ? (c.meta.tmdbId ? 'not in the library' : 'no ids from Plex') : c.meta?.show?.tvdbId || c.meta?.show?.tmdbId ? 'not in the library' : 'no ids from Plex'}${c.subLeftOut ? " · Plex's selected subtitle was left out of the copy" : ''}${c.staleScan ? ` · Plex knew a subtitle file that is gone: ${c.staleRefresh ? 'Plex was asked to read the title again' : 'its folder was scanned again'} ${t(c.staleScan)}` : ''}${c.deletedAt ? ` · deleted on the Mac ${t(c.deletedAt)}` : ''}`, ...[subsLine(c)].filter((x): x is string => !!x)]),
    'on the phones:',
    ...rec.items.map((i) => `  ${i.id} of copy ${i.copyId} · device ${i.deviceId.slice(0, 6)}… · asked ${t(i.askedAt)} · on the phone ${t(i.onDeviceAt)} · watched ${t(i.watchedAt)}${i.removedAt ? ` · deleted ${t(i.removedAt)}` : ''}${i.owed ? ` · owed to Plex: ${i.owed.watched ? 'watched' : `position ${i.owed.positionMs} ms`}` : ''}${tookWords(i, rec.copies.find((c) => c.id === i.copyId))}`),
    ...selLines,
    ...runLines,
    ...askLines,
  ];
  return out.join('\n');
}
