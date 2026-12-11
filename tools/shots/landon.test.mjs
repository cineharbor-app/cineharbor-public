// Landing on one card of a long page from a link (web/src/landon.ts): Home's "Copying the library to …" bar opens
// Settings at "Move library to another disk". The owner, Nov 23: it landed somewhere else each time — the page was
// scrolled once, 0.4 s after it opened, and the cards above filled in afterwards and pushed the card away.
// The decisions are plain functions, tested here; the wiring is driven in tools/shots/drive/landon.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAND, landStart, landStep, landed, landQuit } from '../../web/src/landon.ts';

const at = (now, o = {}) => ({ now, there: true, ready: true, top: 80, height: 3000, ...o });

test('the page is scrolled to the card only once the cards above it have their data, and after five seconds whatever they have', () => {
  const s = landStart(0);
  assert.equal(landStep(s, at(100, { ready: false })), 'wait');
  assert.equal(landStep(s, at(2000, { ready: false })), 'wait');
  assert.equal(landStep(s, at(2100)), 'scroll', 'the cards above have drawn');
  const late = landStart(0);
  assert.equal(landStep(late, at(LAND.waitMs - 1, { ready: false })), 'wait');
  assert.equal(landStep(late, at(LAND.waitMs, { ready: false })), 'scroll', 'nothing waits for ever: a card that never draws does not keep the page at its top');
});

test('after landing, the card is put back in its place whenever the layout shifts, for the first seconds only', () => {
  const s = landStart(0);
  assert.equal(landStep(s, at(500)), 'scroll');
  landed(s, 500, 80, 3000);
  assert.equal(landStep(s, at(600)), 'hold', 'nothing moved: nothing is scrolled');
  // A card above filled in: the card stands lower now.
  assert.equal(landStep(s, at(900, { top: 420, height: 3340 })), 'scroll');
  landed(s, 900, 80, 3340);
  assert.equal(landStep(s, at(950, { height: 3340 })), 'hold');
  // The page was too short to bring the card to the top, and grew below it: scrolled again, though the card did not move.
  assert.equal(landStep(s, at(1200, { height: 3900 })), 'scroll');
  landed(s, 1200, 80, 3900);
  // Past the first seconds the page is left alone, whatever shifts.
  assert.equal(landStep(s, at(500 + LAND.followMs, { top: 700, height: 4400 })), 'done');
  assert.equal(landStep(s, at(500 + LAND.followMs + 50, { top: 900 })), 'done');
});

test('as soon as the owner scrolls or touches the page, it is his: nothing more is scrolled, before the landing or after it', () => {
  const before = landStart(0);
  assert.equal(landStep(before, at(100, { ready: false })), 'wait');
  landQuit(before);
  assert.equal(landStep(before, at(200)), 'done', 'he went somewhere himself before the page was scrolled');
  const after = landStart(0);
  landStep(after, at(100));
  landed(after, 100, 80, 3000);
  landQuit(after);
  assert.equal(landStep(after, at(300, { top: 600, height: 3600 })), 'done');
});

test('a link to a card that is not on the page scrolls nothing and ends', () => {
  const s = landStart(0);
  assert.equal(landStep(s, at(100, { there: false, ready: false })), 'wait', 'it may still be drawn');
  assert.equal(landStep(s, at(LAND.waitMs, { there: false, ready: false })), 'done');
  // A card that left the page after the landing (the page changed under it): held, not scrolled to nothing.
  const gone = landStart(0);
  landStep(gone, at(100));
  landed(gone, 100, 80, 3000);
  assert.equal(landStep(gone, at(200, { there: false })), 'hold');
});
