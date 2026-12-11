import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { openDb, type Db } from '../src/db.ts';
import { CandidateStore } from '../src/discovery/candidates.ts';
import { libraryRoutes } from '../src/routes/library.ts';

// The Movies and TV lists carry each title's original language (TMDB's code, the codes the rule by original
// language stores), so the page can filter by it: first discovery's own record of the title (what the rule judges
// by), else the engine's own language name turned into a code, else not known. Made-up titles only.

/** Discovery's record of a title, as discovery stores one. */
function remember(db: Db, kind: 'movie' | 'tv', tmdbId: number, originalLanguage: string | null, tvdbId: number | null = null) {
  new CandidateStore(db).upsert({
    kind, tmdbId, imdbId: null, tvdbId, title: `Made-up ${tmdbId}`, titleHe: null, year: 2024, overview: null, overviewHe: null,
    posterPath: null, backdropPath: null, genres: [], networks: [], originalLanguage, releaseDate: null, popularity: null,
    imdbRating: null, imdbVotes: null, decision: 'skip', reasons: [],
  });
}

/** Radarr's /movie and Sonarr's /series items: `language` is the engine's `originalLanguage.name` (none: no property). */
const movie = (id: number, tmdbId: number, language?: string) => ({
  id, title: `Film ${id}`, year: 2020, tmdbId, hasFile: true, ...(language ? { originalLanguage: { id: 1, name: language } } : {}),
});
const show = (id: number, tvdbId: number, tmdbId: number | undefined, language?: string) => ({
  id, title: `Show ${id}`, year: 2020, tvdbId, ...(tmdbId ? { tmdbId } : {}), monitored: true,
  statistics: { episodeFileCount: 1, episodeCount: 1, totalEpisodeCount: 1, sizeOnDisk: 1 },
  ...(language ? { originalLanguage: { id: 1, name: language } } : {}),
});

/** The library routes with fake engines; `db` may count its reads of discovery's records. */
async function setup(db: Db, kind: 'movie' | 'tv', items: unknown[], lookup: unknown[] = []) {
  const calls: string[] = [];
  const engine = {
    get: async (p: string) => {
      calls.push(p);
      if (p.startsWith('/queue')) return { records: [] };
      if (p === '/movie' || p === '/series') return items;
      if (p.includes('/lookup')) return lookup;
      throw new Error(`unexpected ${p}`);
    },
  };
  const other = { get: async () => { throw new Error('the other engine is not asked'); } };
  const stack = { engines: () => (kind === 'movie' ? { radarr: engine, sonarr: other } : { radarr: other, sonarr: engine }), bazarr: () => ({ get: async () => ({ data: [] }) }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: { tmdb: () => null } as never, db, priority: { request() {} } as never, settings: { get: () => ({ contentLanguage: 'en' }) } as never, secrets: { get: () => ({}) } as never });
  return { app, calls };
}

async function list(app: ReturnType<typeof Fastify>, kind: 'movie' | 'tv') {
  const r = await app.inject({ method: 'GET', url: `/api/library/${kind}` });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as { id: number; title: string; originalLanguage?: string | null }[];
}
const langOf = (rows: { id: number; originalLanguage?: string | null }[]) => Object.fromEntries(rows.map((r) => [r.id, r.originalLanguage]));

test('the Movies list says each film\'s original language: discovery\'s record first, then the engine\'s language name, else not known', async () => {
  const db = openDb(':memory:');
  remember(db, 'movie', 501, 'hi'); // the engine calls it English (its list has no such language), discovery knows better
  remember(db, 'movie', 502, 'cn');
  remember(db, 'movie', 503, null); // a record with no language: the engine's name is used
  remember(db, 'movie', 504, 'xx'); // TMDB's "no language"
  remember(db, 'tv', 505, 'ko'); // a show's record with a film's TMDB id: not this film's
  const { app } = await setup(db, 'movie', [
    movie(1, 501, 'English'),
    movie(2, 502, 'Chinese'),
    movie(3, 503, 'Portuguese (Brazil)'),
    movie(4, 504, 'Unknown'),
    movie(5, 505, 'Hindi'),
    movie(6, 506, 'Flemish'),
    movie(7, 507),
    movie(8, 508, 'Original'),
  ]);
  const rows = await list(app, 'movie');
  await app.close();
  assert.deepEqual(langOf(rows), { 1: 'hi', 2: 'cn', 3: 'pt', 4: null, 5: 'hi', 6: 'nl', 7: null, 8: null });
});

test('the TV list says each show\'s original language, finding discovery\'s record by the show\'s TMDB id or else by its TVDB id', async () => {
  const db = openDb(':memory:');
  remember(db, 'tv', 701, 'ja', 801);
  remember(db, 'tv', 799, 'ta', 802); // Sonarr has no TMDB id for this show, or another one: found by TVDB id
  remember(db, 'movie', 703, 'fr'); // a film's record: not this show's
  const { app } = await setup(db, 'tv', [show(11, 801, 701, 'English'), show(12, 802, undefined, 'English'), show(13, 803, 703, 'Korean'), show(14, 804, undefined)]);
  const rows = await list(app, 'tv');
  await app.close();
  assert.deepEqual(langOf(rows), { 11: 'ja', 12: 'ta', 13: 'ko', 14: null });
});

test('the list reads discovery\'s records once for the whole list, and asks the engines nothing more than before', async () => {
  const real = openDb(':memory:');
  for (let i = 0; i < 50; i++) remember(real, 'movie', 600 + i, i % 2 ? 'hi' : 'en');
  let reads = 0;
  const db = { prepare: (sql: string) => ((/candidates/.test(sql) && reads++), real.prepare(sql)) } as unknown as Db;
  const { app, calls } = await setup(db, 'movie', Array.from({ length: 50 }, (_, i) => movie(i + 1, 600 + i, 'English')));
  const rows = await list(app, 'movie');
  await app.close();
  assert.equal(rows.filter((r) => r.originalLanguage === 'hi').length, 25);
  assert.equal(reads, 1);
  assert.deepEqual(calls.sort(), ['/movie', '/queue?pageSize=2000']);
});

test('a search result carries no original language: only the two lists do', async () => {
  const db = openDb(':memory:');
  remember(db, 'movie', 901, 'hi');
  const { app } = await setup(db, 'movie', [], [{ title: 'Search Film', year: 2021, tmdbId: 901, originalLanguage: { id: 26, name: 'Hindi' } }]);
  const r = await app.inject({ method: 'GET', url: '/api/search?kind=movie&q=Search%20Film' });
  await app.close();
  assert.equal(r.statusCode, 200, r.body);
  const [hit] = r.json() as Record<string, unknown>[];
  assert.equal(hit.title, 'Search Film');
  assert.ok(!('originalLanguage' in hit));
});

test('a discovery table that cannot be read does not fail the Movies list: its titles come, each with the language the engine names, and the log says it once', async () => {
  const real = openDb(':memory:');
  const db = {
    prepare: (sql: string) => {
      if (/candidates/.test(sql)) throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      return real.prepare(sql);
    },
  } as unknown as Db;
  const { app } = await setup(db, 'movie', [movie(1, 1001, 'French'), movie(2, 1002)]);
  const rows = await list(app, 'movie');
  await app.close();
  assert.deepEqual(rows.map((r) => [r.title, r.originalLanguage]), [['Film 1', 'fr'], ['Film 2', null]]);
  // Said in one line, and the list goes on with the engine's names.
  const { libraryLanguages } = await import('../src/discovery/candidates.ts');
  const lines: string[] = [];
  const languageOf = libraryLanguages(db, 'movie', (m) => lines.push(m));
  assert.equal(languageOf({ tmdbId: 1001, originalLanguage: { name: 'Korean' } }), 'ko');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /SQLITE_CORRUPT/);
});
