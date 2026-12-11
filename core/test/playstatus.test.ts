import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failCode, playStatus, trackPlay } from '../src/tv/playstatus.ts';

const later = () => {
  let ok!: (v: unknown) => void;
  let no!: (e: unknown) => void;
  const p = new Promise((a, b) => ((ok = a), (no = b)));
  p.catch(() => {});
  return { p, ok, no };
};
const tick = () => new Promise((r) => setImmediate(r));

test('a play still turning the TV on reads as pending, then as its failure reason once it fails', async () => {
  const j = later();
  trackPlay('lg:a', '4711', j.p);
  assert.equal(playStatus('lg:a', '4711').state, 'pending');
  j.no(new Error('tv_off: wake-on-lan sent, no answer'));
  await tick();
  assert.deepEqual(playStatus('lg:a', '4711'), { state: 'failed', error: 'tv_off' });
});

test('a play that started reads as done', async () => {
  const j = later();
  trackPlay('lg:b', '1', j.p);
  j.ok({ player: 'x' });
  await tick();
  assert.equal(playStatus('lg:b', '1').state, 'done');
});

test('an older play on the same TV does not overwrite the newer one, and another item is not known', async () => {
  const old = later();
  const fresh = later();
  trackPlay('lg:c', '1', old.p);
  trackPlay('lg:c', '2', fresh.p);
  old.no(new Error('superseded'));
  await tick();
  assert.equal(playStatus('lg:c', '2').state, 'pending');
  // The page asks about its own item: the result of another one is not its answer.
  assert.equal(playStatus('lg:c', '1').state, 'unknown');
  assert.equal(playStatus('lg:none', '1').state, 'unknown');
});

test('a result is forgotten five minutes after the play ended', async () => {
  const j = later();
  let now = 1_000_000;
  trackPlay('lg:d', '1', j.p, () => now);
  j.no(new Error('plex_did_not_start'));
  await tick();
  now += 4 * 60_000;
  assert.equal(playStatus('lg:d', '1', () => now).state, 'failed');
  now += 2 * 60_000;
  assert.equal(playStatus('lg:d', '1', () => now).state, 'unknown');
});

test("a failed play has one short code, the same in the button's answer and in what the page reads later", () => {
  assert.equal(failCode(new Error('tv_off: wake-on-lan sent, no answer')), 'tv_off');
  assert.equal(failCode(new Error('player_gone')), 'player_gone');
  // A sentence with a space before any colon is not taken for a code up to that colon.
  assert.equal(failCode(new Error('connect ECONNREFUSED 192.168.0.5:3000')), 'connect');
  assert.equal(failCode('plain text'), 'plain');
});

test('plays that ended long ago are dropped when a new play begins: the list does not grow with every TV ever named', async () => {
  let t = 1_000_000;
  const now = () => t;
  const old = later();
  trackPlay('lg:old', '1', old.p, now);
  old.ok({});
  await tick();
  assert.equal(playStatus('lg:old', '1', now).state, 'done');
  t += 6 * 60_000;
  trackPlay('lg:new', '2', later().p, now);
  t -= 6 * 60_000; // back in time: an entry that was only hidden by its age would read 'done' again
  assert.equal(playStatus('lg:old', '1', now).state, 'unknown');
});
