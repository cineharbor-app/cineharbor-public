/**
 * The subtitles window's rules for the timing of a subtitle file, as Core tells it (routes/subtiming.ts: Core keeps how
 * far it moved each file, and a tap asks for a TOTAL, never a step, so a tap sent twice moves nothing twice). Plain: no
 * React, so the tests run them (core/test/subtimingwindow.test.ts). Each answer is a language-file key with its values.
 */
export interface FileTiming {
  path: string;
  total: number;
  known: boolean;
  why: 'restart' | 'retime' | 'no_answer' | 'gone' | 'gaveup' | null;
  origin: number | null;
  act: 'step' | 'retime' | null;
  progress: number | null;
  by: 'hand' | 'auto' | null;
  last: { what: 'moved' | 'retimed' | 'same' | 'noResult' | 'unknown' | 'refused' | 'gone' | 'gaveUp'; ms: number | null; at: number } | null;
}
/** `percent`: shown after the sentence as a number (no sentence of its own). */
type Part = { key: string; values?: Record<string, unknown>; percent?: number };

/** One half-second step. */
export const STEP_MS = 500;
/** A total under a tenth of a second, either way, is said as the original timing (Core keeps it exact: the engine did move the file by that much). */
const UNDER_MS = 100;
/** The window's own limit on a request: Core ends a step within 85 s, and from away a request is cut at 100 s. */
export const WINDOW_LIMIT_MS = 95_000;
const PAUSED = ['subtitles_paused_copy', 'subtitles_paused_held'];

/** Seconds with one digit after the point (0.5, 1.0, 12.5), never negative. */
export const seconds = (ms: number) => (Math.round(Math.abs(ms) / 100) / 10).toFixed(1);

/** The total a step asks for: from the total Core holds, never from what the window added up itself. */
export const stepTotal = (f: Pick<FileTiming, 'total'>, dir: -1 | 1) => f.total + dir * STEP_MS;

/** "Back to the original timing": only while how far it stands is known, at least a tenth of a second, and nothing is out. */
export const canGoBack = (f: FileTiming) => f.known && Math.abs(f.total) >= UNDER_MS && !f.act;

/**
 * Only a file whose extension is `.srt` in small letters has the Timing button: the engine moves no other kind (it
 * checks `os.path.splitext(path)[1] != '.srt'`, and Core answers `not_srt` for any other); never a track inside the video.
 */
export const hasTiming = (path: string | null | undefined) => {
  const name = (path ?? '').replace(/^.*\//, '').replace(/^\.+/, '');
  return name.length > 4 && name.endsWith('.srt');
};

/** The window reads the file again this often while an act is out (one read at a time), and after a read with no answer. */
export const READ_AGAIN_MS = 5_000;
/**
 * The file is read again while ANY act is out, a step as well as a re-time: a tap whose answer was cut (or refused as
 * busy) while Core's step was still out gets its buttons back by itself once the step ended (a step ends within 85 s).
 */
export const readsAgain = (f: FileTiming | null) => !!f?.act;

/**
 * A line under the buttons; `byRead`: made by a read that failed (it goes at the next read that found the file);
 * `from`: for "no answer from home", the total and the count the cut tap was computed from.
 */
export type Line = Part & { byRead?: boolean; from?: { total: number; origin: number | null } };

/**
 * After a read that found the file: whether the line said before it stays. "No answer from home… you can tap again:
 * the same move is never applied twice" is true only over the very total the cut tap was computed from, with nothing
 * out: a read that shows an act out, another total (the move was applied meanwhile) or a count that began again takes
 * it away — a tap from there would be a NEW move, and the state line says where the file stands. A line a failed read
 * made goes; a refusal stays, but "another change of this file is still in progress" (`errBusy`) only while a read
 * shows a change out: once none is, it is no longer true, and the buttons are back.
 */
export function keepsLine(line: Line | null, f: FileTiming): boolean {
  if (!line || line.byRead) return false;
  if (line.key === 'subs.timing.errBusy') return !!f.act;
  if (line.key !== 'subs.timing.errNoAnswer') return true;
  return !f.act && f.known && !!line.from && f.total === line.from.total && f.origin === line.from.origin;
}

/** The state line: a re-time running, how far the file stands from where it began, or that it is not known. */
export function stateLine(f: FileTiming): Part {
  if (f.act === 'retime') return f.progress != null ? { key: 'subs.timing.retiming', percent: f.progress } : { key: 'subs.timing.retiming' };
  if (!f.known) {
    // Each cause its own sentence: "CineHarbor restarted" only when a restart is the cause.
    const why: Record<string, string> = { retime: 'retimedUnknown', no_answer: 'totalUnknownNoAnswer', gone: 'totalUnknownGone', gaveup: 'retimeGaveUp' };
    return { key: `subs.timing.${why[f.why ?? ''] ?? 'totalUnknown'}` };
  }
  if (f.total <= -UNDER_MS) return { key: 'subs.timing.totalEarlier', values: { s: seconds(f.total) } };
  if (f.total >= UNDER_MS) return { key: 'subs.timing.totalLater', values: { s: seconds(f.total) } };
  return { key: 'subs.timing.totalNone' };
}

/** How the last act ended, said once after it (null: nothing more than the state line). */
export function endLine(f: FileTiming): Part | null {
  const l = f.last;
  if (!l || f.act) return null;
  if (l.what === 'moved') return { key: 'subs.timing.moved' };
  if (l.what === 'retimed' || l.what === 'same') return retimedPart(l.what, l.ms);
  if (l.what === 'noResult') return { key: 'subs.timing.retimedNoResult' };
  // Not known, gone, given up: the state line says it already.
  return null;
}

const retimedPart = (what: string, ms: number | null): Part =>
  what === 'same' || ms == null || Math.abs(ms) < 100
    ? { key: 'subs.timing.retimedSame' }
    : ms < 0
      ? { key: 'subs.timing.retimedEarlier', values: { s: seconds(ms) } }
      : { key: 'subs.timing.retimedLater', values: { s: seconds(ms) } };

/**
 * A refusal's sentence after a tap. `null`: nothing to say (Core got no answer from the engine: the state line then says
 * it is not known). A request that never came back (no answer from home: `code` null) has its own sentence: tapping
 * again is safe. `changed`: nothing was moved, the timing changed meanwhile. `retiming`: a download, a delete or a
 * translation refused while the file is being re-timed (the subtitles window says it in its usual place).
 */
export function refusalLine(code: string | null): Part | null {
  if (code == null) return { key: 'subs.timing.errNoAnswer' };
  if (PAUSED.includes(code)) return { key: `subs.${code}` };
  const own: Record<string, string> = {
    watching: 'subs.timing.errWatching',
    translating: 'subs.timing.errTranslating',
    busy: 'subs.timing.errBusy',
    retime_busy: 'subs.timing.errRetimeBusy',
    gone: 'subs.timing.errGone',
    not_srt: 'subs.timing.errGone',
    changed: 'subs.timing.errChanged',
    retiming: 'subs.timing.errRetimingThis',
    // A file the subtitle engine does not list, and its folder could not be read: nothing was asked of the engine.
    no_folder: 'subs.timing.errDisk',
  };
  if (own[code]) return { key: own[code] };
  if (code === 'no_answer') return null;
  // A look at the files while the engine did not answer: nothing was asked of it.
  if (code === 'engines_unavailable') return { key: 'subs.unavailable' };
  return { key: 'subs.timing.errRefused' };
}

/** Under "✓ Translated": the re-time owed after the translation, while the record stays. */
export function translatedRetimeLine(r: { state: 'owed' | 'running' | 'done'; end: string | null; ms: number | null } | null | undefined): Part | null {
  if (!r) return null;
  if (r.state === 'owed') return { key: 'subs.timing.retimeOwed' };
  if (r.state === 'running') return { key: 'subs.timing.retiming' };
  if (r.end === 'retimed' || r.end === 'same') return retimedPart(r.end, r.ms);
  if (r.end === 'noResult') return { key: 'subs.timing.retimedNoResult' };
  if (r.end === 'unknown') return { key: 'subs.timing.retimedUnknown' };
  if (r.end === 'gaveUp') return { key: 'subs.timing.retimeGaveUp' };
  if (r.end === 'gone') return { key: 'subs.timing.totalUnknownGone' };
  return null;
}

/**
 * Core's own code of a failed request, or null when the answer was not Core's own: a network failure (no status), or a
 * bare status with no code of Core's (a tunnel's 5xx, an answer with no JSON: `api.ts` then makes the status the code).
 */
export function codeOf(e: unknown): string | null {
  if (!e || typeof e !== 'object') return null;
  const { status, code } = e as { status?: unknown; code?: unknown };
  if (typeof status !== 'number' || typeof code !== 'string' || /^\d+$/.test(code)) return null;
  return code;
}

/**
 * Opening the control (its read): only what can be true before any tap. Subtitles stopped on purpose say so; no answer
 * of Core's own (a tunnel's bare 5xx, a dropped connection), a Core from before (`not_found`) and any code the window
 * does not know say "could not be read right now" (no tap was made, and none is possible: never "you can tap again").
 */
export function readFailLine(code: string | null): Part {
  if (code != null && PAUSED.includes(code)) return { key: `subs.${code}` };
  return { key: 'subs.unavailable' };
}

/**
 * A read that does not hold the open file. `folderRead` false: Core could not read the video's folder (the disk asleep
 * or away), and this file is one the subtitle engine does not list, so the read tells nothing of it: the file shown
 * stays as it was, the line says the disk did not answer, and it is read again. Otherwise the file is gone.
 */
export function missingFile(folderRead: boolean | undefined): { keep: boolean; line: Part } {
  return folderRead === false ? { keep: true, line: { key: 'subs.timing.errDisk' } } : { keep: false, line: { key: 'subs.timing.errGone' } };
}

/**
 * The chips of the files beside the video, told apart when two are of one language (the subtitle engine's own
 * "….he.srt" and one that came with the download as "….Hebrew.srt"). `ending`: a file the engine does not list shows
 * its name's ending. `phone`: of several files of a language, the one a copy for the phone takes is marked.
 */
export function chipMarks(files: { code2: string; path: string | null }[], beside: { code2: string; path: string }[], phonePlays: string[] | undefined): Map<string, { ending: string | null; phone: boolean }> {
  const all = [...files.filter((f) => !!f.path).map((f) => ({ ...f, path: f.path!, beside: false })), ...beside.map((f) => ({ ...f, beside: true }))];
  const out = new Map<string, { ending: string | null; phone: boolean }>();
  for (const f of all) {
    const several = all.filter((x) => x.code2 === f.code2).length > 1;
    const ending = f.beside ? (/(\.[A-Za-z]{2,7}(\.(sdh|hi|cc))?\.srt)$/i.exec(f.path)?.[1] ?? null) : null;
    out.set(f.path, { ending, phone: several && (phonePlays ?? []).includes(f.path) });
  }
  return out;
}

/** A status whose folder could not be read keeps the chips of the last one that was read (they may well be there). */
export function keepBeside<T extends { beside?: { code2: string; path: string }[]; besideRead?: false; phonePlays?: string[] }>(now: T, before: T | null): T {
  return now.besideRead === false && before?.beside?.length ? { ...now, beside: before.beside, phonePlays: before.phonePlays } : now;
}

/** The request's own answer, or "no answer" (a failure with no code of Core's) once `ms` passed with none. */
export function withinLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TypeError('no answer within the window’s limit')), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
