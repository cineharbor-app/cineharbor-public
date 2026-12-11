import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { Discovery } from '../src/discovery/discovery.ts';
import { DEFAULT_RULES } from '../src/settings.ts';
import type { CandidateInput } from '../src/discovery/candidates.ts';

const input = (tmdbId: number, decision: 'download' | 'skip'): CandidateInput => ({
  kind: 'movie', tmdbId, imdbId: `tt${tmdbId}`, tvdbId: null, title: `Movie ${tmdbId}`, titleHe: null, year: 2026, overview: null,
  overviewHe: null, posterPath: null, backdropPath: null, genres: [], networks: [], originalLanguage: 'en', releaseDate: '2026-10-01',
  popularity: 10, imdbRating: 6.0, imdbVotes: 5000, decision, reasons: decision === 'skip' ? [{ code: 'rating_below' } as never] : [],
});

/** Hand-written Radarr that records the movies it is asked to add; `hold` keeps one existence check waiting. */
function fakeRadarr(hold?: { tmdbId: number; until: Promise<void> }) {
  const posts: number[] = [];
  const radarr = {
    async get(p: string) {
      if (hold && p === `/movie?tmdbId=${hold.tmdbId}`) await hold.until;
      if (p.startsWith('/movie?tmdbId=')) return [];
      if (p.startsWith('/movie/lookup/tmdb')) return { tmdbId: Number(p.split('=')[1]), title: 'x' };
      if (p === '/qualityprofile') return [{ id: 1, name: 'CineHarbor' }];
      throw new Error(`unexpected GET ${p}`);
    },
    async post(_p: string, body: { tmdbId: number }) {
      posts.push(body.tmdbId);
      return { id: 100 + body.tmdbId };
    },
  };
  return { radarr, posts };
}

const settings = { get: () => ({ rules: DEFAULT_RULES, libraryRoot: null }) };

test('a title turned back to skip by a rules save while the add loop runs is not added', async () => {
  const db = openDb(':memory:');
  let release: () => void = () => {};
  const { radarr, posts } = fakeRadarr({ tmdbId: 1, until: new Promise<void>((r) => (release = r)) });
  const d = new Discovery(db, settings as never, { get: () => ({}) } as never, { engines: () => ({ radarr, sonarr: {} }) } as never);
  // A loosened rule approved two titles, and the save started the add loop.
  d.candidates.upsert(input(1, 'download'));
  const second = d.candidates.upsert(input(2, 'download'));
  const loop = d.addApproved();
  await new Promise((r) => setTimeout(r, 10));
  // While Radarr is slow on the first one, the owner tightens the rule again.
  d.candidates.upsert(input(2, 'skip'));
  release();
  await loop;
  assert.deepEqual(posts, [1]);
  assert.equal(d.candidates.get(second.id)!.status, 'new');
});

test('a title dismissed while the add loop runs is not added', async () => {
  const db = openDb(':memory:');
  let release: () => void = () => {};
  const { radarr, posts } = fakeRadarr({ tmdbId: 1, until: new Promise<void>((r) => (release = r)) });
  const d = new Discovery(db, settings as never, { get: () => ({}) } as never, { engines: () => ({ radarr, sonarr: {} }) } as never);
  d.candidates.upsert(input(1, 'download'));
  const second = d.candidates.upsert(input(2, 'download'));
  const loop = d.addApproved();
  await new Promise((r) => setTimeout(r, 10));
  d.candidates.setStatus(second.id, 'dismissed');
  release();
  await loop;
  assert.deepEqual(posts, [1]);
  assert.equal(d.candidates.get(second.id)!.status, 'dismissed');
});

/** A Discovery with one title approved by an earlier run whose add failed (the engines were down then). */
function withFailedAdd() {
  const { radarr, posts } = fakeRadarr();
  const d = new Discovery(openDb(':memory:'), settings as never, { get: () => ({ tmdbApiKey: 'k' }) } as never, { engines: () => ({ radarr, sonarr: {} }) } as never);
  const c = d.candidates.upsert({ ...input(42, 'download'), imdbRating: 7.5, imdbVotes: 50000 });
  d.candidates.setStatus(c.id, 'failed', null, 'engines_not_ready');
  return { d, posts };
}

test('a failed ratings download does not stop the run from adding titles already approved', async () => {
  const { d, posts } = withFailedAdd();
  const fake = d as unknown as { tmdb: () => unknown; refreshRatings: () => Promise<void> };
  fake.tmdb = () => ({ discover: async () => [] });
  fake.refreshRatings = async () => {
    throw new Error('IMDb ratings download failed: 503');
  };
  await d.runAndWait();
  assert.deepEqual(posts, [42]);
  assert.equal(d.status().lastError, 'IMDb ratings download failed: 503', 'the owner still sees what failed');
  assert.equal(d.status().lastResult?.added, 1);
});

test('one failed TMDB title out of many does not stop the run from adding approved titles', async () => {
  const { d, posts } = withFailedAdd();
  const fake = d as unknown as { tmdb: () => unknown; refreshRatings: () => Promise<void> };
  fake.refreshRatings = async () => {};
  const asked: number[] = [];
  fake.tmdb = () => ({
    discover: async (kind: string) => (kind === 'movie' ? Array.from({ length: 30 }, (_, i) => ({ id: 1000 + i })) : []),
    movie: async (id: number) => {
      asked.push(id);
      if (id === 1007) throw new Error('HTTP 504');
      return { id, title: `Movie ${id}`, genres: [], release_date: '2026-10-01', popularity: 1, overview: '', poster_path: null, backdrop_path: null, original_language: 'en' };
    },
  });
  await d.runAndWait();
  assert.deepEqual(posts.filter((id) => id === 42), [42]);
  assert.equal(asked.length, 30, 'every other title is still read');
  assert.equal(d.status().lastError, null, 'one title is simply tried again next run');
});

test('a run where TMDB could read none of the titles shows it as the last error', async () => {
  const { d, posts } = withFailedAdd();
  const fake = d as unknown as { tmdb: () => unknown; refreshRatings: () => Promise<void> };
  fake.refreshRatings = async () => {};
  // TMDB answers the list, then refuses every title (too many requests, or the network dropped).
  fake.tmdb = () => ({
    discover: async (kind: string) => (kind === 'movie' ? Array.from({ length: 30 }, (_, i) => ({ id: 1000 + i })) : []),
    movie: async () => {
      throw new Error('HTTP 429');
    },
  });
  await d.runAndWait();
  assert.deepEqual(posts, [42], 'the titles approved earlier are still added');
  assert.equal(d.status().lastError, '30 titles could not be read from TMDB');
  assert.equal(d.status().lastResult?.added, 1);
});
