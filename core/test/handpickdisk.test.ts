import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setDiskTakesTitles, setListedDisks } from '../src/engines/disklist.ts';
import { packCopyWaits } from '../src/engines/seriespacks.ts';
import { MANUAL_MS, manualLife, manualSent, MANUAL_KEY } from '../src/engines/manualimport.ts';

const engines = (paths: { series?: string; movie?: string } | 'silent') => ({
  engines: () => {
    const get = async (p: string) => {
      if (paths === 'silent') throw new Error('no answer');
      assert.match(p, /^\/parse\?title=/);
      return { series: paths.series ? { path: paths.series } : undefined, movie: paths.movie ? { path: paths.movie } : undefined };
    };
    return { sonarr: { get }, radarr: { get } };
  },
});

test('a pack’s copy into a show on another disk waits until nobody watches; a show on Main does not wait', async () => {
  const now = Date.now();
  const watching = { get: <T>(k: string) => (k === 'viewing.state' ? ({ read: { seen: 'playing', at: now } } as T) : null) };
  const nobody = { get: <T>(k: string) => (k === 'viewing.state' ? ({ read: { seen: 'nobody', at: now }, endedAt: now - 3_600_000 } as T) : null) };
  const sonarr = (path: string | null) => ({ sonarr: { get: async <R>() => (path === null ? Promise.reject(new Error('no answer')) : ({ path } as R)) } });
  setListedDisks(() => ['two']);
  setDiskTakesTitles(() => true);
  try {
    assert.equal(await packCopyWaits(sonarr('/disks/two/TV/S'), watching as never, 1), true);
    assert.equal(await packCopyWaits(sonarr(null), watching as never, 1), true, 'a show not read waits too');
    assert.equal(await packCopyWaits(sonarr('/data/TV/S'), watching as never, 1), false);
    assert.equal(await packCopyWaits(sonarr('/disks/two/TV/S'), nobody as never, 1), false);
    setDiskTakesTitles(() => false);
    assert.equal(await packCopyWaits(sonarr('/disks/two/TV/S'), watching as never, 1), false, 'before stage (b) nothing changes');
  } finally {
    setDiskTakesTitles(() => false);
    setListedDisks(() => []);
  }
});

test('a big import to another disk counts as under way until its copy can have ended, so it is not sent twice', () => {
  assert.equal(manualLife({}), MANUAL_MS);
  // 67 GB at 60 MB/s: about 19 minutes, and 5 more.
  assert.ok(manualLife({ bytes: 67e9 }) > 23 * 60_000);
  const at = Date.now() - 20 * 60_000;
  const store = { get: <T>(k: string) => (k === MANUAL_KEY ? ([{ hash: 'abc', kind: 'tv', at, files: 9, bytes: 67e9 }] as T) : null), set: () => {} };
  assert.ok(manualSent(store, 'ABC'));
});
