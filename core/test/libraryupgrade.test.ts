import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { openDb } from '../src/db.ts';
import { libraryRoutes } from '../src/routes/library.ts';

// A title that can be watched and has another version on its way is two facts: the list keeps "in the library"
// (with its quality) and says the other separately. The owner saw a film he could watch marked "Downloading 0%":
// 98 films of his library were waiting for a better version, and each was counted as downloading, not as ready.
// Made-up titles only.

async function setup(kind: 'movie' | 'tv', items: unknown[], records: unknown[]) {
  const engine = {
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records };
      if (p === '/movie' || p === '/series') return items;
      throw new Error(`unexpected ${p}`);
    },
  };
  const other = { get: async () => { throw new Error('the other engine is not asked'); } };
  const stack = { engines: () => (kind === 'movie' ? { radarr: engine, sonarr: other } : { radarr: other, sonarr: engine }), bazarr: () => ({ get: async () => ({ data: [] }) }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: { tmdb: () => null } as never, db: openDb(':memory:'), priority: { request() {} } as never, settings: { get: () => ({ contentLanguage: 'en' }) } as never, secrets: { get: () => ({}) } as never });
  const r = await app.inject({ method: 'GET', url: `/api/library/${kind}` });
  assert.equal(r.statusCode, 200, r.body);
  return Object.fromEntries((r.json() as { id: number; status: string; upgrading?: boolean; progress?: number; downloaded: boolean }[]).map((x) => [x.id, x]));
}

test('a film that has a file and another version in the download queue stays "in the library", and says separately that a version is on its way and how far', async () => {
  const rows = await setup(
    'movie',
    [
      { id: 1, title: 'Made-up Film One', year: 2020, tmdbId: 11, hasFile: true, movieFile: { quality: { quality: { name: 'WEBDL-1080p' } } } },
      { id: 2, title: 'Made-up Film Two', year: 2021, tmdbId: 12, hasFile: false },
      { id: 3, title: 'Made-up Film Three', year: 2022, tmdbId: 13, hasFile: true },
    ],
    [
      { id: 91, movieId: 1, title: 'Made.Up.Film.One.2160p', size: 100, sizeleft: 75 },
      { id: 92, movieId: 2, title: 'Made.Up.Film.Two.1080p', size: 100, sizeleft: 50 },
    ],
  );
  assert.equal(rows[1].status, 'downloaded', 'it can be watched: the queue does not hide that');
  assert.equal(rows[1].upgrading, true);
  assert.equal(rows[1].progress, 0.25);
  assert.equal(rows[2].status, 'downloading', 'no file yet: downloading, as before');
  assert.equal(rows[2].upgrading, undefined);
  assert.equal(rows[3].status, 'downloaded');
  assert.equal(rows[3].upgrading, undefined, 'nothing in the queue: nothing is on its way');
});

test('a show with every episode on the disk and a download in the queue stays "in the library"; one that still misses episodes is downloading, as before', async () => {
  const show = (id: number, have: number, total: number) => ({ id, title: `Made-up Show ${id}`, year: 2020, tvdbId: 100 + id, monitored: true, statistics: { episodeFileCount: have, episodeCount: total, totalEpisodeCount: total, sizeOnDisk: 1 } });
  const rows = await setup('tv', [show(1, 8, 8), show(2, 7, 8), show(3, 0, 0)], [
    { id: 93, seriesId: 3, episodeId: 701, title: 'Made.Up.Show.3.S01E01.1080p', size: 100, sizeleft: 100 },
    { id: 91, seriesId: 1, episodeId: 501, title: 'Made.Up.Show.1.S01E01.2160p', size: 100, sizeleft: 100 },
    { id: 92, seriesId: 2, episodeId: 601, title: 'Made.Up.Show.2.S01E08.1080p', size: 100, sizeleft: 100 },
  ]);
  assert.equal(rows[1].status, 'downloaded');
  assert.equal(rows[1].upgrading, true);
  assert.equal(rows[2].status, 'downloading');
  assert.equal(rows[2].upgrading, undefined);
  // Nothing counted for the show yet: a download in the queue is a download, not "another version".
  assert.equal(rows[3].status, 'downloading');
  assert.equal(rows[3].upgrading, undefined);
});
