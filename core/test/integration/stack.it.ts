/**
 * Integration test against the real engine containers (requires Docker).
 *   CINEHARBOR_DATA_DIR=/tmp/x/data IT_LIBRARY=/tmp/x/lib npx tsx test/integration/stack.it.ts
 * Runs setup in no-VPN mode, provisions, then searches and adds a movie and a show.
 */
import assert from 'node:assert/strict';
import { openDb } from '../../src/db.ts';
import { buildServer } from '../../src/server.ts';

const db = openDb(':memory:');
const { app, stack, settings } = await buildServer(db, { logger: false });
settings.update({ libraryRoot: process.env.IT_LIBRARY!, vpn: { provider: 'none' }, devices: ['appletv', 'lg_led', 'chromecast'] });

const t0 = Date.now();
await stack.applyAndWait().catch(async (e: unknown) => {
  console.error((await stack.status()).log.join('\n'));
  throw e;
});
console.log(`apply OK in ${Math.round((Date.now() - t0) / 1000)}s`);
console.log((await stack.status()).log.join('\n'));

// Second run must be idempotent.
await stack.applyAndWait();
console.log('second apply OK');

const e = stack.engines();
for (const c of [e.radarr, e.sonarr]) {
  const profiles = await c.get<{ name: string; cutoff: number; formatItems: { name: string; score: number }[] }[]>('/qualityprofile');
  const p = profiles.filter((x) => x.name === 'CineHarbor');
  assert.equal(p.length, 1, 'exactly one CineHarbor profile');
  assert.equal(p[0].formatItems.find((f) => f.name === 'CH: DV without HDR fallback')?.score, -10000);
  const clients = await c.get<{ name: string }[]>('/downloadclient');
  assert.equal(clients.filter((x) => x.name === 'CineHarbor qBittorrent').length, 1);
}
const indexers = await e.prowlarr.get<{ definitionName: string }[]>('/indexer');
console.log('indexers:', indexers.map((i) => i.definitionName).join(', '));
const apps = await e.prowlarr.get<{ name: string }[]>('/applications');
assert.deepEqual(apps.map((a) => a.name).sort(), ['Radarr', 'Sonarr']);

const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const r = await app.inject({ method, url, payload });
  if (r.statusCode >= 400) throw new Error(`${url} → ${r.statusCode} ${r.body}`);
  return r.json();
};

const movies = await inject('GET', '/api/search?kind=movie&q=Dune%20Part%20Two');
console.log('movie search:', movies.slice(0, 2).map((m: { title: string; year: number; imdbRating: number }) => `${m.title} (${m.year}) IMDb ${m.imdbRating}`));
assert.ok(movies.length > 0);
const added = await inject('POST', '/api/library/movie', { tmdbId: movies[0].tmdbId });
assert.equal(added.inLibrary, true);

const shows = await inject('GET', '/api/search?kind=tv&q=Severance');
console.log('tv search:', shows.slice(0, 2).map((m: { title: string; year: number }) => `${m.title} (${m.year})`));
const addedShow = await inject('POST', '/api/library/tv', { tvdbId: shows[0].tvdbId, monitor: 'latestSeason' });
assert.equal(addedShow.inLibrary, true);

const lib = await inject('GET', '/api/library/movie');
assert.equal(lib.length, 1);
const activity = await inject('GET', '/api/activity');
console.log('activity items:', activity.items.length);
console.log('ALL INTEGRATION CHECKS PASSED');
await app.close();
