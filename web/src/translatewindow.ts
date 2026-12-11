/**
 * The subtitles window's and Home's rules for a translation into Hebrew, as Core tells it (routes/subtitles.ts: its
 * record is CineHarbor's own line, and the engine is given one translation at a time). Plain: no React, so the tests run
 * them (core/test/translatewindow.test.ts). Each answer is a list of language-file keys with their values, joined in order.
 */
type Job = { status: string; progress: number; max: number; message: string; place?: number; stuck?: boolean };
type Part = { key: string; values?: Record<string, unknown> };
/** A title (often English) inside a line of either language: isolated, so the punctuation stays put. */
const named = (title: string) => `⁨${title}⁩`;
const PAUSED = ['subtitles_paused_copy', 'subtitles_paused_held'];

/** The window stops saying "Translating…" after this long without the translation being done ("slow"). */
export const SLOW_MS = 20 * 60_000;

/**
 * The line under the busy Translate button. Subtitles stopped on purpose: the paused sentence and an ending that fits its
 * reason (the translation waits and goes on by itself). The engine not answering: T6's line. Waiting in CineHarbor's line:
 * how many are ahead. Answered, but not shown by the engine yet (the list was read): its own sentence, never "not answering".
 */
export function busyLine(s: { held: string | null; silent: boolean; notShown: boolean; job: Job | null }): { parts: Part[]; tone: 'muted' | 'amber' } {
  if (s.held) return { parts: [{ key: `subs.${s.held}` }, { key: `subs.translateGoesOn.${s.held}` }], tone: 'amber' };
  if (s.silent) return { parts: [{ key: 'subs.translateSilent' }], tone: 'amber' };
  // Waiting out the ten minutes after the engine dropped its job: nobody is ahead of it, and it says why it waits.
  if (s.job?.status === 'queued' && s.job.message === 'lost_waiting') return { parts: [{ key: 'subs.translateLostWaiting' }], tone: 'muted' };
  if (s.job?.status === 'queued') return { parts: [(s.job.place ?? 1) > 1 ? { key: 'subs.translateQueuedPlace', values: { place: s.job.place } } : { key: 'subs.translateQueued' }], tone: 'muted' };
  if (s.notShown) return { parts: [{ key: 'subs.translateNotShown' }], tone: 'muted' };
  if (s.job?.status === 'starting' && s.job.message === 'extracting') return { parts: [{ key: 'subs.translateExtracting' }], tone: 'muted' };
  if (s.job?.status === 'starting' && s.job.message === 'searching_english') return { parts: [{ key: 'subs.translateSearchingEnglish' }], tone: 'muted' };
  // Its English subtitles are pictures, being read on the Mac: the reading's own block says how far and what follows.
  if (s.job?.status === 'starting' && s.job.message === 'reading') return { parts: [], tone: 'muted' };
  return { parts: [{ key: 'subs.translatingHint' }], tone: 'muted' };
}

/**
 * "The engine has it and has not said how far it is": only while a job is with the engine (running, or waiting in the
 * engine's own queue) and has no percent. Waiting in CineHarbor's line, waiting after a lost job, stopped on purpose,
 * taking the track out, not shown yet and not answering each have their own sentence, and nothing was sent in most.
 */
export const noProgressYet = (s: { held: string | null; silent: boolean; notShown: boolean; job: Job | null; percent: { value: number; max: number } | null }) =>
  !s.held && !s.silent && !s.notShown && (s.job?.status === 'running' || s.job?.status === 'pending') && !(s.percent && s.percent.max && s.percent.value > 0);

/** A request refused at once because subtitles are stopped: nothing was taken into the line, so it needs a new tap. */
export function pausedAgain(code: string): Part[] | null {
  if (!PAUSED.includes(code)) return null;
  return [{ key: `subs.${code}` }, { key: code === 'subtitles_paused_copy' ? 'subs.translateErrors.pausedAgainCopy' : 'subs.translateErrors.pausedAgain' }];
}

/**
 * A look counts toward "slow" only when the translation could be moving: not waiting in a line, not while nothing
 * answers, not while the engine has not shown it yet (it may be sent again: Core's line does that by itself).
 */
export const lookCounts = (got: { held: string | null; tr: { job: Job | null; engineSilent?: boolean; notShown?: boolean; hebrew?: boolean } | null }) =>
  !got.held && !!got.tr && !got.tr.engineSilent && !got.tr.notShown && got.tr.job?.status !== 'queued' && got.tr.job?.status !== 'pending';

/**
 * The block in place of the line when a translation has not moved for ten minutes. Its own job: restart it, then ask
 * again (`again`: answered "already running", and followed). A translation ahead of it in the line: the subtitle engine
 * is restarted, and the window goes on following its own record (what waits in the line starts by itself).
 */
export function stuckBlock(job: Job | null): { text: string; button: string; again: boolean } | null {
  if (!job?.stuck) return null;
  return job.status === 'queued'
    ? { text: 'subs.translateStuckAhead', button: 'subs.translateRestartEngine', again: false }
    : { text: 'subs.translateStuck', button: 'subs.translateRestart', again: true };
}

/**
 * The button's percent: only a job that runs with a size. One starting, waiting in the line or in the engine's queue has
 * none (the job before it may be gone: a percent kept from it would be untrue until the new job reports).
 */
export const percentOf = (job: Job | null): { value: number; max: number } | null => (job?.status === 'running' && job.max ? { value: job.progress, max: job.max } : null);

/**
 * A restart of the subtitle engine that did not answer (cut after a hundred seconds from away, or docker failed): it may
 * still be coming up, and the translation stays in the line. Refused because subtitles are stopped: the paused sentence.
 */
export function restartFailed(code: string): Part[] {
  return PAUSED.includes(code) ? [{ key: `subs.${code}` }] : [{ key: 'subs.translateRestartNoAnswer' }];
}

/** The line of a restart that did not answer goes at the first look that shows the translation done, or a job that moves. */
export const restartGoesOn = (before: Job | null, tr: { hebrew?: boolean; job: Job | null } | null) =>
  !!tr?.hebrew || (tr?.job?.status === 'running' && (before?.status !== 'running' || before.progress !== tr.job.progress));

/** The time counted toward "slow": the time since the last look is added only when this look counts. */
export const nextSlowClock = (c: { counted: number; lastAt: number }, now: number, counts: boolean) => ({ counted: c.counted + (counts && c.lastAt ? now - c.lastAt : 0), lastAt: now });

type Row = { state: string; title: string; progress: number | null; step?: string | null; reason?: string | null; retime?: { state: string } | null };
/** A reading's step and percent, as Home and the film's page say it (web/src/subocr.ts has the window's card). */
const readingStep = (r: Row): Part[] => [{ key: `subs.ocr.card.short.${r.step ?? 'wait'}` }, ...(r.progress != null ? [{ key: 'subs.queue.percent', values: { p: r.progress } }] : [])];

/**
 * Home's line: one title in its own state; several in one sentence whose grammar does not depend on the number. With
 * every translation ended, it stays while the re-time to the sound owed after one is waiting or running, with that
 * sentence; when the re-time ends the line goes (its end is read in the subtitles window and in the rows).
 */
export function homeLine(rows: Row[]): Part[] | null {
  const live = rows.filter((r) => r.state !== 'done' && r.state !== 'failed');
  if (!live.length) {
    const retime = rows.filter((r) => r.state === 'done').map((r) => r.retime?.state);
    if (retime.includes('running')) return [{ key: 'subs.timing.retiming' }];
    if (retime.includes('owed')) return [{ key: 'subs.timing.retimeOwed' }];
    return null;
  }
  if (live.length > 1) return [{ key: 'subs.queue.inProgress', values: { n: live.length } }];
  const r = live[0];
  if (r.state === 'running') return [{ key: 'subs.queue.running', values: { title: named(r.title) } }, ...(r.progress != null ? [{ key: 'subs.queue.percent', values: { p: r.progress } }] : [])];
  if (r.state === 'paused') return [{ key: 'subs.queue.paused' }];
  if (r.state === 'waiting') return [{ key: 'subs.queue.queuedOne', values: { title: named(r.title) } }];
  if (r.state === 'reading') return [{ key: 'subs.queue.reading', values: { title: named(r.title) } }, { key: 'subs.queue.dot' }, ...readingStep(r)];
  return [{ key: 'subs.queue.starting', values: { title: named(r.title) } }];
}

/** A row's own word in Home's list (a failure's sentence follows "Failed: "). */
export function rowWord(r: Row): Part[] {
  if (r.state === 'running') return [r.progress != null ? { key: 'subs.queue.rowRunning', values: { p: r.progress } } : { key: 'subs.translating' }];
  if (r.state === 'reading') return readingStep(r);
  const k = ({ waiting: 'rowWaiting', paused: 'rowPaused', done: 'rowDone', failed: 'rowFailed' } as Record<string, string>)[r.state] ?? 'rowStarting';
  return [{ key: `subs.queue.${k}` }];
}

/** Home's note under the rows while subtitles are stopped: the stop's own sentence and the ending of its own reason. */
export function pausedNote(rows: Row[]): Part[] | null {
  const reason = rows.find((r) => r.state === 'paused')?.reason;
  if (!reason || !PAUSED.includes(reason)) return null;
  return [{ key: `subs.${reason}` }, { key: `subs.translateGoesOn.${reason}` }];
}

/**
 * Home's opened line: "the translations are done one after the other…" only while a translation is in the line; when
 * only a re-time to the sound keeps the line, it is not said.
 */
export const queueNote = (rows: Row[]) => rows.some((r) => r.state !== 'done' && r.state !== 'failed');
