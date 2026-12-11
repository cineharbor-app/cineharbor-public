// The pause and its guard ask the installed private sites: whose a torrent is by its tracker
// text, by what was already found out, by its queue record's indexer, or by its own trackers (`siteTracker`,
// `rememberedSite`, `siteIndexer`, `fromSite`). Made-up sites only: this test names no real one, and holds in the public
// copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancelAddedWhilePaused, enforcePause, pauseDownloads, resumeDownloads } from '../src/engines/pause.ts';
import { useSitesForTest } from '../src/sites/index.ts';
import type { Site } from '../src/sites/site.ts';

const TRACKER = 'https://tracker.example.org/announce';
const PUBLIC = 'udp://open.tracker:1337/announce';

/** A made-up site: its torrents carry `example` in their tracker or indexer; `tell` answers its own look at a torrent's trackers. */
function site(tell: (hash: string) => boolean | null): Site {
  const re = /example/i;
  return {
    id: 'example',
    label: 'Example',
    names: {},
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    fromSite: async (_q, t) => (t.tracker ? re.test(t.tracker) : tell(t.hash)),
    remembered: () => undefined,
  };
}

const state = (entries: [string, unknown][] = []) => {
  const mem = new Map<string, unknown>(entries);
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
};

test("while paused, a download added meanwhile is cancelled only when it is surely public: a site's by its tracker, its indexer or its own look stays, and so does one its site cannot tell about", async () => {
  const restore = useSitesForTest([site((h) => (h === 'S3' ? true : h === 'U4' ? null : false))]);
  try {
    const at = '2026-11-09T00:00:00Z';
    const t0 = Date.parse(at) / 1000;
    const s = state([['downloads.paused', { at, hashes: [] }]]);
    const del: string[] = [];
    const row = (hash: string, tracker: string) => ({ hash, name: `Made.Up.${hash}`, state: 'stoppedDL', progress: 0, added_on: t0 + 60, category: 'movies', tracker });
    const stack = {
      engines: () => ({
        qbit: { torrents: async () => [row('S1', TRACKER), row('S2', ''), row('S3', ''), row('U4', ''), row('P5', '')], deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`) },
        radarr: {
          get: async () => ({ records: [{ id: 2, downloadId: 'S2', indexer: 'Example (Prowlarr)' }, { id: 5, downloadId: 'P5', indexer: 'Public (Prowlarr)' }] }),
          delete: async (p: string) => void del.push(`radarr:${p.split('?')[0]}`),
        },
        sonarr: { get: async () => ({ records: [] }), delete: async () => {} },
      }),
    };
    assert.equal(await cancelAddedWhilePaused(stack as never, s as never), 1);
    assert.deepEqual(del, ['radarr:/queue/5']);
  } finally {
    restore();
  }
});

test('with no private site installed, the same downloads are all public: each one added meanwhile is cancelled, and no tracker list is asked', async () => {
  const restore = useSitesForTest([]);
  try {
    const at = '2026-11-09T00:00:00Z';
    const t0 = Date.parse(at) / 1000;
    const s = state([['downloads.paused', { at, hashes: [] }]]);
    const del: string[] = [];
    const stack = {
      engines: () => ({
        qbit: {
          torrents: async () => [{ hash: 'N1', name: 'Made.Up.N1', state: 'stoppedDL', progress: 0, added_on: t0 + 60, category: 'movies', tracker: TRACKER }],
          trackers: async () => {
            throw new Error('nothing may be asked');
          },
          deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`),
        },
        radarr: { get: async () => ({ records: [] }), delete: async () => {} },
        sonarr: { get: async () => ({ records: [] }), delete: async () => {} },
      }),
    };
    assert.equal(await cancelAddedWhilePaused(stack as never, s as never), 1);
    assert.deepEqual(del, ['qbit:N1']);
  } finally {
    restore();
  }
});

type Row = { hash: string; name: string; state: string; progress: number; tracker?: string; completion_on?: number };
function world(rows: Row[]) {
  const s = state();
  const stopped: string[] = [];
  const started: string[] = [];
  const qbit = {
    setPreferences: async () => {},
    torrents: async () => rows.map((r) => ({ ...r })),
    stopTorrents: async (h: string[]) => {
      stopped.push(...h);
      for (const r of rows) if (h.includes(r.hash)) r.state = r.progress >= 1 ? 'stoppedUP' : 'stoppedDL';
    },
    startTorrents: async (h: string[]) => {
      started.push(...h);
      for (const r of rows) if (h.includes(r.hash)) r.state = 'downloading';
    },
    trackers: async () => {
      throw new Error('a made-up site answers for itself');
    },
  };
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit, prowlarr: { get: async () => [], put: async () => {}, post: async () => {} } }) };
  return { s, stack, stopped, started };
}

test("a pause leaves a site's torrent that was whole once and is mending itself alone (by its tracker text or its own look), and one its site cannot tell about; a public one is stopped; the resume starts what the pause stopped and leaves a site's stopped seeding alone", async () => {
  const restore = useSitesForTest([site((h) => (h === 'm2site' ? true : h === 'm3unsure' ? null : false))]);
  try {
    const done = Math.floor(Date.now() / 1000) - 3600;
    const w = world([
      { hash: 'm1site', name: 'Made.Up.Mending.1', state: 'stalledDL', progress: 0.992, tracker: TRACKER, completion_on: done },
      { hash: 'm2site', name: 'Made.Up.Mending.2', state: 'stalledDL', progress: 0.992, tracker: '', completion_on: done },
      { hash: 'm3unsure', name: 'Made.Up.Mending.3', state: 'stalledDL', progress: 0.992, tracker: '', completion_on: done },
      { hash: 'm4pub', name: 'Made.Up.Mending.4', state: 'stalledDL', progress: 0.992, tracker: PUBLIC, completion_on: done },
      { hash: 'n5new', name: 'Made.Up.New.5', state: 'downloading', progress: 0.4, tracker: TRACKER, completion_on: 0 },
      // A site's whole torrent stopped by its seeding guard: neither the pause nor the resume touches it.
      { hash: 'o6seeded', name: 'Made.Up.Seeded.6', state: 'stoppedUP', progress: 1, tracker: TRACKER, completion_on: done },
    ]);
    await pauseDownloads(w.stack as never, w.s as never);
    // The request asks nothing: the row's text tells the site's mending one and the public one; one never whole is
    // stopped, a site's too (that question is the owner's).
    assert.deepEqual(w.stopped.sort(), ['m4pub', 'n5new']);
    assert.equal(await enforcePause(w.stack as never, w.s as never), 0);
    assert.deepEqual(w.stopped.sort(), ['m4pub', 'n5new'], 'the round leaves the site\'s own and the one its site cannot tell about');
    await resumeDownloads(w.stack as never, w.s as never);
    assert.deepEqual(w.started.sort(), ['m4pub', 'n5new']);
  } finally {
    restore();
  }
});
