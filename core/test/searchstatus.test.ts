import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { libraryRoutes } from '../src/routes/library.ts';
import { HttpError } from '../src/engines/http.ts';

// The engines' own search (Radarr's /movie/lookup, Sonarr's /series/lookup) answers a title that is already in
// the library with the library's id, but not with all of what is on disk. The fakes below are shaped like the
// real answers (Radarr 6.4.4 and Sonarr 4.0.20, read in their source): a library movie's answer has `id`,
// `monitored`, `added`, `movieFileId` and, when it has a file, the joined `movieFile` (its quality and date),
// but no `hasFile` and no sizes; a library show's has `id`, `added`, a statistics object of zeros and seasons
// without statistics. Only the library's own routes (/movie/<id>, /series/<id>) say what is on disk.
const zeroStats = { seasonCount: 0, episodeFileCount: 0, episodeCount: 0, totalEpisodeCount: 0, sizeOnDisk: 0, percentOfEpisodes: 0 };
const lookupMovie = (id: number | undefined, tmdbId: number, title: string, movieFileId = 0) => ({
  ...(id ? { id } : {}),
  title,
  year: 2019,
  tmdbId,
  monitored: !!id,
  // A title not in the library has Radarr's empty date.
  added: id ? '2024-03-01T10:00:00Z' : '0001-01-01T00:00:00Z',
  movieFileId,
  ...(id && movieFileId ? { movieFile: { id: movieFileId, movieId: id, relativePath: `${title}.mkv`, size: 8_000_000_000, quality: { quality: { name: 'Bluray-1080p' } }, dateAdded: '2024-03-02T10:00:00Z' } } : {}),
  images: [{ coverType: 'poster', remoteUrl: `https://img.example/${tmdbId}.jpg` }],
});
const lookupShow = (id: number | undefined, tvdbId: number, title: string) => ({
  ...(id ? { id, added: '2023-01-01T10:00:00Z' } : {}),
  title,
  year: 2016,
  tvdbId,
  tmdbId: tvdbId + 1,
  monitored: true,
  statistics: zeroStats,
  seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: true }],
});
const libraryMovie = (id: number, tmdbId: number, title: string, withFile: boolean) => ({
  id,
  title,
  year: 2019,
  tmdbId,
  monitored: true,
  hasFile: withFile,
  movieFileId: withFile ? 50 + id : 0,
  sizeOnDisk: withFile ? 8_000_000_000 : 0,
  added: '2024-03-01T10:00:00Z',
  ...(withFile ? { movieFile: { id: 50 + id, relativePath: `${title}.mkv`, size: 8_000_000_000, quality: { quality: { name: 'Bluray-1080p' } }, dateAdded: '2024-03-02T10:00:00Z' } } : {}),
});
const libraryShow = (id: number, tvdbId: number, title: string, have: number, total: number) => ({
  id,
  title,
  year: 2016,
  tvdbId,
  tmdbId: tvdbId + 1,
  monitored: true,
  added: '2023-01-01T10:00:00Z',
  statistics: { seasonCount: 2, episodeFileCount: have, episodeCount: total, totalEpisodeCount: total, sizeOnDisk: have * 1_000_000_000, percentOfEpisodes: (have / total) * 100 },
  seasons: [
    { seasonNumber: 1, monitored: true, statistics: { episodeFileCount: Math.min(have, total / 2), episodeCount: total / 2, totalEpisodeCount: total / 2, sizeOnDisk: 0 } },
    { seasonNumber: 2, monitored: true, statistics: { episodeFileCount: Math.max(0, have - total / 2), episodeCount: total / 2, totalEpisodeCount: total / 2, sizeOnDisk: 0 } },
  ],
});

type Answer = (path: string) => Promise<unknown>;

/** TMDB's movie search as Core reaches it over HTTP (through `fetch`): these hits, in both languages. */
type TmdbHit = { id: number; title: string };
function fakeTmdb(hits: TmdbHit[]) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith('/search/movie')) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ results: hits.map((h) => ({ ...h, original_title: h.title, release_date: '2019-05-01', overview: '' })) }), { status: 200 });
  }) as typeof fetch;
  return () => void (globalThis.fetch = real);
}

/** The library routes with fake engines; `answer` gets every GET apart from the queue (empty unless given). */
async function setup(kind: 'movie' | 'tv', answer: Answer, queue: unknown[] = [], searchReadMs?: number, tmdb?: TmdbHit[]) {
  const calls: string[] = [];
  const engine = {
    get: async (p: string) => {
      calls.push(p);
      if (p.startsWith('/queue')) return { records: queue };
      return answer(p);
    },
  };
  const other = { get: async (p: string) => (p.startsWith('/queue') ? { records: [] } : []) };
  const stack = { engines: () => (kind === 'movie' ? { radarr: engine, sonarr: other } : { radarr: other, sonarr: engine }) };
  const app = Fastify();
  const secrets = { get: () => (tmdb ? { tmdbApiKey: 'test-key' } : {}) };
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never, secrets: secrets as never, ...(searchReadMs ? { searchReadMs } : {}) } as never);
  const search = async (q: string) => {
    const restore = tmdb ? fakeTmdb(tmdb) : () => {};
    const r = await app.inject({ method: 'GET', url: `/api/search?kind=${kind}&q=${encodeURIComponent(q)}` }).finally(restore);
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { title: string; id: number | null; tmdbId?: number; inLibrary: boolean; status: string; quality: string | null; sizeOnDisk: number; episodes?: { have: number; total: number }; progress?: number; addedAt?: string | null }[];
  };
  return { app, calls, search };
}
const byTitle = <T extends { title: string }>(list: T[], title: string) => list.find((x) => x.title === title)!;

test('search results in the library take their status from the library: a movie with a file is in the library with its quality, one without waits for a release; a title not in the library is as before', async () => {
  const { app, calls, search } = await setup('movie', async (p) => {
    if (p.startsWith('/movie/lookup')) return [lookupMovie(7, 1007, 'Harbor Lights', 57), lookupMovie(8, 1008, 'Harbor Lights Returns'), lookupMovie(undefined, 1009, 'Harbor Lights Origins')];
    if (p === '/movie/7') return libraryMovie(7, 1007, 'Harbor Lights', true);
    if (p === '/movie/8') return libraryMovie(8, 1008, 'Harbor Lights Returns', false);
    throw new Error(`unexpected ${p}`);
  });
  const list = await search('Harbor Lights');
  await app.close();
  const had = byTitle(list, 'Harbor Lights');
  assert.deepEqual([had.inLibrary, had.status, had.quality, had.sizeOnDisk, had.addedAt], [true, 'downloaded', 'Bluray-1080p', 8_000_000_000, '2024-03-02T10:00:00Z']);
  const waiting = byTitle(list, 'Harbor Lights Returns');
  assert.deepEqual([waiting.inLibrary, waiting.status, waiting.quality], [true, 'wanted', null]);
  const outside = byTitle(list, 'Harbor Lights Origins');
  assert.deepEqual([outside.id, outside.inLibrary, outside.status], [null, false, 'not_in_library']);
  // Only the titles in the library are read from it.
  assert.deepEqual(calls.filter((c) => /^\/movie\/\d/.test(c)).sort(), ['/movie/7', '/movie/8']);
});

test('a show in the library found by search with every episode is in the library, and one with some says how many of how many', async () => {
  const { app, search } = await setup('tv', async (p) => {
    if (p.startsWith('/series/lookup')) return [lookupShow(3, 3003, 'Quiet Coast'), lookupShow(4, 3004, 'Quiet Coast Stories'), lookupShow(undefined, 3005, 'Quiet Coast Again')];
    if (p === '/series/3') return libraryShow(3, 3003, 'Quiet Coast', 20, 20);
    if (p === '/series/4') return libraryShow(4, 3004, 'Quiet Coast Stories', 6, 20);
    throw new Error(`unexpected ${p}`);
  });
  const list = await search('Quiet Coast');
  await app.close();
  const all = byTitle(list, 'Quiet Coast');
  assert.deepEqual([all.inLibrary, all.status, all.episodes, all.sizeOnDisk], [true, 'downloaded', { have: 20, total: 20 }, 20_000_000_000]);
  const some = byTitle(list, 'Quiet Coast Stories');
  assert.deepEqual([some.status, some.episodes], ['partial', { have: 6, total: 20 }]);
  const outside = byTitle(list, 'Quiet Coast Again');
  assert.deepEqual([outside.inLibrary, outside.status, outside.episodes], [false, 'not_in_library', undefined]);
});

test('when the library cannot be read, a title found by search shows no status and still says it is in the library; one that is downloading still says so', async () => {
  const { app, search } = await setup(
    'movie',
    async (p) => {
      if (p.startsWith('/movie/lookup')) return [lookupMovie(7, 1007, 'Harbor Lights', 57), lookupMovie(9, 1010, 'Harbor Lights at Sea')];
      throw new HttpError(503, 'Service Unavailable', p);
    },
    [{ id: 1, movieId: 9, title: 'Harbor.Lights.at.Sea.2019.1080p', size: 100, sizeleft: 40, status: 'downloading' }],
  );
  const list = await search('Harbor Lights');
  await app.close();
  const unknown = byTitle(list, 'Harbor Lights');
  assert.deepEqual([unknown.id, unknown.inLibrary, unknown.status, unknown.quality], [7, true, 'unknown', null]);
  const downloading = byTitle(list, 'Harbor Lights at Sea');
  assert.deepEqual([downloading.inLibrary, downloading.status, downloading.progress], [true, 'downloading', 0.6]);
});

test('a show whose library read fails shows no status and no episode count, never 0 of 0', async () => {
  const { app, search } = await setup('tv', async (p) => {
    if (p.startsWith('/series/lookup')) return [lookupShow(3, 3003, 'Quiet Coast')];
    throw new Error('fetch failed');
  });
  const [show] = await search('Quiet Coast');
  await app.close();
  assert.deepEqual([show.inLibrary, show.status, show.episodes], [true, 'unknown', undefined]);
});

test('one slow library read does not hold the search: its card shows no status, the others show theirs', async () => {
  const { app, search } = await setup(
    'movie',
    async (p) => {
      if (p.startsWith('/movie/lookup')) return [lookupMovie(7, 1007, 'Harbor Lights', 57), lookupMovie(8, 1008, 'Harbor Lights Returns', 58)];
      if (p === '/movie/7') return new Promise(() => {}); // never answers
      if (p === '/movie/8') return libraryMovie(8, 1008, 'Harbor Lights Returns', true);
      throw new Error(`unexpected ${p}`);
    },
    [],
    150,
  );
  const started = Date.now();
  const list = await search('Harbor Lights');
  const took = Date.now() - started;
  await app.close();
  assert.ok(took < 2_000, `the search took ${took} ms`);
  assert.equal(byTitle(list, 'Harbor Lights').status, 'unknown');
  assert.equal(byTitle(list, 'Harbor Lights Returns').status, 'downloaded');
});

test('a title removed from the library between the search and the read is offered as not in the library', async () => {
  const { app, search } = await setup('movie', async (p) => {
    if (p.startsWith('/movie/lookup')) return [lookupMovie(7, 1007, 'Harbor Lights', 57)];
    if (p === '/movie/7') throw new HttpError(404, 'Not Found', p);
    throw new Error(`unexpected ${p}`);
  });
  const [m] = await search('Harbor Lights');
  await app.close();
  assert.deepEqual([m.id, m.inLibrary, m.status], [null, false, 'not_in_library']);
});

test('a movie found through TMDB whose library check fails or is late is offered for nothing; one the library does not have is offered; one it has shows its record', async () => {
  const { app, search } = await setup(
    'movie',
    async (p) => {
      // The engine's own search finds nothing (its metadata server down, or a name it does not match).
      if (p.startsWith('/movie/lookup')) return [];
      if (p === '/movie?tmdbId=2001') throw new HttpError(503, 'Service Unavailable', p);
      if (p === '/movie?tmdbId=2002') return new Promise(() => {}); // never answers
      if (p === '/movie?tmdbId=2003') return [];
      if (p === '/movie?tmdbId=2004') return [libraryMovie(24, 2004, 'Northern Tide Rising', true)];
      if (p === '/movie/24') return libraryMovie(24, 2004, 'Northern Tide Rising', true);
      throw new Error(`unexpected ${p}`);
    },
    [],
    150,
    [
      { id: 2001, title: 'Northern Tide' },
      { id: 2002, title: 'Northern Tide Again' },
      { id: 2003, title: 'Northern Tide Falls' },
      { id: 2004, title: 'Northern Tide Rising' },
    ],
  );
  const list = await search('Northern Tide');
  await app.close();
  const card = (t: string) => {
    const c = byTitle(list, t);
    return [c.id, c.inLibrary, c.status, c.quality, c.sizeOnDisk];
  };
  // Nobody knows whether these two are in the library: no status, not in the library, no Download.
  assert.deepEqual(card('Northern Tide'), [null, false, 'unknown', null, 0]);
  assert.deepEqual(card('Northern Tide Again'), [null, false, 'unknown', null, 0]);
  assert.deepEqual(card('Northern Tide Falls'), [null, false, 'not_in_library', null, 0]);
  assert.deepEqual(card('Northern Tide Rising'), [24, true, 'downloaded', 'Bluray-1080p', 8_000_000_000]);
});

test('a card that says nothing is known about the disk carries no quality, size, added date or episode count from the search answer', async () => {
  const movies = await setup('movie', async (p) => {
    if (p.startsWith('/movie/lookup')) return [lookupMovie(7, 1007, 'Harbor Lights', 57), lookupMovie(8, 1008, 'Harbor Lights Returns', 58)];
    if (p === '/movie/7') throw new HttpError(503, 'Service Unavailable', p);
    // Removed from the library between the search and the read.
    if (p === '/movie/8') throw new HttpError(404, 'Not Found', p);
    throw new Error(`unexpected ${p}`);
  });
  const list = await movies.search('Harbor Lights');
  await movies.app.close();
  const facts = (c: (typeof list)[number]) => [c.status, c.quality, c.sizeOnDisk, c.addedAt, c.episodes];
  assert.deepEqual(facts(byTitle(list, 'Harbor Lights')), ['unknown', null, 0, null, undefined]);
  assert.deepEqual(facts(byTitle(list, 'Harbor Lights Returns')), ['not_in_library', null, 0, null, undefined]);

  const shows = await setup('tv', async (p) => {
    if (p.startsWith('/series/lookup')) return [lookupShow(3, 3003, 'Quiet Coast')];
    throw new Error('fetch failed');
  });
  const [show] = await shows.search('Quiet Coast');
  await shows.app.close();
  assert.deepEqual(facts(show), ['unknown', null, 0, null, undefined]);
});

test('a library read that answers the record of another title shows no status', async () => {
  const { app, search } = await setup('movie', async (p) => {
    if (p.startsWith('/movie/lookup')) return [lookupMovie(7, 1007, 'Harbor Lights', 57)];
    // The engine answers for id 7 with another title's record (with a file): not this title's facts.
    if (p === '/movie/7') return libraryMovie(44, 1044, 'Harbor Lights Elsewhere', true);
    throw new Error(`unexpected ${p}`);
  });
  const [m] = await search('Harbor Lights');
  await app.close();
  assert.deepEqual([m.title, m.id, m.inLibrary, m.status, m.quality], ['Harbor Lights', 7, true, 'unknown', null]);
});
