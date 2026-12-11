/**
 * Where a new page starts (docs/STATE-MACHINES.md 14.17). The page scrolls inside `body`, and nothing else ever puts
 * it back to the top: without this, a page opened from the bar or the side menu started wherever the page before
 * was scrolled to. Plain, so its plain tests can say the rule (core/test/pagetop.test.ts).
 */

/** How the router moved: a link, a card, a menu item or a row (`PUSH`, `REPLACE`), or Back and Forward (`POP`). */
export type Move = 'PUSH' | 'REPLACE' | 'POP';

/** The page itself: the path without a place inside it (`#…`) or a query (`?…`). */
const pageOf = (path: string) => path.replace(/[?#].*$/, '');

/**
 * Whether the page goes to its top: when the page itself moved to another path. Back and Forward are left as they are
 * (the page keeps the scroll it has); the same path again (a place inside the page, the item of the page one is on)
 * moves nothing.
 */
export function startsAtTop(move: Move, from: string, to: string): boolean {
  return move !== 'POP' && pageOf(from) !== pageOf(to);
}
