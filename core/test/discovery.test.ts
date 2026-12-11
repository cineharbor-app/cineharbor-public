import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { evaluateMovie, evaluateShow } from '../src/discovery/rules.ts';
import { importRatingLines, imdbRating } from '../src/discovery/imdb.ts';
import { DEFAULT_RULES } from '../src/settings.ts';
import type { TmdbMovie, TmdbShow } from '../src/discovery/tmdb.ts';

const today = '2026-11-02';
const drama = { id: 18, name: 'Drama' };
const horror = { id: 27, name: 'Horror' };

test('movie rules: approved when digital, good rating, enough votes', () => {
  const r = evaluateMovie({ genres: [drama], imdbRating: 7.1, imdbVotes: 5000, homeReleaseDate: '2026-10-01' }, DEFAULT_RULES.movies, today);
  assert.deepEqual(r, { decision: 'download', reasons: [] });
});

test('movie rules: horror, low rating and few votes all reported', () => {
  const r = evaluateMovie({ genres: [horror], imdbRating: 6.0, imdbVotes: 300, homeReleaseDate: '2026-10-01' }, DEFAULT_RULES.movies, today);
  assert.equal(r.decision, 'skip');
  assert.deepEqual(r.reasons.map((x) => x.code), ['genre_excluded', 'rating_below', 'votes_below']);
});

test('movie rules: animation is downloaded (not excluded by default)', () => {
  const r = evaluateMovie({ genres: [{ id: 16, name: 'Animation' }], imdbRating: 7.5, imdbVotes: 20000, homeReleaseDate: '2026-10-01' }, DEFAULT_RULES.movies, today);
  assert.equal(r.decision, 'download');
});

test('movie rules: theatrical-only is skipped', () => {
  const r = evaluateMovie({ genres: [drama], imdbRating: 8, imdbVotes: 9000, homeReleaseDate: null }, DEFAULT_RULES.movies, today);
  assert.deepEqual(r.reasons.map((x) => x.code), ['not_released_digitally']);
});

test('show rules: network must be followed', () => {
  const ok = evaluateShow({ genres: [drama], imdbRating: 8, imdbVotes: 4000, networks: [{ id: 2552, name: 'Apple TV+' }] }, DEFAULT_RULES.tv);
  assert.equal(ok.decision, 'download');
  const no = evaluateShow({ genres: [drama], imdbRating: 8, imdbVotes: 4000, networks: [{ id: 9999, name: 'Local TV' }] }, DEFAULT_RULES.tv);
  assert.deepEqual(no.reasons.map((x) => x.code), ['network_not_followed']);
});

test('IMDb ratings import', async () => {
  const db = openDb(':memory:');
  async function* lines() {
    yield 'tconst\taverageRating\tnumVotes';
    yield 'tt0000001\t5.7\t2100';
    yield 'tt1234567\t7.4\t15000';
  }
  assert.equal(await importRatingLines(db, lines()), 2);
  assert.deepEqual({ ...imdbRating(db, 'tt1234567') }, { rating: 7.4, votes: 15000 });
  assert.equal(imdbRating(db, 'tt9999999'), null);
});

const movie = (id: number, imdb: string, genres = [drama]): TmdbMovie => ({
  id,
  title: `Movie ${id}`,
  original_language: 'en',
  overview: 'An overview',
  poster_path: '/p.jpg',
  backdrop_path: null,
  release_date: '2026-08-01',
  popularity: 50,
  genres,
  external_ids: { imdb_id: imdb },
  release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-08-01T00:00:00Z' }, { type: 4, release_date: '2026-10-10T00:00:00Z' }] }] },
  translations: { translations: [{ iso_639_1: 'he', data: { title: 'סרט', overview: 'תקציר' } }] },
});

test('ingest → skipped list with reasons → rule change re-evaluates → dismiss hides', async () => {
  const db = openDb(':memory:');
  const { app, discovery, settings } = await buildServer(db, { logger: false });
  async function* lines() {
    yield 'h';
    yield 'tt1\t7.9\t50000';
    yield 'tt2\t6.0\t50000';
    yield 'tt3\t8.0\t50000';
  }
  await importRatingLines(db, lines());

  const good = discovery.ingestMovie(movie(1, 'tt1'), today);
  assert.equal(good.decision, 'download');
  assert.equal(good.titleHe, 'סרט');
  assert.equal(good.releaseDate, '2026-10-10');
  discovery.ingestMovie(movie(2, 'tt2'), today);
  discovery.ingestMovie(movie(3, 'tt3', [horror]), today);

  const show: TmdbShow = {
    id: 10, name: 'Show', original_language: 'en', overview: '', poster_path: null, backdrop_path: null,
    first_air_date: '2026-10-01', popularity: 10, genres: [drama], networks: [{ id: 1, name: 'Unknown Net' }],
    external_ids: { imdb_id: 'tt1', tvdb_id: 999 },
  };
  discovery.ingestShow(show);

  const skipped = (await app.inject({ url: '/api/skipped' })).json();
  assert.deepEqual(skipped.map((c: { tmdbId: number }) => c.tmdbId).sort(), [10, 2, 3]);
  const m3 = skipped.find((c: { tmdbId: number }) => c.tmdbId === 3);
  assert.equal(m3.reasons[0].code, 'genre_excluded');
  assert.ok(m3.poster.startsWith('https://image.tmdb.org/'));

  // Lower the bar: movie 2 (6.0) becomes approved.
  const rules = settings.get().rules;
  const res = await app.inject({ method: 'PUT', url: '/api/rules', payload: { ...rules, movies: { ...rules.movies, minImdbRating: 5.5 } } });
  assert.equal(res.statusCode, 200);
  assert.equal(discovery.candidates.byTmdb('movie', 2)!.decision, 'download');

  await app.inject({ method: 'POST', url: `/api/skipped/${m3.id}/dismiss` });
  const after = (await app.inject({ url: '/api/skipped?kind=movie' })).json();
  assert.equal(after.length, 0);
  await app.close();
});

test('a rules change judges again every skipped title, not only the 500 newest', async () => {
  const { Discovery } = await import('../src/discovery/discovery.ts');
  let rules = DEFAULT_RULES;
  const d = new Discovery(openDb(':memory:'), { get: () => ({ rules }) } as never, { get: () => ({}) } as never, {} as never);
  for (let i = 1; i <= 600; i++) {
    d.candidates.upsert({
      kind: 'movie', tmdbId: i, imdbId: `tt${i}`, tvdbId: null, title: `Movie ${i}`, titleHe: null, year: 2026, overview: null, overviewHe: null,
      posterPath: null, backdropPath: null, genres: [drama], networks: [], originalLanguage: 'en', releaseDate: '2026-08-01', popularity: i,
      imdbRating: 6.0, imdbVotes: 5000, decision: 'skip', reasons: [{ code: 'rating_below' } as never],
    });
  }
  rules = { ...DEFAULT_RULES, movies: { ...DEFAULT_RULES.movies, minImdbRating: 5.5 } };
  d.reevaluate();
  assert.equal(d.candidates.pendingDownloads().length, 600);
  assert.equal(d.candidates.skipped('movie').length, 0);
});

test('a rules save that fails partway leaves every title as it was, and the next save still works', async () => {
  const { Discovery } = await import('../src/discovery/discovery.ts');
  let rules = DEFAULT_RULES;
  const d = new Discovery(openDb(':memory:'), { get: () => ({ rules }) } as never, { get: () => ({}) } as never, {} as never);
  for (let i = 1; i <= 3; i++) {
    d.candidates.upsert({
      kind: 'movie', tmdbId: i, imdbId: `tt${i}`, tvdbId: null, title: `Movie ${i}`, titleHe: null, year: 2026, overview: null, overviewHe: null,
      posterPath: null, backdropPath: null, genres: [drama], networks: [], originalLanguage: 'en', releaseDate: '2026-08-01', popularity: i,
      imdbRating: 6.0, imdbVotes: 5000, decision: 'skip', reasons: [{ code: 'rating_below' } as never],
    });
  }
  rules = { ...DEFAULT_RULES, movies: { ...DEFAULT_RULES.movies, minImdbRating: 5.5 } };
  // The disk refuses the write of the second title (full, or dropped off).
  const upsert = d.candidates.upsert.bind(d.candidates);
  let writes = 0;
  d.candidates.upsert = (c) => {
    if (++writes === 2) throw new Error('disk I/O error');
    return upsert(c);
  };
  assert.throws(() => d.reevaluate(), /disk I\/O error/);
  assert.equal(d.candidates.pendingDownloads().length, 0, 'no title is judged by half a save');
  d.candidates.upsert = upsert;
  d.reevaluate();
  assert.equal(d.candidates.pendingDownloads().length, 3);
});

// The rule by original language (TMDB's code of the language a title was made in).
const noChinese = { ...DEFAULT_RULES.movies, excludedLanguages: ['zh', 'cn'] };
const noIndian = { ...DEFAULT_RULES.tv, excludedLanguages: ['hi', 'ta'] };
const appleTv = [{ id: 2552, name: 'Apple TV+' }];

test('a film in an excluded original language is skipped for it, and still names its other reasons', () => {
  const r = evaluateMovie({ genres: [horror], imdbRating: 6.0, imdbVotes: 300, homeReleaseDate: '2026-10-01', originalLanguage: 'cn' }, noChinese, today);
  assert.equal(r.decision, 'skip');
  assert.deepEqual(r.reasons.map((x) => x.code), ['genre_excluded', 'language_excluded', 'rating_below', 'votes_below']);
  assert.deepEqual(r.reasons.find((x) => x.code === 'language_excluded'), { code: 'language_excluded', language: 'cn' });
  // Alone, it is the only reason.
  const alone = evaluateMovie({ genres: [drama], imdbRating: 8, imdbVotes: 9000, homeReleaseDate: '2026-10-01', originalLanguage: 'zh' }, noChinese, today);
  assert.deepEqual(alone, { decision: 'skip', reasons: [{ code: 'language_excluded', language: 'zh' }] });
});

test('a film in a language that is not excluded is downloaded as before', () => {
  const r = evaluateMovie({ genres: [drama], imdbRating: 7.1, imdbVotes: 5000, homeReleaseDate: '2026-10-01', originalLanguage: 'ja' }, noChinese, today);
  assert.deepEqual(r, { decision: 'download', reasons: [] });
});

test('a film with no original language, or TMDB\'s "no language", is never skipped for its language', () => {
  const rules = { ...noChinese, excludedLanguages: ['zh', 'xx'] };
  for (const originalLanguage of [null, '', 'xx', undefined]) {
    const r = evaluateMovie({ genres: [drama], imdbRating: 7.1, imdbVotes: 5000, homeReleaseDate: '2026-10-01', originalLanguage }, rules, today);
    assert.deepEqual(r, { decision: 'download', reasons: [] }, String(originalLanguage));
  }
});

test('a show in an excluded original language is not followed, and still names its other reasons', () => {
  const r = evaluateShow({ genres: [drama], imdbRating: 6.5, imdbVotes: 4000, networks: [{ id: 9999, name: 'Local TV' }], originalLanguage: 'hi' }, noIndian);
  assert.equal(r.decision, 'skip');
  assert.deepEqual(r.reasons.map((x) => x.code), ['network_not_followed', 'language_excluded', 'rating_below']);
  assert.deepEqual(r.reasons[1], { code: 'language_excluded', language: 'hi' });
  // The films' list does not reach the shows.
  const zh = evaluateShow({ genres: [drama], imdbRating: 8, imdbVotes: 4000, networks: appleTv, originalLanguage: 'zh' }, noIndian);
  assert.equal(zh.decision, 'download');
});

test('a show with no original language, or TMDB\'s "no language", is never skipped for its language', () => {
  const rules = { ...noIndian, excludedLanguages: ['hi', 'xx'] };
  for (const originalLanguage of [null, '', 'xx']) {
    assert.equal(evaluateShow({ genres: [drama], imdbRating: 8, imdbVotes: 4000, networks: appleTv, originalLanguage }, rules).decision, 'download', String(originalLanguage));
  }
});

test('a run judges a found film and show by their original language', async () => {
  const { Discovery } = await import('../src/discovery/discovery.ts');
  const db = openDb(':memory:');
  async function* lines() {
    yield 'h';
    yield 'tt71\t7.9\t50000';
  }
  await importRatingLines(db, lines());
  const rules = { movies: noChinese, tv: noIndian };
  const d = new Discovery(db, { get: () => ({ rules }) } as never, { get: () => ({}) } as never, {} as never);
  const found = d.ingestMovie({ ...movie(71, 'tt71'), original_language: 'zh' }, today);
  assert.equal(found.decision, 'skip');
  assert.deepEqual(found.reasons, [{ code: 'language_excluded', language: 'zh' }]);
  const show: TmdbShow = {
    id: 72, name: 'Made-up Show', original_language: 'ta', overview: '', poster_path: null, backdrop_path: null,
    first_air_date: '2026-10-01', popularity: 10, genres: [drama], networks: appleTv, external_ids: { imdb_id: 'tt71', tvdb_id: 7272 },
  };
  assert.deepEqual(d.ingestShow(show).reasons, [{ code: 'language_excluded', language: 'ta' }]);
});

test('after a rules save, an approved film not added yet in a newly excluded language is skipped; nothing added is touched', async () => {
  const { Discovery } = await import('../src/discovery/discovery.ts');
  let rules = DEFAULT_RULES;
  const d = new Discovery(openDb(':memory:'), { get: () => ({ rules }) } as never, { get: () => ({}) } as never, {} as never);
  const film = (tmdbId: number, originalLanguage: string | null) =>
    d.candidates.upsert({
      kind: 'movie', tmdbId, imdbId: `tt${tmdbId}`, tvdbId: null, title: `Made-up Film ${tmdbId}`, titleHe: null, year: 2026, overview: null, overviewHe: null,
      posterPath: null, backdropPath: null, genres: [drama], networks: [], originalLanguage, releaseDate: '2026-08-01', popularity: tmdbId,
      imdbRating: 7.5, imdbVotes: 5000, decision: 'download', reasons: [],
    });
  const waiting = film(1, 'hi'); // approved, not added yet
  const added = film(2, 'hi'); // approved and already added to the engine
  d.candidates.setStatus(added.id, 'added', 'auto');
  const dismissed = film(3, 'hi');
  d.candidates.setStatus(dismissed.id, 'dismissed');
  const other = film(4, 'fr'); // approved, another language
  const none = film(5, null); // approved, no language known
  const show = d.candidates.upsert({ ...waiting, kind: 'tv', tmdbId: 6, networks: appleTv, decision: 'download', reasons: [] });
  const before = (id: number) => d.candidates.get(id)!;
  const keep = [added, dismissed, other, none, show].map((c) => before(c.id));

  rules = { ...DEFAULT_RULES, movies: { ...DEFAULT_RULES.movies, excludedLanguages: ['hi'] } };
  d.reevaluate();

  const after = d.candidates.get(waiting.id)!;
  assert.equal(after.decision, 'skip');
  assert.equal(after.status, 'new');
  assert.deepEqual(after.reasons, [{ code: 'language_excluded', language: 'hi' }]);
  assert.deepEqual(d.candidates.pendingDownloads().map((c) => c.tmdbId).sort(), [4, 5, 6]);
  for (const k of keep) {
    const now = d.candidates.get(k.id)!;
    assert.deepEqual({ decision: now.decision, status: now.status, addedBy: now.addedBy, reasons: now.reasons }, { decision: k.decision, status: k.status, addedBy: k.addedBy, reasons: k.reasons }, k.title);
  }
});

test('a language taken out of the list again brings back a film that was skipped only for it; one skipped for its rating too stays skipped', async () => {
  const { Discovery } = await import('../src/discovery/discovery.ts');
  let rules: typeof DEFAULT_RULES = { ...DEFAULT_RULES, movies: { ...DEFAULT_RULES.movies, excludedLanguages: ['hi'] } };
  const d = new Discovery(openDb(':memory:'), { get: () => ({ rules }) } as never, { get: () => ({}) } as never, {} as never);
  const film = (tmdbId: number, imdbRating: number) =>
    d.candidates.upsert({
      kind: 'movie', tmdbId, imdbId: `tt${tmdbId}`, tvdbId: null, title: `Made-up Film ${tmdbId}`, titleHe: null, year: 2026, overview: null, overviewHe: null,
      posterPath: null, backdropPath: null, genres: [drama], networks: [], originalLanguage: 'hi', releaseDate: '2026-08-01', popularity: tmdbId,
      imdbRating, imdbVotes: 5000, decision: 'download', reasons: [],
    });
  const good = film(11, 7.5);
  const low = film(12, 3.1);
  d.reevaluate();
  assert.equal(d.candidates.get(good.id)!.decision, 'skip');
  assert.deepEqual(d.candidates.get(low.id)!.reasons.map((r) => r.code), ['language_excluded', 'rating_below']);

  rules = DEFAULT_RULES;
  d.reevaluate();

  assert.equal(d.candidates.get(good.id)!.decision, 'download');
  assert.deepEqual(d.candidates.get(good.id)!.reasons, []);
  assert.equal(d.candidates.get(low.id)!.decision, 'skip');
  assert.deepEqual(d.candidates.get(low.id)!.reasons.map((r) => r.code), ['rating_below']);
});
