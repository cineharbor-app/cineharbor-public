import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-holds-')) + '/data';

type SM = {
  apply: () => void;
  applyAndWait: () => Promise<void>;
  hold: (r: string) => Promise<void>;
  release: (r: string) => Promise<void>;
  holds: () => string[];
  doApply: () => Promise<void>;
  stop: () => Promise<void>;
};

async function make() {
  const { StackManager } = await import('../src/stack/manager.ts');
  const sm = new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM;
  const runs: string[] = [];
  let gate: (() => void) | null = null;
  sm.doApply = async () => {
    runs.push('start');
    await new Promise<void>((r) => (gate = r));
    runs.push('end');
  };
  sm.stop = async () => void runs.push('stop');
  (sm as unknown as { syncForwardedPort: () => Promise<void> }).syncForwardedPort = async () => {};
  return { sm, runs, open: () => gate?.() };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('stopping the engines leaves the remote-access tunnel running (the owner must still reach CineHarbor from outside)', async () => {
  const { stoppable } = await import('../src/stack/manager.ts');
  assert.deepEqual(stoppable(['gluetun', 'qbittorrent', 'sonarr', 'cloudflared']), ['gluetun', 'qbittorrent', 'sonarr']);
  assert.deepEqual(stoppable(['qbittorrent', 'sonarr']), [], 'no tunnel: everything is stopped, as before');
});

test('a start asked for while one runs is not lost: it runs again afterwards', async () => {
  const { sm, runs, open } = await make();
  sm.apply();
  await tick();
  sm.apply(); // e.g. a disk added while the engines were starting
  open();
  await tick();
  open();
  await tick();
  assert.deepEqual(runs, ['start', 'end', 'start', 'end']);
});

test('held engines: nothing starts them (button, retry, restart) until released; hold waits for a start in progress', async () => {
  const { sm, runs, open } = await make();
  sm.apply();
  await tick();
  const held = sm.hold('library_switch');
  await tick();
  assert.deepEqual(runs, ['start']); // the stop waits for the start in progress…
  open();
  await held;
  assert.deepEqual(runs, ['start', 'end', 'stop']); // …then stops it
  sm.apply();
  await tick();
  assert.deepEqual(runs, ['start', 'end', 'stop']); // held: not started
  assert.deepEqual(sm.holds(), ['library_switch']); // kept on disk (a restart keeps it too)
  const back = sm.release('library_switch');
  await tick();
  open();
  await back;
  assert.deepEqual(runs, ['start', 'end', 'stop', 'start', 'end']);
  assert.deepEqual(sm.holds(), []);
});

test('with a library disk missing, several starts (Self-heal, buttons) still give one check a minute, not one more each', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { StackManager } = await import('../src/stack/manager.ts');
  const sm = new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM;
  let runs = 0;
  sm.doApply = async () => {
    runs++;
    throw new Error('library_disk_missing: Fast SSD');
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  sm.apply();
  await flush();
  // Self-heal and the owner start it again, at other seconds than the waiting check.
  for (let k = 0; k < 3; k++) {
    t.mock.timers.tick(7_000);
    await flush();
    sm.apply();
    await flush();
  }
  const before = runs;
  for (let s = 0; s < 60; s++) {
    t.mock.timers.tick(1_000);
    await flush();
  }
  assert.equal(runs - before, 1);
});
