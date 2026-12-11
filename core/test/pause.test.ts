import { test } from 'node:test';
import assert from 'node:assert/strict';

test('while paused, a download that started anyway is stopped again; seeding and finished ones are left alone', async () => {
  const { enforcePause } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'x', hashes: ['a'] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const stopped: string[] = [];
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [
          { hash: 'a', state: 'stoppedDL', progress: 0.2 },
          { hash: 'b', state: 'downloading', progress: 0.4 },
          { hash: 'c', state: 'stalledDL', progress: 0.1 },
          { hash: 'd', state: 'uploading', progress: 1 },
        ],
        stopTorrents: async (h: string[]) => void stopped.push(...h),
      },
    }),
  };
  assert.equal(await enforcePause(stack as never, state as never), 2);
  assert.deepEqual(stopped, ['b', 'c']);
  assert.deepEqual((state.get('downloads.paused') as { hashes: string[] }).hashes, ['a', 'b', 'c']);
  mem.set('downloads.paused', null);
  assert.equal(await enforcePause(stack as never, state as never), 0);
});

test('while paused, automatic and RSS searches are off in every Prowlarr app profile; put back exactly as they were', async () => {
  const { quietSearches } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const profiles = [
    { id: 1, name: 'Standard', enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true },
    { id: 2, name: 'Private', enableRss: false, enableAutomaticSearch: true, enableInteractiveSearch: true },
  ];
  const posted: string[] = [];
  const stack = {
    engines: () => ({
      prowlarr: {
        get: async () => profiles.map((x) => ({ ...x })),
        put: async (path: string, body: (typeof profiles)[number]) => void Object.assign(profiles.find((x) => `/appprofile/${x.id}` === path)!, body),
        post: async (_p: string, b: { name: string }) => void posted.push(b.name),
      },
    }),
  };
  assert.equal(await quietSearches(stack as never, state as never, true), true);
  assert.deepEqual(profiles.map((x) => [x.enableRss, x.enableAutomaticSearch, x.enableInteractiveSearch]), [[false, false, true], [false, false, true]]);
  assert.equal(await quietSearches(stack as never, state as never, true), false); // already off: nothing to sync
  assert.equal(await quietSearches(stack as never, state as never, false), true);
  assert.deepEqual(profiles.map((x) => [x.enableRss, x.enableAutomaticSearch]), [[true, true], [false, true]]);
  assert.deepEqual(posted, ['ApplicationIndexerSync', 'ApplicationIndexerSync']);
  assert.equal(await quietSearches(stack as never, state as never, false), false);
});

test('downloads resumed while the minute guard was still reading are not stopped again behind the owner\'s back', async () => {
  const { enforcePause } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'x', hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const calls: string[] = [];
  let duringList: (() => void) | null = null;
  let duringStop: (() => void) | null = null;
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => {
          duringList?.();
          return [{ hash: 'b', state: 'downloading', progress: 0.4 }];
        },
        stopTorrents: async (h: string[]) => {
          calls.push(`stop ${h.join()}`);
          duringStop?.();
        },
        startTorrents: async (h: string[]) => void calls.push(`start ${h.join()}`),
      },
    }),
  };
  // "Resume" lands while the guard is reading the list: by then the downloads are running on purpose.
  duringList = () => mem.set('downloads.paused', null);
  assert.equal(await enforcePause(stack as never, state as never), 0);
  assert.deepEqual(calls, []);
  // "Resume" lands while the guard is stopping them: they are started again, and nothing is recorded.
  mem.set('downloads.paused', { at: 'y', hashes: [] });
  duringList = null;
  duringStop = () => mem.set('downloads.paused', null);
  assert.equal(await enforcePause(stack as never, state as never), 0);
  assert.deepEqual(calls, ['stop b', 'start b']);
  assert.equal(mem.get('downloads.paused'), null);
});

test('the guard and a resume never mix their changes to the search settings: after a resume the searches are on, and stay on', async () => {
  const { quietSearches } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'x', hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const profiles = [{ id: 1, enableRss: true, enableAutomaticSearch: true }];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let nextGet = 1;
  const stack = {
    engines: () => ({
      prowlarr: {
        get: async () => {
          const ms = nextGet;
          nextGet = 1;
          const seen = profiles.map((x) => ({ ...x })); // what Prowlarr had when it was asked…
          await wait(ms); // …answered this much later
          return seen;
        },
        put: async (_p: string, body: (typeof profiles)[number]) => (await wait(1), void Object.assign(profiles.find((x) => x.id === body.id)!, body)),
        post: async () => {},
      },
    }),
  };
  await quietSearches(stack as never, state as never, true); // paused: searches off, their values saved
  assert.equal(profiles[0].enableRss, false);
  // The minute guard asks Prowlarr (a slow answer this time), and the owner resumes right behind it.
  nextGet = 40;
  const guard = quietSearches(stack as never, state as never, 'follow');
  mem.set('downloads.paused', null);
  const resume = quietSearches(stack as never, state as never, false);
  await Promise.all([guard, resume]);
  await quietSearches(stack as never, state as never, 'follow'); // the guard, a minute later
  assert.deepEqual([profiles[0].enableRss, profiles[0].enableAutomaticSearch], [true, true], 'searches are on again');
  assert.equal(mem.get('downloads.pausedProfiles'), null);
  // A sync profile that appeared during a pause is turned off with its own values saved, and comes back.
  mem.set('downloads.paused', { at: 'z', hashes: [] });
  await quietSearches(stack as never, state as never, true);
  profiles.push({ id: 2, enableRss: true, enableAutomaticSearch: false });
  await quietSearches(stack as never, state as never, 'follow');
  assert.equal(profiles[1].enableRss, false);
  mem.set('downloads.paused', null);
  await quietSearches(stack as never, state as never, false);
  assert.deepEqual(profiles.map((x) => [x.enableRss, x.enableAutomaticSearch]), [[true, true], [true, false]]);
});

test('a pause that fails half-way does not leave qBittorrent adding every new torrent stopped', async () => {
  const { pauseDownloads } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const prefs: boolean[] = [];
  const stack = {
    engines: () => ({
      qbit: {
        setPreferences: async (p: { add_stopped_enabled: boolean }) => void prefs.push(p.add_stopped_enabled),
        torrents: async () => Promise.reject(new Error('timeout')),
      },
    }),
  };
  await assert.rejects(() => pauseDownloads(stack as never, state as never), /timeout/);
  assert.deepEqual(prefs, [true, false], 'set, then put back');
  assert.equal(mem.get('downloads.paused') ?? null, null);
  // A pause that was already on stays as it was.
  mem.set('downloads.paused', { at: 'x', hashes: [] });
  prefs.length = 0;
  await assert.rejects(() => pauseDownloads(stack as never, state as never), /timeout/);
  assert.deepEqual(prefs, [true]);
});

/** A qBittorrent whose torrents really change state, a little late (as over HTTP). */
function liveQbit(initial: Record<string, string>) {
  const states = { ...initial };
  const prefs: boolean[] = [];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let failList = 0;
  const qbit = {
    setPreferences: async (p: { add_stopped_enabled: boolean }) => void prefs.push(p.add_stopped_enabled),
    torrents: async () => {
      const seen = Object.entries(states).map(([hash, state]) => ({ hash, state, progress: 0.4 }));
      await wait(2);
      if (failList-- > 0) throw new Error('timeout');
      return seen;
    },
    stopTorrents: async (h: string[]) => {
      await wait(5);
      for (const x of h) states[x] = 'stoppedDL';
    },
    startTorrents: async (h: string[]) => {
      await wait(1);
      for (const x of h) states[x] = 'downloading';
    },
  };
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit, prowlarr: { get: async () => [], put: async () => {}, post: async () => {} } }) };
  return { stack, states, prefs, failNextList: () => (failList = 1) };
}

test('pause, resume and the minute guard take turns: a resume that lands while the guard is stopping a download ends with it running', async () => {
  const { pauseDownloads, resumeDownloads, enforcePause } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'x', hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const a = liveQbit({ b: 'downloading' });
  const guard = enforcePause(a.stack as never, state as never);
  const resume = resumeDownloads(a.stack as never, state as never);
  await Promise.all([guard, resume]);
  assert.equal(a.states.b, 'downloading', 'running after the resume');
  assert.equal(mem.get('downloads.paused'), null);

  // "Pause" pressed again (a second device, an old page) while the guard works: nothing is started, and
  // it is still the same pause (whoever made it still owns it).
  mem.set('downloads.paused', { at: 'x', hashes: [] });
  const b = liveQbit({ b: 'downloading' });
  await Promise.all([enforcePause(b.stack as never, state as never), pauseDownloads(b.stack as never, state as never)]);
  assert.equal(b.states.b, 'stoppedDL');
  assert.equal((mem.get('downloads.paused') as { at: string }).at, 'x');

  // Two pauses at once, the first one fails: the second still leaves qBittorrent adding new torrents stopped.
  mem.set('downloads.paused', null);
  const c = liveQbit({ b: 'downloading' });
  c.failNextList();
  const [first, second] = await Promise.allSettled([pauseDownloads(c.stack as never, state as never), pauseDownloads(c.stack as never, state as never)]);
  assert.deepEqual([first.status, second.status], ['rejected', 'fulfilled']);
  assert.equal(c.prefs.at(-1), true, 'new torrents are added stopped while paused');
  assert.ok((mem.get('downloads.paused') as { at?: string } | null)?.at);

  // While paused the guard keeps that setting on (an engine that was reset forgets it).
  const d = liveQbit({ b: 'stoppedDL' });
  await enforcePause(d.stack as never, state as never);
  assert.deepEqual(d.prefs, [true]);
});

test('downloads resumed while the guard is cancelling new ones are not cancelled behind the resume', async () => {
  const { cancelAddedWhilePaused } = await import('../src/engines/pause.ts');
  const at = '2026-11-09T00:00:00Z';
  const t0 = Date.parse(at) / 1000;
  const mem = new Map<string, unknown>([['downloads.paused', { at, hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const del: string[] = [];
  const stack = {
    engines: () => ({
      qbit: { torrents: async () => [{ hash: 'A', name: 'New movie', state: 'stoppedDL', progress: 0, added_on: t0 + 60, category: 'movies', tracker: 'udp://open' }], deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`) },
      radarr: {
        // The queue takes a while to answer; "Resume" lands meanwhile.
        get: async () => (mem.set('downloads.paused', null), { records: [{ id: 7, downloadId: 'A', indexer: 'Knaben (Prowlarr)' }] }),
        delete: async (p: string) => void del.push(`radarr:${p.split('?')[0]}`),
      },
      sonarr: { get: async () => ({ records: [] }), delete: async () => {} },
    }),
  };
  assert.equal(await cancelAddedWhilePaused(stack as never, state as never), 0);
  assert.deepEqual(del, []);
});

const pauseWait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a cancel that has begun and a resume never cross: the resume takes its turn after the delete, and starts nothing that is then deleted', async () => {
  const { cancelAddedWhilePaused, resumeDownloads } = await import('../src/engines/pause.ts');
  const at = '2026-11-09T00:00:00Z';
  const t0 = Date.parse(at) / 1000;
  const mem = new Map<string, unknown>([['downloads.paused', { at, hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const there = new Map([['A', { hash: 'A', name: 'Public movie', state: 'stoppedDL', progress: 0, added_on: t0 + 60, category: 'movies', tracker: 'udp://open.tracker' }]]);
  const order: string[] = [];
  let resume: Promise<unknown> | null = null;
  const stack: { engines: () => unknown } = {
    engines: () => ({
      qbit: {
        setPreferences: async () => {},
        torrents: async () => [...there.values()].map((t) => ({ ...t })),
        startTorrents: async (h: string[]) => void order.push(`start ${h.join()}`),
        deleteTorrents: async () => {},
      },
      prowlarr: { get: async () => [], put: async () => {}, post: async () => {} },
      radarr: {
        get: async () => ({ records: [{ id: 7, downloadId: 'A', indexer: 'Knaben (Prowlarr)' }] }),
        // The engine takes a moment over the delete; the owner's "Resume" arrives in the middle of it.
        delete: async () => {
          resume = resumeDownloads(stack as never, state as never);
          await pauseWait(20);
          there.delete('A');
          order.push('deleted A');
        },
      },
      sonarr: { get: async () => ({ records: [] }), delete: async () => {} },
    }),
  };
  assert.equal(await cancelAddedWhilePaused(stack as never, state as never), 1);
  await resume;
  assert.deepEqual(order, ['deleted A'], 'the resume waited for the delete and found nothing left to start');
  assert.equal(mem.get('downloads.paused'), null);
});

// ---------- A check is not a download, nor is a private site's torrent mending itself (third pass, U1 and U3) ----------

type Row = { hash: string; name: string; state: string; progress: number; tracker?: string; completion_on?: number };
/** qBittorrent as measured on 5.3.0: a stop turns a row into stoppedDL with its progress kept (stoppedUP when whole). */
function checkWorld(rows: Row[], trackers: Record<string, string[] | 'fail' | 'hang'> = {}) {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const stopped: string[] = [];
  /** Every torrent whose trackers were asked for. */
  const asked: string[] = [];
  const qbit = {
    setPreferences: async () => {},
    torrents: async () => rows.map((r) => ({ ...r })),
    stopTorrents: async (h: string[]) => {
      stopped.push(...h);
      for (const r of rows) if (h.includes(r.hash)) r.state = r.progress >= 1 ? 'stoppedUP' : 'stoppedDL';
    },
    startTorrents: async () => {},
    trackers: async (hash: string) => {
      asked.push(hash);
      const t = trackers[hash];
      // qBittorrent's list answers, its trackers question never does.
      if (t === 'hang') return new Promise<string[]>(() => {});
      if (!t || t === 'fail') throw new Error('timeout');
      return t;
    },
  };
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit, prowlarr: { get: async () => [], put: async () => {}, post: async () => {} } }) };
  const set = (hash: string, o: Partial<Row>) => Object.assign(rows.find((r) => r.hash === hash)!, o);
  return { mem, state, stack, stopped, set, trackers, rows, asked };
}

test("the owner's pause leaves a torrent that qBittorrent is checking or moving alone, and its minute round stops it once the check ends as a download", async () => {
  const { pauseDownloads, enforcePause } = await import('../src/engines/pause.ts');
  const w = checkWorld([
    { hash: 'u1chk', name: 'Made.Up.Whole.Rechecked', state: 'checkingUP', progress: 0.128, tracker: 'udp://open.example' },
    { hash: 'u1cdl', name: 'Made.Up.Half.Rechecked', state: 'checkingDL', progress: 0.3, tracker: 'udp://open.example' },
    { hash: 'u1crd', name: 'Made.Up.Loading', state: 'checkingResumeData', progress: 0, tracker: 'udp://open.example' },
    { hash: 'u1mov', name: 'Made.Up.Moving', state: 'moving', progress: 0.6, tracker: 'udp://open.example' },
    { hash: 'u1dl', name: 'Made.Up.Downloading', state: 'downloading', progress: 0.4, tracker: 'udp://open.example' },
  ]);
  // The first act: only the download is stopped; a check is not a download.
  assert.equal(await pauseDownloads(w.stack as never, w.state as never), 1);
  assert.deepEqual(w.stopped, ['u1dl']);
  // Its minute round while the checks go on: nothing more.
  assert.equal(await enforcePause(w.stack as never, w.state as never), 0);
  assert.deepEqual(w.stopped, ['u1dl']);
  // The checks end: a whole one seeds on; one that ends as a download (also after a move) is stopped by the round, and kept on the pause's list.
  w.set('u1chk', { state: 'stalledUP', progress: 1 });
  w.set('u1cdl', { state: 'downloading', progress: 0.31 });
  w.set('u1crd', { state: 'stalledDL', progress: 0.5 });
  w.set('u1mov', { state: 'downloading', progress: 0.6 });
  assert.equal(await enforcePause(w.stack as never, w.state as never), 3);
  assert.deepEqual(w.stopped.sort(), ['u1cdl', 'u1crd', 'u1dl', 'u1mov']);
  assert.deepEqual((w.mem.get('downloads.paused') as { hashes: string[] }).hashes.sort(), ['u1cdl', 'u1crd', 'u1dl', 'u1mov']);
});

// ---------- Fourth pass: mending means nearly whole (Y1), one list of rows whose progress says nothing (Y3), the request asks no trackers (Y6) ----------

/** Resolves with the work's answer, or fails once `ms` have passed. */
function within<R>(work: Promise<R>, ms: number): Promise<R> {
  return new Promise((ok, fail) => {
    const id = setTimeout(() => fail(new Error(`no answer within ${ms} ms`)), ms);
    work.then(
      (v) => (clearTimeout(id), ok(v)),
      (e) => (clearTimeout(id), fail(e)),
    );
  });
}

// ---------- After 0.9.239's gate: the round's trackers questions take seconds, and the rows move on meanwhile (G1) ----------

/**
 * qBittorrent as measured on 5.3.0, with a hook for what happens while a trackers question is out: a row whose question
 * is out answers "public" once `during` has run. `listFails`: the list cannot be read (the request fails).
 */
function raceWorld(rows: Row[]) {
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'x', hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const w = {
    mem,
    state,
    rows,
    /** Every stop asked for, with the row as it was at that moment. */
    stoppedAs: [] as string[],
    listFails: false,
    during: (() => {}) as () => void,
    stack: {} as unknown,
  };
  const qbit = {
    setPreferences: async () => {},
    torrents: async () => {
      if (w.listFails) throw new Error('qbit_timeout');
      return w.rows.map((r) => ({ ...r }));
    },
    trackers: async () => {
      await pauseWait(30);
      w.during();
      return ['udp://open.example:1337/announce'];
    },
    stopTorrents: async (h: string[]) => {
      for (const r of w.rows)
        if (h.includes(r.hash)) {
          w.stoppedAs.push(`${r.hash} ${r.state} ${r.progress}`);
          r.state = r.progress >= 1 ? 'stoppedUP' : 'stoppedDL';
        }
    },
    startTorrents: async () => {},
  };
  w.stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit }) };
  return w;
}

test("a download in a disk's category is followed by pause like one in `tv`: added meanwhile, it is cancelled through its own engine's queue", async (t) => {
  // The disk is in the library now (a disk category counts only for a disk listed).
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor', downloads: 'on' }]);
  t.after(() => registerLibraryDisks(() => []));
  const { cancelAddedWhilePaused } = await import('../src/engines/pause.ts');
  const at = '2026-11-09T00:00:00Z';
  const t0 = Date.parse(at) / 1000;
  const mem = new Map<string, unknown>([['downloads.paused', { at, hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const del: string[] = [];
  const torrents = [
    { hash: 'M1', name: 'Made Up Film', state: 'stoppedDL', progress: 0.01, added_on: t0 + 60, category: 'movies-birch-disk', tracker: 'udp://open' },
    { hash: 'S1', name: 'Made Up Show S01E01', state: 'stoppedDL', progress: 0, added_on: t0 + 60, category: 'tv-birch-disk', tracker: 'udp://open' },
    { hash: 'X1', name: 'Core own', state: 'stoppedDL', progress: 0, added_on: t0 + 60, category: 'cineharbor-own', tracker: 'udp://open' },
  ];
  const stack = {
    engines: () => ({
      qbit: { torrents: async () => torrents, trackers: async () => ['udp://open'], deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`) },
      radarr: { get: async () => ({ records: [{ id: 7, downloadId: 'M1', indexer: 'Public' }] }), delete: async (p: string) => void del.push(`radarr:${p.split('?')[0]}`) },
      sonarr: { get: async () => ({ records: [{ id: 9, downloadId: 'S1', indexer: 'Public' }] }), delete: async (p: string) => void del.push(`sonarr:${p.split('?')[0]}`) },
    }),
  };
  assert.equal(await cancelAddedWhilePaused(stack as never, state as never), 2);
  assert.deepEqual(del.sort(), ['radarr:/queue/7', 'sonarr:/queue/9']);
});

test("downloads the guard put back after a resume during its stop are kept for the resume's guard when the start gate holds them", async () => {
  const { enforcePause } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'y', hashes: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        setPreferences: async () => {},
        torrents: async () => [{ hash: 'b', state: 'downloading', progress: 0.4, category: 'tv', tracker: 'udp://open' }],
        // "Resume" lands while the guard stops it.
        stopTorrents: async () => void mem.set('downloads.paused', null),
        // Its disk dropped meanwhile: the gate holds the start back.
        startTorrents: async (h: string[]) => ({ done: [], held: h.map((hash) => ({ hash, why: 'disk-away' })) }),
      },
    }),
  };
  assert.equal(await enforcePause(stack as never, state as never), 0);
  assert.deepEqual((mem.get('downloads.resuming') as { hashes: string[] })?.hashes, ['b'], 'not lost: the guard finishes it once it may');
});
