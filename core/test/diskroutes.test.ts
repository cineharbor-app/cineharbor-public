import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { diskRoutes } from '../src/routes/disks.ts';

/** The routes with a fake LibraryDisks that records what it was asked, and a Map for the stored state. */
async function routes(stored: [string, unknown][]) {
  const mem = new Map<string, unknown>(stored);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const asked: string[] = [];
  const disks = {
    add: async (mount: string) => (asked.push(`add ${mount}`), { slug: 'extra-ssd', name: 'Extra SSD', root: `${mount}/CineHarbor` }),
    remove: async (slug: string) => void asked.push(`remove ${slug}`),
  };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: state as never });
  return { app, asked };
}
const add = (app: Awaited<ReturnType<typeof routes>>['app']) => app.inject({ method: 'POST', url: '/api/library-disks/add', payload: { mount: '/Volumes/Extra SSD' } });
const remove = (app: Awaited<ReturnType<typeof routes>>['app']) => app.inject({ method: 'POST', url: '/api/library-disks/remove', payload: { slug: 'extra-ssd' } });

test('a library disk is not added or removed while the library is being copied to another disk: the engines are not restarted under the copy', async () => {
  const { app, asked } = await routes([['migrate', { phase: 'copying', source: '/Volumes/Library', target: '/Volumes/Library 2', pid: 4242 }]]);
  const a = await add(app);
  const r = await remove(app);
  await app.close();
  assert.equal(a.statusCode, 400);
  assert.equal(a.json().error, 'library_move_running');
  assert.equal(r.json().error, 'library_move_running');
  assert.deepEqual(asked, [], 'nothing reached the disks');
});

test('nor while Stop everything is on, or a disk is disconnected on purpose; with none of these it goes through', async () => {
  const quiet = await routes([['quiet.all', { phase: 'stopped' }]]);
  assert.equal((await add(quiet.app)).json().error, 'stop_everything_on');
  await quiet.app.close();
  const away = await routes([['disks.disconnected', { slug: 'extra-ssd', name: 'Extra SSD', at: 1, stage: 'stopped' }]]);
  assert.equal((await remove(away.app)).json().error, 'disk_disconnected');
  await away.app.close();
  assert.deepEqual([...quiet.asked, ...away.asked], []);
  const free = await routes([['migrate', { phase: 'done' }], ['quiet.all', { phase: 'idle' }]]);
  assert.equal((await add(free.app)).statusCode, 200);
  assert.equal((await remove(free.app)).statusCode, 200);
  await free.app.close();
  assert.deepEqual(free.asked, ['add /Volumes/Extra SSD', 'remove extra-ssd']);
});

test('a move tapped while someone watches answers that it waits, with its entry', async () => {
  const { ViewingHeld } = await import('../src/system/viewingjobs.ts');
  const written: unknown[] = [];
  const disks = {
    move: async () => {
      throw new ViewingHeld();
    },
  };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: { get: () => null, set: () => {} } as never, holdForViewing: (e) => (written.push(e), { id: `w${written.length}` }) });
  const one = await app.inject({ method: 'POST', url: '/api/library-disks/move', payload: { kind: 'tv', ids: [4, '5'], to: 'fast' } });
  assert.equal(one.statusCode, 200);
  assert.deepEqual(one.json(), { ok: true, waiting: { id: 'w1' } });
  assert.deepEqual(written, [{ job: 'move', kind: 'tv', ids: [4, 5], to: 'fast' }]);
  await app.close();
});

test('with nothing held, the move route answers as before; move-all answers at once with the saved queue, and Pause, Cancel, OK and Try again reach it', async () => {
  const asked: string[] = [];
  const status = { mode: 'move', total: 2, done: 0 };
  const disks = {
    move: async () => ({ id: 'j1' }),
    startMoveAll: async (from: string, to: string, kind?: string) => (asked.push(`start ${from} ${to} ${kind ?? 'both'}`), status),
    queue: {
      status: () => status,
      backOffer: () => null,
      setPaused: (p: boolean) => void asked.push(`paused ${p}`),
      cancel: async () => (asked.push('cancel'), { ...status, mode: 'back' }),
      close: () => void asked.push('close'),
      retryFailed: () => void asked.push('retry'),
    },
  };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: { get: () => null, set: () => {} } as never });
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library-disks/move', payload: { kind: 'movie', ids: [1], to: 'fast' } })).json(), { id: 'j1' });
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library-disks/move-all', payload: { from: 'main', to: 'fast' } })).json(), { ok: true, moveAll: status });
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library-disks/move-all/pause', payload: { paused: true } })).json().ok, true);
  assert.equal((await app.inject({ method: 'POST', url: '/api/library-disks/move-all/cancel' })).json().moveAll.mode, 'back');
  await app.inject({ method: 'POST', url: '/api/library-disks/move-all/close' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/library-disks/move-all/retry' })).json().ok, true);
  assert.deepEqual(asked, ['start main fast both', 'paused true', 'cancel', 'close', 'retry']);
  await app.close();
});

test('a move request with no body, or with ids that are not a list, is refused 400 with its reason, and nothing is moved', async () => {
  const moved: unknown[] = [];
  const disks = { move: async (...a: unknown[]) => (moved.push(a), { id: 'j1' }) };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: { get: () => null, set: () => {} } as never });
  const notList = await app.inject({ method: 'POST', url: '/api/library-disks/move', payload: { kind: 'movie', ids: '5', to: 'fast' } });
  const noBody = await app.inject({ method: 'POST', url: '/api/library-disks/move' });
  await app.close();
  assert.equal(notList.statusCode, 400);
  assert.ok(notList.json().error);
  assert.equal(noBody.statusCode, 400);
  assert.ok(noBody.json().error);
  assert.deepEqual(moved, []);
});

test('"Rename it" for a disk that bears the library disk\'s name is a route that answers the new name, or why not in a code of its own', async () => {
  const asked: string[] = [];
  const disks = {
    renameTwin: async (mount: string, to?: string) => {
      asked.push(to ? `${mount} -> ${to}` : mount);
      if (mount.endsWith('2')) throw new Error('rename_failed: Failed to rename volume');
      return { to: 'Library old' };
    },
  };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: { get: () => null, set: () => {} } as never });
  const ok = await app.inject({ method: 'POST', url: '/api/library-disks/rename', payload: { mount: '/Volumes/Library 1' } });
  const no = await app.inject({ method: 'POST', url: '/api/library-disks/rename', payload: { mount: '/Volumes/Library 2' } });
  // The name the row offered goes with the tap (Core gives that one or refuses).
  const named = await app.inject({ method: 'POST', url: '/api/library-disks/rename', payload: { mount: '/Volumes/Library 1', to: 'Library old' } });
  await app.close();
  assert.equal(named.statusCode, 200);
  assert.deepEqual([ok.statusCode, ok.json()], [200, { ok: true, to: 'Library old' }]);
  assert.deepEqual([no.statusCode, no.json()], [400, { error: 'rename_failed: Failed to rename volume' }]);
  assert.deepEqual(asked, ['/Volumes/Library 1', '/Volumes/Library 2', '/Volumes/Library 1 -> Library old']);
});

test('a move of a title that plays answers that it waits for that viewing, with the TV; Cancel takes one off, once', async () => {
  const { PlayingWait } = await import('../src/system/librarydisks.ts');
  const wait = { id: 'w9', kind: 'movie' as const, ids: [7], titles: ['A'], to: 'fast', at: 1, tv: 'Den TV', clearSince: null };
  let waiting = true;
  const disks = {
    move: async () => {
      throw new PlayingWait(wait);
    },
    cancelWait: (id: string) => id === 'w9' && waiting && !(waiting = false),
  };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: { get: () => null, set: () => {} } as never, holdForViewing: () => ({ id: 'never' }) });
  const one = await app.inject({ method: 'POST', url: '/api/library-disks/move', payload: { kind: 'movie', ids: [7], to: 'fast' } });
  assert.equal(one.statusCode, 200);
  assert.deepEqual(one.json(), { ok: true, waitsForTitle: { id: 'w9', tv: 'Den TV', unknown: false } });
  const cancel = () => app.inject({ method: 'POST', url: '/api/library-disks/move-wait/cancel', payload: { id: 'w9' } });
  assert.deepEqual((await cancel()).json(), { ok: true });
  const again = await cancel();
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error, 'not_waiting');
  await app.close();
});
