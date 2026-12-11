// "Connect": the disks that are plugged in and not mounted, read from the Mac's own lists (made-up outputs in
// the shape Apple documents for `diskutil list -plist` and `diskutil info -plist`; made-up names and ids).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectable, externalPartitions, listUnmounted, parseDiskInfo, parseDiskList, parsePlist, type PartitionInfo } from '../src/system/disks.ts';

const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${body}
</plist>
`;
const s = (k: string, v: string) => `<key>${k}</key>\n<string>${v}</string>`;
const n = (k: string, v: number) => `<key>${k}</key>\n<integer>${v}</integer>`;
const b = (k: string, v: boolean) => `<key>${k}</key>\n<${v}/>`;

// Four external disks: GUID with EFI and an exFAT volume; GUID with EFI and an APFS physical store (its
// container's volumes listed with it); MBR with one NTFS partition; a disk with no partition map at all.
const LIST = plist(`<dict>
  <key>AllDisks</key><array><string>disk4</string><string>disk4s1</string><string>disk4s2</string></array>
  <key>AllDisksAndPartitions</key>
  <array>
    <dict>
      ${s('Content', 'GUID_partition_scheme')}
      ${s('DeviceIdentifier', 'disk8')}
      <key>OSInternal</key><false/>
      <key>Partitions</key>
      <array>
        <dict>${s('Content', 'EFI')}${s('DeviceIdentifier', 'disk8s1')}${s('DiskUUID', 'P-EFI-8')}${n('Size', 209715200)}${s('VolumeName', 'EFI')}</dict>
        <dict>${s('Content', 'Microsoft Basic Data')}${s('DeviceIdentifier', 'disk8s2')}${n('Size', 24000000000000)}${s('VolumeName', 'Library old')}</dict>
      </array>
      ${n('Size', 24000277250048)}
    </dict>
    <dict>
      ${s('Content', 'GUID_partition_scheme')}
      ${s('DeviceIdentifier', 'disk4')}
      <key>Partitions</key>
      <array>
        <dict>${s('Content', 'EFI')}${s('DeviceIdentifier', 'disk4s1')}${n('Size', 209715200)}</dict>
        <dict>${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', 'disk4s2')}${n('Size', 4000000000000)}</dict>
      </array>
      <key>APFSVolumes</key>
      <array>
        <dict>${s('DeviceIdentifier', 'disk5s1')}${s('VolumeName', 'Fast SSD')}</dict>
      </array>
    </dict>
    <dict>
      ${s('Content', 'FDisk_partition_scheme')}
      ${s('DeviceIdentifier', 'disk6')}
      <key>Partitions</key>
      <array><dict>${s('Content', 'Windows_NTFS')}${s('DeviceIdentifier', 'disk6s1')}${s('MountPoint', '/Volumes/Win')}</dict></array>
    </dict>
    <dict>${s('Content', '')}${s('DeviceIdentifier', 'disk7')}${n('Size', 1000000000000)}</dict>
  </array>
  <key>WholeDisks</key><array><string>disk8</string><string>disk4</string><string>disk6</string><string>disk7</string></array>
</dict>`);

const info = (keys: string) => plist(`<dict>${keys}</dict>`);
const INFO: Record<string, string> = {
  disk8s1: info(`${s('Content', 'EFI')}${s('DeviceIdentifier', 'disk8s1')}${s('FilesystemType', 'msdos')}${s('FilesystemName', 'MS-DOS FAT32')}${s('MountPoint', '')}${s('VolumeName', 'EFI')}${s('VolumeUUID', 'V-EFI-8')}${n('Size', 209715200)}`),
  disk8s2: info(`${s('Content', 'Microsoft Basic Data')}${s('DeviceIdentifier', 'disk8s2')}${s('FilesystemType', 'exfat')}${s('FilesystemName', 'ExFAT')}${s('MountPoint', '')}${s('VolumeName', 'Library old')}${s('VolumeUUID', 'V-OLD')}${n('Size', 24000000000000)}${n('TotalSize', 24000000000000)}${b('Internal', false)}`),
  disk4s1: info(`${s('Content', 'EFI')}${s('DeviceIdentifier', 'disk4s1')}${s('MountPoint', '')}`),
  disk4s2: info(`${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', 'disk4s2')}${s('APFSContainerReference', 'disk5')}${s('MountPoint', '')}${n('Size', 4000000000000)}`),
  disk5s1: info(`${s('Content', '41504653-0000-11AA-AA11-00306543ECAC')}${s('DeviceIdentifier', 'disk5s1')}${s('FilesystemType', 'apfs')}${s('FilesystemName', 'APFS')}${s('MountPoint', '')}${s('VolumeName', '')}${s('VolumeUUID', 'V-SSD')}${n('TotalSize', 4000000000000)}`),
  disk6s1: info(`${s('Content', 'Windows_NTFS')}${s('DeviceIdentifier', 'disk6s1')}${s('FilesystemType', 'ntfs')}${s('MountPoint', '/Volumes/Win')}${s('VolumeName', 'Win')}${s('VolumeUUID', 'V-WIN')}${n('Size', 500000000000)}`),
  disk7: info(`${s('Content', '')}${s('DeviceIdentifier', 'disk7')}${s('MountPoint', '')}${n('Size', 1000000000000)}`),
};

test('the Mac\'s list of external disks gives every partition, the volumes listed with a disk, and a whole disk with no partitions', () => {
  assert.deepEqual(parseDiskList(LIST), ['disk8s1', 'disk8s2', 'disk4s1', 'disk4s2', 'disk5s1', 'disk6s1', 'disk7']);
  assert.deepEqual(parseDiskList(''), []);
  assert.deepEqual(parseDiskList('<plist><dict><key>AllDisksAndPartitions</key>'), [], 'a cut answer');
  assert.deepEqual(parseDiskList('Could not find disk'), []);
});

test('only a volume that is not mounted and that the Mac can mount is offered: never EFI, an APFS physical store or a disk the Mac cannot read', () => {
  const parts = Object.values(INFO).map((x) => parseDiskInfo(x)).filter((p): p is PartitionInfo => !!p);
  assert.equal(parts.length, 7);
  assert.deepEqual(
    parts.filter(connectable).map((p) => [p.device, p.name, p.uuid, p.fsType, p.sizeBytes]),
    [
      ['disk8s2', 'Library old', 'V-OLD', 'exfat', 24000000000000],
      ['disk5s1', null, 'V-SSD', 'apfs', 4000000000000], // a volume with no name
    ],
  );
  const store = parts.find((p) => p.device === 'disk4s2')!;
  assert.equal(store.apfsStore, true);
});

test('the list of disks to connect is empty, and nothing throws, where the Mac\'s tool is missing or fails', async () => {
  assert.deepEqual(await listUnmounted(), []);
  assert.equal(parsePlist('not a plist'), null);
  assert.equal(parseDiskInfo(''), null);
});

test('a property list keeps text with escaped characters and nested arrays as written', () => {
  assert.deepEqual(parsePlist(plist(`<dict>${s('VolumeName', 'Films &amp; TV')}<key>A</key><array><integer>1</integer><real>2.5</real><true/></array></dict>`)), { VolumeName: 'Films & TV', A: [1, 2.5, true] });
});

/** Library disks whose Mac side lists `parts` and mounts by device id (written down). */
async function connectRig(
  parts: () => PartitionInfo[],
  o: { quiet?: string; migrate?: string; remembered?: { root: string; uuid: string; extra: boolean }[]; disconnected?: unknown; mountFails?: boolean | 'timeout'; mountGate?: Promise<void>; wait?: 'missing' | 'changed' | 'unknown' | null; away?: string[]; whileListing?: (mem: Map<string, unknown>) => void } = {},
) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>();
  if (o.quiet) mem.set('quiet.all', { phase: o.quiet });
  if (o.migrate) mem.set('migrate', { phase: o.migrate });
  if (o.disconnected) mem.set('disks.disconnected', o.disconnected);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const settings = { get: () => ({ libraryRoot: '/Volumes/Library/CineHarbor', libraryDisks: [{ slug: 'fast', name: 'Fast', root: '/Volumes/Fast/CineHarbor' }] }) };
  // Anything but the two reads Connect may make is written down: Connect only mounts.
  const touched: string[] = [];
  const note = (m: string) => () => void touched.push(m);
  const stack = { holds: () => [], rememberedDisks: () => o.remembered ?? [], diskWait: () => o.wait ?? null, hold: note('hold'), release: note('release'), apply: note('apply'), applyAndWait: note('applyAndWait'), engines: note('engines'), stop: note('stop') };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  const mounted: string[] = [];
  let asked = 0;
  Object.assign(d as unknown as Record<string, unknown>, {
    // The library disks not mounted now (none unless said).
    mounted: (p: string) => !(o.away ?? []).includes(p),
    partitions: async () => {
      asked++;
      o.whileListing?.(mem);
      return parts();
    },
    mountDevice: async (device: string) => {
      await o.mountGate;
      if (o.mountFails === 'timeout') throw Object.assign(new Error('Command failed: diskutil mount'), { killed: true, signal: 'SIGTERM' });
      if (o.mountFails) throw new Error('mount failed');
      mounted.push(device);
    },
  });
  return { d, mounted, asked: () => asked, touched };
}
const part = (p: Partial<PartitionInfo>): PartitionInfo => ({ device: 'disk8s2', name: 'Library old', uuid: 'V-OLD', mountPoint: null, sizeBytes: 24e12, fsType: 'exfat', fsName: 'ExFAT', content: 'Microsoft Basic Data', apfsStore: false, ...p });

test('"Connect" mounts the disk whose volume id was sent, read from the Mac\'s list again', async () => {
  let list = [part({}), part({ device: 'disk9s2', name: 'Spare', uuid: 'V-SPARE' })];
  const { d, mounted } = await connectRig(() => list);
  assert.deepEqual((await d.unmounted()).map((x) => x.uuid), ['V-OLD', 'V-SPARE']);
  // Plugged into another port meanwhile: another device id, the same volume.
  list = [part({ device: 'disk11s2', uuid: 'V-SPARE', name: 'Spare' })];
  assert.deepEqual(await d.connect('V-SPARE'), { name: 'Spare' });
  assert.deepEqual(mounted, ['disk11s2']);
  // Gone since the list was shown.
  await assert.rejects(() => d.connect('V-OLD'), /disk_not_found/);
});

test('"Connect" mounts a library disk too, by its volume id read again from the Mac\'s list, and says what comes next; it only mounts', async () => {
  const parts = () => [part({ device: 'disk12s2', uuid: 'V-LIB', name: 'Library' }), part({ device: 'disk13s1', uuid: 'V-FAST', name: 'Fast' })];
  const remembered = [{ root: '/Volumes/Library/CineHarbor', uuid: 'V-LIB', extra: false }, { root: '/Volumes/Fast/CineHarbor', uuid: 'V-FAST', extra: true }];
  // Disconnected on purpose ("Disconnect safely"): "Connected, start everything" comes next.
  const away = await connectRig(parts, { remembered, disconnected: { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped' } });
  assert.deepEqual(await away.d.connect('V-FAST'), { name: 'Fast', next: 'reconnect' });
  assert.deepEqual(away.mounted, ['disk13s1']);
  assert.deepEqual(away.touched, [], 'Connect did more than mount');
  // The engines' start waits for it (library_disk_missing): they start by themselves.
  const waiting = await connectRig(parts, { remembered, wait: 'missing', away: ['/Volumes/Library/CineHarbor'] });
  assert.deepEqual(await waiting.d.connect('V-LIB'), { name: 'Library', next: 'engines' });
  assert.deepEqual(waiting.mounted, ['disk12s2']);
  assert.deepEqual(waiting.touched, []);
  // Still refused during Stop everything and a library move, also when it began while the list was read.
  for (const quiet of ['waiting', 'stopping', 'stopped', 'starting']) await assert.rejects(async () => (await connectRig(parts, { remembered, wait: 'missing', quiet })).d.connect('V-LIB'), /stop_everything_on/, quiet);
  for (const migrate of ['copying', 'switching']) await assert.rejects(async () => (await connectRig(parts, { remembered, wait: 'missing', migrate })).d.connect('V-LIB'), /library_move_running/, migrate);
});

test('"Connect" promises the engines only when their start waits for this disk alone; with another disk at the library\'s path it says they are still stopped', async () => {
  const parts = () => [part({ device: 'disk12s2', uuid: 'V-LIB', name: 'Library' }), part({ device: 'disk13s1', uuid: 'V-FAST', name: 'Fast' })];
  const remembered = [{ root: '/Volumes/Library/CineHarbor', uuid: 'V-LIB', extra: false }, { root: '/Volumes/Fast/CineHarbor', uuid: 'V-FAST', extra: true }];
  const MAIN = '/Volumes/Library/CineHarbor';
  const FAST = '/Volumes/Fast/CineHarbor';
  // The only library disk away: the engines start by themselves.
  assert.deepEqual(await (await connectRig(parts, { remembered, wait: 'missing', away: [MAIN] })).d.connect('V-LIB'), { name: 'Library', next: 'engines' });
  // Two library disks away (a USB drop) and one connected: the start still waits for the other one.
  assert.deepEqual(await (await connectRig(parts, { remembered, wait: 'missing', away: [MAIN, FAST] })).d.connect('V-LIB'), { name: 'Library' });
  // The start waits for another disk than this one.
  assert.deepEqual(await (await connectRig(parts, { remembered, wait: 'missing', away: [FAST] })).d.connect('V-LIB'), { name: 'Library' });
  // Another disk holds the library's path, or cannot be told: the library disk comes up under another name, and
  // the engines stay stopped.
  for (const wait of ['changed', 'unknown'] as const) {
    const rig = await connectRig(parts, { remembered, wait, away: [] });
    assert.deepEqual(await rig.d.connect('V-LIB'), { name: 'Library', enginesStopped: true }, wait);
    assert.deepEqual(rig.mounted, ['disk12s2']);
  }
  // The engines run (or are held on purpose): nothing to promise.
  assert.deepEqual(await (await connectRig(parts, { remembered, wait: null })).d.connect('V-LIB'), { name: 'Library' });
  // A disk that is not the library's says nothing of the engines.
  const plain = () => [part({ device: 'disk14s1', uuid: 'V-SPARE', name: 'Spare' })];
  assert.deepEqual(await (await connectRig(plain, { remembered, wait: 'changed' })).d.connect('V-SPARE'), { name: 'Spare' });
});

test('"Connect" asks again about Stop everything and a library move once the Mac\'s list is read', async () => {
  for (const [key, phase, code] of [['quiet.all', 'waiting', 'stop_everything_on'], ['migrate', 'switching', 'library_move_running']] as const) {
    const rig = await connectRig(() => [part({})], { whileListing: (mem) => void mem.set(key, { phase }) });
    await assert.rejects(() => rig.d.connect('V-OLD'), new RegExp(`^Error: ${code}$`));
    assert.deepEqual(rig.mounted, [], `mounted although ${key} began`);
  }
});

test('"Connect" refuses Stop everything, a library copy or its switch, and a second tap while one runs', async () => {
  const parts = () => [part({ device: 'disk8s2' })];
  for (const quiet of ['waiting', 'stopping', 'stopped', 'starting']) await assert.rejects(async () => (await connectRig(parts, { quiet })).d.connect('V-OLD'), /stop_everything_on/, quiet);
  for (const migrate of ['copying', 'switching']) await assert.rejects(async () => (await connectRig(parts, { migrate })).d.connect('V-OLD'), /library_move_running/, migrate);
  let open!: () => void;
  const { d, mounted } = await connectRig(parts, { mountGate: new Promise<void>((r) => (open = r)) });
  const first = d.connect('V-OLD');
  await assert.rejects(() => d.connect('V-OLD'), /busy_connecting/);
  open();
  await first;
  assert.deepEqual(mounted, ['disk8s2']);
});

test('a mount that outlives its minute says the Mac is still checking the disk, and a second tap within ten minutes starts no other mount and answers before the Mac\'s list is read', async (t) => {
  const { d, asked } = await connectRig(() => [part({})], { mountFails: 'timeout' });
  await assert.rejects(() => d.connect('V-OLD'), /^Error: mount_checking$/);
  let tries = 0;
  Object.assign(d as unknown as Record<string, unknown>, { mountDevice: async () => void tries++ });
  const read = asked();
  await assert.rejects(() => d.connect('V-OLD'), /^Error: mount_checking$/);
  assert.equal(tries, 0, 'a second mount was started while the Mac checks the disk');
  // Answered at once: the Mac's list (slow while it checks a disk) is not read first.
  assert.equal(asked(), read, 'the Mac\'s list was read before the answer');
  // Ten minutes later a tap tries again.
  const now = Date.now() + 10 * 60_000 + 1;
  t.mock.method(Date, 'now', () => now);
  assert.deepEqual(await d.connect('V-OLD'), { name: 'Library old' });
  assert.equal(tries, 1);
  assert.equal(asked(), 2, "the list is read by the first tap and by the one ten minutes later");
});

test('after "Connect", the list read next is the fresh one, whatever the outcome', async () => {
  let list = [part({}), part({ device: 'disk9s2', name: 'Spare', uuid: 'V-SPARE' })];
  const { d, asked } = await connectRig(() => list);
  await d.unmounted();
  // Unplugged since: Connect reads the Mac's list again and says so; the next read of the list is that one.
  list = [part({ device: 'disk9s2', name: 'Spare', uuid: 'V-SPARE' })];
  await assert.rejects(() => d.connect('V-OLD'), /disk_not_found/);
  assert.deepEqual((await d.unmounted()).map((x) => x.uuid), ['V-SPARE']);
  // After a mount the list is read anew.
  const n = asked();
  await d.connect('V-SPARE');
  list = [];
  assert.deepEqual(await d.unmounted(), []);
  assert.equal(asked(), n + 2);
});

test('a disk the Mac does not mount is said as such, and the next tap may try again', async () => {
  const { d } = await connectRig(() => [part({})], { mountFails: true });
  await assert.rejects(() => d.connect('V-OLD'), /^Error: mount_failed$/);
  await assert.rejects(() => d.connect('V-OLD'), /^Error: mount_failed$/);
});

test('the list of disks to connect is read at most once in a short while (two devices, a page that asks again)', async () => {
  const { d, asked } = await connectRig(() => [part({})]);
  await Promise.all([d.unmounted(), d.unmounted()]);
  await d.unmounted();
  assert.equal(asked(), 1);
});

test('"Connect" is a route that answers with the refusal\'s reason', async () => {
  const Fastify = (await import('fastify')).default;
  const { diskRoutes } = await import('../src/routes/disks.ts');
  const disks = { unmountedForPage: async () => [{ device: 'disk8s2', name: 'Library old', uuid: 'V-OLD', sizeBytes: 1, fsType: 'exfat' }], connect: async (u: string) => (u === 'V-OLD' ? { name: 'Library old' } : u === 'V-LIB' ? { name: 'Library', next: 'engines' } : Promise.reject(new Error('disk_not_found'))) };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: { get: () => null } as never, holdForViewing: () => {} } as never);
  assert.equal((await app.inject({ method: 'GET', url: '/api/library-disks/unmounted' })).json()[0].uuid, 'V-OLD');
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library-disks/connect', payload: { uuid: 'V-OLD' } })).json(), { ok: true, name: 'Library old' });
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/library-disks/connect', payload: { uuid: 'V-LIB' } })).json(), { ok: true, name: 'Library', next: 'engines' });
  const no = await app.inject({ method: 'POST', url: '/api/library-disks/connect', payload: { uuid: 'V-X' } });
  assert.equal(no.statusCode, 400);
  assert.equal(no.json().error, 'disk_not_found');
  await app.close();
});

// ---------- The list reaches APFS volumes (`diskutil list -plist external`, without "physical") ----------

const disk = (id: string, content: string, inner: string) => `<dict>${s('Content', content)}${s('DeviceIdentifier', id)}${inner}</dict>`;
const partsOf = (...p: string[]) => `<key>Partitions</key><array>${p.join('')}</array>`;
const volsOf = (...v: string[]) => `<key>APFSVolumes</key><array>${v.join('')}</array>`;
const entry = (id: string, more = '') => `<dict>${s('DeviceIdentifier', id)}${more}</dict>`;
const vol = (id: string, name: string, uuid: string, mount = '') => info(`${s('Content', '41504653-0000-11AA-AA11-00306543ECAC')}${s('DeviceIdentifier', id)}${s('FilesystemType', 'apfs')}${s('FilesystemName', 'APFS')}${s('MountPoint', mount)}${s('VolumeName', name)}${s('VolumeUUID', uuid)}${n('TotalSize', 4000000000000)}${s('APFSContainerReference', 'disk5')}`);

// Three shapes: a physical disk with one exFAT partition; an APFS SSD (its physical store and the container the Mac
// makes for it, with a data volume and the helper volumes of a startup disk); a mixed disk (an HFS partition and an
// APFS container on the same disk).
const EXTERNAL = plist(`<dict><key>AllDisksAndPartitions</key><array>
  ${disk('disk8', 'GUID_partition_scheme', partsOf(entry('disk8s1', s('Content', 'EFI')), entry('disk8s2', s('Content', 'Microsoft Basic Data'))))}
  ${disk('disk4', 'GUID_partition_scheme', partsOf(entry('disk4s1', s('Content', 'EFI')), entry('disk4s2', s('Content', 'Apple_APFS'))))}
  ${disk('disk5', 'EF57347C-0000-11AA-AA11-00306543ECAC', volsOf(entry('disk5s1'), entry('disk5s2'), entry('disk5s3'), entry('disk5s4'), entry('disk5s5')))}
  ${disk('disk9', 'GUID_partition_scheme', partsOf(entry('disk9s1', s('Content', 'EFI')), entry('disk9s2', s('Content', 'Apple_HFS')), entry('disk9s3', s('Content', 'Apple_APFS'))))}
  ${disk('disk10', 'EF57347C-0000-11AA-AA11-00306543ECAC', volsOf(entry('disk10s1')))}
</array></dict>`);
const EXTERNAL_INFO: Record<string, string> = {
  disk8s1: INFO.disk8s1,
  disk8s2: INFO.disk8s2,
  disk4s1: INFO.disk4s1,
  disk4s2: INFO.disk4s2,
  disk5s1: vol('disk5s1', 'Fast SSD', 'V-SSD'),
  disk5s2: vol('disk5s2', 'Preboot', 'V-PRE'),
  disk5s3: vol('disk5s3', 'Recovery', 'V-REC'),
  disk5s4: vol('disk5s4', 'VM', 'V-VM'),
  disk5s5: vol('disk5s5', 'Update', 'V-UPD'),
  disk9s1: INFO.disk4s1.replaceAll('disk4s1', 'disk9s1'),
  disk9s2: info(`${s('Content', 'Apple_HFS')}${s('DeviceIdentifier', 'disk9s2')}${s('FilesystemType', 'hfs')}${s('FilesystemName', 'Mac OS Extended (Journaled)')}${s('MountPoint', '')}${s('VolumeName', 'Archive')}${s('VolumeUUID', 'V-ARCH')}${n('TotalSize', 2000000000000)}<key>SomeKeyNotSeenBefore</key><dict><key>X</key><true/></dict>`),
  disk9s3: INFO.disk4s2.replaceAll('disk4s2', 'disk9s3').replace('disk5', 'disk10'),
  disk10s1: vol('disk10s1', 'Projects', 'V-PROJ', '/Volumes/Projects'),
};

test('the list of disks to connect reaches an APFS volume that is not mounted, and never offers the helper volumes of a startup disk', async () => {
  const asked: string[] = [];
  const tool = async (args: string[]) => {
    asked.push(args.join(' '));
    if (args[0] === 'list') return EXTERNAL;
    return EXTERNAL_INFO[args[2]] ?? '';
  };
  const parts = await externalPartitions(tool);
  assert.equal(asked[0], 'list -plist external', 'the list is read without "physical" (it leaves the APFS container out)');
  assert.deepEqual(
    (await listUnmounted(parts)).map((x) => [x.device, x.name, x.uuid, x.fsType]),
    [
      ['disk8s2', 'Library old', 'V-OLD', 'exfat'],
      ['disk5s1', 'Fast SSD', 'V-SSD', 'apfs'],
      ['disk9s2', 'Archive', 'V-ARCH', 'hfs'],
    ],
  );
});

test('an answer of the Mac cut in the middle offers nothing and throws nothing', async () => {
  const cutList = EXTERNAL.slice(0, Math.floor(EXTERNAL.length / 2));
  assert.deepEqual(await externalPartitions(async (a) => (a[0] === 'list' ? cutList : EXTERNAL_INFO[a[2]] ?? '')), []);
  // A cut answer about one volume leaves that volume out, and the others stand.
  const cutInfo: Record<string, string> = { ...EXTERNAL_INFO, disk5s1: EXTERNAL_INFO.disk5s1.slice(0, 200) };
  const parts = await externalPartitions(async (a) => (a[0] === 'list' ? EXTERNAL : cutInfo[a[2]] ?? ''));
  assert.deepEqual((await listUnmounted(parts)).map((x) => x.device), ['disk8s2', 'disk9s2']);
  // A tool that throws: nothing, and no throw.
  assert.deepEqual(await externalPartitions(async () => Promise.reject(new Error('gone'))), []);
});
