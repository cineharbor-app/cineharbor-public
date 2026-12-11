import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import * as history from '../src/plex/history.ts';
import { plexRoutes } from '../src/routes/plex.ts';
import { tvRoutes } from '../src/routes/tv.ts';
import { PLEX_LOCAL } from '../src/plex/plex.ts';

// "Recently watched" learns what played from a look at Plex's sessions once a minute. A viewing shorter than
// that gap was in no list. When a viewing is started from CineHarbor, the log looks every 5 seconds for the
// next two minutes. Timers are Node's fake ones: nothing here really waits.

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}

const movie = { type: 'movie', ratingKey: '4711', title: 'Short Film at Dusk', viewOffset: 5_000, duration: 600_000, Player: { title: 'Phone' } };

/** A Plex that answers the sessions call from `playing()` (or fails, or never answers), and counts the looks. */
function fakePlex(playing: () => unknown[] | 'fail' | 'hang') {
  const plex = {
    looks: 0,
    raw: async (p: string) => {
      if (p !== '/status/sessions') throw new Error(`unexpected ${p}`);
      plex.looks++;
      const now = playing();
      if (now === 'fail') throw new Error('fetch failed');
      if (now === 'hang') return new Promise(() => {});
      return { MediaContainer: { Metadata: now } };
    },
  };
  return plex;
}

/** Moves the fake clock in steps of one second, letting each look's answer arrive. */
async function advance(t: TestContext, ms: number, clock: { at: number }) {
  for (let i = 0; i < ms / 1_000; i++) {
    clock.at += 1_000;
    t.mock.timers.tick(1_000);
    for (let j = 0; j < 3; j++) await new Promise((r) => setImmediate(r));
  }
}

const logged = (state: MemState) => (state.get<{ key: string }[]>('watch.log') ?? []).map((x) => x.key);

/** Plex as Core reaches it over HTTP (for the routes, which make their own client): the server's id, nothing else. */
function fakePlexHttp() {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (`${u.origin}${u.pathname}` === `${PLEX_LOCAL}/`) return new Response(JSON.stringify({ MediaContainer: { machineIdentifier: 'server-1' } }), { status: 200 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return () => void (globalThis.fetch = real);
}
const secrets = { get: () => ({ plexToken: 'test-token', plexClientId: 'test-client' }), set() {} };
const noPlex = { get: () => ({ plexClientId: 'test-client' }), set() {} };

/**
 * Plex on the Mac as the movie and episode pages reach it (`plexLink`): one movie (TMDB 5501, key 4711) and one
 * show (TVDB 3201) with one episode (S01E02, key 4712); or, `down`, a Plex that does not answer at all.
 */
function fakePlexServer(down = false) {
  const real = globalThis.fetch;
  const answers: Record<string, unknown> = {
    '/': { MediaContainer: { machineIdentifier: 'server-1' } },
    '/library/sections': { MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie' }, { key: '2', title: 'TV Shows', type: 'show' }] } },
    '/library/sections/1/all': { MediaContainer: { Metadata: [{ ratingKey: '4711', title: 'Short Film at Dusk', Guid: [{ id: 'tmdb://5501' }] }] } },
    '/library/sections/2/all': { MediaContainer: { Metadata: [{ ratingKey: '900', title: 'Night Shift Stories', Guid: [{ id: 'tvdb://3201' }] }] } },
    '/library/metadata/900/allLeaves': { MediaContainer: { Metadata: [{ ratingKey: '4712', parentIndex: 1, index: 2 }] } },
    '/hubs/search': { MediaContainer: { Hub: [] } },
  };
  globalThis.fetch = (async (url: string | URL) => {
    if (down) throw new TypeError('fetch failed');
    const u = new URL(String(url));
    if (u.origin !== new URL(PLEX_LOCAL).origin) return new Response('{}', { status: 404 });
    const body = answers[u.pathname];
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  return () => void (globalThis.fetch = real);
}

/** The Plex and TV routes with this Plex server, and the play log looking through `plex`. */
async function routesWith(t: TestContext, opts: { connected?: boolean; down?: boolean } = {}) {
  // Only the interval is fake: Fastify's own timers stay real.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const plex = fakePlex(() => []);
  const state = new MemState();
  // No minute look in the way (an hour apart): only the looks a start asks for are counted.
  const stop = history.startPlayLogger(() => plex as never, state as never, 3_600_000);
  const restore = fakePlexServer(opts.down);
  const app = Fastify();
  const s = opts.connected === false ? noPlex : secrets;
  await plexRoutes(app as never, { secrets: s as never, settings: { get: () => ({}) } as never, stack: {} as never, state: state as never });
  await tvRoutes(app as never, { secrets: s as never, state: state as never });
  const clock = { at: 0 };
  return {
    app,
    plex,
    /** How many times the play log looked at Plex in the 30 seconds after now (a burst: 6; none: 0). */
    looksIn30s: async () => {
      const before = plex.looks;
      await advance(t, 30_000, clock);
      return plex.looks - before;
    },
    done: async () => {
      stop();
      restore();
      await app.close();
      t.mock.timers.reset();
    },
  };
}

test('a viewing that plays for twenty seconds right after "Watch in Plex" is in the list', async (t) => {
  // Only the interval is fake: Fastify's own timers stay real.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { at: 0 };
  // Plays from second 3 to second 23 after the link was asked for: between two minute looks.
  const plex = fakePlex(() => (clock.at >= 3_000 && clock.at < 23_000 ? [movie] : []));
  const state = new MemState();
  const stop = history.startPlayLogger(() => plex as never, state as never);
  const restore = fakePlexHttp();
  const app = Fastify();
  try {
    await plexRoutes(app as never, { secrets: secrets as never, settings: { get: () => ({}) } as never, stack: {} as never, state: state as never });
    const r = await app.inject({ method: 'GET', url: '/api/plex/link?kind=movie&key=4711' });
    assert.equal(r.statusCode, 200, r.body);
    await advance(t, 60_000, clock);
    assert.deepEqual(logged(state), ['4711']);
  } finally {
    stop();
    restore();
    await app.close();
  }
});

test('"Watch on TV" sent from CineHarbor makes the play log look every 5 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { at: 0 };
  const plex = fakePlex(() => []);
  const state = new MemState();
  const stop = history.startPlayLogger(() => plex as never, state as never);
  const restore = fakePlexHttp();
  const app = Fastify();
  try {
    await tvRoutes(app as never, { secrets: secrets as never, state: state as never });
    // A player Plex no longer lists: the play fails at once, but it was sent.
    await app.inject({ method: 'POST', url: '/api/tvs/play', payload: { target: 'plex:gone', key: '4711' } });
    await advance(t, 30_000, clock);
    assert.equal(plex.looks, 6);
  } finally {
    stop();
    restore();
    await app.close();
  }
});

test('without a start from CineHarbor the play log looks once a minute; after a start every 5 seconds for two minutes, then once a minute again', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { at: 0 };
  const plex = fakePlex(() => []);
  const stop = history.startPlayLogger(() => plex as never, new MemState() as never);
  try {
    // 20 s after start, then each minute.
    await advance(t, 120_000, clock);
    assert.equal(plex.looks, 3);
    history.lookSoon();
    await advance(t, 120_000, clock);
    // 24 looks in the two minutes, and the minute look at 180 s and 240 s.
    assert.equal(plex.looks, 3 + 24 + 2);
    await advance(t, 120_000, clock);
    assert.equal(plex.looks, 3 + 24 + 2 + 2);
  } finally {
    stop();
  }
});

test('two starts make one burst, and the second start gives it two minutes again', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { at: 0 };
  const plex = fakePlex(() => []);
  // No minute look in the way: only the burst and the first look at 20 s.
  const stop = history.startPlayLogger(() => plex as never, new MemState() as never, 3_600_000);
  try {
    history.lookSoon();
    history.lookSoon();
    await advance(t, 60_000, clock);
    assert.equal(plex.looks, 12 + 1);
    history.lookSoon();
    await advance(t, 120_000, clock);
    assert.equal(plex.looks, 12 + 1 + 24);
    await advance(t, 60_000, clock);
    assert.equal(plex.looks, 12 + 1 + 24);
  } finally {
    stop();
  }
});

test('stopping the play log ends a burst at once, and a start after that asks for nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { at: 0 };
  const plex = fakePlex(() => []);
  const stop = history.startPlayLogger(() => plex as never, new MemState() as never, 3_600_000);
  history.lookSoon();
  await advance(t, 10_000, clock);
  assert.equal(plex.looks, 2);
  stop();
  history.lookSoon();
  await advance(t, 300_000, clock);
  assert.equal(plex.looks, 2);
});

test('a Plex that is not connected or does not answer during a burst breaks nothing, and the next look goes on', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { at: 0 };
  let connected = false;
  const plex = fakePlex(() => (clock.at <= 10_000 ? 'fail' : clock.at <= 15_000 ? 'hang' : [movie]));
  const state = new MemState();
  const stop = history.startPlayLogger(() => (connected ? (plex as never) : null), state as never, 3_600_000);
  try {
    history.lookSoon();
    await advance(t, 5_000, clock);
    assert.equal(plex.looks, 0);
    connected = true;
    await advance(t, 10_000, clock);
    // A failed look (10 s) and one that never answers (15 s): nothing logged, the burst goes on.
    assert.deepEqual([plex.looks, logged(state)], [2, []]);
    await advance(t, 5_000, clock);
    // The burst's look at 20 s, and the first look after start at the same moment: both found it playing.
    assert.equal(plex.looks, 4);
    assert.deepEqual(logged(state), ['4711']);
  } finally {
    stop();
  }
});

test('"Watch in Plex" on a movie\'s or an episode\'s own page starts the looks every 5 seconds', async (t) => {
  const r = await routesWith(t);
  try {
    const movie = await r.app.inject({ method: 'GET', url: '/api/plex/link?kind=movie&tmdb=5501&title=Short%20Film%20at%20Dusk&year=2021' });
    assert.equal(movie.statusCode, 200, movie.body);
    assert.equal(await r.looksIn30s(), 6);
    // After that burst has ended (two minutes), an episode's page starts a new one.
    await r.looksIn30s();
    await r.looksIn30s();
    await r.looksIn30s();
    assert.equal(await r.looksIn30s(), 0);
    const episode = await r.app.inject({ method: 'GET', url: '/api/plex/link?kind=episode&tvdb=3201&season=1&episode=2&title=Night%20Shift%20Stories' });
    assert.equal(episode.statusCode, 200, episode.body);
    assert.equal(await r.looksIn30s(), 6);
  } finally {
    await r.done();
  }
});

test('a "Watch in Plex" link or a TV play that is not given starts no looks: Plex not connected, not answering, or without the title', async (t) => {
  const asks: { url: string; method?: string; payload?: object; connected?: boolean; down?: boolean; status: number }[] = [
    { url: '/api/plex/link?kind=movie&tmdb=5501', connected: false, status: 400 },
    { url: '/api/plex/link?kind=movie&key=4711', connected: false, status: 400 },
    { url: '/api/plex/link?kind=movie&key=4711', down: true, status: 502 },
    { url: '/api/plex/link?kind=movie&tmdb=9999&title=Not%20Here', status: 404 },
    { url: '/api/tvs/play', method: 'POST', payload: { target: 'plex:tv-1', key: '4711' }, connected: false, status: 400 },
    { url: '/api/tvs/play', method: 'POST', payload: { target: 'plex:tv-1', key: '4711' }, down: true, status: 502 },
    { url: '/api/tvs/play', method: 'POST', payload: { target: 'plex:tv-1', q: { kind: 'movie', tmdb: '9999', title: 'Not Here' } }, status: 404 },
  ];
  for (const a of asks) {
    const r = await routesWith(t, { connected: a.connected, down: a.down });
    try {
      const res = await r.app.inject({ method: (a.method ?? 'GET') as 'GET', url: a.url, ...(a.payload ? { payload: a.payload } : {}) });
      assert.equal(res.statusCode, a.status, `${a.url} ${res.body}`);
      assert.equal(await r.looksIn30s(), 0, `${a.method ?? 'GET'} ${a.url} (${a.status}) started looks`);
    } finally {
      await r.done();
    }
  }
});

test('the looks after a start do not keep CineHarbor from ending', () => {
  // Real timers: the process waits only for timers that hold it ("ref"). The minute look and the first look
  // are stopped by Core at SIGINT / SIGTERM; the burst must never be what keeps a stopping Core alive.
  const holding = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  const stop = history.startPlayLogger(() => null, new MemState() as never);
  try {
    const before = holding();
    history.lookSoon();
    assert.equal(holding(), before);
  } finally {
    stop();
  }
});

test('looks do not pile up behind a Plex that answers only at its 10 second limit, however often a viewing is started', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { at: 0 };
  let inFlight = 0;
  let most = 0;
  let looks = 0;
  const plex = {
    raw: (p: string) => {
      if (p !== '/status/sessions') throw new Error(`unexpected ${p}`);
      looks++;
      most = Math.max(most, ++inFlight);
      // Plex's own limit on a call (PlexClient): it fails after 10 s.
      return new Promise((_, reject) => setTimeout(() => (inFlight--, reject(new Error('timeout'))), 10_000));
    },
  };
  const stop = history.startPlayLogger(() => plex as never, new MemState() as never);
  try {
    // Started three times in the first ten seconds (two taps, two devices).
    history.lookSoon();
    await advance(t, 4_000, clock);
    history.lookSoon();
    await advance(t, 4_000, clock);
    history.lookSoon();
    await advance(t, 200_000, clock);
    // One burst look every 5 s, each waiting at most 10 s: two at once, three for the instant one reaches its
    // limit as the next starts; and the first or a minute look beside them. Never more, however many starts.
    assert.ok(most <= 4, `${most} looks waited at once`);
    // One burst: its look at 5 s, then 24 from the last start at 8 s (10 s … 125 s); the first look (20 s); the
    // minute looks (60, 120, 180 s).
    assert.equal(looks, 1 + 24 + 1 + 3);
    assert.equal(inFlight, 0);
  } finally {
    stop();
  }
});
