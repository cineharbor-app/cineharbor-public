import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The engines' start and the restart of the engines' host by Core (stack/hostrestart.ts) side by side. OrbStack opened
// starts every container by itself, so the start opens it only with every library disk at its place, and never while
// Core itself is quitting and opening it (rule 4). The Mac's side of the start is made up: nothing is opened.

// One folder deeper: the stack's folder (`<data>/../stack`, where "known stopped" is kept) is this test's own.
process.env.CINEHARBOR_DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostrestartstart-')), 'data');

type Host = { dockerReady: () => Promise<boolean>; startHost: (log: (m: string) => void, limitMs?: number, opening?: (on: boolean) => void) => Promise<void>; installed: () => boolean };
type Manager = {
  apply: () => void;
  running: Promise<void> | null;
  phaseNow: () => string;
  status: () => Promise<unknown>;
  host: Host;
  mounted: (p: string) => boolean;
  hostRestarting: () => boolean;
  hostWaitPollMs: number;
  disksAway: () => boolean;
  containersKnownStopped: () => boolean;
  holds: () => string[];
  phase: string;
  error: string | null;
  startLines: () => string[];
};

async function manager(o: { library: string; disks?: string[] }) {
  const { StackManager } = await import('../src/stack/manager.ts');
  const st = { setupComplete: true, libraryRoot: o.library, libraryDisks: (o.disks ?? []).map((root) => ({ root })), vpn: { provider: 'none' }, devices: [] };
  const sm = new StackManager({ get: () => st } as never, { get: () => ({}), set: () => {} } as never) as unknown as Manager;
  const calls: string[] = [];
  sm.host = {
    dockerReady: async () => (calls.push('docker?'), false),
    startHost: async () => {
      calls.push('open');
      // The test ends here: what follows needs a real docker.
      throw new Error('stop here');
    },
    installed: () => true,
  };
  sm.hostWaitPollMs = 5;
  return { sm, calls };
}
const ended = async (sm: Manager) => {
  while (sm.running) await sm.running.catch(() => {});
};

test('the engines\' start does not open the host while a library disk is away: opened, it would start every container against an empty folder', async () => {
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library', disks: ['/Volumes/Second/Library'] });
  sm.mounted = (p) => p.startsWith('/Volumes/Media');
  sm.apply();
  await ended(sm);
  assert.ok(!calls.includes('open'), calls.join('; '));
  assert.match(sm.error ?? '', /^library_disk_missing: Second/);
  assert.equal(sm.disksAway(), true, "the host's restart reads the same");
  // Every disk at its place: opened.
  sm.mounted = () => true;
  sm.apply();
  await ended(sm);
  assert.ok(calls.includes('open'));
  assert.equal(sm.disksAway(), false);
});

test("the engines' start waits while Core itself is quitting and opening the host, then opens it only if docker still does not answer", async () => {
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => true;
  let restarting = true;
  sm.hostRestarting = () => restarting;
  sm.apply();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(!calls.includes('open'), 'not while the host is being quit');
  assert.equal(sm.phaseNow(), 'starting_docker');
  // Core's own restart opened it, and docker answers now: nothing to open.
  sm.host.dockerReady = async () => (calls.push('docker?'), true);
  restarting = false;
  await ended(sm);
  assert.ok(!calls.includes('open'), calls.join('; '));
  assert.match(sm.startLines().join('\n'), /Waiting while CineHarbor restarts the engines' host/);
});

test("with a library disk away and the engines that use it known stopped by Core's own stop, the start opens the host all the same (remote access) and starts no engine", async () => {
  const { noteStoppedByCore } = await import('../src/stack/docker.ts');
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => false;
  sm.host.startHost = async () => void calls.push('open');
  noteStoppedByCore();
  assert.equal(sm.containersKnownStopped(), true);
  sm.apply();
  await ended(sm);
  assert.ok(calls.includes('open'), calls.join('; '));
  assert.match(sm.error ?? '', /^library_disk_missing/);
  assert.match(sm.startLines().join('\n'), /opened for remote access/);
});

test('any docker command that can start a container takes back "known stopped"', async () => {
  const { docker, noteStoppedByCore, stoppedByCore } = await import('../src/stack/docker.ts');
  for (const args of [['compose', '-f', 'x.json', 'up', '-d'], ['start', 'cineharbor-bazarr'], ['restart', 'cineharbor-qbittorrent'], ['run', '-d', 'x']]) {
    noteStoppedByCore();
    await docker(args).catch(() => {});
    assert.equal(stoppedByCore(), false, args.join(' '));
  }
  noteStoppedByCore();
  await docker(['ps']).catch(() => {});
  assert.equal(stoppedByCore(), true, 'a look takes nothing back');
});

test('a hold that came while the start waited for Core to restart the host ends the start there', async () => {
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => true;
  let restarting = true;
  sm.hostRestarting = () => restarting;
  sm.apply();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
  const holds = path.join(process.env.CINEHARBOR_DATA_DIR!, '..', 'stack', 'holds.json');
  fs.mkdirSync(path.dirname(holds), { recursive: true });
  fs.writeFileSync(holds, JSON.stringify(['stop_everything']));
  restarting = false;
  await ended(sm);
  fs.rmSync(holds, { force: true });
  assert.ok(!calls.includes('open'), calls.join('; '));
  assert.match(sm.startLines().join('\n'), /The start ended there: the engines are held/);
});

// Third re-check: Core's restart of the host may decide while the start asks docker (seconds on a hung host) and looks
// at the disks; the start must read "Core restarts the host" again right before it opens OrbStack (rule 4).
test("a restart of the host that Core began while the start asked docker is waited for before the start opens the host", async () => {
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => true;
  let restarting = false;
  let asked = 0;
  sm.hostRestarting = () => restarting;
  sm.host.dockerReady = async () => {
    calls.push('docker?');
    // The second look (right before the open) is where Core's restart begins.
    if (++asked === 2) restarting = true;
    return false;
  };
  sm.apply();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(!calls.includes('open'), `not while Core restarts the host: ${calls.join('; ')}`);
  restarting = false;
  await ended(sm);
  assert.ok(calls.includes('open'), calls.join('; '));
});

test('with a library disk away and the engines known stopped, the open for remote access also waits for a restart Core began meanwhile', async () => {
  const { noteStoppedByCore } = await import('../src/stack/docker.ts');
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => false;
  sm.host.startHost = async () => void calls.push('open');
  noteStoppedByCore();
  let restarting = false;
  let asked = 0;
  sm.hostRestarting = () => restarting;
  sm.host.dockerReady = async () => {
    calls.push('docker?');
    if (++asked === 2) restarting = true;
    return false;
  };
  sm.apply();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(!calls.includes('open'), `not while Core restarts the host: ${calls.join('; ')}`);
  restarting = false;
  await ended(sm);
  assert.ok(calls.includes('open'), calls.join('; '));
});

test('the open for remote access is not asked again by the disk retry while the first one still waits for docker', async () => {
  const { noteStoppedByCore } = await import('../src/stack/docker.ts');
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => false;
  let release: () => void = () => {};
  sm.host.startHost = () => (calls.push('open'), new Promise<void>((r) => (release = r)));
  noteStoppedByCore();
  sm.apply();
  // The start says "waiting for the disk" at once: it does not sit on OrbStack's wait for docker (15 minutes).
  for (let i = 0; i < 40 && sm.phase !== 'error'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(sm.error ?? '', /^library_disk_missing/);
  noteStoppedByCore();
  sm.apply();
  await ended(sm);
  assert.equal(calls.filter((c) => c === 'open').length, 1, calls.join('; '));
  release();
});

test('"known stopped" is taken back by a list of the containers that shows an engine running, not by one with only the tunnel, nor by one begun before the mark', async () => {
  const { noteStoppedByCore, stoppedByCore, takeBackIfRunning } = await import('../src/stack/docker.ts');
  noteStoppedByCore();
  const before = Date.now() - 60_000;
  takeBackIfRunning([{ service: 'sonarr', state: 'running', health: '' }], before);
  assert.equal(stoppedByCore(), true, 'a list begun before the stop ended says nothing of after it');
  takeBackIfRunning([{ service: 'cloudflared', state: 'running', health: '' }, { service: 'sonarr', state: 'exited', health: '' }], Date.now());
  assert.equal(stoppedByCore(), true, 'the tunnel binds no library disk');
  takeBackIfRunning([{ service: 'radarr', state: 'running', health: '' }], Date.now());
  assert.equal(stoppedByCore(), false);
});

test('a stop during which a start was asked does not leave "known stopped"', async () => {
  const { docker, noteStoppedByCore, stoppedByCore, stopSeq } = await import('../src/stack/docker.ts');
  const seq = stopSeq();
  await docker(['compose', '-f', 'x.json', 'up', '-d']).catch(() => {});
  noteStoppedByCore(seq);
  assert.equal(stoppedByCore(), false);
  noteStoppedByCore(stopSeq());
  assert.equal(stoppedByCore(), true);
});

test('"known stopped" written by another version of Core is not believed', async () => {
  const { stoppedByCore } = await import('../src/stack/docker.ts');
  const file = path.join(process.env.CINEHARBOR_DATA_DIR!, '..', 'stack', 'stopped-by-core.json');
  fs.writeFileSync(file, JSON.stringify({ at: Date.now(), version: 'another' }));
  assert.equal(stoppedByCore(), false);
  fs.writeFileSync(file, JSON.stringify({ at: Date.now() }));
  assert.equal(stoppedByCore(), false, 'nor one with no version');
});

test("the engines' start never installs or opens OrbStack: a Mac still on it whose app is gone waits for its move to Docker Desktop", async () => {
  // Nothing saved here: read as an install from before, on OrbStack (stack/hosts.ts).
  const { chosenHostId } = await import('../src/stack/hosts.ts');
  assert.equal(chosenHostId(), 'orbstack');
  const { sm, calls } = await manager({ library: '/Volumes/Media/Library' });
  sm.mounted = () => true;
  sm.host.installed = () => false;
  sm.apply();
  await ended(sm);
  assert.ok(!calls.includes('open'), calls.join('; '));
  assert.equal(sm.error, 'host_moving');
  assert.notEqual(sm.phaseNow(), 'installing_docker', 'no installer is downloaded or opened');
  const { startWorthTryingAgain } = await import('../src/stack/manager.ts');
  assert.equal(startWorthTryingAgain('host_moving'), false, 'not tried again by itself: the move starts the engines');
});
