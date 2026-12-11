import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { ManualPriority } from '../src/engines/priority.ts';

test('manual requests jump to the top of the queue, newest on top, each torrent moved once', async () => {
  const moved: string[] = [];
  const radarrQueue = [{ movieId: 1, downloadId: 'AAA' }, { movieId: 2, downloadId: 'BBB' }];
  const sonarrQueue = [{ seriesId: 10, episodeId: 100, downloadId: 'CCC' }, { seriesId: 11, episodeId: 110, downloadId: 'DDD' }];
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      radarr: { get: async () => ({ records: radarrQueue }) },
      sonarr: { get: async () => ({ records: sonarrQueue }) },
      qbit: { move: async (h: string, w: string) => void moved.push(`${h}:${w}`) },
    }),
  };
  const p = new ManualPriority(stack as never, new StateStore(openDb(':memory:')));
  p.request('movie', [2]);
  await new Promise((r) => setTimeout(r, 5));
  p.request('series', [10]); // newer → should end up on top (moved last)
  assert.equal(await p.tick(), 2);
  assert.deepEqual(moved, ['bbb:top', 'ccc:top']);
  // Already moved: the user may reorder by hand afterwards without us undoing it.
  assert.equal(await p.tick(), 0);
  // Automatically added items (movie 1, series 11) were never touched.
  assert.ok(!moved.some((m) => m.startsWith('aaa') || m.startsWith('ddd')));
});

test('two priority rounds asked at the same moment (the timer and a tick right after a request) move each download once', async () => {
  const moved: string[] = [];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      radarr: { get: async () => (await wait(5), { records: [{ movieId: 1, downloadId: 'AAA' }] }) },
      sonarr: { get: async () => ({ records: [] }) },
      // qBittorrent takes a moment: the second round used to read "not moved yet" meanwhile.
      qbit: { move: async (h: string, w: string) => (await wait(10), void moved.push(`${h}:${w}`)) },
    }),
  };
  const p = new ManualPriority(stack as never, new StateStore(openDb(':memory:')));
  p.request('movie', [1]);
  await Promise.all([p.tick(), p.tick()]);
  assert.deepEqual(moved, ['aaa:top'], 'moved to the top twice: a second move undoes what the owner reordered by hand in between');
});
