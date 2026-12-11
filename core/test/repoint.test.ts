import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPOINT_KEY, Repoint, repointWords, type RepointRecord } from '../src/system/repoint.ts';

function store() {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

type T = { id: number; path: string; monitored?: boolean; hasFile?: boolean; statistics?: { episodeFileCount: number }; tags?: number[] };
function engine(titles: T[], o: { queue?: unknown[]; history?: Record<number, unknown[]> } = {}) {
  const all = structuredClone(titles);
  const puts: { path: string; body: { path: string; rootFolderPath: string; tags: number[] } }[] = [];
  const e = {
    puts,
    all,
    get: async <R>(p: string): Promise<R> => {
      if (p.startsWith('/queue')) return { records: o.queue ?? [] } as R;
      if (p.startsWith('/history')) return (o.history?.[Number(/=(\d+)$/.exec(p)![1])] ?? []) as R;
      if (p === '/tag') return [{ id: 3, label: 'kids' }, { id: 8, label: 'disk-two' }] as R;
      const one = /\/(\d+)$/.exec(p);
      if (one) return structuredClone(all.find((t) => t.id === Number(one[1]))) as R;
      return structuredClone(all) as R;
    },
    post: async <R>(): Promise<R> => ({ id: 50 }) as R,
    put: async <R>(p: string, body: { path: string; rootFolderPath: string; tags: number[] }): Promise<R> => {
      puts.push({ path: p, body });
      return body as R;
    },
  };
  return e;
}

const diskOf = (p: string) => (p.startsWith('/data') ? 'main' : /^\/disks\/([^/]+)/.exec(p)?.[1] ?? null);

test('a re-pointed wanted film and a re-pointed show with no file go by the most room; a title with a file or a download on its way is left', async () => {
  const s = store();
  const radarr = engine(
    [
      { id: 1, path: '/data/Movies/Paper Lantern (2024)', monitored: true, hasFile: false, tags: [3] },
      { id: 2, path: '/data/Movies/Has One (2020)', monitored: true, hasFile: true },
      { id: 3, path: '/data/Movies/On Its Way (2025)', monitored: true, hasFile: false },
      { id: 4, path: '/data/Movies/Not Wanted (2019)', monitored: false, hasFile: false },
    ],
    { history: { 3: [{ eventType: 'grabbed', downloadId: 'ABC' }] } },
  );
  const sonarr = engine([
    { id: 7, path: '/data/TV/Quiet Harbour', monitored: true, statistics: { episodeFileCount: 0 } },
    { id: 8, path: '/data/TV/Half There', monitored: true, statistics: { episodeFileCount: 3 } },
  ]);
  const placed: string[] = [];
  const settled: number[] = [];
  const r = new Repoint({
    state: s,
    radarr: () => radarr as never,
    sonarr: () => sonarr as never,
    torrents: async () => [{ hash: 'abc', category: 'movies' }],
    place: async (kind) => (placed.push(kind), { root: `/disks/two/${kind === 'movie' ? 'Movies' : 'TV'}`, tag: 'disk-two', settle: (id) => void settled.push(id) }),
    diskOf,
    log: () => {},
  });
  await r.look(); // films
  await r.look(); // shows
  assert.deepEqual(
    [...radarr.puts, ...sonarr.puts].map((p) => [p.path, p.body.path, p.body.rootFolderPath, p.body.tags]),
    [
      ['/movie/1?moveFiles=false', '/disks/two/Movies/Paper Lantern (2024)', '/disks/two/Movies', [3, 8]],
      ['/series/7?moveFiles=false', '/disks/two/TV/Quiet Harbour', '/disks/two/TV', [8]],
    ],
  );
  assert.deepEqual(placed, ['movie', 'tv']);
  assert.deepEqual(settled, [1, 7]);
  const rec = s.get<RepointRecord>(REPOINT_KEY)!;
  assert.equal(rec.phase, 'done');
  assert.deepEqual(rec.moved, { two: 2 });
  assert.equal(rec.left, 1, 'the film on its way');
  assert.match(repointWords(rec), /^Re-point: done .* \(homed: two 2; left: 1\)$/);
  // Done once: nothing more.
  await r.look();
  assert.equal(radarr.puts.length + sonarr.puts.length, 2);
});

test('a title that got a file meanwhile is left, and a restart goes on from the saved cursor', async () => {
  const s = store();
  const radarr = engine([
    { id: 1, path: '/data/Movies/A', monitored: true, hasFile: false },
    { id: 2, path: '/data/Movies/B', monitored: true, hasFile: false },
  ]);
  let n = 0;
  const make = () =>
    new Repoint({
      state: s,
      radarr: () => radarr as never,
      sonarr: () => engine([]) as never,
      torrents: async () => [],
      place: async () => {
        n++;
        // While film 1 is placed, its file arrives.
        if (n === 1) radarr.all[0].hasFile = true;
        return { root: '/disks/two/Movies', tag: 'disk-two' };
      },
      diskOf,
      log: () => {},
    });
  await make().look();
  assert.deepEqual(radarr.puts.map((p) => p.path), ['/movie/2?moveFiles=false']);
  assert.equal(s.get<RepointRecord>(REPOINT_KEY)!.kind, 'tv', 'every film looked at: the shows next');
  assert.equal(s.get<RepointRecord>(REPOINT_KEY)!.left, 1);
  // A new Core (a restart) starts after the cursor: nothing is looked at twice.
  await make().look();
  assert.equal(radarr.puts.length, 1);
  // The download list not read: nothing is re-pointed.
  const s2 = store();
  const r2 = engine([{ id: 1, path: '/data/Movies/A', monitored: true, hasFile: false }]);
  await new Repoint({ state: s2, radarr: () => r2 as never, sonarr: () => engine([]) as never, torrents: async () => null, place: async () => ({ root: '/disks/two/Movies', tag: 'disk-two' }), diskOf, log: () => {} }).look();
  assert.equal(r2.puts.length, 0);
});

test('a re-point cut by a restart goes on after the last title it saved', async () => {
  const s = store();
  s.set(REPOINT_KEY, { phase: 'running', since: 1, kind: 'movie', after: 1, moved: { two: 1 }, left: 0 } satisfies RepointRecord);
  const radarr = engine([
    { id: 1, path: '/data/Movies/A', monitored: true, hasFile: false },
    { id: 2, path: '/data/Movies/B', monitored: true, hasFile: false },
  ]);
  await new Repoint({ state: s, radarr: () => radarr as never, sonarr: () => engine([]) as never, torrents: async () => [], place: async () => ({ root: '/disks/two/Movies', tag: 'disk-two' }), diskOf, log: () => {} }).look();
  assert.deepEqual(radarr.puts.map((p) => p.path), ['/movie/2?moveFiles=false']);
  assert.deepEqual(s.get<RepointRecord>(REPOINT_KEY)!.moved, { two: 2 });
});

test('the re-point stops when stage (b) is closed meanwhile: the cursor is kept, nothing is moved or counted', async () => {
  const s = store();
  const radarr = engine([
    { id: 1, path: '/data/Movies/A', monitored: true, hasFile: false },
    { id: 2, path: '/data/Movies/B', monitored: true, hasFile: false },
  ]);
  let open = true;
  const r = new Repoint({
    state: s,
    radarr: () => radarr as never,
    sonarr: () => engine([]) as never,
    torrents: async () => [],
    // The kill switch is turned on while the first title is placed: what comes back is no stage (b) placement.
    place: async () => ((open = false), { root: '/disks/three/Movies', tag: null }),
    open: () => open,
    diskOf,
    log: () => {},
  });
  await r.look();
  assert.deepEqual(radarr.puts, []);
  const rec = s.get<RepointRecord>(REPOINT_KEY)!;
  assert.deepEqual([rec.kind, rec.after, rec.moved, rec.left], ['movie', 0, {}, 0]);
  await r.look();
  assert.deepEqual(radarr.puts, [], 'closed: nothing looked at');
});
