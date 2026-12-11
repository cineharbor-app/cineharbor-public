// Landing on one card of a long page from a link to it (Home's "Copying the library to …" bar opens Settings at "Move
// library to another disk"). The owner, Nov 23: it opened Settings at a different wrong place each time. The page was
// scrolled once, 0.4 s after it opened; the cards above the card draw only when their own answers come, so they filled
// in afterwards and pushed the card down (and while the page was still short it could not be scrolled far enough).
//
// Now: the page is scrolled only once the cards above the card have their data (or after `waitMs`: nothing waits for
// ever), and for the first seconds after that the card is put back in its place whenever the layout shifts. As soon as
// the owner scrolls or touches the page it is his, and nothing more is scrolled. The decisions are plain functions
// (tested in tools/shots/landon.test.mjs); `landOn` wires them to the page (driven in tools/shots/drive/landon.test.mjs).

export const LAND = {
  /** How long the first scroll waits for the cards above the card. */
  waitMs: 5_000,
  /** How long after it the card is kept in its place while the layout still shifts. */
  followMs: 12_000,
};

export interface Landing {
  startedAt: number;
  /** When the page was first scrolled to the card (null: not yet). */
  landedAt: number | null;
  /** Where the card stood on the screen, and how tall the page was, right after the last scroll. */
  top: number;
  height: number;
  /** The owner scrolled or touched, the time is up, or there is no such card: nothing more is done. */
  over: boolean;
}

export const landStart = (now: number): Landing => ({ startedAt: now, landedAt: null, top: 0, height: 0, over: false });

/**
 * One look at the page (every frame): `wait` — the cards above are not drawn yet; `scroll` — scroll to the card now (then
 * tell `landed` where it stands); `hold` — it is where it was put; `done` — nothing more is done.
 * `there`: the card is on the page; `ready`: the cards above it have their data; `top`, `height`: where it stands, and
 * the page's height.
 */
export function landStep(s: Landing, f: { now: number; there: boolean; ready: boolean; top: number; height: number }, o = LAND): 'wait' | 'scroll' | 'hold' | 'done' {
  if (s.over) return 'done';
  if (s.landedAt === null) {
    const late = f.now - s.startedAt >= o.waitMs;
    if (!f.there) {
      if (late) s.over = true;
      return late ? 'done' : 'wait';
    }
    return f.ready || late ? 'scroll' : 'wait';
  }
  if (f.now - s.landedAt >= o.followMs) {
    s.over = true;
    return 'done';
  }
  if (!f.there) return 'hold';
  // It was pushed away (a card above filled in), or the page grew (it may not have reached its place on a short page).
  return Math.abs(f.top - s.top) > 1 || f.height !== s.height ? 'scroll' : 'hold';
}

/** The page was scrolled to the card: where it stands now is its place. */
export function landed(s: Landing, now: number, top: number, height: number): void {
  s.landedAt ??= now;
  s.top = top;
  s.height = height;
}

/** The owner scrolled or touched the page: it is his. */
export function landQuit(s: Landing): void {
  s.over = true;
}

/**
 * Lands the page on the element with this id and keeps it there for the first seconds (see the top of this file).
 * `ready`: whether the cards above it have their data. One look per frame: a shift is put right before it is painted.
 * Returns what ends it (the page was left).
 */
export function landOn(id: string, ready: () => boolean, o = LAND): () => void {
  const s = landStart(Date.now());
  const owner = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const;
  const quit = () => landQuit(s);
  for (const ev of owner) window.addEventListener(ev, quit, { passive: true });
  let frame = 0;
  const stop = () => {
    landQuit(s);
    cancelAnimationFrame(frame);
    for (const ev of owner) window.removeEventListener(ev, quit);
  };
  // Whatever scrolls (the page scrolls inside `body` today): the taller of the two is the page's height.
  const height = () => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
  const look = () => {
    const el = document.getElementById(id);
    const act = landStep(s, { now: Date.now(), there: !!el, ready: !!el && ready(), top: el?.getBoundingClientRect().top ?? 0, height: height() }, o);
    if (act === 'done') return stop();
    if (act === 'scroll' && el) {
      el.scrollIntoView();
      landed(s, Date.now(), el.getBoundingClientRect().top, height());
    }
    frame = requestAnimationFrame(look);
  };
  frame = requestAnimationFrame(look);
  return stop;
}

/**
 * Whether every card above this element that draws nothing until its first answer has drawn (the boxes marked
 * `data-card-box`, Settings' `Answer`). A card with no box draws at once; one that grows later is put right by the follow.
 */
export function cardsAboveDrawn(id: string): boolean {
  const el = document.getElementById(id);
  if (!el) return false;
  for (const box of document.querySelectorAll('[data-card-box]')) {
    if (el.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_PRECEDING && box.childElementCount === 0) return false;
  }
  return true;
}
