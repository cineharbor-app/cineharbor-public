import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { diskGrowth, lowSpace, startSpaceMonitor } from '../src/system/space.ts';

test('diskGrowth: bytes per day and days left, null without a day of data', () => {
  const day = 86_400_000;
  const now = 10 * day;
  const TB = 1e12;
  assert.equal(diskGrowth([{ at: now - 3_600_000, free: 13 * TB }, { at: now, free: 12.9 * TB }], now), null);
  const g = diskGrowth([{ at: now - 2 * day, free: 14 * TB }, { at: now - day, free: 13.5 * TB }, { at: now, free: 13 * TB }], now)!;
  assert.equal(Math.round(g.perDay / 1e9), 500);
  assert.ok(g.daysLeft! > 25 && g.daysLeft! < 26);
  assert.equal(diskGrowth([{ at: now - 2 * day, free: 13 * TB }, { at: now, free: 14 * TB }], now)!.daysLeft, null);
});

const mkSettings = (s: Record<string, unknown>) => ({ get: () => s }) as never;
const mkState = () => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null), set: (k: string, v: unknown) => void m.set(k, v) } as never;
};

/** Free space (and size) per folder, in place of the real disks. */
function fakeDisks(disks: Record<string, { free: number; size?: number }>) {
  const real = fs.statfsSync;
  (fs as { statfsSync: unknown }).statfsSync = (p: string) =>
    p in disks ? { bavail: disks[p].free, bsize: 1, blocks: disks[p].size ?? 0 } : real(p);
  return () => void ((fs as { statfsSync: unknown }).statfsSync = real);
}

test('automatic downloads pause when the disk new items go to is nearly full, not only when the main disk is', () => {
  const restore = fakeDisks({ '/srv/main/CineHarbor': { free: 5e12 }, '/srv/ssd/CineHarbor': { free: 10e9 } });
  try {
    const ssd = { slug: 'ssd', name: 'SSD', root: '/srv/ssd/CineHarbor' };
    assert.equal(lowSpace(mkSettings({ libraryRoot: '/srv/ssd/CineHarbor' })), true, 'a nearly full main disk pauses');
    assert.equal(lowSpace(mkSettings({ libraryRoot: '/srv/main/CineHarbor', newItemsDisk: 'ssd', libraryDisks: [ssd] })), true);
    // New items on the roomy main disk: the full SSD (only old items on it) does not pause anything.
    assert.equal(lowSpace(mkSettings({ libraryRoot: '/srv/main/CineHarbor', newItemsDisk: 'main', libraryDisks: [ssd] })), false);
  } finally {
    restore();
  }
});

test('a small new-items disk keeps a tenth of its size free, not 200 GB', () => {
  const restore = fakeDisks({ '/srv/main/CineHarbor': { free: 5e12 }, '/srv/ssd/CineHarbor': { free: 150e9, size: 1e12 } });
  try {
    const settings = mkSettings({ libraryRoot: '/srv/main/CineHarbor', newItemsDisk: 'ssd', libraryDisks: [{ slug: 'ssd', name: 'SSD', root: '/srv/ssd/CineHarbor' }] });
    assert.equal(lowSpace(settings), false, '150 GB free on a 1 TB disk is still room');
  } finally {
    restore();
  }
});

test('the low-space warning also names the new-items disk when it fills up', async () => {
  const restore = fakeDisks({ '/srv/main/CineHarbor': { free: 5e12 }, '/srv/ssd/CineHarbor': { free: 10e9, size: 1e12 } });
  const warned: { free: number; disk?: { name: string; stopBelow: number } }[] = [];
  const stop = startSpaceMonitor(
    mkSettings({ libraryRoot: '/srv/main/CineHarbor', newItemsDisk: 'ssd', libraryDisks: [{ slug: 'ssd', name: 'SSD', root: '/srv/ssd/CineHarbor' }] }),
    mkState(),
    (free, disk) => void warned.push({ free, disk }),
    10,
  );
  try {
    await new Promise((r) => setTimeout(r, 60));
  } finally {
    stop();
    restore();
  }
  // Once a day only, and only for the SSD (the main disk has 5 TB free).
  assert.deepEqual(warned, [{ free: 10e9, disk: { name: 'SSD', stopBelow: 100e9 } }]);
});

test('discovery adds nothing automatically while the disk new items go to is nearly full', async () => {
  const { openDb } = await import('../src/db.ts');
  const { Discovery } = await import('../src/discovery/discovery.ts');
  const restore = fakeDisks({ '/srv/main/CineHarbor': { free: 5e12 }, '/srv/ssd/CineHarbor': { free: 10e9 } });
  const logs: string[] = [];
  const settings = mkSettings({ libraryRoot: '/srv/main/CineHarbor', newItemsDisk: 'ssd', libraryDisks: [{ slug: 'ssd', name: 'SSD', root: '/srv/ssd/CineHarbor' }] });
  try {
    const d = new Discovery(openDb(':memory:'), settings, {} as never, {} as never, (m) => void logs.push(m));
    assert.equal(await d.addApproved(), 0);
    assert.match(logs.join('\n'), /automatic downloads paused/);
  } finally {
    restore();
  }
});

// ── Free space when the library sits on more than one disk (GET /api/cleanup/space, Home's disk line) ──

test('free space of a library on one disk: the main disk, and no other disks to name', async () => {
  const { librarySpace } = await import('../src/system/space.ts');
  const undo = fakeDisks({ '/lib/main': { free: 10.87e12 } });
  try {
    assert.deepEqual(librarySpace({ libraryRoot: '/lib/main', libraryDisks: [] }), { free: 10.87e12, others: [] });
    assert.deepEqual(librarySpace({ libraryRoot: '/lib/main' }), { free: 10.87e12, others: [] });
    assert.deepEqual(librarySpace({ libraryRoot: null }), { free: null, others: [] });
  } finally {
    undo();
  }
});

test('free space of a library on three disks: the main disk as before, and each other disk by its name, in their order', async () => {
  const { librarySpace } = await import('../src/system/space.ts');
  const undo = fakeDisks({ '/lib/main': { free: 10.87e12 }, '/lib/two/CineHarbor': { free: 22.3e12 }, '/lib/three/CineHarbor': { free: 3.7e12 } });
  try {
    const st = { libraryRoot: '/lib/main', libraryDisks: [{ slug: 'library-2', name: 'Library 2', root: '/lib/two/CineHarbor' }, { slug: 'spare-ssd', name: 'Spare SSD', root: '/lib/three/CineHarbor' }] };
    assert.deepEqual(librarySpace(st), { free: 10.87e12, others: [{ name: 'Library 2', free: 22.3e12 }, { name: 'Spare SSD', free: 3.7e12 }] });
  } finally {
    undo();
  }
});

test('a library disk that is not connected is left out, and its place on the Mac\'s own disk is never measured; one that cannot be read is left out too', async () => {
  const { librarySpace } = await import('../src/system/space.ts');
  const asked: string[] = [];
  const st = { libraryRoot: '/lib/main', libraryDisks: [{ name: 'Library 2', root: '/Volumes/Library 2/CineHarbor' }, { name: 'Spare SSD', root: '/lib/three/CineHarbor' }, { name: 'Fast SSD', root: '/lib/four/CineHarbor' }] };
  const free = (p: string) => (asked.push(p), p === '/lib/four/CineHarbor' ? null : p === '/lib/main' ? 10e12 : 3.7e12);
  assert.deepEqual(librarySpace(st, (p) => !p.startsWith('/Volumes/Library 2'), free), { free: 10e12, others: [{ name: 'Spare SSD', free: 3.7e12 }] });
  assert.deepEqual(asked, ['/lib/main', '/lib/three/CineHarbor', '/lib/four/CineHarbor']);
  // With the real check: a path under /Volumes with no disk mounted there.
  const undo = fakeDisks({ '/lib/main': { free: 10e12 }, '/Volumes/Library 2 that is not there/CineHarbor': { free: 99e12 } });
  try {
    assert.deepEqual(librarySpace({ libraryRoot: '/lib/main', libraryDisks: [{ name: 'Library 2', root: '/Volumes/Library 2 that is not there/CineHarbor' }] }), { free: 10e12, others: [] });
  } finally {
    undo();
  }
});

test('a read of the other disks that fails leaves them out of the answer: the main disk\'s figure is still given, never an error', async () => {
  const { librarySpace } = await import('../src/system/space.ts');
  const st = { libraryRoot: '/lib/main', libraryDisks: [{ name: 'Library 2', root: '/lib/two/CineHarbor' }] };
  const r = librarySpace(st, (p) => {
    if (p !== '/lib/main') throw new Error('EIO');
    return true;
  }, () => 10e12);
  assert.deepEqual(r, { free: 10e12 });
  assert.ok(!('others' in r));
  // A list in the settings that is not a list.
  assert.deepEqual(librarySpace({ libraryRoot: '/lib/main', libraryDisks: 'x' as never }, () => true, () => 10e12), { free: 10e12 });
});

test('GET /api/cleanup/space: `free` stays the main disk (an older page reads it), `others` names the other library disks; a failed read answers 200 without them', async () => {
  const { default: Fastify } = await import('fastify');
  const { cleanupRoutes } = await import('../src/routes/organize.ts');
  const undo = fakeDisks({ '/lib/main': { free: 10.87e12 }, '/lib/two/CineHarbor': { free: 22.3e12 }, '/lib/three/CineHarbor': { free: 3.7e12 } });
  try {
    let st: Record<string, unknown> = { libraryRoot: '/lib/main', libraryDisks: [] };
    const app = Fastify();
    await app.register(cleanupRoutes, { stack: {} as never, secrets: {} as never, settings: { get: () => st } as never });
    const get = async () => {
      const res = await app.inject({ method: 'GET', url: '/api/cleanup/space' });
      assert.equal(res.statusCode, 200);
      return res.json();
    };
    assert.deepEqual(await get(), { free: 10.87e12, others: [] });
    st = { libraryRoot: '/lib/main', libraryDisks: [{ name: 'Library 2', root: '/lib/two/CineHarbor' }, { name: 'Spare SSD', root: '/lib/three/CineHarbor' }] };
    assert.deepEqual(await get(), { free: 10.87e12, others: [{ name: 'Library 2', free: 22.3e12 }, { name: 'Spare SSD', free: 3.7e12 }] });
    st = { libraryRoot: '/lib/main', libraryDisks: [{ name: 'Library 2', root: '/lib/two/CineHarbor' }, { name: 'Spare SSD', root: '/Volumes/Spare SSD that is not there/CineHarbor' }] };
    assert.deepEqual(await get(), { free: 10.87e12, others: [{ name: 'Library 2', free: 22.3e12 }] });
    st = { libraryRoot: '/lib/main', libraryDisks: [null] };
    assert.deepEqual(await get(), { free: 10.87e12 });
    await app.close();
  } finally {
    undo();
  }
});

test('Home\'s disk line says how many disks the library has only when there is more than one; its levels are as before', async () => {
  const { diskItem } = await import('../src/system/health.ts');
  const GiB = 1024 ** 3;
  const free = (gb: number) => () => gb * GiB;
  assert.deepEqual(diskItem({ libraryRoot: '/lib/main' }, free(500)), { id: 'disk', level: 'ok', params: { gb: 500 } });
  assert.deepEqual(diskItem({ libraryRoot: '/lib/main', libraryDisks: [] }, free(150)), { id: 'disk', level: 'warn', params: { gb: 150 } });
  const three = { libraryRoot: '/lib/main', libraryDisks: [{ root: '/lib/two' }, { root: '/lib/three' }] };
  assert.deepEqual(diskItem(three, free(500)), { id: 'disk', level: 'ok', params: { gb: 500, disks: 3 } });
  assert.deepEqual(diskItem(three, free(199)), { id: 'disk', level: 'warn', params: { gb: 199, disks: 3 } });
  assert.deepEqual(diskItem(three, free(200)), { id: 'disk', level: 'ok', params: { gb: 200, disks: 3 } });
  // Not read, or no library yet: no line.
  assert.equal(diskItem(three, () => null), null);
  assert.equal(diskItem({ libraryRoot: null }, free(500)), null);
});

test('the main disk\'s free space is measured only while the main disk is connected: away, the card gets no figure and Home no disk line — never the Mac\'s own disk\'s', async () => {
  const { librarySpace } = await import('../src/system/space.ts');
  const { diskItem } = await import('../src/system/health.ts');
  const asked: string[] = [];
  const free = (p: string) => (asked.push(p), 400e9);
  const away = (p: string) => !p.startsWith('/Volumes/Library Disk');
  const st = { libraryRoot: '/Volumes/Library Disk/CineHarbor', libraryDisks: [{ name: 'Library 2', root: '/lib/two/CineHarbor' }] };
  assert.deepEqual(librarySpace(st, away, free), { free: null, others: [{ name: 'Library 2', free: 400e9 }] });
  assert.equal(diskItem(st, free, away), null);
  assert.deepEqual(asked, ['/lib/two/CineHarbor']);
  // Connected: as before.
  assert.deepEqual(librarySpace(st, () => true, free).free, 400e9);
  assert.equal(diskItem(st, free, () => true)?.id, 'disk');
  // A check of the main disk that throws is "not known": no figure, and still no error.
  const broken = () => {
    throw new Error('EIO');
  };
  assert.deepEqual(librarySpace(st, broken, free), { free: null });
  assert.equal(diskItem(st, free, broken), null);
  // With the real check: a path under /Volumes with no disk mounted there.
  const undo = fakeDisks({ '/Volumes/Library Disk that is not there/CineHarbor': { free: 99e12 } });
  try {
    assert.deepEqual(librarySpace({ libraryRoot: '/Volumes/Library Disk that is not there/CineHarbor' }), { free: null, others: [] });
    assert.equal(diskItem({ libraryRoot: '/Volumes/Library Disk that is not there/CineHarbor' }), null);
  } finally {
    undo();
  }
});
