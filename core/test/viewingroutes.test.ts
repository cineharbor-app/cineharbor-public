import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../src/routes/api.ts';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { SettingsStore, changeViewingSettings, viewingSettings } from '../src/settings.ts';

const store = () => new SettingsStore(openDb(':memory:'));

test('viewing mode is on by default, with 2 MB/s for downloads and 500 KB/s for seeding', () => {
  assert.deepEqual(viewingSettings(store()), { enabled: true, up: 512000, down: 2097152 });
});

test('a viewing setting stored by an older version still gets the fields added later', () => {
  const s = store();
  s.update({ viewing: { enabled: false } as never });
  assert.deepEqual(viewingSettings(s), { enabled: false, up: 512000, down: 2097152 });
});

test('a speed that is not on the list is refused and nothing is saved', () => {
  const s = store();
  for (const body of [{ up: 500_000 }, { down: 0.5 }, { up: '512000' }, { down: -1 }, { up: 512000, down: 3 }]) {
    assert.deepEqual(changeViewingSettings(s, body), { error: 'bad_speed' });
  }
  assert.deepEqual(changeViewingSettings(s, { enabled: 'no' }), { error: 'bad_request' });
  assert.deepEqual(changeViewingSettings(s, {}), { error: 'bad_request' });
  assert.deepEqual(changeViewingSettings(s, { colour: 'red' }), { error: 'bad_request' });
  assert.deepEqual(changeViewingSettings(s, null), { error: 'bad_request' });
  assert.deepEqual(viewingSettings(s), { enabled: true, up: 512000, down: 2097152 });
});

test('a change from a second device keeps the first device\'s other fields', () => {
  const s = store();
  // Both pages loaded the defaults; the first lowers seeding, the second (later) turns the mode off.
  assert.deepEqual(changeViewingSettings(s, { up: 256000 }), { ok: { enabled: true, up: 256000, down: 2097152 } });
  assert.deepEqual(changeViewingSettings(s, { enabled: false }), { ok: { enabled: false, up: 256000, down: 2097152 } });
  assert.deepEqual(changeViewingSettings(s, { down: 0 }), { ok: { enabled: false, up: 256000, down: 0 } });
  assert.deepEqual(viewingSettings(s), { enabled: false, up: 256000, down: 0 });
});

test('the settings PATCH cannot write the viewing settings', async () => {
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  changeViewingSettings(settings, { up: 1048576 });
  const app = Fastify();
  await app.register(apiRoutes, { settings, state: new StateStore(db) });
  // A page loaded before another device changed the speeds sends back the whole settings it has.
  const res = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { language: 'en', viewing: { enabled: false, up: 0, down: 0 } } });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().language, 'en');
  assert.deepEqual(viewingSettings(settings), { enabled: true, up: 1048576, down: 2097152 });
  await app.close();
});

import { viewingRoutes } from '../src/routes/viewing.ts';

async function viewingApp(stored: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  for (const [k, v] of Object.entries(stored)) state.set(k, v);
  let pokes = 0;
  const app = Fastify();
  // No Plex and no qBittorrent are given to the routes at all: they answer from the store and Settings.
  await app.register(viewingRoutes, { state, settings, poke: () => void pokes++ });
  return { app, settings, state, pokes: () => pokes };
}

test('GET /api/viewing answers from the store while Plex and qBittorrent do not answer', async () => {
  const since = Date.parse('2026-11-10T19:02:11Z');
  const { app } = await viewingApp({
    'viewing.state': { on: true, since, seenAt: since + 60_000, playingAt: since + 60_000, endedAt: null, unknownSince: null, read: { at: since + 60_000, seen: 'playing', players: 1 }, frozen: {} },
    'viewing.slow': { at: since, prevUp: 10240, prevDl: 10240, wroteUp: 512000, wroteDl: 2097152 },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('nothing may be asked');
  }) as typeof fetch;
  try {
    const res = await app.inject({ method: 'GET', url: '/api/viewing' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      enabled: true,
      up: 512000,
      down: 2097152,
      state: 'watching',
      since: '2026-11-10T19:02:11.000Z',
      seenAt: '2026-11-10T19:03:11.000Z',
      slowed: true,
      upInForce: 512000,
      downInForce: 2097152,
      restoring: false,
      waitingFor: null,
      waiting: [],
      done: [],
    });
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test('the viewing answer says off, nobody, Plex silent, and still slowed after the viewing', async () => {
  const rec = (o: Record<string, unknown>) => ({ on: false, since: null, seenAt: null, playingAt: null, endedAt: null, unknownSince: null, read: null, frozen: {}, ...o });
  const state = async (stored: Record<string, unknown>, enabled = true) => {
    const { app, settings } = await viewingApp(stored);
    if (!enabled) settings.update({ viewing: { enabled: false, up: 512000, down: 2097152 } });
    const s = (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
    await app.close();
    return [s.state, s.slowed, s.restoring];
  };
  assert.deepEqual(await state({}), ['nobody', false, false]);
  assert.deepEqual(await state({}, false), ['off', false, false]);
  assert.deepEqual(await state({ 'viewing.state': rec({ on: true, since: 1, read: { at: 2, seen: 'unknown', players: 0 } }) }), ['unknown', false, false]);
  assert.deepEqual(await state({ 'viewing.state': rec({ endedAt: 5 }), 'viewing.slow': { at: 1, prevUp: 0, prevDl: 0 } }), ['restoring', false, true]);
  // Switched off in Settings while the speeds are still being put back: off, and still restoring.
  assert.deepEqual(await state({ 'viewing.state': rec({ endedAt: 5 }), 'viewing.slow': { at: 1, prevUp: 0, prevDl: 0 } }, false), ['off', false, true]);
});

test('POST /api/viewing saves only the fields sent, answers at once with the new state, and pokes a round', async () => {
  const { app, settings, pokes } = await viewingApp();
  const bad = await app.inject({ method: 'POST', url: '/api/viewing', payload: { up: 500000 } });
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(bad.json(), { error: 'bad_speed' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/viewing', payload: { enabled: 'yes' } })).json().error, 'bad_request');
  assert.equal(pokes(), 0);
  const ok = await app.inject({ method: 'POST', url: '/api/viewing', payload: { enabled: false } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().enabled, false);
  assert.equal(ok.json().state, 'off');
  assert.equal(pokes(), 1);
  assert.deepEqual(viewingSettings(settings), { enabled: false, up: 512000, down: 2097152 });
  await app.close();
});

test('"start now anyway" starts it once and answers at once; a second tap answers not_waiting', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  state.set('viewing.state', { on: true, since: Date.now() - 60_000, seenAt: Date.now(), playingAt: Date.now(), endedAt: null, unknownSince: null, read: null, frozen: {} });
  const started: string[] = [];
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => Date.now(),
    log: () => {},
    movesRunning: () => false,
    starters: {
      organize: () => assert.fail('not this one'),
      // The engine takes minutes to answer a move: the request must not wait for it.
      move: (e) => (started.push(e.id), new Promise(() => {})),
      cleanup: async () => assert.fail('not this one'),
    },
  });
  const a = jobs.hold({ job: 'move', kind: 'movie', ids: [1], to: 'fast' });
  const b = jobs.hold({ job: 'cleanup', items: [{ kind: 'tv', id: 2 }] });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const post = (url: string) => app.inject({ method: 'POST', url });
  const first = await post(`/api/viewing/after/${a.id}/start`);
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { ok: true });
  const again = await post(`/api/viewing/after/${a.id}/start`);
  assert.equal(again.statusCode, 404);
  assert.deepEqual(again.json(), { error: 'not_waiting' });
  assert.equal((await post(`/api/viewing/after/${a.id}/cancel`)).statusCode, 404, 'too late to cancel');
  assert.deepEqual(started, [a.id], 'started once');
  // "Don't start" on the other one; then it is gone for both buttons.
  assert.deepEqual((await post(`/api/viewing/after/${b.id}/cancel`)).json(), { ok: true });
  assert.equal((await post(`/api/viewing/after/${b.id}/start`)).statusCode, 404);
  assert.equal((await post('/api/viewing/after/nope/start')).statusCode, 404);
  // The screen sees the list and what became of each.
  const view = (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
  assert.deepEqual(view.waiting, []);
  assert.deepEqual(view.done.map((d: { id: string; outcome: string }) => [d.id, d.outcome]), [[a.id, 'starting'], [b.id, 'cancelled']]);
  await app.close();
});

test('switched off in Settings, the answer says off: in the answer to the switch-off itself during a viewing, before the round has run, and while the speeds are still slowed', async () => {
  const since = Date.parse('2026-11-10T19:02:11Z');
  const { app } = await viewingApp({
    'viewing.state': { on: true, since, seenAt: since, playingAt: since, endedAt: null, unknownSince: null, read: { at: since, seen: 'playing', players: 1 }, frozen: {} },
    'viewing.slow': { at: since, prevUp: 10240, prevDl: 10240, wroteUp: 512000, wroteDl: 2097152 },
  });
  const ok = (await app.inject({ method: 'POST', url: '/api/viewing', payload: { enabled: false } })).json();
  assert.equal(ok.enabled, false);
  assert.equal(ok.state, 'off');
  // The record still says on until the round: the speeds are still slowed, and not yet being put back.
  assert.equal(ok.slowed, true);
  assert.equal(ok.restoring, false);
  assert.equal((await app.inject({ method: 'GET', url: '/api/viewing' })).json().state, 'off');
  await app.close();
});

test('the viewing answer says why the waiting jobs start nothing, names a waiting cleanup\'s titles, and says why a cleanup that waited left some titles', async () => {
  const { viewingJobs, jobStarters } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  let t = Date.parse('2026-11-10T19:00:00Z');
  const playing = () => ({ on: true, since: t - 30 * 60_000, seenAt: t, playingAt: t, endedAt: null, unknownSince: null, read: { at: t, seen: 'playing', players: 1 }, frozen: {} });
  state.set('viewing.state', playing());
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => false,
    starters: jobStarters({
      organizer: { apply: () => assert.fail('no Organize') },
      disks: { move: async () => assert.fail('no move') },
      // Two of the three titles could not be moved to the Trash.
      cleanup: async (items) => ({
        results: items.map((it) => (it.id === 1 ? { kind: it.kind, id: it.id, ok: true } : { kind: it.kind, id: it.id, ok: false, error: it.id === 2 ? 'disk_not_connected' : 'move_running' })),
      }),
    }),
  });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const get = async () => (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
  // During a first film: a cleanup of three titles.
  const first = jobs.hold({ job: 'cleanup', items: [{ kind: 'movie', id: 1 }, { kind: 'movie', id: 2 }, { kind: 'tv', id: 3 }] });
  assert.equal((await get()).waitingFor, 'viewing');
  // The film ends: it runs, and one title moved.
  state.set('viewing.state', { ...playing(), on: false, since: null, endedAt: t });
  await jobs.run(t);
  await jobs.settled();
  // A second film: a move and another cleanup wait.
  t += 30 * 60_000;
  state.set('viewing.state', playing());
  const move = jobs.hold({ job: 'move', kind: 'tv', ids: [5, 4], to: 'fast' });
  const second = jobs.hold({ job: 'cleanup', items: [{ kind: 'movie', id: 8 }] });
  jobs.hold({ job: 'cleanup', items: [{ kind: 'tv', id: 9 }, { kind: 'movie', id: 8 }] });
  const v = await get();
  assert.equal(v.state, 'watching');
  assert.equal(v.waitingFor, 'viewing');
  assert.deepEqual(v.waiting, [
    { id: move.id, job: 'move', at: new Date(t).toISOString(), kind: 'tv', n: 2, to: 'fast', ids: [4, 5] },
    { id: second.id, job: 'cleanup', at: new Date(t).toISOString(), n: 2, items: [{ kind: 'movie', id: 8 }, { kind: 'tv', id: 9 }] },
  ]);
  assert.deepEqual(v.done, [{ id: first.id, job: 'cleanup', at: new Date(t - 30 * 60_000).toISOString(), outcome: 'started', summary: { ok: 1, failed: 2 }, errors: ['disk_not_connected', 'move_running'] }]);
  // The film ends while Stop everything is on: still waiting, and the answer says for what.
  state.set('viewing.state', { ...playing(), on: false, since: null, endedAt: t });
  state.set('quiet.all', { phase: 'stopped' });
  const w = await get();
  assert.equal(w.state, 'nobody');
  assert.equal(w.waitingFor, 'stop_everything');
  state.set('quiet.all', { phase: 'idle' });
  assert.equal((await get()).waitingFor, null);
  await app.close();
});

test('the viewing answer says a cleanup waits for the move between disks only when nothing else on the list can start, and after somebody watching', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  const t = Date.parse('2026-11-10T19:00:00Z');
  state.set('viewing.state', { on: false, since: null, seenAt: t, playingAt: t - 5 * 60_000, endedAt: t - 5 * 60_000, unknownSince: null, read: { at: t, seen: 'none', players: 0 }, frozen: {} });
  let moving = true;
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => moving,
    starters: { organize: () => assert.fail('nothing starts'), move: async () => assert.fail('nothing starts'), cleanup: async () => assert.fail('nothing starts') },
  });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const get = async () => (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
  jobs.hold({ job: 'cleanup', items: [{ kind: 'movie', id: 1 }] });
  assert.equal((await get()).waitingFor, 'move');
  const o = jobs.hold({ job: 'organize', gen: 1, ids: [3] });
  assert.equal((await get()).waitingFor, null, 'the Organize behind it starts within minutes');
  jobs.cancel(o.id);
  assert.equal((await get()).waitingFor, 'move');
  moving = false;
  assert.equal((await get()).waitingFor, null, 'the move is over');
  moving = true;
  state.set('viewing.state', { on: true, since: t - 60_000, seenAt: t, playingAt: t, endedAt: null, unknownSince: null, read: { at: t, seen: 'playing', players: 1 }, frozen: {} });
  assert.equal((await get()).waitingFor, 'viewing');
  await app.close();
});

test('the viewing answer names Stop everything before the viewing, and a cleanup that waits for a move says so on its own line', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  const t = Date.parse('2026-11-10T19:00:00Z');
  state.set('viewing.state', { on: true, since: t - 60_000, seenAt: t, playingAt: t, endedAt: null, unknownSince: null, read: { at: t, seen: 'playing', players: 1 }, frozen: {} });
  let moving = false;
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => moving,
    starters: { organize: () => assert.fail('nothing starts'), move: async () => assert.fail('nothing starts'), cleanup: async () => assert.fail('nothing starts') },
  });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const get = async () => (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
  const c = jobs.hold({ job: 'cleanup', items: [{ kind: 'movie', id: 1 }] });
  const o = jobs.hold({ job: 'organize', gen: 1, ids: [3] });
  // Stop everything begun during the film: the answer names it, and "anyway" is refused with the same name.
  state.set('quiet.all', { phase: 'waiting' });
  const v = await get();
  assert.equal(v.state, 'watching');
  assert.equal(v.waitingFor, 'stop_everything');
  assert.deepEqual((await app.inject({ method: 'POST', url: `/api/viewing/after/${o.id}/start` })).json(), { error: 'cannot_start_now', waitingFor: 'stop_everything' });
  assert.deepEqual(v.waiting.map((w: { waitsFor?: string }) => w.waitsFor ?? null), [null, null]);
  // Titles moving between disks: the cleanup's own line says the move, whatever holds the list.
  moving = true;
  assert.deepEqual((await get()).waiting.map((w: { id: string; waitsFor?: string }) => [w.id, w.waitsFor ?? null]), [[c.id, 'move'], [o.id, null]]);
  state.set('quiet.all', { phase: 'idle' });
  const w = await get();
  assert.equal(w.waitingFor, 'viewing');
  assert.deepEqual(w.waiting.map((x: { id: string; waitsFor?: string }) => [x.id, x.waitsFor ?? null]), [[c.id, 'move'], [o.id, null]]);
  await app.close();
});

test('"start now anyway" on a job held by Stop everything answers 409 with what holds it, and the job keeps waiting', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  const t = Date.parse('2026-11-10T19:00:00Z');
  state.set('viewing.state', { on: true, since: t - 60_000, seenAt: t, playingAt: t, endedAt: null, unknownSince: null, read: { at: t, seen: 'playing', players: 1 }, frozen: {} });
  state.set('quiet.all', { phase: 'stopped' });
  let moving = false;
  const started: string[] = [];
  // The cleanup works through its titles until the test lets it finish.
  let cleanupDone!: () => void;
  const cleanupWorks = new Promise<void>((r) => (cleanupDone = r));
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => moving,
    starters: { organize: () => assert.fail('not this one'), move: async (e) => void started.push(e.id), cleanup: async (e) => (started.push(e.id), await cleanupWorks) },
  });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const post = (url: string) => app.inject({ method: 'POST', url });
  const a = jobs.hold({ job: 'move', kind: 'movie', ids: [1], to: 'fast' });
  const c = jobs.hold({ job: 'cleanup', items: [{ kind: 'tv', id: 2 }] });
  const r = await post(`/api/viewing/after/${a.id}/start`);
  assert.equal(r.statusCode, 409);
  assert.deepEqual(r.json(), { error: 'cannot_start_now', waitingFor: 'stop_everything' });
  // Stop everything ends; titles start moving between disks: the cleanup is refused with that.
  state.set('quiet.all', { phase: 'idle' });
  moving = true;
  const rc = await post(`/api/viewing/after/${c.id}/start`);
  assert.equal(rc.statusCode, 409);
  assert.deepEqual(rc.json(), { error: 'cannot_start_now', waitingFor: 'move' });
  assert.deepEqual(started, []);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/viewing' })).json().waiting.map((w: { id: string }) => w.id), [a.id, c.id]);
  // The move "anyway" during the viewing: that is what it is for.
  assert.deepEqual((await post(`/api/viewing/after/${a.id}/start`)).json(), { ok: true });
  await jobs.settled();
  assert.deepEqual(started, [a.id]);
  // The move is over; the cleanup starts. A move tapped meanwhile is refused while the cleanup still works.
  moving = false;
  assert.deepEqual((await post(`/api/viewing/after/${c.id}/start`)).json(), { ok: true });
  const b = jobs.hold({ job: 'move', kind: 'movie', ids: [7], to: 'fast' });
  const rb = await post(`/api/viewing/after/${b.id}/start`);
  assert.equal(rb.statusCode, 409);
  assert.deepEqual(rb.json(), { error: 'cannot_start_now', waitingFor: 'cleanup' });
  // That refusal is the start route's only: the screen's list says the viewing.
  assert.equal((await app.inject({ method: 'GET', url: '/api/viewing' })).json().waitingFor, 'viewing');
  cleanupDone();
  await jobs.settled();
  assert.deepEqual((await post(`/api/viewing/after/${b.id}/start`)).json(), { ok: true });
  await jobs.settled();
  assert.deepEqual(started, [a.id, c.id, b.id]);
  await app.close();
});

test('"start now anyway" while the engines are not ready answers 409 engines and the job keeps waiting; two taps at once while the engines are asked start it once, the other is told it is not waiting', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  const t = Date.parse('2026-11-10T19:00:00Z');
  state.set('viewing.state', { on: true, since: t - 60_000, seenAt: t, playingAt: t, endedAt: null, unknownSince: null, read: { at: t, seen: 'playing', players: 1 }, frozen: {} });
  let phase = 'starting';
  // While set, Docker's answer waits for it.
  let answer: Promise<void> | null = null;
  const started: string[] = [];
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => {
      if (answer) await answer;
      return { phase };
    },
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => false,
    starters: { organize: () => assert.fail('not this one'), move: async (e) => void started.push(e.id), cleanup: async () => assert.fail('not this one') },
  });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const post = (url: string) => app.inject({ method: 'POST', url });
  const a = jobs.hold({ job: 'move', kind: 'movie', ids: [1], to: 'fast' });
  const r = await post(`/api/viewing/after/${a.id}/start`);
  assert.equal(r.statusCode, 409);
  assert.deepEqual(r.json(), { error: 'cannot_start_now', waitingFor: 'engines' });
  assert.deepEqual(started, []);
  // A refusal of the start route only: the screen's list still says the viewing.
  const list = (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
  assert.equal(list.waitingFor, 'viewing');
  assert.deepEqual(list.waiting.map((w: { id: string }) => w.id), [a.id]);
  // The engines are up; two devices tap while Docker is asked.
  phase = 'ready';
  let open!: () => void;
  answer = new Promise((res) => (open = res));
  const both = Promise.all([post(`/api/viewing/after/${a.id}/start`), post(`/api/viewing/after/${a.id}/start`)]);
  await new Promise((res) => setTimeout(res, 10));
  open();
  const answers = (await both).map((x) => [x.statusCode, x.json()]);
  assert.deepEqual(answers.sort((x, y) => Number(x[0]) - Number(y[0])), [[200, { ok: true }], [404, { error: 'not_waiting' }]]);
  await jobs.settled();
  assert.deepEqual(started, [a.id]);
  await app.close();
});

test('"start now anyway" on an Organize busy with the owner\'s own work answers 409 busy, and it keeps waiting at its place', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  const t = Date.parse('2026-11-10T19:00:00Z');
  state.set('viewing.state', { on: true, since: t - 60_000, seenAt: t, playingAt: t, endedAt: null, unknownSince: null, read: { at: t, seen: 'playing', players: 1 }, frozen: {} });
  let busy = true;
  const jobs = viewingJobs({
    state,
    settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => false,
    starters: {
      organize: () => {
        if (busy) throw new Error('busy');
      },
      move: async () => {},
      cleanup: async () => ({}),
    },
  });
  const app = Fastify();
  await app.register(viewingRoutes, { state, settings, poke: () => {}, lists: () => jobs.lists(), startNow: (id) => jobs.startNow(id), cancel: (id) => jobs.cancel(id) });
  const post = (url: string) => app.inject({ method: 'POST', url });
  const o = jobs.hold({ job: 'organize', gen: 1, ids: [1] });
  const r = await post(`/api/viewing/after/${o.id}/start`);
  assert.equal(r.statusCode, 409);
  assert.deepEqual(r.json(), { error: 'cannot_start_now', waitingFor: 'busy' });
  const list = (await app.inject({ method: 'GET', url: '/api/viewing' })).json();
  assert.deepEqual(list.waiting.map((w: { id: string }) => w.id), [o.id]);
  assert.equal(list.waitingFor, 'viewing');
  busy = false;
  assert.deepEqual((await post(`/api/viewing/after/${o.id}/start`)).json(), { ok: true });
  await app.close();
});
