import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterRestart, askRestart } from '../../web/src/restartstage.ts';

/** A look that left after the restart request was answered (at 2 s): the cases below are about its answer alone. */
const answered = (s: Parameters<typeof afterRestart>[0], timedOut: boolean) => afterRestart(s, timedOut, 5000, 2000);

// The button of "Restart & reconfigure engines" (web/src/restartstage.ts, SettingsPage.tsx): no React, so it runs here.
test('the restart button says it is restarting until the start it asked for has ended, then that the engines are up', () => {
  // Core keeps the last phase ("ready") until the new start reaches Docker: only `applying` tells the start runs.
  assert.equal(answered({ phase: 'ready', applying: true }, false), 'restarting');
  assert.equal(answered({ phase: 'configuring', applying: true }, false), 'restarting');
  // No answer (Core busy, the connection gone a moment): still restarting, as far as anyone knows.
  assert.equal(answered(null, false), 'restarting');
  assert.equal(answered({ phase: 'ready', applying: false }, false), 'up');
});

test('a restart that ends in an error, or never ends, gives the button back (the engines card above says why)', () => {
  assert.equal(answered({ phase: 'error', applying: false }, false), 'idle');
  assert.equal(answered({ phase: 'idle', applying: false }, false), 'idle');
  assert.equal(answered({ phase: 'pulling', applying: true }, true), 'idle');
  assert.equal(answered(null, true), 'idle');
});

test('a look at the engines that left before the restart request was answered decides nothing: the button never says "up" before its restart began', () => {
  // Away from home the POST can reach Core after a look: that look reads the "ready" from before the restart.
  const before = { phase: 'ready', applying: false };
  assert.equal(afterRestart(before, false, 1000, null), 'restarting'); // the request not answered yet
  assert.equal(afterRestart(before, false, 1000, 2000), 'restarting'); // the look left before the answer
  assert.equal(afterRestart({ phase: 'error', applying: false }, false, 1000, 2000), 'restarting');
  // A look that left once the request was answered decides, as before.
  assert.equal(afterRestart(before, false, 5000, 2000), 'up');
  assert.equal(afterRestart({ phase: 'error', applying: false }, false, 5000, 2000), 'idle');
  // Nothing waits for ever: past the limit the button is given back whatever the look.
  assert.equal(afterRestart(before, true, 1000, null), 'idle');
});

test('a restart request that never settles is given up at its limit: the button says there was no answer instead of "Restarting…" for ever', async () => {
  let aborted = false;
  // A request nobody answers and nothing ends, not even its own abort.
  const never = (signal: AbortSignal) => {
    signal.addEventListener('abort', () => (aborted = true));
    return new Promise<{ ok: true }>(() => {});
  };
  const began = Date.now();
  assert.equal(await askRestart(never, 40), null);
  assert.ok(Date.now() - began < 2000, 'given up at the limit');
  assert.equal(aborted, true, 'the request is told to stop: one that has not left yet never does');
});

test('a restart request that is answered gives its answer, and one that fails gives none', async () => {
  assert.deepEqual(await askRestart(async () => ({ ok: true as const, held: ['stop_everything'] }), 1000), { ok: true, held: ['stop_everything'] });
  assert.equal(await askRestart(async () => Promise.reject(new Error('fetch failed')), 1000), null);
});
