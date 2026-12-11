import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-pauseowner-'));

// "Stop everything" and the library switch pause the downloads and end that pause themselves. A Resume or a
// download mode picked on Home in the meantime let downloads and private site takers start while they wait: the
// wait for the private site seeding grew by days.

const AT = '2026-11-09T10:00:00Z';

async function pauseRoute(stored: [string, unknown][]) {
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: AT, hashes: ['a'] }], ...stored]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const started: string[] = [];
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: { setPreferences: async () => {}, torrents: async () => [{ hash: 'a', state: 'stoppedDL', progress: 0.5 }], startTorrents: async (h: string[]) => void started.push(...h) },
      prowlarr: { get: async () => [], put: async () => {}, post: async () => {} },
    }),
  };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: {} as never, state: state as never });
  return { app, state, started };
}

test('Resume on Home is refused while Stop everything holds the pause, and says so', async () => {
  const { app, state, started } = await pauseRoute([['quiet.all', { phase: 'waiting', pausedAt: AT }]]);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'stop_everything', endsItself: true });
  const res = await app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'paused_by_stop_everything');
  assert.equal(state.get<{ at: string }>('downloads.paused')?.at, AT, 'the pause Stop everything owns was ended');
  assert.deepEqual(started, []);
});

test('Resume on Home is refused while the library switch holds the pause', async () => {
  const { app, state } = await pauseRoute([['migrate', { phase: 'switching', step: 'sync', pausedDownloads: true }]]);
  const res = await app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'paused_by_switch');
  assert.ok(state.get('downloads.paused'));
});

test('Resume on Home still works for a pause nobody else holds', async () => {
  const { app, state, started } = await pauseRoute([['quiet.all', { phase: 'idle' }]]);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: null });
  const res = await app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.equal(state.get('downloads.paused'), null);
  assert.deepEqual(started, ['a']);
});

test('picking a download mode is refused while Stop everything holds the pause', async () => {
  const { openDb } = await import('../src/db.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const { buildServer } = await import('../src/server.ts');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const db = openDb(':memory:');
  const state = new StateStore(db);
  state.set('downloads.paused', { at: AT, hashes: [] });
  state.set('quiet.all', { phase: 'waiting', pausedAt: AT });
  const { app } = await buildServer(db, { logger: false });
  try {
    for (const mode of ['new', 'finish', 'all']) {
      const res = await app.inject({ method: 'POST', url: '/api/downloads/new-only', payload: { mode } });
      assert.equal(res.statusCode, 409, `mode ${mode}`);
      assert.equal(res.json().error, 'paused_by_stop_everything');
    }
    assert.equal(state.get<{ at: string }>('downloads.paused')?.at, AT, 'the pause Stop everything owns was ended by the mode picker');
    assert.equal(state.get('downloads.newOnly'), null);
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
    db.close();
  }
});

test('during the switch itself Resume is refused also when the owner had paused before it', async () => {
  // The owner paused days ago (for the copy); the switch found the downloads paused and did not take the
  // pause for its own. Its last copy and its stop of the engines still need them paused.
  const { app, state, started } = await pauseRoute([['migrate', { phase: 'switching', step: 'sync' }]]);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'switch', endsItself: false });
  const res = await app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'paused_by_switch');
  assert.ok(state.get('downloads.paused'));
  assert.deepEqual(started, []);
});

test('a pause the switch made is the owner\'s to end once the switch has brought the engines and Plex back', async () => {
  // Still coming back: the switch resumes its own pause right after, so Resume is not offered yet.
  const back = await pauseRoute([['migrate', { phase: 'done', pausedDownloads: true, engineHold: true }]]);
  assert.equal((await back.app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } })).statusCode, 409);
  await back.app.close();
  // Everything is back and the downloads are still paused (the switch gave up resuming them, or is still
  // trying): a Resume that was refused for ever here would leave the owner with no way to start them.
  const { app, state, started } = await pauseRoute([['migrate', { phase: 'done', pausedDownloads: true }]]);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: null });
  const res = await app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.equal(state.get('downloads.paused'), null);
  assert.deepEqual(started, ['a']);
});

test('the answer says whether the pause will end by itself: not when the owner paused before Stop everything', async () => {
  const mine = await pauseRoute([['quiet.all', { phase: 'waiting', wasPaused: true }]]);
  assert.deepEqual((await mine.app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'stop_everything', endsItself: false });
  await mine.app.close();
  const theirs = await pauseRoute([['migrate', { phase: 'switching', step: 'stopping', pausedDownloads: true }]]);
  assert.deepEqual((await theirs.app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'switch', endsItself: true });
  await theirs.app.close();
});

// The owner's Resume is checked against "who holds the pause" when the request comes in, but runs only when
// its turn comes (behind the minute guard's round). Stop everything begun in between reads "already paused"
// and makes no pause of its own: the queued Resume must not end the pause it now relies on.
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

test("a refused Resume says whether the downloads come back by themselves: not when the owner had paused before the switch began", async () => {
  // The owner paused days ago (for the copy); "Switch now" found the downloads paused and did not make that pause its own.
  const own = await pauseRoute([['migrate', { phase: 'switching', step: 'sync' }]]);
  const a = await own.app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  assert.deepEqual((await own.app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'switch', endsItself: false });
  await own.app.close();
  assert.equal(a.statusCode, 409);
  assert.deepEqual(a.json(), { error: 'paused_by_switch', endsItself: false }, 'the refusal says the same as the line under the button');
  // The switch paused them itself: they do come back by themselves, and the refusal says so.
  const its = await pauseRoute([['migrate', { phase: 'switching', step: 'sync', pausedDownloads: true }]]);
  const b = await its.app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  await its.app.close();
  assert.deepEqual(b.json(), { error: 'paused_by_switch', endsItself: true });
});

test('once Stop everything is past its waiting stage the answer says that everything is stopped: Home must not say that seeding continues', async () => {
  const waiting = await pauseRoute([['quiet.all', { phase: 'waiting', pausedAt: AT }]]);
  assert.deepEqual((await waiting.app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'stop_everything', endsItself: true });
  await waiting.app.close();
  for (const phase of ['stopping', 'stopped', 'starting']) {
    const r = await pauseRoute([['quiet.all', { phase, pausedAt: AT }]]);
    assert.deepEqual((await r.app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'stop_everything', endsItself: true, allStopped: true }, phase);
    await r.app.close();
  }
  // The switch never sets it.
  const sw = await pauseRoute([['migrate', { phase: 'switching', step: 'sync', pausedDownloads: true }]]);
  assert.deepEqual((await sw.app.inject({ method: 'GET', url: '/api/downloads/paused' })).json(), { paused: true, owner: 'switch', endsItself: true });
  await sw.app.close();
});
