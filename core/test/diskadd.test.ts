// Adding a disk that already holds a library's folders (the old disk of a library move) is refused before
// anything is written (made-up names; the disks are folders in a temp folder).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-diskadd-'));
// The real StackManager's id files (`stack/library-disk.json`) live here; no docker is ever started.
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
process.env.CINEHARBOR_DOCKER_BIN = '/bin/false';

async function rig(
  mount: string,
  o: {
    refuses?: boolean;
    name?: string;
    libraryRoot?: string;
    extras?: { slug: string; name: string; root: string }[];
    slowId?: boolean;
    /** The disk's volume id as the Mac says it (null: the Mac did not say). */
    id?: string | null;
    /** The volume's own name as the Mac says it (`name`, else the mount's last part; null: the Mac did not say). */
    volumeName?: string | null;
    /** The library disks' ids on file (the ones the engines' start compares). */
    remembered?: { root: string; uuid: string; extra: boolean }[];
  } = {},
) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let st = { libraryRoot: o.libraryRoot ?? path.join(tmp, 'library', 'CineHarbor'), libraryDisks: (o.extras ?? []) as unknown[], newItemsDisk: 'main' };
  const settings = { get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) };
  const calls: string[] = [];
  const stack = {
    holds: () => [],
    applyAndWait: async () => void calls.push('apply'),
    engines: () => ({ radarr: { get: async () => [] }, sonarr: { get: async () => [] } }),
    noteExtraDisk: (root: string, uuid: string | null) => void calls.push(`note ${path.basename(path.dirname(root))} ${uuid}`),
    refusesLibraryDisk: () => !!o.refuses,
    rememberedDisks: () => o.remembered ?? [],
  };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => void calls.push('plex'), scan: async () => {} });
  // As the Mac's df lists it, a disk is named by its mount's last part ("Library 1"); its volume's own name ("Library")
  // is what `diskutil info` says.
  const disk = { device: '/dev/disk9s1', mountPoint: mount, name: path.basename(mount), sizeBytes: 24e12, usedBytes: 11e12, availableBytes: 13e12, external: true, libraryRoot: `${mount}/CineHarbor`, fsType: 'exfat', readOnly: false };
  const probed: string[] = [];
  Object.assign(d as unknown as Record<string, unknown>, { listDisks: async () => [disk], volumeInfo: async () => {
      // The Mac's tool takes a moment (about a second on the owner's Mac).
      if (o.slowId) await new Promise((r) => setTimeout(r, 20));
      const uuid = o.id === undefined ? 'VOL-ADDED' : o.id;
      return { uuid, name: uuid === null ? null : o.volumeName !== undefined ? o.volumeName : (o.name ?? path.basename(mount)) };
    }, hardlinks: (r: string) => (probed.push(r), true) });
  honestExternals(d);
  return { d, calls, settings: () => st, probed };
}

/** One volume as the Mac's plain list of its disks holds it (`readDiskList`); `mountPoint` null: plugged in, not mounted. */
const external = (name: string | null, mountPoint: string | null, _fsType = 'exfat', uuid: string | null = `VOL-${name}`) => ({ device: 'disk9s1', whole: 'disk9', name, uuid, partUuid: null, mountPoint, content: null, sizeBytes: 24e12, external: true });
/**
 * The Mac's plain list for a LibraryDisks of the tests: every disk its list of mounted disks holds at that moment, with
 * the id and the name the Mac says of that disk when asked about it alone (`volumeInfo`, as these tests set it: a Mac
 * that fails or never answers there gives no list either), and `more` (disks plugged in and not mounted). Answers how
 * many times the list was read.
 */
function honestExternals(d: unknown, more: ReturnType<typeof external>[] = []) {
  const o = d as { listDisks: () => Promise<{ mountPoint: string; name: string; fsType: string }[]>; volumeInfo: (m: string) => Promise<{ uuid: string | null; name: string | null }> };
  const read = { times: 0 };
  const diskList = async () => {
    read.times++;
    const mounted = await Promise.all((await o.listDisks()).map(async (x) => ({ x, i: await o.volumeInfo(x.mountPoint) })));
    return [...mounted.map(({ x, i }) => external(i.name, x.mountPoint, x.fsType, i.uuid)), ...more];
  };
  // (The list shares one read of it for 15 seconds: a world changed here is one read afresh.)
  Object.assign(o, { diskList, listRead: null });
  return read;
}

function folder(p: string, files: string[] = []) {
  fs.mkdirSync(p, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(p, f), 'x');
}

test('a disk whose CineHarbor folder holds a library (the old disk of a library move) is not added: nothing is made, nothing restarted', async () => {
  const mount = path.join(tmp, 'Library old');
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  folder(path.join(mount, 'CineHarbor', '.downloads'));
  const { d, calls, settings } = await rig(mount);
  await assert.rejects(() => d.add(mount), /disk_has_library/);
  assert.deepEqual(calls, []);
  assert.deepEqual(settings().libraryDisks, []);
  assert.equal(fs.existsSync(path.join(mount, 'CineHarbor', 'TV')), false, 'a folder was made on the disk');
  // Only the downloads folder with something in it: the same.
  const other = path.join(tmp, 'Spare');
  folder(path.join(other, 'CineHarbor', '.downloads'), ['part.mkv']);
  await assert.rejects(async () => (await rig(other)).d.add(other), /disk_has_library/);
});

test('a disk whose library folders hold only hidden files of the Mac is added as before', async () => {
  const mount = path.join(tmp, 'Fresh');
  folder(path.join(mount, 'CineHarbor', 'Movies'), ['.DS_Store']);
  folder(path.join(mount, 'CineHarbor', 'TV'));
  const { d, calls, settings } = await rig(mount);
  await d.add(mount);
  // Its id is noted before the engines restart (the owner chose this disk for this place).
  assert.deepEqual(calls, ['note Fresh VOL-ADDED', 'apply', 'plex']);
  assert.equal(settings().libraryDisks.length, 1);
  assert.ok(fs.existsSync(path.join(mount, 'CineHarbor', 'TV')));
  // A disk with nothing of CineHarbor on it: its folders are made.
  const empty = path.join(tmp, 'Empty');
  folder(empty);
  await (await rig(empty)).d.add(empty);
  assert.ok(fs.existsSync(path.join(empty, 'CineHarbor', 'Movies')));
});

test('the disks that can be added say which ones hold a library already', async () => {
  const full = path.join(tmp, 'Copy');
  folder(path.join(full, 'CineHarbor', 'TV', 'A Show'), ['e1.mkv']);
  const { d } = await rig(full);
  const list = (await d.list()) as unknown as { candidates: { mount: string; holdsLibrary: boolean }[] };
  assert.deepEqual(list.candidates.map((c) => [c.mount, c.holdsLibrary]), [[full, true]]);
  const fresh = path.join(tmp, 'Fresh2');
  folder(fresh);
  const list2 = (await (await rig(fresh)).d.list()) as unknown as { candidates: { holdsLibrary: boolean }[] };
  assert.equal(list2.candidates[0].holdsLibrary, false);
});

test('"holds a library" means files: a disk whose library folders hold only empty folders is added', async () => {
  const mount = path.join(tmp, 'Was In The Library');
  folder(path.join(mount, 'CineHarbor', '.downloads', 'incomplete'));
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['.DS_Store']);
  folder(path.join(mount, 'CineHarbor', 'TV', 'A Show', 'Season 01'));
  const { d, settings } = await rig(mount);
  await d.add(mount);
  assert.equal(settings().libraryDisks.length, 1);
});

test('a file anywhere under the library folders counts; past the depth or the number of entries looked at, the disk counts as holding one', async () => {
  const { holdsLibrary } = await import('../src/system/disks.ts');
  const deep = path.join(tmp, 'Deep', 'CineHarbor');
  folder(path.join(deep, 'TV', 'A Show', 'Season 01', 'Extras'), ['e1.mkv']);
  assert.equal(holdsLibrary(deep), true);
  // Seven folders down: not looked at, so it cannot be told: holds.
  const deeper = path.join(tmp, 'Deeper', 'CineHarbor');
  folder(path.join(deeper, 'Movies', 'a', 'b', 'c', 'd', 'e', 'f', 'g'));
  assert.equal(holdsLibrary(deeper), true);
  const shallow = path.join(tmp, 'Shallow', 'CineHarbor');
  folder(path.join(shallow, 'Movies', 'a', 'b', 'c', 'd', 'e'));
  assert.equal(holdsLibrary(shallow), false);
  // More entries than it looks at (only hidden files here): holds.
  const many = path.join(tmp, 'Many', 'CineHarbor');
  folder(path.join(many, 'Movies'), Array.from({ length: 12 }, (_, i) => `.hidden${i}`));
  assert.equal(holdsLibrary(many, { maxEntries: 10 }), true);
  assert.equal(holdsLibrary(many, { maxEntries: 20 }), false);
  // "Movies" that is not a folder cannot be read as one: holds.
  const odd = path.join(tmp, 'Odd', 'CineHarbor');
  folder(odd);
  fs.writeFileSync(path.join(odd, 'Movies'), 'x');
  assert.equal(holdsLibrary(odd), true);
  // Nothing of a library at all: does not.
  assert.equal(holdsLibrary(path.join(tmp, 'Nothing', 'CineHarbor')), false);
});

test('the Library disks list writes no hard-link test file on a disk the engines\' start refuses', async () => {
  const mount = path.join(tmp, 'library');
  folder(path.join(mount, 'CineHarbor', 'Movies'));
  const refused = await rig(mount, { refuses: true });
  const a = (await refused.d.list()) as unknown as { disks: { hardlinks: boolean | null }[] };
  assert.deepEqual(refused.probed, []);
  assert.equal(a.disks[0].hardlinks, null);
  const fine = await rig(mount);
  const b = (await fine.d.list()) as unknown as { disks: { hardlinks: boolean | null }[] };
  assert.deepEqual(fine.probed, [path.join(mount, 'CineHarbor')]);
  assert.equal(b.disks[0].hardlinks, true);
});

test('two taps on Add for the same disk (two devices) add it once; the second is told it is a library disk already', async () => {
  const mount = path.join(tmp, 'Twice');
  folder(mount);
  const { d, calls, settings } = await rig(mount, { slowId: true });
  const r = await Promise.allSettled([d.add(mount), d.add(mount)]);
  assert.equal(settings().libraryDisks.length, 1, `added ${settings().libraryDisks.length} times`);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.match(String((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason), /already_library/);
  assert.equal(calls.filter((c) => c.startsWith('note')).length, 1);
});

test('a disk whose volume is named like one of the library\'s disks is not added, also when the Mac mounted it as "<name> 1" or "<name> 2"; a volume really named "<name> 2", or a name that only begins the same, is', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  const extras = [{ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' }];
  // [the mount's last part, the volume's own name (null: the Mac did not say it), the library disk it is named like]
  for (const [dir, name, same] of [
    ['Library 1', 'Library', 'Library'],
    ['Library 2', 'Library', 'Library'],
    ['library 1', 'library', 'Library'],
    ['Fast SSD 1', 'Fast SSD', 'Fast SSD'],
    // A volume with no name of its own the Mac says: its mount decides.
    ['Library 3', '', 'Library'],
  ] as const) {
    const mount = path.join(tmp, 'same', dir);
    folder(mount);
    const { d, calls, settings } = await rig(mount, { volumeName: name || null, libraryRoot: MAIN, extras, remembered: [{ root: MAIN, uuid: 'VOL-LIB', extra: false }, { root: extras[0].root, uuid: 'VOL-SSD', extra: true }] });
    await assert.rejects(() => d.add(mount), new RegExp(`^Error: disk_same_name: ${same}$`), `${dir} (${name})`);
    assert.deepEqual(calls, [], 'something was written or restarted');
    assert.equal(settings().libraryDisks.length, 1);
    assert.equal(fs.existsSync(path.join(mount, 'CineHarbor')), false, 'a folder was made on the disk');
    // The disks that can be added carry the reason.
    const list = (await d.list()) as unknown as { candidates: { mount: string; sameNameAs: string | null }[] };
    assert.equal(list.candidates.find((c) => c.mount === mount)?.sameNameAs, same);
  }
  for (const [dir, name] of [
    ['Library Two', 'Library Two'],
    ['Library2', 'Library2'],
    ['My Library 1', 'My Library'],
    // Its own name is "Library 2": it mounts at /Volumes/Library 2 and can never take the library disk's path.
    ['Library 2', 'Library 2'],
    ['Fast SSD 2', 'Fast SSD 2'],
  ] as const) {
    const mount = path.join(tmp, 'other', dir);
    folder(mount);
    const { d, settings } = await rig(mount, { volumeName: name, libraryRoot: MAIN, extras });
    const list = (await d.list()) as unknown as { candidates: { mount: string; sameNameAs: string | null }[] };
    assert.equal(list.candidates.find((c) => c.mount === mount)?.sameNameAs, null, dir);
    await d.add(mount);
    assert.equal(settings().libraryDisks.length, 2, dir);
  }
});

// ---------- Fourth pass: the owner's own library disk, under another name, is never offered for adding ----------

type Candidate = { mount: string; reason: string | null; holdsLibrary: boolean; sameNameAs: string | null };
const candidates = async (d: { list: () => Promise<unknown> }) => ((await d.list()) as { candidates: Candidate[] }).candidates;

test('the library disk mounted under another name, because another disk holds its place, is offered as the library disk: no Add, and never the advice to erase it', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  const XROOT = '/Volumes/Fast SSD/CineHarbor';
  const remembered = [
    { root: MAIN, uuid: 'VOL-LIB', extra: false },
    { root: XROOT, uuid: 'VOL-SSD', extra: true },
  ];
  const extras = [{ slug: 'fast-ssd', name: 'Fast SSD', root: XROOT }];
  // The main disk at "Library 1" (its whole library on it), and the extra one at "Fast SSD 1".
  for (const [dir, name, id] of [
    ['Library 1', 'Library', 'VOL-LIB'],
    ['Fast SSD 1', 'Fast SSD', 'VOL-SSD'],
  ] as const) {
    const mount = path.join(tmp, 'is-library', dir);
    folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
    folder(path.join(mount, 'CineHarbor', '.downloads'));
    const { d } = await rig(mount, { name, libraryRoot: MAIN, extras, id, remembered });
    const c = (await candidates(d)).find((x) => x.mount === mount);
    assert.equal(c?.reason, 'disk_is_library', `${dir}: ${c?.reason}`);
  }
});

test('adding the library disk mounted under another name is refused, and nothing is written, also when the list was read before', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  const mount = path.join(tmp, 'is-library-add', 'Library 1');
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  const { d, calls, settings } = await rig(mount, { name: 'Library', libraryRoot: MAIN, id: 'VOL-LIB', remembered: [{ root: MAIN, uuid: 'VOL-LIB', extra: false }] });
  await d.list();
  await assert.rejects(() => d.add(mount), /^Error: disk_is_library$/);
  assert.deepEqual(calls, [], 'something was written or restarted');
  assert.deepEqual(settings().libraryDisks, []);
  assert.equal(fs.existsSync(path.join(mount, 'CineHarbor', 'TV')), false, 'a folder was made on the library disk');
  // An empty disk whose id is an extra disk's on file: the same.
  const empty = path.join(tmp, 'is-library-add', 'Fast SSD 1');
  folder(empty);
  const x = await rig(empty, { name: 'Fast SSD', libraryRoot: MAIN, id: 'VOL-SSD', remembered: [{ root: '/Volumes/Fast SSD/CineHarbor', uuid: 'VOL-SSD', extra: true }] });
  await assert.rejects(() => x.d.add(empty), /^Error: disk_is_library$/);
  assert.equal(fs.existsSync(path.join(empty, 'CineHarbor')), false);
});

test('a disk whose id the Mac does not say cannot be told from the library disk: no Add, no advice to erase or rename it, also when it holds a library; adding it is refused', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  for (const [dir, name, files] of [
    ['Library 1', 'Library', true],
    ['Spare', 'Spare', false],
  ] as const) {
    const mount = path.join(tmp, 'no-id', dir);
    folder(path.join(mount, 'CineHarbor', 'Movies'), files ? ['A Film (2001).mkv'] : []);
    const { d, calls, settings } = await rig(mount, { name, libraryRoot: MAIN, id: null, remembered: [{ root: MAIN, uuid: 'VOL-LIB', extra: false }] });
    const c = (await candidates(d)).find((x) => x.mount === mount);
    assert.equal(c?.reason, 'disk_unknown', `${dir}: ${c?.reason}`);
    await assert.rejects(() => d.add(mount), /^Error: disk_unknown$/, dir);
    assert.deepEqual(calls, []);
    assert.deepEqual(settings().libraryDisks, []);
    assert.equal(fs.existsSync(path.join(mount, 'CineHarbor', 'TV')), false);
  }
});

test('a disk with a library\'s folders whose id was read and is on no file still gets the advice to erase it; a disk named like the library disk gets the rename advice; a fresh one gets Add', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  const remembered = [{ root: MAIN, uuid: 'VOL-LIB', extra: false }];
  const copy = path.join(tmp, 'id-read', 'Library old');
  folder(path.join(copy, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  const a = await rig(copy, { libraryRoot: MAIN, id: 'VOL-OLD', remembered });
  assert.equal((await candidates(a.d))[0].reason, 'disk_has_library');
  const named = path.join(tmp, 'id-read', 'Library 1');
  folder(named);
  const b = await rig(named, { name: 'Library', libraryRoot: MAIN, id: 'VOL-OTHER', remembered });
  assert.equal((await candidates(b.d))[0].reason, 'disk_same_name');
  const fresh = path.join(tmp, 'id-read', 'Spare SSD');
  folder(fresh);
  const c = await rig(fresh, { libraryRoot: MAIN, id: 'VOL-SPARE', remembered });
  assert.equal((await candidates(c.d))[0].reason, null);
});

// ---------- Fifth pass: the erase advice needs every library disk's id on file ----------

/**
 * The Library disks list and Add with the real StackManager and its id files: `file` is what `stack/library-disk.json`
 * holds (undefined: no file; a string: written as it is), `id` what the Mac says of the disk at `mount`.
 */
async function withFiles(mount: string, o: { file?: unknown; extraFile?: unknown; id: string | null; volumeName?: string | null; extras?: { slug: string; name: string; root: string }[] }) {
  const { StackManager } = await import('../src/stack/manager.ts');
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  const file = path.join(STACK_DIR, 'library-disk.json');
  const xfile = path.join(STACK_DIR, 'extra-disks.json');
  if (o.file === undefined) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, typeof o.file === 'string' ? o.file : JSON.stringify(o.file));
  if (o.extraFile === undefined) fs.rmSync(xfile, { force: true });
  else fs.writeFileSync(xfile, JSON.stringify(o.extraFile));
  let st = { libraryRoot: '/Volumes/Library/CineHarbor', libraryDisks: (o.extras ?? []) as unknown[], newItemsDisk: 'main', vpn: { provider: 'none' } };
  const settings = { get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) };
  const stack = new StackManager(settings as never, { get: () => ({}), set: () => {} } as never);
  const calls: string[] = [];
  Object.assign(stack as unknown as Record<string, unknown>, { applyAndWait: async () => void calls.push('apply'), engines: () => ({ radarr: { get: async () => [] }, sonarr: { get: async () => [] } }) });
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => void calls.push('plex'), scan: async () => {} });
  const disk = { device: '/dev/disk9s1', mountPoint: mount, name: path.basename(mount), sizeBytes: 24e12, usedBytes: 11e12, availableBytes: 13e12, external: true, libraryRoot: `${mount}/CineHarbor`, fsType: 'exfat', readOnly: false };
  Object.assign(d as unknown as Record<string, unknown>, { listDisks: async () => [disk], volumeInfo: async () => ({ uuid: o.id, name: o.volumeName === undefined ? 'Library' : o.volumeName }), hardlinks: () => true });
  honestExternals(d);
  return { d, calls, settings: () => st };
}

test('the owner\'s library disk under another name is never told to be erased when the id on file is missing, unreadable or filed under another root: it cannot be told, so no Add and no advice', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  // The library disk at "Library 1", its whole library on it.
  const mount = path.join(tmp, 'files', 'Library 1');
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  folder(path.join(mount, 'CineHarbor', '.downloads'));
  for (const [world, file] of [
    ['the id file missing', undefined],
    ['the id file unreadable', '{not json'],
    ['the id filed under another root', { root: `${MAIN}/`, uuid: 'VOL-LIB' }],
  ] as const) {
    const { d, calls, settings } = await withFiles(mount, { file, id: 'VOL-LIB' });
    const c = (await candidates(d))[0];
    assert.notEqual(c.reason, 'disk_has_library', `${world}: the advice to erase it`);
    assert.equal(c.reason, 'disk_unknown', world);
    await assert.rejects(() => d.add(mount), /^Error: disk_unknown$/, world);
    assert.deepEqual(calls, [], `${world}: something was written or restarted`);
    assert.deepEqual(settings().libraryDisks, []);
  }
  // An extra disk with no id on file: the same, for any disk with a library's folders.
  const extras = [{ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' }];
  const noExtraId = await withFiles(mount, { file: { root: MAIN, uuid: 'VOL-NEW' }, id: 'VOL-OLD', extras });
  assert.equal((await candidates(noExtraId.d))[0].reason, 'disk_unknown');
  // Every library disk's id on file, and this one none of them: the old disk of a move gets the advice, as before.
  const filed = await withFiles(mount, { file: { root: MAIN, uuid: 'VOL-NEW' }, id: 'VOL-OLD', volumeName: 'Library old' });
  assert.equal((await candidates(filed.d))[0].reason, 'disk_has_library');
  await assert.rejects(() => filed.d.add(mount), /^Error: disk_has_library$/);
  // (Seventh pass: still bearing the library disk's name, it is asked to be renamed first, never erased.)
  const twin = await withFiles(mount, { file: { root: MAIN, uuid: 'VOL-NEW' }, id: 'VOL-OLD' });
  assert.equal((await candidates(twin.d))[0].reason, 'disk_has_library_same_name');
  // With the file in place, the library disk itself is said as such.
  const own = await withFiles(mount, { file: { root: MAIN, uuid: 'VOL-LIB' }, id: 'VOL-LIB' });
  assert.equal((await candidates(own.d))[0].reason, 'disk_is_library');
  // A fresh disk can still be added while an id is missing: only the advice to erase needs every id.
  const fresh = path.join(tmp, 'files', 'Spare SSD');
  folder(fresh);
  const f = await withFiles(fresh, { id: 'VOL-SPARE', volumeName: 'Spare SSD' });
  assert.equal((await candidates(f.d))[0].reason, null);
});

test('a disk that both holds a library and is named like the library disk gets one answer, from the list and from Add', async () => {
  const MAIN = '/Volumes/Library/CineHarbor';
  // The old disk of a move whose rename failed: still named "Library", mounted at "Library 1", a full copy on it.
  const mount = path.join(tmp, 'both', 'Library 1');
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  const { d } = await rig(mount, { name: 'Library', libraryRoot: MAIN, id: 'VOL-OLD', remembered: [{ root: MAIN, uuid: 'VOL-NEW', extra: false }] });
  const listed = (await candidates(d))[0].reason;
  const added = await d.add(mount).then(() => 'ADDED', (e: Error) => e.message.split(':')[0]);
  assert.equal(added, listed);
});

test('a disk\'s name is read as the Mac means it: a second disk named like a library disk with an "&" in its name is refused as the same name', async () => {
  const { volumeInfoOf } = await import('../src/system/disks.ts');
  // What `diskutil info -plist` prints for a volume named "Movies & TV" (a property list escapes "&", "<" and ">").
  const plist = (name: string, uuid: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>MountPoint</key>\n\t<string>/Volumes/${name.replace(/&/g, '&amp;')} 1</string>\n\t<key>VolumeName</key>\n\t<string>${name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>\n\t<key>VolumeUUID</key>\n\t<string>${uuid}</string>\n</dict>\n</plist>\n`;
  assert.deepEqual(volumeInfoOf(plist('Movies & TV', 'VOL-2')), { mountPoint: '/Volumes/Movies & TV 1', uuid: 'VOL-2', name: 'Movies & TV' });
  assert.equal(volumeInfoOf(plist('A <b> "c" \'d\'', 'VOL-3')).name, 'A <b> "c" \'d\'');
  const MAIN = '/Volumes/Movies & TV/CineHarbor';
  const mount = path.join(tmp, 'amp', 'Movies & TV 1');
  folder(mount);
  const info = volumeInfoOf(plist('Movies & TV', 'VOL-2'));
  const { d, calls, settings } = await rig(mount, { libraryRoot: MAIN, id: info.uuid, volumeName: info.name, remembered: [{ root: MAIN, uuid: 'VOL-LIB', extra: false }] });
  await assert.rejects(() => d.add(mount), /^Error: disk_same_name: Movies & TV$/);
  assert.deepEqual(calls, []);
  assert.deepEqual(settings().libraryDisks, []);
});

// ---------- Fifth pass: the list of disks that can be added does not ask the Mac again and again ----------
// (Since the erase round's first step the ids come from one read of the Mac's plain list, not one question per disk.)

/** Two disks that can be added, the Mac's answers counted per mount, each mount's device number, and the list's reads. */
async function twoDisks(answer: (mount: string) => Promise<{ uuid: string | null; name: string | null }>) {
  const a = path.join(tmp, 'cache', 'Spare A');
  const b = path.join(tmp, 'cache', 'Spare B');
  folder(a);
  folder(b);
  const { d, calls } = await rig(a, { libraryRoot: '/Volumes/Library/CineHarbor', remembered: [{ root: '/Volumes/Library/CineHarbor', uuid: 'VOL-LIB', extra: false }] });
  const disk = (m: string) => ({ device: '/dev/disk9s1', mountPoint: m, name: path.basename(m), sizeBytes: 4e12, usedBytes: 0, availableBytes: 4e12, external: true, libraryRoot: `${m}/CineHarbor`, fsType: 'apfs', readOnly: false });
  const asked: string[] = [];
  const devs: Record<string, number> = { [a]: 101, [b]: 102 };
  Object.assign(d as unknown as Record<string, unknown>, {
    listDisks: async () => [disk(a), disk(b)],
    volumeInfo: (m: string) => (asked.push(m), answer(m)),
    deviceOf: (m: string) => devs[m] ?? null,
  });
  const read = honestExternals(d);
  return { d, a, b, asked, devs, calls, read };
}

test('reading the list of disks that can be added again and again within 15 seconds reads the Mac\'s list once while the disks stay as they are; a disk plugged in again is read afresh, and Add always asks about its own disk', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { d, b, a, asked, devs, read } = await twoDisks(async (m) => ({ uuid: `VOL-${path.basename(m)}`, name: path.basename(m) }));
  for (let i = 0; i < 10; i++) assert.deepEqual((await candidates(d)).map((c) => c.reason), [null, null]);
  assert.equal(read.times, 1, `the Mac's list was read ${read.times} times`);
  // Disk A unplugged and plugged in again: another device number, so the answer of before is not about it.
  devs[a] = 201;
  assert.deepEqual((await candidates(d)).map((c) => c.reason), [null, null]);
  assert.equal(read.times, 2);
  // 15 seconds after a read has ended the Mac is asked again.
  now += 15_000;
  await candidates(d);
  assert.equal(read.times, 3);
  // Add reads the id itself, of that one disk, before it writes anything.
  const before = asked.length;
  await d.add(b);
  assert.equal(asked.length, before + 1, 'Add went by the list\'s id');
  assert.equal(read.times, 3);
});

test('a Mac that does not answer holds the list six seconds at most, once: the disks cannot be told this time, and the next read after the answer has their reasons', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reply: (v: { uuid: string | null; name: string | null }) => void = () => {};
  const slow = new Promise<{ uuid: string | null; name: string | null }>((r) => (reply = r));
  const { d, a, read } = await twoDisks(async (m) => (m === a ? slow : { uuid: 'VOL-B', name: 'Spare B' }));
  let done: (Candidate & { renameTo?: string | null })[] | null = null;
  const reading = candidates(d).then((c) => (done = c));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(5_900);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(done, null, 'the list did not wait for the Mac');
  t.mock.timers.tick(100);
  await reading;
  // One list for every row: no row has a button, and each says that it could not be told.
  assert.deepEqual(done!.map((c) => [path.basename(c.mount), c.reason, c.renameTo ?? null]), [['Spare A', 'disk_unknown', null], ['Spare B', 'disk_unknown', null]]);
  // The read goes on: a read of the card meanwhile asks no second time, and waits its six seconds once.
  const again = candidates(d);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(6_000);
  assert.equal((await again)[0].reason, 'disk_unknown');
  assert.equal(read.times, 1);
  // The Mac answers: the next read has the reasons, with no new question.
  reply({ uuid: 'VOL-A', name: 'Spare A' });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual((await candidates(d)).map((c) => c.reason), [null, null]);
  assert.equal(read.times, 1);
});

test('a read of the Mac\'s list that fails is asked again at the next read, and nothing is left unhandled', async () => {
  let fail = true;
  const { d, a, read } = await twoDisks(async (m) => {
    if (m === a && fail) throw new Error('diskutil: timed out');
    return { uuid: `VOL-${path.basename(m)}`, name: path.basename(m) };
  });
  assert.deepEqual((await candidates(d)).map((c) => c.reason), ['disk_unknown', 'disk_unknown']);
  fail = false;
  assert.deepEqual((await candidates(d)).map((c) => c.reason), [null, null]);
  assert.equal(read.times, 2);
});

test('a slow list of the Mac does not hold the rows that do not need it: the library\'s own disks are answered within the limit, and the row that needs it says it could not be told and has no button', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mount = twinDisk('slow-list');
  const { d } = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  // The Mac takes 16 seconds for its list (as the walk through its disks did on the owner's Mac).
  Object.assign(d as unknown as Record<string, unknown>, { diskList: () => new Promise((r) => setTimeout(() => r([external('Library', mount, 'exfat', 'VOL-OLD')]), 16_000)) });
  let done: { disks: { slug: string }[]; candidates: Twin[] } | null = null;
  const reading = (d.list() as Promise<{ disks: { slug: string }[]; candidates: Twin[] }>).then((l) => (done = l));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(5_999);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(done, null);
  t.mock.timers.tick(1);
  await reading;
  assert.deepEqual(done!.disks.map((x) => x.slug), ['main']);
  assert.deepEqual(done!.candidates.map((c) => [c.reason, c.renameTo ?? null]), [['disk_unknown', null]]);
});

// ---------- Sixth pass: the advice to erase a disk never rests on a remembered id ----------

/** The list and Add for a disk at `mount` with a library's folders on it, the Mac's answer set by `say` (null: silent). */
async function swapWorld(dir: string) {
  const mount = path.join(tmp, dir, 'Library 1');
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  folder(path.join(mount, 'CineHarbor', '.downloads'));
  const { d } = await withFiles(mount, { file: { root: '/Volumes/Library/CineHarbor', uuid: 'VOL-LIB' }, id: 'x' });
  const w: { say: string | null | 'throw' | 'hang' } = { say: 'VOL-OLD' };
  const asked: string[] = [];
  Object.assign(d as unknown as Record<string, unknown>, {
    volumeInfo: async (m: string) => {
      asked.push(m);
      if (w.say === 'throw') throw new Error('diskutil: timed out');
      if (w.say === 'hang') return new Promise(() => {});
      return { uuid: w.say, name: w.say ? 'Library' : null };
    },
    // Two disks of one model that dropped off together and came back in the other order: the same mount, the same
    // device number, and nothing of the volume's own that tells them apart.
    deviceOf: () => 5,
    volumeMark: () => 'same',
  });
  return { d, mount, w, asked };
}

test('two disks of one name that swap places between two reads of the list (the same mount, the same device number): the real library disk is never advised to be erased', async () => {
  const { d, mount, w, asked } = await swapWorld('swap-open');
  // (The old disk bears the library disk's name: since the seventh pass it is asked to be renamed, never erased.)
  assert.equal((await candidates(d))[0].reason, 'disk_has_library_same_name', 'the old disk, read first');
  // Both drop off the bus and come back in the other order: the library disk is now at "Library 1".
  w.say = 'VOL-LIB';
  assert.equal((await candidates(d))[0].reason, 'disk_is_library');
  await assert.rejects(() => d.add(mount), /^Error: disk_is_library$/);
  // A disk with a library's folders is asked at every read (such disks are few): no remembered id stands for it.
  assert.equal(asked.length, 3);
});

test('the same swap while the card is closed for an hour: the first read after it asks the Mac again', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { d, w } = await swapWorld('swap-closed');
  assert.equal((await candidates(d))[0].reason, 'disk_has_library_same_name');
  now += 60 * 60_000;
  w.say = 'VOL-LIB';
  assert.equal((await candidates(d))[0].reason, 'disk_is_library');
});

test('a disk with a library\'s folders whose id the Mac does not say at this read cannot be told: no advice to erase it from what an earlier read said', async (t) => {
  const { d, w } = await swapWorld('swap-silent');
  assert.equal((await candidates(d))[0].reason, 'disk_has_library_same_name');
  for (const say of [null, 'throw'] as const) {
    w.say = say;
    assert.equal((await candidates(d))[0].reason, 'disk_unknown', String(say));
  }
  // The Mac too slow at this read: the same, within the list's wait.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  w.say = 'hang';
  const reading = candidates(d);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(6_000);
  assert.equal((await reading)[0].reason, 'disk_unknown');
});

test('a disk with no library\'s folders: another volume at the same mount with the same device number is asked about again', async () => {
  const { d, a, b, read } = await twoDisks(async (m) => ({ uuid: `VOL-${path.basename(m)}`, name: path.basename(m) }));
  const marks: Record<string, string> = { [a]: 'born-1', [b]: 'born-2' };
  Object.assign(d as unknown as Record<string, unknown>, { volumeMark: (m: string) => marks[m] ?? null });
  await candidates(d);
  await candidates(d);
  assert.equal(read.times, 1);
  // Another volume at "Spare A" with the same device number: what tells the volumes apart differs, and the list read
  // for the volume of before says nothing of it.
  marks[a] = 'born-3';
  assert.deepEqual((await candidates(d)).map((c) => c.reason), [null, null]);
  assert.equal(read.times, 2);
});

test('a volume id is the same whatever the case of its letters: an id on file in small letters is the library disk the Mac names in capitals', async () => {
  const mount = path.join(tmp, 'case', 'Library 1');
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  folder(path.join(mount, 'CineHarbor', '.downloads'));
  const own = await withFiles(mount, { file: { root: '/Volumes/Library/CineHarbor', uuid: 'vol-lib-0001' }, id: 'VOL-LIB-0001' });
  assert.equal((await candidates(own.d))[0].reason, 'disk_is_library');
  await assert.rejects(() => own.d.add(mount), /^Error: disk_is_library$/);
  const xr = '/Volumes/Fast SSD/CineHarbor';
  const extra = await withFiles(mount, { file: { root: '/Volumes/Library/CineHarbor', uuid: 'VOL-LIB-0001' }, extraFile: { [xr]: 'vol-ssd-0002' }, id: 'VOL-SSD-0002', extras: [{ slug: 'fast-ssd', name: 'Fast SSD', root: xr }] });
  assert.equal((await candidates(extra.d))[0].reason, 'disk_is_library');
});

test('a disk that changes while the list waits for the Mac has no id of this moment: no advice to erase it', async () => {
  // A disk with a library's folders, and another volume at that mount by the time the Mac answers.
  const { d, w } = await swapWorld('swap-during');
  let dev = 5;
  w.say = 'VOL-OLD';
  Object.assign(d as unknown as Record<string, unknown>, {
    deviceOf: () => dev,
    volumeInfo: async () => {
      dev = 6;
      return { uuid: 'VOL-OLD', name: 'Library' };
    },
  });
  assert.equal((await candidates(d))[0].reason, 'disk_unknown');
  // A disk with no library's folders asked from memory, that holds one by the time the list is made: the same.
  const { d: d2, a } = await twoDisks(async (m) => {
    if (m.endsWith('Spare A')) folder(path.join(m, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
    return { uuid: `VOL-${path.basename(m)}`, name: path.basename(m) };
  });
  assert.equal((await candidates(d2)).find((c) => c.mount === a)?.reason, 'disk_unknown');
  fs.rmSync(path.join(a, 'CineHarbor'), { recursive: true, force: true });
  // The same on a disk where nothing else tells the two moments apart (the mark of the volume could not show it).
  const { d: d3, a: a3 } = await twoDisks(async (m) => {
    if (m.endsWith('Spare A')) folder(path.join(m, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
    return { uuid: `VOL-${path.basename(m)}`, name: path.basename(m) };
  });
  Object.assign(d3 as unknown as Record<string, unknown>, { volumeMark: () => 'same' });
  assert.equal((await candidates(d3)).find((c) => c.mount === a3)?.reason, 'disk_unknown');
  fs.rmSync(path.join(a3, 'CineHarbor'), { recursive: true, force: true });
});

// ---------- Seventh pass (FIXES-DISKS-7.md): a disk that bears the library disk's name is never sent to Disk Utility ----------

type Twin = Candidate & { renameTo?: string | null };
const twins = async (d: { list: () => Promise<unknown> }) => ((await d.list()) as { candidates: Twin[] }).candidates;
/** The Mac's side of a rename, for a LibraryDisks of the tests: each rename asked (mount, name), and how it answers. */
function renames(d: unknown, answer: () => Promise<void> = async () => {}) {
  const asked: [string, string][] = [];
  Object.assign(d as Record<string, unknown>, { renameVolume: (mount: string, name: string) => (asked.push([mount, name]), answer()) });
  return asked;
}
const setState = (d: unknown, k: string, v: unknown) => (d as { state: { set: (k: string, v: unknown) => void } }).state.set(k, v);

/** The old disk of a library move whose rename failed: it still bears the library disk's name, a full copy on it. */
function twinDisk(dir: string, mountName = 'Library 1') {
  const mount = path.join(tmp, dir, mountName);
  folder(path.join(mount, 'CineHarbor', 'Movies', 'A Film (2001)'), ['A Film (2001).mkv']);
  folder(path.join(mount, 'CineHarbor', '.downloads'));
  return mount;
}
const MAIN7 = '/Volumes/Library/CineHarbor';
const FILED7 = [{ root: MAIN7, uuid: 'VOL-NEW', extra: false }];

test('a disk that holds a library\'s folders and bears the library disk\'s name is never advised to be erased: its row asks to rename it first, and Add says the same', async () => {
  const mount = twinDisk('twin-row');
  const { d } = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  const [row] = await twins(d);
  assert.equal(row.reason, 'disk_has_library_same_name');
  assert.equal(row.renameTo, 'Library old');
  await assert.rejects(() => d.add(mount), /^Error: disk_has_library_same_name$/);
  // Once its name differs, the row is the usual one: the advice to erase it, now safe to follow; no rename.
  const renamed = twinDisk('twin-row', 'Library old');
  const other = await rig(renamed, { name: 'Library old', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  assert.deepEqual((await twins(other.d)).map((c) => [c.reason, c.renameTo ?? null]), [['disk_has_library', null]]);
  // The name the library move gives an old disk: the short form on a disk whose format takes 11 letters at most.
  const long = { name: 'Library Disk', libraryRoot: '/Volumes/Library Disk/CineHarbor', id: 'VOL-OLD', remembered: [{ root: '/Volumes/Library Disk/CineHarbor', uuid: 'VOL-NEW', extra: false }] };
  const ex = await rig(twinDisk('twin-long', 'Library Disk 1'), long);
  assert.equal((await twins(ex.d))[0].renameTo, 'Library old');
  const mac = await rig(twinDisk('twin-long-apfs', 'Library Disk 1'), long);
  const apfs = (m: string) => ({ device: '/dev/disk9s1', mountPoint: m, name: path.basename(m), sizeBytes: 24e12, usedBytes: 11e12, availableBytes: 13e12, external: true, libraryRoot: `${m}/CineHarbor`, fsType: 'apfs', readOnly: false });
  const twinMount = path.join(tmp, 'twin-long-apfs', 'Library Disk 1');
  Object.assign(mac.d as unknown as Record<string, unknown>, { listDisks: async () => [apfs(twinMount)] });
  assert.equal((await twins(mac.d)).find((c) => c.mount === twinMount)?.renameTo, 'Library Disk old');
  // Never a name that is mounted now: the next one; both taken, the first with a number (eighth pass, N2).
  const taken = path.join(tmp, 'twin-long-apfs', 'Library Disk old');
  folder(taken);
  Object.assign(mac.d as unknown as Record<string, unknown>, { listDisks: async () => [apfs(twinMount), apfs(taken)] });
  assert.equal((await twins(mac.d)).find((c) => c.mount === twinMount)?.renameTo, 'Library old');
  const taken2 = path.join(tmp, 'twin-long-apfs', 'Library old');
  folder(taken2);
  Object.assign(mac.d as unknown as Record<string, unknown>, { listDisks: async () => [apfs(twinMount), apfs(taken), apfs(taken2)] });
  const none = (await twins(mac.d)).find((c) => c.mount === twinMount);
  assert.equal(none?.reason, 'disk_has_library_same_name');
  assert.equal(none?.renameTo, 'Library Disk old 2');
});

test('renaming the disk that bears the library disk\'s name reads its id from the Mac at that moment, and renames only a disk known to be none of the library disks', async () => {
  const mount = twinDisk('twin-rename');
  const ok = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  const asked = renames(ok.d);
  assert.deepEqual(await ok.d.renameTwin(mount), { to: 'Library old' });
  assert.deepEqual(asked, [[mount, 'Library old']]);
  assert.deepEqual(ok.calls, [], 'something else was done');
  for (const [world, o, refusal] of [
    ['the Mac does not say its id', { id: null }, /^Error: rename_unknown$/],
    ['its id is the library disk\'s', { id: 'VOL-NEW' }, /^Error: disk_is_library$/],
    ['its id is the library disk\'s, in small letters on file', { id: 'VOL-NEW', remembered: [{ root: MAIN7, uuid: 'vol-new', extra: false }] }, /^Error: disk_is_library$/],
    ['one library disk\'s id is not on file', { id: 'VOL-OLD', extras: [{ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' }] }, /^Error: rename_unknown$/],
    ['no library disk\'s id is on file', { id: 'VOL-OLD', remembered: [] }, /^Error: rename_unknown$/],
  ] as [string, Parameters<typeof rig>[1], RegExp][]) {
    const r = await rig(mount, { name: 'Library', libraryRoot: MAIN7, remembered: FILED7, ...o });
    const a = renames(r.d);
    await assert.rejects(() => r.d.renameTwin(mount), refusal, world);
    assert.deepEqual(a, [], `${world}: renamed`);
  }
  // The Mac's tool failing is not an answer either.
  const fails = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  Object.assign(fails.d as unknown as Record<string, unknown>, { volumeInfo: async () => Promise.reject(new Error('diskutil: timed out')) });
  const a2 = renames(fails.d);
  await assert.rejects(() => fails.d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual(a2, []);
  // During a library move: refused, and the Mac is asked nothing.
  for (const phase of ['copying', 'copied', 'switching']) {
    const r = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
    let ids = 0;
    Object.assign(r.d as unknown as Record<string, unknown>, { volumeInfo: async () => (ids++, { uuid: 'VOL-OLD', name: 'Library' }) });
    const a = renames(r.d);
    setState(r.d, 'migrate', { phase });
    await assert.rejects(() => r.d.renameTwin(mount), /^Error: library_move_running$/, phase);
    assert.deepEqual([ids, a.length], [0, 0], `${phase}: the Mac was asked`);
  }
  // A disk not mounted any more, or whose name is not a library disk's: nothing renamed.
  const gone = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  const a3 = renames(gone.d);
  await assert.rejects(() => gone.d.renameTwin(path.join(tmp, 'twin-rename', 'Elsewhere')), /^Error: disk_not_found$/);
  const own = await rig(mount, { volumeName: 'Library old', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  const a4 = renames(own.d);
  await assert.rejects(() => own.d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual([a3, a4], [[], []]);
});

test('the swap of two disks of one name between the list and the tap: the disk renamed is never a library disk', async () => {
  const { d, mount, w } = await swapWorld('twin-swap');
  assert.equal((await candidates(d))[0].reason, 'disk_has_library_same_name');
  const asked = renames(d);
  // Both drop off the bus and come back in the other order: the library disk is now at that mount.
  w.say = 'VOL-LIB';
  await assert.rejects(() => (d as unknown as { renameTwin: (m: string) => Promise<unknown> }).renameTwin(mount), /^Error: disk_is_library$/);
  assert.deepEqual(asked, []);
});

test('a disk that changes while the Mac is asked which disk it is, before a rename: nothing is renamed', async () => {
  const mount = twinDisk('twin-change');
  const { d } = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  const asked = renames(d);
  let mark = 'one';
  Object.assign(d as unknown as Record<string, unknown>, {
    deviceOf: () => 5,
    volumeMark: () => mark,
    volumeInfo: async () => ((mark = 'two'), { uuid: 'VOL-OLD', name: 'Library' }),
  });
  await assert.rejects(() => d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual(asked, []);
  // The same with the device number.
  let dev = 5;
  Object.assign(d as unknown as Record<string, unknown>, {
    deviceOf: () => dev,
    volumeMark: () => 'one',
    volumeInfo: async () => ((dev = 6), { uuid: 'VOL-OLD', name: 'Library' }),
  });
  await assert.rejects(() => d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual(asked, []);
});

test('a rename the Mac refuses says so with the Mac\'s own words, and one at a time: a second tap while one is out is refused', async () => {
  const mount = twinDisk('twin-refused');
  const { d } = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  renames(d, async () => Promise.reject(Object.assign(new Error('Command failed'), { stderr: 'Failed to rename volume: permission denied\n' })));
  await assert.rejects(() => d.renameTwin(mount), /^Error: rename_failed: Failed to rename volume: permission denied$/);
  // A rename still out: the second tap (another device) is refused, the first goes on.
  let finish: () => void = () => {};
  const asked = renames(d, () => new Promise<void>((r) => (finish = r)));
  const first = d.renameTwin(mount);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  await assert.rejects(() => d.renameTwin(mount), /^Error: busy_renaming$/);
  finish();
  assert.deepEqual(await first, { to: 'Library old' });
  assert.equal(asked.length, 1);
  // Over: the next one runs.
  renames(d);
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old' });
});

test('a rename the Mac does not answer is given up within a minute, and the next one can run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mount = twinDisk('twin-hang');
  const { d } = await rig(mount, { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 });
  renames(d, () => new Promise<void>(() => {}));
  let out = '';
  const first = d.renameTwin(mount).then(() => (out = 'renamed'), (e: Error) => (out = e.message));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  await first;
  assert.match(out, /^rename_failed: /);
  renames(d);
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old' });
});

test('a swap after the Mac answered and before the list is made (the same device number, another volume) has no id of this moment: no advice to erase it', async () => {
  const { d, w } = await swapWorld('twin-mark');
  w.say = 'VOL-OLD';
  let mark = 'old disk';
  Object.assign(d as unknown as Record<string, unknown>, {
    volumeMark: () => mark,
    volumeInfo: async () => ((mark = 'library disk'), { uuid: 'VOL-OLD', name: 'Library' }),
  });
  assert.equal((await candidates(d))[0].reason, 'disk_unknown');
});

// ---------- Eighth pass (FIXES-DISKS-8.md): a disk that needs another name always gets one from the card ----------

const apfsDisk = (m: string) => ({ device: '/dev/disk9s1', mountPoint: m, name: path.basename(m), sizeBytes: 24e12, usedBytes: 11e12, availableBytes: 13e12, external: true, libraryRoot: `${m}/CineHarbor`, fsType: 'apfs', readOnly: false });
const exfatDisk = (m: string) => ({ ...apfsDisk(m), fsType: 'exfat' });
const mounts = (d: unknown, disks: unknown[]) => Object.assign(d as Record<string, unknown>, { listDisks: async () => disks });
const twinOpts = { name: 'Library', libraryRoot: MAIN7, id: 'VOL-OLD', remembered: FILED7 };
/** Every name a disk named "Library" can be given: the move's, then with a number, whole and shortened. */
const NUMBERED = [2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`Library old ${n}`, `Libra old ${n}`]);

test('with the names the library move gives an old disk taken, the row offers the same name with a number, and the rename gives that one', async () => {
  const mount = twinDisk('n2-numbered');
  const old = path.join(tmp, 'n2-numbered', 'Library old');
  folder(old);
  // On a disk whose format takes 11 letters at most, shortened the way the move shortens a name.
  const ex = await rig(mount, twinOpts);
  mounts(ex.d, [exfatDisk(mount), exfatDisk(old)]);
  const row = (await twins(ex.d)).find((c) => c.mount === mount);
  assert.deepEqual([row?.reason, row?.renameTo], ['disk_has_library_same_name', 'Libra old 2']);
  const asked = renames(ex.d);
  assert.deepEqual(await ex.d.renameTwin(mount), { to: 'Libra old 2' });
  assert.deepEqual(asked, [[mount, 'Libra old 2']]);
  // On a Mac format the whole name; a numbered name that is taken too is passed over, up to 9.
  const mac = await rig(mount, twinOpts);
  mounts(mac.d, [apfsDisk(mount), apfsDisk(old)]);
  assert.equal((await twins(mac.d)).find((c) => c.mount === mount)?.renameTo, 'Library old 2');
  honestExternals(mac.d, NUMBERED.slice(0, 14).map((n) => external(n, null, 'apfs')));
  assert.equal((await twins(mac.d)).find((c) => c.mount === mount)?.renameTo, 'Library old 9');
  const a2 = renames(mac.d);
  assert.deepEqual(await mac.d.renameTwin(mount), { to: 'Library old 9' });
  assert.deepEqual(a2, [[mount, 'Library old 9']]);
});

test('a name borne by a disk that is plugged in and not mounted is passed over, whatever the case of its letters; a library disk\'s name is never given', async () => {
  const mount = twinDisk('n2-unmounted');
  const { d } = await rig(mount, twinOpts);
  mounts(d, [apfsDisk(mount)]);
  honestExternals(d, [external('library OLD', null, 'apfs')]);
  assert.equal((await twins(d))[0].renameTo, 'Library old 2');
  const asked = renames(d);
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old 2' });
  assert.deepEqual(asked, [[mount, 'Library old 2']]);
  // Another library disk is named "Library old" (not connected now): never its name.
  const extras = [{ slug: 'library-old', name: 'Library old', root: '/Volumes/Library old/CineHarbor' }];
  const lib = await rig(mount, { ...twinOpts, extras, remembered: [...FILED7, { root: extras[0].root, uuid: 'VOL-X', extra: true }] });
  mounts(lib.d, [apfsDisk(mount)]);
  assert.equal((await twins(lib.d))[0].renameTo, 'Library old 2');
});

test('only with every name taken is there no button: the row says so, and a tap of a page of before is refused with words of its own, nothing renamed', async () => {
  const mount = twinDisk('n2-none');
  const { d } = await rig(mount, twinOpts);
  mounts(d, [apfsDisk(mount)]);
  const all = ['Library old', ...NUMBERED];
  honestExternals(d, all.map((n) => external(n, null, 'apfs')));
  const [row] = await twins(d);
  assert.deepEqual([row.reason, row.renameTo], ['disk_has_library_same_name', null]);
  const asked = renames(d);
  await assert.rejects(() => d.renameTwin(mount), /^Error: rename_no_name$/);
  assert.deepEqual(asked, []);
  // One of them unplugged: the button is back.
  honestExternals(d, all.filter((n) => n !== 'Library old 4').map((n) => external(n, null, 'apfs')));
  assert.equal((await twins(d))[0].renameTo, 'Library old 4');
});

test('a list of the Mac\'s disks that is empty, fails, is no list or misses the very disk asked about names no free name: the row cannot be told this time, and nothing is renamed', async (t) => {
  const mount = twinDisk('n2-blind');
  for (const [world, parts] of [
    ['empty', async () => []],
    ['failing', async () => Promise.reject(new Error('diskutil: exit 1'))],
    ['no list (cut by the Mac)', async () => null],
    ['without this disk', async () => [external('Fast SSD', '/Volumes/Fast SSD', 'apfs')]],
  ] as [string, () => Promise<unknown[] | null>][]) {
    const { d } = await rig(mount, twinOpts);
    Object.assign(d as unknown as Record<string, unknown>, { diskList: parts });
    const [row] = await twins(d);
    assert.deepEqual([row.reason, row.renameTo], ['disk_unknown', null], world);
    const asked = renames(d);
    await assert.rejects(() => d.renameTwin(mount), /^Error: rename_unknown$/, world);
    assert.deepEqual(asked, [], world);
  }
  // A list that does not come: the row waits six seconds at most, the rename twenty.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { d } = await rig(mount, twinOpts);
  Object.assign(d as unknown as Record<string, unknown>, { diskList: () => new Promise(() => {}) });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  let rows: Twin[] | null = null;
  const reading = twins(d).then((r) => (rows = r));
  await settle();
  t.mock.timers.tick(6_000);
  await reading;
  assert.deepEqual([rows![0].reason, rows![0].renameTo], ['disk_unknown', null]);
  const asked = renames(d);
  let out = '';
  const tap = d.renameTwin(mount).then(() => (out = 'renamed'), (e: Error) => (out = e.message));
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  await tap;
  assert.equal(out, 'rename_unknown');
  assert.deepEqual(asked, []);
});

test('an empty disk that bears a library disk\'s name gets the same button, and the rename by its id read at the tap, with every refusal of the disk that holds a library', async () => {
  const mount = path.join(tmp, 'n2-empty', 'Library 1');
  folder(mount);
  const ok = await rig(mount, twinOpts);
  const [row] = await twins(ok.d);
  assert.deepEqual([row.reason, row.sameNameAs, row.holdsLibrary, row.renameTo], ['disk_same_name', 'Library', false, 'Library old']);
  let ids = 0;
  // (The Mac's list is one answer, the question about this very disk another: only that one is counted.)
  Object.assign(ok.d as unknown as Record<string, unknown>, { volumeInfo: async () => (ids++, { uuid: 'VOL-OLD', name: 'Library' }), diskList: async () => [external('Library', mount, 'exfat', 'VOL-OLD')] });
  const asked = renames(ok.d);
  assert.deepEqual(await ok.d.renameTwin(mount), { to: 'Library old' });
  assert.deepEqual([asked, ids], [[[mount, 'Library old']], 1], 'renamed without asking the Mac which disk it is at the tap');
  assert.deepEqual(ok.calls, []);
  for (const [world, o, rowReason, refusal] of [
    ['the Mac does not say its id', { id: null }, 'disk_unknown', /^Error: rename_unknown$/],
    ['its id is the library disk\'s', { id: 'VOL-NEW' }, 'disk_is_library', /^Error: disk_is_library$/],
    ['its id is the library disk\'s, in small letters on file', { id: 'VOL-NEW', remembered: [{ root: MAIN7, uuid: 'vol-new', extra: false }] }, 'disk_is_library', /^Error: disk_is_library$/],
    ['one library disk\'s id is not on file', { extras: [{ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' }] }, 'disk_unknown', /^Error: rename_unknown$/],
    ['no library disk\'s id is on file', { remembered: [] }, 'disk_unknown', /^Error: rename_unknown$/],
  ] as [string, Parameters<typeof rig>[1], string, RegExp][]) {
    const r = await rig(mount, { ...twinOpts, ...o });
    const [c] = await twins(r.d);
    assert.deepEqual([c.reason, c.renameTo], [rowReason, null], world);
    const a = renames(r.d);
    await assert.rejects(() => r.d.renameTwin(mount), refusal, world);
    assert.deepEqual(a, [], `${world}: renamed`);
    // Add gives the row's answer.
    await assert.rejects(() => r.d.add(mount), new RegExp(`^Error: ${rowReason}$`), world);
    assert.deepEqual(r.calls, [], world);
  }
  // During a library move: refused, the Mac asked nothing.
  const moving = await rig(mount, twinOpts);
  const a = renames(moving.d);
  setState(moving.d, 'migrate', { phase: 'copying' });
  await assert.rejects(() => moving.d.renameTwin(mount), /^Error: library_move_running$/);
  // The disk changed while the Mac was asked: nothing is known of the one there now.
  const swapped = await rig(mount, twinOpts);
  const a2 = renames(swapped.d);
  let mark = 'one';
  Object.assign(swapped.d as unknown as Record<string, unknown>, { deviceOf: () => 5, volumeMark: () => mark, volumeInfo: async () => ((mark = 'two'), { uuid: 'VOL-OLD', name: 'Library' }) });
  await assert.rejects(() => swapped.d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual([a, a2], [[], []]);
});

test('the list names another name only for a disk known to be none of the library\'s that bears a library disk\'s name: never for one that cannot be told, the library disk itself, or a disk of another name', async () => {
  const twin = twinDisk('n2-reasons');
  const empty = path.join(tmp, 'n2-reasons-empty', 'Library 1');
  folder(empty);
  for (const [world, mount, o, reason] of [
    ['a copy whose id the Mac does not say', twin, { id: null }, 'disk_unknown'],
    ['a copy while one library id is not on file', twin, { remembered: [] }, 'disk_unknown'],
    ['the library disk itself under another name', twin, { id: 'VOL-NEW' }, 'disk_is_library'],
    ['the library disk itself, empty', empty, { id: 'VOL-NEW' }, 'disk_is_library'],
    ['an empty disk whose id the Mac does not say', empty, { id: null }, 'disk_unknown'],
    ['a copy of another name', twinDisk('n2-reasons', 'Old Library'), { name: 'Old Library' }, 'disk_has_library'],
  ] as [string, string, Parameters<typeof rig>[1], string][]) {
    const { d } = await rig(mount, { ...twinOpts, ...o });
    const [c] = await twins(d);
    assert.deepEqual([c.reason, c.renameTo], [reason, null], world);
  }
  const spare = path.join(tmp, 'n2-reasons', 'Fast SSD');
  folder(spare);
  const { d } = await rig(spare, { ...twinOpts, name: 'Fast SSD' });
  assert.deepEqual((await twins(d)).map((c) => [c.reason, c.renameTo]), [[null, null]]);
});

// ---------- Eighth pass, N6: what the checks' mutants showed no test held ----------

test('a library move that begins while the Mac is asked which disk it is refuses the rename: nothing is renamed', async () => {
  const mount = twinDisk('n6-move');
  const { d } = await rig(mount, twinOpts);
  const asked = renames(d);
  Object.assign(d as unknown as Record<string, unknown>, {
    volumeInfo: async () => (setState(d, 'migrate', { phase: 'copying' }), { uuid: 'VOL-OLD', name: 'Library' }),
  });
  await assert.rejects(() => d.renameTwin(mount), /^Error: library_move_running$/);
  assert.deepEqual(asked, []);
  // The move over: the rename runs.
  setState(d, 'migrate', { phase: 'done' });
  Object.assign(d as unknown as Record<string, unknown>, { volumeInfo: async () => ({ uuid: 'VOL-OLD', name: 'Library' }) });
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old' });
});

test('the question which disk it is, at a rename, has a limit of its own: a Mac silent for twenty seconds renames nothing, and the next tap can run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mount = twinDisk('n6-idlimit');
  const { d } = await rig(mount, twinOpts);
  const asked = renames(d);
  Object.assign(d as unknown as Record<string, unknown>, { volumeInfo: () => new Promise(() => {}) });
  let out = '';
  const tap = d.renameTwin(mount).then(() => (out = 'renamed'), (e: Error) => (out = e.message));
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  await settle();
  t.mock.timers.tick(19_000);
  await settle();
  assert.equal(out, '', 'given up before its limit');
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(out, 'rename_unknown');
  await tap;
  assert.deepEqual(asked, []);
  Object.assign(d as unknown as Record<string, unknown>, { volumeInfo: async () => ({ uuid: 'VOL-OLD', name: 'Library' }) });
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old' });
});

test('a disk that is not an external one is never renamed, and the Mac is not asked about it', async () => {
  const mount = twinDisk('n6-internal');
  const { d } = await rig(mount, twinOpts);
  mounts(d, [{ ...apfsDisk(mount), external: false }]);
  honestExternals(d, [external('Library', mount, 'apfs')]);
  let ids = 0;
  Object.assign(d as unknown as Record<string, unknown>, { volumeInfo: async () => (ids++, { uuid: 'VOL-OLD', name: 'Library' }) });
  const asked = renames(d);
  await assert.rejects(() => d.renameTwin(mount), /^Error: disk_not_found$/);
  assert.deepEqual([asked, ids], [[], 0]);
});

test('a name taken between the list and the tap is not swapped for another one behind the owner\'s back: the tap is refused, nothing renamed, and the next read of the row offers the next name', async () => {
  const mount = twinDisk('n2-race');
  const { d } = await rig(mount, twinOpts);
  mounts(d, [apfsDisk(mount)]);
  honestExternals(d);
  assert.equal((await twins(d))[0].renameTo, 'Library old');
  // A disk named "Library old" is plugged in right after the row was read (the list's shared read is 15 seconds old at most).
  Object.assign(d as unknown as Record<string, unknown>, { diskList: async () => [external('Library', mount, 'apfs', 'VOL-OLD'), external('Library old', null, 'apfs')] });
  const asked = renames(d);
  await assert.rejects(() => (d as unknown as { renameTwin: (m: string, to: string) => Promise<unknown> }).renameTwin(mount, 'Library old'), /^Error: rename_no_name$/);
  assert.deepEqual(asked, []);
  // The refusal drops the shared read: the row read next offers the name that is free now, and its tap gives it.
  assert.equal((await twins(d))[0].renameTo, 'Library old 2');
  assert.deepEqual(await (d as unknown as { renameTwin: (m: string, to: string) => Promise<unknown> }).renameTwin(mount, 'Library old 2'), { to: 'Library old 2' });
  assert.deepEqual(asked, [[mount, 'Library old 2']]);
  // An empty disk of that name, whose row may rest on a read of the Mac's list up to 15 seconds old: the same.
  const bare = path.join(tmp, 'n2-race-empty', 'Library 1');
  folder(bare);
  const e = await rig(bare, twinOpts);
  assert.equal((await twins(e.d))[0].renameTo, 'Library old');
  Object.assign(e.d as unknown as Record<string, unknown>, { diskList: async () => [external('Library', bare, 'exfat', 'VOL-OLD'), external('Library old', null, 'apfs')] });
  assert.equal((await twins(e.d))[0].renameTo, 'Library old', 'the shared read was not shared');
  const asked2 = renames(e.d);
  await assert.rejects(() => e.d.renameTwin(bare, 'Library old'), /^Error: rename_no_name$/);
  // (An exFAT disk takes 11 letters at most: the short form of the numbered name.)
  assert.equal((await twins(e.d))[0].renameTo, 'Libra old 2');
  assert.deepEqual(asked2, []);
});

// ---------- The erase round, first step (FIXES-ERASE-DRAFT.md F2, F5, F6; the rulings' R6): the plain list is the list ----------

/**
 * The owner's Mac as its plain list answers (test/ownerdisks.ts), read through the real reader: the library is
 * "Library Disk" (its id on file), and the disk at `mount` is the old disk of a move, mounted, still under the library
 * disk's name, a full copy on it. `list`: what the Mac answers for `diskutil list -plist`.
 */
async function ownerMac(dir: string, list: (mount: string) => string, o: { external?: string | null; info?: { uuid: string | null; name: string | null } } = {}) {
  const { readDiskList } = await import('../src/system/disks.ts');
  const own = await import('./ownerdisks.ts');
  const mount = twinDisk(dir, 'Library Disk 1');
  const root = '/Volumes/Library Disk/CineHarbor';
  const { d } = await rig(mount, { name: 'Library Disk', libraryRoot: root, id: own.OLD_ID, remembered: [{ root, uuid: own.LIBRARY_ID, extra: false }] });
  const asked: string[] = [];
  const tool = async (args: string[]) => {
    asked.push(args.join(' '));
    return args.includes('external') ? (o.external === undefined ? own.OWNER_EXTERNAL : (o.external ?? Promise.reject(new Error('no answer')))) : list(mount);
  };
  Object.assign(d as unknown as Record<string, unknown>, { diskList: () => readDiskList(tool), listRead: null, ...(o.info ? { volumeInfo: async () => o.info } : {}) });
  return { d, mount, asked, own };
}

test('on the owner\'s Mac the row of the old disk gets its id and its name from the Mac\'s plain list alone, and a name borne by any disk of that list, mounted or not, external or not, is passed over', async () => {
  const own = await import('./ownerdisks.ts');
  // The old disk mounted under the library disk's name; the library disk itself plugged in and not mounted.
  const world = (mount: string, more: string[] = []) => own.outsideList(own.libraryEntry({ mount: null }), own.oldEntry({ name: 'Library Disk', mount }), ...own.SSD, ...more);
  const mac = await ownerMac('owner-row', (m) => world(m));
  const [row] = await twins(mac.d);
  assert.deepEqual([row.reason, row.sameNameAs, row.renameTo], ['disk_has_library_same_name', 'Library Disk', 'Library old']);
  // Two questions for the whole card, none per disk.
  assert.deepEqual(mac.asked.sort(), ['list -plist', 'list -plist external physical']);
  // A volume of the Mac's own disk — not external, not mounted — bears that name: taken all the same.
  const inner = own.container('disk8', 'disk0s2', own.volume('disk8s1', 'LIBRARY OLD', 'F0000000-0000-4000-8000-000000000008', { mount: null }));
  const taken = await ownerMac('owner-row-taken', (m) => world(m, [inner]));
  assert.equal((await twins(taken.d))[0].renameTo, 'Libra old 2');
  const asked = renames(taken.d);
  assert.deepEqual(await taken.d.renameTwin(taken.mount), { to: 'Libra old 2' });
  assert.deepEqual(asked, [[taken.mount, 'Libra old 2']]);
  // Which whole disks are external not said: the names and the ids stand, and the row is the same.
  const half = await ownerMac('owner-row-half', (m) => world(m), { external: null });
  assert.deepEqual((await twins(half.d)).map((c) => [c.reason, c.renameTo]), [['disk_has_library_same_name', 'Library old']]);
});

test('a list the Mac cut names no free name and no disk: the row cannot be told and has no button, and the rename is refused, nothing renamed', async () => {
  const own = await import('./ownerdisks.ts');
  const entries = (mount: string) => [...own.MAC, own.libraryEntry({ mount: null }), own.oldEntry({ name: 'Library Disk', mount }), ...own.SSD];
  for (const [world, list] of [
    ['a whole disk named with no entry', (m: string) => own.ownerList({ entries: entries(m), wholeDisks: ['disk9'] })],
    ['a partition named with no entry', (m: string) => own.ownerList({ entries: entries(m), allDisks: ['disk5s3'] })],
    ['an entry with no device id', (m: string) => own.ownerList({ entries: entries(m), more: '<dict><key>Content</key><string>GUID_partition_scheme</string></dict>' })],
  ] as [string, (m: string) => string][]) {
    const mac = await ownerMac(`owner-cut-${world.length}`, list);
    assert.deepEqual((await twins(mac.d)).map((c) => [c.reason, c.renameTo]), [['disk_unknown', null]], world);
    const asked = renames(mac.d);
    await assert.rejects(() => mac.d.renameTwin(mac.mount), /^Error: rename_unknown$/, world);
    assert.deepEqual(asked, [], world);
  }
});

test('a list that lacks another disk that is mounted now names no free name: the row has no button and the rename is refused', async () => {
  const mount = twinDisk('f2-other-missing');
  const other = path.join(tmp, 'f2-other-missing', 'Spare SSD');
  folder(other);
  const { d } = await rig(mount, twinOpts);
  mounts(d, [exfatDisk(mount), apfsDisk(other)]);
  // The Mac's list holds the disk asked about and not the other one, which is mounted at this moment.
  Object.assign(d as unknown as Record<string, unknown>, { diskList: async () => [external('Library', mount, 'exfat', 'VOL-OLD')], listRead: null });
  const row = (await twins(d)).find((c) => c.mount === mount)!;
  assert.deepEqual([row.reason, row.renameTo], ['disk_unknown', null]);
  const asked = renames(d);
  await assert.rejects(() => d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual(asked, []);
  // With it in the list: the button, and the rename.
  Object.assign(d as unknown as Record<string, unknown>, { diskList: async () => [external('Library', mount, 'exfat', 'VOL-OLD'), external('Spare SSD', other, 'apfs')], listRead: null });
  assert.equal((await twins(d)).find((c) => c.mount === mount)!.renameTo, 'Library old');
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old' });
});

test('a rename whose two answers of the Mac name two volumes at that mount renames nothing', async () => {
  const mount = twinDisk('f2-two-answers');
  const { d } = await rig(mount, twinOpts);
  // The list, read at the tap, says another id at this mount than the question about this very disk.
  Object.assign(d as unknown as Record<string, unknown>, { diskList: async () => [external('Library', mount, 'exfat', 'VOL-SOMETHING-ELSE')] });
  const asked = renames(d);
  await assert.rejects(() => d.renameTwin(mount), /^Error: rename_unknown$/);
  assert.deepEqual(asked, []);
});

test('a disk with the library disk\'s name that the Mac does not class as external is in the Mac\'s plain list all the same: its row offers the other name, and the rename gives it', async () => {
  const mount = twinDisk('f6-not-external');
  const { d } = await rig(mount, twinOpts);
  // (The list of external disks alone did not hold it: the row said "checks again by itself" at every read, for ever.)
  Object.assign(d as unknown as Record<string, unknown>, { diskList: async () => [{ ...external('Library', mount, 'exfat', 'VOL-OLD'), external: false }], listRead: null });
  assert.deepEqual((await twins(d)).map((c) => [c.reason, c.renameTo]), [['disk_has_library_same_name', 'Library old']]);
  const asked = renames(d);
  assert.deepEqual(await d.renameTwin(mount), { to: 'Library old' });
  assert.deepEqual(asked, [[mount, 'Library old']]);
});

test('a row the Mac says nothing about for ten minutes on end stops saying that the app checks again by itself, until the Mac answers or another disk is at that mount', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const mount = twinDisk('f6-long');
  const { d } = await rig(mount, twinOpts);
  let mark = 'one';
  let list: unknown[] | null = null;
  Object.assign(d as unknown as Record<string, unknown>, { diskList: async () => list, listRead: null, deviceOf: () => 5, volumeMark: () => mark });
  const reason = async () => (await twins(d)).map((c) => [c.reason, c.renameTo]);
  assert.deepEqual(await reason(), [['disk_unknown', null]]);
  now += 9 * 60_000 + 59_000;
  assert.deepEqual(await reason(), [['disk_unknown', null]]);
  now += 1_000;
  assert.deepEqual(await reason(), [['disk_unknown_long', null]]);
  // Add is refused as before: what the disk is stays unknown, the code of the refusal is the old one.
  await assert.rejects(() => d.add(mount), /^Error: disk_has_library_same_name$|^Error: disk_unknown$/);
  // Unplugged and plugged in again (another volume at the mount as far as can be told): the ten minutes begin again.
  mark = 'two';
  assert.deepEqual(await reason(), [['disk_unknown', null]]);
  now += 10 * 60_000;
  assert.deepEqual(await reason(), [['disk_unknown_long', null]]);
  // A list that says the disk but not its id is as silent as no list.
  list = [external('Library', mount, 'exfat', null)];
  assert.deepEqual(await reason(), [['disk_unknown_long', null]]);
  // The Mac answers: the row is what it is, and a silence after that counts from its own beginning.
  list = [external('Library', mount, 'exfat', 'VOL-OLD')];
  assert.deepEqual(await reason(), [['disk_has_library_same_name', 'Library old']]);
  list = null;
  assert.deepEqual(await reason(), [['disk_unknown', null]]);
  // A disk that cannot be told because a library disk's id is missing from file is not the Mac's silence.
  const unfiled = await rig(mount, { ...twinOpts, remembered: [] });
  assert.equal((await twins(unfiled.d))[0].reason, 'disk_unknown');
  now += 60 * 60_000;
  assert.equal((await twins(unfiled.d))[0].reason, 'disk_unknown');
});

test('a disk added to the library is marked at once for macOS not to index, after its folders are made and before the engines restart; a refused add marks nothing', async () => {
  const mount = path.join(tmp, 'Marked');
  folder(mount);
  const { d, calls } = await rig(mount);
  Object.assign(d as never, { noIndex: (m: string) => void calls.push(`mark ${path.basename(m)} ${fs.existsSync(path.join(m, 'CineHarbor', 'TV'))}`) });
  await d.add(mount);
  assert.deepEqual(calls, ['note Marked VOL-ADDED', 'mark Marked true', 'apply', 'plex']);
  // Refused (it is a library disk already): nothing is marked again.
  await assert.rejects(() => d.add(mount), /already_library/);
  assert.equal(calls.filter((c) => c.startsWith('mark')).length, 1);
});

test('a marker that cannot be left is not an error of the add: the disk is added and the engines restart', async () => {
  const mount = path.join(tmp, 'Unmarked');
  folder(mount);
  const { d, calls, settings } = await rig(mount);
  Object.assign(d as never, {
    noIndex: () => {
      throw new Error('EROFS');
    },
  });
  const added = await d.add(mount);
  assert.equal(added.name, 'Unmarked');
  assert.equal(settings().libraryDisks.length, 1);
  assert.deepEqual(calls, ['note Unmarked VOL-ADDED', 'apply', 'plex']);
  // The real marker, on a folder that is not a disk's top (as every folder of a test is): nothing is written.
  assert.ok(!fs.existsSync(path.join(mount, '.metadata_never_index')));
});
