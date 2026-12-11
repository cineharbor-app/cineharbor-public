import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TAG_REPAIR_KEY, TagRepair, tagRepairBroken, type TagRepairRecord } from '../src/system/tagrepair.ts';

function store() {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

/** An engine with tags and titles; every PUT written down. */
function engine(titles: { id: number; path: string; tags: number[] }[], tags = [{ id: 1, label: 'disk-two' }, { id: 2, label: 'park-two' }, { id: 3, label: 'kids' }, { id: 4, label: 'disk-three' }]) {
  const puts: { path: string; body: { path: string; tags: number[] } }[] = [];
  const all = structuredClone(titles);
  const e = {
    silent: false,
    puts,
    get: async <T>(p: string): Promise<T> => {
      if (e.silent) throw new Error('no answer');
      if (p === '/tag') return structuredClone(tags) as T;
      const one = /\/(\d+)$/.exec(p);
      if (one) return structuredClone(all.find((t) => t.id === Number(one[1]))) as T;
      return structuredClone(all) as T;
    },
    post: async <T>(_p: string, b: { label: string }): Promise<T> => {
      const t = { id: tags.length + 10, label: b.label };
      tags.push(t);
      return t as T;
    },
    put: async <T>(p: string, b: { path: string; tags: number[] }): Promise<T> => {
      puts.push({ path: p, body: b });
      const t = all.find((x) => x.id === Number(/\/(\d+)\?/.exec(p)![1]))!;
      t.tags = b.tags;
      return b as T;
    },
  };
  return e;
}

const diskOf = (p: string) => (p.startsWith('/data/') ? 'main' : /^\/disks\/([^/]+)\//.exec(p)?.[1] ?? null);

test('a title with a wrong disk tag gets the tag of its path within the hour, and a path is never changed to match a tag', async () => {
  const s = store();
  const radarr = engine([
    { id: 1, path: '/disks/two/Movies/A', tags: [3] }, // no tag: gets disk-two, keeps "kids"
    { id: 2, path: '/data/Movies/B', tags: [1] }, // on Main with disk-two: loses it
    { id: 3, path: '/disks/two/Movies/C', tags: [1] }, // right
    { id: 4, path: '/disks/three/Movies/D', tags: [] }, // a disk that takes no downloads: no tag
  ]);
  const sonarr = engine([{ id: 9, path: '/disks/two/TV/S', tags: [1, 4] }]); // two disk tags: only its path's stays
  const r = new TagRepair({ radarr: () => radarr as never, sonarr: () => sonarr as never, state: s, open: () => true, diskOf, tagged: (d) => d === 'two', log: () => {} });
  await r.run();
  assert.deepEqual(
    radarr.puts.map((p) => [p.path, p.body.path, p.body.tags]),
    [
      ['/movie/1?moveFiles=false', '/disks/two/Movies/A', [3, 1]],
      ['/movie/2?moveFiles=false', '/data/Movies/B', []],
    ],
  );
  assert.deepEqual(sonarr.puts.map((p) => p.body.tags), [[1]]);
  assert.equal(s.get<TagRepairRecord>(TAG_REPAIR_KEY)?.fixed, 3);
  // Nothing left to do: the next run changes nothing.
  await r.run();
  assert.equal(radarr.puts.length + sonarr.puts.length, 3);
});

test('a title carrying a park tag loses it', async () => {
  const radarr = engine([{ id: 1, path: '/disks/two/Movies/A', tags: [2] }]);
  const r = new TagRepair({ radarr: () => radarr as never, sonarr: () => engine([]) as never, state: store(), open: () => true, diskOf, tagged: () => true, log: () => {} });
  await r.run();
  assert.deepEqual(radarr.puts.map((p) => p.body.tags), [[1]]);
});

test('an engine that did not answer repairs nothing; before stage (b) nothing runs; a title on no library disk is marked', async () => {
  const s = store();
  const radarr = engine([{ id: 1, path: '/disks/two/Movies/A', tags: [] }]);
  radarr.silent = true;
  const sonarr = engine([{ id: 2, path: '/Users/someone/elsewhere/S', tags: [] }]);
  const r = new TagRepair({ radarr: () => radarr as never, sonarr: () => sonarr as never, state: s, open: () => true, diskOf, tagged: () => true, log: () => {} });
  await r.run();
  assert.equal(radarr.puts.length, 0);
  const rec = s.get<TagRepairRecord>(TAG_REPAIR_KEY)!;
  assert.deepEqual(rec.silent, ['radarr']);
  assert.deepEqual(tagRepairBroken(rec, rec.at), ['1 title(s) whose folder is on no library disk']);
  const closed = engine([{ id: 1, path: '/disks/two/Movies/A', tags: [] }]);
  await new TagRepair({ radarr: () => closed as never, sonarr: () => closed as never, state: store(), open: () => false, diskOf, tagged: () => true, log: () => {} }).run();
  assert.equal(closed.puts.length, 0);
});

test('a tag that could not be set is marked once it has differed for over an hour', () => {
  const rec: TagRepairRecord = { at: 0, fixed: 0, wrong: [{ engine: 'radarr', id: 1, since: 0 }], noDisk: 0 };
  assert.deepEqual(tagRepairBroken(rec, 30 * 60_000), []);
  assert.deepEqual(tagRepairBroken(rec, 61 * 60_000), ['1 title(s) whose disk tag differs from their folder\'s for over an hour']);
});

test('the tag repair asks again before each title: stage (b) closed or a move started meanwhile, it changes nothing more', async () => {
  const radarr = engine([
    { id: 1, path: '/disks/two/Movies/A', tags: [] },
    { id: 2, path: '/disks/two/Movies/B', tags: [] },
  ]);
  let open = true;
  let moving = false;
  const r = new TagRepair({ radarr: () => radarr as never, sonarr: () => engine([]) as never, state: store(), open: () => open, moving: () => moving, diskOf, tagged: () => true, log: () => {} });
  const put = radarr.put;
  radarr.put = (async (p: string, b: never) => {
    const out = await put(p, b);
    moving = true; // a move begins right after the first PUT
    return out;
  }) as typeof radarr.put;
  await r.run();
  assert.deepEqual(radarr.puts.map((p) => p.path), ['/movie/1?moveFiles=false']);
  moving = false;
  open = false;
  const r2 = engine([{ id: 1, path: '/disks/two/Movies/A', tags: [] }]);
  let asks = 0;
  await new TagRepair({ radarr: () => r2 as never, sonarr: () => engine([]) as never, state: store(), open: () => (asks++ === 0), moving: () => false, diskOf, tagged: () => true, log: () => {} }).run();
  assert.deepEqual(r2.puts, [], 'closed after the run began: no PUT');
});
