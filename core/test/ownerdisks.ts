// The owner's Mac as `diskutil list -plist` answered it (the report of 15 Nov), built by hand with made-up names and
// ids: the Mac's own disk, and three whole disks from outside — the library disk and the old one, two hard disks of
// one media name and size, and an SSD. The old disk is plugged in and not mounted.
export const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${body}\n</plist>`;
export const s = (k: string, v: string) => `<key>${k}</key><string>${v}</string>`;
export const n = (k: string, v: number) => `<key>${k}</key><integer>${v}</integer>`;
const strings = (k: string, v: string[]) => `<key>${k}</key><array>${v.map((x) => `<string>${x}</string>`).join('')}</array>`;

export const LIBRARY_ID = 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA';
/** An exFAT volume's id as the Mac makes it from the volume's short serial number (its form differs). */
export const OLD_ID = 'BBBB-2222';
export const SSD_ID = 'CCCCCCCC-3333-4333-8333-CCCCCCCCCCCC';
const HDD = 24000000000000;

export const efi = (id: string) => `<dict>${s('Content', 'EFI')}${s('DeviceIdentifier', id)}${s('DiskUUID', `D-EFI-${id}`)}${n('Size', 209715200)}${s('VolumeName', 'EFI')}${s('VolumeUUID', 'EEEEEEEE-0000-4000-8000-EEEEEEEEEEEE')}</dict>`;
export const volume = (id: string, name: string, uuid: string, o: { content?: string; mount?: string | null; part?: string; size?: number } = {}) =>
  `<dict>${s('Content', o.content ?? 'Apple_HFS')}${s('DeviceIdentifier', id)}${o.part ? s('DiskUUID', o.part) : ''}${o.mount === null ? '' : s('MountPoint', o.mount ?? `/Volumes/${name}`)}${n('Size', o.size ?? HDD)}${s('VolumeName', name)}${s('VolumeUUID', uuid)}</dict>`;
export const whole = (id: string, inner: string, size = HDD) => `<dict>${s('Content', 'GUID_partition_scheme')}${s('DeviceIdentifier', id)}${n('Size', size)}${inner}</dict>`;
export const parts = (...p: string[]) => `<key>Partitions</key><array>${p.join('')}</array>`;
/** The container the Mac makes for an APFS disk: its volumes are listed with it, its store is a partition of the real disk. */
export const container = (id: string, store: string, ...vols: string[]) =>
  `<dict><key>APFSPhysicalStores</key><array><dict>${s('DeviceIdentifier', store)}</dict></array><key>APFSVolumes</key><array>${vols.join('')}</array>${s('Content', 'Apple_APFS_Container')}${s('DeviceIdentifier', id)}${n('Size', 1000000000000)}</dict>`;

const apfs = { content: '41504653-0000-11AA-AA11-00306543ECAC', size: 1000000000000 };
/** The library disk's whole-disk entry: a helper partition, then the library's own partition (`mount` null: not mounted). */
export const libraryEntry = (o: { name?: string; mount?: string | null; uuid?: string } = {}) =>
  whole('disk4', parts(efi('disk4s1'), volume('disk4s2', o.name ?? 'Library Disk', o.uuid ?? LIBRARY_ID, { mount: o.mount, part: 'D-LIBRARY' })));
export const oldEntry = (o: { name?: string; mount?: string | null; uuid?: string } = {}) =>
  whole('disk5', parts(efi('disk5s1'), volume('disk5s2', o.name ?? 'Library Disk old', o.uuid ?? OLD_ID, { content: 'Microsoft Basic Data', mount: o.mount === undefined ? null : o.mount, part: 'D-OLD' })));
export const MAC = [
  whole('disk0', parts(`<dict>${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', 'disk0s2')}${s('DiskUUID', 'D-MAC')}${n('Size', 494384795648)}</dict>`), 500277792768),
  container(
    'disk3',
    'disk0s2',
    volume('disk3s1', 'Macintosh HD', 'F0000000-0000-4000-8000-000000000001', { ...apfs, mount: null }),
    volume('disk3s5', 'Data', 'F0000000-0000-4000-8000-000000000005', { ...apfs, mount: '/System/Volumes/Data' }),
  ),
];
export const SSD = [
  whole('disk6', parts(efi('disk6s1'), `<dict>${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', 'disk6s2')}${s('DiskUUID', 'D-SSD')}${n('Size', 1000000000000)}</dict>`), 1000204886016),
  container('disk7', 'disk6s2', volume('disk7s1', 'Spare SSD', SSD_ID, apfs)),
];

const ids = (entries: string[]) => [...entries.join('').matchAll(/<key>DeviceIdentifier<\/key><string>(disk\d+(?:s\d+)?)<\/string>/g)].map((m) => m[1]);

/**
 * A plain list. `entries`: its whole disks (default: the owner's); `more`: one more entry; `allDisks` and
 * `wholeDisks`: ids the Mac names beside those of the entries (a list cut by the Mac names a disk it gives no entry for).
 */
export function ownerList(o: { entries?: string[]; more?: string; allDisks?: string[]; wholeDisks?: string[] } = {}): string {
  const entries = [...(o.entries ?? [...MAC, libraryEntry(), oldEntry(), ...SSD]), ...(o.more ? [o.more] : [])];
  const all = [...new Set([...ids(entries), ...(o.allDisks ?? [])])];
  const wholes = [...new Set([...all.filter((x) => /^disk\d+$/.test(x)), ...(o.wholeDisks ?? [])])];
  return plist(`<dict>${strings('AllDisks', all)}<key>AllDisksAndPartitions</key><array>${entries.join('')}</array>${strings('VolumesFromDisks', [])}${strings('WholeDisks', wholes)}</dict>`);
}
/** The owner's list with other entries for the disks from outside (the Mac's own disk stays). */
export const outsideList = (...entries: string[]) => ownerList({ entries: [...MAC, ...entries] });

export const OWNER_LIST = ownerList();
/** `diskutil list -plist external physical`: the three whole disks (the containers the Mac makes are not physical). */
export const OWNER_EXTERNAL = plist(`<dict>${strings('AllDisks', ['disk4', 'disk4s1', 'disk4s2', 'disk5', 'disk5s1', 'disk5s2', 'disk6', 'disk6s1', 'disk6s2'])}<key>AllDisksAndPartitions</key><array>${libraryEntry()}${oldEntry()}${SSD[0]}</array>${strings('VolumesFromDisks', [])}${strings('WholeDisks', ['disk4', 'disk5', 'disk6'])}</dict>`);
