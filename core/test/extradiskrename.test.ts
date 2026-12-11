// The real rename-back of a library disk, over a stand-in `df` and `diskutil` (there are none on Linux).
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-extra-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const mountsFile = path.join(tmp, 'mounts');
const uuidsFile = path.join(tmp, 'uuids');
const renames = path.join(tmp, 'renames');
fs.writeFileSync(path.join(bin, 'df'), `#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\nn=10; while IFS= read -r m; do n=$((n+1)); echo "/dev/disk$n 100 10 90 10% $m"; done < '${mountsFile}'\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'mount'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'diskutil'), `#!/bin/sh\nif [ "$1" = rename ]; then echo "$2 -> $3" >> '${renames}'; exit 0; fi\nif [ "$1" = info ]; then u=$(grep -F "$3=" '${uuidsFile}' | head -1 | cut -d= -f2); echo "<key>VolumeUUID</key><string>$u</string>"; fi\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

function setup(t: import('node:test').TestContext, mounts: string[], uuids: Record<string, string>, folders: string[]) {
  fs.writeFileSync(mountsFile, mounts.join('\n') + '\n');
  fs.writeFileSync(uuidsFile, Object.entries(uuids).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  fs.rmSync(renames, { force: true });
  const real = fs.existsSync;
  t.mock.method(fs, 'existsSync', (p: string) => (String(p).startsWith('/Volumes/') ? folders.includes(String(p)) : real(p)));
}
const renamed = () => (fs.existsSync(renames) ? fs.readFileSync(renames, 'utf8').trim().split('\n') : []);

async function make(main: string, extra: string, notTheLibrary: string[] = []) {
  const { StackManager } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: main, libraryDisks: [{ slug: 'x', name: 'x', root: extra }], vpn: { provider: 'none' } }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as unknown as { restoreDiskName: (r: string, e?: boolean) => Promise<string | null>; restoreDiskNames: (wait?: number) => Promise<{ root: string; name: string }[]>; notTheLibrary: () => string[]; log: (m: string) => void; rememberExtraDisk: (r: string) => Promise<void> };
  sm.notTheLibrary = () => notTheLibrary;
  return sm;
}

test('an extra library disk is missing and the main disk is mounted as "<its name> 1": the main disk is never renamed into its place', async (t) => {
  setup(t, ['/Volumes/Fast SSD 1'], { '/Volumes/Fast SSD 1': 'MAIN' }, ['/Volumes/Fast SSD 1/CineHarbor/Movies', '/Volumes/Fast SSD 1/CineHarbor/TV', '/Volumes/Fast SSD 1/CineHarbor/.downloads']);
  const sm = await make('/Volumes/Fast SSD 1/CineHarbor', '/Volumes/Fast SSD/CineHarbor');
  await sm.restoreDiskName('/Volumes/Fast SSD/CineHarbor', true);
  assert.deepEqual(renamed(), []);
});

test('an extra library disk back as "<name> 1" is renamed back only when it is the very disk remembered (by volume id), and not when the id cannot be read', async (t) => {
  setup(t, ['/Volumes/Library', '/Volumes/Fast SSD 1'], { '/Volumes/Fast SSD 1': 'OTHER', '/Volumes/Fast SSD': 'EXTRA' }, ['/Volumes/Library/CineHarbor/Movies', '/Volumes/Fast SSD 1/CineHarbor/TV']);
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  fs.writeFileSync(path.join(STACK_DIR, 'extra-disks.json'), JSON.stringify({ '/Volumes/Fast SSD/CineHarbor': 'EXTRA' }));
  const sm = await make('/Volumes/Library/CineHarbor', '/Volumes/Fast SSD/CineHarbor');
  t.mock.method(globalThis, 'setTimeout', (fn: () => void) => { fn(); return 0 as never; });
  await sm.restoreDiskName('/Volumes/Fast SSD/CineHarbor', true);
  assert.deepEqual(renamed(), [], 'another disk');
  // The Mac does not say which disk it is (diskutil busy): "could not find out" means "do not".
  fs.writeFileSync(uuidsFile, '\n');
  await sm.restoreDiskName('/Volumes/Fast SSD/CineHarbor', true);
  assert.deepEqual(renamed(), [], 'a disk that cannot be identified');
  fs.writeFileSync(uuidsFile, '/Volumes/Fast SSD 1=EXTRA\n');
  await sm.restoreDiskName('/Volumes/Fast SSD/CineHarbor', true);
  assert.deepEqual(renamed(), ['/Volumes/Fast SSD 1 -> Fast SSD']);
});

test('the target of a library copy is never taken for an extra library disk under another name', async (t) => {
  setup(t, ['/Volumes/Library', '/Volumes/Fast SSD 2'], {}, ['/Volumes/Fast SSD 2/CineHarbor/Movies', '/Volumes/Fast SSD 2/CineHarbor/TV', '/Volumes/Fast SSD 2/CineHarbor/.downloads']);
  const sm = await make('/Volumes/Library/CineHarbor', '/Volumes/Fast SSD/CineHarbor', ['/Volumes/Fast SSD 2']);
  await sm.restoreDiskName('/Volumes/Fast SSD/CineHarbor', true);
  assert.deepEqual(renamed(), []);
});

test('two extra library disks remembered at the same moment both keep their volume ids', async (t) => {
  setup(t, [], { '/Volumes/A': 'UA', '/Volumes/B': 'UB' }, []);
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  fs.rmSync(path.join(STACK_DIR, 'extra-disks.json'), { force: true });
  const sm = await make('/Volumes/Library/CineHarbor', '/Volumes/A/CineHarbor');
  await Promise.all([sm.rememberExtraDisk('/Volumes/A/CineHarbor'), sm.rememberExtraDisk('/Volumes/B/CineHarbor')]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(STACK_DIR, 'extra-disks.json'), 'utf8')), { '/Volumes/A/CineHarbor': 'UA', '/Volumes/B/CineHarbor': 'UB' });
});

test('an extra library disk that could not be given its name back is answered under the name it is mounted as; another disk with its folders is not', async (t) => {
  setup(t, ['/Volumes/Library', '/Volumes/Fast SSD 1'], { '/Volumes/Fast SSD 1': 'EXTRA' }, ['/Volumes/Library/CineHarbor/Movies', '/Volumes/Fast SSD 1/CineHarbor/TV']);
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  fs.writeFileSync(path.join(STACK_DIR, 'extra-disks.json'), JSON.stringify({ '/Volumes/Fast SSD/CineHarbor': 'EXTRA' }));
  const sm = await make('/Volumes/Library/CineHarbor', '/Volumes/Fast SSD/CineHarbor');
  t.mock.method(globalThis, 'setTimeout', (fn: () => void) => { fn(); return 0 as never; });
  // The rename is asked for, but the disk does not come up under its name (here: never).
  assert.deepEqual(await sm.restoreDiskNames(), [{ root: '/Volumes/Fast SSD/CineHarbor', name: 'Fast SSD 1' }]);
  assert.deepEqual(renamed(), ['/Volumes/Fast SSD 1 -> Fast SSD']);
  // A disk with the library's folders that is known to be another disk: not renamed, and not called the library disk.
  fs.writeFileSync(uuidsFile, '/Volumes/Fast SSD 1=OTHER\n');
  fs.rmSync(renames, { force: true });
  assert.deepEqual(await sm.restoreDiskNames(), []);
  assert.deepEqual(renamed(), []);
});

test('after each rename the rename-back waits as many seconds as it was asked for: a request\'s 3, the engines\' start 10', async (t) => {
  // Two library disks back as "<name> 1" whose rename does not take (a ghost folder holds the name).
  setup(t, ['/Volumes/Media 1', '/Volumes/Quick 1'], {}, ['/Volumes/Media 1/CineHarbor/Movies', '/Volumes/Media 1/CineHarbor/.downloads', '/Volumes/Quick 1/CineHarbor/TV']);
  const sm = await make('/Volumes/Media/CineHarbor', '/Volumes/Quick/CineHarbor');
  (sm as unknown as { log: (m: string) => void }).log = () => {};
  // Each second of waiting is counted, not spent.
  let waits = 0;
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number) => {
    if (ms === 1000) waits++;
    fn();
    return 0 as never;
  });
  const still = [
    { root: '/Volumes/Media/CineHarbor', name: 'Media 1' },
    { root: '/Volumes/Quick/CineHarbor', name: 'Quick 1' },
  ];
  assert.deepEqual(await sm.restoreDiskNames(3), still);
  assert.equal(waits, 6, 'three seconds after each of the two renames');
  assert.deepEqual(renamed(), ['/Volumes/Media 1 -> Media', '/Volumes/Quick 1 -> Quick']);
  waits = 0;
  assert.deepEqual(await sm.restoreDiskNames(), still);
  assert.equal(waits, 20, 'ten seconds after each of the two renames');
});

test('a look for library disks under another name renames nothing and keeps the rename-back\'s guards: never a copy\'s target, never a disk whose id says it is another one', async (t) => {
  setup(t, ['/Volumes/Library 1', '/Volumes/Fast SSD 1'], { '/Volumes/Library 1': 'LIB', '/Volumes/Fast SSD 1': 'OTHER' }, ['/Volumes/Library 1/CineHarbor/Movies', '/Volumes/Library 1/CineHarbor/.downloads', '/Volumes/Fast SSD 1/CineHarbor/TV']);
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  fs.writeFileSync(path.join(STACK_DIR, 'library-disk.json'), JSON.stringify({ root: '/Volumes/Library/CineHarbor', uuid: 'LIB' }));
  fs.writeFileSync(path.join(STACK_DIR, 'extra-disks.json'), JSON.stringify({ '/Volumes/Fast SSD/CineHarbor': 'EXTRA' }));
  const sm = (await make('/Volumes/Library/CineHarbor', '/Volumes/Fast SSD/CineHarbor')) as unknown as { seenUnderOtherName: () => Promise<{ root: string; name: string }[]>; notTheLibrary: () => string[] };
  // The main disk is seen (its id matches); "Fast SSD 1" has the extra disk's folders but another id: not it.
  assert.deepEqual(await sm.seenUnderOtherName(), [{ root: '/Volumes/Library/CineHarbor', name: 'Library 1' }]);
  // The extra disk whose remembered id cannot be read right now is what is seen there (as the rename-back answers).
  fs.writeFileSync(uuidsFile, '/Volumes/Library 1=LIB\n');
  assert.deepEqual(await sm.seenUnderOtherName(), [
    { root: '/Volumes/Library/CineHarbor', name: 'Library 1' },
    { root: '/Volumes/Fast SSD/CineHarbor', name: 'Fast SSD 1' },
  ]);
  // A library copy's target is never taken for the library disk.
  sm.notTheLibrary = () => ['/Volumes/Library 1'];
  assert.deepEqual(await sm.seenUnderOtherName(), [{ root: '/Volumes/Fast SSD/CineHarbor', name: 'Fast SSD 1' }]);
  assert.deepEqual(renamed(), []);
});

test('an extra library disk whose remembered id cannot be read right now is not renamed, and is answered under the name it is mounted as', async (t) => {
  // The Mac does not say which disk "Fast SSD 1" is (no id): its folders alone say little, so no rename, but
  // the owner is told the disk is there under that name rather than "not connected".
  setup(t, ['/Volumes/Library', '/Volumes/Fast SSD 1'], {}, ['/Volumes/Library/CineHarbor/Movies', '/Volumes/Fast SSD 1/CineHarbor/TV']);
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  fs.writeFileSync(path.join(STACK_DIR, 'extra-disks.json'), JSON.stringify({ '/Volumes/Fast SSD/CineHarbor': 'EXTRA' }));
  const sm = await make('/Volumes/Library/CineHarbor', '/Volumes/Fast SSD/CineHarbor');
  assert.deepEqual(await sm.restoreDiskNames(), [{ root: '/Volumes/Fast SSD/CineHarbor', name: 'Fast SSD 1' }]);
  assert.deepEqual(renamed(), []);
});
