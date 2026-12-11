// The stalled cleaner asks the installed private sites: whose a torrent is (`fromSite`), the
// point past which dropping one counts against the account (`dropFrom`), and the rule for removing a seeded download nobody
// needs (`duty().notNeeded`). Made-up sites only: this test names no real one, and holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keptFromReplace, startStalledCleaner } from '../src/engines/stalled.ts';
import { useSitesForTest } from '../src/sites/index.ts';
import { NEUTRAL_NAMES, NO_DUTY, type Site } from '../src/sites/site.ts';

const TRACKER = 'https://tracker.example.org/announce';
const PUBLIC = 'udp://open.tracker:1337';

/**
 * A made-up site: its torrents carry `example` in their tracker or indexer. `tell`: what its own look at a torrent's
 * trackers answers (null: it cannot tell right now). `due`: what its rule says of a seeded download nobody needs.
 */
function site(o: { tell?: (hash: string) => boolean | null; due?: boolean; dropFrom?: number; noNotNeeded?: boolean } = {}): Site {
  const re = /example/i;
  return {
    id: 'example',
    label: 'Example',
    names: { notNeededWhy: 'notExample' },
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    fromSite: async (_q, t) => (t.tracker ? re.test(t.tracker) : (o.tell ? o.tell(t.hash) : false)),
    remembered: () => undefined,
    dropFrom: o.dropFrom ?? 0.2,
    duty: {
      ...NO_DUTY,
      memory: () => ({ guard: {}, partial: {} }),
      ...(o.noNotNeeded ? {} : { notNeeded: { refused: () => true, due: () => o.due ?? true } }),
    },
  };
}

type Fake = {
  torrents: Record<string, unknown>[];
  sonarrQueue?: Record<string, unknown>[];
  /** Sonarr's history of one download, by hash. */
  history?: Record<string, Record<string, unknown>[]>;
  /** Sonarr's episodes of a show. */
  episodes?: Record<string, unknown>[];
};

/** Runs the cleaner for about 150 ms, or until `until` holds (at most 2 s); returns what it asked to remove or start. */
async function runCleaner(f: Fake, until?: (calls: string[]) => boolean, saved: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const released: string[] = [];
  const state = new Map<string, unknown>(Object.entries(saved));
  const store = { get: <T>(k: string) => (state.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void state.set(k, v) };
  const arr = (name: string, queue: Record<string, unknown>[]) => ({
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: queue };
      if (p.startsWith('/history?downloadId=')) return { records: name === 'sonarr' ? (f.history?.[p.split('=')[1].split('&')[0].toLowerCase()] ?? []) : [] };
      if (p.startsWith('/history')) return { records: [] };
      if (p.startsWith('/episode?seriesId=')) return f.episodes ?? [];
      return [];
    },
    delete: async (p: string) => void calls.push(`${name} DELETE ${p}`),
    post: async (p: string) => void calls.push(`${name} POST ${p}`),
  });
  const qbit = {
    torrents: async () => f.torrents.map((t) => ({ save_path: '/data/.downloads', content_path: `/data/.downloads/${t.name}`, ...t })),
    trackers: async () => {
      throw new Error('a made-up site answers for itself');
    },
    deleteTorrents: async (h: string[], files: boolean) => void calls.push(`qbit delete ${h.join('|')} files=${files}`),
    files: async () => [],
    setFilePriority: async () => {},
    stopTorrents: async () => {},
    startTorrents: async (h: string[]) => void calls.push(`qbit start ${h.join('|')}`),
    recheck: async () => {},
  };
  const stack = { status: async () => ({ phase: 'ready' }), holds: () => [], engines: () => ({ qbit, sonarr: arr('sonarr', f.sonarrQueue ?? []), radarr: arr('radarr', []) }) };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stalledsite-'));
  const stop = startStalledCleaner(stack as never, { get: () => ({ setupComplete: true, libraryRoot: root }) } as never, () => {}, { intervalMs: 40, onReleased: (h) => void released.push(h), store: store as never });
  await new Promise((r) => setTimeout(r, 150));
  for (let waited = 150; until && !until(calls) && waited < 2000; waited += 50) await new Promise((r) => setTimeout(r, 50));
  stop();
  await new Promise((r) => setTimeout(r, 50));
  return { calls, released, state };
}

const notUpgrade = (id: number, downloadId: string) => ({ id, downloadId, title: 'Show.S06E03.1080p.WEB-GRP', indexer: '', episodeId: 5, seriesId: 1, trackedDownloadState: 'importBlocked', statusMessages: [{ messages: ['Not an upgrade for existing episode file(s)'] }] });
const done = (hash: string, tracker: string) => ({ hash, name: `Show.S06E03.${hash}`, state: 'uploading', category: 'tv', tracker, progress: 1, size: 2e9 });
const imported = (hash: string) => [
  { id: 1, eventType: 'grabbed', downloadId: hash.toUpperCase(), data: { indexer: 'Some (Prowlarr)' } },
  { id: 2, eventType: 'downloadFolderImported', downloadId: hash.toUpperCase() },
];

test("a site's finished download the engine will not import is released to keep seeding, told by the site through the list of sites; one it cannot tell about is left alone", async () => {
  const restore = useSitesForTest([site({ tell: (h) => (h === 'aa02' ? true : h === 'aa04' ? null : false) })]);
  try {
    const { calls, released } = await runCleaner({
      torrents: [done('aa01', TRACKER), done('aa02', ''), done('aa03', ''), done('aa04', '')],
      sonarrQueue: [notUpgrade(1, 'AA01'), notUpgrade(2, 'AA02'), notUpgrade(3, 'AA03'), notUpgrade(4, 'AA04')],
    });
    for (const id of [1, 2, 4]) assert.ok(!calls.some((c) => c.startsWith(`sonarr DELETE /queue/${id}?removeFromClient=true`)), `queue item ${id} removed with its torrent`);
    assert.deepEqual([...new Set(released)].sort(), ['aa01', 'aa02']);
    assert.deepEqual(calls.filter((c) => c.includes('/queue/4')), [], 'could not tell: nothing done');
    // A public one in the same state is still thrown away.
    assert.ok(calls.includes('sonarr DELETE /queue/3?removeFromClient=true&blocklist=true&skipRedownload=true'));
  } finally {
    restore();
  }
});

for (const state of ['error', 'checkingResumeData', 'missingFiles']) {
  test(`an imported torrent shown as "${state}" that a site claims, or cannot tell about, is never deleted; a public one is`, async () => {
    const t = (hash: string) => ({ hash, name: `Show.S02E04.${hash}`, state, category: 'tv', tracker: '', progress: 1, size: 2e9 });
    const [own, unsure, pub] = [`b1${state.length}`, `b2${state.length}`, `b3${state.length}`];
    const restore = useSitesForTest([site({ tell: (h) => (h === own ? true : h === unsure ? null : false) })]);
    try {
      const { calls } = await runCleaner({ torrents: [t(own), t(unsure), t(pub)], history: { [own]: imported(own), [unsure]: imported(unsure), [pub]: imported(pub) } });
      assert.deepEqual(calls.filter((c) => c.startsWith(`qbit delete ${own}`) || c.startsWith(`qbit delete ${unsure}`)), []);
      assert.ok(calls.some((c) => c.startsWith(`qbit delete ${pub}`)), 'public leftover cleaned');
    } finally {
      restore();
    }
  });
}

test('with no private site installed, the same leftovers are public and cleaned, and nothing is asked of a tracker list', async () => {
  const restore = useSitesForTest([]);
  try {
    const t = { hash: 'c001', name: 'Show.S02E04.c001', state: 'error', category: 'tv', tracker: '', progress: 1, size: 2e9 };
    const { calls } = await runCleaner({ torrents: [t], history: { c001: imported('c001') } });
    assert.ok(calls.some((c) => c.startsWith('qbit delete c001')));
  } finally {
    restore();
  }
});

test("the replace keeps a site's download from the site's own point on (here 20 %), and a public one whose site is told; no site: never kept", () => {
  const restore = useSitesForTest([site({ dropFrom: 0.2 })]);
  try {
    assert.equal(keptFromReplace('Example (Prowlarr)', false, 0.15), false);
    assert.equal(keptFromReplace('Example (Prowlarr)', false, 0.2), true);
    assert.equal(keptFromReplace('', true, 0.5), true);
    // Could not tell is kept as the site's.
    assert.equal(keptFromReplace('', null, 0.5), true);
    assert.equal(keptFromReplace('Public', false, 0.9), false);
  } finally {
    restore();
  }
  const none = useSitesForTest([]);
  try {
    assert.equal(keptFromReplace('Example (Prowlarr)', null, 0.9), false);
  } finally {
    none();
  }
});

const seeded = (hash: string) => ({ ...done(hash, ''), ratio: 1.2, seeding_time: 90 * 3600 });
const episodes = [{ id: 5, hasFile: true, seasonNumber: 6, episodeNumber: 3 }];
const removedWithFiles = (calls: string[], id: number) => calls.some((c) => c === `sonarr DELETE /queue/${id}?removeFromClient=true&blocklist=false&skipRedownload=true`);

test("a seeded download nobody needs is removed only when its site claims it and its site's rule says it is due", async () => {
  const restore = useSitesForTest([site({ tell: (h) => h === 'dd01' })]);
  try {
    const { calls, state } = await runCleaner({ torrents: [seeded('dd01')], sonarrQueue: [notUpgrade(11, 'DD01')], episodes }, (c) => removedWithFiles(c, 11));
    assert.ok(removedWithFiles(calls, 11));
    assert.equal((state.get('seed.notNeeded') as { done?: { outcome: string }[] }).done?.[0]?.outcome, 'removed');
  } finally {
    restore();
  }
});

test("a seeded download nobody needs that its site cannot tell about, that is not the site's, or that still owes, is never removed", async () => {
  for (const [label, s] of [
    ['cannot tell', site({ tell: () => null })],
    ['not the site\'s', site({ tell: () => false })],
    ['still owes', site({ tell: () => true, due: false })],
  ] as const) {
    const restore = useSitesForTest([s]);
    try {
      const { calls } = await runCleaner({ torrents: [seeded('dd02')], sonarrQueue: [notUpgrade(12, 'DD02')], episodes });
      assert.ok(!calls.some((c) => c.startsWith('sonarr DELETE /queue/12?removeFromClient=true&blocklist=false')), label);
    } finally {
      restore();
    }
  }
});

test("a saved removal whose torrent is not the site's ends kept with the site's own stored word", async () => {
  const restore = useSitesForTest([site({ tell: () => false })]);
  try {
    const saved = { 'seed.notNeeded': { want: { dd03: { at: Date.now(), kind: 'tv', eps: 1 } } } };
    const { calls, state } = await runCleaner({ torrents: [seeded('dd03')], sonarrQueue: [notUpgrade(13, 'DD03')], episodes }, undefined, saved);
    assert.ok(!calls.some((c) => c.startsWith('sonarr DELETE /queue/13?removeFromClient=true&blocklist=false')));
    const end = (state.get('seed.notNeeded') as { want?: object; done?: { outcome: string; why?: string }[] }).done?.[0];
    assert.deepEqual([end?.outcome, end?.why], ['kept', 'notExample']);
  } finally {
    restore();
  }
  assert.equal(NEUTRAL_NAMES.notNeededWhy, 'notPrivate');
});

test('a site with no rule for seeded downloads nobody needs, and a build with no site, remove none of them', async () => {
  for (const list of [[site({ tell: () => true, noNotNeeded: true })], []]) {
    const restore = useSitesForTest(list);
    try {
      const { calls } = await runCleaner({ torrents: [seeded('dd04')], sonarrQueue: [notUpgrade(14, 'DD04')], episodes });
      assert.ok(!calls.some((c) => c.startsWith('sonarr DELETE /queue/14?removeFromClient=true&blocklist=false')));
    } finally {
      restore();
    }
  }
});

test("with two sites, a download nobody claims is due only if every site's rule says so; a site with no rule never lets it go", async () => {
  const { duty } = await import('../src/sites/index.ts');
  const other = (id: string, due: boolean | null): Site => ({ ...site({ due: due ?? true, noNotNeeded: due === null }), id, label: id, names: {}, tracker: (t) => t.includes(id), indexer: (n) => n.includes(id), definition: () => false });
  const row = { hash: 'ee01', progress: 1, ratio: 1, seeding_time: 0 };
  const ask = (list: Site[]) => {
    const restore = useSitesForTest(list);
    try {
      const nn = duty().notNeeded;
      return nn ? nn.due(row, { guard: {}, partial: {} }) : 'none';
    } finally {
      restore();
    }
  };
  assert.equal(ask([other('alpha', true), other('beta', true)]), true);
  assert.equal(ask([other('alpha', true), other('beta', false)]), false);
  assert.equal(ask([other('alpha', true), other('beta', null)]), false);
  assert.equal(ask([other('alpha', null), other('beta', null)]), 'none');
});
