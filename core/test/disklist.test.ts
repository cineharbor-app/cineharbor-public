// The Mac's plain list of its disks (`diskutil list -plist`): the one read the Library disks card and the rename take
// their names and ids from. Every name and id here is made up; the shape is the one the owner's Mac answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namesWhole, parsePlainList, readDiskList } from '../src/system/disks.ts';
import { OWNER_EXTERNAL, OWNER_LIST, ownerList, plist, s } from './ownerdisks.ts';

test('the plain list names every partition and volume with its name, id and mount, mounted or not, without one question per disk', () => {
  const list = parsePlainList(OWNER_LIST, OWNER_EXTERNAL)!;
  const row = (device: string) => list.find((v) => v.device === device)!;
  // The library disk's own partition: the walk through the external disks, one question each, had left it out.
  assert.deepEqual(row('disk4s2'), { device: 'disk4s2', whole: 'disk4', name: 'Library Disk', uuid: 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA', partUuid: 'D-LIBRARY', mountPoint: '/Volumes/Library Disk', content: 'Apple_HFS', sizeBytes: 24000000000000, external: true });
  // The old disk: plugged in and not mounted.
  assert.deepEqual(row('disk5s2'), { device: 'disk5s2', whole: 'disk5', name: 'Library Disk old', uuid: 'BBBB-2222', partUuid: 'D-OLD', mountPoint: null, content: 'Microsoft Basic Data', sizeBytes: 24000000000000, external: true });
  // The SSD's volume is listed with the container the Mac makes for it; its store is on the external whole disk.
  assert.equal(row('disk7s1').name, 'Spare SSD');
  assert.equal(row('disk7s1').whole, 'disk7');
  assert.equal(row('disk7s1').external, true);
  // The Mac's own disk is in the list too, and is no external disk.
  assert.equal(row('disk3s5').name, 'Data');
  assert.equal(row('disk3s5').external, false);
  assert.equal(list.length, 10);
});

test('which whole disks are external is not known when the Mac did not say: the names and ids stand all the same', () => {
  for (const second of [null, '', 'not a list', plist('<dict></dict>')]) {
    const list = parsePlainList(OWNER_LIST, second)!;
    assert.equal(list.length, 10);
    assert.ok(list.every((v) => v.external === null), String(second));
  }
});

test('a list the Mac cut is no list: a whole disk it names with no entry, an entry with no device id, an empty or broken answer', () => {
  const cut: [string, string][] = [
    ['an empty answer', ''],
    ['an answer cut in the middle', OWNER_LIST.slice(0, 900)],
    ['no disk at all', ownerList({ entries: [] })],
    ['a whole disk named in WholeDisks with no entry', ownerList({ wholeDisks: ['disk0', 'disk3', 'disk4', 'disk5', 'disk6', 'disk7', 'disk9'] })],
    ['an entry with no device id', ownerList({ more: `<dict>${s('Content', 'GUID_partition_scheme')}</dict>` })],
    ['a partition with no device id', ownerList({ more: `<dict>${s('DeviceIdentifier', 'disk9')}<key>Partitions</key><array><dict>${s('VolumeName', 'Nameless')}</dict></array></dict>`, wholeDisks: ['disk9'] })],
    ['the list of whole disks missing', OWNER_LIST.replace('<key>WholeDisks</key>', '<key>Other</key>')],
    ['the list of all disks missing', OWNER_LIST.replace('<key>AllDisks</key>', '<key>Other</key>')],
  ];
  for (const [world, xml] of cut) assert.equal(parsePlainList(xml, OWNER_EXTERNAL), null, world);
  // Something else the Mac names with no entry (a partition, a kind of volume this reading does not know): what the
  // list holds is believed, so a healthy Mac keeps its buttons, but no name is called free on it.
  const partly = parsePlainList(ownerList({ allDisks: ['disk0', 'disk3', 'disk4', 'disk4s1', 'disk4s2', 'disk4s3'] }), OWNER_EXTERNAL);
  assert.ok(partly && partly.length > 0);
  assert.equal(namesWhole(partly), false);
  assert.equal(namesWhole(parsePlainList(OWNER_LIST, OWNER_EXTERNAL)!), true);
  // The snapshot of a listed volume (the Mac's own system volume is mounted from one) has no entry of its own: no cut.
  assert.ok(parsePlainList(ownerList({ allDisks: ['disk3s1s1'] }), OWNER_EXTERNAL));
});

test('a whole disk with no partition map is an entry by itself, with the name the Mac says for it', () => {
  const xml = ownerList({ more: `<dict>${s('DeviceIdentifier', 'disk9')}${s('Content', 'ExFAT')}${s('VolumeName', 'Bare One')}${s('MountPoint', '/Volumes/Bare One')}</dict>`, wholeDisks: ['disk9'] });
  const bare = parsePlainList(xml, OWNER_EXTERNAL)!.find((v) => v.device === 'disk9')!;
  assert.deepEqual([bare.name, bare.mountPoint, bare.whole, bare.external], ['Bare One', '/Volumes/Bare One', 'disk9', false]);
});

test('the list is read with two questions asked together and no question per disk; a tool that fails or is missing gives no list and throws nothing', async () => {
  const asked: string[] = [];
  const tool = async (args: string[]) => {
    asked.push(args.join(' '));
    return args.includes('external') ? OWNER_EXTERNAL : OWNER_LIST;
  };
  assert.equal((await readDiskList(tool))?.length, 10);
  assert.deepEqual(asked.sort(), ['list -plist', 'list -plist external physical']);
  assert.equal(await readDiskList(async () => Promise.reject(new Error('diskutil: not found'))), null);
  // The second question failing costs only what it says.
  const half = await readDiskList(async (args) => (args.includes('external') ? Promise.reject(new Error('timed out')) : OWNER_LIST));
  assert.equal(half?.length, 10);
  assert.equal(half?.[0].external, null);
  // On a machine without the Mac's tool (this one, when it is no Mac): no list.
  if (process.platform !== 'darwin') assert.equal(await readDiskList(), null);
});

test('the walk that asks the Mac about each partition leaves out the one it gets no answer about; the plain list holds it without asking', async () => {
  const { externalPartitions } = await import('../src/system/disks.ts');
  const info = (id: string, name: string) => plist(`<dict>${s('DeviceIdentifier', id)}${s('VolumeName', name)}${s('VolumeUUID', `V-${id}`)}${s('FilesystemType', 'hfs')}</dict>`);
  // The library disk, a hard disk asleep, does not answer about its own partition within the limit.
  const tool = async (args: string[]) => {
    if (args[0] === 'list') return args.includes('physical') ? OWNER_EXTERNAL : OWNER_LIST;
    if (args[2] === 'disk4s2') throw new Error('timed out');
    return info(args[2], args[2] === 'disk5s2' ? 'Library Disk old' : 'Other');
  };
  const walked = await externalPartitions(tool);
  assert.ok(!walked.some((p) => p.device === 'disk4s2'), 'the walk had the library disk\'s partition');
  const listed = await readDiskList(tool);
  assert.equal(listed?.find((v) => v.device === 'disk4s2')?.name, 'Library Disk');
});

test('a volume of an APFS container names every store of its container; any other entry names none (the erase walks down to real disks through all of them)', () => {
  const list = parsePlainList(OWNER_LIST, OWNER_EXTERNAL)!;
  assert.deepEqual(list.find((v) => v.device === 'disk7s1')!.stores, ['disk6s2']);
  assert.deepEqual(list.find((v) => v.device === 'disk3s5')!.stores, ['disk0s2']);
  assert.equal(list.find((v) => v.device === 'disk4s2')!.stores, undefined);
  assert.equal(list.find((v) => v.device === 'disk6s2')!.stores, undefined);
  const two = parsePlainList(
    OWNER_LIST.replace('<dict><key>DeviceIdentifier</key><string>disk6s2</string></dict></array>', '<dict><key>DeviceIdentifier</key><string>disk6s2</string></dict><dict><key>DeviceIdentifier</key><string>disk5s2</string></dict></array>'),
    OWNER_EXTERNAL,
  )!;
  assert.deepEqual(two.find((v) => v.device === 'disk7s1')!.stores, ['disk6s2', 'disk5s2']);
});
