import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { apiRoutes } from '../src/routes/api.ts';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { SettingsStore } from '../src/settings.ts';
import { LibraryDisks } from '../src/system/librarydisks.ts';

// Stand-ins for "/Volumes/Library" (the library) and "/Volumes/Library 2" (the disk it is being copied to).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-settings-'));
const src = path.join(tmp, 'Library');
const dst = path.join(tmp, 'Library 2');
for (const d of [src, dst]) fs.mkdirSync(path.join(d, 'CineHarbor'), { recursive: true });
const ROOT = path.join(src, 'CineHarbor');
const EXTRA = { slug: 'fast-ssd', name: 'Fast SSD', root: path.join(tmp, 'Fast SSD', 'CineHarbor') };
const COPYING = { phase: 'copying', source: src, sourceName: 'Library', target: dst, targetName: 'Library 2', startedAt: new Date().toISOString() };

async function setup(state: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: ROOT, libraryDisks: [EXTRA], setupComplete: true });
  const store = new StateStore(db);
  for (const [k, v] of Object.entries(state)) store.set(k, v);
  const app = Fastify();
  await app.register(apiRoutes, { settings, state: store });
  const patch = (payload: unknown) => app.inject({ method: 'PATCH', url: '/api/settings', payload: payload as object });
  return { db, app, settings, store, patch };
}

test('the library folder cannot be pointed at the copy target while a library copy runs', async () => {
  const { app, settings, patch } = await setup({ migrate: COPYING });
  const res = await patch({ libraryRoot: path.join(dst, 'CineHarbor') });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'library_move_running');
  assert.equal(settings.get().libraryRoot, ROOT);
  await app.close();
});

test('the library disks cannot be changed from the settings while a copy (also one that stopped on an error), a switch, Stop everything or a disconnect is on', async () => {
  for (const [state, code] of [
    [{ migrate: { ...COPYING, phase: 'copied' } }, 'library_move_running'],
    [{ migrate: { ...COPYING, phase: 'switching' } }, 'library_move_running'],
    // A first copy that failed waits for "Try again": the new disk still holds the half copy.
    [{ migrate: { ...COPYING, phase: 'error', error: 'rsync 23: some files vanished' } }, 'library_move_running'],
    [{ 'quiet.all': { phase: 'stopped' } }, 'stop_everything_on'],
    [{ 'quiet.all': { phase: 'starting' } }, 'stop_everything_on'],
    [{ 'disks.disconnected': { slug: 'fast-ssd', name: 'Fast SSD', at: 1, stage: 'stopped' } }, 'disk_disconnected'],
  ] as const) {
    const { app, settings, patch } = await setup(state);
    for (const body of [{ libraryRoot: path.join(dst, 'CineHarbor') }, { libraryDisks: [] }]) {
      const res = await patch(body);
      assert.equal(res.statusCode, 409, JSON.stringify({ state, body }));
      assert.equal(res.json().error, code);
    }
    assert.equal(settings.get().libraryRoot, ROOT);
    assert.deepEqual(settings.get().libraryDisks, [EXTRA]);
    await app.close();
  }
});

test('other settings, and the same library folder sent again, are still saved while a copy runs', async () => {
  const { app, settings, patch } = await setup({ migrate: COPYING });
  const res = await patch({ libraryRoot: ROOT, libraryDisks: [EXTRA], language: 'en' });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().language, 'en');
  await app.close();
});

test('the library folder can be changed when nothing is working on the disks (a failed move that was closed included)', async () => {
  // "Close" on a failed move sets the phase to idle; the target may stay in the record.
  const { app, settings, patch } = await setup({ migrate: { ...COPYING, phase: 'idle' }, 'quiet.all': { phase: 'idle' } });
  const res = await patch({ libraryRoot: path.join(dst, 'CineHarbor') });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().libraryRoot, path.join(dst, 'CineHarbor'));
  await app.close();
});

test('the disk panel still removes an empty library disk during a library copy (it writes the settings itself)', async () => {
  const { app, settings, store } = await setup({ migrate: COPYING });
  const engine = { get: async () => [], delete: async () => undefined };
  const stack = { engines: () => ({ radarr: engine, sonarr: engine }), applyAndWait: async () => undefined, forgetExtraDisk: () => {} };
  const disks = new LibraryDisks(settings, stack as never, store, () => {}, { ensure: async () => {}, scan: async () => {} });
  await disks.remove('fast-ssd');
  assert.deepEqual(settings.get().libraryDisks, []);
  await app.close();
});

test('setup cannot be run again while the engines are held or about to be (a library copy, also one that stopped on an error, Stop everything, a disconnected disk)', async () => {
  for (const state of [{ migrate: COPYING }, { migrate: { ...COPYING, phase: 'error', error: 'rsync 23' } }, { 'quiet.all': { phase: 'stopped' } }, { 'disks.disconnected': { slug: 'fast-ssd', name: 'Fast SSD', at: 1, stage: 'stopped' } }]) {
    const { app, settings, patch } = await setup(state);
    const res = await patch({ setupComplete: false });
    assert.equal(res.statusCode, 409, JSON.stringify(state));
    assert.equal(settings.get().setupComplete, true);
    await app.close();
  }
  const { app, settings, patch } = await setup();
  assert.equal((await patch({ setupComplete: false })).statusCode, 200);
  assert.equal(settings.get().setupComplete, false);
  // Finishing the wizard is never refused: it is the way back to the app.
  assert.equal((await patch({ setupComplete: true })).statusCode, 200);
  await app.close();
});
