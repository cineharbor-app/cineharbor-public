import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barItem, KEYBOARD_PX, measureView, takesTyping, type ViewMeasure } from '../../web/src/bottombar.ts';

// The bar at the bottom of a phone (web/src/components/BottomBar.tsx): which of its five items is marked, and
// when it hides for the keyboard.

test('the bar marks the item of the page one is on: Recently watched is in the bar, and "More" marks a page that lives under it, Not downloaded among them', () => {
  assert.equal(barItem('/'), 'home');
  assert.equal(barItem('/movies'), 'movies');
  assert.equal(barItem('/movies/603'), 'movies'); // a film's page is under Movies, as in the menu
  assert.equal(barItem('/tv'), 'tv');
  assert.equal(barItem('/tv/1396'), 'tv');
  assert.equal(barItem('/watched'), 'watched');
  for (const p of ['/skipped', '/organize', '/offline', '/settings']) assert.equal(barItem(p), 'more', p);
  assert.equal(barItem('/watchedx'), null);
  // A page of its own, reached from many places (a title not in the library, a title playing): nothing marked.
  assert.equal(barItem('/preview/movie/603'), null);
  assert.equal(barItem('/watch/123'), null);
  // Not fooled by a page whose name only starts the same.
  assert.equal(barItem('/moviesx'), null);
  assert.equal(barItem('/tvx/1'), null);
});

/**
 * One measure after another, as the page hears them: [width, visible height, shown again?, the focus in a field
 * that takes typing?]. Unless a step says otherwise the focus is in a field, as it is while a keyboard is up.
 */
function run(steps: [number, number, boolean?, boolean?][]) {
  let m: ViewMeasure | null = null;
  const up: boolean[] = [];
  for (const [w, h, shown, typing] of steps) {
    const r = measureView(m, w, h, shown ?? false, typing ?? true);
    m = r.measure;
    up.push(r.keyboard);
  }
  return up;
}

test('the bar hides while the visible part is much shorter than the window was (the keyboard), and comes back when it is not', () => {
  assert.equal(KEYBOARD_PX, 150);
  // 412 x 915: the keyboard takes 330 px, then Back closes it and leaves the focus in the field: the bar is back.
  assert.deepEqual(run([[412, 915], [412, 585], [412, 915]]), [false, true, false]);
  // The address bar of a browser sliding away or back moves the height by some 50-60 px: not the keyboard.
  assert.deepEqual(run([[412, 860], [412, 915], [412, 860]]), [false, false, false]);
  // The page loaded with the keyboard already up has nothing taller to compare with: the bar shows, and the
  // measure learns the full height when the keyboard closes.
  assert.deepEqual(run([[412, 585], [412, 915], [412, 585]]), [false, false, true]);
});

test('a turn of the phone starts the measure anew, so the shorter side is not read as a keyboard', () => {
  // Portrait 412 x 915, turned to 915 x 412: 503 px shorter, and no keyboard.
  assert.deepEqual(run([[412, 915], [915, 412]]), [false, false]);
  // The keyboard in landscape is measured against the landscape height, and back in portrait against portrait.
  assert.deepEqual(run([[412, 915], [915, 412], [915, 200], [915, 412], [412, 915], [412, 585]]), [false, false, true, false, false, true]);
});

test('a page shown again starts the measure anew: a split screen chosen meanwhile is not read as a keyboard', () => {
  // Full screen 412 x 915; the owner goes to the list of apps and puts CineHarbor in the top half (same width,
  // 440 px high). The page was hidden in between and is shown again: the shorter window is the new full height.
  assert.deepEqual(run([[412, 915], [412, 440, true]]), [false, false]);
  // Then the keyboard in that half is still seen.
  assert.deepEqual(run([[412, 915], [412, 440, true], [412, 200]]), [false, false, true]);
});

test('the bar hides only while the owner is typing: a shorter window with nothing to type in is not a keyboard', () => {
  // The four together, from 412 x 915: [shorter by 330 px?] x [the focus in a field that takes typing?].
  assert.deepEqual(run([[412, 915, false, true], [412, 585, false, true]]), [false, true], 'shorter, typing: the keyboard');
  // A split screen's divider dragged, or something a phone's browser does that nobody measured: on a phone the bar
  // is the only way to another page, and it must not go.
  assert.deepEqual(run([[412, 915, false, false], [412, 585, false, false]]), [false, false], 'shorter, nothing to type in');
  // The phone's Back closed the keyboard and left the focus in the field: the full height is back, so is the bar.
  assert.deepEqual(run([[412, 915, false, true], [412, 915, false, true]]), [false, false], 'full height, typing');
  assert.deepEqual(run([[412, 915, false, false], [412, 915, false, false]]), [false, false], 'full height, nothing to type in');
  // The focus moving while the height stays: off the field to a button (the keyboard on its way down) shows the
  // bar; back into a field hides it again. The tallest height is kept all along.
  assert.deepEqual(run([[412, 915, false, true], [412, 585, false, true], [412, 585, false, false], [412, 585, false, true]]), [false, true, false, true]);
});

test('the keyboard rule takes exactly 150 px shorter as the keyboard, and 149 px as not', () => {
  assert.deepEqual(run([[412, 915], [412, 915 - KEYBOARD_PX]]), [false, true]);
  assert.deepEqual(run([[412, 915], [412, 915 - KEYBOARD_PX + 1]]), [false, false]);
});

test('what takes typing: a text field, a text area, an editable part; not a button, a checkbox or a list', () => {
  const input = (type: string | undefined, more: object = {}) => ({ tagName: 'INPUT', type, ...more });
  // A field the phone's keyboard comes up for.
  for (const type of [undefined, '', 'text', 'search', 'email', 'number', 'password', 'tel', 'url', 'TEXT']) assert.equal(takesTyping(input(type)), true, `input ${type}`);
  assert.equal(takesTyping({ tagName: 'TEXTAREA' }), true);
  assert.equal(takesTyping({ tagName: 'DIV', isContentEditable: true }), true);
  // Pressed, ticked or chosen from a list: no keyboard.
  for (const type of ['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image', 'hidden', 'date', 'time']) assert.equal(takesTyping(input(type)), false, `input ${type}`);
  for (const tagName of ['BUTTON', 'SELECT', 'A', 'DIV', 'BODY']) assert.equal(takesTyping({ tagName }), false, tagName);
  // A field that cannot be typed in: no keyboard either.
  assert.equal(takesTyping(input('text', { readOnly: true })), false);
  assert.equal(takesTyping(input('text', { disabled: true })), false);
  assert.equal(takesTyping({ tagName: 'TEXTAREA', readOnly: true }), false);
  // Nothing has the focus.
  assert.equal(takesTyping(null), false);
});
