import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ACTIVE, HAND_PICKS, RULE, STUCK_KEY, StuckDownloads, advanceWatch, chooseVersion, noteHandPick, readStuck, stuckReport, stuckStateLine, stuckView, type Row, type Stuck } from '../src/engines/stuck.ts';
import { ArrClient } from '../src/engines/arr.ts';
import { slowBecauseOfSources } from '../../web/src/homecard.ts';

const H = 3_600_000;
const T0 = Date.parse('2026-11-20T08:00:00Z');
const HASH = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

const store = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
};

const row = (o: Partial<Row> = {}): Row => ({ hash: HASH, name: 'Alder.S01E02.1080p.WEB-GRP', state: 'stalledDL', progress: 0.42, size: 4e9, dlspeed: 0, num_seeds: 0, availability: 0.42, category: 'tv', tracker: 'udp://tracker.example:1337/announce', added_on: (T0 - 30 * 24 * H) / 1000, ...o });

/**
 * A fake of the engines with only what the machine calls. `rows` is qBittorrent's list; `queue` Sonarr's; `releases`
 * what a search on the sites finds. Every call is written down in `calls`.
 */
function world(o: { rows?: Row[]; queue?: { id: number; downloadId?: string; episodeId?: number; seriesId?: number; indexer?: string; episode?: { seasonNumber?: number; airDateUtc?: string } }[]; releases?: unknown[] } = {}) {
  const w = {
    rows: o.rows ?? [row()],
    queue: o.queue ?? [{ id: 11, downloadId: HASH.toUpperCase(), episodeId: 501, seriesId: 7, indexer: 'Public', episode: { seasonNumber: 1, airDateUtc: '1999-01-01T00:00:00Z' } }],
    movies: [] as unknown[],
    releases: o.releases ?? [{ guid: 'g-good', indexerId: 3, indexer: 'Public', title: 'Alder.S01E02.1080p.WEB-OTHER', seeders: 40, protocol: 'torrent', approved: true, customFormatScore: 10 }],
    history: [] as { eventType?: string; downloadId?: string; data?: { releaseSource?: string } }[],
    trackers: (_h: string): string[] | null => ['udp://tracker.example:1337/announce'],
    fail: new Set<string>(),
    calls: [] as string[],
    held: [] as string[],
  };
  const maybe = <T>(what: string, v: () => T): Promise<T> => (w.fail.has(what) ? Promise.reject(new Error(`${what} silent`)) : Promise.resolve(v()));
  const arr = (name: string) => ({
    get: (path: string) => {
      w.calls.push(`${name} GET ${path}`);
      if (path.startsWith('/queue')) return maybe(`${name}-queue`, () => ({ records: name === 'sonarr' ? w.queue : w.movies }));
      if (path.startsWith('/release')) return maybe(`${name}-release`, () => w.releases);
      if (path.startsWith('/history')) return maybe(`${name}-history`, () => ({ records: w.history }));
      return Promise.reject(new Error('not faked'));
    },
    post: (path: string, body: unknown) => {
      w.calls.push(`${name} POST ${path} ${JSON.stringify(body)}`);
      return maybe(`${name}-grab`, () => ({}));
    },
    delete: (path: string) => {
      w.calls.push(`${name} DELETE ${path}`);
      return maybe(`${name}-delete`, () => ({}));
    },
  });
  const engines = {
    qbit: {
      torrents: () => maybe('list', () => structuredClone(w.rows)),
      trackers: (h: string) => (w.trackers(h) ? Promise.resolve(w.trackers(h)!) : Promise.reject(new Error('trackers silent'))),
      transferInfo: () => maybe('transfer', () => ({ dl_info_speed: 200_000, up_info_speed: 0, dl_rate_limit: 0 })),
      speedLimitsMode: () => Promise.resolve(0 as const),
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

function machine(w: ReturnType<typeof world>, st = store(), now = { t: T0 }) {
  const allowed: string[] = [];
  const requested: string[] = [];
  const logs: string[] = [];
  const m = new StuckDownloads(w.stack, st, { get: () => ({ setupComplete: true }) }, (x) => logs.push(x), (k, ids) => requested.push(`${k}:${ids.join(',')}`), async (h) => void allowed.push(h));
  m.slowed = () => false;
  m.notAv1 = () => false;
  m.now = () => now.t;
  return { m, st, now, allowed, requested, logs };
}

/** The watch as it would be after `ms` of trying with no gain (the clock is tested on its own below). */
const stuckFor = (st: ReturnType<typeof store>, ms: number, o: Partial<Stuck> = {}, hash = HASH.toLowerCase(), p = 0.42) =>
  st.set(STUCK_KEY, { watch: { [hash]: { p, at: T0 - ms, still: ms, seen: T0, none: true, act: true, cat: 'tv' } }, jobs: [], done: [], tried: {}, ours: [], lastAuto: 0, ...o } satisfies Stuck);

const deletes = (w: ReturnType<typeof world>['w']) => w.calls.filter((c) => /DELETE|qbit delete/.test(c));
const grabs = (w: ReturnType<typeof world>['w']) => w.calls.filter((c) => /POST \/release/.test(c));

test('the clock runs only while qBittorrent tries: a trickle does not reset it, a whole point does', () => {
  let w = advanceWatch({}, [row()], T0, true);
  for (let i = 1; i <= 300; i++) w = advanceWatch(w, [row({ progress: 0.42 + (i > 150 ? 0.004 : 0) })], T0 + i * 10 * 60_000, true);
  assert.ok(w[HASH].still >= 48 * H, 'fifty hours of trying, a 0.4-point trickle: still counting');
  w = advanceWatch(w, [row({ progress: 0.44 })], T0 + 301 * 10 * 60_000, true);
  assert.equal(w[HASH].still, 0, 'a gain of a point starts the clock again');
});

test('a download that was never allowed to start is never stuck: kept stopped or waiting its turn, its clock stands still', () => {
  for (const state of ['stoppedDL', 'pausedDL', 'queuedDL']) {
    let w = advanceWatch({}, [row({ state, progress: 0 })], T0, true);
    for (let i = 1; i <= 600; i++) w = advanceWatch(w, [row({ state, progress: 0 })], T0 + i * 10 * 60_000, true);
    assert.equal(w[HASH].still, 0, state);
    assert.equal(w[HASH].act, false);
  }
  // Paused, held, or slowed for a viewing: nothing counts either.
  let w = advanceWatch({}, [row()], T0, false);
  for (let i = 1; i <= 100; i++) w = advanceWatch(w, [row()], T0 + i * 10 * 60_000, false);
  assert.equal(w[HASH].still, 0);
  // Core down for a day: the gap is not counted (nobody saw it).
  w = advanceWatch({ [HASH]: { p: 0.42, at: T0, still: 0, seen: T0, none: true, act: true } }, [row()], T0 + 24 * H, true);
  assert.equal(w[HASH].still, RULE.stepMaxMs);
  assert.ok(!ACTIVE.test('stoppedDL') && ACTIVE.test('stalledDL'));
});

test('seeds=0 for 48 h of trying gets a search, and the old torrent goes only once the new one moves', async () => {
  const W = world();
  const { m, st, now, requested, allowed } = machine(W);
  stuckFor(st, 49 * H);
  await m.tick();
  let s = readStuck(st);
  assert.equal(s.jobs.length, 1, 'the automatic pass saved a job');
  assert.equal(s.jobs[0].phase, 'search');
  assert.equal(grabs(W.w).length, 0, 'nothing grabbed in the round that saved the job');
  now.t += 10 * 60_000;
  await m.tick();
  s = readStuck(st);
  assert.equal(s.jobs[0].phase, 'waiting');
  assert.deepEqual(grabs(W.w), ['sonarr POST /release {"guid":"g-good","indexerId":3}']);
  assert.deepEqual(requested, ['episode:501'], 'let through "finish started only" while it is fetched');
  // The engine grabbed it: a second record for the same episode.
  W.w.queue.push({ id: 12, downloadId: NEW.toUpperCase(), episodeId: 501, seriesId: 7, indexer: 'Public' });
  W.w.rows.push(row({ hash: NEW, name: 'Alder.S01E02.1080p.WEB-OTHER', state: 'downloading', progress: 0, num_seeds: 12, availability: 30, dlspeed: 2e6, added_on: now.t / 1000 }));
  now.t += 10 * 60_000;
  await m.tick();
  s = readStuck(st);
  assert.equal(s.jobs[0].phase, 'trying');
  assert.equal(s.jobs[0].newHash, NEW);
  assert.deepEqual(allowed, [NEW]);
  assert.equal(deletes(W.w).length, 0, 'the new one has not moved yet: the old one stays');
  // A few MB only: not "moving" yet.
  W.w.rows[1].progress = 0.001;
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(deletes(W.w).length, 0);
  W.w.rows[1].progress = 0.1;
  now.t += 10 * 60_000;
  await m.tick();
  s = readStuck(st);
  assert.deepEqual(deletes(W.w), ['sonarr DELETE /queue/11?removeFromClient=true&blocklist=true&skipRedownload=true']);
  assert.equal(s.jobs.length, 0);
  assert.equal(s.done.at(-1)?.outcome, 'replaced');
});

test('a download that moves again before the search is left alone', async () => {
  const W = world();
  const { m, st, now } = machine(W);
  stuckFor(st, 49 * H);
  await m.tick();
  W.w.rows[0].progress = 0.5;
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(readStuck(st).done.at(-1)?.outcome, 'moved');
  assert.equal(grabs(W.w).length, 0);
  assert.equal(deletes(W.w).length, 0);
});

test('an old torrent that moves again while the new one is fetched is kept beside it', async () => {
  const W = world();
  const { m, st, now } = machine(W);
  stuckFor(st, 49 * H);
  await m.tick();
  now.t += 10 * 60_000;
  await m.tick();
  W.w.queue.push({ id: 12, downloadId: NEW, episodeId: 501, seriesId: 7 });
  W.w.rows.push(row({ hash: NEW, added_on: now.t / 1000, state: 'downloading', progress: 0, num_seeds: 12, dlspeed: 2e6 }));
  now.t += 10 * 60_000;
  await m.tick();
  W.w.rows[0].progress = 0.6;
  W.w.rows[1].progress = 0.3;
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(deletes(W.w).length, 0);
  assert.equal(readStuck(st).done.at(-1)?.outcome, 'addedKept');
});

test('the owner may ask for another version of a hand pick himself', async () => {
  const W = world();
  const { m, st, now } = machine(W);
  stuckFor(st, 3 * H, { lastAuto: T0 });
  noteHandPick(st, 'episode', 501, T0 - 30 * 24 * H + 60_000);
  assert.deepEqual(m.searchAll(), { queued: 1, already: 0 });
  assert.deepEqual(m.searchAll(), { queued: 0, already: 1 }, 'a second tap asks nothing more');
  await m.tick();
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(grabs(W.w).length, 1);
});

test('a failed engine answer changes nothing: no grab, no delete, the job waits and gives up after its tries', async () => {
  for (const silent of ['sonarr-queue', 'sonarr-release', 'sonarr-history', 'list']) {
    const W = world();
    const { m, st, now } = machine(W);
    stuckFor(st, 49 * H);
    await m.tick();
    W.w.fail.add(silent);
    for (let i = 0; i < RULE.tries + 2; i++) {
      now.t += 10 * 60_000;
      await m.tick();
    }
    assert.equal(grabs(W.w).length, 0, silent);
    assert.equal(deletes(W.w).length, 0, silent);
    const s = readStuck(st);
    // The list silent: the round learns nothing and does nothing (the job stays, within its 3 days).
    if (silent === 'list') assert.equal(s.jobs[0]?.phase, 'search');
    else assert.equal(s.done.at(-1)?.outcome, 'engineSilent', silent);
  }
  // The queues silent at the automatic pass: no job, and the pass is tried again next round.
  const W = world();
  W.w.fail.add('sonarr-queue');
  const { m, st } = machine(W);
  stuckFor(st, 49 * H);
  await m.tick();
  const s = readStuck(st);
  assert.equal(s.jobs.length, 0);
  assert.equal(s.lastAuto, 0);
  assert.match(s.lastPass?.note ?? '', /did not answer/);
});

test('an empty list after qBittorrent restarted is not "all gone": the clocks are kept', async () => {
  const W = world();
  const { m, st } = machine(W);
  stuckFor(st, 10 * H, { lastAuto: T0 });
  W.w.rows = [];
  await m.tick();
  assert.equal(readStuck(st).watch[HASH].still, 10 * H);
});

test('a restart in the middle carries on: a grab cut by the restart is found, and the swap goes on', async () => {
  const W = world();
  const st = store();
  const now = { t: T0 };
  stuckFor(st, 49 * H);
  await machine(W, st, now).m.tick();
  now.t += 10 * 60_000;
  // The grab's answer never comes (Core restarts during it): not a refusal.
  W.w.fail.add('sonarr-grab');
  const err = new Error('timeout');
  err.name = 'TimeoutError';
  await machine(W, st, now).m.tick();
  assert.equal(readStuck(st).jobs[0].phase, 'waiting', 'the intent was saved before the grab');
  // A new Core: the engine had grabbed it all the same.
  W.w.queue.push({ id: 12, downloadId: NEW, episodeId: 501, seriesId: 7 });
  W.w.rows.push(row({ hash: NEW, added_on: now.t / 1000, state: 'downloading', progress: 0, num_seeds: 12, dlspeed: 2e6 }));
  now.t += 10 * 60_000;
  await machine(W, st, now).m.tick();
  assert.equal(readStuck(st).jobs[0].phase, 'trying');
  W.w.rows[1].progress = 0.2;
  now.t += 10 * 60_000;
  await machine(W, st, now).m.tick();
  assert.equal(readStuck(st).done.at(-1)?.outcome, 'replaced');
  assert.equal(deletes(W.w).length, 1);
  // A grab that the engine never made: given up after two hours, nothing removed.
  const W2 = world();
  const st2 = store();
  const now2 = { t: T0 };
  stuckFor(st2, 49 * H);
  await machine(W2, st2, now2).m.tick();
  now2.t += 10 * 60_000;
  await machine(W2, st2, now2).m.tick();
  now2.t += RULE.grabMs + 60_000;
  await machine(W2, st2, now2).m.tick();
  assert.equal(readStuck(st2).done.at(-1)?.outcome, 'notGrabbed');
  assert.equal(deletes(W2.w).length, 0);
});

test('an engine that refuses the grab ends the job; the old torrent stays', async () => {
  // The real client against a small local server: its refusal is a real HttpError, and the paths it sends are real.
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.method === 'POST') {
      res.writeHead(400, { 'content-type': 'application/json' }).end('[{"errorMessage":"no"}]');
      return;
    }
    if (req.url?.startsWith('/api/v3/queue')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ records: [{ id: 11, downloadId: HASH, episodeId: 501, seriesId: 7, indexer: 'Public' }] }));
    if (req.url?.startsWith('/api/v3/history')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"records":[]}');
    if (req.url?.startsWith('/api/v3/release')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ guid: 'g', indexerId: 1, indexer: 'Public', title: 'Other', seeders: 20, protocol: 'torrent', approved: true }]));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = (server.address() as { port: number }).port;
    const W = world();
    const real = new ArrClient(`http://127.0.0.1:${port}`, 'test-key');
    const engines = { ...(W.stack.engines() as object), sonarr: real } as never;
    const { m, st, now } = machine({ ...W, stack: { ...W.stack, engines: () => engines } });
    stuckFor(st, 49 * H);
    await m.tick();
    now.t += 10 * 60_000;
    await m.tick();
    assert.equal(readStuck(st).done.at(-1)?.outcome, 'grabRefused');
    assert.ok(seen.includes('GET /api/v3/release?episodeId=501'), seen.join(' | '));
    assert.ok(seen.includes('POST /api/v3/release'));
    assert.equal(deletes(W.w).length, 0);
  } finally {
    server.close();
  }
});

test('while downloads are paused or the engines held, nothing is grabbed or removed and the clocks stand still', async () => {
  const W = world();
  const { m, st, now } = machine(W);
  stuckFor(st, 49 * H);
  await m.tick();
  st.set('downloads.paused', { at: new Date(now.t).toISOString(), hashes: [] });
  for (let i = 0; i < 5; i++) {
    now.t += 10 * 60_000;
    await m.tick();
  }
  assert.equal(grabs(W.w).length, 0);
  assert.equal(readStuck(st).watch[HASH].still, 49 * H);
  st.set('downloads.paused', null);
  W.w.held.push('stop_everything');
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(grabs(W.w).length, 0);
});

test('the rule: a new episode after a day, a single after two, a pack after four; only once per item in 3 days', async () => {
  const cases: [string, number, boolean][] = [
    ['new episode at 25 h', 25 * H, true],
    ['old episode at 25 h', 25 * H, false],
  ];
  for (const [name, ms, isNew] of cases) {
    const W = world();
    if (isNew) W.w.queue[0].episode = { seasonNumber: 1, airDateUtc: new Date(T0 - 5 * 24 * H).toISOString() };
    const { m, st } = machine(W);
    stuckFor(st, ms);
    await m.tick();
    assert.equal(readStuck(st).jobs.length, isNew ? 1 : 0, name);
  }
  // A pack torrent (several episodes in one): not at 50 h, at 97 h.
  for (const [ms, want] of [[50 * H, 0], [97 * H, 1]] as const) {
    const W = world();
    W.w.queue.push({ id: 13, downloadId: HASH, episodeId: 502, seriesId: 7, episode: { seasonNumber: 1, airDateUtc: '1999-01-08T00:00:00Z' } });
    const { m, st } = machine(W);
    stuckFor(st, ms);
    await m.tick();
    assert.equal(readStuck(st).jobs.length, want, `pack at ${ms / H} h`);
  }
  // Searched for two days ago: not again yet.
  const W = world();
  const { m, st } = machine(W);
  stuckFor(st, 49 * H, { tried: { 'ep:501': T0 - 2 * 24 * H } });
  await m.tick();
  assert.equal(readStuck(st).jobs.length, 0);
});

test('a season with four stuck episodes is searched as one pack; the stuck singles go once the pack moves', async () => {
  const hashes = ['1', '2', '3', '4'].map((c) => c.repeat(40));
  const W = world({
    rows: hashes.map((h, i) => row({ hash: h, name: `Alder.S02E0${i + 1}`, progress: 0.1 * i })),
    queue: hashes.map((h, i) => ({ id: 20 + i, downloadId: h, episodeId: 600 + i, seriesId: 8, indexer: 'Public', episode: { seasonNumber: 2, airDateUtc: '2001-01-01T00:00:00Z' } })),
    releases: [{ guid: 'pack', indexerId: 2, indexer: 'Public', title: 'Alder.S02.1080p.WEB-GRP', seeders: 25, protocol: 'torrent', fullSeason: true, rejected: true, rejections: ['An episode is already in the queue'] }],
  });
  const { m, st, now } = machine(W);
  st.set(STUCK_KEY, { watch: Object.fromEntries(hashes.map((h, i) => [h, { p: 0.1 * i, at: T0 - 60 * H, still: 60 * H, seen: T0, none: true, act: true, cat: 'tv' }])), jobs: [], done: [], tried: {}, ours: [] });
  await m.tick();
  assert.equal(readStuck(st).jobs.length, 1);
  assert.equal(readStuck(st).jobs[0].pack, true);
  now.t += 10 * 60_000;
  await m.tick();
  assert.ok(W.w.calls.includes('sonarr GET /release?seriesId=8&seasonNumber=2'));
  assert.equal(grabs(W.w).length, 1);
  W.w.queue.push({ id: 30, downloadId: NEW, episodeId: 600, seriesId: 8 });
  W.w.rows.push(row({ hash: NEW, added_on: now.t / 1000, state: 'downloading', progress: 0.2, size: 20e9, num_seeds: 25, dlspeed: 5e6 }));
  now.t += 10 * 60_000;
  await m.tick();
  W.w.rows.at(-1)!.progress = 0.3;
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(deletes(W.w).length, 4);
  assert.equal(readStuck(st).done.at(-1)?.outcome, 'replaced');
});

test('the version chosen: not the stuck release, well seeded, only "already in the queue" as an objection', () => {
  const old = { names: ['Alder.S01E02.1080p.WEB-GRP'], hashes: [HASH], seeds: 0 };
  const base = { indexerId: 1, protocol: 'torrent', approved: true };
  assert.equal(chooseVersion([{ ...base, guid: 'same', title: 'Alder S01E02 1080p WEB GRP', seeders: 90 }], old), null);
  assert.equal(chooseVersion([{ ...base, guid: 'few', title: 'x', seeders: 2 }], old), null);
  assert.equal(chooseVersion([{ ...base, guid: 'up', title: 'x', seeders: 50, approved: false, rejected: true, rejections: ['Upscaled'] }], old), null);
  assert.equal(chooseVersion([{ ...base, guid: 'q', title: 'x', seeders: 50, approved: false, rejected: true, rejections: [{ reason: 'Release in queue already meets cutoff' }] }], old)?.guid, 'q');
  assert.equal(chooseVersion([{ ...base, guid: 'usenet', title: 'x', seeders: 50, protocol: 'usenet' }], old), null);
  assert.equal(
    chooseVersion([
      { ...base, guid: 'lo', title: 'a', seeders: 90, customFormatScore: 0 },
      { ...base, guid: 'hi', title: 'b', seeders: 5, customFormatScore: 50 },
    ], old)?.guid,
    'hi',
  );
});

test("Home's group, the State now line and the report say it in fixed words", () => {
  const s: Stuck = {
    watch: {
      [HASH]: { p: 0.42, at: T0 - 3 * 24 * H, still: 60 * H, seen: T0, none: true, act: true, cat: 'tv' },
      [NEW]: { p: 0, at: T0, still: 0, seen: T0, none: true, act: true, cat: 'tv' },
      ['c'.repeat(40)]: { p: 0, at: T0 - 50 * H, still: 0, seen: T0, none: true, act: false, cat: 'tv' },
    },
    jobs: [{ id: 'j', by: 'auto', kind: 'tv', olds: [HASH], base: {}, phase: 'trying', at: T0 - 7 * 24 * H, phaseAt: T0, tries: 0, newHash: 'd'.repeat(40) }],
    done: [{ at: T0, by: 'auto', kind: 'tv', olds: ['eeeeeeee'], outcome: 'replaced', newHash: 'ffffffff', seeders: 30 }],
    tried: {},
    ours: [],
    slow: { at: T0, on: true },
    lastPass: { at: T0, by: 'auto', looked: 20, queued: 4 },
  };
  const v = stuckView(s, T0);
  assert.equal(v.count, 1, 'only one tries and has had no source for an hour; the stopped one is not counted');
  assert.equal(v.rows[0].since, T0 - 3 * 24 * H);
  assert.equal(v.rows[0].job, 'trying');
  assert.equal(v.slowUnder, RULE.slowBytes);
  const line = stuckStateLine(s, T0);
  assert.match(line.state, /1 without a source/);
  assert.equal(line.broken.length, 1, 'a job past its three days is "!!"');
  const rep = stuckReport(s, T0);
  assert.match(rep, /replaced/);
  assert.ok(!rep.includes(HASH), 'hash beginnings only');
});

test('the timers really start and stop (real setTimeout and setInterval)', async () => {
  const W = world();
  const { m } = machine(W);
  let n = 0;
  m.tick = () => (n++, Promise.resolve());
  const stop = m.start(20, 5);
  await new Promise((r) => setTimeout(r, 80));
  stop();
  const after = n;
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(after >= 2, `ticked ${after} times`);
  assert.equal(n, after, 'nothing after the stop');
  assert.ok(HAND_PICKS.length > 0);
});

test('a version the owner picked by hand, already in the queue for the same episode, is never taken for the new one and removed', async () => {
  const PICK = 'c'.repeat(40);
  // The owner picked another version by hand a week ago; it has no source either. It sits in the queue first.
  const W = world({
    queue: [
      { id: 10, downloadId: PICK.toUpperCase(), episodeId: 501, seriesId: 7, indexer: 'Public', episode: { seasonNumber: 1, airDateUtc: '1999-01-01T00:00:00Z' } },
      { id: 11, downloadId: HASH.toUpperCase(), episodeId: 501, seriesId: 7, indexer: 'Public', episode: { seasonNumber: 1, airDateUtc: '1999-01-01T00:00:00Z' } },
    ],
  });
  W.w.rows.push(row({ hash: PICK, name: 'Alder.S01E02.2160p.WEB-PICK', progress: 0.1, added_on: (T0 - 7 * 24 * H) / 1000 }));
  const { m, st, now } = machine(W);
  stuckFor(st, 49 * H);
  await m.tick();
  now.t += 10 * 60_000;
  await m.tick(); // search → the grab is sent
  // The engine does not grab it after all (our own time limit ran out, nothing came).
  for (let i = 0; i < 40; i++) {
    now.t += 10 * 60_000;
    await m.tick();
  }
  const s = readStuck(st);
  assert.ok(!s.jobs.some((j) => j.newHash === PICK), 'the hand pick is not the new version');
  assert.ok(!s.ours.includes(PICK), 'nor counted as one of ours');
  now.t += 30 * H;
  for (let i = 0; i < 6; i++) {
    now.t += 10 * 60_000;
    await m.tick();
  }
  assert.deepEqual(deletes(W.w).filter((c) => c.includes('/queue/10') || c.includes(PICK)), [], 'the hand pick is never removed');
});

test('a pause or a hold that begins while a new version that did not move is checked stops its removal', async () => {
  for (const what of ['paused', 'held'] as const) {
    const W = world();
    const { m, st, now } = machine(W);
    stuckFor(st, 49 * H);
    await m.tick();
    now.t += 10 * 60_000;
    await m.tick();
    W.w.queue.push({ id: 12, downloadId: NEW, episodeId: 501, seriesId: 7 });
    W.w.rows.push(row({ hash: NEW, added_on: now.t / 1000, state: 'stalledDL', progress: 0, num_seeds: 0, tracker: 'udp://x.example/a' }));
    now.t += 10 * 60_000;
    await m.tick();
    assert.equal(readStuck(st).jobs[0].phase, 'trying');
    // The pause (or hold) begins while the shows' queue is read, right before the delete.
    const eng = W.stack.engines() as unknown as { sonarr: { get: (p: string) => Promise<unknown> } };
    const get = eng.sonarr.get;
    eng.sonarr.get = (p: string) => {
      if (p.startsWith('/queue')) {
        if (what === 'paused') st.set('downloads.paused', { at: new Date(now.t).toISOString(), hashes: [] });
        else W.w.held.push('stop_everything');
      }
      return get(p);
    };
    now.t += RULE.moveMs + 60_000;
    await m.tick();
    assert.deepEqual(deletes(W.w), [], what);
    assert.equal(readStuck(st).jobs[0]?.phase, 'trying', 'the job waits for the next round');
  }
});

// --- What the owner saw on Home on Nov 23: a speed line that contradicted itself, a card and a question that counted
// differently, and a "last look" that read as a fault.

test('"78.2 MB/s, slow because most downloads have no source" is never said: the verdict is kept, and the speed shown changed between two reads', async () => {
  const W = world();
  const { m, st } = machine(W);
  stuckFor(st, 2 * H);
  // The round's own measure: 0.2 MB/s with no limit, nobody watching, and the one that tries has no source.
  await m.tick();
  assert.equal(readStuck(st).slow?.on, true);
  const view = m.view();
  // Home reads the speed every 5 seconds and this verdict every 30: the first read is slow, and says why.
  assert.equal(slowBecauseOfSources(0.2 * 1024 ** 2, view.slowUnder), true);
  // Sources came back before the next round: the same verdict beside the speed of this moment.
  assert.equal(slowBecauseOfSources(78.2 * 1024 ** 2, view.slowUnder), false);
  assert.equal(slowBecauseOfSources(RULE.slowBytes, view.slowUnder), false, 'at the limit itself is not under it');
  assert.equal(slowBecauseOfSources(null, view.slowUnder), false, 'a speed that is not known says nothing');
  assert.ok(!('slow' in view), 'no bare yes that a page could show beside any speed');
});

test('the verdict "slow because of sources" is given with its own limit, only while fresh, and not once downloads are paused or slowed for a viewing', () => {
  const s: Stuck = { watch: {}, jobs: [], done: [], tried: {}, ours: [], slow: { at: T0, on: true } };
  assert.equal(stuckView(s, T0 + 29 * 60_000).slowUnder, RULE.slowBytes, 'the limit the round judged by, so the page has no number of its own');
  assert.equal(stuckView(s, T0 + 31 * 60_000).slowUnder, null, 'half an hour old: not said any more');
  assert.equal(stuckView({ ...s, slow: { at: T0, on: false } }, T0).slowUnder, null);
  assert.equal(stuckView({ ...s, slow: undefined }, T0).slowUnder, null);
  const { m, st } = machine(world());
  st.set(STUCK_KEY, s);
  assert.equal(m.view().slowUnder, RULE.slowBytes);
  // Paused a moment after the round: the speed is slow because of the pause now, whatever the round saw.
  st.set('downloads.paused', { at: new Date(T0).toISOString() });
  assert.equal(m.view().slowUnder, null);
  st.set('downloads.paused', null);
  m.slowed = () => true;
  assert.equal(m.view().slowUnder, null, 'slowed for a viewing');
});

/** A clock as the watch keeps it: trying with no source for `ms`. */
const clock = (ms: number, o: Partial<Stuck['watch'][string]> = {}): Stuck['watch'][string] => ({ p: 0.42, at: T0 - ms, still: ms, seen: T0, none: true, act: true, cat: 'tv', ...o });
const hashOf = (n: number) => n.toString(16).padStart(2, '0').repeat(20);

test("the card's count, the question's two numbers and the button come from one count: sixteen wait, fifteen get a search, and the one left out has its reason", () => {
  const W = world();
  const { m, st } = machine(W);
  // Fifteen episodes and films the engines follow, and a whole-show pack CineHarbor fetched itself.
  const watch = Object.fromEntries([...Array(15).keys()].map((n) => [hashOf(n), clock(5 * H, { cat: n % 2 ? 'tv' : 'movies' })]));
  watch[hashOf(99)] = clock(5 * H, { cat: 'cineharbor-packs' });
  st.set(STUCK_KEY, { watch, jobs: [], done: [], tried: {}, ours: [] } satisfies Stuck);
  const v = m.view();
  assert.equal(v.count, 16);
  assert.equal(v.searchable, 15);
  assert.deepEqual(v.left, { pack: 1 });
  assert.equal(v.rows.find((r) => r.hash === hashOf(99))?.left, 'pack');
  assert.equal(v.searchable + Object.values(v.left).reduce((a, n) => a + n, 0), v.count, 'every one of the count is either searched for or has its reason');
  // The button does what the question said.
  assert.deepEqual(m.searchAll(), { queued: 15, already: 0 });
  assert.equal(readStuck(st).jobs.length, 15);
  assert.ok(!readStuck(st).jobs.some((j) => j.olds.includes(hashOf(99))), 'no search is saved for the pack');
});

test('every reason the button leaves a waiting download out is counted on its own, and a download tapped in the last hours is not offered again', () => {
  const W = world();
  const { m, st } = machine(W);
  const [FREE, TAPPED, IN_JOB, AS_NEW, PACK, OWN, OTHER, MORE, LOOSE, NO_CAT] = [...Array(10).keys()].map(hashOf);
  const watch = {
    [FREE]: clock(5 * H),
    [TAPPED]: clock(5 * H, { cat: 'movies' }),
    [IN_JOB]: clock(5 * H),
    [AS_NEW]: clock(2 * H),
    [PACK]: clock(5 * H, { cat: 'cineharbor-packs' }),
    [OWN]: clock(5 * H, { cat: 'cineharbor-own' }),
    [OTHER]: clock(5 * H, { cat: 'cineharbor-other' }),
    [MORE]: clock(5 * H, { cat: 'cineharbor-more' }),
    [LOOSE]: clock(5 * H, { cat: 'music' }),
    [NO_CAT]: clock(5 * H, { cat: undefined }),
  };
  const job = { id: 'j', by: 'owner' as const, kind: 'tv' as const, olds: [IN_JOB], base: {}, phase: 'trying' as const, at: T0, phaseAt: T0, tries: 0, newHash: AS_NEW };
  st.set(STUCK_KEY, { watch, jobs: [job], done: [], tried: { [`hash:${TAPPED}`]: T0 - 2 * H }, ours: [] } satisfies Stuck);
  const v = m.view();
  assert.equal(v.count, 10);
  assert.equal(v.searchable, 1);
  assert.deepEqual(v.left, { tapped: 1, job: 2, pack: 1, kept: 3, outside: 2 });
  const why = Object.fromEntries(v.rows.map((r) => [r.hash, r.left ?? null]));
  assert.deepEqual(why, { [FREE]: null, [TAPPED]: 'tapped', [IN_JOB]: 'job', [AS_NEW]: 'job', [PACK]: 'pack', [OWN]: 'kept', [OTHER]: 'kept', [MORE]: 'kept', [LOOSE]: 'outside', [NO_CAT]: 'outside' });
  // Before: the card offered the tapped one again (its number said 2), and the tap then saved 1.
  assert.equal(m.searchAll().queued, v.searchable);
  // Six hours after the tap it may be asked again.
  const later = stuckView(readStuck(st), T0 - 2 * H + RULE.ownerCooldownMs + 1);
  assert.equal(later.rows.find((r) => r.hash === TAPPED)?.left, undefined);
});

/** One download the shows' queue follows, its clock at `ms`, after one round with its automatic pass. */
async function afterPass(o: { ms: number; airDate?: string; pack?: boolean; followed?: boolean; tried?: Stuck['tried']; done?: Stuck['done']; cat?: string }) {
  const W = world();
  if (o.airDate) W.w.queue[0].episode = { seasonNumber: 1, airDateUtc: o.airDate };
  if (o.pack) W.w.queue.push({ id: 13, downloadId: HASH, episodeId: 502, seriesId: 7, episode: { seasonNumber: 1, airDateUtc: '1999-01-08T00:00:00Z' } });
  if (o.followed === false) W.w.queue.length = 0;
  if (o.cat) W.w.rows[0].category = o.cat;
  const x = machine(W);
  stuckFor(x.st, o.ms, { tried: o.tried ?? {}, done: o.done ?? [] });
  await x.m.tick();
  return { ...x, W, s: readStuck(x.st) };
}

test('a look that finds nothing due is not a fault: Home is told when the first automatic search of the waiting ones is due, from the saved clocks', async () => {
  // An old episode, 31 hours of trying: its two days are up in 17 hours; the passes are 3 hours apart: the one in 18.
  let r = await afterPass({ ms: 31 * H });
  assert.deepEqual([r.s.jobs.length, r.s.lastPass?.queued, r.s.lastPass?.looked], [0, 0, 1], 'the pass looked and saved no search');
  assert.equal(r.s.watch[HASH].lim, RULE.limitMs, 'what the rule says of it is kept on its clock');
  assert.equal(r.m.view().autoInMs, 18 * H);
  // The same clocks an hour and a half later (the page asks again): an hour and a half less.
  r.now.t += 90 * 60_000;
  assert.equal(r.m.view().autoInMs, 16.5 * H);
  // A new episode waits a day: 20 hours tried, 4 to go, the pass in 6.
  r = await afterPass({ ms: 20 * H, airDate: new Date(T0 - 5 * 24 * H).toISOString() });
  assert.equal(r.s.watch[HASH].lim, RULE.newLimitMs);
  assert.equal(r.m.view().autoInMs, 6 * H);
  // A pack (several episodes in one torrent) waits four days.
  r = await afterPass({ ms: 50 * H, pack: true });
  assert.equal(r.s.watch[HASH].lim, RULE.packLimitMs);
  assert.equal(r.m.view().autoInMs, 48 * H);
  // Past its two days, and searched for a day ago: the next search is when its three days are over, not "now".
  r = await afterPass({ ms: 60 * H, tried: { 'ep:501': T0 - 24 * H } });
  assert.equal(r.s.jobs.length, 0);
  assert.equal(r.m.view().autoInMs, 48 * H);
});

test('no time is promised for a download the automatic pass never searches for, or while the clocks stand still', async () => {
  // The engines do not follow it: the pass has nothing to search for.
  let r = await afterPass({ ms: 31 * H, followed: false });
  assert.equal(r.s.watch[HASH].lim, undefined);
  assert.equal(r.m.view().autoInMs, null);
  // A whole-show pack CineHarbor fetched itself.
  r = await afterPass({ ms: 31 * H, cat: 'cineharbor-packs' });
  assert.equal(r.m.view().autoInMs, null);
  // Found to be a version the owner picked himself: never searched for by itself.
  r = await afterPass({ ms: 31 * H, done: [{ at: T0 - 24 * H, by: 'auto', kind: 'tv', olds: [HASH.slice(0, 8)], outcome: 'handPicked' }] });
  assert.equal(r.m.view().autoInMs, null);
  // Already being searched for: the estimate is about the ones still waiting.
  r = await afterPass({ ms: 49 * H });
  assert.equal(r.s.jobs.length, 1);
  assert.equal(r.m.view().autoInMs, null);
  // Paused: the clocks stand still, so "in about N hours" would not be true.
  r = await afterPass({ ms: 31 * H });
  r.st.set('downloads.paused', { at: new Date(T0).toISOString() });
  assert.equal(r.m.view().autoInMs, null);
  // A queue that answers with nothing at all (the engine has just started) told nothing: what the rule said stays.
  r = await afterPass({ ms: 31 * H });
  r.W.w.queue.length = 0;
  r.now.t += RULE.autoEveryMs;
  await r.m.tick();
  assert.equal(readStuck(r.st).watch[HASH].lim, RULE.limitMs);
  assert.notEqual(r.m.view().autoInMs, null);
  // The queue holds other downloads and not this one: it follows it no more, and no time is promised for it.
  r.W.w.queue.push({ id: 40, downloadId: 'e'.repeat(40), episodeId: 900, seriesId: 9, indexer: 'Public' });
  r.now.t += RULE.autoEveryMs;
  await r.m.tick();
  assert.equal(readStuck(r.st).watch[HASH].lim, undefined);
  assert.equal(r.m.view().autoInMs, null);
});

test('a gain of a point starts the clock again and keeps what the rule said of the download', () => {
  const w = advanceWatch({ [HASH]: { ...clock(30 * H), lim: RULE.newLimitMs, item: 'ep:501' } }, [row({ progress: 0.5 })], T0 + 10 * 60_000, true);
  assert.equal(w[HASH].still, 0);
  assert.deepEqual([w[HASH].lim, w[HASH].item], [RULE.newLimitMs, 'ep:501']);
});

test('the report says what the button would do now and when the first automatic search is due', async () => {
  const r = await afterPass({ ms: 31 * H });
  r.st.set(STUCK_KEY, { ...r.s, watch: { ...r.s.watch, [hashOf(99)]: clock(5 * H, { cat: 'cineharbor-packs' }) } });
  const rep = stuckReport(readStuck(r.st), T0);
  assert.match(rep, /The button now: 1 of 2 \(left out: 1 pack\)/);
  assert.match(rep, new RegExp(`first automatic search due ${new Date(T0 + 18 * H).toISOString().slice(0, 16)}`));
});

// --- One download at a time (the owner, Nov 26: "search for another version per single download, as well as for all").

test('each waiting download tells Home how far it got, its size and its name, so a row can say what it is when no card names it', () => {
  const w = advanceWatch({}, [row({ name: 'Made.Up.Film.2019.1080p.WEB-GRP', progress: 0.37, size: 5e9 })], T0, true);
  assert.deepEqual([w[HASH].name, w[HASH].size, w[HASH].now], ['Made.Up.Film.2019.1080p.WEB-GRP', 5e9, 0.37]);
  // A trickle under a point leaves the clock, and the row still says where it is now.
  const later = advanceWatch({ [HASH]: { ...clock(5 * H), name: 'x' } }, [row({ progress: 0.425, size: 5e9 })], T0 + 10 * 60_000, true);
  assert.deepEqual([later[HASH].p, later[HASH].now, later[HASH].name], [0.42, 0.425, 'Alder.S01E02.1080p.WEB-GRP']);
  const st = store();
  st.set(STUCK_KEY, { watch: { [HASH]: { ...clock(5 * H), now: 0.43, size: 4e9, name: 'Alder.S01E02.1080p.WEB-GRP' } }, jobs: [], done: [], tried: {}, ours: [] } satisfies Stuck);
  const r = stuckView(readStuck(st), T0).rows[0];
  assert.deepEqual([r.progress, r.size, r.name], [0.43, 4e9, 'Alder.S01E02.1080p.WEB-GRP']);
  // A clock saved before these were kept: the progress of its last gain, and nothing made up.
  st.set(STUCK_KEY, { watch: { [HASH]: clock(5 * H) }, jobs: [], done: [], tried: {}, ours: [] } satisfies Stuck);
  const old = stuckView(readStuck(st), T0).rows[0];
  assert.deepEqual([old.progress, old.size, old.name], [0.42, undefined, undefined]);
});

test('a tap on one waiting download looks for another version of that one alone, as the button for all does, and a second tap saves no second search', () => {
  const W = world();
  const { m, st } = machine(W);
  const [A, B] = [hashOf(1), hashOf(2)];
  st.set(STUCK_KEY, { watch: { [A]: clock(5 * H), [B]: clock(5 * H, { cat: 'movies' }) }, jobs: [], done: [], tried: {}, ours: [] } satisfies Stuck);
  assert.deepEqual(m.searchAll([A.toUpperCase()]), { queued: 1, already: 0 });
  const s = readStuck(st);
  assert.equal(s.jobs.length, 1);
  assert.deepEqual([s.jobs[0].olds, s.jobs[0].by, s.jobs[0].phase, s.jobs[0].kind], [[A], 'owner', 'search', 'tv']);
  assert.equal(s.tried[`hash:${A}`], T0);
  assert.equal(s.tried[`hash:${B}`], undefined, 'the other one is not touched');
  assert.deepEqual(s.lastPass, { at: T0, by: 'owner', looked: 1, queued: 1 });
  // The one count still adds up: the tapped one is in a search, the other still gets the button for all.
  const v = m.view();
  assert.deepEqual([v.count, v.searchable, v.left], [2, 1, { job: 1 }]);
  // The same tap again (a double tap, or the other device): already under way, nothing more saved.
  assert.deepEqual(m.searchAll([A]), { queued: 0, already: 1 });
  assert.equal(readStuck(st).jobs.length, 1);
});

test('a tap on a download that is not waiting for a source, or that cannot be searched for, is refused with its reason and saves nothing', () => {
  const W = world();
  const { m, st } = machine(W);
  const [A, PACK, KEPT] = [hashOf(1), hashOf(2), hashOf(3)];
  const before = { watch: { [A]: clock(5 * H), [PACK]: clock(5 * H, { cat: 'cineharbor-packs' }), [KEPT]: clock(5 * H, { cat: 'cineharbor-own' }), [hashOf(4)]: clock(20 * 60_000) }, jobs: [], done: [], tried: {}, ours: [] } satisfies Stuck;
  st.set(STUCK_KEY, before);
  assert.deepEqual(m.searchAll([hashOf(9)]), { queued: 0, already: 0, refused: 'not_stuck' });
  assert.deepEqual(m.searchAll([hashOf(4)]), { queued: 0, already: 0, refused: 'not_stuck' }, 'twenty minutes without a source is not in the group');
  assert.deepEqual(m.searchAll([PACK]), { queued: 0, already: 0, refused: 'not_searchable', left: 'pack' });
  assert.deepEqual(m.searchAll([KEPT]), { queued: 0, already: 0, refused: 'not_searchable', left: 'kept' });
  // One bad hash among good ones: nothing at all is saved (the page asked for a set that is not true any more).
  assert.equal(m.searchAll([A, PACK]).refused, 'not_searchable');
  assert.deepEqual(readStuck(st), { ...readStuck(st), jobs: [], tried: {} });
  assert.equal(readStuck(st).lastPass, undefined);
});

test('each waiting download says when its own automatic search is due, and the earliest of them is the card\'s first', async () => {
  const st = store();
  const [SOON, LATER, NONE] = [hashOf(1), hashOf(2), hashOf(3)];
  st.set(STUCK_KEY, {
    watch: { [SOON]: clock(31 * H, { lim: RULE.limitMs, item: 'ep:1' }), [LATER]: clock(31 * H, { lim: RULE.packLimitMs, item: 'season:7:1' }), [NONE]: clock(31 * H) },
    jobs: [], done: [], tried: {}, ours: [], lastAuto: T0,
  } satisfies Stuck);
  const v = stuckView(readStuck(st), T0);
  const due = Object.fromEntries(v.rows.map((r) => [r.hash, r.autoInMs]));
  // Two days less 31 hours: 17 hours, the pass after that in 18; four days less 31 hours: 65, the pass in 66.
  assert.deepEqual(due, { [SOON]: 18 * H, [LATER]: 66 * H, [NONE]: null });
  assert.equal(v.autoInMs, 18 * H);
  // Paused: the clocks stand still, so no row promises a time either.
  const W = world();
  const x = machine(W, st);
  st.set('downloads.paused', { at: new Date(T0).toISOString() });
  assert.ok(x.m.view().rows.every((r) => r.autoInMs === null));
});

test("a download in a disk's category is followed by the stuck machine like one in `tv`; Core's own categories are left out", async (t) => {
  // The disk is in the library now (a disk category counts only for a disk listed).
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor', downloads: 'on' }]);
  t.after(() => registerLibraryDisks(() => []));
  let r = await afterPass({ ms: 49 * H, cat: 'tv-birch-disk' });
  assert.equal(r.s.jobs.length, 1, 'a search was saved for it, as for one in tv');
  assert.equal(r.s.jobs[0].kind, 'tv');
  assert.equal(stuckView(r.s, T0).rows.find((x) => x.hash === HASH)?.left, 'job');
  r = await afterPass({ ms: 49 * H, cat: 'cineharbor-own' });
  assert.equal(r.s.jobs.length, 0);
});
