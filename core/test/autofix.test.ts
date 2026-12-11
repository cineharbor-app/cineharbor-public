import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFix, fixesSince, recordFix } from '../src/system/autofix.ts';

test('autofix: classifies and counts what was fixed', () => {
  const store = new Map<string, unknown>();
  const state = { get: <T,>(k: string) => (store.get(k) as T) ?? null, set: (k: string, v: unknown) => void store.set(k, v) };
  assert.equal(classifyFix('Fake release removed (a program, not a video) and blocked — searching again: X'), 'fake');
  assert.equal(classifyFix('A private site helper: added X'), null);
  const now = Date.now();
  recordFix(state, 'Fake release removed … X', now);
  recordFix(state, 'Fake release removed … Y', now);
  recordFix(state, 'Dead download replaced (searching for another release): Z', now);
  recordFix(state, 'Plex: scanned 1 new folder(s)', now);
  assert.deepEqual(fixesSince(state, now - 1000), { fake: 2, dead: 1 });
});

test('engines that Self-heal tries to start again count as fixed once, when they work again — not at every try', async (t) => {
  const { startSelfHeal } = await import('../src/stack/watchdog.ts');
  const store = new Map<string, unknown>();
  const state = { get: <T,>(k: string) => (store.get(k) as T) ?? null, set: (k: string, v: unknown) => void store.set(k, v) };
  let phase = 'error';
  let applies = 0;
  const stack = { status: async () => ({ phase, error: 'vpn_connect_failed' }), apply: () => void applies++, subtitlesPending: false };
  t.after(startSelfHeal(stack as never, { get: () => ({ setupComplete: true }) } as never, (m) => recordFix(state, m), 10));
  while (applies < 3) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(fixesSince(state, 0), {}, 'three tries that failed fixed nothing');
  phase = 'ready';
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fixesSince(state, 0), { engines: 1 });
});

// Self-heal's log is the one that also counts what was fixed, in the database. With the Mac's disk full that
// write throws: it must not end Core (an unhandled rejection does), every ten minutes after each restart.
test('a log write that throws inside Self-heal does not become an unhandled rejection', async () => {
  const { startSelfHeal } = await import('../src/stack/watchdog.ts');
  const seen: unknown[] = [];
  const onUnhandled = (err: unknown) => void seen.push(err);
  // The test runner turns an unhandled rejection into a failure of its own; listen for it instead.
  const before = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  const stack = {
    subtitlesPending: true,
    status: async () => ({ phase: 'ready' }),
    configureSubtitles: async () => {},
    apply: () => {},
  };
  const settings = { get: () => ({ setupComplete: true }) };
  const stop = startSelfHeal(stack as never, settings as never, () => {
    throw new Error('database or disk is full');
  }, 20);
  await new Promise((r) => setTimeout(r, 120));
  stop();
  await new Promise((r) => setTimeout(r, 20));
  process.removeListener('unhandledRejection', onUnhandled);
  for (const l of before) process.on('unhandledRejection', l as never);
  assert.equal(seen.length, 0, `unhandled rejection(s) from Self-heal: ${seen.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')}`);
});

test("the engines' host restarted by Core and answering again is counted among the engines fixed by themselves", () => {
  assert.equal(classifyFix("The engines' host was restarted and answers again (restart at 10:20 UTC, quit when asked, docker after 40 s, engines up; 95 s in all)"), 'engines');
  assert.equal(classifyFix("Engines' host restart at 10:20 UTC failed (docker_not_back); 300 s in all"), null);
});
