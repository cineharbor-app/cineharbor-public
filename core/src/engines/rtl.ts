/**
 * The direction marks of Hebrew subtitle files: ONE rule for what a file's text should be, and ONE writer.
 *
 * A TV's player lays every subtitle line out from left to right, so the full stop or the comma that ends a Hebrew
 * line is drawn at the wrong end. The owner's trial (docs/STATE-MACHINES.md 9.21) showed which way of writing a line
 * his players show rightly: each Hebrew text line wrapped by itself in U+202B … U+202C, with every older mark taken
 * out first (a right-to-left mark at the line's ends, which the rule of before used, did nothing on the TV). So the
 * rule of a Hebrew `.srt` is `wrap`; `off` is the same file with no direction mark at all. Both are the trial's own
 * ways A and D (`writeVariant`), so what was looked at on the TV is exactly what is written.
 *
 * Every write of a subtitle file by Core goes through `tidyFile`: a second writer with another rule would undo this
 * one at every round, and each would ask Plex to scan again.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { TRIAL_MAX_BYTES, decodeStrict, isTrialName, oddFile, tempNameOf, writeVariant } from './rtltrial.ts';
import { decodeOld, originalNameOf, type OldEncoding } from './subencoding.ts';
import { dashAfterEnd, decodeMoves, encodeMoves, endMarkAt, fileFlipped, strayFlip, textSig, undoFlip, unflipLine, type FlipOp } from './unflip.ts';

/** What the Hebrew subtitle files should carry: each Hebrew line wrapped in one pair of marks, or no mark at all. */
export type MarksWant = 'wrap' | 'off';

/**
 * The text of an `.srt` file as it should be for the wanted mode. Only the text lines of cues change: direction marks
 * are taken out of each, and with `wrap` a line that holds a Hebrew letter gets U+202B after its leading tags and
 * U+202C before its closing tags. Cue numbers, time lines, empty lines, a byte-order mark and every line end stay.
 * Applying it to its own result changes nothing, which is what lets every writer run it as often as it likes.
 */
/**
 * The number of the rule: raised whenever `markText` gives another text for any file. What was judged "right" under
 * one rule is not right under the next, and the memory of what was judged (routes/submarks.ts) is kept by this
 * number. A test holds the rule's output for a fixed sample against it: change the one without the other and it fails.
 */
export const MARKS_RULE = 4;

/**
 * The memory of the punctuation moved in ONE flipped file (engines/unflip.ts), by the whole text that was written:
 * `get` gives the moves when the file's text is exactly what was written then, `put` keeps them. The caller binds it
 * to the file (its path), so a right file with the same words elsewhere is never given another file's moves. It is
 * what lets "take it all out" put every moved mark back where the file had it. Not given: nothing is moved.
 */
export interface FlipMemory {
  get: (sig: string) => string | null;
  put: (sig: string, moves: string) => void;
}

/** The text lines of the cues of a file, their marks out, in the file's order: the lines the rule may change. */
export function cueLines(srt: string): string[] {
  const lines: string[] = [];
  writeVariant(srt, 'D', (clean) => (lines.push(clean), clean));
  return lines;
}

/**
 * What the rule makes of a file, with what a flipped file needs. With `wrap`, a flipped file's lines get their end
 * marks moved first (`moved` lines), and `keep` is what the memory must hold BEFORE the file is written. With `off`,
 * a file whose whole text is one the memory holds (exactly what was written) gets each moved mark put back (`moved`
 * lines), then no direction mark.
 * Without a memory the punctuation is not touched (rule 1 of 9.8 alone).
 */
export function planText(srt: string, want: MarksWant, flips?: Pick<FlipMemory, 'get'> | null): { text: string; hebrew: number; moved: number; keep?: { sig: string; moves: string } } {
  if (want === 'wrap') {
    const before = flips ? cueLines(srt) : [];
    const flipped = flips ? fileFlipped(before) : false;
    let at = 0;
    const moves: [number, FlipOp][] = [];
    // In a flipped file each line is set right; in a right file a line stored for left-to-right players by itself
    // (rule 4); in any file a dialogue dash after its sentence's end mark goes to the start (engines/unflip.ts). Only
    // with a memory: what cannot be undone is not done.
    const made = writeVariant(srt, 'A', flips ? (clean) => {
          const u = (flipped ? unflipLine(clean) : strayFlip(clean)) ?? dashAfterEnd(clean);
          if (u) moves.push([at, u.op]);
          at++;
          return u ? u.text : clean;
        } : undefined);
    const hebrew = made.counts.changed + made.counts.left;
    if (!moves.length) return { text: made.text, hebrew, moved: 0 };
    return { text: made.text, hebrew, moved: moves.length, keep: { sig: textSig(made.text), moves: encodeMoves(moves) } };
  }
  const kept = flips ? flips.get(textSig(srt)) : null;
  const moves = kept ? decodeMoves(kept) : null;
  let at = 0;
  let moved = 0;
  const made = writeVariant(srt, 'D', moves?.size ? (clean) => {
        const op = moves.get(at++);
        if (!op) return clean;
        const back = undoFlip(clean, op);
        if (back !== clean) moved++;
        return back;
      } : undefined);
  return { text: made.text, hebrew: made.counts.changed + made.counts.left, moved };
}

/** The text `planText` gives; the moves a flipped file needs kept go to the memory (the writer keeps them before its write). */
export function markText(srt: string, want: MarksWant, flips?: FlipMemory | null): string {
  const made = planText(srt, want, flips);
  if (made.keep) flips!.put(made.keep.sig, made.keep.moves);
  return made.text;
}

/**
 * How one file's tidy ended. `changed`: written (with its size before and after). `right`: already as wanted, not
 * written. `odd`: an unusual file, left alone (over 5 MB, a line of more than 2,000 characters, more than 20,000
 * cues, line ends of a carriage return alone, not a plain file, a name too long for the temporary file or the kept
 * original). `notUtf8`: an encoding that cannot be told (one that can, Windows-1255 above all, is converted to UTF-8:
 * `changed` with `converted`), never guessed and never written. `away`: the folder's disk is not there, or that cannot be told.
 * `outside`: the file's place is not in the library (the guard, engines/subplace.ts): not even looked at. `missing`:
 * no such file. `gone`: it was there when read and not when it was to be written. `trial`: a file of the punctuation
 * trial, written on purpose another way. `recent`: changed within the last minute: whoever writes it may not be done.
 * `busy`: somebody else changed the file between the read and the write, or a temporary file of a write that may
 * still be going on stands beside it. `held`: the caller said "not now" right before the write. `failed`: it could
 * not be read or written.
 */
export type TidyEnd = 'changed' | 'right' | 'odd' | 'notUtf8' | 'away' | 'outside' | 'missing' | 'gone' | 'trial' | 'recent' | 'busy' | 'held' | 'failed';
export interface TidyResult {
  end: TidyEnd;
  /** `busy` because the tidy's time limit passed (a disk that does not answer), not because of the file. */
  late?: boolean;
  from?: number;
  to?: number;
  /** How many text lines of cues hold a Hebrew letter (known once the file was read): a file with none has nothing to mark. */
  hebrew?: number;
  /** The file as it stands after a `changed` or a `right`: for whoever remembers what was already judged. */
  size?: number;
  mtimeMs?: number;
  /** Lines whose end punctuation this write moved: to the end (a flipped file, `wrap`), or back where it was (`off`). */
  moved?: number;
  /** The older encoding this write converted the file from (to UTF-8); its original bytes are kept beside it. */
  converted?: OldEncoding;
}
export interface TidyParts {
  /** Whether the folder's disk is there: only `true` lets the file be read or written. */
  there: () => boolean | null;
  /** The guard: the file's place is in the library (engines/subplace.ts). Not given: the caller has asked already. */
  ours?: () => boolean;
  /** Asked right before the write: false leaves the file as it is (`held`). */
  go?: () => boolean;
  /** The memory of moved punctuation; not given, no punctuation is moved (engines/unflip.ts). */
  flips?: FlipMemory | null;
  /**
   * Called once the file is known to need writing, right before it, with its size now and the size to come: for an
   * intent that must be saved first (the scan owed to Plex, the size told to the timing machine).
   */
  beforeWrite?: (from: number, to: number) => void;
  /** The write that `beforeWrite` announced did not happen: what was noted for it is taken back. */
  writeFailed?: (from: number, to: number) => void;
  /**
   * Whoever wrote the file is known to be done with it (a translation the engine says ended, with its whole file
   * listed): the minute's wait for a writer that may not be done (`recent`) is not needed. The look at the file's size
   * and time right before the rename still keeps a file somebody changes meanwhile (I7).
   */
  writerDone?: boolean;
  /** Called right before the rename, once nothing can stop it any more (for a caller with a time limit). */
  renaming?: () => void;
  /**
   * Called once the work has really ended, also after a `busy` answer (`tidyFileInTime`): what it announced is taken back
   * by then, and its temporary file gone. For a caller (a test) that must not guess how long a slow disk takes.
   */
  ended?: () => void;
  now?: () => number;
}

/** A file changed within this long is left for later: the subtitle engine writes some files in several steps. */
export const RECENT_MS = 60_000;
/** A temporary file of ours older than this was left by a write that Core did not finish: it is removed. */
export const TEMP_STALE_MS = 10 * 60_000;

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code ?? '';
const notThere = (err: unknown) => ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(codeOf(err));

/**
 * The one writer of a subtitle file: makes the file what `markText` says, or leaves it alone. Every read and write
 * waits on the disk without holding up the rest of Core (a library disk on USB sleeps, and wakes in seconds).
 *
 * - The file's place must be in the library (`ours`) and its disk there (`there` says `true`) before the file is
 *   looked at, and the disk is asked again right before the write: a path under a disk that dropped off is an empty
 *   folder on the Mac's own disk, and writing there is what brings the disk back under another name. No folder is
 *   ever made.
 * - A file already right is not written: its time does not change and nobody has a reason to scan it.
 * - A file changed within the last minute is left for later: whoever writes it may not be done.
 * - The new text goes to a temporary file in the same folder, made anew (never through a link, never over a file
 *   that is there), with the old file's permission bits and, where Core may, its owner; then the file is looked at
 *   again (another size or time: theirs stays), and the temporary file is renamed over the name. The file is the old
 *   one or the new one, never half of either. The rename gives the name a new file, so a download still being seeded
 *   that shares its bytes with this one (a hard link) keeps its own bytes.
 * - `go` is asked twice, with no wait: before the temporary file is made and again right before the rename.
 * - `beforeWrite` comes before the write and `writeFailed` after one that did not happen (rule 1: intent first).
 */
export async function tidyFile(file: string, want: MarksWant, parts: TidyParts): Promise<TidyResult> {
  if (isTrialName(path.basename(file))) return { end: 'trial' };
  if (parts.ours && !parts.ours()) return { end: 'outside' };
  if (parts.there() !== true) return { end: 'away' };
  const now = parts.now ?? Date.now;
  const tmp = tempNameOf(file);
  let was: fs.Stats;
  let bytes: Buffer;
  try {
    was = await fsp.lstat(file);
    // A link or a folder in the file's place, or a file no person or translator wrote: not ours to rewrite.
    if (!was.isFile() || was.size > TRIAL_MAX_BYTES || Buffer.byteLength(path.basename(tmp)) > 255) return { end: 'odd' };
    if (!parts.writerDone && Math.abs(now() - was.mtimeMs) < RECENT_MS) return { end: 'recent' };
    bytes = await fsp.readFile(file);
  } catch (err) {
    return { end: notThere(err) ? 'missing' : 'failed' };
  }
  // A file in an older encoding (Windows-1255 above all) is read as what it is, when that can be told, and written as
  // UTF-8; its original bytes are kept beside it first (`keepOriginal`). One that cannot be told stays as it is.
  let text = decodeStrict(bytes);
  let converted: OldEncoding | undefined;
  if (text == null) {
    const old = decodeOld(bytes);
    if (!old) return { end: 'notUtf8' };
    if (Buffer.byteLength(path.basename(originalNameOf(file, bytes))) > 255) return { end: 'odd' };
    text = old.text;
    converted = old.from;
  }
  if (oddFile(text)) return { end: 'odd' };
  let made: ReturnType<typeof planText>;
  try {
    made = planText(text, want, parts.flips);
  } catch {
    // The memory of moved punctuation could not be read: nothing is guessed, the file waits for a later round.
    return { end: 'failed' };
  }
  const hebrew = made.hebrew;
  if (made.text === text && !converted) return { end: 'right', hebrew, size: was.size, mtimeMs: was.mtimeMs };
  const out = Buffer.from(made.text, 'utf8');
  // A temporary file already there: one a write of ours left behind long ago is removed (a plain file only, by its
  // exact name); anything else — a newer one, a link, a folder — is somebody's, and the file waits.
  try {
    const left = await fsp.lstat(tmp);
    if (!left.isFile() || now() - left.mtimeMs < TEMP_STALE_MS) return { end: 'busy' };
    await fsp.unlink(tmp);
  } catch (err) {
    if (!notThere(err)) return { end: 'failed' };
  }
  if (parts.go && !parts.go()) return { end: 'held' };
  let announced = false;
  const back = (end: TidyEnd): TidyResult => {
    if (announced) parts.writeFailed?.(was.size, out.length);
    return { end };
  };
  // What "take it all out" needs to put the moved marks back is kept before the file is written (rule 1): a write
  // that then does not happen leaves a memory that fits no file's text, which costs nothing.
  if (made.keep)
    try {
      parts.flips!.put(made.keep.sig, made.keep.moves);
    } catch {
      return { end: 'failed' };
    }
  let madeTemp = false;
  try {
    parts.beforeWrite?.(was.size, out.length);
    announced = true;
    if (parts.there() !== true) return back('away');
    // The original of a converted file is kept, whole and on the disk, before anything of the file is replaced: a
    // file whose original could not be kept is not converted.
    if (converted && !(await keepOriginal(file, bytes, was))) return back('failed');
    // `wx`: the name must not exist, and a link planted under it is not followed.
    const handle = await fsp.open(tmp, 'wx', was.mode & 0o777);
    madeTemp = true;
    try {
      await handle.writeFile(out);
      // The mode asked for at the opening is cut by Core's own mask: set as the old file had it.
      await handle.chmod(was.mode & 0o777);
      const mine = await handle.stat();
      // The old file's owner, where Core may give it (it may when it runs as that owner already, or as root).
      if (mine.uid !== was.uid || mine.gid !== was.gid) await handle.chown(was.uid, was.gid).catch(() => {});
    } finally {
      await handle.close();
    }
    // Somebody else (the subtitle engine) put another file there meanwhile: theirs stays, and the next round reads it.
    // (Size and time only: some disk formats make up a file's number, and it must not make every write "busy".)
    const again = await fsp.lstat(file).catch((err) => (notThere(err) ? null : Promise.reject(err)));
    if (!again || again.size !== was.size || again.mtimeMs !== was.mtimeMs) {
      await fsp.rm(tmp, { force: true });
      return back(again ? 'busy' : 'gone');
    }
    // Asked once more, with no wait, right before the rename: writing the temporary file took time, and what the caller
    // reads anew (a stop, a viewing's limit, this tidy's own time limit) may have changed meanwhile.
    if (parts.there() !== true || (parts.go && !parts.go())) {
      const away = parts.there() !== true;
      await fsp.rm(tmp, { force: true });
      return back(away ? 'away' : 'held');
    }
    parts.renaming?.();
    await fsp.rename(tmp, file);
  } catch (err) {
    // The temporary file is ours only when this run made it.
    if (madeTemp) await fsp.rm(tmp, { force: true }).catch(() => {});
    return back(codeOf(err) === 'EEXIST' ? 'busy' : 'failed');
  }
  const after = await fsp.lstat(file).catch(() => null);
  return { end: 'changed', from: was.size, to: out.length, hebrew, size: after?.size, mtimeMs: after?.mtimeMs, ...(made.moved ? { moved: made.moved } : {}), ...(converted ? { converted } : {}) };
}

/**
 * The original bytes of a file about to be converted, kept beside it (`originalNameOf`) with its permission bits and,
 * where Core may, its owner. Already there with the same bytes: kept already. A plain file there with other bytes can
 * only be a copy a stop of Core cut short (the hash in the name is of these very bytes, and the file is replaced only
 * after its copy was whole): it is written again. Anything else in its place (a link, a folder) is not ours: false,
 * and the file is not converted. The copy is flushed to the disk before the answer, so a power cut after the file's
 * own rename still finds it.
 */
export async function keepOriginal(file: string, bytes: Buffer, was: fs.Stats): Promise<boolean> {
  const name = originalNameOf(file, bytes);
  try {
    const there = await fsp.lstat(name).catch((err) => (notThere(err) ? null : Promise.reject(err)));
    if (there) {
      if (!there.isFile()) return false;
      if (there.size === bytes.length && (await fsp.readFile(name)).equals(bytes)) return true;
      await fsp.unlink(name);
    }
    // `wx`: made anew, never through a link planted under the name.
    const handle = await fsp.open(name, 'wx', was.mode & 0o777);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(was.mode & 0o777);
      const mine = await handle.stat();
      if (mine.uid !== was.uid || mine.gid !== was.gid) await handle.chown(was.uid, was.gid).catch(() => {});
      await handle.sync();
    } finally {
      await handle.close();
    }
    return (await fsp.readFile(name)).equals(bytes);
  } catch {
    return false;
  }
}

/** A tidy that takes longer than this (a disk that does not wake) is left for later; it writes nothing after that. */
export const TIDY_LIMIT_MS = 10_000;
/**
 * `tidyFile` with a time limit: past it the file counts as `busy` (`late`), and the tidy still out is told not to
 * write: it is asked before its temporary file and again right before its rename, so nothing is renamed after the
 * limit, and what it announced is taken back.
 */
export async function tidyFileInTime(file: string, want: MarksWant, parts: TidyParts, limitMs = TIDY_LIMIT_MS): Promise<TidyResult> {
  let late = false;
  let renaming = false;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<'late'>((r) => (timer = setTimeout(() => ((late = true), r('late')), limitMs)));
  const work = tidyFile(file, want, { ...parts, go: () => !late && (parts.go ? parts.go() : true), renaming: () => {
      renaming = true;
      parts.renaming?.();
    },
  }).catch((): TidyResult => ({ end: 'failed' }));
  // Its true end, also after a "busy" answer (the tidy goes on until its next "may I?" and takes back what it announced).
  void work.then(() => parts.ended?.());
  const first = await Promise.race([work, limit]).finally(() => clearTimeout(timer));
  if (first !== 'late') return first;
  // The limit passed. A tidy that was already renaming is past the point where it can be told "no": its true end is
  // waited for once more as long (the file IS being written; calling it "busy" would lose its scan). Any other one
  // will write nothing.
  if (renaming) {
    let again: NodeJS.Timeout | undefined;
    const done = await Promise.race([work, new Promise<null>((r) => (again = setTimeout(() => r(null), limitMs)))]).finally(() => clearTimeout(again));
    if (done) return done;
  }
  return { end: 'busy', late: true };
}

const HEBREW_LETTER = /[\u05D0-\u05EA\uFB1D-\uFB4F]/;
const OLDER_MARK = /[\u200E\u200F\u061C\u202A\u202D\u202E\u2066-\u2069]/;
const ANY_MARK = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
/**
 * For the report: of a file's lines that hold a Hebrew letter (time lines aside), how many carry exactly one pair
 * U+202B … U+202C and no other direction mark, and how many carry a mark of another kind (the rule of before, the
 * subtitle site's own, an isolate); and how many open with the end punctuation of their sentence and do not end
 * with any (a line made for left-to-right players, engines/unflip.ts).
 */
export function countMarks(srt: string): { hebrew: number; onePair: number; older: number; startPunct: number } {
  const c = { hebrew: 0, onePair: 0, older: 0, startPunct: 0 };
  for (const line of srt.split(/\r\n|\n|\r/)) {
    if (!HEBREW_LETTER.test(line) || line.includes('-->')) continue;
    c.hebrew++;
    if (endMarkAt(line.replace(ANY_MARK, '')) === 'start') c.startPunct++;
    const older = OLDER_MARK.test(line);
    if (older) c.older++;
    else if (line.split('\u202B').length === 2 && line.split('\u202C').length === 2) c.onePair++;
  }
  return c;
}

/**
 * The marks of a subtitle as Plex serves it (the report's check of what Plex burns): Hebrew text lines, those holding
 * U+202B and U+202C (way A), those holding U+200F, and those holding no direction mark at all. Counts only.
 */
export function countServedMarks(srt: string): { hebrew: number; wrapped: number; rlm: number; none: number } {
  const c = { hebrew: 0, wrapped: 0, rlm: 0, none: 0 };
  for (const line of srt.split(/\r\n|\n|\r/)) {
    if (!HEBREW_LETTER.test(line) || line.includes('-->')) continue;
    c.hebrew++;
    if (line.includes('\u202B') && line.includes('\u202C')) c.wrapped++;
    if (line.includes('\u200F')) c.rlm++;
    if (!/[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/.test(line)) c.none++;
  }
  return c;
}

// After the language only what a subtitle file's name really carries: a flag or a number (the file-name fix's
// `<video>.he.2.srt`). So an English file of a title with the word "He" in its name is not taken for Hebrew.
const HEBREW_NAME = /[^.]\.(he|heb|hebrew|iw)(\.(hi|sdh|cc|forced|default|\d+))*\.srt$/i;
/**
 * A file name the folder's pass takes for a Hebrew `.srt` file (the whole pass goes by the subtitle engine's own
 * list instead, docs 9.22); never a file of the punctuation trial, and never the Mac's own side file of another file
 * (`._<name>`, which a disk that is not the Mac's own format holds beside each file). A title that begins with a dot
 * (".hack") is a title; Core's temporary files do not end in `.srt`.
 */
export const hebrewSrtName = (name: string) => !name.startsWith('._') && HEBREW_NAME.test(name) && !isTrialName(name);

/**
 * Core's two scans of a title's folder (a path as the engines see it). `fixAndScan`: the Hebrew subtitle files of the
 * folder made what the wanted mode says (`tidyFile`), then Plex asked to scan it; with `onlyIfChanged`, Plex is asked
 * only when a file was written. `scanOnly`: Plex asked, and no file of the folder read or written (the punctuation
 * trial's own files).
 */
export function folderScans(parts: {
  /** The folder's place on the Mac; null when it may not be touched (no library folder set, or the guard says it is not in the library). */
  hostFolder: (containerFolder: string) => string | null;
  /** Whether the folder's disk is there on the Mac: only `true` lets a file be read or written. */
  there: (containerFolder: string) => boolean | null;
  /**
   * The folder as it really is (a title's folder may be a link to somewhere else): true when the place it leads to
   * is in the library, false when it is not (nothing is read, counted `outside`), null when that cannot be told now
   * (a disk that does not answer: nothing is read, the folder is left for later).
   */
  really?: (hostFolder: string) => Promise<boolean | null>;
  /** The guard once more for each file, by its place on the Mac. Not given: `hostFolder` is trusted. */
  ours?: (hostFile: string) => boolean;
  want: () => MarksWant;
  askPlex: (kind: 'movie' | 'tv', hostFolder: string) => Promise<unknown>;
  /** The scan written down before the first write of a folder, so a restart between the write and the ask loses nothing. */
  oweScan?: (hostFolder: string) => void;
  /**
   * The timing machine (routes/subtiming.ts), by a file's path as the engines see it: a file whose step or re-time is
   * out is not written (the act's own end scans the folder again); every file about to be written is told to it with
   * its size now and its size to come, BEFORE the write, and a write that then did not happen is taken back.
   */
  timing?: { actOut: (containerPath: string) => boolean; rewritten: (containerPath: string, from: number, to: number) => void; notRewritten?: (containerPath: string, from: number, to: number) => void };
  /**
   * Why no file of this folder may be written right now (somebody watches, subtitles are stopped on purpose, …), or
   * null. Asked once before the folder's files; whoever answers also writes the folder down for a later try. Plex is
   * asked to scan all the same: a new file must show there, marked or not.
   */
  held?: (kind: 'movie' | 'tv', containerFolder: string) => Promise<string | null>;
  /** Asked again right before each write, with no wait: false leaves the file (the stored stops, read anew). */
  go?: (containerFolder: string) => boolean;
  /**
   * Asked before each file of the folder, whatever the folder's own gate said (a viewing may start meanwhile): false
   * leaves this file and the rest of the folder for later.
   */
  beforeFile?: (kind: 'movie' | 'tv', containerFolder: string) => Promise<boolean>;
  /** A file of the folder was left for later (a timing act of it is out, it changed lately or under the read). */
  busy?: (kind: 'movie' | 'tv', containerFolder: string) => void;
  /** The folder, or a file in it, is not in the library: nothing of it was read, written or scanned. */
  outside?: () => void;
  /** A file the subtitle engine's own list names as another language, whatever its name looks like. */
  notHebrew?: (containerPath: string) => boolean;
  /** How many files of the folder this pass wrote (for whoever counts what each trigger did). */
  wrote?: (containerFolder: string, files: number) => void;
  /** What a tidy learnt of a file (for whoever remembers what was already judged). */
  judged?: (containerPath: string, r: TidyResult, want: MarksWant) => void;
  /** The memory of moved punctuation of one file, by its path as the engines see it (engines/unflip.ts); not given, no punctuation is moved. */
  flipsAt?: (containerPath: string) => FlipMemory;
  /** The clock (replaced by tests): a file changed within the last minute is left for later. */
  now?: () => number;
  log: (line: string) => void;
}) {
  const scanOnly = async (kind: 'movie' | 'tv', containerFolder: string) => {
    const folder = parts.hostFolder(containerFolder);
    if (folder) await parts.askPlex(kind, folder);
  };
  /**
   * `done`, `held` when a gate kept the folder's files from being tidied (Plex was asked all the same, unless
   * `onlyIfChanged`), `outside` when the folder is not in the library (nothing read, nothing asked). `gated`: the
   * caller asked the gates a moment ago (the sweep asks once for many folders). `writerDone`: the caller knows the
   * folder's new file is whole (a translation that ended): it is marked at once, not a minute later, so Plex never
   * shows it before its marks.
   */
  const fixAndScan = async (kind: 'movie' | 'tv', containerFolder: string, onlyIfChanged = false, gated = false, writerDone = false): Promise<'done' | 'held' | 'outside'> => {
    const folder = parts.hostFolder(containerFolder);
    if (!folder) {
      parts.outside?.();
      return 'outside';
    }
    const there = () => parts.there(containerFolder);
    if (there() !== true) return 'done';
    const held = parts.held && !gated ? await parts.held(kind, containerFolder) : null;
    if (!held && parts.really) {
      const real = await parts.really(folder);
      if (real === false) {
        parts.outside?.();
        return 'outside';
      }
      if (real === null) {
        parts.busy?.(kind, containerFolder);
        return 'done';
      }
    }
    let changed = 0;
    if (!held) {
      let names: string[];
      try {
        names = (await fsp.readdir(folder)).filter(hebrewSrtName);
      } catch {
        // The folder is not there (the title was removed): nothing to tidy and nothing for Plex to look at.
        return 'done';
      }
      const want = parts.want();
      let owed = false;
      let later = false;
      for (const name of names) {
        const inEngines = `${containerFolder.replace(/\/+$/, '')}/${name}`;
        if (parts.notHebrew?.(inEngines)) continue;
        if (parts.timing?.actOut(inEngines)) {
          later = true;
          continue;
        }
        const file = path.join(folder, name);
        if (parts.beforeFile && !(await parts.beforeFile(kind, containerFolder))) {
          later = true;
          break;
        }
        const r = await tidyFileInTime(file, want, {
          there,
          ours: parts.ours ? () => parts.ours!(file) : undefined,
          // Read anew right before the write: the stored stops, and a timing act that began during the read.
          go: () => (parts.go ? parts.go(containerFolder) : true) && !parts.timing?.actOut(inEngines),
          beforeWrite: (from, to) => {
            if (!owed) parts.oweScan?.(folder);
            owed = true;
            parts.timing?.rewritten(inEngines, from, to);
          },
          writeFailed: (from, to) => parts.timing?.notRewritten?.(inEngines, from, to),
          flips: parts.flipsAt?.(inEngines),
          writerDone,
          now: parts.now,
        });
        parts.judged?.(inEngines, r, want);
        if (r.end === 'outside') parts.outside?.();
        if (r.end === 'busy' || r.end === 'recent' || r.end === 'held') later = true;
        if (r.end === 'changed') changed++;
      }
      if (later) parts.busy?.(kind, containerFolder);
      if (changed) parts.wrote?.(containerFolder, changed);
      // Counts only: Core's log is part of every report, and a folder's name is a title.
      if (changed) parts.log(`Hebrew subtitles: ${changed} file(s) of one folder ${want === 'wrap' ? 'marked line by line' : 'cleared of direction marks'}`);
    }
    if (!(onlyIfChanged && !changed)) await parts.askPlex(kind, folder);
    return held ? 'held' : 'done';
  };
  return { fixAndScan, scanOnly };
}
