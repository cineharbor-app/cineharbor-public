// The page's side of the Android app (web/src/app/androidApp.ts): when the mini player asks the app to look again
// at its address and sign-in. A plain function with no React and no page, tested here next to the screens' other
// plain tests (Node 22.18 or later reads the TypeScript file as it is).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookAgainDue, LOOK_AGAIN_MS, lookWithLimit, LOOK_LIMIT_MS } from '../../web/src/app/androidApp.ts';

/** Feeds a streak of failed looks every [every] ms from 0, as MiniPlayer's load does; gives when the app was asked. */
function streak(looks, every) {
  let missed = 0;
  let lastAsk = null;
  const asked = [];
  for (let i = 0; i < looks; i++) {
    const now = i * every;
    missed++;
    if (lookAgainDue(missed, lastAsk, now)) {
      lastAsk = now;
      asked.push(now);
    }
  }
  return asked;
}

test('a page whose looks keep failing asks the app again every thirty seconds', () => {
  // Every 3 s (something plays): the second failed look asks, then one ask every 30 s for as long as it fails.
  assert.deepEqual(streak(25, 3000), [3000, 33000, 63000]);
  // Every 15 s (nothing plays): the same, at the pace of the looks.
  assert.deepEqual(streak(8, 15000), [15000, 45000, 75000, 105000]);
  assert.equal(LOOK_AGAIN_MS, 30_000);
});

test('a look that gets an answer ends the streak\'s asking', () => {
  // One failed look is not a streak: nothing is asked.
  assert.equal(lookAgainDue(1, null, 0), false);
  // An answer sets the count back to 0: nothing is asked, whenever the last ask was.
  assert.equal(lookAgainDue(0, null, 100_000), false);
  assert.equal(lookAgainDue(0, 0, 100_000), false);
  // The next streak (MiniPlayer forgets the last ask with the answer) asks at its second failed look, at once.
  assert.equal(lookAgainDue(2, null, 40_000), true);
});

// ---------- the look's time limit ----------

/** A home that takes the connection and never answers: a fetch that never settles, and one that ends only when aborted (as the browser's does). */
const never = () => new Promise(() => {});
const untilAborted = (_url, init) =>
  new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
/** The status came, and the body never does. */
const bodyNever = async () => ({ ok: true, json: never });

/**
 * MiniPlayer's loop as it treats each look (load): no answer counts as a missed look, and two in a row ask the app
 * (lookAgainDue). [looks] looks with the given fetch and limit; gives how long each took and when the app was asked.
 */
async function loop(looks, limit, doFetch) {
  let missed = 0;
  let lastAsk = null;
  const took = [];
  const asked = [];
  for (let i = 0; i < looks; i++) {
    const start = Date.now();
    const answer = await lookWithLimit('/api/tvs/now', limit, doFetch);
    took.push(Date.now() - start);
    if (answer) {
      missed = 0;
      lastAsk = null;
      continue;
    }
    missed++;
    if (lookAgainDue(missed, lastAsk, i * 30_000)) {
      lastAsk = i * 30_000;
      asked.push(i);
    }
  }
  return { took, asked };
}

test('a look that never answers ends as a missed look within the limit, and the second such look asks the app', { timeout: 5_000 }, async () => {
  for (const doFetch of [never, untilAborted, bodyNever]) {
    const { took, asked } = await loop(4, 40, doFetch);
    // The loop goes on: every look ended, each within the limit (and a little for the timer).
    assert.equal(took.length, 4);
    for (const ms of took) assert.ok(ms >= 35 && ms < 1_000, `a look took ${ms} ms`);
    // The second missed look asks the app to look again; the next ask comes 30 s later by the page's clock.
    assert.deepEqual(asked, [1, 2, 3]);
  }
});

test('a look that answers in time is the answer, and a failed one is a missed look at once', { timeout: 5_000 }, async () => {
  const ok = async () => ({ ok: true, json: async () => [{ player: 'tv1' }] });
  assert.deepEqual(await lookWithLimit('/api/tvs/now', 1_000, ok), { data: [{ player: 'tv1' }] });
  // A body cut on the way: an answer with nothing in it (MiniPlayer then shows nothing new), as before.
  assert.deepEqual(await lookWithLimit('/api/tvs/now', 1_000, async () => ({ ok: true, json: async () => { throw new Error('cut'); } })), { data: null });
  assert.equal(await lookWithLimit('/api/tvs/now', 1_000, async () => ({ ok: false, json: async () => null })), null);
  assert.equal(await lookWithLimit('/api/tvs/now', 1_000, async () => { throw new TypeError('Failed to fetch'); }), null);
  // The limit sits above an ordinary look (two Plex requests of 10 s each, the TV's volume on a kept connection, the
  // hop through the outside address), not above everything the route can take: with Plex hanging for minutes every
  // look can miss (docs/STATE-MACHINES.md, 15.4 I4).
  assert.equal(LOOK_LIMIT_MS, 30_000);
});

test('a look that is given up really ends its request: the request got the signal, and the signal is aborted at the limit', { timeout: 5_000 }, async () => {
  // Given up without ending its request, every missed look would leave one more request open on a home that hangs.
  for (const hang of [never, bodyNever]) {
    const signals = [];
    let abortedAfter = null;
    const start = Date.now();
    const doFetch = (url, init) => {
      signals.push(init?.signal);
      init?.signal?.addEventListener('abort', () => { abortedAfter = Date.now() - start; });
      return hang(url, init);
    };
    const look = lookWithLimit('/api/tvs/now', 60, doFetch);
    // Before the limit the request runs on.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(signals.length, 1);
    assert.ok(signals[0] instanceof AbortSignal, 'the request got a signal');
    assert.equal(signals[0].aborted, false);
    // At the limit the look ends as a missed look, and its request is aborted with it.
    assert.equal(await look, null);
    assert.equal(signals[0].aborted, true);
    assert.ok(abortedAfter !== null && abortedAfter >= 55 && abortedAfter < 1_000, `aborted after ${abortedAfter} ms`);
  }
});
