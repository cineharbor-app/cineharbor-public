import { test } from 'node:test';
import assert from 'node:assert/strict';

// Where Plex says a title was stopped, for the watch button's label ("Continue from 41:15") and the sheet's
// "From 41:15 / From the start" (core/src/plex/plex.ts `plexPositions`, route GET /api/plex/positions).

const MIN = 60_000;
/** A Plex with one film and one show; `reads` counts the reads of a whole library (what a page open must not cost). */
function fakePlex() {
  let reads = 0;
  const meta: Record<string, { viewOffset?: number; duration?: number }> = { '101': { viewOffset: 41 * MIN + 15_000, duration: 120 * MIN } };
  const client = {
    sections: async () => [
      { key: '1', type: 'movie', title: 'Films' },
      { key: '2', type: 'show', title: 'Shows' },
    ],
    items: async (key: string) => {
      reads++;
      return key === '1' ? [{ ratingKey: '101', Guid: [{ id: 'tmdb://900007' }] }] : [{ ratingKey: '200', Guid: [{ id: 'tvdb://800042' }] }];
    },
    machineId: async () => 'srv',
    search: async () => [],
    position: async (key: string) => meta[key] ?? {},
    episodes: async () => [
      { ratingKey: '201', parentIndex: 1, index: 1, viewOffset: 30_000, duration: 50 * MIN },
      { ratingKey: '202', parentIndex: 1, index: 2, viewOffset: 12 * MIN, duration: 50 * MIN },
      { ratingKey: '203', parentIndex: 1, index: 3, viewOffset: 49 * MIN, duration: 50 * MIN },
      { ratingKey: '204', parentIndex: 2, index: 1, duration: 50 * MIN },
    ],
  };
  return { client, reads: () => reads };
}

test('the position of a film and of each episode of a show, as Plex keeps it: two minutes or more, and not in the credits (as a play on a TV goes on from it)', async () => {
  const { plexPositions, forgetPlexIndex } = await import('../src/plex/plex.ts');
  forgetPlexIndex();
  const p = fakePlex();
  assert.deepEqual(await plexPositions(p.client as never, { kind: 'movie', tmdb: '900007' }, true), { known: true, movie: { offsetMs: 41 * MIN + 15_000, durationMs: 120 * MIN }, playable: true });
  const show = await plexPositions(p.client as never, { kind: 'show', tvdb: '800042' }, true);
  assert.deepEqual(show.known && show.episodes, [{ season: 1, episode: 2, offsetMs: 12 * MIN, durationMs: 50 * MIN }]);
  assert.deepEqual(await plexPositions(p.client as never, { kind: 'movie', tmdb: '1' }, true), { known: false }, 'not in Plex: not known');
});

test('a page open never costs Plex a read of its whole library: with no index yet the position is not known, and the sheet’s open asks with the read allowed', async () => {
  const { plexPositions, forgetPlexIndex } = await import('../src/plex/plex.ts');
  forgetPlexIndex();
  const p = fakePlex();
  assert.deepEqual(await plexPositions(p.client as never, { kind: 'movie', tmdb: '900007' }, false), { known: false });
  assert.equal(p.reads(), 0);
  await plexPositions(p.client as never, { kind: 'movie', tmdb: '900007' }, true);
  assert.equal(p.reads(), 2);
  // Built: a page open now reads it without another library read.
  assert.equal((await plexPositions(p.client as never, { kind: 'movie', tmdb: '900007' }, false)).known, true);
  assert.equal(p.reads(), 2);
});

test('an episode the engine calls downloading or missing but Plex can play has a Watch button on the show’s page', async () => {
  // Plex lists every episode it can play, with or without a position: the page shows a Watch button for each of them,
  // whatever the engines say (on 21 November the engine called a watched 1080p episode "Downloading 100%" during a move,
  // and the show's page had no way to play it; "Recently watched" played Plex's item all along).
  const { plexPositions, forgetPlexIndex } = await import('../src/plex/plex.ts');
  forgetPlexIndex();
  const p = fakePlex();
  const show = await plexPositions(p.client as never, { kind: 'show', tvdb: '800042' }, true);
  assert.deepEqual(show.known && show.playable, [
    { season: 1, episode: 1 },
    { season: 1, episode: 2 },
    { season: 1, episode: 3 },
    { season: 2, episode: 1 },
  ]);
  const { watchable } = await import('../../web/src/watchable.ts');
  // Downloading, missing, waiting for import: Plex has it, so it has its Watch button; the download line stays beside it.
  for (const status of ['downloading', 'wanted', 'skipped'] as const) assert.equal(watchable(status, true), true, status);
  assert.equal(watchable('downloaded', false), true, 'a file the engine has keeps its button (Plex may not have scanned it yet)');
  assert.equal(watchable('wanted', false), false);
  assert.equal(watchable('upcoming', false), false);
});
