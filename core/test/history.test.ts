import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hideWatched, logPlaying, recentlyWatched } from '../src/plex/history.ts';

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}

const engines = {
  radarr: { get: async () => [{ id: 7, tmdbId: 222 }, { id: 8, tmdbId: 111 }] },
  sonarr: { get: async () => [{ id: 3, tvdbId: 333 }, { id: 9, tvdbId: 444 }] },
};

test('recently watched: finished, half-watched and just-opened titles, newest first, linked', async () => {
  const now = Date.now();
  let sessions: unknown[] = [{ type: 'movie', ratingKey: '30', title: 'Movie A', viewOffset: 60_000, duration: 6_000_000, Player: { title: 'Living room TV' }, thumb: '/library/metadata/30/thumb/1' }];
  const plex = {
    sections: async () => [{ key: '2', type: 'show' }],
    raw: async (p: string) => {
      if (p.startsWith('/library/sections/2/all'))
        return { MediaContainer: { Metadata: [{ type: 'episode', ratingKey: '41', grandparentRatingKey: '40', grandparentTitle: 'Show B', title: 'Episode 1', parentIndex: 24, index: 1, lastViewedAt: Math.floor(now / 1000) - 1800, viewOffset: 600_000, duration: 2_400_000 }, { type: 'episode', ratingKey: '42', lastViewedAt: 0 }] } };
      if (p.startsWith('/library/metadata/40')) return { MediaContainer: { Metadata: [{ Guid: [{ id: 'tvdb://444' }] }] } };
      if (p.startsWith('/status/sessions/history'))
        return { MediaContainer: { Metadata: [{ type: 'movie', ratingKey: '10', title: 'Movie D', viewedAt: Math.floor(now / 1000) - 7200, deviceID: 1, thumb: '/library/metadata/10/thumb/5' }] } };
      if (p.startsWith('/status/sessions')) return { MediaContainer: { Metadata: sessions } };
      if (p.startsWith('/hubs/continueWatching'))
        return { MediaContainer: { Metadata: [
          { type: 'episode', ratingKey: '21', grandparentRatingKey: '20', grandparentTitle: 'Show C', title: 'Episode 7', parentIndex: 4, index: 7, lastViewedAt: Math.floor(now / 1000) - 3600, viewOffset: 1_500_000, duration: 3_000_000, grandparentThumb: '/library/metadata/20/thumb/9' },
          { type: 'episode', ratingKey: '22', grandparentRatingKey: '20', grandparentTitle: 'Show C', parentIndex: 4, index: 8, lastViewedAt: 0 },
        ] } };
      if (p.startsWith('/devices')) return { MediaContainer: { Device: [{ id: 1, name: 'Phone' }] } };
      if (p.startsWith('/library/metadata/10')) return { MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://222' }] }] } };
      if (p.startsWith('/library/metadata/20')) return { MediaContainer: { Metadata: [{ Guid: [{ id: 'tvdb://333' }] }] } };
      if (p.startsWith('/library/metadata/30')) return { MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://111' }] }] } };
      throw new Error(p);
    },
  };
  const state = new MemState();
  assert.equal(await logPlaying(plex as never, state as never), 1);
  sessions = [];
  const r = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(r.map((x) => [x.title, x.episode, x.device, x.progress, x.finished, x.href]), [
    ['Movie A', null, 'Living room TV', 1, false, '/movies/8'],
    ['Show B', 'S24E01 · Episode 1', null, 25, false, '/tv/9?season=24&episode=1'],
    ['Show C', 'S04E07 · Episode 7', null, 50, false, '/tv/3?season=4&episode=7'],
    ['Movie D', null, 'Phone', 100, true, '/movies/7'],
  ]);
  // Where each was stopped, for the watch button's "Continue from": two minutes or more only (a play on a TV goes on
  // from it by the same rule); a finished one, or one opened for a minute, has none.
  assert.deepEqual(r.map((x) => [x.title, x.offsetMs]), [['Movie A', null], ['Show B', 600_000], ['Show C', 1_500_000], ['Movie D', null]]);
  hideWatched(state as never, '30');
  const after = await recentlyWatched(plex as never, engines as never, state as never);
  assert.equal(after.some((x) => x.title === 'Movie A'), false);
  hideWatched(state as never, null);
  assert.deepEqual(await recentlyWatched(plex as never, engines as never, state as never), []);
});

test('recently watched: titles deleted from the library (gone, or in Plex trash) leave the list and the log', async () => {
  const { HttpError } = await import('../src/engines/http.ts');
  const now = Math.floor(Date.now() / 1000);
  const plex = {
    sections: async () => [],
    raw: async (p: string) => {
      if (p.startsWith('/status/sessions/history'))
        return { MediaContainer: { Metadata: [
          { type: 'movie', ratingKey: '50', title: 'Kept', viewedAt: now - 60 },
          { type: 'movie', ratingKey: '51', title: 'Deleted', viewedAt: now - 120 },
          { type: 'movie', ratingKey: '52', title: 'In trash', viewedAt: now - 180 },
        ] } };
      if (p.startsWith('/library/metadata/50')) return { MediaContainer: { Metadata: [{ Guid: [] }] } };
      if (p.startsWith('/library/metadata/51')) throw new HttpError(404, 'Not Found', p);
      if (p.startsWith('/library/metadata/52')) return { MediaContainer: { Metadata: [{ deletedAt: now }] } };
      return { MediaContainer: {} };
    },
  };
  const state = new MemState();
  state.set('watch.log', [{ key: '51', kind: 'movie', title: 'Deleted', episode: null, device: 'Pixel', thumb: null, at: Date.now() - 100_000, progress: 16 }]);
  const r = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(r.map((x) => x.title), ['Kept']);
  assert.deepEqual(state.get('watch.log'), []);
});

// ---- A title removed through CineHarbor leaves the list at once ----
// Plex does not know of a removal until its own next scan of that folder, and a title seen present is not asked
// about again for ten minutes: the removal itself tells the list (a record in `watch.removed`).

type Row = { type: string; ratingKey: string; title?: string; grandparentRatingKey?: string; grandparentTitle?: string; parentIndex?: number; index?: number; viewedAt: number };
/** Plex with its own history `rows`, the ids of each item, and items whose ids Plex does not give right now. */
function fakePlex(rows: () => Row[], ids: Record<string, string[]>, noAnswer = new Set<string>()) {
  return {
    sections: async () => [],
    raw: async (p: string) => {
      if (p.startsWith('/status/sessions/history')) return { MediaContainer: { Metadata: rows() } };
      const m = /^\/library\/metadata\/(\d+)(\?includeGuids=1)?$/.exec(p);
      if (m?.[2]) {
        if (noAnswer.has(m[1])) throw new Error('The operation was aborted due to timeout');
        return { MediaContainer: { Metadata: [{ Guid: (ids[m[1]] ?? []).map((id) => ({ id })) }] } };
      }
      // Plex still has every item: it has not scanned the folder since the removal.
      if (m) return { MediaContainer: { Metadata: [{}] } };
      return { MediaContainer: {} };
    },
  };
}
/** The engines' library: a list of films and shows, or an engine that does not answer (null). */
function lib(o: { movies?: unknown[] | null; shows?: unknown[] | null }) {
  const answer = (x: unknown[] | null | undefined) => async () => {
    if (x === null) throw new Error('The operation was aborted due to timeout');
    return x ?? [];
  };
  return { radarr: { get: answer(o.movies) }, sonarr: { get: answer(o.shows) } };
}
const secs = (ms: number) => Math.floor(ms / 1000);

test('a film removed with its files leaves Recently watched at once, although Plex still lists it, and leaves the play log', async () => {
  const { forgetLibrary, titleRemoved } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(() => [{ type: 'movie', ratingKey: '901', title: 'Harbor Lights', viewedAt: secs(now - 60_000) }], { '901': ['imdb://tt9900901', 'tmdb://9001'] });
  const state = new MemState();
  state.set('watch.log', [{ key: '901', kind: 'movie', title: 'Harbor Lights', episode: null, device: 'Phone', thumb: null, at: now - 60_000, progress: 18 }]);
  const library = { movies: [{ id: 31, tmdbId: 9001, imdbId: 'tt9900901' }] as unknown[] };
  const engines = { radarr: { get: async () => library.movies }, sonarr: { get: async () => [] } };
  // Read once: the film is there, and is remembered as present in Plex for ten minutes.
  const before = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(before.map((x) => [x.title, x.href]), [['Harbor Lights', '/movies/31']]);
  // Removed with its files: the engine let go of it, Plex has not noticed.
  library.movies = [];
  titleRemoved(state as never, { kind: 'movie', tmdbId: 9001, imdbId: 'tt9900901', filesGone: true, folder: null });
  const after = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(after.map((x) => x.title), [], 'the removed film is still the first row');
  assert.deepEqual(state.get('watch.log'), [], 'its play is still in the log');
});

test('an episode of a removed show leaves the list; an episode of another show stays', async () => {
  const { forgetLibrary, titleRemoved } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(
    () => [
      { type: 'episode', ratingKey: '711', grandparentRatingKey: '710', grandparentTitle: 'Salt Meadow', title: 'One', parentIndex: 1, index: 1, viewedAt: secs(now - 60_000) },
      { type: 'episode', ratingKey: '721', grandparentRatingKey: '720', grandparentTitle: 'Copper Lane', title: 'Two', parentIndex: 2, index: 3, viewedAt: secs(now - 120_000) },
    ],
    { '710': ['tvdb://7001'], '720': ['tvdb://7002'] },
  );
  const state = new MemState();
  const library = { shows: [{ id: 1, tvdbId: 7001 }, { id: 2, tvdbId: 7002 }] as unknown[] };
  const engines = { radarr: { get: async () => [] }, sonarr: { get: async () => library.shows } };
  assert.equal((await recentlyWatched(plex as never, engines as never, state as never)).length, 2);
  library.shows = [{ id: 2, tvdbId: 7002 }];
  titleRemoved(state as never, { kind: 'tv', tvdbId: 7001, filesGone: true, folder: null });
  const after = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(after.map((x) => [x.title, x.href]), [['Copper Lane', '/tv/2?season=2&episode=3']]);
});

test('a title removed with its files kept stays in the list, and its row no longer links to a page that is gone', async () => {
  const { forgetLibrary, titleRemoved } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(() => [{ type: 'movie', ratingKey: '931', title: 'Paper Kites', viewedAt: secs(now - 60_000) }], { '931': ['tmdb://9301'] });
  const state = new MemState();
  const library = { movies: [{ id: 33, tmdbId: 9301 }] as unknown[] };
  const engines = { radarr: { get: async () => library.movies }, sonarr: { get: async () => [] } };
  assert.deepEqual((await recentlyWatched(plex as never, engines as never, state as never)).map((x) => x.href), ['/movies/33']);
  library.movies = [];
  titleRemoved(state as never, { kind: 'movie', tmdbId: 9301, filesGone: false, folder: null });
  const after = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(after.map((x) => [x.title, x.href]), [['Paper Kites', null]], 'kept files still play in Plex: the row stays, but its page is gone');
  assert.equal(state.get('watch.removed'), null, 'files kept: nothing is written down');
});

test('a title added again and played after its removal shows; its plays from before the removal do not', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  // Plex gives the title added again a new item: the old item's play is from before the removal.
  const plex = fakePlex(
    () => [
      { type: 'movie', ratingKey: '942', title: 'Lantern Bay', viewedAt: secs(now - 60_000) },
      { type: 'movie', ratingKey: '941', title: 'Lantern Bay (old)', viewedAt: secs(now - 3_600_000) },
    ],
    { '941': ['tmdb://9401'], '942': ['tmdb://9401'] },
  );
  const state = new MemState();
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9401'], at: now - 600_000 }]);
  const r = await recentlyWatched(plex as never, lib({ movies: [{ id: 44, tmdbId: 9401 }] }) as never, state as never);
  assert.deepEqual(r.map((x) => [x.title, x.href]), [['Lantern Bay', '/movies/44']]);
});

test('a title removed while its player was still open does not come back with the plays logged after the removal', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(() => [], { '951': ['tmdb://9501'] });
  const state = new MemState();
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9501'], at: now - 120_000 }]);
  // The minute look goes on logging the paused session, with a time after the removal.
  const logged = () => state.set('watch.log', [{ key: '951', kind: 'movie', title: 'Quiet Pier', episode: null, device: 'TV', thumb: null, at: Date.now(), progress: 18 }]);
  logged();
  // The engine answers its list (another film), without this one.
  const others = { movies: [{ id: 1, tmdbId: 9509 }] };
  const r = await recentlyWatched(plex as never, lib(others) as never, state as never);
  assert.deepEqual(r.map((x) => x.title), [], 'the paused player brought the removed film back');
  // Left out of the answer only: the play stays in the log, and shows once the film is listed again.
  assert.deepEqual(state.get<{ key: string }[]>('watch.log')!.map((x) => x.key), ['951']);
  // The engine does not answer at this read: nothing says the film is not in the library, so only the time
  // decides, and a play after the removal shows (the next read with an answer takes it out again).
  logged();
  forgetLibrary();
  const silent = await recentlyWatched(plex as never, lib({ movies: null }) as never, state as never);
  assert.deepEqual(silent.map((x) => [x.title, x.href]), [['Quiet Pier', null]]);
  forgetLibrary();
  assert.deepEqual((await recentlyWatched(plex as never, lib(others) as never, state as never)).map((x) => x.title), []);
});

test('a row whose ids Plex does not give right now stays, and leaves at the next read that has them', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const noAnswer = new Set(['961']);
  const plex = fakePlex(() => [{ type: 'movie', ratingKey: '961', title: 'Velvet Dunes', viewedAt: secs(now - 3_600_000) }], { '961': ['tmdb://9601'] }, noAnswer);
  const state = new MemState();
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9601'], at: now - 60_000 }]);
  const first = await recentlyWatched(plex as never, lib({ movies: [] }) as never, state as never);
  assert.deepEqual(first.map((x) => x.title), ['Velvet Dunes'], 'a Plex that did not answer has told nothing');
  noAnswer.clear();
  assert.deepEqual((await recentlyWatched(plex as never, lib({ movies: [] }) as never, state as never)).map((x) => x.title), []);
});

test('a removal record matches only a title of its own kind: a show with a removed film\'s number stays', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(
    () => [{ type: 'episode', ratingKey: '971', grandparentRatingKey: '970', grandparentTitle: 'Iron Orchard', title: 'Pilot', parentIndex: 1, index: 1, viewedAt: secs(now - 3_600_000) }],
    { '970': ['tmdb://9701'] },
  );
  const state = new MemState();
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9701'], at: now - 60_000 }]);
  const r = await recentlyWatched(plex as never, lib({ shows: [] }) as never, state as never);
  assert.deepEqual(r.map((x) => x.title), ['Iron Orchard']);
});

test('removal records: every id of the title, newest first, at most 200, none older than 90 days, none for a title with no id', async () => {
  const { titleRemoved } = await import('../src/plex/history.ts');
  const state = new MemState();
  const now = Date.now();
  const old = { kind: 'movie', ids: ['tmdb://1'], at: now - 91 * 86_400_000 };
  state.set('watch.removed', [...Array.from({ length: 210 }, (_, i) => ({ kind: 'movie', ids: [`tmdb://${100 + i}`], at: now - i * 1000 })), old]);
  titleRemoved(state as never, { kind: 'tv', tvdbId: 81, tmdbId: 82, imdbId: 'tt0000083', filesGone: true, folder: null });
  const list = state.get<{ kind: string; ids: string[]; at: number }[]>('watch.removed')!;
  assert.equal(list.length, 200);
  assert.deepEqual([list[0].kind, list[0].ids], ['tv', ['tvdb://81', 'tmdb://82', 'imdb://tt0000083']]);
  assert.ok(!list.some((r) => r.at < now - 90 * 86_400_000), 'a record over 90 days old is kept');
  titleRemoved(state as never, { kind: 'movie', tmdbId: 0, filesGone: true, folder: null });
  assert.equal(state.get<unknown[]>('watch.removed')!.length, 200);
  assert.deepEqual(state.get<{ ids: string[] }[]>('watch.removed')![0].ids, ['tvdb://81', 'tmdb://82', 'imdb://tt0000083'], 'a title with no id wrote a record');
  const film = new MemState();
  titleRemoved(film as never, { kind: 'movie', tmdbId: 91, imdbId: 'tt0000092', filesGone: true, folder: null });
  assert.deepEqual(film.get<{ ids: string[] }[]>('watch.removed')![0].ids, ['tmdb://91', 'imdb://tt0000092']);
});

test('the report says how many removal records are kept and when the newest was written, never a title or an id', async () => {
  const { removedSummary } = await import('../src/plex/history.ts');
  const state = new MemState();
  assert.match(removedSummary(state as never), /^Removed through CineHarbor: none$/);
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9001'], at: Date.parse('2026-11-12T08:40:00Z') }, { kind: 'tv', ids: ['tvdb://7'], at: Date.parse('2026-11-10T08:00:00Z') }]);
  const line = removedSummary(state as never);
  assert.equal(line, 'Removed through CineHarbor: 2 record(s), the newest 2026-11-12 08:40 (these titles leave the list)');
});

test('with no removal record, a list read asks Plex nothing it did not ask before', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const asked: string[] = [];
  const now = Date.now();
  const base = fakePlex(() => [{ type: 'movie', ratingKey: '981', title: 'Glass Fern', viewedAt: secs(now - 60_000) }], { '981': ['tmdb://9801'] });
  const plex = { sections: base.sections, raw: async (p: string) => (asked.push(p.split('?')[0]), base.raw(p)) };
  await recentlyWatched(plex as never, lib({ movies: [{ id: 1, tmdbId: 9801 }] }) as never, new MemState() as never);
  assert.deepEqual(asked.filter((p) => p.startsWith('/library/metadata/')).sort(), ['/library/metadata/981', '/library/metadata/981']);
});

test("a list read that began before a removal does not bring the removed title's page link back for five minutes", async () => {
  const { titleRemoved: removed, forgetLibrary: forget } = await import('../src/plex/history.ts');
  forget();
  const now = Date.now();
  const plex = {
    sections: async () => [],
    raw: async (p: string) => {
      if (p.startsWith('/status/sessions/history')) return { MediaContainer: { Metadata: [{ type: 'movie', ratingKey: '1801', title: 'Slow Read', viewedAt: Math.floor((now - 60_000) / 1000) }] } };
      if (p.startsWith('/library/metadata/1801?includeGuids=1')) return { MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://18001' }] }] } };
      if (p.startsWith('/library/metadata/1801')) return { MediaContainer: { Metadata: [{}] } };
      return { MediaContainer: {} };
    },
  };
  const state = new MemState();
  // The engine's list is read slowly: the first read is still out when the title is removed (its files kept).
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let movies: unknown[] = [{ id: 18, tmdbId: 18001 }];
  let reads = 0;
  const slow = {
    radarr: {
      get: async () => {
        reads++;
        const snapshot = movies;
        if (reads === 1) await gate;
        return snapshot;
      },
    },
    sonarr: { get: async () => [] },
  };
  const first = recentlyWatched(plex as never, slow as never, state as never);
  await new Promise((r) => setTimeout(r, 10));
  movies = [];
  removed(state as never, { kind: 'movie', tmdbId: 18001, filesGone: false, folder: null });
  release();
  await first;
  // The read that came back with the old list must not be kept: the next list knows the title is gone.
  const after = await recentlyWatched(plex as never, slow as never, state as never);
  assert.deepEqual(after.map((x) => [x.title, x.href]), [['Slow Read', null]]);
});

// ---- An engine that hangs, an empty answer, a removal that keeps the files (the gate of 0.9.238) ----

test('while an engine hangs, Recently watched waits for it once, not at every look; links come back when it answers', async (t) => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  // Loaded before the clock is mocked: the list loads it on its first read.
  await import('../src/tv/tvs.ts');
  forgetLibrary();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const t0 = Date.now();
  const plex = fakePlex(() => [{ type: 'movie', ratingKey: '1941', title: 'Made Up Harbor', viewedAt: secs(t0 - 60_000) }], { '1941': ['tmdb://94101'] });
  const state = new MemState();
  // The films engine takes the connection and never answers: each read ends at its own limit.
  let answering = false;
  let asked = 0;
  const engines = {
    radarr: {
      get: (_p: string, ms = 30_000) => {
        asked++;
        if (answering) return Promise.resolve([{ id: 41, tmdbId: 94101 }]);
        return new Promise((_, no) => setTimeout(() => no(new Error('The operation was aborted due to timeout')), ms));
      },
    },
    sonarr: { get: async () => [] },
  };
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  /** Waits for a look on the mocked clock, a second at a time; says how long it took. */
  const look = async () => {
    const start = Date.now();
    let rows: Awaited<ReturnType<typeof recentlyWatched>> | null = null;
    const p = recentlyWatched(plex as never, engines as never, state as never).then((r) => (rows = r));
    for (let i = 0; i < 200 && !rows; i++) {
      await flush();
      if (!rows) t.mock.timers.tick(1_000);
    }
    await p;
    return { rows: rows!, waited: Date.now() - start };
  };
  const pass = async (ms: number) => {
    for (let i = 0; i < ms / 1_000; i++) {
      t.mock.timers.tick(1_000);
      await flush();
    }
  };
  try {
    const waits: string[] = [];
    // Opened every 100 seconds for twenty minutes.
    for (let i = 0; i < 12; i++) {
      const r = await look();
      waits.push(r.waited >= 30_000 ? 'W' : '.');
      assert.deepEqual(r.rows.map((x) => [x.title, x.href]), [['Made Up Harbor', null]], 'the row comes, with no link while the engine does not answer');
      await pass(100_000 - r.waited);
    }
    assert.equal(waits.join(' '), 'W . . . . . . . . . . .', 'a look waited for the engine that hangs');
    assert.ok(asked <= 12, `the engine was asked ${asked} times in 12 looks`);
    // The engine answers again: the first look starts the read, the second has the link.
    answering = true;
    const first = await look();
    assert.ok(first.waited < 1_000, `the first look after the engine answered waited ${first.waited} ms`);
    await pass(100_000);
    const second = await look();
    assert.deepEqual(second.rows.map((x) => [x.title, x.href]), [['Made Up Harbor', '/movies/41']], 'the link is not back by the second look');
  } finally {
    t.mock.timers.reset();
    forgetLibrary();
  }
});

test('an engine that answers an empty list takes nothing out of Recently watched; the row and its log entry are there when it answers its real list', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(() => [], { '1951': ['tmdb://95101'] });
  const state = new MemState();
  // Removed with its files a week ago, added back since, and played an hour ago (known only from our log).
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://95101'], at: now - 7 * 86_400_000 }]);
  const entry = { key: '1951', kind: 'movie', title: 'Made Up Return', episode: null, device: 'TV', thumb: null, at: now - 3_600_000, progress: 40 };
  state.set('watch.log', [entry]);
  // The engine starting up (or a list cut short) answers [] for one read: that tells nothing.
  const empty = await recentlyWatched(plex as never, lib({ movies: [] }) as never, state as never);
  assert.deepEqual(empty.map((x) => [x.title, x.href]), [['Made Up Return', null]], 'an empty answer was read as "not in the library"');
  assert.deepEqual(state.get('watch.log'), [entry], 'the play was deleted from the log');
  forgetLibrary();
  const real = await recentlyWatched(plex as never, lib({ movies: [{ id: 51, tmdbId: 95101 }] }) as never, state as never);
  assert.deepEqual(real.map((x) => [x.title, x.href]), [['Made Up Return', '/movies/51']]);
  assert.deepEqual(state.get('watch.log'), [entry]);
});

test('a row left out because its title is not in the library stays in the play log, and shows again once the engine lists the title', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(() => [], { '1961': ['tmdb://96101'] });
  const state = new MemState();
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://96101'], at: now - 7 * 86_400_000 }]);
  const entry = { key: '1961', kind: 'movie', title: 'Made Up Comeback', episode: null, device: 'TV', thumb: null, at: now - 3_600_000, progress: 40 };
  state.set('watch.log', [entry]);
  // The engine answers its list, and the title is not in it: the row is left out of this answer only.
  const out = await recentlyWatched(plex as never, lib({ movies: [{ id: 2, tmdbId: 96102 }] }) as never, state as never);
  assert.deepEqual(out.map((x) => x.title), []);
  assert.deepEqual(state.get('watch.log'), [entry], 'a row the library hid was deleted from the log for good');
  forgetLibrary();
  const back = await recentlyWatched(plex as never, lib({ movies: [{ id: 2, tmdbId: 96102 }, { id: 61, tmdbId: 96101 }] }) as never, state as never);
  assert.deepEqual(back.map((x) => [x.title, x.href]), [['Made Up Comeback', '/movies/61']]);
});

test('a title removed again with its files kept ends its older removal record: the row of its newer play stays', async () => {
  const { forgetLibrary, titleRemoved } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(() => [{ type: 'movie', ratingKey: '1971', title: 'Made Up Twice', viewedAt: secs(now - 3_600_000) }], { '1971': ['tmdb://97101'] });
  const state = new MemState();
  const other = { kind: 'movie', ids: ['tmdb://97109'], at: now - 86_400_000 };
  const show = { kind: 'tv', ids: ['tmdb://97101'], at: now - 86_400_000 };
  state.set('watch.removed', [{ kind: 'movie', ids: ['imdb://tt9097101', 'tmdb://97101'], at: now - 10 * 86_400_000 }, other, show]);
  const library = { movies: [{ id: 71, tmdbId: 97101 }, { id: 2, tmdbId: 97102 }] as unknown[] };
  const engines = { radarr: { get: async () => library.movies }, sonarr: { get: async () => [] } };
  assert.deepEqual((await recentlyWatched(plex as never, engines as never, state as never)).map((x) => x.title), ['Made Up Twice']);
  // Removed again, its files kept: Plex still plays them, and the old record no longer says what is true.
  library.movies = [{ id: 2, tmdbId: 97102 }];
  titleRemoved(state as never, { kind: 'movie', tmdbId: 97101, filesGone: false, folder: null });
  const after = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(after.map((x) => [x.title, x.href]), [['Made Up Twice', null]], 'files kept, yet the row left (an old record matched)');
  assert.deepEqual(state.get('watch.removed'), [other, show], "only that title's records of its own kind end");
});

test('a removal record 91 days old is dropped at the next write, however few records there are', async () => {
  const { titleRemoved } = await import('../src/plex/history.ts');
  const state = new MemState();
  const now = Date.now();
  const recent = { kind: 'movie', ids: ['tmdb://98102'], at: now - 86_400_000 };
  state.set('watch.removed', [recent, { kind: 'movie', ids: ['tmdb://98101'], at: now - 91 * 86_400_000 }]);
  titleRemoved(state as never, { kind: 'movie', tmdbId: 98103, filesGone: true, folder: null });
  const list = state.get<{ ids: string[] }[]>('watch.removed')!;
  assert.deepEqual(list.map((r) => r.ids), [['tmdb://98103'], ['tmdb://98102']]);
});

test('a shows engine that does not answer leaves alone an episode of a show removed and added back, and its link comes back once the engine answers', async () => {
  const { forgetLibrary } = await import('../src/plex/history.ts');
  forgetLibrary();
  const now = Date.now();
  const plex = fakePlex(
    () => [{ type: 'episode', ratingKey: '1991', grandparentRatingKey: '1990', grandparentTitle: 'Made Up Coast', title: 'Two', parentIndex: 1, index: 2, viewedAt: secs(now - 3_600_000) }],
    { '1990': ['tvdb://99100'] },
  );
  const state = new MemState();
  state.set('watch.removed', [{ kind: 'tv', ids: ['tvdb://99100'], at: now - 7 * 86_400_000 }]);
  const library: { shows: unknown[] | null } = { shows: null };
  const engines = {
    radarr: { get: async () => [{ id: 1, tmdbId: 99001 }] },
    sonarr: {
      get: async () => {
        if (!library.shows) throw new Error('The operation was aborted due to timeout');
        return library.shows;
      },
    },
  };
  const silent = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual(silent.map((x) => [x.title, x.href]), [['Made Up Coast', null]], 'a shows engine that did not answer took the episode out');
  library.shows = [{ id: 9, tvdbId: 99100 }];
  const real = Date.now;
  try {
    // Half a minute on, the engine answers: by the second look the episode is linked again.
    Date.now = () => real() + 31_000;
    await recentlyWatched(plex as never, engines as never, state as never);
    await new Promise((r) => setTimeout(r, 0));
    const again = await recentlyWatched(plex as never, engines as never, state as never);
    assert.deepEqual(again.map((x) => [x.title, x.href]), [['Made Up Coast', '/tv/9?season=1&episode=2']], 'a shows engine that did not answer was kept as an empty library');
  } finally {
    Date.now = real;
    forgetLibrary();
  }
});

test('a list read while Plex answered nothing says so, so an empty list is never taken for "nothing watched"', async () => {
  const silent = { sections: async () => Promise.reject(new Error('no answer')), raw: async () => Promise.reject(Object.assign(new Error('late'), { name: 'TimeoutError' })) };
  const heard = { plex: true };
  assert.deepEqual(await recentlyWatched(silent as never, engines as never, new MemState() as never, 60, heard), []);
  assert.equal(heard.plex, false);
  const answering = { sections: async () => [], raw: async (p: string) => (p.startsWith('/status/sessions/history') ? { MediaContainer: {} } : Promise.reject(new Error(p))) };
  const again = { plex: false };
  assert.deepEqual(await recentlyWatched(answering as never, engines as never, new MemState() as never, 60, again), []);
  assert.equal(again.plex, true, 'an empty history Plex gave is a real answer');
});

// ---- What the watch button offers, and the name of the device (0.9.318) ----
// The owner's screenshots: a title "Watched to the end" offered "Continue from 6:59" (Plex kept a position after the
// scrobble); a title at "41% watched" offered only "Watch" (the play log, newer than Plex's own look, carried no
// position and stood over Plex's); the device line said "LG 00XX000AA" and "CineHarbor (Google Cast)".

/** Plex with its history, "continue watching", one library's last viewed, its devices and what plays now. */
function plexOf(o: { history?: unknown[]; cw?: unknown[]; lastViewed?: unknown[]; devices?: unknown[]; sessions?: unknown[] }) {
  return {
    sections: async () => [{ key: '5', type: 'movie' }],
    raw: async (p: string) => {
      if (p.startsWith('/library/sections/5/all')) return { MediaContainer: { Metadata: o.lastViewed ?? [] } };
      if (p.startsWith('/status/sessions/history')) return { MediaContainer: { Metadata: o.history ?? [] } };
      if (p.startsWith('/status/sessions')) return { MediaContainer: { Metadata: o.sessions ?? [] } };
      if (p.startsWith('/hubs/continueWatching')) return { MediaContainer: { Metadata: o.cw ?? [] } };
      if (p.startsWith('/devices')) return { MediaContainer: { Device: o.devices ?? [] } };
      if (p.startsWith('/library/metadata/')) return { MediaContainer: { Metadata: [{ Guid: [] }] } };
      throw new Error(p);
    },
  };
}
const MIN = 60_000;

test('a film watched to the end offers to watch it from the start, though Plex kept a position just after the end', async () => {
  const end = secs(Date.now()) - 3600;
  const film = { type: 'movie', ratingKey: '60', title: 'Made-Up Film', duration: 100 * MIN };
  const plex = plexOf({
    history: [{ ...film, viewedAt: end }],
    // Plex's look at the film half a minute after the scrobble still holds a position near the start.
    lastViewed: [{ ...film, lastViewedAt: end + 30, viewOffset: 6 * MIN + 59_000, viewCount: 1 }],
    cw: [{ ...film, lastViewedAt: end + 30, viewOffset: 6 * MIN + 59_000 }],
  });
  const [r] = await recentlyWatched(plex as never, engines as never, new MemState() as never);
  assert.deepEqual([r.finished, r.progress, r.offsetMs], [true, 100, null]);
});

test('a film watched to the end and opened again later offers to go on from where the new viewing stopped', async () => {
  const end = secs(Date.now()) - 3 * 3600;
  const film = { type: 'movie', ratingKey: '61', title: 'Made-Up Film Again', duration: 100 * MIN };
  const plex = plexOf({
    history: [{ ...film, viewedAt: end }],
    // Opened again an hour later and stopped at 20 minutes: in progress again.
    lastViewed: [{ ...film, lastViewedAt: end + 3600, viewOffset: 20 * MIN, viewCount: 1 }],
  });
  const [r] = await recentlyWatched(plex as never, engines as never, new MemState() as never);
  assert.deepEqual([r.finished, r.progress, r.offsetMs], [false, 20, 20 * MIN]);
});

test('a half-watched episode still in the play log offers to go on from where Plex says it stopped', async () => {
  const now = Date.now();
  const ep = { type: 'episode', ratingKey: '71', grandparentRatingKey: '70', grandparentTitle: 'Made-Up Show', title: 'Made-Up Episode', parentIndex: 1, index: 3, duration: 50 * MIN };
  const plex = plexOf({ cw: [{ ...ep, lastViewedAt: secs(now) - 300, viewOffset: 20 * MIN + 30_000 }] });
  const state = new MemState();
  // The play log's last look is newer than Plex's own, and says only the percentage.
  state.set('watch.log', [{ key: '71', showKey: '70', kind: 'episode', title: 'Made-Up Show', episode: 'S01E03 · Made-Up Episode', device: 'Made-Up Phone', thumb: null, at: now - 60_000, progress: 41 }]);
  const [r] = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual([r.finished, r.progress, r.offsetMs], [false, 41, 20 * MIN + 30_000]);
});

test('a half-watched film seen only by the play log offers to go on from where it was last seen playing', async () => {
  const film = { type: 'movie', ratingKey: '62', title: 'Made-Up Film Logged', duration: 100 * MIN };
  const state = new MemState();
  await logPlaying(plexOf({ sessions: [{ ...film, viewOffset: 41 * MIN, Player: { title: 'Made-Up Phone', machineIdentifier: 'phone-1' } }] }) as never, state as never);
  const [r] = await recentlyWatched(plexOf({}) as never, engines as never, state as never);
  assert.deepEqual([r.finished, r.progress, r.offsetMs, r.device], [false, 41, 41 * MIN, 'Made-Up Phone']);
});

test('the device line names a TV, a Google Cast play and a renamed player as CineHarbor knows them, found by the player id Plex gives', async () => {
  const { deviceList } = await import('../src/tv/devices.ts');
  const { appleTvPairing } = await import('../src/tv/appletv/pairing.ts');
  deviceList.instance = { castTvs: () => [{ key: '0123456789ab', name: 'Made-Up Kitchen TV', model: null, form: 'tv' }] } as never;
  appleTvPairing.instance = { list: () => ({ boxes: [{ id: 'box-1', name: 'Made-Up Study' }] }) } as never;
  try {
    const at = secs(Date.now()) - 600;
    const film = (n: number, deviceID: number) => ({ type: 'movie', ratingKey: String(80 + n), title: `Made-Up Film ${n}`, viewedAt: at - n * 60, deviceID });
    const plex = plexOf({
      history: [film(1, 1), film(2, 2), film(3, 3), film(4, 4), film(5, 5), film(6, 6), film(7, 7)],
      devices: [
        // Plex names an LG TV's player by its model number.
        { id: 1, name: 'LG 00XX000AA', clientIdentifier: 'lg-player-1' },
        // CineHarbor's own reports of a Google Cast play, an AirPlay play, and a TV it follows itself.
        { id: 2, name: 'CineHarbor (Google Cast)', clientIdentifier: 'cineharbor-cast-0123456789ab' },
        { id: 3, name: 'CineHarbor (Apple TV)', clientIdentifier: 'cineharbor-airplay-box-1' },
        { id: 4, name: 'CineHarbor (TV)', clientIdentifier: 'cineharbor-tv-lg-player-2' },
        // A player the owner renamed in the TVs card, the phone, and a player nobody knows.
        { id: 5, name: 'Apple TV', clientIdentifier: 'atv-player-1' },
        { id: 6, name: 'Made-Up Phone', clientIdentifier: 'phone-1' },
        { id: 7, name: 'Made-Up Laptop', clientIdentifier: 'laptop-1' },
      ],
    });
    const state = new MemState();
    state.set('tvs', [
      { id: 'tv1', ip: '192.0.2.10', friendlyName: '[LG] Made-Up Den TV', model: '00XX000AA', playerId: 'lg-player-1' },
      { id: 'tv2', ip: '192.0.2.11', friendlyName: '[LG] Made-Up Hall TV', name: 'Made-Up Hall', playerId: 'lg-player-2' },
    ]);
    state.set('tv.playerNames', { 'atv-player-1': 'Made-Up Lounge' });
    const r = await recentlyWatched(plex as never, engines as never, state as never);
    assert.deepEqual(r.map((x) => x.device), ['Made-Up Den TV', 'Made-Up Kitchen TV · Google Cast', 'Made-Up Study · AirPlay', 'Made-Up Hall', 'Made-Up Lounge', 'Made-Up Phone', 'Made-Up Laptop']);
  } finally {
    deviceList.instance = null;
    appleTvPairing.instance = null;
  }
});

test('the play log names the TV by the player that played, and what plays now says the TV the same way', async () => {
  const film = { type: 'movie', ratingKey: '90', title: 'Made-Up Film Now', duration: 100 * MIN };
  const sessions = [{ ...film, viewOffset: 10 * MIN, Player: { title: 'LG 00XX000AA', machineIdentifier: 'lg-player-1' } }];
  const state = new MemState();
  state.set('tvs', [{ id: 'tv1', ip: '192.0.2.10', friendlyName: '[LG] Made-Up Den TV', model: '00XX000AA', playerId: 'lg-player-1' }]);
  await logPlaying(plexOf({ sessions }) as never, state as never);
  const [r] = await recentlyWatched(plexOf({ sessions }) as never, engines as never, state as never);
  assert.deepEqual([r.device, r.playingOn], ['Made-Up Den TV', 'Made-Up Den TV']);
});

// ---- 0.9.319: cards whose play was logged before the player id was kept ----
// The owner's Mac on 0.9.318: a card at 41% still said "LG OLED00XX0AA.ABCDEFG". Plex's history lists only plays to
// the end, and its "continue watching" and library lists carry no device, so the card's device came from the play
// log, whose entry was written by 0.9.317 with Plex's name for the player and no id. The TV's records say only
// "LG Smart TV" for their model, so the name is found through Plex's own device list instead.

const OLD_LOG_EP = { type: 'episode', ratingKey: '171', grandparentRatingKey: '170', grandparentTitle: 'Made-Up Show', title: 'Made-Up Episode', parentIndex: 1, index: 2, duration: 30 * MIN };
const oldLogEntry = (at: number) => ({ key: '171', showKey: '170', kind: 'episode', title: 'Made-Up Show', episode: 'S01E02 · Made-Up Episode', device: 'LG OLED00XX0AA.ABCDEFG', thumb: null, at, progress: 41 });
const guestTv = { id: 'tv3', ip: '192.0.2.12', friendlyName: '[LG] Made-Up Guest TV', model: 'LG Smart TV', playerId: 'lg-player-3' };

test("a half-watched episode logged before the player id was kept names the TV, by the one player of Plex's device list with that name", async () => {
  const now = Date.now();
  const plex = plexOf({
    cw: [{ ...OLD_LOG_EP, lastViewedAt: secs(now) - 600, viewOffset: 12 * MIN }],
    devices: [
      { id: 3, name: 'LG OLED00XX0AA.ABCDEFG', platform: 'webOS', clientIdentifier: 'lg-player-3', createdAt: secs(now) - 86_400 },
      { id: 6, name: 'Made-Up Phone', platform: 'Android', clientIdentifier: 'phone-1' },
    ],
  });
  const state = new MemState();
  state.set('tvs', [guestTv]);
  state.set('watch.log', [oldLogEntry(now - 60_000)]);
  const [r] = await recentlyWatched(plex as never, engines as never, state as never);
  assert.deepEqual([r.device, r.progress], ['Made-Up Guest TV', 41]);
});

test("two players of one name in Plex's device list: a logged play without the player id keeps Plex's name, never a guess", async () => {
  const now = Date.now();
  const plex = plexOf({
    cw: [{ ...OLD_LOG_EP, lastViewedAt: secs(now) - 600, viewOffset: 12 * MIN }],
    devices: [
      { id: 3, name: 'LG OLED00XX0AA.ABCDEFG', platform: 'webOS', clientIdentifier: 'lg-player-3' },
      { id: 4, name: 'LG OLED00XX0AA.ABCDEFG', platform: 'webOS', clientIdentifier: 'lg-player-4' },
    ],
  });
  const state = new MemState();
  state.set('tvs', [guestTv, { ...guestTv, id: 'tv4', friendlyName: '[LG] Made-Up Den TV', playerId: 'lg-player-4' }]);
  state.set('watch.log', [oldLogEntry(now - 60_000)]);
  const [r] = await recentlyWatched(plex as never, engines as never, state as never);
  assert.equal(r.device, 'LG OLED00XX0AA.ABCDEFG');
});

test('the report says, for each card, the first letters of the player id it was named by and how that id was found, never a title', async () => {
  const now = Date.now();
  const plex = plexOf({
    history: [{ type: 'movie', ratingKey: '181', title: 'Made-Up Film Ended', viewedAt: secs(now) - 7200, deviceID: 6 }],
    cw: [{ ...OLD_LOG_EP, lastViewedAt: secs(now) - 600, viewOffset: 12 * MIN }],
    lastViewed: [{ type: 'movie', ratingKey: '182', title: 'Made-Up Film Opened', lastViewedAt: secs(now) - 9000, viewOffset: 5 * MIN }],
    devices: [
      { id: 3, name: 'LG OLED00XX0AA.ABCDEFG', platform: 'webOS', clientIdentifier: 'lg-player-3' },
      { id: 6, name: 'Made-Up Phone', platform: 'Android', clientIdentifier: 'phone-1' },
    ],
  });
  const state = new MemState();
  state.set('tvs', [guestTv]);
  state.set('watch.log', [oldLogEntry(now - 60_000)]);
  const trace: string[] = [];
  await recentlyWatched(plex as never, engines as never, state as never, 25, undefined, trace);
  assert.deepEqual(trace, ['lg-playe (by the name Plex gives the player)', 'phone-1 (by Plex\'s id)', 'none']);
  assert.ok(!trace.join(' ').includes('Made-Up'));
});
