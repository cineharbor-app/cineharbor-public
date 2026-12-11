import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-enginesup-')), 'data');

const qbitUp = [{ service: 'qbittorrent', state: 'running', health: 'healthy' }];

test('a start that failed after the engines were up still counts as "the engines answer" — not while a start runs, while held, or with qBittorrent down', async () => {
  const { StackManager } = await import('../src/stack/manager.ts');
  type SM = { phase: string; running: Promise<void> | null; viewDocker: () => Promise<unknown>; status: () => Promise<{ enginesUp: boolean }>; hold: (r: string) => Promise<void>; stop: () => Promise<void>; release: (r: string) => Promise<void>; doApply: () => Promise<void> };
  const sm = new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM;
  let containers: unknown[] = qbitUp;
  sm.viewDocker = async () => ({ dockerRunning: true, containers });
  sm.phase = 'error';
  assert.equal((await sm.status()).enginesUp, true);
  containers = [{ service: 'qbittorrent', state: 'exited', health: '' }];
  assert.equal((await sm.status()).enginesUp, false, 'qBittorrent is not running');
  containers = [];
  assert.equal((await sm.status()).enginesUp, false, 'Docker did not say: nothing known');
  containers = qbitUp;
  sm.running = new Promise(() => {});
  assert.equal((await sm.status()).enginesUp, false, 'a start is setting the engines up');
  sm.running = null;
  sm.phase = 'pulling';
  assert.equal((await sm.status()).enginesUp, false);
  sm.stop = async () => {};
  await sm.hold('stop_everything');
  sm.phase = 'error';
  assert.equal((await sm.status()).enginesUp, false, 'held: stopped on purpose');
  sm.doApply = async () => {};
  await sm.release('stop_everything').catch(() => {});
  sm.phase = 'ready';
  assert.equal((await sm.status()).enginesUp, true);
});

test('while downloads are paused, one that started anyway is stopped again also after a failed start of the engines', async () => {
  const { enforcePause } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'x', hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const stopped: string[] = [];
  let status = { phase: 'error', enginesUp: true };
  const stack = {
    status: async () => status,
    engines: () => ({ qbit: { setPreferences: async () => {}, torrents: async () => [{ hash: 'b', state: 'downloading', progress: 0.4 }], stopTorrents: async (h: string[]) => void stopped.push(...h) } }),
  };
  assert.equal(await enforcePause(stack as never, state as never), 1);
  assert.deepEqual(stopped, ['b']);
  status = { phase: 'starting', enginesUp: false };
  assert.equal(await enforcePause(stack as never, state as never), 0);
});
