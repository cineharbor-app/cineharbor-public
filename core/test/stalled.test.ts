import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDead } from '../src/engines/stalled.ts';

const base = { hash: 'h', name: 'n', progress: 0, last_activity: 0, added_on: 0, num_complete: 0, num_seeds: 0 };
const now = 1_000_000;
test('metadata that never arrives is dead after 2h active', () => {
  assert.ok(isDead({ ...base, state: 'metaDL', time_active: 3 * 3600 }, now));
  assert.ok(!isDead({ ...base, state: 'metaDL', time_active: 600 }, now));
});
test('stalled with no seeders for a day is dead; with seeders it is not', () => {
  assert.ok(isDead({ ...base, state: 'stalledDL', time_active: 13 * 3600, last_activity: now - 25 * 3600 }, now));
  assert.ok(!isDead({ ...base, state: 'stalledDL', time_active: 13 * 3600, last_activity: now - 25 * 3600, num_complete: 2 }, now));
  assert.ok(!isDead({ ...base, state: 'stalledDL', time_active: 13 * 3600, last_activity: now - 3600 }, now));
  assert.ok(!isDead({ ...base, state: 'queuedDL', time_active: 99 * 3600 }, now));
});

import { junkDownloads } from '../src/engines/stalled.ts';

test('junkDownloads: importPending non-upgrades too, but not a pack with an episode still to import', () => {
  const nu = [{ messages: ['Not a Custom Format upgrade for existing episode file(s).'] }];
  const r = junkDownloads([
    { id: 1, downloadId: 'A', title: 'Dead City S02E06', trackedDownloadState: 'importPending', statusMessages: nu },
    { id: 2, downloadId: 'B', title: 'Pack E01', trackedDownloadState: 'importPending', statusMessages: nu },
    { id: 3, downloadId: 'B', title: 'Pack E02', trackedDownloadState: 'importPending', statusMessages: [] },
    { id: 4, downloadId: 'C', title: 'Still downloading', trackedDownloadState: 'downloading', statusMessages: nu },
  ]);
  assert.deepEqual(r.map((x) => [x.rec.id, x.why]), [[1, 'not_upgrade']]);
});

import { regrabbedAfterImport } from '../src/engines/stalled.ts';
test('regrabbedAfterImport: a grab after the import is a pointless re-download', () => {
  const h = 'ABC';
  const recs = [
    { id: 1, eventType: 'grabbed', downloadId: h, date: '2026-11-06T11:13:00Z' },
    { id: 2, eventType: 'downloadFolderImported', downloadId: h, date: '2026-11-06T11:45:00Z' },
    { id: 3, eventType: 'grabbed', downloadId: h, date: '2026-11-06T12:16:00Z' },
    { id: 4, eventType: 'grabbed', downloadId: h, date: '2026-11-06T16:28:00Z' },
  ];
  assert.equal(regrabbedAfterImport(recs, 'abc'), 4);
  assert.equal(regrabbedAfterImport(recs.slice(0, 2), 'abc'), null); // imported, no new grab
  assert.equal(regrabbedAfterImport([recs[0]], 'abc'), null); // never imported
  assert.equal(regrabbedAfterImport([...recs, { id: 5, eventType: 'downloadFailed', downloadId: h, date: '2026-11-06T16:40:00Z' }], 'abc'), null); // already blocked
});

import { selfUpgradeLoops } from '../src/engines/stalled.ts';
test('selfUpgradeLoops: a release imported twice and grabbed again is blocked once', () => {
  const now = Date.parse('2026-11-06T18:20:00Z');
  const t = 'Possible Love 2026 1080p (DUAL) WEB-DL HEVC x265 5.1 BONE';
  const r = (id: number, eventType: string, date: string, downloadId: string) => ({ id, eventType, date, sourceTitle: t, movieId: 7, downloadId });
  const recs = [
    r(1, 'downloadFolderImported', '2026-11-06T17:15:37Z', 'A'),
    r(2, 'grabbed', '2026-11-06T17:43:39Z', 'B'),
    r(3, 'downloadFolderImported', '2026-11-06T17:46:37Z', 'B'),
    r(4, 'grabbed', '2026-11-06T18:14:19Z', 'C'),
  ];
  assert.deepEqual(selfUpgradeLoops(recs, now).map((x) => x.id), [4]);
  assert.deepEqual(selfUpgradeLoops(recs.slice(0, 3), now), []); // no new grab yet
  assert.deepEqual(selfUpgradeLoops([...recs, r(5, 'downloadFailed', '2026-11-06T18:15:00Z', 'C')], now), []); // already blocked
  assert.deepEqual(selfUpgradeLoops([recs[0], recs[3]], now), []); // imported only once: a normal upgrade
});

test('almost finished (95%+) with no seeders gets 3 days before it is replaced', () => {
  const t = { ...base, state: 'stalledDL', progress: 0.976, time_active: 13 * 3600 };
  assert.ok(!isDead({ ...t, last_activity: now - 25 * 3600 }, now));
  assert.ok(isDead({ ...t, last_activity: now - 73 * 3600 }, now));
});

import { UPSCALE } from '../src/engines/profiles.ts';

test('a movie Radarr matched by ID only (name differs from the title) is imported once, by its main video file', async () => {
  const { importMatchedById } = await import('../src/engines/stalled.ts');
  const posted: unknown[] = [];
  const engine = {
    get: async () => [
      { path: '/data/.downloads/M/YTS.GG - Official site.txt', size: 1 },
      { path: '/data/.downloads/M/Mirzapur.The.Film.2026.2160p.mkv', size: 9e9, quality: { q: 1 }, languages: [], releaseGroup: 'YTS', rejections: [{ reason: 'Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.' }] },
    ],
    post: async (_p: string, b: unknown) => void posted.push(b),
  };
  const rec = { id: 1, movieId: 7, downloadId: 'ABC', title: 'Mirzapur The Film (2026)', trackedDownloadState: 'importBlocked', statusMessages: [{ messages: ['Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.'] }] };
  const tried = new Set<string>();
  assert.equal(await importMatchedById(engine as never, [rec], tried, () => {}), 1);
  assert.deepEqual(posted, [{ name: 'ManualImport', importMode: 'auto', files: [{ path: '/data/.downloads/M/Mirzapur.The.Film.2026.2160p.mkv', movieId: 7, quality: { q: 1 }, languages: [], releaseGroup: 'YTS', downloadId: 'ABC' }] }]);
  assert.equal(await importMatchedById(engine as never, [rec], tried, () => {}), 0); // once
  // Another kind of rejection: left alone.
  const other = { ...engine, get: async () => [{ path: '/x/M.mkv', size: 9e9, rejections: [{ reason: 'Not an upgrade for existing movie file' }] }] };
  assert.equal(await importMatchedById(other as never, [{ ...rec, downloadId: 'DEF' }], new Set(), () => {}), 0);
});

test('a cleanup run that began before a pause starts and rechecks nothing once downloads are paused', async () => {
  const { startStalledCleaner } = await import('../src/engines/stalled.ts');
  const os = await import('node:os');
  let paused = false;
  let historyRead = false;
  const acts: string[] = [];
  const arr = (name: string) => ({
    get: async (p: string) => {
      if (name === 'radarr' && p.startsWith('/history?pageSize=1000')) historyRead = true;
      return { records: [] };
    },
    post: async () => {},
    delete: async (p: string) => void acts.push(`${name} delete ${p}`),
  });
  // A download in error (the disk said no): the cleaner would start it again.
  const torrent = { hash: 'e'.repeat(40), name: 'Show S01E01', state: 'error', progress: 0.3, time_active: 0, last_activity: 0, added_on: 0, num_complete: 0, num_seeds: 0, category: 'tv', tracker: 'udp://tracker.opentrackr.org:1337/announce' };
  const stack = {
    status: async () => ({ phase: 'ready' }),
    holds: () => [],
    engines: () => ({
      sonarr: arr('sonarr'),
      radarr: arr('radarr'),
      qbit: {
        torrents: async () => {
          paused = true; // the owner presses Pause (or Stop everything) while this run goes on
          return [{ ...torrent }];
        },
        files: async () => [],
        trackers: async () => [],
        startTorrents: async (h: string[]) => void acts.push(`start ${h}`),
        stopTorrents: async (h: string[]) => void acts.push(`stop ${h}`),
        recheck: async (h: string[]) => void acts.push(`recheck ${h}`),
        deleteTorrents: async (h: string[]) => void acts.push(`delete ${h}`),
      },
    }),
  };
  const settings = { get: () => ({ setupComplete: true, libraryRoot: os.tmpdir() }) };
  const stop = startStalledCleaner(stack as never, settings as never, () => {}, { intervalMs: 5, paused: () => paused });
  try {
    // Until the run has gone past its last read (two seconds at most), and a little longer.
    for (let i = 0; i < 400 && !historyRead; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    stop();
  }
  assert.ok(historyRead, 'the run did not get as far as the history check');
  assert.deepEqual(acts, [], 'the run went on starting or rechecking downloads after the pause');
});

test('a dead download the owner picked by hand is not replaced by itself; one not picked is', async () => {
  const { startStalledCleaner } = await import('../src/engines/stalled.ts');
  const { noteHandPick } = await import('../src/engines/stuck.ts');
  const os = await import('node:os');
  const now = Date.now() / 1000;
  const run = async (picked: boolean) => {
    const acts: string[] = [];
    const m = new Map<string, unknown>();
    const store = { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
    const added = now - 40 * 3600;
    if (picked) noteHandPick(store, 'episode', 77, added * 1000 + 30_000);
    // No seeder in the swarm, nothing for 25 hours: the cleaner's own "dead".
    const t = { hash: 'd'.repeat(40), name: 'Birch S01E01', state: 'stalledDL', progress: 0.3, time_active: 30 * 3600, last_activity: now - 25 * 3600, added_on: added, num_complete: 0, num_seeds: 0, category: 'tv', tracker: 'udp://tracker.example:1337/announce', save_path: '/data/.downloads' };
    let queued = false;
    const arr = (name: string) => ({
      get: async (p: string) => {
        if (p.startsWith('/queue') && name === 'sonarr') queued = true;
        return p.startsWith('/queue') && name === 'sonarr' ? { records: [{ id: 5, downloadId: t.hash, episodeId: 77, seriesId: 3, indexer: 'Public' }] } : { records: [] };
      },
      post: async () => {},
      delete: async (p: string) => void acts.push(`${name} delete ${p}`),
    });
    const stack = {
      status: async () => ({ phase: 'ready' }),
      holds: () => [],
      engines: () => ({ sonarr: arr('sonarr'), radarr: arr('radarr'), qbit: { torrents: async () => [{ ...t }], files: async () => [], trackers: async () => [], startTorrents: async () => {}, stopTorrents: async () => {}, recheck: async () => {}, deleteTorrents: async () => {} } }),
    };
    const stop = startStalledCleaner(stack as never, { get: () => ({ setupComplete: true, libraryRoot: os.tmpdir() }) } as never, () => {}, { intervalMs: 5, store });
    try {
      for (let i = 0; i < 400 && !acts.length; i++) await new Promise((r) => setTimeout(r, 5));
    } finally {
      stop();
    }
    assert.ok(queued);
    return acts;
  };
  assert.deepEqual(await run(true), []);
  assert.ok((await run(false)).some((a) => a.startsWith('sonarr delete /queue/5?removeFromClient=true&blocklist=true')));
});

test('a download in error whose restart the start gate held is not counted as tried: it is not replaced, and is started at a later round', async () => {
  const { fixErrored } = await import('../src/engines/stalled.ts');
  const t = { hash: 'g'.repeat(40), name: 'Made Up Show S01E02', state: 'error', progress: 0.3, time_active: 0, last_activity: 0, added_on: 0, num_complete: 0, num_seeds: 0, category: 'tv', tracker: '' };
  let gateHolds = true;
  const starts: string[] = [];
  const qbit = {
    files: async () => [{ name: 'Made Up Show S01E02.mkv' }],
    startTorrents: async (h: string[]) => (gateHolds ? { done: [], held: h.map((hash) => ({ hash, why: 'disk-away' })) } : (starts.push(...h), { done: h, held: [] })),
    recheck: async (h: string[]) => ({ done: h, held: [] }),
  };
  const stack = { engines: () => ({ qbit }) };
  const tried = new Set<string>();
  // Held at the gate (its disk not there): not "restarted", so the next rounds do not take it for one that keeps failing.
  assert.equal(await fixErrored(stack as never, t as never, tried, () => {}), 'held');
  assert.equal(await fixErrored(stack as never, t as never, tried, () => {}), 'held');
  gateHolds = false;
  assert.equal(await fixErrored(stack as never, t as never, tried, () => {}), 'restarted');
  assert.deepEqual(starts, [t.hash]);
  assert.equal(await fixErrored(stack as never, t as never, tried, () => {}), 'replace', 'only a start that went through counts');
  // Its file names renamed, the recheck held: said as held, asked again next round.
  const bad = { ...t, hash: 'k'.repeat(40) };
  const q2 = { ...qbit, files: async () => [{ name: 'Made: Up.mkv' }], renameFile: async () => {}, renameFolder: async () => {}, recheck: async (h: string[]) => ({ done: [], held: h.map((hash) => ({ hash, why: 'disk-away' })) }) };
  const logs: string[] = [];
  assert.equal(await fixErrored({ engines: () => ({ qbit: q2 }) } as never, bad as never, new Set(), (m) => logs.push(m)), 'held');
  assert.doesNotMatch(logs.join(), /error fixed/);
});
