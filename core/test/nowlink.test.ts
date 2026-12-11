// The mini player's way to a title's page: each item of GET /api/tvs/now carries `href`, the film's page or the
// show's page at that episode, built by the same code that links a row of Recently watched (plex/history.ts), or
// null when the title is not in the engines' library or that cannot be told right now. Read every few seconds while
// something plays, so a title whose page is known costs no request. Plex and the engines are stand-ins; the titles
// are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-nowlink-'));
const { nowPlaying } = await import('../src/tv/remote.ts');
const { forgetLibrary, titleRemoved, titlePage } = await import('../src/plex/history.ts');
const { tvRoutes } = await import('../src/routes/tv.ts');

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}

// One player that is not an LG TV (so no TV is asked who it is), the same in every test: the player list is
// remembered for 15 s across tests.
const BOX = { id: 'BOX', name: 'Bedroom box', product: 'Plex HTPC' };

type Item = { type: 'movie' | 'episode'; title: string; grandparentTitle?: string; grandparentRatingKey?: string; parentIndex?: number; index?: number; duration: number };

/** Plex playing `key` on the box: the item's details, and the ids of each item (`guids`, null: Plex fails). */
function fakePlex(key: string, items: Record<string, Item>, guids: Record<string, string[] | null>) {
  const asked: string[] = [];
  const plex = {
    asked,
    players: async () => [BOX],
    raw: async (path: string) => {
      asked.push(path);
      if (path === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: key, viewOffset: 60_000, duration: 3_000_000, Player: { machineIdentifier: 'BOX', state: 'playing' } }] } };
      const ids = /^\/library\/metadata\/(\d+)\?includeGuids=1$/.exec(path);
      if (ids) {
        const g = guids[ids[1]];
        if (g === null) throw new Error('Plex did not answer');
        return { MediaContainer: { Metadata: [{ Guid: (g ?? []).map((id) => ({ id })) }] } };
      }
      const meta = /^\/library\/metadata\/(\d+)$/.exec(path);
      if (meta && items[meta[1]]) return { MediaContainer: { Metadata: [{ ratingKey: meta[1], ...items[meta[1]] }] } };
      if (/\/allLeaves$/.test(path)) return { MediaContainer: { Metadata: [] } };
      return { MediaContainer: {} };
    },
  };
  return plex;
}

/** The engines' library, counting what is asked; null: that engine does not answer. */
function fakeEngines(o: { movies?: unknown[] | null; shows?: unknown[] | null }) {
  const asked: string[] = [];
  const answer = (name: string, x: () => unknown[] | null | undefined) => async (p: string) => {
    asked.push(`${name} ${p}`);
    const v = x();
    if (v === null) throw new Error('The operation was aborted due to timeout');
    return v ?? [];
  };
  return { asked, lib: o, radarr: { get: answer('radarr', () => o.movies) }, sonarr: { get: answer('sonarr', () => o.shows) } };
}

test("the mini player's now answer carries the film's page, and the show's page at the episode that plays", async () => {
  forgetLibrary();
  const engines = fakeEngines({ movies: [{ id: 31, tmdbId: 9101 }], shows: [{ id: 12, tvdbId: 8101 }] });
  const film = fakePlex('7101', { '7101': { type: 'movie', title: 'The Copper Kettle', duration: 5_400_000 } }, { '7101': ['imdb://tt9910101', 'tmdb://9101'] });
  const [f] = await nowPlaying(film as never, new MemState() as never, undefined, engines as never);
  assert.equal(f.href, '/movies/31');
  const episode = fakePlex(
    '7202',
    { '7202': { type: 'episode', title: 'The Long Tide', grandparentTitle: 'Gull Island', grandparentRatingKey: '7200', parentIndex: 2, index: 5, duration: 2_700_000 } },
    { '7200': ['tvdb://8101'] },
  );
  const [e] = await nowPlaying(episode as never, new MemState() as never, undefined, engines as never);
  assert.equal(e.href, '/tv/12?season=2&episode=5');
  // The episode is found by its show's ids, never by its own.
  assert.ok(!episode.asked.includes('/library/metadata/7202?includeGuids=1'), episode.asked.join('\n'));
});

test("once a playing title's page is known, the next now read asks Plex and the engines nothing new for it", async () => {
  forgetLibrary();
  const engines = fakeEngines({ movies: [{ id: 32, tmdbId: 9102 }], shows: [] });
  const plex = fakePlex('7102', { '7102': { type: 'movie', title: 'Lantern Street', duration: 5_400_000 } }, { '7102': ['tmdb://9102'] });
  const state = new MemState();
  const first = await nowPlaying(plex as never, state as never, undefined, engines as never);
  assert.equal(first[0].href, '/movies/32');
  const plexAsked = plex.asked.length;
  const enginesAsked = engines.asked.length;
  const second = await nowPlaying(plex as never, state as never, undefined, engines as never);
  assert.equal(second[0].href, '/movies/32');
  // What a now read always asks (what plays now), and nothing more.
  assert.deepEqual(plex.asked.slice(plexAsked), ['/status/sessions']);
  assert.deepEqual(engines.asked.slice(enginesAsked), []);
});

test('a title not in the library, one Plex gives no ids for, and one whose engine does not answer are not linked', async () => {
  forgetLibrary();
  // Played from Plex only: the engines answer, and do not hold it.
  const engines = fakeEngines({ movies: [{ id: 33, tmdbId: 9103 }], shows: [] });
  const notIn = fakePlex('7104', { '7104': { type: 'movie', title: 'A Home Video', duration: 600_000 } }, { '7104': ['tmdb://5550001'] });
  assert.equal((await nowPlaying(notIn as never, new MemState() as never, undefined, engines as never))[0].href, null);
  // Plex gave no ids for it.
  const noIds = fakePlex('7105', { '7105': { type: 'movie', title: 'The Blank Page', duration: 600_000 } }, { '7105': [] });
  assert.equal((await nowPlaying(noIds as never, new MemState() as never, undefined, engines as never))[0].href, null);
  // The film engine does not answer: nothing says where the film is, so no link on a guess.
  forgetLibrary();
  const down = fakeEngines({ movies: null, shows: [] });
  const film = fakePlex('7106', { '7106': { type: 'movie', title: 'Paper Boats', duration: 600_000 } }, { '7106': ['tmdb://9103'] });
  const [f] = await nowPlaying(film as never, new MemState() as never, undefined, down as never);
  assert.equal(f.href, null);
  assert.equal(f.title, 'Paper Boats', 'the item itself is still there');
});

test('a title removed from the library while it plays is no longer linked at the next now read', async () => {
  forgetLibrary();
  const engines = fakeEngines({ movies: [{ id: 34, tmdbId: 9104 }], shows: [] });
  const plex = fakePlex('7107', { '7107': { type: 'movie', title: 'Salt and Cedar', duration: 5_400_000 } }, { '7107': ['tmdb://9104'] });
  const state = new MemState();
  assert.equal((await nowPlaying(plex as never, state as never, undefined, engines as never))[0].href, '/movies/34');
  engines.lib.movies = [];
  titleRemoved(state as never, { kind: 'movie', tmdbId: 9104, filesGone: false, folder: null });
  assert.equal((await nowPlaying(plex as never, state as never, undefined, engines as never))[0].href, null);
});

// With a limit of its own: a read that waits for the engine would otherwise hold the whole run.
test('the now answer does not wait for an engine that hangs, and reads that come meanwhile ask the engines once', { timeout: 15_000 }, async () => {
  forgetLibrary();
  let calls = 0;
  // The engines answer only when the test lets them (at its end), so no read is left hanging for the tests after it.
  let release!: () => void;
  const gate = new Promise<unknown[]>((r) => (release = () => r([])));
  const hang = { radarr: { get: () => (calls++, gate) }, sonarr: { get: () => (calls++, gate) } };
  const plex = fakePlex('7108', { '7108': { type: 'movie', title: 'Slow River', duration: 5_400_000 } }, { '7108': ['tmdb://9105'] });
  const state = new MemState();
  const started = Date.now();
  const [a] = await nowPlaying(plex as never, state as never, undefined, hang as never);
  const [b] = await nowPlaying(plex as never, state as never, undefined, hang as never);
  assert.ok(Date.now() - started < 10_000, `the two reads took ${Date.now() - started} ms`);
  assert.equal(a.href, null);
  assert.equal(b.href, null);
  assert.equal(calls, 2, 'one read of each engine for both now reads');
  release();
  await new Promise((r) => setTimeout(r, 10));
  forgetLibrary();
});

test('the commands of the mini player never ask the engines where a title is', async () => {
  forgetLibrary();
  const plex = fakePlex('7109', { '7109': { type: 'movie', title: 'Quiet Hours', duration: 5_400_000 } }, { '7109': ['tmdb://9106'] });
  const [x] = await nowPlaying(plex as never, new MemState() as never);
  assert.equal(x.href, null);
  assert.ok(!plex.asked.some((p) => p.includes('includeGuids')), plex.asked.join('\n'));
});

test("GET /api/tvs/now gives each item its page, asking the engines it was handed", async () => {
  forgetLibrary();
  const engines = fakeEngines({ movies: [{ id: 35, tmdbId: 9107 }], shows: [] });
  const items: Record<string, unknown> = {
    '/clients': { MediaContainer: { Server: [{ machineIdentifier: 'BOX', name: 'Bedroom box', product: 'Plex HTPC', protocolCapabilities: 'timeline,playback' }] } },
    '/status/sessions': { MediaContainer: { Metadata: [{ ratingKey: '7110', viewOffset: 60_000, duration: 3_000_000, Player: { machineIdentifier: 'BOX', state: 'playing' } }] } },
    '/library/metadata/7110': { MediaContainer: { Metadata: [{ ratingKey: '7110', type: 'movie', title: 'Fig Season', duration: 3_000_000 }] } },
    '/library/metadata/7110?includeGuids=1': { MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://9107' }] }] } },
  };
  // Plex is a stand-in answering by path: nothing leaves this machine.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    const body = items[u.pathname + u.search] ?? items[u.pathname] ?? { MediaContainer: {} };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const app = Fastify();
  try {
    await tvRoutes(app, { secrets: { get: () => ({ plexToken: 't' }) } as never, state: new MemState() as never, engines: () => engines as never });
    const r = await app.inject({ method: 'GET', url: '/api/tvs/now' });
    assert.equal(r.statusCode, 200);
    assert.deepEqual((r.json() as { title: string; href: string | null }[]).map((x) => [x.title, x.href]), [['Fig Season', '/movies/35']]);
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test('a now read that comes after a removal does not join the read of the engines that began before it: the removed title is not linked again', async () => {
  forgetLibrary();
  // The engine answers slowly, with the list as it was when it was asked.
  const lib: { movies: unknown[] } = { movies: [{ id: 20, tmdbId: 9120 }] };
  const slow = {
    radarr: {
      get: async () => {
        const snapshot = lib.movies;
        await new Promise((r) => setTimeout(r, 300));
        return snapshot;
      },
    },
    sonarr: { get: async () => [] },
  };
  const plex = fakePlex('7120', { '7120': { type: 'movie', title: 'Paper Lanterns', duration: 5_400_000 } }, { '7120': ['tmdb://9120'] });
  const state = new MemState();
  const first = nowPlaying(plex as never, state as never, undefined, slow as never);
  await new Promise((r) => setTimeout(r, 50));
  // Removed while that read is on its way (its files kept: only the link must go).
  lib.movies = [];
  titleRemoved(state as never, { kind: 'movie', tmdbId: 9120, filesGone: false, folder: null });
  const [second] = await nowPlaying(plex as never, state as never, undefined, slow as never);
  await first;
  assert.equal(second.href, null, 'the read that began before the removal still held the title');
});

test('after an engine did not answer, the link comes back half a minute later, not after five minutes', async () => {
  forgetLibrary();
  const e = fakeEngines({ movies: null, shows: [] });
  const plex = fakePlex('7130', { '7130': { type: 'movie', title: 'Made Up Low Water', duration: 5_400_000 } }, { '7130': ['tmdb://9130'] });
  const state = new MemState();
  const real = Date.now;
  try {
    assert.equal((await nowPlaying(plex as never, state as never, undefined, e as never))[0].href, null, 'the engine did not answer: no link on a guess');
    e.lib.movies = [{ id: 30, tmdbId: 9130 }];
    // Within the half minute the failed read is kept (a down engine is not asked every three seconds).
    Date.now = () => real() + 20_000;
    assert.equal((await nowPlaying(plex as never, state as never, undefined, e as never))[0].href, null);
    assert.equal(e.asked.filter((x) => x.startsWith('radarr')).length, 1, 'not asked again yet');
    Date.now = () => real() + 31_000;
    assert.equal((await nowPlaying(plex as never, state as never, undefined, e as never))[0].href, '/movies/30');
    assert.equal(e.asked.filter((x) => x.startsWith('radarr')).length, 2);
  } finally {
    Date.now = real;
    forgetLibrary();
  }
});

/** Plex giving the ids of every item, and engines that answer `movies` (and an empty shows list) at once. */
const idsOnly = (ids: string[]) => ({ raw: async () => ({ MediaContainer: { Metadata: [{ Guid: ids.map((id) => ({ id })) }] } }) });

test("while the engines are slow, the mini player's link is taken from a read of three minutes, never from one of twenty", async () => {
  forgetLibrary();
  const real = Date.now;
  const plex = idsOnly(['tmdb://9140']);
  const slow = { radarr: { get: () => new Promise((r) => setTimeout(() => r([]), 300)) }, sonarr: { get: () => new Promise((r) => setTimeout(() => r([]), 300)) } };
  const film = { kind: 'movie' as const, linkKey: '7140', episode: null };
  try {
    // A read in which the films engine answered and the shows engine did not: it is asked again after half a minute.
    const half = { radarr: { get: async () => [{ id: 40, tmdbId: 9140 }] }, sonarr: { get: async () => Promise.reject(new Error('The operation was aborted due to timeout')) } };
    assert.equal(await titlePage(plex as never, half as never, film, 50), '/movies/40');
    // Three minutes on the engines are slower than the wait: the read of three minutes still tells where the film is.
    Date.now = () => real() + 3 * 60_000;
    assert.equal(await titlePage(plex as never, slow as never, film, 50), '/movies/40', 'a read of three minutes was not used');
    await new Promise((r) => setTimeout(r, 350));
    forgetLibrary();
    // A good read, then twenty minutes on (the film may have been deleted in the engine itself meanwhile).
    Date.now = real;
    const good = { radarr: { get: async () => [{ id: 40, tmdbId: 9140 }] }, sonarr: { get: async () => [] } };
    assert.equal(await titlePage(plex as never, good as never, film, 50), '/movies/40');
    Date.now = () => real() + 20 * 60_000;
    assert.equal(await titlePage(plex as never, slow as never, film, 50), null, 'linked from a read of twenty minutes');
    await new Promise((r) => setTimeout(r, 350));
  } finally {
    Date.now = real;
    forgetLibrary();
  }
});

test("while Plex does not answer for a title's ids, the mini player's link answers within its two seconds, with no link", { timeout: 10_000 }, async () => {
  forgetLibrary();
  let release!: () => void;
  const hang = new Promise<unknown>((r) => (release = () => r({ MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://9150' }] }] } })));
  const plex = { raw: () => hang };
  const engines = { radarr: { get: async () => [{ id: 50, tmdbId: 9150 }] }, sonarr: { get: async () => [] } };
  const started = Date.now();
  const href = await titlePage(plex as never, engines as never, { kind: 'movie', linkKey: '7150', episode: null });
  const took = Date.now() - started;
  release();
  assert.equal(href, null);
  assert.ok(took >= 1_900 && took < 2_500, `the link answered after ${took} ms`);
  forgetLibrary();
});
