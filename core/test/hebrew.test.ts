import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../src/db.ts';

test('Hebrew titles come from TMDB once, then from the cache', async () => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls++;
    res.setHeader('content-type', 'application/json');
    const id = req.url!.match(/\/(movie|tv)\/(\d+)\/translations/)?.[2];
    res.end(JSON.stringify({ translations: id === '1' ? [{ iso_639_1: 'he', data: { title: 'פארגו', overview: 'תקציר' } }] : [] }));
  });
  await new Promise<void>((r) => server.listen(0, r));
  process.env.CINEHARBOR_TMDB_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { TmdbClient } = await import('../src/discovery/tmdb.ts');
  const { hebrewFor } = await import('../src/discovery/hebrew.ts');
  const db = openDb(':memory:');
  const tmdb = new TmdbClient('k');
  const a = await hebrewFor(db, tmdb, 'tv', [1, 2, undefined]);
  assert.deepEqual({ ...a.get(1) }, { titleHe: 'פארגו', overviewHe: 'תקציר' });
  assert.deepEqual({ ...a.get(2) }, { titleHe: null, overviewHe: null }, 'no Hebrew → cached as empty');
  const before = calls;
  await hebrewFor(db, tmdb, 'tv', [1, 2]);
  assert.equal(calls, before, 'second call served from cache');
  server.close();
});

test('a title TMDB had no Hebrew for is asked about again after a week', async () => {
  const { hebrewFor } = await import('../src/discovery/hebrew.ts');
  const db = openDb(':memory:');
  let hebrewNow = false;
  const tmdb = { translations: async () => ({ translations: hebrewNow ? [{ iso_639_1: 'he', data: { title: 'סדרה', overview: 'תקציר' } }] : [] }) };
  assert.deepEqual({ ...(await hebrewFor(db, tmdb as never, 'tv', [7])).get(7) }, { titleHe: null, overviewHe: null });
  hebrewNow = true; // TMDB got the translation later
  assert.equal((await hebrewFor(db, tmdb as never, 'tv', [7])).get(7)?.titleHe, null, 'within a week the empty answer is kept');
  db.prepare(`UPDATE translations SET fetched_at = datetime('now', '-8 days')`).run();
  assert.equal((await hebrewFor(db, tmdb as never, 'tv', [7])).get(7)?.titleHe, 'סדרה');
});

test('titles never asked about come before titles asked again after a week', async () => {
  const { hebrewFor } = await import('../src/discovery/hebrew.ts');
  const db = openDb(':memory:');
  const asked: number[] = [];
  const tmdb = { translations: async (_kind: string, id: number) => (asked.push(id), { translations: [] }) };
  await hebrewFor(db, tmdb as never, 'movie', [1, 2]);
  db.prepare(`UPDATE translations SET fetched_at = datetime('now', '-8 days')`).run();
  asked.length = 0;
  // A big library: the two old empty answers are listed before a title just added, and only one lookup is allowed.
  await hebrewFor(db, tmdb as never, 'movie', [1, 2, 3], 1);
  assert.deepEqual(asked, [3]);
});
