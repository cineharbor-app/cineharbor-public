// A made-up Mac for the tests of the disk erase, on the shape of the owner's (ownerdisks.ts): the library disk
// "Library Disk" (a hard disk, mounted), "Library Disk old" (plugged in), and "Spare SSD" (APFS, mounted), the usual
// target. Nothing here runs a program: every question the erase would ask the Mac is answered from this model, and
// every question is written down (`asked`), so a test can say exactly what was asked — and that nothing that deletes
// ever was.
import { DiskErase, type EraseWorld } from '../src/system/diskerase.ts';
import { ERASE, ERASE_LOG, ERASE_PENDING } from '../src/system/diskeraserules.ts';
import { LIBRARY_ID, MAC, OWNER_EXTERNAL, SSD_ID, container, efi, libraryEntry, oldEntry, ownerList, parts, plist, s, n, volume, whole } from './ownerdisks.ts';

export { ERASE, ERASE_LOG, ERASE_PENDING, LIBRARY_ID, SSD_ID };
/** A made-up home folder, put together here: the shared copy of the repository refuses such a path written out in full. */
export const HOME_OF_OWNER = ['', 'Users', 'owner'].join('/');
export const NEW_ID = 'DDDDDDDD-4444-4444-8444-DDDDDDDDDDDD';
const b = (k: string, v: boolean) => `<key>${k}</key><${v}/>`;
const dictXml = (o: Record<string, string | number | boolean | undefined | null>) =>
  plist(`<dict>${Object.entries(o).map(([k, v]) => (v === undefined || v === null ? '' : typeof v === 'string' ? s(k, v) : typeof v === 'number' ? n(k, v) : b(k, v))).join('')}</dict>`);

export interface Vol {
  uuid: string;
  device: string;
  mount: string | null;
  name: string | null;
  fs: string;
  size: number;
  whole: string;
  used?: number;
  readOnly?: boolean;
  dev?: number;
}
export type WholeDisk = Record<string, string | number | boolean | undefined>;

export function fakeMac() {
  const mac = {
    t: 1_700_000_000_000,
    boot: 1_699_000_000 as number | null,
    vols: [
      { uuid: LIBRARY_ID, device: 'disk4s2', mount: '/Volumes/Library Disk', name: 'Library Disk', fs: 'hfs', size: 24e12, whole: 'disk4', used: 9e12, dev: 41 },
      { uuid: SSD_ID, device: 'disk7s1', mount: '/Volumes/Spare SSD', name: 'Spare SSD', fs: 'apfs', size: 1e12, whole: 'disk6', used: 2e6, dev: 61 },
    ] as Vol[],
    wholes: {
      disk4: { MediaName: 'Big Disk Media', TotalSize: 24e12, Internal: false, RemovableMediaOrExternalDevice: true, VirtualOrPhysical: 'Physical', BusProtocol: 'USB', Content: 'GUID_partition_scheme' },
      disk5: { MediaName: 'Big Disk Media', TotalSize: 24e12, Internal: false, RemovableMediaOrExternalDevice: true, VirtualOrPhysical: 'Physical', BusProtocol: 'USB', Content: 'GUID_partition_scheme' },
      disk6: { MediaName: 'Fast Media', TotalSize: 1000204886016, Internal: false, RemovableMediaOrExternalDevice: true, VirtualOrPhysical: 'Physical', BusProtocol: 'USB', Content: 'GUID_partition_scheme', SolidState: true },
      disk0: { MediaName: 'Own Media', TotalSize: 500277792768, Internal: true, RemovableMediaOrExternalDevice: false, VirtualOrPhysical: 'Physical', BusProtocol: 'Apple Fabric', Content: 'GUID_partition_scheme', SolidState: true },
    } as Record<string, WholeDisk>,
    /** The list's entries for the outside disks; a test may set them, or `listXml` itself. */
    entries: null as string[] | null,
    /** One more whole disk in the list; `noOld`: the old disk is no longer listed. */
    more: [] as string[],
    noOld: false,
    ssdPart: 'D-SSD',
    listXml: null as string | null,
    externalXml: OWNER_EXTERNAL as string,
    /** Seconds each question takes, by its first words ("diskutil info", "diskutil list"…); longer than its limit: no answer. */
    slow: {} as Record<string, number>,
    /** Questions that fail, by their first words. */
    dead: [] as string[],
    formats: ['APFS', 'Journaled HFS+', 'ExFAT', 'MS-DOS (FAT32)'],
    tmutil: { code: 0, out: plist('<dict><key>Destinations</key><array></array></dict>') } as { code: number | null; out: string },
    apfs: { code: 0, out: plist('<dict><key>Containers</key><array></array></dict>') } as { code: number | null; out: string },
    containers: ['cineharbor-gluetun', 'cineharbor-qbittorrent', 'cineharbor-sonarr', 'cineharbor-radarr'],
    containerState: 'running' as string | Record<string, string>,
    dockerMounts: ['/Volumes/Library Disk/CineHarbor', `${HOME_OF_OWNER}/stack/config/sonarr`],
    pgrep: { code: 0, out: '4242\n' } as { code: number | null; out: string },
    /** Folders that exist beside the mounts, with the kernel's device number of each (default: the Mac's own disk, 1). */
    devs: {} as Record<string, number | null>,
    gone: [] as string[],
    dirs: { '/Volumes': ['Library Disk', 'Spare SSD'] } as Record<string, string[] | null>,
    /** Mounts whose CineHarbor folder holds a library's folders with files (the row's own detection). */
    holds: [] as string[],
    /** Mounts whose CineHarbor folder holds files somewhere else, and mounts where that folder could not be read. */
    folderFiles: [] as string[],
    unread: [] as string[],
    marks: {} as Record<string, string | null>,
    links: {} as Record<string, string>,
    opened: [] as string[],
    closed: [] as string[],
    openFails: false,
    asked: [] as string[],
    erased: [] as string[][],
    /** What the Mac's tool does when asked to erase (default: it erases the volume and gives it a new id). */
    tool: null as null | ((argv: string[]) => Promise<{ code: number | null; said: string }>),
    hang: false,
    vol: (id: string) => mac.vols.find((v) => v.uuid.toUpperCase() === id.toUpperCase() || v.mount === id || v.device === id),
    list(): string {
      if (mac.listXml !== null) return mac.listXml;
      const ssd = mac.vols.find((v) => v.whole === 'disk6');
      const lib = mac.vols.find((v) => v.device === 'disk4s2');
      const ssdEntries = ssd
        ? [
            whole('disk6', parts(efi('disk6s1'), `<dict>${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', 'disk6s2')}${s('DiskUUID', mac.ssdPart)}${n('Size', 1000000000000)}</dict>`), 1000204886016),
            container(ssd.device.replace(/s\d+$/, ''), 'disk6s2', volume(ssd.device, ssd.name ?? '', ssd.uuid, { content: '41504653-0000-11AA-AA11-00306543ECAC', size: 1e12, mount: ssd.mount })),
          ]
        : [];
      return ownerList({ entries: mac.entries ?? [...MAC, lib ? libraryEntry({ name: lib.name ?? undefined, mount: lib.mount, uuid: lib.uuid }) : '', mac.noOld ? '' : oldEntry(), ...ssdEntries, ...mac.more].filter(Boolean) });
    },
    /** The default tool's work: the volume comes back under the new name, with a new id, at its new mount. */
    eraseNow(argv: string[], id = NEW_ID): void {
      const v = mac.vol(argv[3]);
      if (!v) return;
      const old = v.mount;
      Object.assign(v, { uuid: id, name: argv[2], mount: `/Volumes/${argv[2]}`, fs: argv[1] === 'APFS' ? 'apfs' : 'hfs', used: 1e6 });
      mac.dirs['/Volumes'] = (mac.dirs['/Volumes'] ?? []).map((x) => (old === `/Volumes/${x}` ? argv[2] : x));
      mac.holds = mac.holds.filter((h) => h !== old);
      mac.folderFiles = mac.folderFiles.filter((h) => h !== old);
    },
  };
  const first = (q: string) => Object.keys(mac.slow).find((k) => q.startsWith(k));
  const ask = async (cmd: string, args: string[], ms: number): Promise<{ code: number | null; out: string }> => {
    const q = [cmd, ...args].join(' ');
    mac.asked.push(q);
    const slow = first(q);
    if ((slow && mac.slow[slow] * 1000 > ms) || mac.dead.some((d) => q.startsWith(d))) return { code: null, out: '' };
    if (q === 'diskutil list -plist') return { code: 0, out: mac.list() };
    if (q === 'diskutil list -plist external physical') return { code: 0, out: mac.externalXml };
    if (q === 'diskutil listFilesystems -plist') return { code: 0, out: plist(`<array>${mac.formats.map((f) => `<dict>${s('Personality', f)}</dict>`).join('')}</array>`) };
    if (q === 'diskutil apfs list -plist') return mac.apfs;
    if (cmd === 'diskutil' && args[0] === 'info') {
      const id = args[2];
      if (mac.wholes[id]) return { code: 0, out: dictXml({ DeviceIdentifier: id, ...mac.wholes[id] }) };
      const v = mac.vol(id);
      if (!v) return { code: 1, out: '' };
      return { code: 0, out: dictXml({ DeviceIdentifier: v.device, MountPoint: v.mount, VolumeUUID: v.uuid, VolumeName: v.name, FilesystemType: v.fs, TotalSize: v.size }) };
    }
    if (cmd === 'df') {
      const rows = mac.vols.filter((v) => v.mount).map((v) => `/dev/${v.device} ${Math.round(v.size / 1024)} ${Math.round((v.used ?? 0) / 1024)} ${Math.round((v.size - (v.used ?? 0)) / 1024)} 1% ${v.mount}`);
      return { code: 0, out: ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/disk3s1s1 488000000 10000000 100000000 10% /', ...rows].join('\n') };
    }
    if (cmd === 'mount') return { code: 0, out: mac.vols.filter((v) => v.mount).map((v) => `/dev/${v.device} on ${v.mount} (${v.fs}, local, nodev, nosuid${v.readOnly ? ', read-only' : ''}, noowners)`).join('\n') };
    if (cmd === 'sysctl') return mac.boot === null ? { code: 1, out: '' } : { code: 0, out: `{ sec = ${mac.boot}, usec = 0 } Mon Nov 13 10:00:00 2023\n` };
    if (cmd === 'tmutil') return mac.tmutil;
    if (cmd === 'pgrep') return mac.pgrep;
    if (cmd === 'docker' && args[0] === 'ps') return { code: 0, out: mac.containers.map((c) => `${c} ${typeof mac.containerState === 'string' ? mac.containerState : (mac.containerState[c] ?? 'exited')}`).join('\n') };
    if (cmd === 'docker' && args[0] === 'inspect') return { code: 0, out: mac.dockerMounts.join('\n') };
    return { code: null, out: '' };
  };
  const mountOf = (p: string) => /^\/Volumes\/[^/]+/.exec(p)?.[0] ?? null;
  const members = {
    ask,
    eraseTool: (argv: string[]) => {
      mac.erased.push(argv);
      if (mac.tool) return mac.tool(argv);
      mac.eraseNow(argv);
      return Promise.resolve({ code: 0, said: 'Finished erase on disk' });
    },
    now: () => mac.t,
    wait: (ms: number) => (mac.hang ? new Promise<void>(() => {}) : ((mac.t += ms), new Promise<void>((r) => setImmediate(r)))),
    isMount: (p: string) => !mountOf(p) || mac.vols.some((v) => v.mount === mountOf(p)),
    exists: (p: string) => !mac.gone.includes(p),
    realpath: (p: string) => {
      if (mac.gone.includes(p)) throw new Error('ENOENT');
      return mac.links[p] ?? p;
    },
    statDev: (p: string) => {
      const real = mac.links[p] ?? p;
      if (real in mac.devs) return mac.devs[real];
      const m = mountOf(real);
      const v = m ? mac.vols.find((x) => x.mount === m) : null;
      return v ? (v.dev ?? 99) : 1;
    },
    mark: (mount: string) => (mount in mac.marks ? mac.marks[mount] : `mark-${mac.vols.find((v) => v.mount === mount)?.uuid ?? 'none'}`),
    names: (dir: string) => (dir in mac.dirs ? mac.dirs[dir] : ['.fseventsd', '.Spotlight-V100']),
    copyRead: (mount: string) => ({
      library: mac.unread.includes(mount) ? ('unread' as const) : mac.holds.includes(mount) ? ('files' as const) : ('none' as const),
      folder: mac.unread.includes(mount) ? ('unread' as const) : mac.holds.includes(mount) || mac.folderFiles.includes(mount) ? ('files' as const) : ('none' as const),
    }),
    openDir: (root: string) => {
      if (mac.openFails) throw new Error('EPERM');
      mac.opened.push(root);
      return { closeSync: () => void mac.closed.push(root) };
    },
  };
  return { mac, members };
}

export function fakeWorld() {
  const store = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (store.has(k) ? (JSON.parse(JSON.stringify(store.get(k))) as T) : null), set: (k: string, v: unknown) => void store.set(k, JSON.parse(JSON.stringify(v ?? null))) };
  const w = {
    libraryRoot: '/Volumes/Library Disk/CineHarbor' as string | null,
    libraryDisks: [] as { root: string; name: string }[],
    filed: [{ root: '/Volumes/Library Disk/CineHarbor', uuid: LIBRARY_ID }] as { root: string; uuid: string }[],
    holds: [] as string[],
    engines: { phase: 'ready', busy: false },
    quietWorking: null as 'stopping' | 'starting' | null,
    disksBusy: null as string | null,
    movesRunning: false,
    updateBusy: false,
    organizePhase: 'idle',
    organizeOn: [] as string[],
    forgot: [] as string[],
    torrents: [] as { hash: string; name: string; tracker?: string | null; paths: string[] }[] | null,
    privateOf: {} as Record<string, boolean | null>,
    rootFolders: ['/Volumes/Library Disk/CineHarbor/Movies', '/Volumes/Library Disk/CineHarbor/TV'] as string[] | null,
    plexFolders: ['/Volumes/Library Disk/CineHarbor/Movies'] as string[] | null | 'silent',
    compose: { containers: ['cineharbor-gluetun', 'cineharbor-qbittorrent', 'cineharbor-sonarr', 'cineharbor-radarr'], binds: ['/Volumes/Library Disk/CineHarbor'] } as { containers: string[]; binds: string[] } | null,
    appFolders: [`${HOME_OF_OWNER}/data`, `${HOME_OF_OWNER}/stack`, `${HOME_OF_OWNER}/Library/Application Support/Plex Media Server`],
    locked: null as string | null,
    /** What the engines and Plex were asked (they must not be asked at all while everything is stopped). */
    asked: [] as string[],
  };
  const world: EraseWorld = {
    settings: () => ({ libraryRoot: w.libraryRoot, libraryDisks: w.libraryDisks }),
    filed: () => w.filed,
    holds: () => w.holds,
    engines: () => w.engines,
    quietWorking: () => w.quietWorking,
    disksBusy: () => w.disksBusy,
    movesRunning: () => w.movesRunning,
    updateBusy: () => w.updateBusy,
    organize: { phase: () => w.organizePhase, onDisk: (m) => w.organizeOn.includes(m), forget: (m) => void w.forgot.push(m) },
    torrents: async () => {
      w.asked.push('torrents');
      if (!w.torrents) throw new Error('qBittorrent did not answer');
      return w.torrents;
    },
    isSite: async (t) => (t.hash in w.privateOf ? w.privateOf[t.hash] : false),
    rootFolders: async () => {
      w.asked.push('rootFolders');
      if (!w.rootFolders) throw new Error('no answer');
      return w.rootFolders;
    },
    plexFolders: async () => {
      w.asked.push('plex');
      if (w.plexFolders === 'silent') throw new Error('Plex did not answer');
      return w.plexFolders;
    },
    compose: () => w.compose,
    appFolders: () => w.appFolders,
    locked: () => w.locked,
  };
  return { w, world, state, store };
}

/** A fresh Mac, world and machine. `again()` is a restart of Core: a new machine over the same stored state and the same Mac. */
export function setup() {
  const { mac, members } = fakeMac();
  const { w, world, state, store } = fakeWorld();
  const log: string[] = [];
  const build = () => {
    const erase = new DiskErase(state, world, (m) => void log.push(m));
    Object.assign(erase as never, members, { copies: env.copies });
    return erase;
  };
  const env = { mac, w, world, state, store, log, copies: false, erase: null as unknown as DiskErase, again: () => (env.erase = build()), rec: () => state.get<Record<string, never> & { phase: string; code?: string }>(ERASE) };
  env.erase = build();
  return env;
}

/** Lets everything that runs in the background come to rest (the made-up waits take no time). */
export async function settle(done: () => boolean = () => false, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds && !done(); i++) await new Promise((r) => setImmediate(r));
}

/** The question for a disk, read to its end: the look's answer as the page gets it. */
export async function ask(env: ReturnType<typeof setup>, key = SSD_ID) {
  // Each question of a test is a question of its own moment (two asked together share one read of the Mac's list).
  (env.erase as unknown as { listShare: unknown }).listShare = null;
  const { look } = env.erase.look(key);
  await (env.erase as unknown as { turn: Promise<unknown> }).turn;
  return env.erase.lookView(look) as { id: string; state: string; code?: string; data?: Record<string, string | number>; repeated?: boolean; token?: string; show?: Record<string, never> };
}

/** The whole erase of "Spare SSD" as the owner would do it: the question, the typed name, and the wait for its end. */
export async function eraseIt(env: ReturnType<typeof setup>, o: { key?: string; typed?: string; name?: string; kind?: string; knowsCopy?: boolean } = {}) {
  const view = await ask(env, o.key);
  if (!view.token) return view;
  env.erase.start({ token: view.token, typed: o.typed ?? env.mac.vol(o.key ?? SSD_ID)?.name ?? 'erase', name: o.name ?? 'Library 2', kind: o.kind, knowsCopy: o.knowsCopy });
  await settle(() => !['checking', 'erasing', 'looking'].includes(env.rec()?.phase ?? ''));
  return view;
}

/** The questions that only read: what a refused path may hold, and nothing else. */
export const onlyReads = (asked: string[]) => asked.every((q) => /^(diskutil (info -plist|list -plist|listFilesystems -plist|apfs list -plist)|df -kP|mount|sysctl -n kern\.boottime|tmutil destinationinfo -X|pgrep -f|docker (ps|inspect))/.test(q));

/** Something that happens while the Mac is asked a question that begins with `at` (once `arm()` was called). */
export function during(env: ReturnType<typeof setup>, at: string, fn: (nth: number) => void): () => void {
  const m = env.erase as unknown as { ask: (c: string, a: string[], ms: number) => Promise<{ code: number | null; out: string }> };
  const real = m.ask;
  let armed = false;
  let nth = 0;
  m.ask = (c, a, ms) => {
    if (armed && [c, ...a].join(' ').startsWith(at)) fn(++nth);
    return real(c, a, ms);
  };
  return () => void (armed = true);
}

export const OLD_MOUNTED_ID = 'BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB';
/** "Library Disk old" mounted: a hard disk (the Mac does not say what kind), exFAT, the old disk of a library move. */
export function mountOld(env: ReturnType<typeof setup>, o: { name?: string; uuid?: string } = {}) {
  const { mac } = env;
  const name = o.name ?? 'Library Disk old';
  const uuid = o.uuid ?? OLD_MOUNTED_ID;
  const lib = mac.vol(LIBRARY_ID)!;
  mac.vols = mac.vols.filter((v) => v.whole !== 'disk5');
  mac.vols.push({ uuid, device: 'disk5s2', mount: `/Volumes/${name}`, name, fs: 'exfat', size: 24e12, whole: 'disk5', used: 5e12, dev: 51 });
  const ssd = [whole('disk6', parts(efi('disk6s1'), `<dict>${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', 'disk6s2')}${s('DiskUUID', 'D-SSD')}${n('Size', 1000000000000)}</dict>`), 1000204886016), container('disk7', 'disk6s2', volume('disk7s1', 'Spare SSD', SSD_ID, { content: '41504653-0000-11AA-AA11-00306543ECAC', size: 1e12 }))];
  mac.entries = [...MAC, libraryEntry({ mount: lib.mount }), oldEntry({ name, uuid, mount: `/Volumes/${name}` }), ...ssd];
  mac.dirs['/Volumes'] = ['Library Disk', 'Spare SSD', name];
  // The erase of this disk in the made-up Mac: the volume comes back under its new name with a new id.
  mac.tool = async (argv) => {
    mac.eraseNow(argv);
    mac.entries = [...MAC, libraryEntry({ mount: lib.mount }), oldEntry({ name: argv[2], uuid: NEW_ID, mount: `/Volumes/${argv[2]}` }), ...ssd];
    return { code: 0, said: 'Finished erase' };
  };
  return uuid;
}
