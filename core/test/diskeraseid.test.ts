// What says which disk it is (the volume's own id), the witnesses that must not contradict it, the shapes that are
// erased, the confirmation and the new name. Made-up names and ids on the owner's shape of list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask, eraseIt, mountOld, settle, setup, LIBRARY_ID, NEW_ID, SSD_ID } from './erasemac.ts';
import { efi, parts, s, n, volume, whole, container, OWNER_EXTERNAL, OWNER_LIST, ownerList, MAC, SSD, libraryEntry } from './ownerdisks.ts';
import { parsePlainList, type ListedVolume } from '../src/system/disks.ts';
import { eraseFormat, eraseNameWhy, eraseOffer, eraseShape, eraseTwin, likelyKind, noteCovers, oldDiskOf, proposeName, type EraseNote } from '../src/system/diskeraserules.ts';

type Env = ReturnType<typeof setup>;
const ACTIVE = ['checking', 'erasing', 'looking'];
const part = (id: string, content: string, more = '') => `<dict>${s('Content', content)}${s('DeviceIdentifier', id)}${n('Size', 1000)}${more}</dict>`;

test('a volume is read by its id: its name, format, size, where it is mounted, its partition\'s id and the real disk under it', async () => {
  const env = setup();
  await ask(env);
  const view = await ask(env);
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  const t = (env.rec() as unknown as { target: Record<string, unknown> }).target;
  assert.deepEqual(
    { uuid: t.uuid, device: t.device, mount: t.mount, name: t.name, fsType: t.fsType, size: t.size, readOnly: t.readOnly, partUuid: t.partUuid, whole: t.whole, dev: t.dev },
    // An APFS volume is listed with the container the Mac makes; its real disk is found through the container's store.
    { uuid: SSD_ID, device: 'disk7s1', mount: '/Volumes/Spare SSD', name: 'Spare SSD', fsType: 'apfs', size: 1e12, readOnly: false, partUuid: 'D-SSD', whole: 'disk6', dev: 61 },
  );
  assert.ok(env.mac.asked.includes(`diskutil info -plist ${SSD_ID}`));
  await settle(() => !ACTIVE.includes(env.rec()!.phase));
});

test('volume ids are compared without regard to the case of their letters: an id on file in small letters is the library disk', async () => {
  const env = setup();
  env.w.filed = [{ root: '/Volumes/Library Disk/CineHarbor', uuid: LIBRARY_ID.toLowerCase() }];
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
  const asLibrary = setup();
  asLibrary.w.filed.push({ root: '/Volumes/Spare SSD/CineHarbor', uuid: SSD_ID.toLowerCase() });
  asLibrary.w.libraryDisks = [{ root: '/Volumes/Spare SSD/CineHarbor', name: 'Spare SSD' }];
  assert.equal((await ask(asLibrary)).code, 'erase_is_library');
});

test('two entries of the list with the target\'s id: neither is erased, with the sentence that fits its format', async () => {
  const twin = (uuid: string) => whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Twin', uuid, { mount: null })));
  const apfs = setup();
  apfs.mac.more = [twin(SSD_ID.toLowerCase())];
  assert.equal((await ask(apfs)).code, 'erase_twin_id');
  const fat = setup();
  const id = mountOld(fat);
  fat.mac.entries!.push(twin(id));
  assert.equal((await ask(fat, id)).code, 'erase_twin_factory');
  // The partition's id borne twice is a twin too.
  const byPart = setup();
  byPart.mac.more = [whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Twin', NEW_ID, { mount: null, part: 'D-SSD' })))];
  assert.equal((await ask(byPart)).code, 'erase_twin_id');
  // The Mac's small helper partitions all bear one id and are no twins of one another — but one that bears the target's id is.
  const helper = setup();
  helper.mac.more = [whole('disk8', parts(part('disk8s1', 'EFI', s('VolumeUUID', SSD_ID))))];
  assert.equal((await ask(helper)).code, 'erase_twin_id');
  for (const env of [apfs, fat, byPart, helper]) assert.deepEqual(env.mac.erased, []);
});

test('a library disk\'s id borne by two entries: nothing is erased, of any disk, and the sentence names the library disk', async () => {
  const env = setup();
  env.mac.more = [whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Copy', LIBRARY_ID, { mount: null })))];
  const view = await ask(env);
  assert.equal(view.code, 'erase_twin_library');
  assert.deepEqual(view.data, { name: 'Library Disk' });
});

test('the kernel and the Mac\'s tool must show one device at the mount, and the list must hold every mounted volume', async () => {
  const env = setup();
  const m = env.erase as unknown as { ask: (c: string, a: string[], ms: number) => Promise<{ code: number | null; out: string }> };
  const real = m.ask;
  m.ask = async (c, a, ms) => {
    const r = await real(c, a, ms);
    return c === 'df' ? { ...r, out: r.out.replace('/dev/disk7s1', '/dev/disk9s1') } : r;
  };
  assert.equal((await ask(env)).code, 'erase_unknown');
  const lacks = setup();
  lacks.mac.vols.push({ uuid: NEW_ID, device: 'disk8s2', mount: '/Volumes/Just Plugged', name: 'Just Plugged', fs: 'hfs', size: 1e12, whole: 'disk8' });
  assert.equal((await ask(lacks)).code, 'erase_unknown');
  const cut = setup();
  cut.mac.externalXml = '';
  assert.equal((await ask(cut)).code, 'erase_unknown');
});

const witnesses: { name: string; change: (env: Env) => void }[] = [
  { name: 'its name', change: (e) => void (e.mac.vol(SSD_ID)!.name = 'Spare SSD ') },
  { name: 'its format', change: (e) => void (e.mac.vol(SSD_ID)!.fs = 'hfs') },
  { name: 'its size', change: (e) => void (e.mac.vol(SSD_ID)!.size = 2e12) },
  { name: 'whether it is open for reading only', change: (e) => void (e.mac.vol(SSD_ID)!.readOnly = true) },
  { name: "its partition's id", change: (e) => void (e.mac.ssdPart = 'D-OTHER') },
  { name: "its whole disk's media name", change: (e) => void (e.mac.wholes.disk6.MediaName = 'Other Media') },
  { name: "its whole disk's size", change: (e) => void (e.mac.wholes.disk6.TotalSize = 5) },
  { name: "its whole disk's kind (solid state)", change: (e) => void delete e.mac.wholes.disk6.SolidState },
  { name: "its whole disk's map", change: (e) => void (e.mac.wholes.disk6.Content = 'FDisk_partition_scheme') },
  { name: 'the mark of the volume at its mount', change: (e) => void (e.mac.marks['/Volumes/Spare SSD'] = 'another-mark') },
  { name: "whether it holds a library's folders", change: (e) => void e.mac.holds.push('/Volumes/Spare SSD') },
  { name: 'what is on it, by more than 1 GB', change: (e) => void (e.mac.vol(SSD_ID)!.used = 3e9) },
];
for (const w of witnesses) {
  test(`a disk that is not as it was when the owner was asked — ${w.name} alone — is not erased`, async () => {
    const env = setup();
    env.copies = true;
    env.again();
    const view = await ask(env);
    w.change(env);
    env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2', knowsCopy: true });
    await settle(() => !ACTIVE.includes(env.rec()!.phase));
    assert.equal(env.rec()?.code, 'erase_disk_changed');
    assert.deepEqual(env.mac.erased, []);
  });
}

// ── What may be offered (B1), judged on lists of the owner's shape ──

const owner = () => parsePlainList(OWNER_LIST, OWNER_EXTERNAL)!;
const at = (l: ListedVolume[], device: string) => l.find((v) => v.device === device)!;
const row = { reason: null, fsType: 'apfs', holds: false };
const listOf = (...entries: string[]) => parsePlainList(ownerList({ entries: [...MAC, ...entries] }), OWNER_EXTERNAL)!;

test('an empty disk of the one shape that is erased is offered with its own id as the key', () => {
  const l = owner();
  assert.deepEqual(eraseOffer(l, at(l, 'disk7s1'), row, [], false), { key: 'CCCCCCCC-3333-4333-8333-CCCCCCCCCCCC' });
  assert.deepEqual(eraseOffer(l, at(l, 'disk4s2'), { ...row, fsType: 'hfs' }, [], false), { key: LIBRARY_ID });
});

test('the action is never for a row that might be a library disk, that the Mac did not name, or that bears a library disk\'s name', () => {
  const l = owner();
  for (const reason of ['disk_unknown', 'disk_unknown_long', 'disk_is_library', 'disk_has_library_same_name', 'disk_same_name']) assert.equal(eraseOffer(l, at(l, 'disk7s1'), { ...row, reason }, [], true), null, reason);
  assert.equal(eraseOffer(null, undefined, row, [], true), null);
  assert.equal(eraseOffer(l, undefined, row, [], true), null);
});

test('a disk that holds a library\'s folders is not offered while the gate of the first erase is closed, and is with it open', () => {
  const l = owner();
  const r = { reason: 'disk_has_library', fsType: 'apfs', holds: true };
  assert.deepEqual(eraseOffer(l, at(l, 'disk7s1'), r, [], false), { why: 'erase_copy_later' });
  assert.deepEqual(eraseOffer(l, at(l, 'disk7s1'), r, [], true), { key: 'CCCCCCCC-3333-4333-8333-CCCCCCCCCCCC' });
});

test('not offered: an id of another form, a disk the Mac did not call outside, an id borne twice', () => {
  const l = owner();
  assert.deepEqual(eraseOffer(l, { ...at(l, 'disk7s1'), uuid: 'BBBB-2222' }, row, [], true), { why: 'erase_id_form' });
  assert.deepEqual(eraseOffer(l, { ...at(l, 'disk7s1'), uuid: `${'A'.repeat(36)}` }, row, [], true), { why: 'erase_id_form' });
  for (const external of [null, false]) assert.deepEqual(eraseOffer(l, { ...at(l, 'disk7s1'), external }, row, [], true), { why: 'erase_not_external' });
  const twice = [...l, { ...at(l, 'disk5s2'), uuid: at(l, 'disk7s1').uuid }];
  assert.deepEqual(eraseOffer(twice, at(l, 'disk7s1'), row, [], true), { why: 'erase_twin_id' });
  assert.equal(eraseTwin(twice, at(l, 'disk7s1').uuid!, null, 'exfat'), 'erase_twin_factory');
});

test('only one shape is erased: one data partition and the Mac\'s helper beside it; a part of a set, or a kind never seen, is refused as such', () => {
  const hfs = (...beside: string[]) => listOf(whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Empty', NEW_ID), ...beside)));
  const one = hfs();
  assert.equal(eraseShape(one, at(one, 'disk8s2')), null);
  const two = hfs(volume('disk8s3', 'Second', 'ABABABAB-1111-4111-8111-ABABABABABAB'));
  assert.equal(eraseShape(two, at(two, 'disk8s2')), 'erase_shape');
  for (const kind of ['Apple_RAID', 'Apple_RAID_Offline', 'Apple_CoreStorage', 'Apple_Boot', 'Linux_LVM', 'Linux', 'ZFS', 'FreeBSD_UFS', 'Something_Never_Seen']) {
    const l = hfs(part('disk8s3', kind));
    assert.equal(eraseShape(l, at(l, 'disk8s2')), 'erase_part_of_set', kind);
    // The volume's own partition of such a kind.
    const own = listOf(whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Empty', NEW_ID, { content: kind }))));
    assert.equal(eraseShape(own, at(own, 'disk8s2')), 'erase_part_of_set', kind);
  }
  // A file system on a whole disk with no partition map.
  const bare = listOf(`<dict>${s('Content', 'Apple_HFS')}${s('DeviceIdentifier', 'disk8')}${n('Size', 1000)}${s('VolumeName', 'Bare')}${s('VolumeUUID', NEW_ID)}${s('MountPoint', '/Volumes/Bare')}</dict>`);
  assert.equal(eraseShape(bare, at(bare, 'disk8')), 'erase_shape');
  // APFS: the owner's SSD is the shape; a container of two volumes, or of two stores, is not.
  const l = owner();
  assert.equal(eraseShape(l, at(l, 'disk7s1')), null);
  const twoVolumes = listOf(SSD[0], container('disk7', 'disk6s2', volume('disk7s1', 'Spare SSD', SSD_ID), volume('disk7s2', 'More', NEW_ID)));
  assert.equal(eraseShape(twoVolumes, at(twoVolumes, 'disk7s1')), 'erase_shape');
  const twoStores = listOf(SSD[0], whole('disk8', parts(part('disk8s2', 'Apple_APFS'))), container('disk7', 'disk6s2', volume('disk7s1', 'Spare SSD', SSD_ID)));
  const v = { ...at(twoStores, 'disk7s1'), stores: ['disk6s2', 'disk8s2'] };
  assert.equal(eraseShape(twoStores, v), 'erase_shape');
  // The helper volumes of a startup disk are never a target.
  const helper = listOf(whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Recovery', NEW_ID))));
  assert.equal(eraseShape(helper, at(helper, 'disk8s2')), 'erase_shape');
});

test('"that disk" of a pending note: by its id, its partition\'s id, its real disk, or the new name on a volume of that size', () => {
  const l = owner();
  const note: EraseNote = { id: 'x', uuid: NEW_ID, partUuid: null, whole: 'disk9', wholeSize: 1, model: null, name: 'Was', size: 5e11, newName: 'Library 2', boot: 1, at: 1 };
  const ssd = at(l, 'disk7s1');
  assert.equal(noteCovers(note, l, ssd), false);
  assert.equal(noteCovers({ ...note, uuid: ssd.uuid!.toLowerCase() }, l, ssd), true);
  assert.equal(noteCovers({ ...note, partUuid: 'D-SSD' }, l, ssd), true);
  assert.equal(noteCovers({ ...note, whole: 'disk6' }, l, ssd), true);
  assert.equal(noteCovers({ ...note, newName: 'spare ssd', size: 1e12 }, l, ssd), true);
  assert.equal(noteCovers({ ...note, newName: 'Spare SSD', size: 5e11 }, l, ssd), false);
  assert.deepEqual(eraseOffer(l, ssd, row, [{ ...note, whole: 'disk6' }], true), { why: 'erase_pending' });
});

// ── The confirmation (B8), on Core's side ──

async function answer(env: Env, body: Record<string, unknown>, key = SSD_ID): Promise<string> {
  const view = await ask(env, key);
  assert.equal(view.state, 'ready', view.code);
  try {
    env.erase.start({ token: view.token, name: 'Library 2', ...body });
    await settle(() => !ACTIVE.includes(env.rec()!.phase));
    return env.rec()!.phase;
  } catch (err) {
    return (err as Error).message;
  }
}

test('the typed name is compared exactly as shown: the case of its letters counts, spaces at the ends do not, accented letters in either spelling pass', async () => {
  assert.equal(await answer(setup(), { typed: 'spare ssd' }), 'erase_wrong_name');
  assert.equal(await answer(setup(), { typed: 'Spare' }), 'erase_wrong_name');
  assert.equal(await answer(setup(), { typed: '' }), 'erase_wrong_name');
  assert.equal(await answer(setup(), {}), 'erase_wrong_name');
  assert.equal(await answer(setup(), { typed: '  Spare SSD ' }), 'done');
  const accented = setup();
  accented.mac.vol(SSD_ID)!.name = 'Café Disk';
  assert.equal(await answer(accented, { typed: 'Café Disk' }), 'done');
  // The name Core read, never one the page sends along.
  assert.equal(await answer(setup(), { typed: 'Other', name: 'Library 2', disk: 'Other', shown: 'Other' }), 'erase_wrong_name');
});

test('a disk with no name is confirmed by the word erase, in English in any case or in Hebrew', async () => {
  for (const typed of ['erase', 'Erase', 'ERASE ', 'מחק']) {
    const env = setup();
    env.mac.vol(SSD_ID)!.name = null;
    assert.equal(await answer(env, { typed }), 'done', typed);
  }
  const env = setup();
  env.mac.vol(SSD_ID)!.name = null;
  assert.equal(await answer(env, { typed: 'delete' }), 'erase_wrong_name');
});

test('a disk that holds a library\'s folders needs the tick, by Core\'s own read; so does the old disk of a library move, by the move\'s record', async () => {
  const copy = () => {
    const env = setup();
    env.copies = true;
    env.again();
    env.mac.holds.push('/Volumes/Spare SSD');
    return env;
  };
  assert.equal(await answer(copy(), { typed: 'Spare SSD' }), 'erase_copy_not_confirmed');
  assert.equal(await answer(copy(), { typed: 'Spare SSD', knowsCopy: 'yes' }), 'erase_copy_not_confirmed');
  assert.equal(await answer(copy(), { typed: 'Spare SSD', knowsCopy: true }), 'done');
  // The move's record closed (idle): the tick is asked all the same.
  const closed = copy();
  closed.state.set('migrate', { phase: 'idle' });
  assert.equal(await answer(closed, { typed: 'Spare SSD' }), 'erase_copy_not_confirmed');
  // The old disk of a finished move with nothing seen on it: the tick is asked for it too (the third pass: the move's
  // record alone makes it a copy), and the date of the move is shown.
  const emptyOld = copy();
  emptyOld.mac.holds = [];
  emptyOld.state.set('migrate', { phase: 'done', sourceUuid: SSD_ID, finishedAt: '2026-11-01T10:00:00.000Z' });
  const view = await ask(emptyOld);
  assert.deepEqual([view.show!.holdsCopy, view.show!.moveEnded], [true, '2026-11-01T10:00:00.000Z']);
  assert.equal(await answer(emptyOld, { typed: 'Spare SSD' }), 'erase_copy_not_confirmed');
  assert.equal(await answer(emptyOld, { typed: 'Spare SSD', knowsCopy: true }), 'done');
  // With the gate closed such a disk is not even asked about.
  const gated = setup();
  gated.mac.holds.push('/Volumes/Spare SSD');
  assert.equal((await ask(gated)).code, 'erase_copy_later');
});

test('what the owner is shown is read from the disk at this look: how much is on it, the copy\'s warning with the numbers that were read, a twin of name and size', async () => {
  const env = setup();
  env.copies = true;
  env.again();
  env.mac.holds.push('/Volumes/Spare SSD');
  env.mac.vol(SSD_ID)!.used = 9.5e11;
  env.mac.vol(LIBRARY_ID)!.used = 1e11;
  const show = (await ask(env)).show as unknown as Record<string, unknown>;
  assert.deepEqual([show.holdsCopy, show.moreHere, show.almostEmpty, show.sameAsOther], [true, true, false, false]);
  assert.ok(Math.abs((show.libHolds as number) - 1e11) < 1e6);
  const empty = (await ask(setup())).show as unknown as Record<string, unknown>;
  assert.deepEqual([empty.holdsCopy, empty.libHolds, empty.moreHere, empty.almostEmpty, empty.proposedName], [false, null, false, true, 'Library 2']);
});

// ── The new name (B9) ──

test('a new name: 1 to 27 plain English letters, digits, spaces, hyphens and underscores, beginning with a letter or a digit', () => {
  const o = { libNames: ['Library Disk'], taken: ['Macintosh HD', 'Spare SSD'] };
  for (const ok of ['L', 'Library 2', 'films-and_shows 9', 'A'.repeat(27), '4K']) assert.equal(eraseNameWhy(ok, o), null, ok);
  for (const bad of ['', 'A'.repeat(28), ' Films', 'Films ', 'Two  Spaces', '-Films', '_x', 'Films/TV', 'סרטים', 'Café', 'Films.', 'a\tb']) assert.equal(eraseNameWhy(bad, o), 'erase_name_bad', JSON.stringify(bad));
});

test('a new name is never a library disk\'s name, nor near one: in another case, with a number, or a name an old disk is given', () => {
  const o = { libNames: ['Library Disk', 'Second'], taken: [] };
  for (const near of ['Library Disk', 'library disk', 'Library Disk 1', 'LIBRARY DISK 12', 'Library Disk old', 'Library Disk old 2', 'library disk OLD 9', 'second', 'Second 1', 'Second old'])
    assert.equal(eraseNameWhy(near, o), 'erase_name_library', near);
  for (const far of ['Library Disks', 'Library', 'Library Disk new', 'Seconds']) assert.equal(eraseNameWhy(far, o), null, far);
});

test('a new name is not one that is taken — and when the names in use could not be found out, no name is free; the disk\'s own name may stay', () => {
  assert.equal(eraseNameWhy('spare ssd', { libNames: [], taken: ['Spare SSD'] }), 'erase_name_taken');
  assert.equal(eraseNameWhy('Spare SSD', { libNames: [], taken: ['Spare SSD'], own: 'Spare SSD' }), null);
  assert.equal(eraseNameWhy('Library 2', { libNames: [], taken: null }), 'erase_names_unknown');
  assert.equal(proposeName({ libNames: ['Library Disk'], taken: ['Library 2', 'library 3'] }), 'Library 4');
  // "Library 2" beside a library disk named "Library" would be taken for its twin: none is proposed.
  assert.equal(proposeName({ libNames: ['Library'], taken: [] }), null);
  assert.equal(proposeName({ libNames: [], taken: null }), null);
});

test('a leftover folder in /Volumes, a disk that is plugged in and not mounted, and a list the Mac may have cut each take or hide a name', async () => {
  const folder = setup();
  folder.mac.dirs['/Volumes']!.push('Library 2');
  assert.equal((await ask(folder)).show!.proposedName, 'Library 3');
  assert.equal(await answer(folder, { typed: 'Spare SSD', name: 'Library 2' }), 'refused');
  assert.equal(folder.rec()?.code, 'erase_name_taken');
  // "Library Disk old" is plugged in and not mounted: its name is taken, and near the library's.
  assert.equal(await answer(setup(), { typed: 'Spare SSD', name: 'Library Disk old' }), 'erase_name_library');
  const unmounted = setup();
  unmounted.mac.more = [whole('disk8', parts(efi('disk8s1'), volume('disk8s2', 'Shelf Disk', NEW_ID, { mount: null })))];
  assert.equal(await answer(unmounted, { typed: 'Spare SSD', name: 'shelf disk' }), 'refused');
  assert.equal(unmounted.rec()?.code, 'erase_name_taken');
  const unreadable = setup();
  unreadable.mac.dirs['/Volumes'] = null;
  assert.equal((await ask(unreadable)).code, 'erase_names_unknown');
  // A list in which the Mac names something it gives no entry for: no name is called free on it.
  const noted = setup();
  noted.mac.listXml = ownerList({ allDisks: ['disk7s1s1x'] });
  const code = (await ask(noted)).code;
  assert.ok(code === 'erase_unknown' || code === 'erase_names_unknown', code);
  for (const env of [folder, unmounted, unreadable, noted]) assert.deepEqual(env.mac.erased, []);
  assert.ok(libraryEntry().length > 0);
});

// ── The format (B10), and the move's old disk (B16) ──

test('the format by the kind of disk: only a plain "yes" is an SSD, an SSD on a GUID map gets APFS, everything else the hard disk\'s format', () => {
  const G = 'GUID_partition_scheme';
  assert.deepEqual(eraseFormat(true, null, G, 'exfat'), { format: 'APFS', why: 'ssd' });
  assert.deepEqual(eraseFormat(true, 'hdd', G, 'apfs'), { format: 'APFS', why: 'ssd' });
  for (const solid of [false, null]) {
    assert.deepEqual(eraseFormat(solid, null, G, 'exfat'), { ask: true });
    assert.deepEqual(eraseFormat(solid, 'something', G, 'exfat'), { ask: true });
    assert.deepEqual(eraseFormat(solid, 'hdd', G, 'exfat'), { format: 'Journaled HFS+', why: 'hdd' });
    assert.deepEqual(eraseFormat(solid, 'ssd', G, 'exfat'), { format: 'APFS', why: 'ssd' });
    assert.deepEqual(eraseFormat(solid, 'hdd', G, 'apfs'), { refused: 'erase_shape_apfs' });
  }
  assert.deepEqual(eraseFormat(true, null, 'FDisk_partition_scheme', 'msdos'), { format: 'Journaled HFS+', why: 'oldMap' });
  assert.deepEqual(eraseFormat(true, null, null, 'hfs'), { format: 'Journaled HFS+', why: 'oldMap' });
  assert.deepEqual([likelyKind('apfs', 24e12), likelyKind('exfat', 1e12), likelyKind('exfat', 24e12)], ['ssd', 'ssd', 'hdd']);
});

test('the library move\'s card stops vouching for an old disk that was erased, or may have been — worked out from the erase\'s own record, nothing written into the move\'s', () => {
  const store = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (store.get(k) ?? null) as T | null };
  const migrate = JSON.stringify({ phase: 'done', sourceUuid: SSD_ID });
  store.set('migrate', JSON.parse(migrate));
  assert.equal(oldDiskOf(state, SSD_ID), null);
  store.set('disks.erase', { phase: 'done', target: { uuid: NEW_ID } });
  assert.equal(oldDiskOf(state, SSD_ID), null, 'an erase of another disk');
  store.set('disks.erase', { phase: 'done', target: { uuid: SSD_ID.toLowerCase() } });
  assert.equal(oldDiskOf(state, SSD_ID), 'erased');
  store.set('disks.erase', null);
  store.set('disks.eraseLog', [{ phase: 'refused', target: { uuid: SSD_ID } }, { phase: 'done', target: { uuid: SSD_ID } }]);
  assert.equal(oldDiskOf(state, SSD_ID), 'erased');
  store.set('disks.eraseLog', [{ phase: 'unknown', target: { uuid: SSD_ID } }]);
  assert.equal(oldDiskOf(state, SSD_ID), 'maybe');
  store.set('disks.eraseLog', [{ phase: 'failed', target: { uuid: SSD_ID } }]);
  assert.equal(oldDiskOf(state, SSD_ID), null);
  store.set('disks.erasePending', [{ uuid: SSD_ID }]);
  assert.equal(oldDiskOf(state, SSD_ID), 'maybe');
  assert.equal(oldDiskOf(state, undefined), null);
  assert.equal(JSON.stringify(store.get('migrate')), migrate);
});
