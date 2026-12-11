import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_PICKS, RULE, STUCK_KEY, StuckDownloads, readStuck, stuckReport, stuckStateLine, type Row, type Stuck } from '../src/engines/stuck.ts';
import { HttpError } from '../src/engines/http.ts';

/**
 * A download stuck for a day whose episode or film the library already has from another release goes by itself (the
 * owner, Dec 2: "Star Trek Discovery S01E06 … BETTY" at 99.2 %, nobody sharing it, while "… Lethe … NTb" of the same
 * episode was imported and seeding; Home showed it as stalled for good).
 */

const H = 3_600_000;
const T0 = Date.parse('2026-12-02T20:00:00Z');
const HASH = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const RM = `DELETE /queue/21?removeFromClient=true&blocklist=false&skipRedownload=true`;

const store = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
};

const row = (o: Partial<Row> = {}): Row => ({ hash: HASH, name: 'Star Trek Discovery S01E06 iNTERNAL HDR 1080p WEB h265-BETTY', state: 'stalledDL', progress: 0.992, size: 2.8e9, dlspeed: 0, num_seeds: 0, availability: 0.99, category: 'tv', tracker: 'udp://tracker.example:1337/announce', added_on: (T0 - 5 * 24 * H) / 1000, ...o });

type Rec = { id: number; downloadId?: string; episodeId?: number; seriesId?: number; movieId?: number; indexer?: string; title?: string };
type Hist = { eventType?: string; downloadId?: string; data?: { releaseSource?: string } };

function world(o: { rows?: Row[]; queue?: Rec[]; movies?: Rec[] } = {}) {
  const w = {
    rows: o.rows ?? [row()],
    queue: o.queue ?? [{ id: 21, downloadId: HASH.toUpperCase(), episodeId: 906, seriesId: 9, indexer: 'Public', title: 'Star Trek Discovery S01E06 iNTERNAL HDR 1080p WEB h265-BETTY' }],
    movies: o.movies ?? ([] as Rec[]),
    /** Sonarr's episodes of show 9: S01E06 has its file (the other release, imported). */
    episodes: [
      { id: 905, seasonNumber: 1, episodeNumber: 5, hasFile: true },
      { id: 906, seasonNumber: 1, episodeNumber: 6, hasFile: true },
      { id: 907, seasonNumber: 1, episodeNumber: 7, hasFile: false },
    ] as { id: number; seasonNumber: number; episodeNumber: number; hasFile: boolean }[],
    film: { id: 44, hasFile: true } as { id: number; hasFile: boolean },
    /** The engine's history of this torrent: grabbed by its own RSS, never imported. */
    history: [{ eventType: 'grabbed', downloadId: HASH.toUpperCase(), data: { releaseSource: 'Rss' } }] as Hist[],
    trackers: (_h: string): string[] | null => ['udp://tracker.example:1337/announce'],
    fail: new Set<string>(),
    deleteFails: null as Error | null,
    calls: [] as string[],
    held: [] as string[],
  };
  const maybe = <T>(what: string, v: () => T): Promise<T> => (w.fail.has(what) ? Promise.reject(new Error(`${what} silent`)) : Promise.resolve(v()));
  const arr = (name: string) => ({
    get: (path: string) => {
      w.calls.push(`${name} GET ${path}`);
      if (path.startsWith('/queue')) return maybe(`${name}-queue`, () => ({ records: name === 'sonarr' ? w.queue : w.movies }));
      if (path.startsWith('/history')) return maybe(`${name}-history`, () => ({ records: w.history }));
      if (path.startsWith('/episode?seriesId=9')) return maybe('episodes', () => w.episodes);
      if (path.startsWith('/movie/44')) return maybe('film', () => w.film);
      if (path.startsWith('/blocklist')) return Promise.resolve({ records: [], totalRecords: 0 });
      return Promise.reject(new Error(`not faked: ${path}`));
    },
    post: (path: string) => {
      w.calls.push(`${name} POST ${path}`);
      return Promise.resolve({});
    },
    delete: (path: string) => {
      w.calls.push(`${name} DELETE ${path}`);
      if (w.deleteFails) return Promise.reject(w.deleteFails);
      // The engine takes the torrent and its files out of qBittorrent.
      const h = (name === 'sonarr' ? w.queue : w.movies).find((r) => path.startsWith(`/queue/${r.id}?`))?.downloadId?.toLowerCase();
      w.rows = w.rows.filter((t) => t.hash.toLowerCase() !== h);
      return Promise.resolve({});
    },
  });
  const engines = {
    qbit: {
      torrents: () => maybe('list', () => structuredClone(w.rows)),
      trackers: (h: string) => (w.trackers(h) ? Promise.resolve(w.trackers(h)!) : Promise.reject(new Error('trackers silent'))),
      transferInfo: () => Promise.resolve({ dl_info_speed: 5e6, up_info_speed: 0, dl_rate_limit: 0 }),
      speedLimitsMode: () => Promise.resolve(0 as const),
      stopTorrents: () => Promise.resolve(),
      startTorrents: () => Promise.resolve(),
      deleteTorrents: (hashes: string[], files: boolean) => {
        w.calls.push(`qbit delete ${hashes.join('|')} ${files}`);
        return Promise.resolve();
      },
    },
    sonarr: arr('sonarr'),
    radarr: arr('radarr'),
  };
  const stack = { engines: () => engines as never, status: () => Promise.resolve({ phase: 'ready' }), holds: () => w.held };
  return { w, stack };
}

function machine(W: ReturnType<typeof world>, st = store(), now = { t: T0 }) {
  const logs: string[] = [];
  const m = new StuckDownloads(W.stack, st, { get: () => ({ setupComplete: true, stuckLimit: false }) }, (x) => logs.push(x));
  m.slowed = () => false;
  m.notAv1 = () => false;
  m.now = () => now.t;
  return { m, st, now, logs };
}

/** The clock as it is after `ms` of trying with no gain; the automatic search was just made, so it makes none now. */
const stuckFor = (st: ReturnType<typeof store>, ms: number, o: Partial<Stuck> = {}, hashes = [HASH.toLowerCase()], cat = 'tv') =>
  st.set(STUCK_KEY, {
    watch: Object.fromEntries(hashes.map((h) => [h, { p: 0.99, at: T0 - ms, still: ms, seen: T0, none: true, act: true, cat }])),
    jobs: [],
    done: [],
    tried: {},
    ours: [],
    lastAuto: T0,
    ...o,
  } satisfies Stuck);

const removals = (W: ReturnType<typeof world>) => W.w.calls.filter((c) => /DELETE \/queue|qbit delete/.test(c));

test('a download stuck for a day whose episode the library already has from another release is removed with its files, not blocklisted', async () => {
  const W = world();
  const { m, st, logs } = machine(W);
  stuckFor(st, 25 * H);
  await m.tick();
  assert.deepEqual(removals(W), [`sonarr ${RM}`]);
  const s = readStuck(st);
  assert.deepEqual(s.dupWant ?? {}, {}, 'the intent is done');
  assert.equal(s.dupDone?.length, 1);
  assert.equal(s.dupDone![0].outcome, 'removed');
  assert.equal(s.dupDone![0].hash, HASH.slice(0, 8));
  assert.equal(logs.filter((l) => /already in the library/.test(l) && /cccccccc/.test(l)).length, 1, 'one log line per removal');
  // State now counts it, the report lists it, with no title.
  assert.match(stuckStateLine(s, T0).detail ?? '', /already in the library: 1 removed in 7 days/);
  const rep = stuckReport(s, T0);
  assert.match(rep, /Already in the library/);
  assert.equal(s.watch[HASH.toLowerCase()], undefined, 'Home no longer lists it');
  assert.match(rep, /cccccccc.*removed/);
  assert.doesNotMatch(rep, /BETTY/);
});

test('not before a whole day of trying with no gain, and not one that has a source', async () => {
  const W = world();
  const { m, st } = machine(W);
  stuckFor(st, 23 * H);
  await m.tick();
  assert.deepEqual(removals(W), [], 'a day is not up');
  const W2 = world({ rows: [row({ state: 'downloading', num_seeds: 3, availability: 2.4, dlspeed: 2e6 })] });
  const b = machine(W2);
  stuckFor(b.st, 30 * H);
  await b.m.tick();
  assert.deepEqual(removals(W2), [], 'it has a source now');
});

test('a download stuck for an episode the library lacks is never removed (it waits for its other version)', async () => {
  const W = world();
  W.w.episodes = W.w.episodes.map((e) => ({ ...e, hasFile: false }));
  const { m, st } = machine(W);
  stuckFor(st, 30 * H);
  await m.tick();
  assert.deepEqual(removals(W), []);
});

test('a pack goes only when every episode it covers is already in the library', async () => {
  const pack = (W: ReturnType<typeof world>) => {
    W.w.queue = [905, 906, 907].map((id, i) => ({ id: 21 + i, downloadId: HASH.toUpperCase(), episodeId: id, seriesId: 9, indexer: 'Public' }));
  };
  const W = world();
  pack(W);
  const a = machine(W);
  stuckFor(a.st, 30 * H);
  await a.m.tick();
  assert.deepEqual(removals(W), [], 'S01E07 is not in the library: the pack stays');
  const W2 = world();
  pack(W2);
  W2.w.episodes = W2.w.episodes.map((e) => ({ ...e, hasFile: true }));
  const b = machine(W2);
  stuckFor(b.st, 30 * H);
  await b.m.tick();
  assert.deepEqual(removals(W2), [`sonarr ${RM}`], 'all three are there: it goes');
  assert.equal(readStuck(b.st).dupDone![0].eps, 3);
});

test('a download whose own import put the file in the library is not taken for another release', async () => {
  const W = world();
  W.w.history.push({ eventType: 'downloadFolderImported', downloadId: HASH.toUpperCase() });
  const { m, st } = machine(W);
  stuckFor(st, 30 * H);
  await m.tick();
  assert.deepEqual(removals(W), []);
});

test('a download in a search for another version, or in a one-episode pack job, is left to that job', async () => {
  const W = world();
  const a = machine(W);
  stuckFor(a.st, 30 * H, { jobs: [{ id: 'j', by: 'auto', kind: 'tv', olds: [HASH.toLowerCase()], base: { [HASH.toLowerCase()]: 0.99 }, phase: 'waiting', at: T0 - H, phaseAt: T0 - H, tries: 0, episodeIds: [906], grab: { title: 'x', seeders: 5, at: T0 - H } }] });
  await a.m.tick();
  assert.deepEqual(removals(W), [], 'a search job');
  const W2 = world();
  const b = machine(W2);
  stuckFor(b.st, 30 * H);
  b.st.set('packs.partial', [{ episodeId: 906, title: 'x', at: T0, hash: HASH.toLowerCase() }]);
  await b.m.tick();
  assert.deepEqual(removals(W2), [], 'a pack job');
});

test('nothing is removed while downloads are paused, the engines held, Stop everything is on, or a move runs', async () => {
  const cases: [string, (W: ReturnType<typeof world>, st: ReturnType<typeof store>) => void][] = [
    ['paused', (_W, st) => st.set('downloads.paused', { at: new Date(T0).toISOString() })],
    ['held', (W) => W.w.held.push('quiet_all')],
    ['stop everything', (_W, st) => st.set('quiet.all', { phase: 'waiting' })],
    ['library move', (_W, st) => st.set('migrate', { phase: 'copying' })],
    ['title move', (_W, st) => st.set('disks.moves', [{ kind: 'tv', ids: [9], to: 'b', startedAt: T0 - H }])],
    ['move all', (_W, st) => st.set('disks.moveAll', { stage: 'moving', titles: [] })],
    ['disk away', (_W, st) => st.set('disks.disconnected', { at: T0 })],
  ];
  for (const [what, set] of cases) {
    const W = world();
    const { m, st } = machine(W);
    stuckFor(st, 30 * H);
    set(W, st);
    await m.tick();
    assert.deepEqual(removals(W), [], what);
  }
});

test('the intent is saved before the removal: one cut off by a refusal or a restart is checked again and carried on', async () => {
  const W = world();
  W.w.deleteFails = new HttpError(500, 'boom', 'http://sonarr/queue/21');
  const { m, st, now } = machine(W);
  stuckFor(st, 30 * H);
  await m.tick();
  assert.deepEqual(removals(W), [`sonarr ${RM}`]);
  let s = readStuck(st);
  assert.ok(s.dupWant?.[HASH.toLowerCase()], 'saved before the delete, kept when it failed');
  assert.equal(s.dupDone?.length ?? 0, 0);
  // A new Core: the intent is read back, every check is made again, and the removal goes through.
  W.w.deleteFails = null;
  const again = machine(W, st, now);
  now.t += 10 * 60_000;
  await again.m.tick();
  assert.equal(removals(W).length, 2);
  s = readStuck(st);
  assert.deepEqual(s.dupWant, {});
  assert.equal(s.dupDone![0].outcome, 'removed');
});

test('an intent whose download went meanwhile is counted as removed; one no longer true is dropped, kept', async () => {
  const W = world({ rows: [row({ hash: OTHER })] });
  const { m, st } = machine(W);
  stuckFor(st, 30 * H, { dupWant: { [HASH.toLowerCase()]: { at: T0 - 5 * 60_000, kind: 'tv', eps: 1 } } }, [OTHER.toLowerCase()]);
  W.w.queue = [];
  await m.tick();
  let s = readStuck(st);
  assert.deepEqual(s.dupWant, {});
  assert.equal(s.dupDone![0].outcome, 'removed');
  // Its episode left the library before the removal was made: kept.
  const W2 = world();
  W2.w.episodes = W2.w.episodes.map((e) => ({ ...e, hasFile: false }));
  const b = machine(W2);
  stuckFor(b.st, 30 * H, { dupWant: { [HASH.toLowerCase()]: { at: T0 - 5 * 60_000, kind: 'tv', eps: 1 } } });
  await b.m.tick();
  s = readStuck(b.st);
  assert.deepEqual(removals(W2), []);
  assert.deepEqual(s.dupWant, {});
  assert.equal(s.dupDone![0].outcome, 'kept');
});

test('a film stuck for a day that the library already has goes the same way', async () => {
  const MOVIE = 'e'.repeat(40);
  const W = world({ rows: [row({ hash: MOVIE, category: 'movies', name: 'Film.2001.1080p' })], queue: [], movies: [{ id: 31, downloadId: MOVIE.toUpperCase(), movieId: 44, indexer: 'Public' }] });
  const { m, st } = machine(W);
  stuckFor(st, 30 * H, {}, [MOVIE], 'movies');
  await m.tick();
  assert.deepEqual(removals(W), ['radarr DELETE /queue/31?removeFromClient=true&blocklist=false&skipRedownload=true']);
});

test('the engines are asked at most once an hour when nothing is to be removed', async () => {
  const W = world();
  W.w.episodes = W.w.episodes.map((e) => ({ ...e, hasFile: false }));
  const { m, st, now } = machine(W);
  stuckFor(st, 30 * H);
  await m.tick();
  const asked = W.w.calls.filter((c) => /GET \/episode/.test(c)).length;
  assert.equal(asked, 1);
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(W.w.calls.filter((c) => /GET \/episode/.test(c)).length, 1, 'not again within the hour');
  now.t += RULE.dupEveryMs;
  await m.tick();
  assert.equal(W.w.calls.filter((c) => /GET \/episode/.test(c)).length, 2);
});

test('State now marks an intent nothing has finished for over a day', () => {
  const s = { watch: {}, jobs: [], done: [], tried: {}, ours: [], dupWant: { [HASH.toLowerCase()]: { at: T0 - 26 * H, kind: 'tv' as const, eps: 1 } } } satisfies Stuck;
  assert.equal(stuckStateLine(s, T0).broken.length, 1);
});

test('the same dead release grabbed again and removed a second time is blocklisted, so the engine stops taking it every day or two', async () => {
  const W = world();
  const { m, st, logs } = machine(W);
  // Removed once already, two days ago (the engine took the same release again since: the same torrent).
  stuckFor(st, 25 * H, { dupDone: [{ at: T0 - 2 * 24 * H, kind: 'tv', hash: HASH.slice(0, 8).toLowerCase(), outcome: 'removed', eps: 1 }] });
  await m.tick();
  assert.deepEqual(removals(W), [`sonarr ${RM.replace('blocklist=false', 'blocklist=true')}`]);
  assert.equal(logs.filter((l) => /removed a second time.*blocklisted/.test(l) && !/not blocklisted/.test(l)).length, 1, logs.join('\n'));
  assert.equal(readStuck(st).dupDone!.filter((d) => d.outcome === 'removed').length, 2);
  // Another release of the same episode, never removed before, or one whose earlier removal did not go through: no blocklist.
  for (const before of [[{ at: T0 - 2 * 24 * H, kind: 'tv', hash: 'dddddddd', outcome: 'removed', eps: 1 }], [{ at: T0 - 2 * 24 * H, kind: 'tv', hash: HASH.slice(0, 8).toLowerCase(), outcome: 'kept', eps: 1 }], [{ at: T0 - 2 * 24 * H, kind: 'tv', hash: HASH.slice(0, 8).toLowerCase(), outcome: 'gaveUp', eps: 1 }]] as const) {
    const W2 = world();
    const b = machine(W2);
    stuckFor(b.st, 25 * H, { dupDone: before as never });
    await b.m.tick();
    assert.deepEqual(removals(W2), [`sonarr ${RM}`], JSON.stringify(before));
  }
});
