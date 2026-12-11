import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLIGHT_GIVE_UP_MS, notKnownOf, pollFlight, pressAllowed, STALE_SEEK_MS } from '../../web/src/pollflight.ts';

test("a page's repeated look does not send a second request while the first is still out", () => {
  let now = 0;
  const f = pollFlight(() => now);
  const first = f.start();
  assert.ok(first);
  now += 5_000;
  assert.equal(f.start(), null, 'the tick is skipped');
  first();
  assert.ok(f.start(), 'after the answer the next look goes out');
});

test('a look that never comes back holds the next ones only for half a minute, and coming back late it does not free the look after it', () => {
  let now = 0;
  const f = pollFlight(() => now);
  const lost = f.start()!;
  now += FLIGHT_GIVE_UP_MS;
  const next = f.start();
  assert.ok(next, 'given up on: the next look goes out');
  lost();
  assert.equal(f.start(), null, 'the next one is still out');
  next();
  assert.ok(f.start());
});

test('a jump is sent only from a panel that read the position in the last fifteen seconds; any other press is always sent', () => {
  assert.equal(pressAllowed('seek', STALE_SEEK_MS + 1), false);
  assert.equal(pressAllowed('skip', 60_000), false);
  assert.equal(pressAllowed('seek', STALE_SEEK_MS), true);
  assert.equal(pressAllowed('skip', 3_000), true);
  for (const a of ['pause', 'play', 'stop', 'volume', 'subtitle', 'power', 'next']) assert.equal(pressAllowed(a, 600_000), true, a);
});

test('what a list could not find out is read from its header; no header means everything is known', () => {
  assert.deepEqual(notKnownOf('library,downloads'), ['library', 'downloads']);
  assert.deepEqual(notKnownOf('downloads'), ['downloads']);
  assert.deepEqual(notKnownOf(null), []);
  assert.deepEqual(notKnownOf(''), []);
});

test("a title's page offers what starts a download only while its downloads' part is known", async () => {
  const { downloadsKnown } = await import('../../web/src/pollflight.ts');
  assert.equal(downloadsKnown({ notKnown: ['downloads'] }), false);
  assert.equal(downloadsKnown({ notKnown: [] }), true);
  assert.equal(downloadsKnown({}), true);
  assert.equal(downloadsKnown(null), true);
});
