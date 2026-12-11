/**
 * The plain rules of a sheet, the list of actions that slides up from the bottom of a phone
 * (`components/Sheet.tsx`). Without React, so they are tested from core/test/sheet.test.ts.
 */

/** How long a sheet that has just opened takes no tap and no Enter, on its rows and on the dimmed part. */
export const SHEET_GUARD_MS = 400;

/**
 * Does the sheet take a tap (or an Enter) now? Not in its first 400 ms: the owner taps twice, and the second tap
 * of a double tap on what opened the sheet lands on the sheet, which slid up under the finger (on a row it would
 * press it, on the dimmed part close the sheet at once). A held Enter repeats the same way.
 */
export const sheetTakes = (openedAt: number, now: number) => now - openedAt >= SHEET_GUARD_MS;

type Focusable = { isConnected: boolean; disabled?: boolean; getClientRects(): { length: number } };

/**
 * Where the focus goes when a sheet closes: back to what opened it when the sheet closed on the same page and
 * that element is still there, on and drawn (a card can leave the list meanwhile, the bar hides for the
 * keyboard); to nobody when a row left for another page (the new page starts from its own top).
 */
export function focusBackTo<T extends Focusable>(opener: T | null, how: 'closed' | 'left'): T | null {
  if (how === 'left' || !opener || !opener.isConnected || opener.disabled) return null;
  return opener.getClientRects().length > 0 ? opener : null;
}

/**
 * The page behind an overlay does not scroll. One lock shared by every overlay that takes it (counted), so one
 * that closes never frees the page under another still open, and what the page had before is put back by the last.
 */
export function pageScrollLock(style: { overflow: string }) {
  let holders = 0;
  let before = '';
  return () => {
    if (holders++ === 0) {
      before = style.overflow;
      style.overflow = 'hidden';
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--holders === 0) style.overflow = before;
    };
  };
}

/** Is a row's page the one on the screen? The same rule marks the row (`aria-current`) and makes it only close. */
export const rowHere = (pathname: string, to: string) => pathname === to;

/**
 * What a tap on a row does. A row whose page is the one on the screen only closes the sheet: leaving for it would
 * put a second entry of the same page in the history, and the next Back would seem to do nothing (the released
 * version's tab of the page one is on added none). A row to another page goes there; a row with no page acts.
 */
export function rowPress(pathname: string, to: string | undefined): 'close' | 'go' | 'act' {
  if (to === undefined) return 'act';
  return rowHere(pathname, to) ? 'close' : 'go';
}
