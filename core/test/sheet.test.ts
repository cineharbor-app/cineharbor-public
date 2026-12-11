import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHEET_GUARD_MS, sheetTakes, focusBackTo, pageScrollLock, rowHere, rowPress } from '../../web/src/sheet.ts';

// The plain rules of the sheet that slides up (web/src/components/Sheet.tsx): its first 400 ms, where the focus
// goes when it closes, and the page's scroll lock it shares with any other overlay.

test('a sheet takes no tap and no Enter in its first 400 ms: the second tap of a double tap on what opened it presses nothing', () => {
  const opened = 50_000;
  assert.equal(SHEET_GUARD_MS, 400);
  // The second tap of a double tap comes some 100-300 ms after the first, which opened the sheet.
  for (const after of [0, 120, 300, 399]) assert.equal(sheetTakes(opened, opened + after), false, `${after} ms`);
  for (const after of [400, 401, 5_000]) assert.equal(sheetTakes(opened, opened + after), true, `${after} ms`);
  // A clock that went back (the phone set its time) is not a reason to take a tap.
  assert.equal(sheetTakes(opened, opened - 10_000), false);
});

/** An element as the rule sees it: in the page or not, off or not, drawn or not. */
const el = (o: { isConnected?: boolean; disabled?: boolean; drawn?: boolean } = {}) => ({
  isConnected: o.isConnected ?? true,
  disabled: o.disabled,
  getClientRects: () => ({ length: o.drawn === false ? 0 : 1 }),
});

test('a sheet closed on the page gives the focus back to what opened it; one left for another page gives it to nobody', () => {
  const more = el();
  assert.equal(focusBackTo(more, 'closed'), more);
  // A row that leads to another page: the new page starts from its own top, not from a button of the old one.
  assert.equal(focusBackTo(more, 'left'), null);
});

test('the focus goes back only to an opener still in the page, still on and still drawn', () => {
  // The card that opened it went from the list meanwhile.
  assert.equal(focusBackTo(el({ isConnected: false }), 'closed'), null);
  // Its button was turned off meanwhile.
  assert.equal(focusBackTo(el({ disabled: true }), 'closed'), null);
  // The bar is hidden (the keyboard is up, or the window became a computer's width): not drawn.
  assert.equal(focusBackTo(el({ drawn: false }), 'closed'), null);
  // Nothing had the focus when it opened.
  assert.equal(focusBackTo(null, 'closed'), null);
});

test('the page behind stays still while any overlay holds the scroll lock, and moves again only when the last lets go', () => {
  const style = { overflow: 'auto' };
  const lock = pageScrollLock(style);
  const sheet = lock();
  assert.equal(style.overflow, 'hidden');
  const panel = lock(); // another overlay (the mini player's panel) takes it too
  sheet();
  assert.equal(style.overflow, 'hidden', 'the first to let go must not free the page under the other');
  sheet(); // a second release of the same hold counts once
  assert.equal(style.overflow, 'hidden');
  panel();
  assert.equal(style.overflow, 'auto', 'what the page had before is put back');
  // Taken again later: the same.
  const again = lock();
  assert.equal(style.overflow, 'hidden');
  again();
  assert.equal(style.overflow, 'auto');
});

test('a row whose page is the one on the screen only closes the sheet: no second entry of that page, so the next Back leaves it', () => {
  // On Settings, "More" and then "Settings": the released version's tab of the page one is on added no entry.
  assert.equal(rowPress('/settings', '/settings'), 'close');
  // A row to another page leaves for it (through the helper's one way, in place of the sheet's entry).
  assert.equal(rowPress('/movies/7', '/settings'), 'go');
  assert.equal(rowPress('/watched', '/settings'), 'go');
  // A row that acts (the language) acts, whatever the page.
  assert.equal(rowPress('/settings', undefined), 'act');
  // The row that only closes is the row that is marked: one rule for both.
  for (const [path, to] of [['/settings', '/settings'], ['/watched', '/watched'], ['/organize', '/organize'], ['/settings', '/watched'], ['/', '/settings'], ['/settingsx', '/settings']] as const)
    assert.equal(rowPress(path, to) === 'close', rowHere(path, to), `${path} ${to}`);
  // Not fooled by a page whose name only starts the same.
  assert.equal(rowHere('/settingsx', '/settings'), false);
});
