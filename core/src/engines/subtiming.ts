/**
 * The timing of a subtitle file (routes/subtiming.ts): how far CineHarbor moved each file from where it began, kept
 * in the state store by a hash of the file's path (no path is kept), with the intent of every move saved before it is
 * asked of the subtitle engine. Plain helpers and the record; the machine is in the routes.
 */

export const TIMING_KEY = 'subtitles.timing';
/** The last moves and re-times, for the report (no path, no title). */
export const TIMING_LOG_KEY = 'subtitles.timing.log';

/** A move asked of the engine and not ended yet: `step` (a shift inside one request) or `retime` (a queued job). */
export interface TimingAct {
  kind: 'step' | 'retime';
  /** When it was asked (a re-time: when it was asked last), and from when its time counts (moved on while it may not run). */
  at: number;
  waitFrom?: number;
  by: 'hand' | 'auto';
  /** A step: the total it makes, and the difference it asks of the engine. */
  target?: number;
  delta?: number;
  /**
   * A re-time: the farthest it may move (seconds), the job numbers listed right before it was asked, and what the
   * title's history held of this file's re-times right before it was asked (the engine numbers no entry it sends).
   */
  maxOffset?: number;
  jobsBefore?: number[];
  histBefore?: HistNote;
  /** The file's listed size changed under the running job with no new entry of it: another file was put in its place. */
  replaced?: boolean;
  /** A file the engine does not list: what a look seemed to say of it (away, or changed with no result), and when first (concluded only by a later look that says the same). */
  doubt?: { what: 'away' | 'changed'; at: number };
  /** The engine's job once seen, how far it is, when it was first missed from a list that was read, how many times it was asked. */
  jobId?: number | null;
  progress?: number | null;
  goneAt?: number;
  asks?: number;
}

/** What the title's history held of one file's re-times (action 5): how many, and the newest one's time and text. */
export interface HistNote {
  n: number;
  at: string | null;
  text: string | null;
}

/**
 * How the last move ended (what the window says until the next one). `unknown`: a re-time that ended with a result that
 * cannot be counted (another speed, a text not understood), or a step with no answer; `gone`: the file changed during
 * the re-time (replaced, or no longer listed); `gaveUp`: Core stopped following the re-time (lost twice, not seen ended
 * within 30 minutes, or its record cleared): whether the file moved is not known.
 */
export interface TimingEnd {
  what: 'moved' | 'retimed' | 'same' | 'noResult' | 'unknown' | 'refused' | 'gone' | 'gaveUp';
  /** A re-time: how far it moved, in ms (negative is earlier). */
  ms?: number;
  at: number;
  by: 'hand' | 'auto';
}

export interface TimingEntry {
  kind: 'movie' | 'episode';
  id: number;
  /** The file's language as the engine lists it. */
  lang: string;
  /** The total applied, in ms, from `origin` (negative is earlier). */
  total: number;
  /**
   * False when it is not known how far the file stands from where it began (a move cut by a restart, a re-time that
   * changed the speed, an answer that never came): `total` then counts from where the file stood at that moment.
   */
  known: boolean;
  /** Why it is not known: a restart of CineHarbor, a re-time's result that cannot be counted, no answer from the engine, the file changed during a re-time, a re-time given up. */
  why?: 'restart' | 'retime' | 'no_answer' | 'gone' | 'gaveup';
  /** When the count began: a request names it, so that a tap made before the count began again moves nothing. */
  origin: number;
  /** The size the engine listed after the last act; `adopt`: the next size listed is taken as it is (after a cut move). */
  size: number | null;
  adopt?: boolean;
  /**
   * Sizes CineHarbor itself gave the file since `size` was listed, oldest first (the tidy of a Hebrew file's direction
   * marks: the same cues at the same times). A file listed with one of them is the same file, not another one.
   */
  also?: number[];
  /** A file beside the video that the engine does not list (found in the folder by Core): nothing the engine replaces. */
  beside?: true;
  act?: TimingAct;
  last?: TimingEnd;
}

export type TimingRecord = Record<string, TimingEntry>;
type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

export function readTiming(state: Store): TimingRecord {
  const all = state.get<TimingRecord>(TIMING_KEY) ?? {};
  const out: TimingRecord = {};
  for (const [k, e] of Object.entries(all)) if (e && typeof e === 'object') out[k] = e;
  return out;
}

/** One read-change-write of one entry, nothing awaited in the middle. `change` returns the new one, null to drop it, undefined to leave it. */
export function changeTiming(state: Store, key: string, change: (e: TimingEntry | null) => TimingEntry | null | undefined) {
  const all = readTiming(state);
  const next = change(all[key] ?? null);
  if (next === undefined) return all[key] ?? null;
  if (next === null) delete all[key];
  else all[key] = next;
  state.set(TIMING_KEY, all);
  return next;
}

/** A file's name in the record: a hash of its path (the same as the translations' record names a source file). */
export function fileKey(path: string) {
  let h = 0x811c9dc5;
  for (const ch of path) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return `file:${h.toString(16)}`;
}

/**
 * Only a file whose extension is `.srt`, in small letters, can be moved by the engine: it checks
 * `os.path.splitext(path)[1] != '.srt'` (api/subtitles/subtitles.py), and splitext ignores the dots a name begins with.
 */
export const isSrt = (path: string | null | undefined) => {
  const name = (path ?? '').replace(/^.*\//, '').replace(/^\.+/, '');
  return name.length > 4 && name.endsWith('.srt');
};

/**
 * The engine's `parsed_timestamp` of a history entry (`strftime('%x %X')`, the C locale: "11/13/26 06:28:00") as a
 * number that orders in time; null for any other form (then only the count of entries tells a new one).
 */
export function histTime(text: string | null | undefined): number | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text ?? '');
  if (!m) return null;
  const [, mo, d, y, h, mi, se] = m.map(Number);
  return ((((y * 100 + mo) * 100 + d) * 100 + h) * 100 + mi) * 100 + se;
}

/**
 * The engine's history line of a re-time: "<Language> subtitles synchronization ended with an offset of X seconds and a
 * framerate scale factor of Y." X in seconds, Y the speed. Null for any other text (nothing is concluded from it).
 */
export function parseRetime(text: string | null | undefined): { x: number; y: number } | null {
  const m = /synchronization ended with an offset of (-?\d+(?:\.\d+)?(?:e-?\d+)?) seconds and a framerate scale factor of (-?\d+(?:\.\d+)?)\./i.exec(text ?? '');
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/** A re-time moved less than this: "already in time". */
export const SAME_UNDER_MS = 100;

export interface TimingLogLine {
  at: number;
  how: 'step' | 'retime';
  by: 'hand' | 'auto';
  ms: number | null;
  end: TimingEnd['what'];
}

/** The last ten moves and re-times (newest first). A write that fails is said by the caller; this never throws past it. */
export function logTiming(state: Store, line: TimingLogLine) {
  const was = state.get<TimingLogLine[]>(TIMING_LOG_KEY) ?? [];
  state.set(TIMING_LOG_KEY, [line, ...was].slice(0, 10));
}
