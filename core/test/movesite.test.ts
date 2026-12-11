// Move all and the move to a new Mac ask the list of private sites: a grab caught during
// a move is a site's by its indexer or its own trackers (kept seeding), the manifest lists the sites' torrents under the
// stored name, the new Mac's check fails on one of them missing, and the sites' helper programs are stopped and started
// around the move. Made-up sites only: this test names no real one, and holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { useSitesForTest, names } from '../src/sites/index.ts';
import { NO_DUTY, type Site } from '../src/sites/site.ts';
import { prepareWorld } from '../src/system/moveworld.ts';
import { MoveChecks } from '../src/system/movechecks.ts';
import { siteList, type MoveManifest } from '../src/system/movemac.ts';
import { dupOfSite } from '../src/system/moveall.ts';
import { rig, write } from './moverig.ts';

/** A made-up site whose torrents and releases carry `word`; `unsure`: a torrent naming no tracker cannot be told. */
function fake(id: string, word: string, o: { unsure?: boolean; calls?: string[]; stored?: Partial<Site['names']> } = {}): Site {
  const re = new RegExp(word, 'i');
  return {
    id,
    label: id.toUpperCase(),
    names: o.stored ?? {},
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    fromSite: async (q, t) => {
      if (t.tracker) return re.test(t.tracker);
      if (o.unsure) return null;
      return (await q.trackers(t.hash)).some((u) => re.test(u));
    },
    remembered: () => undefined,
    duty: NO_DUTY,
    ...(o.calls
      ? {
          move: {
            stop: async () => void o.calls!.push(`${id} stop`),
            start: (ctx: { settings: unknown; secrets: unknown }) => void o.calls!.push(`${id} start${ctx.settings && ctx.secrets ? ' with settings' : ''}`),
          },
        }
      : {}),
  };
}

async function usingAsync<R>(list: readonly Site[], fn: () => Promise<R>): Promise<R> {
  const back = useSitesForTest(list);
  try {
    return await fn();
  } finally {
    back();
  }
}

/** The preparation's view of this Mac (system/moveworld.ts) over a fake qBittorrent. */
function world(list: { hash: string; name: string; category?: string; tracker?: string }[], trackers: Record<string, string[]> = {}) {
  const asked: string[] = [];
  const mem = new Map<string, unknown>();
  const w = {
    db: {},
    stack: {
      engines: () => ({
        qbit: {
          torrents: async () => list,
          trackers: async (h: string) => (asked.push(h), trackers[h] ?? []),
        },
        sonarr: { get: async () => [] },
        radarr: { get: async () => [] },
      }),
    },
    settings: { get: () => ({ libraryRoot: '/data/CineHarbor', libraryDisks: [] }) },
    secrets: { get: () => ({}) },
    state: { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) },
    channel: () => 'beta',
    version: 'v',
    log: () => {},
  };
  const deps = prepareWorld(w as never, { busy: () => null, waits: {} as never, nobody: () => true, onTrial: () => false, restart: () => {} });
  return { deps, asked };
}

const TORRENTS = [
  { hash: 'AA', name: 'Alpha.Show.S01', category: 'tv', tracker: 'https://tracker.alpha.example/announce' },
  { hash: 'BB', name: 'Beta.Film.2020', category: 'movies', tracker: 'https://tracker.beta.example/announce' },
  { hash: 'CC', name: 'Public.Film.2021', category: 'movies', tracker: 'udp://open.example/announce' },
  { hash: 'DD', name: 'Nameless.2022', category: 'movies', tracker: '' },
];

test('with no private site, the manifest lists no torrent of a site (under the neutral name) and nothing is asked of a tracker', async () => {
  await usingAsync([], async () => {
    const { deps, asked } = world(TORRENTS, { DD: ['https://tracker.alpha.example/announce'] });
    const t = (await deps.counts()).torrents;
    assert.deepEqual(Object.keys(t), ['total', 'byCategory', 'private']);
    assert.deepEqual(siteList({ torrents: t }), []);
    assert.deepEqual(asked, []);
  });
});

test('with private sites, the manifest lists every site\'s torrents in one list, by the row\'s tracker or the torrent\'s own trackers', async () => {
  for (const order of [[fake('alpha', 'alpha'), fake('beta', 'beta')], [fake('beta', 'beta'), fake('alpha', 'alpha')]]) {
    await usingAsync(order, async () => {
      const { deps } = world(TORRENTS, { DD: ['** [DHT] **', 'https://tracker.alpha.example/announce?key=x'] });
      const t = (await deps.counts()).torrents;
      assert.deepEqual(siteList({ torrents: t }).map((x) => x.hash), ['aa', 'bb', 'dd']);
      assert.equal(t.total, 4);
    });
  }
});

test("a torrent whose site cannot be told stops the manifest's count (tried again), never listed as public", async () => {
  await usingAsync([fake('alpha', 'alpha', { unsure: true })], async () => {
    const { deps } = world(TORRENTS);
    await assert.rejects(() => deps.counts(), /torrents_not_read/);
  });
});

test("the new Mac's check fails on a site's torrent missing, with the installed site's stored names", async () => {
  const check = async (list: string[]) => {
    const m = { torrents: { total: 2, byCategory: {}, [names().manifestList]: [{ hash: 'aa', name: 'Alpha.Show.S01' }] } } as unknown as MoveManifest;
    const c = new MoveChecks({ state: { get: () => null, set: () => {} }, torrents: async () => list.map((hash) => ({ hash, name: hash, state: 'uploading' })) } as never);
    return (c as unknown as { torrents(m: MoveManifest): Promise<{ status: string; code: string; n: Record<string, number>; missing?: string[] }> }).torrents(m);
  };
  await usingAsync([fake('alpha', 'alpha')], async () => {
    assert.deepEqual(await check(['cc', 'dd']), { status: 'failed', code: 'private_missing', n: { have: 2, had: 2, privateMissing: 1, private: 1 }, missing: ['Alpha.Show.S01'] });
    assert.deepEqual(await check(['aa', 'cc']), { status: 'passed', code: 'all_here', n: { have: 2, had: 2, privateMissing: 0, private: 1 } });
  });
  // A site that spells the stored names its own way is read and written with them.
  await usingAsync([fake('alpha', 'alpha', { stored: { manifestList: 'alphaList', missingCode: 'alpha_missing', missingCount: 'alphaMissing' } })], async () => {
    assert.deepEqual(await check(['cc']), { status: 'failed', code: 'alpha_missing', n: { have: 1, had: 2, alphaMissing: 1, alphaList: 1 }, missing: ['Alpha.Show.S01'] });
  });
});

/** Move all with two grabs caught for titles in its queue; `tracker` and `indexer` are the first grab's. */
async function caught(o: { indexer: string; tracker: string; trackersFail?: boolean }) {
  const x = rig({
    shows: [
      { id: 11, title: 'Cedar', path: '/data/TV/Cedar', statistics: { sizeOnDisk: 2000, episodeFileCount: 2 } },
      { id: 12, title: 'Dogwood', path: '/data/TV/Dogwood', statistics: { sizeOnDisk: 2000, episodeFileCount: 2 } },
    ],
  });
  write(path.join(x.main, 'TV/Cedar/Cedar S01E01.mkv'), 1000);
  write(path.join(x.main, 'TV/Dogwood/Dogwood S01E01.mkv'), 1000);
  await x.q.start('main', 'tm');
  const later = new Date(Date.now() + 1000).toISOString();
  x.engine.queue.tv = [
    { id: 501, downloadId: 'AAA', seriesId: 11, episodeId: 9, episode: { seasonNumber: 1, episodeNumber: 1 }, indexer: o.indexer, title: 'Cedar.S01E01.720p', added: later },
    { id: 502, downloadId: 'BBB', seriesId: 12, episodeId: 8, episode: { seasonNumber: 1, episodeNumber: 1 }, indexer: 'Public', title: 'Dogwood.S01E01.1080p', added: later },
  ];
  x.torrents.push({ hash: 'aaa', name: 'Cedar.S01E01.720p', tracker: o.tracker }, { hash: 'bbb', name: 'Dogwood.S01E01.1080p', tracker: 'udp://open.example' });
  if (o.trackersFail)
    x.qbit.trackers = async () => {
      throw new Error('timeout');
    };
  await x.q.guard();
  const deleted = (id: number) => x.calls.find((c) => c.includes(`/queue/${id}?`)) ?? null;
  return { x, deleted };
}
const KEPT = 'sonarr delete /queue/501?removeFromClient=false&blocklist=false&skipRedownload=true';
const REMOVED = 'sonarr delete /queue/501?removeFromClient=true&blocklist=true&skipRedownload=true';

test("a grab caught during Move all is kept seeding when a site claims it by its indexer or its own trackers, with one site or several", async () => {
  for (const list of [[fake('alpha', 'alpha')], [fake('beta', 'beta'), fake('alpha', 'alpha')]]) {
    await usingAsync(list, async () => {
      const byIndexer = await caught({ indexer: 'Alpha (Prowlarr)', tracker: '' });
      assert.equal(byIndexer.deleted(501), KEPT);
      const byTracker = await caught({ indexer: 'Somewhere', tracker: 'https://tracker.alpha.example/announce' });
      assert.equal(byTracker.deleted(501), KEPT);
      assert.deepEqual(byTracker.x.run()?.duplicates?.map(dupOfSite), [true, false]);
      // Stored under the installed site's name (the neutral one here: the made-up site gives none).
      assert.deepEqual(byTracker.x.run()?.duplicates?.map((d) => Object.keys(d)), [['kind', 'id', 'release', 'private', 'at'], ['kind', 'id', 'release', 'private', 'at']]);
      assert.equal(byTracker.deleted(502), 'sonarr delete /queue/502?removeFromClient=true&blocklist=true&skipRedownload=true');
    });
  }
});

test('a grab whose site cannot be told is left alone during Move all: not removed, not taken from its queue', async () => {
  for (const list of [[fake('alpha', 'alpha', { unsure: true })], [fake('alpha', 'alpha'), fake('beta', 'beta', { unsure: true })]]) {
    await usingAsync(list, async () => {
      const { deleted, x } = await caught({ indexer: 'Somewhere', tracker: '' });
      assert.equal(deleted(501), null);
      assert.equal(x.run()?.duplicates?.length, 1, 'only the public one');
    });
  }
  // The trackers question fails: the same.
  await usingAsync([fake('alpha', 'alpha')], async () => {
    const { deleted } = await caught({ indexer: 'Somewhere', tracker: '', trackersFail: true });
    assert.equal(deleted(501), null);
  });
});

test('with no private site, a grab caught during Move all is public: removed with its data, as public ones always were', async () => {
  await usingAsync([], async () => {
    const { deleted, x } = await caught({ indexer: 'Alpha (Prowlarr)', tracker: 'https://tracker.alpha.example/announce' });
    assert.equal(deleted(501), REMOVED);
    assert.deepEqual(x.run()?.duplicates?.map(dupOfSite), [false, false]);
  });
});

test("the move stops every site's helper programs with the engines and starts them again on an undo; with no site, nothing", async () => {
  const calls: string[] = [];
  await usingAsync([fake('alpha', 'alpha', { calls }), fake('beta', 'beta'), fake('gamma', 'gamma', { calls })], async () => {
    const { deps } = world([]);
    await deps.stopHelpers();
    deps.startHelpers();
  });
  assert.deepEqual(calls, ['alpha stop', 'gamma stop', 'alpha start with settings', 'gamma start with settings']);
  await usingAsync([], async () => {
    const { deps } = world([]);
    await deps.stopHelpers();
    deps.startHelpers();
  });
});

test("a manifest with no list of a private site's torrents (written by a build with no site, or one that spells the list another way) reads as an empty list", async () => {
  // Before: undefined, and the log line of the backup and State now's line of the manifest threw on its length.
  const { siteList } = await import('../src/system/movemac.ts');
  assert.deepEqual(siteList({ torrents: { total: 3, byCategory: { tv: 3 } } } as never), []);
  const { moveMacLines } = await import('../src/system/movelines.ts');
  const manifest = { at: 1, version: '1.0.0', uuid: 'A', torrents: { total: 3, byCategory: { tv: 3 } }, movies: 0, shows: 0, libraryDisks: [] };
  assert.doesNotThrow(() => moveMacLines({ get: (k: string) => (k === 'move.manifest' ? manifest : null) as never, now: 5, holds: [], enginesUp: true }));
});
