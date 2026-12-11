// When the page asks Core again about the newest Android app (web/src/app/latestAndroid.ts nextAsk): a plain function,
// tested next to the screens' other plain tests. After a Mac update the card said 1.8.1 was the latest while 1.8.2 was out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askOnShow, LATEST, nextAsk } from '../../web/src/app/latestAndroid.ts';

test('an answer from a Core that just started, or from a Core of another version than before, is asked again in two minutes, fresh', () => {
  assert.deepEqual(nextAsk({ answer: { available: true, version: '1.8.1', core: '0.9.300', checkAgainSoon: true }, failed: false, coreBefore: null }), { inMs: LATEST.soonMs, fresh: true });
  assert.deepEqual(nextAsk({ answer: { available: true, version: '1.8.1', core: '0.9.300' }, failed: false, coreBefore: '0.9.299' }), { inMs: LATEST.soonMs, fresh: true });
  assert.deepEqual(nextAsk({ answer: { available: true, version: '1.8.1', core: '0.9.300' }, failed: false, coreBefore: '0.9.300' }), { inMs: LATEST.everyMs, fresh: false });
  assert.deepEqual(nextAsk({ answer: null, failed: true, coreBefore: '0.9.300' }), { inMs: LATEST.retryMs, fresh: false });
  assert.equal(LATEST.soonMs, 120_000);
  assert.equal(LATEST.everyMs, 600_000);
});

test('a page shown again asks at once, unless it asked a moment ago', () => {
  assert.equal(askOnShow(0, 10 * 60_000), true);
  assert.equal(askOnShow(100_000, 100_000 + LATEST.againMs - 1), false);
  assert.equal(askOnShow(100_000, 100_000 + LATEST.againMs), true);
});
