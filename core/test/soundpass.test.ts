// The sound's pass (plex/sound.ts, `SoundPass`): the files the engines say have English and another language are
// looked at in Plex in the background — new files three minutes after Plex was asked to scan them, the whole
// library once a day. One pass at a time, every wait limited, a failed answer read as nothing. Plex and the
// engines are fakes with only the calls the pass makes; time, waits and timers are the test's own. Made-up titles.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlexClient, type PlexMediaItem } from '../src/plex/plex.ts';
import { HttpError } from '../src/engines/http.ts';
import { CHANGES, FILES, JUDGED, NOT_READY, PASS, SoundPass, countsLine, soundCandidate, soundMemory, type PassRecord } from '../src/plex/sound.ts';
import { soundSection } from '../src/system/diagnostics.ts';

class MemState {
  m = new Map<string, unknown>();
  failSet = false;
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    if (this.failSet) throw new Error('database is locked');
    this.m.set(k, structuredClone(v));
  }
}

test('a file is a candidate when the engine names English and another known language that is not Hebrew, in any order', () => {
  for (const yes of ['fre/eng', 'eng/fre', 'fre / eng', 'eng,fre', 'ENG/FRE', 'English/French', 'eng|ger', 'spa/eng/eng', 'English / Brazilian Portuguese']) assert.equal(soundCandidate(yes), true, yes);
  for (const no of ['eng/eng', 'heb/eng', 'eng/heb', 'fre', 'eng', '', null, undefined, 'eng/und', 'und/fre', 'fre/ger', 'French', '/', ' / ']) assert.equal(soundCandidate(no), false, String(no));
});

// --- a small world: what the engines list and what Plex holds ------------------------------------------------

const french = (part: number): PlexMediaItem => ({
  type: 'movie',
  Media: [{ Part: [{ id: part, Stream: [{ id: part * 10 + 1, streamType: 2, languageCode: 'fre', selected: true }, { id: part * 10 + 2, streamType: 2, languageCode: 'eng' }] }] }],
});
const english = (part: number): PlexMediaItem => ({
  type: 'episode',
  Media: [{ Part: [{ id: part, Stream: [{ id: part * 10 + 1, streamType: 2, languageCode: 'eng', selected: true }, { id: part * 10 + 2, streamType: 2, languageCode: 'fre' }] }] }],
});

/** Plex's index is kept by plex.ts between look-ups (30 minutes), so every test shares this one library. */
const PLEX_FILMS = [101, 102, 103, 104, 105, 106].map((n) => ({ ratingKey: `f${n}`, title: `Made-Up Film ${n}`, Guid: [{ id: `tmdb://${n}` }] }));
const PLEX_SHOWS = [{ ratingKey: 's1', title: 'Made-Up Show One', Guid: [{ id: 'tvdb://901' }] }, { ratingKey: 's2', title: 'Made-Up Show Two', Guid: [{ id: 'tvdb://902' }] }, { ratingKey: 's3', title: 'Made-Up Show Three', Guid: [{ id: 'tvdb://903' }] }];

type World = {
  /** Plex's answers per item key (missing: Plex lists no such item). */
  items: Map<string, PlexMediaItem>;
  /** Films the search finds (by title) although the index does not have them. */
  searchable: string[];
  writes: string[];
  writeFails: boolean;
  plexFailsOn?: string;
  calls: string[];
  /** What plays now, as Plex's sessions list it (item keys); `sessions` replaces the whole answer when set. */
  playing?: string[];
  sessions?: () => unknown;
};

function fakePlex(w: World) {
  const c = Object.create(PlexClient.prototype) as PlexClient;
  const call = (what: string) => {
    w.calls.push(what);
    if (w.plexFailsOn && what.startsWith(w.plexFailsOn)) throw new Error('fetch failed');
  };
  return Object.assign(c, {
    sections: async () => (call('sections'), [{ key: '1', type: 'movie', title: 'Films', locations: [] }, { key: '2', type: 'show', title: 'Shows', locations: [] }]),
    items: async (key: string) => (call(`items ${key}`), key === '1' ? PLEX_FILMS : PLEX_SHOWS),
    machineId: async () => (call('machineId'), 'srv'),
    search: async (q: string) => (call(`search ${q}`), w.searchable.includes(q) ? [{ type: 'movie', ratingKey: `found-${q}`, title: q }] : []),
    episodes: async (show: string) => (call(`episodes ${show}`), [1, 2, 3, 4].map((e) => ({ ratingKey: `${show}e${e}`, parentIndex: 1, index: e }))),
    readItem: async (key: string) => (call(`read ${key}`), w.items.get(key) ?? null),
    raw: async (path: string) => {
      call(`raw ${path}`);
      if (w.sessions) return w.sessions();
      return { MediaContainer: { size: (w.playing ?? []).length, Metadata: (w.playing ?? []).map((k) => ({ type: 'movie', ratingKey: k, Player: { state: 'playing' } })) } };
    },
    setPartStreams: async (part: number, s: { audioStreamID?: number }) => {
      call(`write ${part}`);
      if (w.writeFails) throw new Error('HTTP 500');
      w.writes.push(`${part}:${s.audioStreamID}`);
    },
  });
}

type Films = { id: number; tmdb: number; langs: string }[];
type Shows = { id: number; tvdb: number; path: string; files: { id: number; ep: number; langs: string }[] }[];
function fakeEngines(films: Films, shows: Shows, o: { failOn?: string; calls: string[]; slow?: () => Promise<void> }) {
  let inFlight = 0;
  const most = { n: 0 };
  const get = (engine: string) => async (path: string, limit?: number) => {
    o.calls.push(`${engine} ${path}${limit === 30_000 ? '' : ` (limit ${limit})`}`);
    inFlight++;
    most.n = Math.max(most.n, inFlight);
    try {
      await o.slow?.();
      if (o.failOn && path.startsWith(o.failOn)) throw new HttpError(503, 'Service Unavailable', `http://127.0.0.1:8989/api/v3${path}`);
      if (path === '/movie') return films.map((f) => ({ title: `Made-Up Film ${f.tmdb}`, year: 2020, tmdbId: f.tmdb, movieFile: { id: f.id, mediaInfo: { audioLanguages: f.langs } } }));
      if (path === '/series') return shows.map((s) => ({ id: s.id, title: `Made-Up Show ${s.id}`, tvdbId: s.tvdb, path: s.path, statistics: { episodeFileCount: s.files.length } }));
      const id = Number(/seriesId=(\d+)/.exec(path)?.[1]);
      const s = shows.find((x) => x.id === id)!;
      if (path.startsWith('/episodefile')) return s.files.map((f) => ({ id: f.id, mediaInfo: { audioLanguages: f.langs } }));
      if (path.startsWith('/episode')) return s.files.map((f) => ({ episodeFileId: f.id, seasonNumber: 1, episodeNumber: f.ep }));
      throw new Error(`unexpected ${path}`);
    } finally {
      inFlight--;
    }
  };
  // Only reads: nothing that could stop, pause or start a torrent exists here (no qBittorrent, no post or delete).
  return { engines: { radarr: { get: get('radarr') }, sonarr: { get: get('sonarr') } }, most };
}

function world(o: Partial<World> = {}): World {
  return { items: new Map(), searchable: [], writes: [], writeFails: false, calls: [], ...o };
}

function makePass(w: World, films: Films, shows: Shows, o: { state?: MemState; ready?: () => boolean; watching?: () => boolean; enabled?: () => boolean; failOn?: string; slow?: () => Promise<void>; plex?: () => boolean } = {}) {
  const state = o.state ?? new MemState();
  const engineCalls: string[] = [];
  const logs: string[] = [];
  const clock = { at: Date.parse('2026-11-13T08:00:00Z') };
  const timers: { fn: () => void; ms: number; every: boolean }[] = [];
  const { engines, most } = fakeEngines(films, shows, { failOn: o.failOn, calls: engineCalls, slow: o.slow });
  const pass = new SoundPass({
    state: state as never,
    enabled: o.enabled ?? (() => true),
    plex: () => ((o.plex ?? (() => true))() ? fakePlex(w) : null),
    engines: () => engines as never,
    ready: async () => (o.ready ?? (() => true))(),
    watching: o.watching ?? (() => false),
    libraryRoot: () => '/lib',
    hostPath: (p) => p.replace(/^\/data/, '/lib'),
    log: (m) => logs.push(m),
  });
  pass.now = () => clock.at;
  pass.sleep = async (ms) => void (clock.at += ms);
  pass.timeout = (fn, ms) => void timers.push({ fn, ms, every: false });
  pass.interval = (fn, ms) => void timers.push({ fn, ms, every: true });
  return { pass, state, engineCalls, logs, clock, timers, most };
}
const rec = (s: MemState) => s.get<PassRecord>(PASS) ?? {};
const files = (s: MemState) => s.get<Record<string, number>>(FILES) ?? {};

const FILMS: Films = [
  { id: 1, tmdb: 101, langs: 'fre/eng' },
  { id: 2, tmdb: 102, langs: 'eng' },
  { id: 3, tmdb: 103, langs: 'eng/fre' },
];

test('the whole library: each candidate is judged and recorded; a file Plex does not have yet is not recorded and is looked at again a day later', async () => {
  const w = world({ items: new Map([['f101', french(11)], ['f103', english(13)]]) });
  // Film 104 is a candidate Plex does not list yet.
  const films: Films = [...FILMS, { id: 4, tmdb: 999, langs: 'ger/eng' }];
  const p = makePass(w, films, []);
  await p.pass.ask({ whole: true });
  assert.deepEqual(w.writes, ['11:112']);
  assert.deepEqual(files(p.state), { m1: 1, m3: 0 });
  assert.deepEqual({ ...rec(p.state).last, startedAt: 0, endedAt: 0 }, { kind: 'whole', startedAt: 0, endedAt: 0, ended: 'done', candidates: 3, changed: 1, left: 1, already: 0, noTracks: 0, noMark: 0, notFound: 1, unnamed: 0, playing: 0, waiting: 0, held: 0 });
  assert.ok(rec(p.state).wholeEndedAt);
  // Plex now finds it (by its title). A pass the same day does not search for it again; one a day later judges it, and only it.
  w.searchable.push('Made-Up Film 999');
  w.items.set('found-Made-Up Film 999', french(14));
  await p.pass.ask({ whole: true });
  assert.deepEqual([w.writes, rec(p.state).last?.waiting], [['11:112'], 1]);
  p.clock.at += 24 * 3_600_000;
  w.calls.length = 0;
  await p.pass.ask({ whole: true });
  assert.deepEqual(w.writes, ['11:112', '14:142']);
  assert.deepEqual(files(p.state), { m1: 1, m3: 0, m4: 1 });
  assert.deepEqual(w.calls.filter((c) => c.startsWith('read')), ['read found-Made-Up Film 999']);
});

test('a file the playback judged first is recorded, and nothing is written', async () => {
  const w = world({ items: new Map([['f101', french(11)]]) });
  const p = makePass(w, [FILMS[0]], []);
  soundMemory(p.state as never).set(11, 0); // the owner's own choice at the playback was left alone
  await p.pass.ask({ whole: true });
  assert.deepEqual(w.writes, []);
  assert.deepEqual(files(p.state), { m1: 0 });
});

test('an engine that fails in the middle ends the pass, and nothing is recorded for what was not judged', async () => {
  const w = world({ items: new Map([['f101', french(11)], ['s1e1', french(21)], ['s3e1', french(23)]]) });
  const shows: Shows = [
    { id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 51, ep: 1, langs: 'fre/eng' }] },
    { id: 2, tvdb: 902, path: '/data/TV/Made-Up Show Two', files: [{ id: 52, ep: 1, langs: 'fre/eng' }] },
    { id: 3, tvdb: 903, path: '/data/TV/Made-Up Show Three', files: [{ id: 53, ep: 1, langs: 'fre/eng' }] },
  ];
  const p = makePass(w, [FILMS[0]], shows, { failOn: '/episodefile?seriesId=2' });
  await p.pass.ask({ whole: true });
  assert.deepEqual(files(p.state), { m1: 1, e51: 1 });
  assert.ok(!p.engineCalls.some((c) => /seriesId=3/.test(c)), p.engineCalls.join('\n'));
  assert.equal(rec(p.state).last?.ended, 'failed');
  assert.equal(rec(p.state).last?.error, "a show's files: HTTP 503");
  // Not "ended": the next look tries again.
  assert.equal(rec(p.state).wholeEndedAt, undefined);
  assert.ok(rec(p.state).wholeTriedAt);
});

test('Plex that fails in the middle ends the pass: no answer is read as "left alone"', async () => {
  const w = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]), plexFailsOn: 'read f103' });
  const p = makePass(w, FILMS, []);
  await p.pass.ask({ whole: true });
  assert.deepEqual(files(p.state), { m1: 1 });
  assert.equal(rec(p.state).last?.ended, 'failed');
  // A write Plex did not take: that file is not recorded either, and the pass ends.
  const w2 = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]), writeFails: true });
  const p2 = makePass(w2, FILMS, []);
  await p2.pass.ask({ whole: true });
  assert.deepEqual([files(p2.state), p2.state.get(JUDGED), w2.calls.filter((c) => c.startsWith('read'))], [{}, null, ['read f101']]);
  assert.equal(rec(p2.state).last?.ended, 'failed');
});

test('one pass at a time: asks while one runs make one more pass after it, never two at once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const w = world({ items: new Map([['f101', french(11)]]) });
  const p = makePass(w, [FILMS[0]], [], {
    slow: async () => {
      if (first) {
        first = false;
        await gate;
      }
    },
  });
  const a = p.pass.ask({ whole: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(p.pass.busy, true);
  assert.equal(rec(p.state).running?.kind, 'whole');
  void p.pass.ask({ whole: true });
  void p.pass.ask({ folders: new Set(['/lib/TV/Made-Up Show One/Season 01']) });
  void p.pass.ask({ whole: true });
  release();
  await a;
  assert.equal(p.most.n, 1);
  // Two passes: the first, and one after it covering the three asks.
  assert.equal(p.engineCalls.filter((c) => c === 'radarr /movie').length, 2);
  assert.equal(p.pass.busy, false);
  assert.equal(rec(p.state).running, null);
});

test('a pass ends after 20 minutes wherever it is, and the next one goes on from what is not recorded', async () => {
  const many: Films = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, tmdb: 101 + i, langs: 'fre/eng' }));
  const w = world({ items: new Map(PLEX_FILMS.map((f, i) => [f.ratingKey, french(30 + i)])) });
  const p = makePass(w, many, []);
  // Each Plex read takes seven minutes of the test's clock.
  const read = (fakePlex(w) as unknown as { readItem: (k: string) => Promise<unknown> }).readItem;
  p.pass['d'].plex = () => Object.assign(fakePlex(w), { readItem: async (k: string) => ((p.clock.at += 7 * 60_000), read(k)) });
  await p.pass.ask({ whole: true });
  assert.equal(rec(p.state).last?.ended, 'cut');
  assert.deepEqual(Object.keys(files(p.state)), ['m1', 'm2', 'm3']);
  await p.pass.ask({ whole: true });
  assert.deepEqual(Object.keys(files(p.state)), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  assert.equal(rec(p.state).last?.ended, 'done');
});

test('no pass while the engines are stopped on purpose; a stop in the middle ends the pass', async () => {
  let ready = false;
  const w = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]) });
  const p = makePass(w, FILMS, [], { ready: () => ready });
  await p.pass.ask({ whole: true });
  assert.deepEqual([p.engineCalls, w.calls, p.state.get(PASS)], [[], [], null]);
  ready = true;
  let reads = 0;
  const read = (fakePlex(w) as unknown as { readItem: (k: string) => Promise<unknown> }).readItem;
  p.pass['d'].plex = () => Object.assign(fakePlex(w), { readItem: async (k: string) => (++reads === 1 && (ready = false), read(k)) });
  await p.pass.ask({ whole: true });
  assert.equal(rec(p.state).last?.ended, 'held');
  assert.deepEqual(files(p.state), { m1: 1 });
});

test('the whole library waits while somebody watches; new files are looked at also then', async () => {
  const w = world({ items: new Map([['f101', french(11)]]) });
  const p = makePass(w, [FILMS[0]], [], { watching: () => true });
  await p.pass.ask({ whole: true });
  assert.deepEqual(p.engineCalls, []);
  assert.ok(p.logs.some((l) => /somebody is watching/.test(l)));
  await p.pass.ask({ folders: new Set(['/lib/Movies/Made-Up Film 101 (2020)']) });
  assert.deepEqual(files(p.state), { m1: 1 });
  assert.equal(rec(p.state).last?.kind, 'new');
  assert.equal(rec(p.state).wholeEndedAt, undefined);
});

test('new files: one pass three minutes after the first scan, all films and only the shows whose folders were scanned', async () => {
  const w = world({ items: new Map([['s1e2', french(22)], ['s2e1', french(24)]]) });
  const shows: Shows = [
    { id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 61, ep: 2, langs: 'fre/eng' }] },
    { id: 2, tvdb: 902, path: '/data/TV/Made-Up Show Two', files: [{ id: 62, ep: 1, langs: 'fre/eng' }] },
  ];
  const p = makePass(w, [], shows);
  p.pass.scanned(['/lib/TV/Made-Up Show One/Season 01']);
  p.pass.scanned(['/lib/TV/Made-Up Show One/Season 01', '/lib/Movies/Made-Up Film 101 (2020)']);
  assert.deepEqual(p.timers.map((t) => t.ms), [180_000]);
  assert.deepEqual(p.engineCalls, []);
  p.timers[0].fn();
  while (p.pass.busy) await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.engineCalls, ['radarr /movie', 'sonarr /series', 'sonarr /episodefile?seriesId=1', 'sonarr /episode?seriesId=1']);
  assert.deepEqual(files(p.state), { e61: 1 });
  assert.deepEqual(w.writes, ['22:222']);
});

test('a restart in the middle owes nothing: the stored pass is closed, and the next pass skips what is recorded', async () => {
  const state = new MemState();
  state.set(PASS, { running: { since: 1, kind: 'whole' }, wholeTriedAt: 1 } satisfies PassRecord);
  state.set(FILES, { m1: 1 });
  const w = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]) });
  const p = makePass(w, FILMS, [], { state });
  p.pass.start();
  assert.equal(rec(state).running, null);
  assert.equal(rec(state).last?.ended, 'restart');
  // The first look five minutes after the start, then every hour.
  assert.deepEqual(p.timers.map((t) => [t.ms, t.every]), [[300_000, false], [3_600_000, true]]);
  p.timers[0].fn();
  while (p.pass.busy) await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.calls.filter((c) => c.startsWith('read')), ['read f103']);
  assert.deepEqual(files(state), { m1: 1, m3: 1 });
  // Ended a moment ago: the hourly look starts nothing for a day.
  w.calls.length = 0;
  p.timers[1].fn();
  p.clock.at += 23 * 3_600_000;
  p.timers[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(p.pass.busy, false);
  p.clock.at += 2 * 3_600_000;
  p.timers[1].fn();
  assert.equal(p.pass.busy, true);
  while (p.pass.busy) await new Promise((r) => setImmediate(r));
});

test('with the switch off a pass asked ends at once, and one switched off in the middle stops there', async () => {
  let on = false;
  const w = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]) });
  const p = makePass(w, FILMS, [], { enabled: () => on });
  p.pass.start();
  for (const t of p.timers) t.fn();
  await p.pass.ask({ whole: true });
  assert.deepEqual([p.engineCalls, w.calls], [[], []]);
  on = true;
  const read = (fakePlex(w) as unknown as { readItem: (k: string) => Promise<unknown> }).readItem;
  p.pass['d'].plex = () => Object.assign(fakePlex(w), { readItem: async (k: string) => ((on = false), read(k)) });
  await p.pass.ask({ whole: true });
  assert.equal(rec(p.state).last?.ended, 'off');
  assert.deepEqual(files(p.state), { m1: 1 });
});

test('the pass only reads the engines: nothing here can stop, pause or start a torrent', async () => {
  const w = world({ items: new Map([['f101', french(11)], ['s1e1', french(21)]]) });
  const shows: Shows = [{ id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 51, ep: 1, langs: 'eng/fre' }] }];
  const p = makePass(w, [FILMS[0]], shows);
  await p.pass.ask({ whole: true });
  // Every request to an engine is a read with the 30 s limit; Plex is only read and told which track to play.
  assert.deepEqual(p.engineCalls, ['radarr /movie', 'sonarr /series', 'sonarr /episodefile?seriesId=1', 'sonarr /episode?seriesId=1']);
  assert.ok(w.calls.every((c) => /^(sections|items|machineId|search|episodes|read|write|raw \/status\/sessions$) ?/.test(c)), w.calls.join('\n'));
});

test('nothing the pass does can leave a rejection unhandled: a store, an engine, Plex and the checks that all throw', async () => {
  const seen: unknown[] = [];
  const onRejection = (e: unknown) => void seen.push(e);
  process.on('unhandledRejection', onRejection);
  try {
    const state = new MemState();
    state.set(PASS, { running: { since: 1, kind: 'new' } });
    state.failSet = true;
    const w = world({ plexFailsOn: '' });
    const p = makePass(w, FILMS, [], { state, failOn: '/' });
    p.pass['d'].ready = async () => {
      throw new Error('docker is gone');
    };
    p.pass.start();
    p.pass.scanned(['/lib/Movies/x']);
    for (const t of p.timers) t.fn();
    await p.pass.ask({ whole: true });
    const q = makePass(world(), FILMS, [], { enabled: () => { throw new Error('settings unreadable'); } });
    q.pass.look();
    await q.pass.ask({ whole: true });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, []);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('Plex taking the scan of a folder tells the pass; a scan Plex did not take tells it nothing', async () => {
  const { requestScan, onFolderScanned } = await import('../src/plex/refresher.ts');
  const told: string[] = [];
  onFolderScanned((f) => void told.push(f));
  onFolderScanned(() => {
    throw new Error('a listener that throws changes nothing');
  });
  let fail = false;
  const plex = {
    scanning: async () => [],
    refreshSection: async () => {
      if (fail) throw new Error('fetch failed');
    },
  };
  assert.equal(await requestScan(plex as never, { key: '1', title: 'Films' }, '/lib/Movies/Made-Up A'), 'ok');
  fail = true;
  assert.match(await requestScan(plex as never, { key: '1', title: 'Films' }, '/lib/Movies/Made-Up B'), /failed/);
  assert.deepEqual(told, ['/lib/Movies/Made-Up A']);
});

test('a file whose sound tracks Plex has not read yet is not recorded, and is looked at again a day later', async () => {
  const w = world({ items: new Map([['f101', { type: 'movie', Media: [{ Part: [{ id: 11, Stream: [] }] }] }]]) });
  const p = makePass(w, [FILMS[0]], []);
  await p.pass.ask({ whole: true });
  assert.deepEqual([files(p.state), rec(p.state).last?.noTracks, rec(p.state).last?.notFound], [{}, 1, 0]);
  w.items.set('f101', french(11));
  p.clock.at += 24 * 3_600_000;
  await p.pass.ask({ whole: true });
  assert.deepEqual(files(p.state), { m1: 1 });
  assert.deepEqual(w.writes, ['11:112']);
});

test('the pass counts each candidate once, by what it is, and records only what it could judge', async () => {
  const noMark: PlexMediaItem = { type: 'movie', Media: [{ Part: [{ id: 15, Stream: [{ id: 151, streamType: 2, languageCode: 'fre' }, { id: 152, streamType: 2, languageCode: 'eng' }] }] }] };
  const w = world({ items: new Map([['f101', french(11)], ['f102', english(12)], ['f103', french(13)], ['f104', { type: 'movie', Media: [{ Part: [{ id: 14, Stream: [] }] }] }], ['f105', noMark]]) });
  const films: Films = [101, 102, 103, 104, 105, 998].map((tmdb, i) => ({ id: i + 1, tmdb, langs: 'fre/eng' }));
  // Episode file 72 is one the engine names no episode for (moving, just deleted).
  const shows: Shows = [{ id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 71, ep: 1, langs: 'eng/fre' }] }];
  const p = makePass(w, films, shows);
  p.pass['d'].engines = () => {
    const e = fakeEngines(films, shows, { calls: p.engineCalls }).engines;
    const get = e.sonarr.get;
    return { ...e, sonarr: { get: async (path: string, limit?: number) => (path.startsWith('/episodefile') ? [{ id: 71, mediaInfo: { audioLanguages: 'eng/fre' } }, { id: 72, mediaInfo: { audioLanguages: 'fre/eng' } }] : get(path, limit)) } } as never;
  };
  w.items.set('s1e1', english(21));
  soundMemory(p.state as never).set(13, 0); // judged at a playback first
  await p.pass.ask({ whole: true });
  const { kind, startedAt, endedAt, ended, ...counts } = rec(p.state).last!;
  assert.deepEqual([kind, ended, typeof startedAt, typeof endedAt], ['whole', 'done', 'number', 'number']);
  assert.deepEqual(counts, { candidates: 8, changed: 1, left: 2, already: 1, noTracks: 1, noMark: 1, notFound: 1, unnamed: 1, playing: 0, waiting: 0, held: 0 });
  // Recorded: what was set to English, left alone or judged before. Not: tracks not read, no mark, not found, no episode.
  assert.deepEqual(files(p.state), { m1: 1, m2: 0, m3: 0, e71: 0 });
  assert.equal(p.state.get<Record<string, number>>(JUDGED)?.p15, undefined);
  assert.ok(p.logs.some((l) => /8 with English and another language, 1 set to English, 2 left alone .*1 already judged at a playback, 1 with tracks not read yet, 1 with no selected mark, 1 not found in Plex yet, 1 the engine names no episode for/.test(l)), p.logs.join('\n'));
});

// --- pass 2: what plays now, files not ready, candidates not found, no Plex --------------------------------------

const settle = async (p: { pass: SoundPass }) => {
  for (let i = 0; i < 3; i++) {
    while (p.pass.busy) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }
};

test('a file that plays now is not judged by a pass: it is left for the next pass and not recorded', async () => {
  const w = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]), playing: ['f101'] });
  const p = makePass(w, FILMS, []);
  await p.pass.ask({ whole: true });
  assert.deepEqual(w.writes, ['13:132']);
  assert.ok(!w.calls.includes('read f101'), w.calls.join('\n'));
  assert.deepEqual(files(p.state), { m3: 1 });
  assert.equal(rec(p.state).last?.playing, 1);
  // The viewing ended: the next pass judges it.
  w.playing = [];
  await p.pass.ask({ whole: true });
  assert.deepEqual(w.writes, ['13:132', '11:112']);
  assert.deepEqual(files(p.state), { m3: 1, m1: 1 });
  // A TV CineHarbor follows counts too, before Plex lists it.
  const w2 = world({ items: new Map([['f101', french(11)]]) });
  const p2 = makePass(w2, [FILMS[0]], []);
  p2.pass['d'].tvsPlaying = () => ['f101'];
  await p2.pass.ask({ whole: true });
  assert.deepEqual([w2.writes, files(p2.state), rec(p2.state).last?.playing], [[], {}, 1]);
});

test('when what plays cannot be told, the pass ends as failed and records nothing more', async () => {
  for (const answer of [() => { throw new Error('fetch failed'); }, () => 'Unauthorized', () => ({ MediaContainer: { Metadata: 'x' } })]) {
    const w = world({ items: new Map([['f101', french(11)], ['f103', french(13)]]), sessions: answer });
    const p = makePass(w, FILMS, []);
    await p.pass.ask({ whole: true });
    assert.deepEqual([w.writes, files(p.state), rec(p.state).last?.ended], [[], {}, 'failed']);
    assert.match(rec(p.state).last?.error ?? '', /^what plays now: (no answer|not a list)$/);
    assert.ok(!w.calls.some((c) => c.startsWith('read')), w.calls.join('\n'));
  }
});

test('a new-files ask made while the engines are held, or the switch is off, keeps its folders for the next ask', async () => {
  let ready = false;
  let on = true;
  const w = world({ items: new Map([['s1e2', french(22)]]) });
  const shows: Shows = [{ id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 61, ep: 2, langs: 'fre/eng' }] }];
  const p = makePass(w, [], shows, { ready: () => ready, enabled: () => on });
  p.state.set(PASS, { wholeEndedAt: p.clock.at, firstAt: p.clock.at } satisfies PassRecord);
  await p.pass.ask({ folders: new Set(['/lib/TV/Made-Up Show One/Season 01']) });
  assert.deepEqual(p.engineCalls, []);
  // Switched off meanwhile: still kept.
  ready = true;
  on = false;
  p.pass.look();
  await settle(p);
  assert.deepEqual(p.engineCalls, []);
  // On and ready: the next look (no whole pass due) carries the kept folders.
  on = true;
  p.pass.look();
  await settle(p);
  assert.deepEqual(files(p.state), { e61: 1 });
  assert.equal(rec(p.state).last?.kind, 'new');
  assert.deepEqual(p.engineCalls, ['radarr /movie', 'sonarr /series', 'sonarr /episodefile?seriesId=1', 'sonarr /episode?seriesId=1']);
});

test('candidates of a new-files pass that were not ready are looked at once more ten minutes later, and after that only by the daily look', async () => {
  const notRead: PlexMediaItem = { type: 'episode', Media: [{ Part: [{ id: 22, Stream: [] }] }] };
  const w = world({ items: new Map([['s1e2', notRead]]) });
  const shows: Shows = [
    { id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 61, ep: 2, langs: 'fre/eng' }] },
    { id: 2, tvdb: 902, path: '/data/TV/Made-Up Show Two', files: [{ id: 62, ep: 1, langs: 'fre/eng' }] },
  ];
  // Film 105 is new too, and not in Plex yet.
  const p = makePass(w, [{ id: 5, tmdb: 997, langs: 'fre/eng' }], shows);
  p.state.set(PASS, { wholeEndedAt: p.clock.at, firstAt: p.clock.at } satisfies PassRecord);
  await p.pass.ask({ folders: new Set(['/lib/TV/Made-Up Show One/Season 01']) });
  assert.deepEqual([files(p.state), rec(p.state).last?.noTracks, rec(p.state).last?.notFound], [{}, 1, 1]);
  const retry = p.timers.filter((t) => t.ms === 600_000);
  assert.equal(retry.length, 1);
  // Ten minutes later: one more pass for that show only; Plex has read the file now.
  w.items.set('s1e2', french(22));
  w.calls.length = 0;
  p.engineCalls.length = 0;
  p.clock.at += 600_000;
  retry[0].fn();
  await settle(p);
  assert.deepEqual(files(p.state), { e61: 1 });
  assert.ok(!p.engineCalls.some((c) => /seriesId=2/.test(c)), p.engineCalls.join('\n'));
  // The film is still not in Plex: no third look from a new-files pass, and no other retry.
  assert.equal(w.calls.filter((c) => c.startsWith('search')).length, 1);
  assert.equal(p.timers.filter((t) => t.ms === 600_000).length, 1);
  w.calls.length = 0;
  await p.pass.ask({ folders: new Set(['/lib/TV/Made-Up Show One/Season 01']) });
  assert.equal(w.calls.filter((c) => c.startsWith('search')).length, 0);
  assert.equal(rec(p.state).last?.waiting, 1);
});

test('with no Plex connected no pass starts and nothing is owed', async () => {
  const w = world({ items: new Map([['f101', french(11)]]) });
  const p = makePass(w, FILMS, [], { plex: () => false });
  p.pass.start();
  for (const t of p.timers) t.fn();
  await p.pass.ask({ whole: true });
  await settle(p);
  assert.deepEqual([p.engineCalls, w.calls], [[], []]);
  assert.equal(rec(p.state).wholeTriedAt, undefined);
  assert.equal(rec(p.state).last, undefined);
});

test('new files: a second burst of arrivals after the first pass gets a pass of its own', async () => {
  const w = world({ items: new Map([['s1e2', french(22)], ['s2e1', french(24)]]) });
  const shows: Shows = [
    { id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 61, ep: 2, langs: 'fre/eng' }] },
    { id: 2, tvdb: 902, path: '/data/TV/Made-Up Show Two', files: [{ id: 62, ep: 1, langs: 'fre/eng' }] },
  ];
  const p = makePass(w, [], shows);
  p.pass.scanned(['/lib/TV/Made-Up Show One/Season 01']);
  p.timers[0].fn();
  await settle(p);
  assert.deepEqual(files(p.state), { e61: 1 });
  // An hour later another episode arrives in the second show.
  p.clock.at += 3_600_000;
  p.pass.scanned(['/lib/TV/Made-Up Show Two/Season 01']);
  const second = p.timers.filter((t) => t.ms === 180_000);
  assert.equal(second.length, 2, 'a timer for the second burst');
  second[1].fn();
  await settle(p);
  assert.deepEqual(files(p.state), { e61: 1, e62: 1 });
});

test('the hourly look starts a whole pass only when none ended in the last day and none was tried in the last hour', async () => {
  const w = world({ items: new Map([['f101', french(11)]]) });
  const p = makePass(w, [FILMS[0]], []);
  const H = 3_600_000;
  const looks = async (rec0: PassRecord) => {
    p.state.set(PASS, rec0);
    p.engineCalls.length = 0;
    p.pass.look();
    await settle(p);
    return p.engineCalls.includes('radarr /movie');
  };
  // Ended two hours ago: not due (a day after the last end).
  assert.equal(await looks({ wholeEndedAt: p.clock.at - 2 * H, wholeTriedAt: p.clock.at - 2 * H }), false);
  // Ended 25 hours ago, but tried (and cut or failed) half an hour ago: not yet.
  assert.equal(await looks({ wholeEndedAt: p.clock.at - 25 * H, wholeTriedAt: p.clock.at - H / 2 }), false);
  // Ended 25 hours ago, tried two hours ago: due.
  p.state.set(FILES, {});
  assert.equal(await looks({ wholeEndedAt: p.clock.at - 25 * H, wholeTriedAt: p.clock.at - 2 * H }), true);
});

test('a pass keeps its pace: at most three files a second, one show every two seconds', async () => {
  const many: Films = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, tmdb: 101 + i, langs: 'fre/eng' }));
  const shows: Shows = [1, 2, 3, 4].map((n) => ({ id: n, tvdb: 900 + n, path: `/data/TV/Made-Up Show ${n}`, files: [{ id: 70 + n, ep: 1, langs: 'eng' }] }));
  const w = world({ items: new Map(PLEX_FILMS.map((f, i) => [f.ratingKey, french(40 + i)])) });
  const p = makePass(w, many, shows);
  const reads: number[] = [];
  const shown: number[] = [];
  const read = (fakePlex(w) as unknown as { readItem: (k: string) => Promise<unknown> }).readItem;
  p.pass['d'].plex = () => Object.assign(fakePlex(w), { readItem: async (k: string) => (reads.push(p.clock.at), read(k)) });
  const engines = p.pass['d'].engines();
  p.pass['d'].engines = () => ({ ...engines, sonarr: { get: async (path: string, l?: number) => (path.startsWith('/episodefile') && shown.push(p.clock.at), engines.sonarr.get(path, l)) } }) as never;
  await p.pass.ask({ whole: true });
  assert.equal(reads.length, 6);
  for (let i = 1; i < reads.length; i++) assert.ok(reads[i] - reads[i - 1] >= 334, `files ${reads[i] - reads[i - 1]} ms apart`);
  assert.equal(shown.length, 4);
  for (let i = 1; i < shown.length; i++) assert.ok(shown[i] - shown[i - 1] >= 2_000, `shows ${shown[i] - shown[i - 1]} ms apart`);
});

// --- pass 3: what a failing pass counts, the counts' words, a store that fails, an item held by another version ----

test('a write Plex refused is counted under nothing but the failure: not as left alone', async () => {
  const w = world({ items: new Map([['f101', french(11)]]), writeFails: true });
  const p = makePass(w, [FILMS[0]], []);
  await p.pass.ask({ whole: true });
  const { kind, startedAt, endedAt, ...last } = rec(p.state).last!;
  assert.deepEqual(last, { ended: 'failed', error: 'the write of the choice: no answer', candidates: 1, changed: 0, left: 0, already: 0, noTracks: 0, noMark: 0, notFound: 0, unnamed: 0, playing: 0, waiting: 0, held: 0 });
  assert.ok(p.logs.some((l) => /failed: the write of the choice: no answer\): 1 with English and another language, 0 set to English, 0 left alone/.test(l)), p.logs.join('\n'));
});

test("the counts' words say what is counted", () => {
  const line = countsLine({ candidates: 3, left: 1, waiting: 1, held: 1 });
  assert.match(line, /1 left alone \(nothing to change: English, Hebrew or a language not known is selected, one track only, or no English track to pick\)/);
  assert.match(line, /1 not ready in the last day \(looked at again once a day\)/);
  assert.match(line, /1 held by another version of the item \(looked at again once a day\)/);
  // A record from before the newer counts: 0.
  assert.match(countsLine({ candidates: 1 }), /0 held by another version/);
});

test("a store that fails while a file is judged or recorded is said as the store: 'the record: not saved', never as Plex", async () => {
  // Each key the judging writes: the part's memory (inside the judgment, after Plex took the write), the count of
  // changes, the engine's file, and the note of a file not ready.
  const cases: [string, Films][] = [[JUDGED, [FILMS[0]]], [CHANGES, [FILMS[0]]], [FILES, [FILMS[0]]], [NOT_READY, [{ id: 4, tmdb: 999, langs: 'ger/eng' }]]];
  for (const [key, films] of cases) {
    const w = world({ items: new Map([['f101', french(11)]]) });
    const state = new MemState();
    const set = state.set.bind(state);
    state.set = (k, v) => {
      if (k === key) throw new Error('database is locked /Volumes/Made Up Disk');
      set(k, v);
    };
    const p = makePass(w, films, [], { state });
    await p.pass.ask({ whole: true });
    assert.deepEqual([rec(p.state).last?.ended, rec(p.state).last?.error], ['failed', 'the record: not saved'], key);
    assert.ok(p.logs.some((l) => l.includes('(failed: the record: not saved)')), `${key}: ${p.logs.join('\n')}`);
    // The report prints it as it is.
    assert.match(soundSection(p.state as never, true, p.clock.at), /ended: failed — the record: not saved\)/, key);
  }
  // A read of the store that fails is the store too.
  const w = world({ items: new Map([['f101', french(11)]]) });
  const state = new MemState();
  const get = state.get.bind(state);
  state.get = <T,>(k: string) => {
    if (k === FILES) throw new Error('database is locked');
    return get<T>(k);
  };
  const p = makePass(w, [FILMS[0]], [], { state });
  await p.pass.ask({ whole: true });
  assert.equal(rec(p.state).last?.error, 'the record: not saved');
});

test('an item held because of another version is not recorded as judged: it is noted not ready and looked at again', async () => {
  // Version B (part 12) was judged before and lists no selected mark now; version A (part 11) starts in French.
  const b = (marked: boolean) => ({ Part: [{ id: 12, Stream: [{ id: 121, streamType: 2, languageCode: 'eng', ...(marked ? { selected: true } : {}) }, { id: 122, streamType: 2, languageCode: 'fre' }] }] });
  const item = (marked: boolean): PlexMediaItem => ({ type: 'movie', Media: [french(11).Media![0], b(marked)] });
  const w = world({ items: new Map([['f101', item(false)]]) });
  const p = makePass(w, [FILMS[0]], []);
  soundMemory(p.state as never).set(12, 0);
  await p.pass.ask({ whole: true });
  assert.deepEqual([w.writes, files(p.state), rec(p.state).last?.held, rec(p.state).last?.already], [[], {}, 1, 0]);
  assert.equal(p.state.get<Record<string, { why: string }>>(NOT_READY)?.m1?.why, 'held');
  assert.match(soundSection(p.state as never, true, p.clock.at), /Noted not ready \(looked at again once a day\): 1 — .* 1 held by another version/);
  // A day later B shows its mark again (English): A is judged and set to English, and the note goes.
  w.items.set('f101', item(true));
  p.clock.at += 24 * 3_600_000;
  await p.pass.ask({ whole: true });
  assert.deepEqual([w.writes, files(p.state), p.state.get<Record<string, unknown>>(NOT_READY)?.m1], [['11:112'], { m1: 1 }, undefined]);
  // Another version that starts in Hebrew holds the item too (F13: its parts are kept as left alone); the engine's file
  // is noted, and the next look finds the parts judged and records it.
  const heb: PlexMediaItem = { type: 'movie', Media: [french(21).Media![0], { Part: [{ id: 22, Stream: [{ id: 221, streamType: 2, languageCode: 'heb', selected: true }, { id: 222, streamType: 2, languageCode: 'eng' }] }] }] };
  const w2 = world({ items: new Map([['f101', heb]]) });
  const p2 = makePass(w2, [FILMS[0]], []);
  await p2.pass.ask({ whole: true });
  assert.deepEqual([w2.writes, files(p2.state), rec(p2.state).last?.held, rec(p2.state).last?.left], [[], {}, 1, 0]);
  assert.equal(soundMemory(p2.state as never).get(21), 0);
  p2.clock.at += 24 * 3_600_000;
  await p2.pass.ask({ whole: true });
  assert.deepEqual([w2.writes, files(p2.state), rec(p2.state).last?.already], [[], { m1: 0 }, 1]);
});

// --- the wiring the second checks found unguarded ----------------------------------------------------------------

test('folders asked while the switch is off, or with no Plex connected, are kept for the next look', async () => {
  for (const kind of ['off', 'no Plex'] as const) {
    let on = kind !== 'off';
    let connected = kind !== 'no Plex';
    const w = world({ items: new Map([['s1e2', french(22)]]) });
    const shows: Shows = [{ id: 1, tvdb: 901, path: '/data/TV/Made-Up Show One', files: [{ id: 61, ep: 2, langs: 'fre/eng' }] }];
    const p = makePass(w, [], shows, { enabled: () => on, plex: () => connected });
    p.state.set(PASS, { wholeEndedAt: p.clock.at, firstAt: p.clock.at } satisfies PassRecord);
    // Plex was asked to scan the new episode's folder while the switch was off (or Plex not connected).
    p.pass.scanned(['/lib/TV/Made-Up Show One/Season 01']);
    p.timers.find((t) => t.ms === 180_000)!.fn();
    await settle(p);
    assert.deepEqual([p.engineCalls, files(p.state)], [[], {}], kind);
    // On again (connected again): the next hourly look (no whole pass due) takes the kept folder.
    on = true;
    connected = true;
    p.pass.look();
    await settle(p);
    assert.deepEqual(files(p.state), { e61: 1 }, kind);
    assert.equal(rec(p.state).last?.kind, 'new', kind);
  }
});

test('a file noted not ready leaves the report\'s count of noted files once it is recorded', async () => {
  const notRead: PlexMediaItem = { type: 'movie', Media: [{ Part: [{ id: 11, Stream: [] }] }] };
  const w = world({ items: new Map([['f101', notRead]]) });
  const p = makePass(w, [FILMS[0]], []);
  await p.pass.ask({ whole: true });
  assert.match(soundSection(p.state as never, true, p.clock.at), /Noted not ready \(looked at again once a day\): 1 — 0 not found in Plex, 1 with tracks not read/);
  // A day later Plex has read the file: it is set to English, recorded, and no longer noted.
  w.items.set('f101', french(11));
  p.clock.at += 24 * 3_600_000;
  await p.pass.ask({ whole: true });
  assert.deepEqual(files(p.state), { m1: 1 });
  assert.deepEqual(p.state.get(NOT_READY), {});
  assert.match(soundSection(p.state as never, true, p.clock.at), /Noted not ready \(looked at again once a day\): 0 — /);
});
