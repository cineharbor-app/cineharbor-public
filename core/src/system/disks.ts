import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Disk {
  device: string;
  mountPoint: string;
  name: string;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  external: boolean;
  /** Folder CineHarbor would use as library root on this disk. */
  libraryRoot: string;
  /** e.g. apfs, hfs, exfat, ntfs, msdos. */
  fsType: string | null;
  /** macOS mounts NTFS read-only unless a third-party driver is installed. */
  readOnly: boolean;
}

export interface MountInfo {
  fsType: string;
  readOnly: boolean;
}

/** Parses macOS `mount` output: "/dev/disk8s1 on /Volumes/Media (ntfs, local, read-only, noowners)". */
export function parseMount(output: string): Map<string, MountInfo> {
  const map = new Map<string, MountInfo>();
  for (const line of output.split('\n')) {
    const m = line.match(/^\S+ on (.+) \(([^)]*)\)$/);
    if (!m) continue;
    const opts = m[2].split(',').map((x) => x.trim());
    map.set(m[1], { fsType: opts[0], readOnly: opts.includes('read-only') });
  }
  return map;
}

// Only the boot volume and user-visible volumes are candidates for a media library.
// The disk placement's probe image (`ch-probe-<nonce>`, system/placementproof.ts) is never a disk to offer or to take.
const isCandidateMount = (m: string) => m === '/' || (m.startsWith('/Volumes/') && m !== '/Volumes/Recovery' && !m.startsWith('/Volumes/ch-probe-'));

/** Parses `df -kP` output (POSIX format, 1K blocks). Mount points may contain spaces. */
export function parseDf(output: string, mounts: Map<string, MountInfo> = new Map()): Disk[] {
  const disks: Disk[] = [];
  for (const line of output.trim().split('\n').slice(1)) {
    const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/);
    if (!m) continue;
    const [, device, size, used, avail, mountPoint] = m;
    if (!device.startsWith('/dev/')) continue;
    if (!isCandidateMount(mountPoint)) continue;
    const external = mountPoint.startsWith('/Volumes/');
    disks.push({
      device,
      mountPoint,
      name: external ? mountPoint.slice('/Volumes/'.length) : 'Macintosh HD',
      sizeBytes: Number(size) * 1024,
      usedBytes: Number(used) * 1024,
      availableBytes: Number(avail) * 1024,
      external,
      libraryRoot: external ? `${mountPoint}/CineHarbor` : '/Users/Shared/CineHarbor',
      fsType: mounts.get(mountPoint)?.fsType ?? null,
      // The boot volume "/" is always a sealed read-only system snapshot; user data lives on the Data volume.
      readOnly: external ? (mounts.get(mountPoint)?.readOnly ?? false) : false,
    });
  }
  return disks;
}

/**
 * Picks the disk best suited for a media library: the external disk with the most free space.
 * Falls back to the internal disk only when nothing external is connected.
 */
export function suggestLibraryDisk(disks: Disk[]): Disk | null {
  const sorted = disks.filter((d) => !d.readOnly).sort((a, b) => b.availableBytes - a.availableBytes);
  return sorted.find((d) => d.external) ?? sorted[0] ?? null;
}

export async function listDisks(): Promise<Disk[]> {
  const [{ stdout }, mount] = await Promise.all([run('df', ['-kP']), run('mount').catch(() => ({ stdout: '' }))]);
  return parseDf(stdout, parseMount(mount.stdout));
}

/** A volume's mount point and its id (asked by device, id or mount point), from diskutil; nulls when it cannot be read. */
export async function diskInfo(id: string): Promise<{ mountPoint: string | null; uuid: string | null; name: string | null }> {
  const out = await run('diskutil', ['info', '-plist', id], { timeout: 30_000 }).then((r) => r.stdout, () => '');
  return volumeInfoOf(out);
}

/**
 * Whether two volume ids name the same volume. The Mac prints them in capitals; an id written by hand, by another tool
 * or by an older file may not be, and a disk must never be taken for another one, or refused as another one, over the
 * case of a letter. Every comparison of volume ids goes through here. Nothing (null or empty) is never the same.
 */
export function sameVolumeId(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toUpperCase() === b.toUpperCase();
}

/** The mount point, id and name in what `diskutil info -plist` printed (nulls when it says none). */
export function volumeInfoOf(out: string): { mountPoint: string | null; uuid: string | null; name: string | null } {
  const key = (k: string) => {
    const v = new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`).exec(out)?.[1];
    return v == null ? null : plistText(v);
  };
  return { mountPoint: key('MountPoint') || null, uuid: key('VolumeUUID'), name: key('VolumeName') || null };
}

/**
 * A text as a property list holds it, read back as it is meant: the Mac writes "&", "<", ">", '"' and "'" escaped
 * ("Movies &amp; TV"). Every value read from the Mac's property lists goes through here, so a disk named with an
 * "&" is compared by its real name. "&amp;" last, so "&amp;lt;" stays "&lt;".
 */
export function plistText(t: string): string {
  return t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/**
 * Is the disk under this path really connected? A path on /Volumes/<name> whose disk is not mounted is
 * only an empty folder on the Mac's own disk — creating folders there would make the engines write to
 * the Mac's disk, and the real disk would then come up as "<name> 1". A mounted disk's folder sits on a
 * different device than /Volumes itself.
 */
export function volumeMounted(p: string): boolean {
  const m = /^\/Volumes\/[^/]+/.exec(p);
  if (!m) return true;
  try {
    return fs.statSync(m[0]).dev !== fs.statSync('/Volumes').dev;
  } catch {
    return false;
  }
}

/**
 * Makes a folder (and its parents), but never on a disk that is not connected: the path of a disk that is
 * away is a plain folder on the Mac's own disk (or can become one), files moved there would fill the Mac's
 * disk unseen, and the real disk would come back as "<name> 1". Call it right before the folder is
 * needed: the disk can drop off during any wait before it.
 */
export function makeDirOnDisk(dir: string) {
  if (!volumeMounted(dir)) throw new Error('disk_missing');
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * `makeDirOnDisk` without holding Core: the disk asked for right before, the folder made asynchronously. A sleeping hard
 * disk takes up to about 15 s to spin up; the caller puts its own limit on it (`withLimit`).
 */
export async function makeDirOnDiskAsync(dir: string): Promise<void> {
  if (!volumeMounted(dir)) throw new Error('disk_missing');
  await fs.promises.mkdir(dir, { recursive: true });
}

/**
 * A promise with a time limit: past it, the answer is a failure `<what> did not answer within N s` (the call itself goes
 * on in the background; a file call that never ends keeps one of Node's file threads, but nothing of Core waits on it).
 */
export function withLimit<T>(p: Promise<T>, ms: number, what = 'the disk'): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what} did not answer within ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(timer));
}

/** What a look for files found: some, none, or a folder that could not be read (which is neither). */
export type CopyRead = 'files' | 'none' | 'unread';

/**
 * Looks for a file whose name does not start with a dot anywhere under a folder (empty folders alone, or the Mac's
 * hidden files, do not count). `depth` folders down at most and while `budget.left` entries last: past either limit the
 * answer is "files" (what cannot be told is not written over). A folder that is not there holds none; a thing of that
 * name that is no folder is a file; any other failed read is "unread". Links are not followed (a link is counted as a file).
 */
function filesUnder(dir: string, depth: number, budget: { left: number }): CopyRead {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'none' : code === 'ENOTDIR' ? 'files' : 'unread';
  }
  for (const e of entries) {
    if (--budget.left < 0) return 'files';
    if (e.isDirectory()) {
      if (depth <= 0) return 'files';
      const below = filesUnder(path.join(dir, e.name), depth - 1, budget);
      if (below !== 'none') return below;
    } else if (!e.name.startsWith('.')) return 'files';
  }
  return 'none';
}

/** The same look over the library's three folders in a CineHarbor folder: the first that is not "none" is the answer. */
function libraryRead(root: string, limits: { maxDepth?: number; maxEntries?: number } = {}): CopyRead {
  const budget = { left: limits.maxEntries ?? 20_000 };
  for (const sub of [LIBRARY_SUBS.movies, LIBRARY_SUBS.tv, LIBRARY_SUBS.downloads]) {
    const r = filesUnder(path.join(root, sub), limits.maxDepth ?? 6, budget);
    if (r !== 'none') return r;
  }
  return 'none';
}

/**
 * Whether a CineHarbor folder already holds a library: a file whose name does not start with a dot lies anywhere
 * under its Movies, TV or downloads folder (empty folders alone, or the Mac's hidden files, do not count: a disk
 * once removed from the library keeps its empty show folders). Looked for 6 folders down and over 20,000 entries
 * at most; past either limit, or when a folder cannot be read for a reason other than "not there", the answer is
 * "holds": what cannot be told is not written over. Links are not followed (a link is counted as a file).
 */
export function holdsLibrary(root: string, limits: { maxDepth?: number; maxEntries?: number } = {}): boolean {
  return libraryRead(root, limits) !== 'none';
}

/**
 * What a disk's CineHarbor folder holds, for the disk erase. `library`: the very look that `holdsLibrary` is (the row's
 * warning "this disk already holds a library's folders with files"), with "could not be read" told apart from "holds".
 * `folder`: a file anywhere in the CineHarbor folder, also outside the library's three folders (a library kept under
 * another folder name there, a file left at its top).
 */
export function readCopy(mount: string): { library: CopyRead; folder: CopyRead } {
  const root = path.join(mount, 'CineHarbor');
  const library = libraryRead(root);
  // What the first look settled is not read twice.
  return { library, folder: library === 'none' ? filesUnder(root, 7, { left: 20_000 }) : library };
}

/** Why a disk counts as holding a copy of a library (null: it does not; 'unknown': it could not be found out). */
export type DiskCopy = 'library' | 'folder' | 'move' | 'unknown' | null;

/**
 * Whether a disk holds a copy of a library — ONE answer for the row of the Library disks card, for the erase's
 * question and for its check right before the act. It does when the row's own look says the library's folders hold
 * files ('library'), OR its CineHarbor folder holds any file ('folder'), OR the stored library move names this volume
 * as its old disk (`moveSource`, the record's `sourceUuid`: 'move' — whatever is seen on the disk now). A read that
 * failed is 'unknown', whatever the record says: "could not find out" is never "no copy", and never a plain "copy"
 * that a tick could wave through.
 */
export function libraryCopy(mount: string, uuid: string | null | undefined, moveSource: string | null | undefined, read: (mount: string) => { library: CopyRead; folder: CopyRead } = readCopy): DiskCopy {
  const r = read(mount);
  if (r.library === 'unread' || r.folder === 'unread') return 'unknown';
  if (r.library === 'files') return 'library';
  if (r.folder === 'files') return 'folder';
  return !!uuid && !!moveSource && sameVolumeId(uuid, moveSource) ? 'move' : null;
}
/** The library's folders (as in stack/layout.ts, which this file does not import). */
const LIBRARY_SUBS = { movies: 'Movies', tv: 'TV', downloads: '.downloads' } as const;

/** A path as the disk really has it (through links); as written when it cannot be read. */
function realPathOf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Copies of a library on the mounted disks: every `<volumes>/<name>/CineHarbor` holding the downloads folder and
 * Movies that is none of `own` (the library's own folders, as written and as their real paths) — such as the old
 * disk of a library move, whatever its name. Organize leaves them alone, and the engines' start does not take a
 * disk whose id cannot be read on its folders while one is mounted (stack/manager.ts). Each copy as written and as
 * its real path. Never throws: a volumes folder that cannot be read gives none.
 */
export function libraryCopiesIn(volumes: string, own: string[]): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(volumes);
  } catch {
    return [];
  }
  const copies = names
    .map((n) => path.join(volumes, n, 'CineHarbor'))
    .filter((c) => fs.existsSync(path.join(c, LIBRARY_SUBS.downloads)) && fs.existsSync(path.join(c, LIBRARY_SUBS.movies)))
    .map((c) => path.resolve(c))
    .filter((c) => !own.includes(c) && !own.includes(realPathOf(c)));
  return [...new Set(copies.flatMap((c) => [c, realPathOf(c)]))];
}

/**
 * The library disk came up under another name: macOS calls a disk "Media 1" when another disk named
 * "Media" is (or was) connected — e.g. a new disk of the same model. Found by its CineHarbor folder;
 * returns its mount point ("/Volumes/Media 1"), or null.
 * `notIt`: mounts known to be another disk. The target of a library copy looks exactly like the library
 * under another name — it is called "<name> 2" and the copy gave it the library's folders — and must
 * never be taken for it (the engines would start on a half-copied disk).
 * `extra`: one of the other library disks (not the main one), which has no downloads folder.
 */
export function renamedLibraryDisk(libraryRoot: string, mounts: string[], notIt: string[] = [], extra = false): string | null {
  const found = libraryLookalikes(libraryRoot, mounts, notIt, extra);
  return found.length === 1 ? found[0] : null;
}

/**
 * Every mount among `mounts` that looks like this library disk under another name: "<name> <n>", with the library's
 * folders on it (the main disk: the downloads and the movies; another library disk: its Movies or TV folder). The
 * rename-back takes one only when it is the only one (`renamedLibraryDisk`); any of them may be the library disk.
 */
export function libraryLookalikes(libraryRoot: string, mounts: string[], notIt: string[] = [], extra = false): string[] {
  const m = /^\/Volumes\/([^/]+)(\/.*)?$/.exec(libraryRoot);
  if (!m) return [];
  const [, name, rest = ''] = m;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ours = (x: string) => (extra ? fs.existsSync(`${x}${rest}/Movies`) || fs.existsSync(`${x}${rest}/TV`) : fs.existsSync(`${x}${rest}/.downloads`) && fs.existsSync(`${x}${rest}/Movies`));
  return mounts.filter((x) => !notIt.includes(x) && new RegExp(`^/Volumes/${esc} \\d+$`).test(x) && ours(x));
}

// ---------- Disks that are plugged in and not mounted ("Connect") ----------

type Plist = string | number | boolean | Plist[] | { [k: string]: Plist };

/**
 * Reads an XML property list, the shape `diskutil … -plist` prints (Apple's documented format: dict, array,
 * key, string, integer, real, true, false, data, date). Null when it is not one (an empty or cut answer).
 */
export function parsePlist(xml: string): Plist | null {
  const tokens = [...xml.replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([a-zA-Z]+)(?:\s[^>]*?)?\s*(\/?)>|([^<]+)/g)];
  let i = 0;
  const skipBlank = () => {
    while (i < tokens.length && tokens[i][4] !== undefined && !tokens[i][4].trim()) i++;
  };
  const text = (tag: string): string => {
    let out = '';
    while (i < tokens.length && !(tokens[i][1] === '/' && tokens[i][2] === tag)) out += tokens[i++][4] ?? '';
    i++; // the closing tag
    return plistText(out);
  };
  const value = (): Plist => {
    skipBlank();
    const t = tokens[i++];
    if (!t || t[4] !== undefined || t[1]) throw new Error('not a plist');
    const [, , tag, selfClosing] = t;
    if (tag === 'plist') {
      const v = value();
      skipBlank();
      return v;
    }
    if (tag === 'true' || tag === 'false') {
      if (!selfClosing) text(tag);
      return tag === 'true';
    }
    if (tag === 'dict') {
      const o: { [k: string]: Plist } = {};
      if (selfClosing) return o;
      for (;;) {
        skipBlank();
        const k = tokens[i];
        if (!k) throw new Error('not a plist');
        if (k[1] === '/' && k[2] === 'dict') {
          i++;
          return o;
        }
        if (k[2] !== 'key') throw new Error('not a plist');
        i++;
        const key = text('key');
        o[key] = value();
      }
    }
    if (tag === 'array') {
      const a: Plist[] = [];
      if (selfClosing) return a;
      for (;;) {
        skipBlank();
        const k = tokens[i];
        if (!k) throw new Error('not a plist');
        if (k[1] === '/' && k[2] === 'array') {
          i++;
          return a;
        }
        a.push(value());
      }
    }
    if (selfClosing) return '';
    const s = text(tag);
    if (tag === 'integer' || tag === 'real') return Number(s.trim());
    return s;
  };
  try {
    return value();
  } catch {
    return null;
  }
}

const dictOf = (v: Plist | null | undefined): { [k: string]: Plist } | null => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const arrayOf = (v: Plist | null | undefined): Plist[] => (Array.isArray(v) ? v : []);
const strOf = (v: Plist | undefined): string | null => (typeof v === 'string' && v ? v : null);

/**
 * The device ids worth asking about, from `diskutil list -plist external`: every partition of every external disk
 * (`AllDisksAndPartitions[].Partitions[].DeviceIdentifier`), the volumes listed with a disk — an APFS container
 * the Mac makes for an APFS disk lists its volumes so (`APFSVolumes[].DeviceIdentifier`) — and a whole disk that
 * has neither (no partition map). Unknown keys are ignored.
 */
export function parseDiskList(xml: string): string[] {
  const top = dictOf(parsePlist(xml));
  const ids: string[] = [];
  for (const d of arrayOf(top?.AllDisksAndPartitions)) {
    const disk = dictOf(d);
    if (!disk) continue;
    const parts = [...arrayOf(disk.Partitions), ...arrayOf(disk.APFSVolumes)].map((p) => strOf(dictOf(p)?.DeviceIdentifier)).filter((x): x is string => !!x);
    const whole = strOf(disk.DeviceIdentifier);
    if (parts.length) ids.push(...parts);
    else if (whole) ids.push(whole);
  }
  return [...new Set(ids)];
}

/** One external partition as `diskutil info -plist <id>` tells it (the keys the Connect list relies on). */
export interface PartitionInfo {
  device: string;
  name: string | null;
  /** The volume id (`VolumeUUID`); a volume without one (some FAT disks) goes by its partition's (`DiskUUID`). */
  uuid: string | null;
  mountPoint: string | null;
  sizeBytes: number;
  /** `FilesystemType`: apfs, hfs, exfat, msdos, ntfs; null when the Mac does not know the file system. */
  fsType: string | null;
  /** `FilesystemName`, as Disk Utility says it ("Mac OS Extended (Journaled)"). */
  fsName: string | null;
  /** `Content`: the partition's kind (EFI, Apple_APFS, Apple_HFS, Microsoft Basic Data…). */
  content: string | null;
  /** An APFS physical store (`APFSContainerReference` with Content Apple_APFS): its volumes live in the container. */
  apfsStore: boolean;
}

export function parseDiskInfo(xml: string): PartitionInfo | null {
  const d = dictOf(parsePlist(xml));
  const device = strOf(d?.DeviceIdentifier);
  if (!d || !device) return null;
  const size = typeof d.TotalSize === 'number' ? d.TotalSize : typeof d.Size === 'number' ? d.Size : 0;
  const content = strOf(d.Content);
  return {
    device,
    name: strOf(d.VolumeName),
    uuid: strOf(d.VolumeUUID) ?? strOf(d.DiskUUID),
    mountPoint: strOf(d.MountPoint),
    sizeBytes: size,
    fsType: strOf(d.FilesystemType),
    fsName: strOf(d.FilesystemName),
    content,
    apfsStore: content === 'Apple_APFS' || (!!strOf(d.APFSContainerReference) && !strOf(d.FilesystemType)),
  };
}

/** File systems the Mac mounts by itself. */
const MOUNTABLE = new Set(['apfs', 'hfs', 'exfat', 'msdos', 'ntfs']);

/**
 * The Mac's own helper volumes of a startup disk (an external disk macOS was installed on): never the owner's. Told
 * by name only: the key that marks an APFS volume's role in `diskutil info` has not been seen in a real answer
 * here, and the code does not rely on one it has not seen (the report prints the real answers, DG7).
 */
const HELPER_VOLUMES = new Set(['Preboot', 'Recovery', 'VM', 'Update']);

/**
 * A volume that is not mounted and that the Mac can mount: not an EFI partition, not an APFS physical store, not a
 * helper volume of a startup disk.
 */
export function connectable(p: PartitionInfo): boolean {
  if (p.mountPoint || !p.uuid || !p.fsType || !MOUNTABLE.has(p.fsType)) return false;
  if (p.content === 'EFI' || p.name === 'EFI' || p.apfsStore || HELPER_VOLUMES.has(p.name ?? '')) return false;
  return !/^Apple_(Boot|KernelCoreDump|APFS_ISC|APFS_Recovery)$/.test(p.content ?? '');
}

/** The Mac's tool, with a time limit (20 s for the list, 15 s for each volume). */
const diskutil = (args: string[]) => run('diskutil', args, { timeout: args[0] === 'list' ? 20_000 : 15_000, maxBuffer: 4 << 20 }).then((r) => r.stdout);

/**
 * Every partition and volume of the external disks, as the Mac lists them (for the Connect list and the report):
 * `diskutil list -plist external` — not `physical`, which leaves out the container the Mac makes for an APFS disk,
 * and with it every APFS volume — then `diskutil info -plist` for each. Never throws: a tool that fails, or is
 * missing (Linux), gives an empty list; an answer that cannot be read leaves that volume out. At most 32 are asked
 * about. `tool` is the Mac's diskutil (replaced in tests).
 */
export async function externalPartitions(tool: (args: string[]) => Promise<string> = diskutil, out: PartitionInfo[] = []): Promise<PartitionInfo[]> {
  // `out` fills as the answers come: the report prints what was gathered when its time is up.
  const ask = (args: string[]) => tool(args).catch(() => '');
  const ids = parseDiskList(await ask(['list', '-plist', 'external'])).slice(0, 32);
  for (const id of ids) {
    const p = parseDiskInfo(await ask(['info', '-plist', id]));
    // The disk placement's probe image is never listed (system/placementproof.ts).
    if (p && !(p.name ?? '').startsWith('ch-probe-') && !(p.mountPoint ?? '').startsWith('/Volumes/ch-probe-')) out.push(p);
  }
  return out;
}

/** One partition or volume as the Mac's plain list of its disks holds it (`diskutil list -plist`). */
export interface ListedVolume {
  device: string;
  /** The whole disk it is listed with (for an APFS volume: the container the Mac makes for its disk). */
  whole: string;
  name: string | null;
  /** The volume's id (`VolumeUUID`): the id the library disks are known by. */
  uuid: string | null;
  /** The partition's id (`DiskUUID`). */
  partUuid: string | null;
  mountPoint: string | null;
  content: string | null;
  sizeBytes: number;
  /** On a whole disk the Mac classes as external and physical; null: the Mac did not say which ones are. */
  external: boolean | null;
  /**
   * For an APFS volume: the device of EVERY physical store of its container (the partitions of real disks the
   * container is made of). Empty or absent for anything else. The erase walks down to real disks through all of them.
   */
  stores?: string[];
}

/**
 * Every partition and volume in the Mac's plain list of its disks (`diskutil list -plist`: every disk, mounted or
 * not, external or not), with the name, ids and mount the list itself gives: on the owner's Mac it answers in a
 * tenth of a second and holds what one question per disk took 16 seconds to gather, and that walk left a disk out.
 * A whole disk with no partition map is an entry by itself. `externalXml`: `diskutil list -plist external
 * physical`, for which whole disks are external (an APFS volume is on the disk of its container's store).
 * `fault`: why this is no list (rule 6) — not a property list of disks, no disk in it, an entry with no device id,
 * or a list the Mac cut: a disk named in its `WholeDisks` or `AllDisks` that has no entry (the snapshot of a listed
 * volume has none of its own). `volumes` are then the entries that could be read, for the report only.
 */
export function plainListOf(xml: string, externalXml?: string | null): { volumes: ListedVolume[]; fault: string | null; note?: string | null } {
  const top = dictOf(parsePlist(xml));
  if (!top || !Array.isArray(top.AllDisksAndPartitions) || !Array.isArray(top.WholeDisks) || !Array.isArray(top.AllDisks)) return { volumes: [], fault: 'not a property list with AllDisksAndPartitions, WholeDisks and AllDisks' };
  const outside = dictOf(parsePlist(externalXml ?? ''))?.WholeDisks;
  const external = Array.isArray(outside) ? outside : null;
  const wholeOf = (id: string) => id.replace(/s\d+$/, '');
  const volumes: ListedVolume[] = [];
  const listed = new Set<string>();
  let nameless = 0;
  for (const d of top.AllDisksAndPartitions) {
    const disk = dictOf(d);
    const whole = strOf(disk?.DeviceIdentifier);
    if (!disk || !whole) {
      nameless++;
      continue;
    }
    listed.add(whole);
    const stores = arrayOf(disk.APFSPhysicalStores).map((x) => strOf(dictOf(x)?.DeviceIdentifier));
    const isExternal = external ? external.includes(whole) || stores.some((x) => !!x && external.includes(wholeOf(x))) : null;
    const row = (v: { [k: string]: Plist }, device: string): ListedVolume => ({
      device,
      whole,
      name: strOf(v.VolumeName),
      uuid: strOf(v.VolumeUUID),
      partUuid: strOf(v.DiskUUID),
      mountPoint: strOf(v.MountPoint),
      content: strOf(v.Content),
      sizeBytes: typeof v.Size === 'number' ? v.Size : 0,
      external: isExternal,
      // Only for a volume of a container: the entries of other disks stay as they always were.
      ...(stores.some(Boolean) ? { stores: stores.filter((x): x is string => !!x) } : {}),
    });
    const inner = [...arrayOf(disk.Partitions), ...arrayOf(disk.APFSVolumes)];
    for (const x of inner) {
      const v = dictOf(x);
      const device = strOf(v?.DeviceIdentifier);
      if (!v || !device) {
        nameless++;
        continue;
      }
      listed.add(device);
      volumes.push(row(v, device));
    }
    if (!inner.length) volumes.push(row(disk, whole));
  }
  const unlisted = (ids: Plist[]) => ids.filter((id) => typeof id !== 'string' || !(listed.has(id) || (/s\d+s\d+$/.test(id) && listed.has(wholeOf(id)))));
  // A whole disk the Mac names and gives no entry for: the list was cut. Another id with no entry (a kind of volume
  // this reading does not know) is only noted: whether a real Mac ever does that is not known yet, and calling it
  // "no list" would take every button from a healthy Mac. The report prints the note.
  const lost = unlisted(top.WholeDisks);
  const others = unlisted(top.AllDisks).filter((id) => !lost.includes(id));
  const note = others.length ? `named with no entry (not a whole disk): ${[...new Set(others.map(String))].slice(0, 8).join(', ')}` : null;
  const fault = nameless ? `${nameless} of its entries have no device id` : lost.length ? `named with no entry: ${[...new Set(lost.map(String))].slice(0, 8).join(', ')}` : !volumes.length ? 'no disk in it' : null;
  return { volumes, fault, note };
}

/** The Mac's plain list of its disks, or null when it is no list (`plainListOf`): what such a list does not hold says nothing. */
export function parsePlainList(xml: string, externalXml?: string | null): ListedVolume[] | null {
  const { volumes, fault, note } = plainListOf(xml, externalXml);
  if (fault) return null;
  // The Mac named something this list gives no entry for: what it holds is believed, and no name is called free on it.
  if (note) NAMES_NOT_WHOLE.add(volumes);
  return volumes;
}

/**
 * The names borne by any disk the Mac lists — mounted or not, external or not — from one read of its plain list
 * (null: nothing is known). A list that does not hold every disk mounted from outside at this moment is a read that
 * failed (rule 6): a cut list would call a name free that a plugged-in disk bears. One rule for the rename of a
 * look-alike and for the name an erase gives.
 */
export function namesTaken(listed: ListedVolume[] | null, mounted: { mountPoint: string; external: boolean }[]): string[] | null {
  // A list the Mac may have left a volume out of names no free name (`namesWhole`); its ids are still believed.
  if (!listed || !namesWhole(listed) || mounted.some((d) => d.external && !listed.some((v) => v.mountPoint === d.mountPoint))) return null;
  return listed.flatMap((v) => (v.name ? [v.name] : []));
}

/** Lists that may lack a volume (see `plainListOf`'s note): `namesWhole` says so to whoever asks which names are taken. */
const NAMES_NOT_WHOLE = new WeakSet<ListedVolume[]>();
export const namesWhole = (list: ListedVolume[]) => !NAMES_NOT_WHOLE.has(list);

/**
 * The Mac's plain list of its disks, read with two questions asked together (20 seconds each at most) and none per
 * disk. Null: no list (see `parsePlainList`); the second question failing costs only `external`. Never throws.
 * `tool` is the Mac's diskutil (replaced in tests).
 */
export async function readDiskList(tool: (args: string[]) => Promise<string> = diskutil): Promise<ListedVolume[] | null> {
  const ask = (args: string[]) => Promise.resolve().then(() => tool(args)).catch(() => '');
  const [all, outside] = await Promise.all([ask(['list', '-plist']), ask(['list', '-plist', 'external', 'physical'])]);
  return parsePlainList(all, outside);
}

/** A disk that is plugged in and not mounted, which the Mac could mount. */
export interface Unmounted {
  device: string;
  name: string | null;
  uuid: string;
  sizeBytes: number;
  fsType: string;
}

export async function listUnmounted(parts?: PartitionInfo[]): Promise<Unmounted[]> {
  return (parts ?? (await externalPartitions().catch(() => []))).filter(connectable).map((p) => ({ device: p.device, name: p.name, uuid: p.uuid!, sizeBytes: p.sizeBytes, fsType: p.fsType! }));
}
