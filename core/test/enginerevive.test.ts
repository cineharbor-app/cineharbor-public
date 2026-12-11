import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-revive-')) + '/data';

// The owner's morning (Nov 15): the download program had no network after an update, the watchdog restarted
// it, the restart stopped it and never started it — and nothing looked again. The lists waited on it.

type Container = { service: string; state: string; health: string };
type SM = {
  phase: string;
  running: Promise<void> | null;
  restartService: (name: string) => Promise<void>;
  reviveDownloads: () => Promise<boolean>;
  hold: (r: string) => Promise<void>;
  stop: () => Promise<void>;
  dockerCmd: (args: string[]) => Promise<string>;
  viewDocker: () => Promise<{ dockerRunning: boolean; containers: Container[] }>;
};

async function make(opts: { state?: string; restartFails?: boolean; docker?: boolean; listed?: boolean } = {}) {
  const { StackManager } = await import('../src/stack/manager.ts');
  const sm = new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM;
  const calls: string[] = [];
  const world = { state: opts.state ?? 'running', onRestart: null as null | (() => Promise<void>), onStart: null as null | (() => Promise<void>), onStop: null as null | (() => Promise<void>) };
  // The holds are kept in the data folder, which the tests of this file share: each world starts with none.
  (sm as unknown as { setHolds: (h: string[]) => void }).setHolds([]);
  sm.phase = 'ready';
  (sm as unknown as { stopContainers: () => Promise<void> }).stopContainers = async () => {
    await world.onStop?.();
  };
  sm.dockerCmd = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'restart') {
      world.state = 'exited'; // the stop half always works here
      await world.onRestart?.();
      if (opts.restartFails) throw new Error('docker restart cineharbor-qbittorrent timed out after 5 minutes');
      world.state = 'running';
    }
    if (args[0] === 'start') {
      await world.onStart?.();
      world.state = 'running';
    }
    if (args[0] === 'stop') world.state = 'exited';
    return '';
  };
  sm.viewDocker = async () => ({
    dockerRunning: opts.docker !== false,
    containers: opts.listed === false ? [] : [{ service: 'qbittorrent', state: world.state, health: '' }, { service: 'sonarr', state: 'running', health: '' }],
  });
  return { sm, calls, world };
}

test('a restart that stopped the download program and did not start it is followed by a start', async () => {
  const { sm, calls, world } = await make({ restartFails: true });
  await sm.restartService('qbittorrent');
  assert.deepEqual(calls, ['restart cineharbor-qbittorrent', 'start cineharbor-qbittorrent']);
  assert.equal(world.state, 'running');
});

test('a restart that worked is not followed by anything', async () => {
  const { sm, calls } = await make();
  await sm.restartService('qbittorrent');
  assert.deepEqual(calls, ['restart cineharbor-qbittorrent']);
});

test('a failed restart does not start the download program once the engines are held (Stop everything began meanwhile)', async () => {
  const { sm, calls, world } = await make({ restartFails: true });
  world.onRestart = () => sm.hold('stop_everything');
  await sm.restartService('qbittorrent');
  assert.deepEqual(calls, ['restart cineharbor-qbittorrent']);
});

test('two restarts asked at once are one restart', async () => {
  const { sm, calls } = await make();
  await Promise.all([sm.restartService('qbittorrent'), sm.restartService('qbittorrent')]);
  assert.deepEqual(calls, ['restart cineharbor-qbittorrent']);
});

test('the download program found stopped while the engines are ready is started', async () => {
  const { sm, calls, world } = await make({ state: 'exited' });
  assert.equal(await sm.reviveDownloads(), true);
  assert.deepEqual(calls, ['start cineharbor-qbittorrent']);
  assert.equal(world.state, 'running');
  assert.equal(await sm.reviveDownloads(), false, 'running: nothing to do');
  assert.equal(calls.length, 1);
});

test('a stopped download program is left alone when it was stopped on purpose, or when nothing is known', async () => {
  // Held (Stop everything, a library switch, a disconnected disk).
  let w = await make({ state: 'exited' });
  await w.sm.hold('stop_everything');
  w.sm.phase = 'ready';
  assert.equal(await w.sm.reviveDownloads(), false);
  // The engines are not ready (stopped, starting, failed: the start and the self-heal own those).
  for (const phase of ['idle', 'starting', 'configuring', 'error']) {
    w = await make({ state: 'exited' });
    w.sm.phase = phase;
    assert.equal(await w.sm.reviveDownloads(), false, phase);
    assert.deepEqual(w.calls, []);
  }
  // A start is running.
  w = await make({ state: 'exited' });
  w.sm.running = new Promise(() => {});
  assert.equal(await w.sm.reviveDownloads(), false);
  // Docker does not answer, or its list does not name the container: that says nothing.
  w = await make({ state: 'exited', docker: false });
  assert.equal(await w.sm.reviveDownloads(), false);
  w = await make({ state: 'exited', listed: false });
  assert.equal(await w.sm.reviveDownloads(), false);
  // Docker is restarting it by itself.
  w = await make({ state: 'restarting' });
  assert.equal(await w.sm.reviveDownloads(), false);
  assert.deepEqual(w.calls, []);
});

test('a hold that begins while docker is asked what runs stops the start', async () => {
  const { sm, calls } = await make({ state: 'exited' });
  const view = sm.viewDocker;
  sm.viewDocker = async () => {
    await sm.hold('stop_everything');
    sm.phase = 'ready';
    return view();
  };
  assert.equal(await sm.reviveDownloads(), false);
  assert.deepEqual(calls, []);
});

test('the round that looks for a stopped download program never lets an error out', async () => {
  const { startDownloadsRevive } = await import('../src/stack/watchdog.ts');
  const said: string[] = [];
  let rounds = 0;
  const stack = {
    reviveDownloads: async () => {
      if (++rounds === 1) throw new Error('docker_not_found');
      return rounds === 2;
    },
  } as never;
  const stop = startDownloadsRevive(stack, (m) => said.push(m), 5);
  for (let i = 0; i < 200 && rounds < 3; i++) await new Promise((r) => setTimeout(r, 5));
  stop();
  assert.ok(rounds >= 3);
  assert.equal(said.length, 1, 'said once, when it started it');
});

test('Home does not say "everything works" while the download program is stopped, and State now marks it', async () => {
  const { buildHealth } = await import('../src/system/health.ts');
  const { stateNow, downloadsStopped } = await import('../src/system/statenow.ts');
  const world = (state: string | null) =>
    ({
      stack: {
        status: async () => ({ phase: 'ready', containers: state ? [{ service: 'qbittorrent', state, health: '' }] : [] }),
        vpnStatus: async () => ({ connected: true, country: 'Israel' }),
        engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }),
        holds: () => [],
      },
      settings: { get: () => ({ language: 'en', setupComplete: true, vpn: { provider: 'nordvpn' } }) },
      secrets: { get: () => ({}) },
      state: { get: () => null, set: () => {} },
    }) as never;
  const engines = async (state: string | null) => (await buildHealth(world(state), 0)).find((i) => i.id === 'engines')!.level;
  assert.equal(await engines('exited'), 'error');
  assert.equal(await engines('running'), 'ok');
  assert.equal(await engines('restarting'), 'ok', 'docker is bringing it back by itself');
  assert.equal(await engines(null), 'ok', 'a list that names nothing says nothing');
  assert.equal(downloadsStopped(undefined), false);

  const line = (holds: string[], phase: string) =>
    stateNow({ now: Date.now(), get: () => null, holds, engines: { phase, downloadsStopped: true } }).find((l) => l.machine === 'Engines')!;
  assert.deepEqual(line([], 'ready').broken, ['the engines are ready although the download program is stopped']);
  assert.match(line([], 'ready').state, /the download program stopped/);
  assert.deepEqual(line([], 'idle').broken, [], 'stopped with the engines: as it should be');
  assert.ok(!(line(['stop_everything'], 'idle').broken ?? []).some((b) => /download program/.test(b)), 'held: stopped on purpose');
});

test('engines that are being stopped are not taken for a download program that fell', async () => {
  // The disk watch stops the engines with no hold: the phase stays 'ready' until docker has stopped them.
  const { sm, calls, world } = await make({ state: 'exited' });
  let during: boolean | null = null;
  world.onStop = async () => {
    during = await sm.reviveDownloads();
  };
  await sm.stop();
  assert.equal(during, false);
  assert.deepEqual(calls, []);
  assert.equal(sm.phase, 'idle');
});

test('a download program started while the engines were being held is stopped again', async () => {
  const { sm, calls, world } = await make({ state: 'exited' });
  world.onStart = () => sm.hold('stop_everything');
  await sm.reviveDownloads();
  assert.deepEqual(calls, ['start cineharbor-qbittorrent', 'stop cineharbor-qbittorrent']);
  assert.equal(world.state, 'exited');
});

test('a restart that worked does not leave the download program running once the engines were held meanwhile', async () => {
  // The watchdog decided on "ready"; a hold (Disconnect safely, Stop everything) lands while docker restarts it.
  const { sm, calls, world } = await make();
  world.onRestart = () => sm.hold('stop_everything');
  await sm.restartService('qbittorrent');
  assert.deepEqual(calls, ['restart cineharbor-qbittorrent', 'stop cineharbor-qbittorrent']);
  assert.equal(world.state, 'exited');
});

test('a restart asked while the engines are held, not ready or being stopped does nothing', async () => {
  let w = await make();
  await w.sm.hold('stop_everything');
  w.sm.phase = 'ready';
  await w.sm.restartService('qbittorrent');
  assert.deepEqual(w.calls, []);
  w = await make();
  w.sm.phase = 'idle';
  await w.sm.restartService('qbittorrent');
  assert.deepEqual(w.calls, []);
  w = await make();
  let during: string[] | null = null;
  w.world.onStop = async () => {
    await w.sm.restartService('qbittorrent');
    during = [...w.calls];
  };
  await w.sm.stop();
  assert.deepEqual(during, []);
});

test('a restart or a start that is running keeps the revive round out', async () => {
  const { sm, calls, world } = await make({ state: 'exited' });
  let during: boolean | null = null;
  world.onStart = async () => {
    during = await sm.reviveDownloads();
  };
  assert.equal(await sm.reviveDownloads(), true);
  assert.equal(during, false);
  assert.deepEqual(calls, ['start cineharbor-qbittorrent']);
});
