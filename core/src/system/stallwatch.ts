/**
 * Core standing still (docs 11.30). On 10 Dec 2026 Core's own thread waited for hours on a file it was writing to an
 * external disk: macOS held the write until somebody answered a permission window on the Mac's screen ("… would like
 * to access files on a removable volume"), and nobody was at home. The process stayed alive, so neither launchd nor
 * the update's way back saw anything wrong; every page, the app and Telegram went silent, and the owner, away from
 * home, saw only a black screen.
 *
 * A thread that waits inside the system cannot tell anybody. So a second thread of the same process (a worker, which
 * has its own loop) watches a counter that Core's own thread moves every second. When the counter has not moved for
 * three minutes, the worker sends the owner one Telegram message itself, with the words Core handed it beforehand;
 * when the counter moves again, it says so, and Core stores the stretch for State now and the report. The worker
 * only reads the counter and sends: it never stops or restarts Core (a restart does not answer a window on the
 * screen, and the update's way back would count it as a failed version).
 */
import { Worker } from 'node:worker_threads';

export const STALL_KEY = 'stallwatch.record';
export const STUCK_AFTER_MS = 3 * 60_000;

export type StallConfig = { api: string; token: string; chatId: number; stuck: string; back: string } | null;
export type Stall = { since: number; until: number; told: boolean };
export type StallRecord = { last: Stall[]; startedAt?: number };

export const STALL_TEXT = {
  he: {
    stuck:
      '⚠️ CineHarbor תקוע ולא עונה כבר 3 דקות. לרוב זה חלון של macOS שמחכה על מסך ה-Mac (למשל "… would like to access files on a removable volume"). התחבר למסך ה-Mac ולחץ Allow. הודעה תגיע כשהוא יענה שוב.',
    back: '✅ CineHarbor עונה שוב, אחרי {min} דקות שבהן היה תקוע.',
  },
  en: {
    stuck:
      '⚠️ CineHarbor has been stuck for 3 minutes and answers nothing. Most often a macOS window waits on the Mac\'s screen (such as "… would like to access files on a removable volume"). Connect to the Mac\'s screen and tap Allow. A message comes when it answers again.',
    back: '✅ CineHarbor answers again, after {min} minutes in which it was stuck.',
  },
} as const;

/**
 * The worker's code, as plain JavaScript (it runs from a string, so the one bundled file is enough). It has no
 * module of Core's: only the counter, the words and fetch.
 */
const WORKER = `
// No require or import: the code runs as a script or as a module, depending on how Core itself was started.
const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
const beat = new Int32Array(workerData.beat);
let cfg = null;
parentPort.on('message', (m) => { cfg = m; });
let seen = Atomics.load(beat, 0), movedAt = Date.now(), stuckSince = null, told = false, sending = false;
const send = async (text) => {
  if (!cfg) return false;
  try {
    const r = await fetch(cfg.api + '/bot' + cfg.token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20000),
    });
    return r.ok;
  } catch { return false; }
};
let checkedAt = Date.now();
setInterval(() => {
  const b = Atomics.load(beat, 0);
  const now = Date.now();
  // This thread was itself held (the Mac asleep, the process paused): Core's thread was held as long, not stuck.
  const paused = now - checkedAt > workerData.checkMs * 3 + 1000;
  checkedAt = now;
  if (paused && stuckSince === null) { seen = b; movedAt = now; return; }
  if (b !== seen) {
    seen = b; movedAt = now;
    if (stuckSince !== null) {
      const since = stuckSince, wasTold = told;
      stuckSince = null; told = false;
      parentPort.postMessage({ since, until: now, told: wasTold });
      if (wasTold && cfg) void send(cfg.back.replace('{min}', String(Math.max(1, Math.round((now - since) / 60000)))));
    }
    return;
  }
  if (now - movedAt < workerData.stuckAfterMs) return;
  if (stuckSince === null) stuckSince = movedAt;
  if (told || sending || !cfg) return;
  sending = true;
  send(cfg.stuck).then((ok) => { told = ok; sending = false; });
}, workerData.checkMs);
`;

export type StallWatchOptions = {
  config: () => StallConfig;
  record: (s: Stall) => void;
  log: (m: string) => void;
  stuckAfterMs?: number;
  checkMs?: number;
  beatMs?: number;
};

/** Starts the watch; returns its stop. A worker that cannot start costs one log line, never Core. */
export function startStallWatch(o: StallWatchOptions): () => void {
  const beatMs = o.beatMs ?? 1000;
  const buf = new SharedArrayBuffer(4);
  const beat = new Int32Array(buf);
  let worker: Worker;
  try {
    worker = new Worker(WORKER, { eval: true, workerData: { beat: buf, stuckAfterMs: o.stuckAfterMs ?? STUCK_AFTER_MS, checkMs: o.checkMs ?? 10_000 } });
  } catch (err) {
    o.log(`Standing still: the watch could not start (${err instanceof Error ? err.message : err})`);
    return () => {};
  }
  worker.unref();
  worker.on('error', (err) => o.log(`Standing still: the watch ended (${err.message})`));
  worker.on('message', (s: Stall) => {
    try {
      o.record(s);
      o.log(`Standing still: Core's own thread did not move from ${new Date(s.since).toISOString()} to ${new Date(s.until).toISOString()}${s.told ? '; the owner was told on Telegram' : ''}`);
    } catch {
      /* a record that cannot be written is not worth Core */
    }
  });
  // The words and where to send them, handed over before they are needed: a stuck Core cannot hand them later.
  const hand = () => {
    try {
      worker.postMessage(o.config());
    } catch {
      /* the next round hands them */
    }
  };
  hand();
  const beating = setInterval(() => Atomics.add(beat, 0, 1), beatMs);
  const handing = setInterval(hand, 30_000);
  beating.unref();
  handing.unref();
  return () => {
    clearInterval(beating);
    clearInterval(handing);
    void worker.terminate().catch(() => {});
  };
}

/** Keeps the last ten stretches. */
export function addStall(r: StallRecord | null, s: Stall): StallRecord {
  return { ...(r ?? {}), last: [...(r?.last ?? []), s].slice(-10) };
}

const hm = (t: number) => new Date(t).toISOString().slice(11, 16);

/** State now's line: no line before the first stretch; the stretches of the last seven days and the last one. */
export function stallLine(r: StallRecord | null, now: number): { machine: string; state: string; since?: string; detail?: string } | null {
  if (!r?.last?.length) return null;
  const week = r.last.filter((s) => now - s.until < 7 * 86_400_000);
  const s = r.last[r.last.length - 1];
  const min = Math.max(1, Math.round((s.until - s.since) / 60_000));
  return {
    machine: 'Core standing still',
    state: `${week.length} in 7 days`,
    since: new Date(s.since).toISOString(),
    detail: `the last: ${new Date(s.since).toISOString().slice(0, 10)} ${hm(s.since)}–${hm(s.until)} UTC (${min} min), ${s.told ? 'told on Telegram' : 'not told (shorter than the telling, or Telegram not set or not reached)'}`,
  };
}
