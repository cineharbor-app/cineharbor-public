import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { libraryRoutes } from '../src/routes/library.ts';
import { discoveryRoutes } from '../src/routes/discovery.ts';

// The owner asked that a title's page say where it was made, in which language and who made it (Nov 12). The
// three pages already get TMDB's details of the title (the library's film and show pages through `tmdbExtra`,
// the preview page through its own route); the same answer carries all of it. Every title, company and network
// here is made up.

const film = {
  id: 501,
  title: 'The Glass Orchard',
  overview: 'An invented film.',
  original_language: 'fr',
  production_countries: [{ iso_3166_1: 'FR', name: 'France' }, { iso_3166_1: 'BE', name: 'Belgium' }],
  production_companies: [{ id: 1, name: 'Lantern Bay Pictures' }, { id: 2, name: 'Northfold Films' }, { id: 3, name: 'Small Harbour Studio' }, { id: 4, name: 'Copperline Media' }],
  genres: [],
  translations: { translations: [] },
};
const showOnANetwork = {
  id: 601,
  name: 'Tidewater Lane',
  overview: 'An invented show.',
  original_language: 'ko',
  origin_country: ['KR'],
  networks: [{ id: 9, name: 'Streamwave' }],
  production_companies: [{ id: 5, name: 'Blue Kite Studio' }],
  genres: [],
  translations: { translations: [] },
};
const showWithNoNetwork = {
  ...showOnANetwork,
  id: 602,
  name: 'Fjord Morning',
  original_language: 'da',
  origin_country: ['DK'],
  networks: [],
  production_companies: [{ id: 6, name: 'Pale Birch Productions' }],
};

type Answer = Record<string, unknown> | null;
/** TMDB as the routes reach it (`discovery.tmdb()`): each call counted; a null answer is a TMDB that does not answer. */
function standInTmdb(answers: { movie?: Answer; show?: Answer; details?: Answer }) {
  const calls: string[] = [];
  const reply = async (name: string, a: Answer | undefined) => {
    calls.push(name);
    if (!a) throw new Error('TMDB did not answer');
    return a;
  };
  return {
    calls,
    client: {
      movie: (id: number) => reply(`movie/${id}`, answers.movie),
      show: (id: number) => reply(`show/${id}`, answers.show),
      details: (kind: string, id: number) => reply(`details/${kind}/${id}`, answers.details),
    },
  };
}

/** Radarr's and Sonarr's own answers for one film (id 7) and one show (id 42); only what the two pages read. */
const radarrMovie = (o: Record<string, unknown> = {}) => ({ id: 7, title: 'The Glass Orchard', year: 2021, tmdbId: 501, monitored: true, hasFile: false, ...o });
const sonarrShow = (o: Record<string, unknown> = {}) => ({ id: 42, title: 'Tidewater Lane', year: 2019, tmdbId: 601, monitored: true, seasons: [], statistics: {}, ...o });

async function library(tmdb: ReturnType<typeof standInTmdb>['client'] | null, engine: { movie?: unknown; show?: unknown }) {
  const radarr = {
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: [] };
      if (p === '/movie/7') return engine.movie;
      throw new Error(`unexpected ${p}`);
    },
  };
  const sonarr = {
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: [] };
      if (p === '/series/42') return engine.show;
      if (p.startsWith('/episode?') || p.startsWith('/episodefile?')) return [];
      throw new Error(`unexpected ${p}`);
    },
  };
  const app = Fastify();
  await libraryRoutes(app as never, {
    stack: { engines: () => ({ radarr, sonarr }) } as never,
    discovery: { tmdb: () => tmdb } as never,
    db: {} as never,
    priority: { request() {} } as never,
    settings: { get: () => ({}) } as never,
    secrets: { get: () => ({}) } as never,
  } as never);
  const page = async (url: string) => {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { facts?: unknown };
  };
  return { app, page };
}

async function preview(tmdb: ReturnType<typeof standInTmdb>['client']) {
  const app = Fastify();
  await discoveryRoutes(app as never, {
    discovery: { tmdb: () => tmdb, candidates: { skipped: () => [] } } as never,
    secrets: { get: () => ({}) } as never,
    settings: { get: () => ({}) } as never,
    priority: { request() {} } as never,
  });
  const page = async (url: string) => {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { facts?: unknown; networks?: unknown };
  };
  return { app, page };
}

test("a film's page says where it was made, its original language and three of its four companies, from the one TMDB answer it already gets", async () => {
  const tmdb = standInTmdb({ movie: film });
  const { app, page } = await library(tmdb.client, { movie: radarrMovie({ studio: 'Some Other Studio', originalLanguage: { id: 2, name: 'French' } }) });
  const m = await page('/api/movie/7');
  await app.close();
  assert.deepEqual(m.facts, { countries: ['FR', 'BE'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures', 'Northfold Films', 'Small Harbour Studio'], networks: [] });
  assert.deepEqual(tmdb.calls, ['movie/501'], 'TMDB is asked once, as before');
});

test("a show's page names its network, and a show with no network known names the companies that made it", async () => {
  const onNetwork = standInTmdb({ show: showOnANetwork });
  const a = await library(onNetwork.client, { show: sonarrShow() });
  const s = await a.page('/api/show/42');
  await a.app.close();
  assert.deepEqual(s.facts, { countries: ['KR'], originalLanguage: 'ko', companies: ['Blue Kite Studio'], networks: ['Streamwave'] });
  assert.deepEqual(onNetwork.calls, ['show/601']);

  const noNetwork = standInTmdb({ show: showWithNoNetwork });
  const b = await library(noNetwork.client, { show: sonarrShow() });
  const t = await b.page('/api/show/42');
  await b.app.close();
  assert.deepEqual(t.facts, { countries: ['DK'], originalLanguage: 'da', companies: ['Pale Birch Productions'], networks: [] });
  assert.deepEqual(noNetwork.calls, ['show/601']);
});

test("the preview page carries the same facts from the details it already gets, asking TMDB once", async () => {
  const filmTmdb = standInTmdb({ details: film });
  const a = await preview(filmTmdb.client);
  const p = await a.page('/api/preview/movie/501');
  await a.app.close();
  assert.deepEqual(p.facts, { countries: ['FR', 'BE'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures', 'Northfold Films', 'Small Harbour Studio'], networks: [] });
  assert.deepEqual(filmTmdb.calls, ['details/movie/501']);

  const showTmdb = standInTmdb({ details: showOnANetwork });
  const b = await preview(showTmdb.client);
  const q = await b.page('/api/preview/tv/601');
  await b.app.close();
  assert.deepEqual(q.facts, { countries: ['KR'], originalLanguage: 'ko', companies: ['Blue Kite Studio'], networks: ['Streamwave'] });
  // What the page showed before stays as it was.
  assert.deepEqual(q.networks, ['Streamwave']);
  assert.deepEqual(showTmdb.calls, ['details/tv/601']);
});

test("when TMDB does not answer, a film's page names the engine's studio and the engine's language by its code, and no country", async () => {
  const silent = standInTmdb({});
  const engineFilm = radarrMovie({ studio: 'Lantern Bay Pictures', originalLanguage: { id: 2, name: 'French' } });
  const a = await library(silent.client, { movie: engineFilm });
  const m = await a.page('/api/movie/7');
  await a.app.close();
  // The engine says "French": the page gets the code, so the name shows in the language of the screen.
  assert.deepEqual(m.facts, { countries: [], originalLanguage: 'fr', companies: ['Lantern Bay Pictures'], networks: [] });
  assert.deepEqual(silent.calls, ['movie/501'], 'asked once, not again');
  // No TMDB key at all: the same.
  const b = await library(null, { movie: engineFilm });
  const n = await b.page('/api/movie/7');
  await b.app.close();
  assert.deepEqual(n.facts, m.facts);
});

test("when TMDB does not answer, a show's page names the engine's network and the engine's language by its code; a language name the table does not know is passed on as it is", async () => {
  const silent = standInTmdb({});
  const { app, page } = await library(silent.client, { show: sonarrShow({ network: 'Streamwave', originalLanguage: { id: 1, name: 'English' } }) });
  const s = await page('/api/show/42');
  await app.close();
  assert.deepEqual(s.facts, { countries: [], originalLanguage: 'en', companies: [], networks: ['Streamwave'] });
  // A name the engines may add one day and the table does not hold: shown as the engine wrote it, never guessed.
  const other = await library(standInTmdb({}).client, { show: sonarrShow({ network: 'Streamwave', originalLanguage: { id: 77, name: 'Harborese' } }) });
  const o = await other.page('/api/show/42');
  await other.app.close();
  assert.deepEqual(o.facts, { countries: [], originalLanguage: null, originalLanguageName: 'Harborese', companies: [], networks: ['Streamwave'] });
});

test('a title with nothing known carries facts with nothing in them: no country, no language, nobody who made it', async () => {
  const empty = { ...film, original_language: 'xx', production_countries: [], production_companies: [{ id: 1, name: '  ' }], origin_country: [] };
  const a = await library(standInTmdb({ movie: empty }).client, { movie: radarrMovie() });
  const m = await a.page('/api/movie/7');
  await a.app.close();
  assert.deepEqual(m.facts, { countries: [], originalLanguage: null, companies: [], networks: [] });
  // The engine knows nothing either (Radarr's "Unknown" language, no studio): nothing is named.
  const b = await library(null, { movie: radarrMovie({ studio: '', originalLanguage: { id: 0, name: 'Unknown' } }) });
  const n = await b.page('/api/movie/7');
  await b.app.close();
  assert.deepEqual(n.facts, { countries: [], originalLanguage: null, companies: [], networks: [] });
});

test("TMDB's answer is read with care: codes in capitals, each once, three at most, empty names dropped, a show's own country first", async () => {
  const { titleFacts } = await import('../src/discovery/facts.ts');
  assert.deepEqual(
    titleFacts('movie', {
      original_language: ' FR ',
      production_countries: [{ iso_3166_1: 'fr' }, { iso_3166_1: 'FR' }, { iso_3166_1: '' }, { iso_3166_1: 'be' }, { iso_3166_1: 'lu' }, { iso_3166_1: 'de' }],
      production_companies: [{ name: '' }, { name: 'Lantern Bay Pictures' }, { name: 'Lantern Bay Pictures' }, {}, { name: 'Northfold Films' }, { name: 'Small Harbour Studio' }, { name: 'Copperline Media' }],
    }),
    { countries: ['FR', 'BE', 'LU'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures', 'Northfold Films', 'Small Harbour Studio'], networks: [] },
  );
  // A show: where it comes from (origin_country), else where it was made.
  assert.deepEqual(titleFacts('tv', { origin_country: ['kr'], production_countries: [{ iso_3166_1: 'US' }] }).countries, ['KR']);
  assert.deepEqual(titleFacts('tv', { origin_country: [], production_countries: [{ iso_3166_1: 'US' }] }).countries, ['US']);
  // Anything odd or missing is "not known", never an error.
  assert.deepEqual(titleFacts('movie', {}), { countries: [], originalLanguage: null, companies: [], networks: [] });
  assert.deepEqual(titleFacts('tv', { networks: 'Streamwave', production_countries: null, original_language: 7 }), { countries: [], originalLanguage: null, companies: [], networks: [] });
});

test("the preview answers also when TMDB's networks or companies come in an odd shape: the odd ones are left out and nothing fails", async () => {
  // Before, a list that was no list, or an entry that was no object, made the whole page fail (a raw 500).
  const cases: [Record<string, unknown>, string, string[]][] = [
    [{ ...showOnANetwork, networks: 7 }, '/api/preview/tv/601', []],
    [{ ...film, production_companies: [null, { id: 1, name: 'Lantern Bay Pictures' }, { id: 2, name: 3 }, 'no object'] }, '/api/preview/movie/501', ['Lantern Bay Pictures']],
  ];
  for (const [details, url, names] of cases) {
    const a = await preview(standInTmdb({ details }).client);
    const p = await a.page(url);
    await a.app.close();
    assert.deepEqual(p.networks, names);
  }
});
