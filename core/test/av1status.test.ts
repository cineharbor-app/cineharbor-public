// The lesson about AV1 inside the mini player's status: it learns from the reads the status makes anyway, and Plex
// is asked nothing else. Plex is a stand-in; every name is made up. The clock is the test's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-av1status-'));
const { nowPlaying, conversionsSettled, forgetConversions } = await import('../src/tv/remote.ts');
const { forgetAv1Reads, lessonOf } = await import('../src/tv/av1lesson.ts');

const HOME = [10, 0, 0, 23].join('.');
const T0 = Date.UTC(2026, 10, 15, 20, 0, 0);

test("a TV that Core follows is learned as playing AV1 from the status's own reads: the sessions, Plex's list of conversions, the item's details; Plex is asked nothing else", async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  forgetConversions();
  forgetAv1Reads();
  const m = new Map<string, unknown>([['tvs', [{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1' }]]]);
  const state = { get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
  const asked: string[] = [];
  let reads = 0;
  const plex = {
    players: async () => [{ id: 'P1', name: 'Den box', product: 'Plex HTPC' }],
    raw: async (p: string) => {
      asked.push(p);
      // Only the entry Core's own progress reports make; the film moves on a minute at each read.
      if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '55', viewOffset: 600_000 + 60_000 * reads++, duration: 7_200_000, Player: { machineIdentifier: 'cineharbor-tv-P1', state: 'playing' } }] } };
      if (p === '/transcode/sessions') return { MediaContainer: {} };
      if (p === '/library/metadata/55') return { MediaContainer: { Metadata: [{ ratingKey: '55', type: 'movie', title: 'The Copper Kettle', duration: 7_200_000, Media: [{ videoCodec: 'av1', Part: [{ id: 1 }] }] }] } };
      return assert.fail(`Plex was asked something new: ${p}`);
    },
  };
  // The first status starts the read of Plex's list (it is never waited for): it teaches nothing yet.
  await nowPlaying(plex as never, state as never);
  await conversionsSettled();
  for (let i = 0; i < 3; i++) {
    assert.equal(lessonOf(state, 'P1'), null);
    t.mock.timers.tick(60_000);
    // (Two statuses each time: the first finds the kept list too old and starts a read, the second has it.)
    await nowPlaying(plex as never, state as never);
    await conversionsSettled();
    await nowPlaying(plex as never, state as never);
  }
  assert.equal(lessonOf(state, 'P1'), 'yes');
  assert.deepEqual([...new Set(asked)].sort(), ['/library/metadata/55', '/status/sessions', '/transcode/sessions']);
  // As often as before: the sessions once a status, the list once a round of statuses, the item once in two minutes.
  assert.equal(asked.filter((p) => p === '/status/sessions').length, 7);
  assert.equal(asked.filter((p) => p === '/transcode/sessions').length, 4);
  assert.equal(asked.filter((p) => p === '/library/metadata/55').length, 2);
});
