import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_PICKS, RULE, STUCK_KEY, StuckDownloads, type Row, type Stuck } from '../src/engines/stuck.ts';
import { LIMIT, LIMIT_KEY, limitStateLine, readLimit, torrentStatesLine, type LimitRecord } from '../src/engines/stucklimit.ts';
import { resumeDownloads } from '../src/engines/pause.ts';
import { snapshotLines } from '../src/system/hostsilent.ts';

const H = 3_600_000;
const MIN = 60_000;
const T0 = Date.parse('2026-11-26T08:00:00Z');
const hash = (i: number) => (0xa000 + i).toString(16).padStart(40, '0');

const store = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
};

/** A download with no source: trying, no seeder, nothing coming in. */
const row = (i: number, o: Partial<Row & { completion_on: number }> = {}): Row => ({ hash: hash(i), name: `Birch.S01E${String(i).padStart(2, '0')}.1080p.WEB-GRP`, state: 'stalledDL', progress: 0.3, size: 2e9, dlspeed: 0, num_seeds: 0, availability: 0.3, category: 'tv', tracker: 'udp://tracker.example:1337/announce', added_on: (T0 - 20 * 24 * H) / 1000, ...o });

/**
 * qBittorrent with only what the no-source round and the limit call: its list, a torrent's trackers, the transfer line, a
 * stop and a start (each written down, with what the store held at that moment), and the queues of Sonarr and Radarr.
 */
function world(rows: Row[], st: ReturnType<typeof store>) {
  const w = {
    rows,
    queue: rows.map((r, n) => ({ id: 100 + n, downloadId: r.hash.toUpperCase(), episodeId: 500 + n, seriesId: 7 })),
    trackers: (_h: string): string[] | null => ['udp://tracker.example:1337/announce'],
    fail: new Set<string>(),
    stops: [] as string[][],
    starts: [] as string[][],
    /** What the limit's record said of each torrent when it was stopped: the intent must be saved first. */
    savedAtStop: [] as (string | undefined)[],
    held: [] as string[],
  };
  const maybe = <T>(what: string, v: () => T): Promise<T> => (w.fail.has(what) ? Promise.reject(new Error(`${what} silent`)) : Promise.resolve(v()));
  const setState = (hashes: string[], state: (t: Row) => string) => {
    for (const h of hashes) {
      const t = w.rows.find((x) => x.hash.toLowerCase() === h.toLowerCase());
      if (t) t.state = state(t);
    }
  };
  const arr = (name: string) => ({
    get: (path: string) => (path.startsWith('/queue') ? maybe(`${name}-queue`, () => ({ records: name === 'sonarr' ? w.queue : [] })) : maybe(`${name}-other`, () => ({ records: [] }))),
  });
  const engines = {
    qbit: {
      torrents: () => maybe('list', () => structuredClone(w.rows)),
      trackers: (h: string) => (w.trackers(h) ? Promise.resolve(w.trackers(h)!) : Promise.reject(new Error('trackers silent'))),
      transferInfo: () => Promise.resolve({ dl_info_speed: 2_000_000, dl_rate_limit: 0 }),
      speedLimitsMode: () => Promise.resolve(0 as const),
      setPreferences: () => Promise.resolve(),
      stopTorrents: (hashes: string[]) => {
        for (const h of hashes) w.savedAtStop.push(readLimit(st).held[h.toLowerCase()]?.act);
        return maybe('stop', () => {
          w.stops.push(hashes.map((h) => h.toLowerCase()));
          setState(hashes, () => 'stoppedDL');
        });
      },
      startTorrents: (hashes: string[]) =>
        maybe('start', () => {
          w.starts.push(hashes.map((h) => h.toLowerCase()));
          setState(hashes, () => 'stalledDL');
        }),
    },
    sonarr: arr('sonarr'),
    radarr: arr('radarr'),
  };
  const stack = { engines: () => engines as never, status: () => Promise.resolve({ phase: 'ready' }), holds: () => w.held };
  return { w, stack };
}

/** `n` downloads, each without a source for two hours already (in Home's group), and the machine around them. */
function setup(n: number, o: { rows?: Row[]; on?: boolean } = {}) {
  const st = store();
  const rows = o.rows ?? Array.from({ length: n }, (_, i) => row(i));
  const watch: Stuck['watch'] = {};
  for (const r of rows) watch[r.hash.toLowerCase()] = { p: r.progress, at: T0 - 2 * H, still: 2 * H, seen: T0 - 10 * MIN, none: true, act: true, cat: r.category };
  st.set(STUCK_KEY, { watch, jobs: [], done: [], tried: {}, ours: [], lastAuto: T0 } satisfies Stuck);
  const W = world(rows, st);
  const settings = { on: o.on ?? true };
  const logs: string[] = [];
  const m = new StuckDownloads(W.stack, st, { get: () => ({ setupComplete: true, stuckLimit: settings.on }) }, (x) => logs.push(x));
  const now = { t: T0 };
  m.slowed = () => false;
  m.notAv1 = () => false;
  m.now = () => now.t;
  m.limit.now = () => now.t;
  const round = async (afterMs = 10 * MIN) => {
    now.t += afterMs;
    await m.tick();
  };
  return { st, W, w: W.w, m, now, round, settings, logs };
}

const heldSet = (st: ReturnType<typeof store>) => Object.keys(readLimit(st).held).sort();
const trying = (w: { rows: Row[] }) => w.rows.filter((r) => r.state === 'stalledDL').length;

test('at most 30 downloads with no source try at once: the rest are stopped, each saved as the limit\'s before the stop', async () => {
  const { st, w, round } = setup(40);
  await round();
  assert.equal(LIMIT.most, 30);
  assert.equal(w.stops.flat().length, 10);
  assert.equal(trying(w), 30);
  assert.deepEqual(w.savedAtStop, Array(10).fill('stop'), 'every one was saved as "stopping" before qBittorrent was asked');
  const rec = readLimit(st);
  assert.equal(Object.keys(rec.held).length, 10);
  assert.ok(Object.values(rec.held).every((x) => !x.act), 'once stopped, the intent is done');
  assert.equal(rec.last?.held, 10);
  assert.equal(rec.last?.trying, 30);
});

test('30 or fewer: nothing is stopped and nothing is saved', async () => {
  const { st, w, round } = setup(30);
  await round();
  assert.equal(w.stops.length, 0);
  assert.deepEqual(heldSet(st), []);
});

test('every turn the longest trying ones stop and as many of the longest waiting start, so each gets its chance to find a source', async () => {
  const { st, w, round } = setup(60);
  await round();
  const first = heldSet(st);
  assert.equal(first.length, 30);
  // The next round (10 minutes on): ten that tried longest stop, the ten that waited longest start.
  await round();
  assert.equal(w.stops.length, 2);
  assert.equal(w.stops[1].length, LIMIT.swap);
  assert.equal(w.starts.length, 1);
  assert.equal(w.starts[0].length, LIMIT.swap);
  assert.ok(w.starts[0].every((h) => first.includes(h)), 'only downloads the limit itself stopped are started');
  assert.ok(w.stops[1].every((h) => !first.includes(h)), 'the ones stopped now tried all along');
  assert.equal(trying(w), 30);
  assert.equal(heldSet(st).length, 30);
  // One just given its turn is not stopped at the very next turn: the ones that tried longer go first.
  await round();
  assert.ok(w.stops[2].every((h) => !w.starts[0].includes(h)));
  // After six turns every download has had one.
  for (let i = 0; i < 4; i++) await round();
  const everStarted = new Set(w.starts.flat());
  assert.ok(first.every((h) => everStarted.has(h)));
  assert.ok(readLimit(st).lastTurn! > T0);
});

test('when a hand pick cannot be told (the queues did not answer), nothing new is stopped this round', async () => {
  const { st, w, round } = setup(40);
  // A pick is noted (for another item): whether one of these is it needs the queues.
  st.set(HAND_PICKS, [{ kind: 'episode', id: 9999, at: T0 - H }]);
  w.fail.add('sonarr-queue');
  await round();
  assert.equal(w.stops.length, 0);
});

test('a download the limit stopped that someone else started is no longer the limit\'s: never stopped again for it, and gone from its list', async () => {
  const { st, w, round } = setup(40);
  await round();
  const mine = heldSet(st);
  // The owner starts two in qBittorrent by hand, and one is removed.
  w.rows.find((r) => r.hash === mine[0])!.state = 'downloading';
  w.rows.find((r) => r.hash === mine[1])!.state = 'queuedDL';
  w.rows = w.rows.filter((r) => r.hash !== mine[2]);
  await round(2 * MIN);
  const now = heldSet(st);
  assert.ok(!now.includes(mine[0]) && !now.includes(mine[1]) && !now.includes(mine[2]));
  assert.ok(!w.starts.flat().includes(mine[2]), 'nothing to start for one that is gone');
  // The one started by hand tries now (31; the queued one does not try yet): one that tried longer stops, not it.
  assert.equal(w.stops.at(-1)!.length, 1);
  assert.ok(!w.stops.at(-1)!.includes(mine[0]) && !w.stops.at(-1)!.includes(mine[1]));
});

test('the owner\'s Resume leaves the downloads waiting their turn stopped; while paused or held the limit stops and starts nothing', async () => {
  const { st, w, W, round } = setup(40);
  await round();
  const mine = heldSet(st);
  // The owner pauses everything: the pause stops the 30 trying ones.
  st.set('downloads.paused', { at: new Date(T0).toISOString(), hashes: [] });
  for (const r of w.rows) r.state = 'stoppedDL';
  const before = { stops: w.stops.length, starts: w.starts.length };
  await round();
  assert.deepEqual({ stops: w.stops.length, starts: w.starts.length }, before, 'paused: the limit does nothing');
  // Resume: every stopped download starts, except the ones waiting their turn.
  await resumeDownloads(W.stack as never, st as never);
  const started = w.starts.slice(before.starts).flat();
  assert.equal(started.length, 30);
  assert.ok(mine.every((h) => !started.includes(h)));
  assert.deepEqual(heldSet(st), mine);
  // Held engines: nothing either.
  w.held.push('stop_everything');
  const n = w.stops.length + w.starts.length;
  await round();
  assert.equal(w.stops.length + w.starts.length, n);
});

test('turned off, every download the limit stopped is started again, and nothing else', async () => {
  const { st, w, round, settings } = setup(40);
  await round();
  const mine = heldSet(st);
  // One the owner stopped himself in qBittorrent is not the limit's.
  const own = w.rows.find((r) => !mine.includes(r.hash))!;
  own.state = 'stoppedDL';
  settings.on = false;
  await round();
  assert.deepEqual(w.starts.at(-1)!.sort(), mine);
  assert.ok(!w.starts.flat().includes(own.hash));
  assert.deepEqual(heldSet(st), []);
});

test('one that left the group (finished, or no longer watched) is started again by the limit, and only by it', async () => {
  const { st, w, round } = setup(40);
  await round();
  const mine = heldSet(st);
  // qBittorrent says it is whole (a recheck found it complete): the watch forgets it, so the limit lets it go.
  w.rows.find((r) => r.hash === mine[0])!.progress = 1;
  w.rows.find((r) => r.hash === mine[0])!.state = 'stoppedUP';
  await round(2 * MIN);
  assert.ok(w.starts.flat().includes(mine[0]));
  assert.ok(!heldSet(st).includes(mine[0]));
});

test('qBittorrent not answering changes nothing; a stop it refused is asked again at the next round', async () => {
  const { st, w, round } = setup(40);
  w.fail.add('list');
  await round();
  assert.equal(w.stops.length, 0);
  assert.deepEqual(heldSet(st), []);
  w.fail.delete('list');
  w.fail.add('stop');
  await round();
  assert.equal(w.stops.length, 0);
  const saved = readLimit(st);
  assert.equal(Object.keys(saved.held).length, 10);
  assert.ok(Object.values(saved.held).every((x) => x.act === 'stop'), 'saved as "stopping": the next round knows what it meant to do');
  w.fail.delete('stop');
  await round(2 * MIN);
  assert.deepEqual(w.stops.flat().sort(), Object.keys(saved.held).sort());
  assert.ok(Object.values(readLimit(st).held).every((x) => !x.act));
});

test('a restart between saving a stop and making it carries on: the next Core stops it', async () => {
  const { st, w, round } = setup(31);
  st.set(LIMIT_KEY, { held: { [hash(0)]: { at: T0 - MIN, act: 'stop', actAt: T0 - MIN } }, ran: {} } satisfies LimitRecord);
  await round(2 * MIN);
  assert.ok(w.stops.flat().includes(hash(0)));
  assert.ok(readLimit(st).held[hash(0)] && !readLimit(st).held[hash(0)].act);
});

test('a download waiting its turn keeps its no-source clock running, and Home shows it in the group as waiting its turn', async () => {
  const { st, m, round } = setup(40);
  // The automatic pass runs at the first round and notes each download's limit (so Home can say when its search comes).
  st.set(STUCK_KEY, { ...st.get<Stuck>(STUCK_KEY)!, lastAuto: 0 });
  await round();
  const mine = heldSet(st);
  const before = st.get<Stuck>(STUCK_KEY)!.watch[mine[0]].still;
  await round(3 * MIN);
  await round(3 * MIN);
  const s = st.get<Stuck>(STUCK_KEY)!;
  const stillHeld = heldSet(st).filter((h) => mine.includes(h));
  assert.ok(stillHeld.length);
  for (const h of stillHeld) assert.equal(s.watch[h].still, before + 6 * MIN, 'the time it waited its turn counts as time without a source');
  const v = m.view();
  assert.equal(v.count, 40, 'still in the group');
  assert.equal(v.turns, 10);
  assert.equal(v.turnMost, 30);
  const r = v.rows.find((x) => x.hash === stillHeld[0])!;
  assert.equal(r.turn, true);
  assert.equal(typeof r.autoInMs, 'number', 'its automatic search is still promised');
  assert.ok(v.rows.filter((x) => !x.turn).every((x) => !('turn' in x)));
});

test('a download waiting its turn still reaches its automatic search on time', async () => {
  // 130 episodes of different shows, each 47 hours without a source: 30 try, 100 wait their turn (10 change places every
  // 10 minutes, so the last of them waits 100 minutes). The automatic pass is due an hour from now.
  const rows = Array.from({ length: 130 }, (_, i) => row(i));
  const { st, w, round } = setup(0, { rows });
  w.queue = rows.map((r, n) => ({ id: 100 + n, downloadId: r.hash.toUpperCase(), episodeId: 500 + n, seriesId: 100 + n }));
  const s0 = st.get<Stuck>(STUCK_KEY)!;
  for (const h of Object.keys(s0.watch)) s0.watch[h].still = 47 * H;
  st.set(STUCK_KEY, { ...s0, lastAuto: T0 - 2 * H });
  await round();
  const last = heldSet(st).at(-1)!;
  for (let i = 0; i < 5; i++) await round();
  assert.ok(heldSet(st).includes(last), 'it still waits its turn when the pass comes');
  const s = st.get<Stuck>(STUCK_KEY)!;
  assert.ok(s.watch[last].still >= 48 * H, 'its clock ran while it waited: the two days are reached on time');
  assert.equal(s.lastPass?.by, 'auto');
  assert.equal(s.lastPass?.looked, 130, 'the automatic pass looked at the ones waiting their turn too');
  assert.ok(s.jobs.length > 0);
});

test('the dead-download cleaner judges a download waiting its turn as if it were still trying', async () => {
  const { isDead, triedAsStalled } = await import('../src/engines/stalled.ts');
  const nowS = T0 / 1000;
  const t = { hash: hash(1), name: 'x', state: 'stoppedDL', progress: 0.3, time_active: 6 * 3600, last_activity: nowS - 30 * 3600, added_on: nowS - 40 * 3600, num_complete: 0, num_seeds: 0 };
  assert.equal(isDead(t, nowS), false, 'stopped: the cleaner leaves it');
  const held = { at: T0 - 8 * H };
  assert.equal(isDead(triedAsStalled(t, held, nowS), nowS), true, 'waiting its turn: the 8 hours it waited count as trying');
  // Not the limit's: as before.
  assert.equal(triedAsStalled(t, undefined, nowS), t);
  // A swarm that has a whole copy is never dead, waiting or not.
  assert.equal(isDead(triedAsStalled({ ...t, num_complete: 2 }, held, nowS), nowS), false);
});

test('State now: the counts and the last turn; "!!" for a download left stopped by the limit while not in the group for over 30 minutes', () => {
  const st = store();
  const rec: LimitRecord = { held: { [hash(1)]: { at: T0 - H }, [hash(2)]: { at: T0 - H, act: 'start', actAt: T0 - 40 * MIN, why: 'left' } }, ran: {}, lastTurn: T0 - 5 * MIN, last: { at: T0 - 5 * MIN, stuck: 45, trying: 30, held: 2 } };
  st.set(LIMIT_KEY, rec);
  const l = limitStateLine(readLimit(st), { now: T0, on: true, quiet: false });
  assert.match(l.state, /45 without a source · 30 trying · 2 waiting their turn \(at most 30 at once\)/);
  assert.match(l.detail!, /last turn 2026-11-26T07:55/);
  assert.match(l.broken.join(), /stopped by the limit and no longer waiting for a source for 40 minutes/);
  // While downloads are paused the start waits for the resume: not a fault.
  assert.deepEqual(limitStateLine(readLimit(st), { now: T0, on: true, quiet: true }).broken, []);
  // Turned off, with downloads it stopped and no round since: they stay stopped.
  const off = limitStateLine({ held: { [hash(1)]: { at: T0 - 2 * H } }, ran: {}, last: { at: T0 - 50 * MIN, stuck: 1, trying: 0, held: 1 } }, { now: T0, on: false, quiet: false });
  assert.match(off.broken.join(), /turned off, and 1 download\(s\) it stopped are still stopped/);
  // A start asked for less than 30 minutes ago is not yet a fault.
  assert.deepEqual(limitStateLine({ held: { [hash(2)]: { at: T0 - H, act: 'start', actAt: T0 - 10 * MIN, why: 'left' } }, ran: {} }, { now: T0, on: true, quiet: false }).broken, []);
});

test('the count of qBittorrent\'s torrents by state is kept from every round, and a silence\'s snapshot says it', async () => {
  const { st, round } = setup(40);
  await round();
  const line = torrentStatesLine(st, T0 + 15 * MIN);
  assert.match(line!, /qBittorrent's torrents at 08:10 \(5 min before\): 40 stalledDL/);
  const snap = snapshotLines({ load: [1, 1, 1], cpus: 8, ps: null, pressure: null, swap: null, vmstat: null, copying: null, torrents: line });
  assert.ok(snap.includes(line!));
  assert.equal(torrentStatesLine(store(), T0), null);
});

test('the rule is one constant set: 30 at once, 10 change places each turn, a turn at most every 10 minutes', () => {
  assert.deepEqual({ most: LIMIT.most, swap: LIMIT.swap }, { most: 30, swap: 10 });
  assert.ok(LIMIT.turnEveryMs <= 10 * MIN && LIMIT.turnEveryMs > 5 * MIN);
  assert.equal(RULE.shownAfterMs, H);
});

test("a download in a disk's category is followed by the stuck limit like one in `tv`", async (t) => {
  // The disk is in the library now (a disk category counts only for a disk listed).
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor', downloads: 'on' }]);
  t.after(() => registerLibraryDisks(() => []));
  const rows = Array.from({ length: 40 }, (_, i) => row(i, { category: i % 2 ? 'tv-birch-disk' : 'movies-birch-disk' }));
  const { w, round } = setup(0, { rows });
  await round();
  assert.equal(w.stops.flat().length, 10, 'over 30 with no source: the rest wait their turn, whatever disk they save on');
});
