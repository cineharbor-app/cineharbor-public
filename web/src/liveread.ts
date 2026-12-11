// When a card that the owner acts on reads its state again (the Library disks card, Nov 23: after Remove, Connect and an
// erase the owner had to leave Settings and come back to see the new state). What a tap changes on the Mac comes over
// the next minute — a disk mounts, the engines restart without a disk — so one read right after the answer is not
// enough. Plain functions, tested in tools/shots/liveread.test.mjs; the hook is `useLiveRead` in hooks.ts.

export const LIVE = {
  /** While the card is on screen and the page is visible. */
  everyMs: 30_000,
  /** After an action: every few seconds for about a minute. */
  stepMs: 4_000,
  burstMs: 60_000,
  /** A read that has not come back after this long is given up on and its request ended (`readOnce`): the next one may go (nothing waits for ever). */
  giveUpMs: 30_000,
};

export interface LiveState {
  /** When the read that is out began (null: none is out). */
  outAt: number | null;
  /** A read was asked while one was out: it is made right after that one. */
  again: boolean;
  /** When the last read began (0: never). */
  lastAt: number;
  /** Reads come every `stepMs` until then. */
  burstUntil: number;
}

export const liveStart = (): LiveState => ({ outAt: null, again: false, lastAt: 0, burstUntil: 0 });

/** Whether a read is out now (one given up on counts as not out). */
export const isOut = (s: LiveState, now: number, o = LIVE) => s.outAt !== null && now - s.outAt < o.giveUpMs;

/** The timer's tick: whether a read is due now. Never while the page is hidden, never while one is out. */
export function due(s: LiveState, now: number, visible: boolean, o = LIVE): boolean {
  if (!visible || isOut(s, now, o)) return false;
  const gap = now < s.burstUntil ? o.stepMs : o.everyMs;
  return now - s.lastAt >= gap;
}

/** Asked to read now (the card opened, an action answered, the page came back): `read` — at once; `later` — after the one out. */
export function ask(s: LiveState, now: number, o = LIVE): 'read' | 'later' {
  if (isOut(s, now, o)) {
    s.again = true;
    return 'later';
  }
  return 'read';
}

/** An action answered: reads every few seconds for the next minute. */
export function burst(s: LiveState, now: number, o = LIVE): void {
  s.burstUntil = now + o.burstMs;
}

export function began(s: LiveState, now: number): void {
  s.outAt = now;
  s.lastAt = now;
}

/** A read came back (or failed): whether another one was asked meanwhile, to be made now. */
export function ended(s: LiveState, at: number): boolean {
  // Only its own read: one given up on that comes back late must not end the one after it.
  if (s.outAt !== at) return false;
  s.outAt = null;
  const again = s.again;
  s.again = false;
  return again;
}

/**
 * One read with its own end. `run` gets a signal for its request (`fetch(url, { signal })`); a read that has not come
 * back after `giveUpMs` is aborted, and so is one whose card left the screen (`abort`). Before, a read given up on stayed
 * on its way: with a home out of reach for an hour that is one more open request every 30 seconds, and a browser keeps
 * only a few open per address, so every other request of the page waited behind them.
 */
export function readOnce<T>(run: (signal: AbortSignal) => Promise<T>, giveUpMs: number): { done: Promise<T>; abort: () => void } {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), giveUpMs);
  const done = Promise.resolve()
    .then(() => run(ctl.signal))
    .finally(() => clearTimeout(timer));
  return {
    done,
    abort: () => {
      clearTimeout(timer);
      ctl.abort();
    },
  };
}
