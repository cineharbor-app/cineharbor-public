// The subtitle sites now (engines/subsites.ts, the route GET /api/subtitles/sites and the search's `all_resting` in
// routes/subtitles.ts): which sites the subtitle engine asks, which rest, why, and until when only when exact.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { subtitleRoutes } from '../src/routes/subtitles.ts';
import { HttpError } from '../src/engines/http.ts';
import { parseRests, restsFromRecord, sitesNow, sitesSection, whyOf, zonedToEpoch } from '../src/engines/subsites.ts';

const NOW = Date.parse('2026-11-13T16:00:00Z');
/** The engine's record as Bazarr writes it: Python's printout of its dict, the times on the container's clock. */
const RECORD =
  "{'opensubtitlescom': ('DownloadLimitExceeded', datetime.datetime(2026, 11, 13, 20, 15, 3, 120000), '6 hours'), 'subdl': ('DownloadLimitExceeded', datetime.datetime(2026, 11, 14, 2, 15), '11 hours'), 'wizdom': ('HTTPError', datetime.datetime(2026, 11, 13, 18, 10, 0, 5), '10 minutes')}";
const ZONE = 'Asia/Jerusalem';

test('every refusal name of the engine becomes one of the five words, and a name not in the table is "other"', () => {
  assert.equal(whyOf('DownloadLimitExceeded'), 'limit');
  assert.equal(whyOf('SearchLimitReached'), 'limit');
  assert.equal(whyOf('TooManyRequests'), 'busy');
  assert.equal(whyOf('APIThrottled'), 'busy');
  assert.equal(whyOf('AuthenticationError'), 'signin');
  assert.equal(whyOf('ConfigurationError'), 'signin');
  for (const r of ['ServiceUnavailable', 'HTTPError', 'SSLError', 'ProviderError', 'ParseResponseError', 'ReadTimeout', 'ConnectTimeout', 'ProxyError']) assert.equal(whyOf(r), 'site_error', r);
  assert.equal(whyOf('IPAddressBlocked'), 'other');
  assert.equal(whyOf('SomethingNew'), 'other');
});

test('the engine’s record of rests is read with its times, with or without seconds', () => {
  const r = parseRests(RECORD);
  assert.deepEqual(r.opensubtitlescom, { reason: 'DownloadLimitExceeded', local: [2026, 11, 13, 20, 15, 3] });
  assert.deepEqual(r.subdl, { reason: 'DownloadLimitExceeded', local: [2026, 11, 14, 2, 15, 0] });
  assert.equal(r.wizdom.reason, 'HTTPError');
  assert.deepEqual(parseRests(null), {});
  assert.deepEqual(parseRests('{}'), {});
  assert.deepEqual(parseRests('not a dict'), {});
});

test('a time on the container’s clock is one moment, and an hour the clock goes back over or skips is none', () => {
  // Jerusalem is two hours ahead of UTC in November.
  assert.equal(zonedToEpoch([2026, 11, 13, 20, 15, 3], ZONE), Date.parse('2026-11-13T18:15:03Z'));
  assert.equal(zonedToEpoch([2026, 11, 13, 20, 15, 3], 'UTC'), Date.parse('2026-11-13T20:15:03Z'));
  // Europe/London goes back from 02:00 to 01:00 on 25 October 2026: 01:30 happens twice.
  assert.equal(zonedToEpoch([2026, 10, 25, 1, 30, 0], 'Europe/London'), null);
  // and skips 01:00–02:00 on 29 March 2026.
  assert.equal(zonedToEpoch([2026, 3, 29, 1, 30, 0], 'Europe/London'), null);
  assert.equal(zonedToEpoch([2026, 11, 13, 20, 15, 3], 'Not/AZone'), null);
});

test('a resting site has its end only when the engine’s record, its clock and its answer agree; the tracks inside the video are no site', () => {
  const providers = [
    { name: 'embeddedsubtitles', status: 'Good' },
    { name: 'opensubtitlescom', status: 'DownloadLimitExceeded' },
    { name: 'subdl', status: 'DownloadLimitExceeded' },
    // The record names another reason than the answer: the record is of an earlier rest.
    { name: 'subsource', status: 'TooManyRequests' },
    { name: 'wizdom', status: 'ServiceUnavailable' },
    { name: 'yifysubtitles', status: 'Good' },
  ];
  const s = sitesNow(providers, RECORD, ZONE, NOW);
  assert.deepEqual(
    s.map((x) => x.id),
    ['opensubtitlescom', 'subdl', 'subsource', 'wizdom', 'yifysubtitles'],
  );
  assert.deepEqual(s[0], { id: 'opensubtitlescom', name: 'OpenSubtitles', state: 'resting', why: 'limit', until: '2026-11-13T18:15:03.000Z' });
  assert.equal(s[1].until, '2026-11-14T00:15:00.000Z');
  assert.deepEqual(s[2], { id: 'subsource', name: 'SubSource', state: 'resting', why: 'busy' });
  // Wizdom's record says HTTPError, its answer ServiceUnavailable: no hour.
  assert.equal(s[3].until, undefined);
  assert.equal(s[3].why, 'site_error');
  assert.deepEqual(s[4], { id: 'yifysubtitles', name: 'YIFY', state: 'ok' });
  // The clock not known: no hour for anybody.
  assert.ok(sitesNow(providers, RECORD, null, NOW).every((x) => x.until === undefined));
  // An end already past, or further than any rest, is not shown.
  assert.equal(sitesNow([{ name: 'opensubtitlescom', status: 'DownloadLimitExceeded' }], RECORD, ZONE, Date.parse('2026-11-13T19:00:00Z'))[0].until, undefined);
  assert.equal(sitesNow([{ name: 'opensubtitlescom', status: 'DownloadLimitExceeded' }], RECORD, ZONE, Date.parse('2026-11-12T10:00:00Z'))[0].until, undefined);
});

test('State now reads the rests from the engine’s record alone, only those still ahead', () => {
  const r = restsFromRecord(RECORD, ZONE, Date.parse('2026-11-13T18:20:00Z'));
  // OpenSubtitles' rest ended at 18:15 UTC and Wizdom's at 16:10: only SubDL's is still ahead.
  assert.deepEqual(r, [{ id: 'subdl', name: 'SubDL', why: 'limit', until: '2026-11-14T00:15:00.000Z' }]);
  assert.deepEqual(restsFromRecord(RECORD, null, NOW), []);
  assert.deepEqual(restsFromRecord(null, ZONE, NOW), []);
});

test('the report’s section names each site, its state, why, until and the engine’s own words', () => {
  const raw = [
    { name: 'opensubtitlescom', status: 'DownloadLimitExceeded', retry: 'in 2 hours' },
    { name: 'wizdom', status: 'Good', retry: '-' },
  ];
  const text = sitesSection({ sites: sitesNow(raw, RECORD, ZONE, NOW), raw });
  assert.match(text, /OpenSubtitles\s+resting: limit, until 2026-11-13T18:15:03.000Z {2}\(engine: DownloadLimitExceeded, in 2 hours\)/);
  assert.match(text, /Wizdom\s+asked/);
});

/** Core's subtitle routes over a fake engine that answers the sites and the search as given. */
async function core(o: { providers?: () => unknown; search?: () => unknown; held?: boolean; record?: string | null; zone?: string | null }) {
  const asked: string[] = [];
  const bazarr = {
    get: async (p: string) => {
      asked.push(p);
      if (p === '/providers') return o.providers!();
      if (p.startsWith('/providers/episodes')) return o.search!();
      throw new Error(`not faked: ${p}`);
    },
  };
  const stack = { bazarr: () => bazarr, holds: () => (o.held ? ['stop_everything'] : []), configureSubtitles: async () => {} };
  const app = Fastify();
  // As the server answers a route's own error: its status and its word (server.ts).
  app.setErrorHandler((e: Error & { statusCode?: number }, _req, reply) => reply.code(e.statusCode ?? 500).send({ error: e.message }));
  await app.register(subtitleRoutes, { stack: stack as never, secrets: { get: () => ({}) } as never, parts: { restsFile: () => o.record ?? null, engineZone: () => o.zone ?? null } } as never);
  await app.ready();
  return { app, asked };
}

test('the sites route answers each enabled site with its state, why, and an end only when exact', async () => {
  // A rest that ends two hours from now, on a container whose clock is UTC.
  const end = new Date(Date.now() + 2 * 3600e3);
  const record = `{'opensubtitlescom': ('DownloadLimitExceeded', datetime.datetime(${end.getUTCFullYear()}, ${end.getUTCMonth() + 1}, ${end.getUTCDate()}, ${end.getUTCHours()}, ${end.getUTCMinutes()}, ${end.getUTCSeconds()}), '6 hours')}`;
  const { app } = await core({ providers: () => ({ data: [{ name: 'opensubtitlescom', status: 'DownloadLimitExceeded', retry: 'in 2 hours' }, { name: 'wizdom', status: 'Good', retry: '-' }] }), record, zone: 'UTC' });
  const r = await app.inject({ method: 'GET', url: '/api/subtitles/sites' });
  assert.equal(r.statusCode, 200);
  const sites = r.json().sites as { id: string; state: string; until?: string }[];
  assert.equal(sites.length, 2);
  assert.equal(sites[0].state, 'resting');
  assert.equal(sites[0].until, new Date(Math.floor(end.getTime() / 1000) * 1000).toISOString(), 'the record and its clock agree');
  assert.equal(sites[1].state, 'ok');
});

test('the sites route over an engine that does not answer gives the routes’ plain failure, and while subtitles are stopped on purpose their own answer', async () => {
  const silent = await core({ providers: () => Promise.reject(new HttpError(502, 'bad gateway', 'http://bazarr/api/providers')) });
  const r = await silent.app.inject({ method: 'GET', url: '/api/subtitles/sites' });
  assert.ok(r.statusCode >= 500);
  const held = await core({ providers: () => ({ data: [] }), held: true });
  const h = await held.app.inject({ method: 'GET', url: '/api/subtitles/sites' });
  assert.equal(h.statusCode, 503);
  assert.equal(h.json().error, 'subtitles_paused_held');
  assert.deepEqual(held.asked, [], 'nothing is asked of a stopped engine');
});

test('a search by hand that the engine refuses because every site rests answers all_resting, not a bare failure', async () => {
  const { app } = await core({ search: () => Promise.reject(new HttpError(500, '"All providers are throttled"\n', 'http://bazarr/api/providers/episodes?episodeid=9')) });
  const r = await app.inject({ method: 'GET', url: '/api/subtitles/episode/9/search' });
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'all_resting');
  // Any other failure of the engine stays what it was.
  const other = await core({ search: () => Promise.reject(new HttpError(500, '"Episode file not found. Path mapping issue?"', 'http://bazarr/api/providers/episodes?episodeid=9')) });
  const o = await other.app.inject({ method: 'GET', url: '/api/subtitles/episode/9/search' });
  assert.equal(o.statusCode, 500);
  assert.notEqual(o.json().error, 'all_resting');
});

test('State now names the sites that rest, why and until when known, and never calls a site’s rest a fault', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const line = (subtitleSites: Parameters<typeof stateNow>[0]['subtitleSites']) => stateNow({ now: NOW, get: () => null, holds: [], engines: { phase: 'ready' }, subtitleSites }).find((l) => l.machine === 'Subtitle sites');
  const two = line([
    { name: 'OpenSubtitles', why: 'limit', until: '2026-11-13T18:15:03.000Z' },
    { name: 'Wizdom', why: 'site_error', until: null },
  ])!;
  assert.equal(two.state, 'resting: OpenSubtitles (the daily limit, until 18:15 UTC), Wizdom (the site answers with an error, until not known exactly)');
  assert.deepEqual(two.broken ?? [], []);
  assert.equal(line([])!.state, 'none resting');
  assert.match(line(null)!.state, /not known/);
  assert.equal(line(undefined), undefined);
});
