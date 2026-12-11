/**
 * The direction marks of every Hebrew subtitle file, as stored (docs/STATE-MACHINES.md 9.22): the mode the owner
 * chose, and the record of the whole pass that makes every file what the mode says. Plain helpers and the record;
 * the machine is in routes/submarks.ts, the rule and the one writer in engines/rtl.ts.
 */
import type { MarksWant } from './rtl.ts';

/** `wrap` (each Hebrew line marked) or `off` (no mark). Changed only by the owner, in Settings. */
export const MARKS_MODE_KEY = 'subtitles.marks.mode';
/** The record of the whole pass. */
export const MARKS_KEY = 'subtitles.marks';
/** A small note written once, before the first file of the first whole pass is written: when, the mode, how many files. */
export const MARKS_FIRST_KEY = 'subtitles.marks.first';
/**
 * What Core already judged, so that a later pass only looks at a file's size and time and reads it again only when
 * one of them changed: by the file's path as the engines see it → `[size, time, mode, what]`. Bounded; never shown.
 */
export const MARKS_FILES_KEY = 'subtitles.marks.files';
/** Folders a pass wrote in and Plex has not been asked to scan yet (places on the Mac). Bounded; never shown. */
export const MARKS_SCANS_KEY = 'subtitles.marks.scans';
/**
 * The memory of punctuation moved in flipped files (engines/unflip.ts): one key a file text, `<this>.<sig>` → `{ moves,
 * at }`, where `sig` names the file's text lines as they were written. Found by the text, not the path, so a title
 * renamed, moved to another disk or re-timed still has its marks put back by "take it all out". Never shown.
 */
export const MARKS_FLIP_KEY = 'subtitles.marks.flip';
/** The rows of the engine's history a sweep already dealt with (hashes, the newest 600): a restart of Core does not walk the history again. */
export const MARKS_SWEPT_KEY = 'subtitles.marks.swept';

/**
 * A half of the subtitle engine's lists that names far fewer titles than its own engine holds with a file (`listed`
 * of `held`): its copy of the list is out of step with the library, and the half is not taken (rule 6).
 */
export interface ShortList {
  kind: 'films' | 'shows';
  listed: number;
  held: number;
}
/**
 * Fewer than nine in ten of the titles the engine holds, and more than five missing: the subtitle engine takes in new
 * titles within its own hour, so a few missing ones are a list a little behind, not one out of step.
 */
export const listedTooFew = (listed: number, held: number) => listed * 10 < held * 9 && held - listed > 5;
export const shortWords = (s: ShortList[]) => s.map((x) => `it lists ${x.listed} ${x.kind} of the ${x.held} ${x.kind === 'films' ? 'the films’' : 'the shows’'} engine holds with a file`).join('; ');

/**
 * The titles each engine holds that the subtitle engine lists: films with a file (`hasFile`), shows with at least one
 * episode file (`statistics.episodeFileCount`; a show the answer says nothing of counts). An answer that is not a list
 * is null: it told nothing.
 */
export async function countTitles(films: Promise<unknown>, shows: Promise<unknown>): Promise<{ films: number | null; shows: number | null }> {
  const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object';
  const count = (p: Promise<unknown>, has: (x: Record<string, unknown>) => boolean) => p.then((x) => (Array.isArray(x) ? x.filter((t) => obj(t) && has(t)).length : null), () => null);
  const [f, s] = await Promise.all([
    count(films, (m) => m.hasFile !== false),
    count(shows, (t) => {
      const n = obj(t.statistics) ? t.statistics.episodeFileCount : undefined;
      return typeof n !== 'number' || n > 0;
    }),
  ]);
  return { films: f, shows: s };
}

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

/** The mode wanted. Nothing stored is `wrap`: the owner decided it for every file after his trial on the TV. */
export const readMarksMode = (store: Pick<Store, 'get'>): MarksWant => (store.get<string>(MARKS_MODE_KEY) === 'off' ? 'off' : 'wrap');

/**
 * What a pass did with the files it looked at. `changed` and `alreadyRight` are files that hold Hebrew lines and are
 * as the mode wants them now; `noHebrew`: a listed file with no Hebrew line in any cue (nothing to mark). `later`:
 * left for the next round (a timing act of the file is out, it changed in the last minute or under the read, or the
 * disk took too long). `diskAway`: the file's disk was not there. `outside`: the engine listed a path that is not in
 * the library (never read). `gone`: there when read, not when it was to be written. A file the engine lists that is
 * not on the disk is counted nowhere.
 */
export interface MarksCounts {
  changed: number;
  alreadyRight: number;
  noHebrew: number;
  skippedOdd: number;
  skippedNotUtf8: number;
  diskAway: number;
  failed: number;
  later: number;
  outside: number;
  gone: number;
  /** Listed by the engine and not on the disk: left alone; counted so that a whole pass's counts add up to its list. */
  missing: number;
  /**
   * Not a file's end, a count beside them (`FLIP_COUNTS`): of the files written, how many had their end punctuation
   * moved (`flipped`: a flipped file set right with `wrap`, put back as it was with `off`), and how many lines (`moved`).
   */
  flipped: number;
  moved: number;
  /** Also beside the ends: of the files written, how many were converted to UTF-8 from an older encoding (their originals kept beside them). */
  converted: number;
}
/** The counts that are not one end of a file: left out when the ends are added up against the list. */
export const FLIP_COUNTS = ['flipped', 'moved', 'converted'] as const;
export const noCounts = (): MarksCounts => ({ changed: 0, alreadyRight: 0, noHebrew: 0, skippedOdd: 0, skippedNotUtf8: 0, diskAway: 0, failed: 0, later: 0, outside: 0, gone: 0, missing: 0, flipped: 0, moved: 0, converted: 0 });

/**
 * What brought a file to be tidied: a whole `pass`; a `writer` (a download, a translation's end, a timing act, a delete
 * through CineHarbor); the `sweep` of what the engine did by itself; the owner opening a title's subtitles `window`;
 * Organize's hand-over (`organize`).
 */
export type MarksTrigger = 'pass' | 'writer' | 'sweep' | 'window' | 'organize';

/** Why the round writes nothing right now. */
/** `list`: the subtitle engine's list of files could not be read, or was not what a list looks like. */
/** `disk`: a library disk that is there did not answer in time (it sleeps, or hangs); the pass is tried again. */
export type MarksWait = 'viewing' | 'unknown' | 'stopped' | 'locked' | 'engines' | 'list' | 'disk';

export interface MarksRecord {
  /** The mode this pass runs for (the owner's choice is `subtitles.marks.mode`; a difference starts a pass anew). */
  mode: MarksWant;
  phase: 'idle' | 'running';
  /** Why the pass began: the first one after the update, the owner's switch, the daily net, a disk that came back. */
  why: 'first' | 'mode' | 'daily' | 'disk';
  /** The last file finished, by its path as the engines see it (the pass goes by path order); null before the first. */
  cursor: string | null;
  /** Which halves of the engine's lists were read when `cursor` was made (`f` films, `s` shows): a place belongs to its list. */
  halves?: string;
  /** When a pass that waits for a silent disk was last tried (every round at first, then every half hour). */
  diskTriedAt?: number;
  started: number;
  /** When the pass last finished a folder (State now: a pass that does not move). */
  movedAt: number;
  /** How many files the pass is about (the engine's list, read when it began or carried on); null before it was read. */
  total: number | null;
  done: number;
  counts: MarksCounts;
  /** Set while the round may not write, renewed at every round that finds it so; cleared when it writes again. */
  waiting?: { why: MarksWait; since: number; seenAt: number; short?: ShortList[] };
  /** The last pass that reached the end of the list. */
  /** `titles`: how many films and shows the engine's lists held; `before`: how many files the whole pass before this one listed. */
  /**
   * `films`, `shows`: how many titles of each the lists held. `byName`: files taken by their Hebrew NAME because the
   * lists gave no file the Hebrew language code (the engine names the language otherwise).
   */
  lastWhole?: { at: number; mode: MarksWant; total: number; counts: MarksCounts; titles?: number; films?: number; shows?: number; before?: number; byName?: number };
  /** Folders of a pass that no Plex library covers (or no Plex is connected): dropped from the line of scans, nobody to tell. */
  scansDropped?: { n: number; at: number };
  /** Set before the first write of a stretch of folders and cleared when the stretch is saved: a restart in between asks Plex to scan the folders after `cursor` again. */
  dirty?: boolean;
  /** The folder passes and the sweep met paths that are not in the library: how many since, and when last. */
  outsideSeen?: { n: number; at: number };
  /** Folders (as the engines see them) whose tidy was held, tried again by the round; 200 at most, dropped after 7 days. */
  owed: { kind: 'movie' | 'tv'; folder: string; at: number; why?: MarksTrigger }[];
  /** How many files each trigger marked (or cleared) since this record began: which way new files really get their marks. */
  marked?: Partial<Record<MarksTrigger, number>>;
  /** The same, by the hour (UTC, `2026-11-17T17`) and trigger, newest first: the last 48 entries. */
  markedHours?: [string, MarksTrigger, number][];
  /** Up to five folders that were away in the last whole pass: one of them there again starts a pass. */
  awayFolders?: string[];
  /**
   * Punctuation moved by every trigger since this record began (whole passes and folder passes): files and lines set
   * right with the marks on (`files`, `lines`), and put back as they were with the marks off (`backFiles`, `backLines`).
   */
  moves?: { files: number; lines: number; backFiles: number; backLines: number };
  /** Files converted to UTF-8 from an older encoding by every trigger since this record began (their originals kept beside them). */
  converted?: number;
  /** The last five files a pass wrote or found right (paths as the engines see them), for the report's counts. */
  touched: string[];
}

// A record of the version before had fewer counts: the missing ones read as 0.
const asCounts = (c: unknown): MarksCounts | null => (c && typeof c === 'object' && typeof (c as MarksCounts).changed === 'number' ? { ...noCounts(), ...(c as MarksCounts) } : null);

/** The stored record, or null (also when what is stored is not a record). */
export function readMarks(store: Pick<Store, 'get'>): MarksRecord | null {
  const r = store.get<MarksRecord>(MARKS_KEY);
  if (!r || typeof r !== 'object' || (r.mode !== 'wrap' && r.mode !== 'off') || (r.phase !== 'idle' && r.phase !== 'running') || typeof r.started !== 'number' || !asCounts(r.counts)) return null;
  return {
    ...r,
    counts: asCounts(r.counts)!,
    cursor: typeof r.cursor === 'string' ? r.cursor : null,
    movedAt: typeof r.movedAt === 'number' ? r.movedAt : r.started,
    total: typeof r.total === 'number' ? r.total : null,
    done: typeof r.done === 'number' ? r.done : 0,
    lastWhole: r.lastWhole && asCounts(r.lastWhole.counts) ? { ...r.lastWhole, counts: asCounts(r.lastWhole.counts)! } : undefined,
    owed: Array.isArray(r.owed) ? r.owed.filter((o) => o && typeof o.folder === 'string') : [],
    awayFolders: Array.isArray(r.awayFolders) ? r.awayFolders.filter((f) => typeof f === 'string') : undefined,
    touched: Array.isArray(r.touched) ? r.touched.filter((p) => typeof p === 'string') : [],
  };
}

/** A waiting note older than this was not renewed by a round: nothing is holding the pass any more, as far as anyone knows. */
export const WAIT_FRESH_MS = 15 * 60_000;
/** A pass that has not finished a folder for this long, with nothing holding it, is said in State now. */
export const PASS_STUCK_MS = 24 * 3600_000;
/** A wait for a viewing, for Plex's answer or for the engines that is older than this is said in State now. */
export const WAIT_LONG_MS = 3 * 24 * 3600_000;
/** The engine's list not read for this long is said in State now. */
export const LIST_LONG_MS = 2 * 3600_000;
/** With nothing running, a last whole pass older than this means the daily pass did not come. */
export const DAILY_MISSED_MS = 3 * 24 * 3600_000;
/** No record this long after Core started with the engines ready: the round never ran. */
export const NO_RECORD_MS = 15 * 60_000;
/** A library disk that has not answered for this long is said in State now. */
export const DISK_LONG_MS = 6 * 3600_000;
