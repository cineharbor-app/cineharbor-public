import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOVED_KEY, RELEASE_CACHE_MS, movedLately, noteMoved } from '../src/system/movedlately.ts';

/**
 * His move of a title in stage (b) (docs 6.25, design 3.5.4): the engine's queue, qBittorrent's list and the title's
 * history are read; the path and the disk tag go in one call.
 */
async function rig(o: { stage?: string; queue?: unknown[] | null; torrents?: unknown[] | null; history?: Record<number, unknown[] | null>; tags?: number[] } = {}) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>([['placement.stage', { stage: o.stage ?? 'b', since: 1, by: 'proofs' }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const st = {
    libraryRoot: '/srv/main/CineHarbor',
    libraryDisks: [{ slug: 'two', name: 'Two', root: '/srv/two/CineHarbor', downloads: 'on', parked: null }],
    newItemsDisk: 'auto',
    diskDownloads: true,
  };
  const settings = { get: () => st, update: () => {} };
  const puts: { path: string; body: Record<string, unknown> }[] = [];
  const movie = { id: 1, title: 'Paper Lantern', path: '/data/Movies/Paper Lantern', sizeOnDisk: 20e9, tags: o.tags ?? [3, 7] };
  const radarr = {
    get: async (p: string) => {
      if (p === '/command') return [];
      if (p.startsWith('/queue')) {
        if (o.queue === null) throw new Error('no answer');
        return { records: o.queue ?? [] };
      }
      if (p.startsWith('/history/movie')) {
        const h = o.history?.[1];
        if (h === null) throw new Error('no answer');
        return h ?? [];
      }
      if (p === '/tag') return [{ id: 3, label: 'kids' }, { id: 7, label: 'park-two' }, { id: 8, label: 'disk-two' }];
      if (p === '/movie/1') return movie;
      return [movie];
    },
    post: async () => ({ id: 99 }),
    put: async (p: string, body: Record<string, unknown>) => void puts.push({ path: p, body }),
    delete: async () => {},
  };
  const stack = {
    holds: () => [],
    engines: () => ({
      radarr,
      sonarr: { get: async () => [], delete: async () => {} },
      qbit: {
        torrents: async () => {
          if (o.torrents === null) throw new Error('no answer');
          return o.torrents ?? [{ hash: 'zz', category: 'tv', state: 'uploading', progress: 1, save_path: '/data/.downloads' }];
        },
      },
    }),
  };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  Object.assign(d as unknown as Record<string, unknown>, {
    listDisks: async () => [{ mountPoint: '/srv/two', availableBytes: 10e12 }],
    mounted: () => true,
    exists: () => false,
    playLook: async () => [],
  });
  return { d, mem, puts };
}

test('a move waits for a download that is not yet imported, even when the engine’s queue is empty', async () => {
  const r = await rig({
    torrents: [{ hash: 'abc', category: 'movies', state: 'stalledDL', progress: 0.4, save_path: '/data/.downloads' }],
    history: { 1: [{ eventType: 'grabbed', downloadId: 'ABC' }] },
  });
  await assert.rejects(r.d.move('movie', [1], 'two'), /download_in_flight/);
  assert.deepEqual(r.puts, []);
  // Its queue item is enough too.
  const q = await rig({ queue: [{ movieId: 1 }] });
  await assert.rejects(q.d.move('movie', [1], 'two'), /download_in_flight/);
  // Either read missing: not known, nothing moved.
  for (const miss of [{ queue: null }, { torrents: null }, { history: { 1: null } }]) {
    const m = await rig(miss);
    await assert.rejects(m.d.move('movie', [1], 'two'), /download_unknown/);
    assert.deepEqual(m.puts, []);
  }
});

test('a move does not wait for a download that only seeds, and the title’s path and disk tag go in one call, his other tags kept', async () => {
  const r = await rig({
    torrents: [{ hash: 'abc', category: 'movies', state: 'uploading', progress: 1, save_path: '/data/.downloads' }],
    history: { 1: [{ eventType: 'grabbed', downloadId: 'ABC' }, { eventType: 'downloadFolderImported', downloadId: 'ABC' }] },
  });
  await r.d.move('movie', [1], 'two');
  assert.deepEqual(r.puts, [{ path: '/movie/editor', body: { movieIds: [1], rootFolderPath: '/disks/two/Movies', moveFiles: true, tags: [3, 8], applyTags: 'replace' } }]);
  assert.ok(movedLately({ get: <T>(k: string) => (r.mem.get(k) as T) ?? null }, 'movie', 1));
  // Before stage (b): the move is as it always was (no reads, no tags).
  const a = await rig({ stage: 'a', queue: null });
  await a.d.move('movie', [1], 'two');
  assert.deepEqual(a.puts, [{ path: '/movie/editor', body: { movieIds: [1], rootFolderPath: '/disks/two/Movies', moveFiles: true } }]);
});

test('Core’s own grab of a release found before the title moved is refused and searched again', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  noteMoved(state, 'movie', [42], 1_000);
  assert.equal(movedLately(state, 'movie', 42, 1_000 + RELEASE_CACHE_MS - 1), true);
  assert.equal(movedLately(state, 'movie', 42, 1_000 + RELEASE_CACHE_MS), false, 'a fresh search after 30 minutes carries the new tag');
  assert.deepEqual(Object.keys(mem.get(MOVED_KEY) as object), ['movie:42']);
  // The hand grab route: refused with its code, and the engine asked to search again.
  noteMoved(state, 'movie', [42]);
  const Fastify = (await import('fastify')).default;
  const { libraryRoutes } = await import('../src/routes/library.ts');
  const posts: { p: string; b: unknown }[] = [];
  const engine = { post: async (p: string, b: unknown) => void posts.push({ p, b }), get: async () => ({}) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: { engines: () => ({ sonarr: engine, radarr: engine }), status: async () => ({ phase: 'ready' }) } as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never, state: state as never });
  const res = await app.inject({ method: 'POST', url: '/api/releases/grab', payload: { kind: 'movie', guid: 'g', indexerId: 1, movieId: 42 } });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'moved_lately');
  assert.deepEqual(posts, [{ p: '/command', b: { name: 'MoviesSearch', movieIds: [42] } }]);
});
