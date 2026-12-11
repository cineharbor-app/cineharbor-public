import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietEvery } from '../../web/src/quietall.ts';

// How often Home and Settings ask Core about "Stop everything" (web/src/quietall.ts, used by useQuietAll).
// Each answer while idle reads qBittorrent's torrent list: Home, often open on a phone, asks no more than it
// did before its card (every 30 s) while nothing is under way.
test('Home asks about "Stop everything" every 30 seconds while nothing is under way, as it did before its card', () => {
  assert.equal(quietEvery('idle', true), 30_000);
  // No answer yet: as idle (the first look is made at once anyway).
  assert.equal(quietEvery(undefined, true), 30_000);
});

test('while a stop is under way Home asks every 15 seconds, and every 5 while the engines are stopped or started', () => {
  assert.equal(quietEvery('waiting', true), 15_000);
  assert.equal(quietEvery('stopped', true), 15_000);
  assert.equal(quietEvery('stopping', true), 5_000);
  assert.equal(quietEvery('starting', true), 5_000);
});

test('Settings asks as before: every 15 seconds, every 5 while the engines are stopped or started', () => {
  assert.equal(quietEvery('idle', false), 15_000);
  assert.equal(quietEvery(undefined, false), 15_000);
  assert.equal(quietEvery('waiting', false), 15_000);
  assert.equal(quietEvery('stopping', false), 5_000);
  assert.equal(quietEvery('starting', false), 5_000);
});
