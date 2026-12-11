import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropFolders, underRoot } from '../src/plex/dropfolders.ts';
import { GoneFolders } from '../src/plex/gonefolders.ts';
import { oneFolderWriter, BUSY } from '../src/plex/folderwriter.ts';
import type { PlexSection } from '../src/plex/plex.ts';
import { standInPlex } from './standinplex.ts';

// Plex replaces a library's whole folder list on each change: two writers at once each send the list they read, and
// the second one's list undoes the first one's change.

const films = (): PlexSection[] => [
  { key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies', '/Volumes/Oldname/CineHarbor/Movies'] },
];

const later = <T>(ms: number, f: () => Promise<T>) => new Promise<T>((r, j) => setTimeout(() => f().then(r, j), ms));

// Each Plex read takes 30 ms. The add starts at 40 ms (inside the removal's read-then-send) or at 100 ms (after the
// removal sent its list, with the library the add's caller read before it).
for (const at of [40, 100]) {
  test(`a disk's folders taken out of Plex while another disk's folder is added to the same library: both changes hold (add at ${at} ms)`, async () => {
    const plex = standInPlex(films());
    try {
      const c = await plex.start();
      // The caller of the add read the library before the removal began (as the Plex libraries route does).
      const seen = (await c.sections())[0];
      plex.slow(30);
      const [r] = await Promise.all([dropFolders(c, (f) => underRoot(f, '/Volumes/Second/CineHarbor')), later(at, () => c.addFolder(seen, '/Volumes/Third/CineHarbor/Movies'))]);
      assert.equal(r.outcome, 'done');
      assert.deepEqual(plex.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Oldname/CineHarbor/Movies', '/Volumes/Third/CineHarbor/Movies']);
    } finally {
      plex.stop();
    }
  });

  test(`a gone disk's folder taken out of Plex while a library disk's folder is added to the same library: both changes hold (add at ${at} ms)`, async () => {
    const plex = standInPlex(films());
    try {
      const c = await plex.start();
      const g = new GoneFolders({
        plex: () => c,
        libraryRoots: () => ['/Volumes/Main/CineHarbor', '/Volumes/Second/CineHarbor'],
        remembered: () => [{ root: '/Volumes/Main/CineHarbor', uuid: 'A' }, { root: '/Volumes/Second/CineHarbor', uuid: 'B' }],
        volumes: async () => [{ name: 'Main', uuid: 'A', mountPoint: '/Volumes/Main' }, { name: 'Second', uuid: 'B', mountPoint: '/Volumes/Second' }],
        mounted: (p) => p === '/Volumes/Main' || p === '/Volumes/Second',
        state: { get: () => null, set: () => {} },
        log: () => {},
      });
      const seen = (await c.sections())[0];
      plex.slow(30);
      const [r] = await Promise.all([g.remove('1', '/Volumes/Oldname/CineHarbor/Movies'), later(at, () => c.addFolder(seen, '/Volumes/Third/CineHarbor/Movies'))]);
      assert.equal(r.outcome, 'done');
      assert.deepEqual(plex.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies', '/Volumes/Third/CineHarbor/Movies']);
    } finally {
      plex.stop();
    }
  });
}

test('a writer that waited too long for its turn gives up as busy, and the one after it still gets its turn', async () => {
  let open!: () => void;
  const first = oneFolderWriter(() => new Promise<string>((r) => (open = () => r('first'))));
  await assert.rejects(() => oneFolderWriter(async () => 'never', { waitMs: 20 }), new RegExp(BUSY));
  const third = oneFolderWriter(async () => 'third');
  open();
  assert.equal(await first, 'first');
  assert.equal(await third, 'third');
});

test('a turn that never ends lets the next writer go after its hold limit', async () => {
  const stuck = oneFolderWriter(() => new Promise<void>(() => {}), { holdMs: 30 });
  void stuck;
  const t0 = Date.now();
  assert.equal(await oneFolderWriter(async () => 'next'), 'next');
  assert.ok(Date.now() - t0 < 5_000);
});
