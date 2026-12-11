import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every docker call of Core goes to the chosen host's own socket, and the engines' start refuses a docker that says it
// is the other host. A stand-in docker writes down where it was sent (`$DOCKER_HOST`) and says what it is told to.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostsdocker-'));
const said = path.join(tmp, 'said');
const calls = path.join(tmp, 'calls');
fs.writeFileSync(said, 'OrbStack');
fs.writeFileSync(
  path.join(tmp, 'docker'),
  `#!/bin/sh\necho "$DOCKER_HOST $*" >> '${calls}'\nif [ "$1" = "info" ]; then cat '${said}'; echo; exit 0; fi\nexit 0\n`,
  { mode: 0o755 },
);
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');

const read = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);

test("every docker call goes to the chosen host's own socket, whatever the Mac's default; the switch alone names the other", async () => {
  const { docker, dockerReady } = await import('../src/stack/docker.ts');
  const { CHOICE_KEY, HOSTS, hostChoice } = await import('../src/stack/hosts.ts');
  const store = new Map<string, unknown>();
  hostChoice.store = { get: <T>(k: string) => (store.get(k) ?? null) as T | null, set: (k, v) => void store.set(k, v) };
  fs.rmSync(calls, { force: true });
  await docker(['ps']);
  assert.equal(await dockerReady(), true);
  store.set(CHOICE_KEY, 'docker-desktop');
  await docker(['compose', 'ps']);
  await dockerReady();
  // The switch stops the old host by name.
  await docker(['compose', 'down'], undefined, 10_000, 'orbstack');
  const sock = (h: 'orbstack' | 'docker-desktop') => `unix://${HOSTS[h].socket}`;
  assert.deepEqual(
    read().map((l) => l.split(' ').slice(0, 2).join(' ')),
    [`${sock('orbstack')} ps`, `${sock('orbstack')} info`, `${sock('docker-desktop')} compose`, `${sock('docker-desktop')} info`, `${sock('orbstack')} compose`],
  );
  assert.match(HOSTS.orbstack.socket, /\.orbstack\/run\/docker\.sock$/);
  assert.match(HOSTS['docker-desktop'].socket, /\.docker\/run\/docker\.sock$/);
  // A value that is not a host is OrbStack (as before there was a choice).
  store.set(CHOICE_KEY, 'colima');
  fs.rmSync(calls, { force: true });
  await docker(['ps']);
  assert.equal(read()[0].split(' ')[0], sock('orbstack'));
});

test('the engines\' start refuses a docker that says it is not the chosen host, before anything is made or started', async () => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const { chosenHostCheck } = await import('../src/stack/hostswitch.ts');
  const { CHOICE_KEY, hostChoice } = await import('../src/stack/hosts.ts');
  const store = new Map<string, unknown>([[CHOICE_KEY, 'docker-desktop']]);
  hostChoice.store = { get: <T>(k: string) => (store.get(k) ?? null) as T | null, set: (k, v) => void store.set(k, v) };
  // OrbStack answers on Docker Desktop's socket (say, an app that took over the other's socket).
  fs.writeFileSync(said, 'OrbStack');
  assert.equal(await chosenHostCheck(), 'OrbStack answers where Docker Desktop was asked');
  const st = { setupComplete: true, libraryRoot: '/srv/library', libraryDisks: [], vpn: { provider: 'none' }, devices: [] };
  const sm = new StackManager({ get: () => st } as never, { get: () => ({}), set: () => {} } as never) as unknown as {
    apply: () => void;
    running: Promise<void> | null;
    host: { dockerReady: () => Promise<boolean>; startHost: () => Promise<void>; installed: () => boolean };
    mounted: (p: string) => boolean;
    hostCheck: () => Promise<string | null>;
    error: string | null;
  };
  sm.host = { dockerReady: async () => true, startHost: async () => {}, installed: () => true };
  sm.mounted = () => true;
  sm.hostCheck = () => chosenHostCheck();
  fs.rmSync(calls, { force: true });
  sm.apply();
  while (sm.running) await sm.running.catch(() => {});
  assert.match(sm.error ?? '', /^host_not_chosen: OrbStack answers where Docker Desktop was asked/);
  assert.deepEqual(read().filter((l) => / (up|create|start|run|pull)\b/.test(l)), [], 'nothing made or started');
  // The right host: the check says nothing.
  fs.writeFileSync(said, 'Docker Desktop');
  assert.equal(await chosenHostCheck(), null);
});

test('a host is known clear only from a clear until the next command that can start a container there', async () => {
  const { docker, hostKnownClear, noteHostCleared } = await import('../src/stack/docker.ts');
  assert.equal(hostKnownClear('docker-desktop'), false, 'nothing known: not clear');
  noteHostCleared('docker-desktop');
  assert.equal(hostKnownClear('docker-desktop'), true);
  // A list changes nothing; a start sent there (even one that fails) takes it back, and only for that host.
  noteHostCleared('orbstack');
  await docker(['ps'], undefined, 10_000, 'docker-desktop');
  assert.equal(hostKnownClear('docker-desktop'), true);
  await docker(['compose', 'up', '-d'], undefined, 10_000, 'docker-desktop');
  assert.equal(hostKnownClear('docker-desktop'), false);
  assert.equal(hostKnownClear('orbstack'), true);
});
