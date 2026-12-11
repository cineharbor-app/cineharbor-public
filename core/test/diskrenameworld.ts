// The disk rename's world for its tests: a real SQLite file (the sweep is the real one), a Mac with two library disks,
// the engines and their torrents, and the Plex sim. The clock is fake: a wait moves it on at once.
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { SettingsStore } from '../src/settings.ts';
import { DiskRename, renameAtStart, RENAME_KEY, type RenameParts, type RenameRecord, type Torrent } from '../src/system/diskrename.ts';
import { dropFolders } from '../src/plex/dropfolders.ts';
import { namesTaken } from '../src/system/disks.ts';
import { folders, plexSim, simSide, type PlexSim } from './renamefakes.ts';

export interface MacDisk {
  uuid: string;
  mount: string;
  fs: string;
  away?: boolean;
  files: string[];
}

export function world(o: { which?: 'main' | 'second'; plex?: boolean; fsType?: string } = {}) {
  const { dataDir, stackDir } = folders();
  const db = openDb(path.join(dataDir, 'c.db'));
  const state = new StateStore(db);
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: '/Volumes/Main/CineHarbor', libraryDisks: [{ slug: 'second', name: 'Second', root: '/Volumes/Second/CineHarbor' }], setupComplete: true } as never);
  fs.writeFileSync(path.join(stackDir, 'library-disk.json'), JSON.stringify({ root: '/Volumes/Main/CineHarbor', uuid: 'U-MAIN' }));
  fs.writeFileSync(path.join(stackDir, 'extra-disks.json'), JSON.stringify({ '/Volumes/Second/CineHarbor': 'U-2' }));
  state.set('stack.diskLooks', { '/Volumes/Main/CineHarbor': { dev: 1 }, '/Volumes/Second/CineHarbor': { dev: 2 } });
  db.prepare("INSERT INTO organize_items (kind, path, size, subtitles, action) VALUES ('movie', ?, 1, '[]', 'import')").run('/Volumes/Main/CineHarbor/.downloads/x.mkv');
  const mac = {
    disks: [
      { uuid: 'U-MAIN', mount: '/Volumes/Main', fs: o.fsType ?? 'apfs', files: ['/CineHarbor/Movies/Alpha (2001)/alpha.mkv', '/CineHarbor/Movies/Beta (2002)/beta.mkv', '/CineHarbor/TV/Show/Season 01/s01e01.mkv', '/CineHarbor/TV/Show/Season 01/s01e02.mkv'] },
      { uuid: 'U-2', mount: '/Volumes/Second', fs: 'apfs', files: ['/CineHarbor/Movies/Gamma (2003)/gamma.mkv'] },
    ] as MacDisk[],
    /** Other names the Mac lists (a disk in a drawer). */
    otherNames: [] as { name: string; uuid: string }[],
    renameMode: 'ok' as 'ok' | 'numbered' | 'refuse' | 'error_but_made' | 'away' | 'throws',
    renames: [] as string[],
    folders: new Set<string>(),
    listFails: false,
  };
  const byId = (id: string) => mac.disks.find((d) => d.uuid === id || d.mount === id);
  const exists = (f: string) => mac.disks.some((d) => !d.away && d.files.some((x) => d.mount + x === f));
  const sim = plexSim({ exists, folderExists: (dir) => mac.disks.some((d) => !d.away && d.files.some((x) => (d.mount + x).startsWith(`${dir}/`))) });
  sim.sections = [
    { key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies'] },
    { key: '2', title: 'Shows', type: 'show', agent: 'tv.plex.agents.series', locations: ['/Volumes/Main/CineHarbor/TV'] },
  ];
  sim.items = [
    { ratingKey: '11', type: 'movie', section: '1', guid: 'plex://movie/a', addedAt: 1000, viewCount: 2, lastViewedAt: 5000, viewOffset: 0, Media: [{ id: 101, Part: [{ id: 1001, file: '/Volumes/Main/CineHarbor/Movies/Alpha (2001)/alpha.mkv', Stream: [{ id: 5, streamType: 2, selected: true }, { id: 6, streamType: 3, selected: true }] }] }] },
    { ratingKey: '12', type: 'movie', section: '1', guid: 'plex://movie/b', addedAt: 1100, Media: [{ id: 102, Part: [{ id: 1002, file: '/Volumes/Main/CineHarbor/Movies/Beta (2002)/beta.mkv' }] }] },
    { ratingKey: '13', type: 'movie', section: '1', guid: 'plex://movie/g', addedAt: 900, Media: [{ id: 103, Part: [{ id: 1003, file: '/Volumes/Second/CineHarbor/Movies/Gamma (2003)/gamma.mkv' }] }] },
    { ratingKey: '21', type: 'episode', section: '2', guid: 'plex://episode/1', addedAt: 1200, viewOffset: 60000, lastViewedAt: 6000, grandparentRatingKey: '30', parentRatingKey: '31', Media: [{ id: 201, Part: [{ id: 2001, file: '/Volumes/Main/CineHarbor/TV/Show/Season 01/s01e01.mkv' }] }] },
    { ratingKey: '22', type: 'episode', section: '2', guid: 'plex://episode/2', addedAt: 1300, grandparentRatingKey: '30', parentRatingKey: '31', Media: [{ id: 202, Part: [{ id: 2002, file: '/Volumes/Main/CineHarbor/TV/Show/Season 01/s01e02.mkv' }] }] },
  ];
  sim.parents = [
    { ratingKey: '30', section: '2', type: 2, addedAt: 1200, leafCount: 2, viewedLeafCount: 0 },
    { ratingKey: '31', section: '2', type: 3, addedAt: 1200, leafCount: 2, viewedLeafCount: 0 },
  ];
  const clock = { t: 1_800_000_000_000 };
  const holds: string[] = [];
  const log: string[] = [];
  const told: string[] = [];
  const torrents: Torrent[] = [
    { hash: 'h1', state: 'uploading', save_path: '/data/.downloads', content_path: '/data/.downloads/a' },
    { hash: 'h2', state: 'pausedUP', save_path: '/data/.downloads', content_path: '/data/.downloads/b' },
    { hash: 'h3', state: 'missingFiles', save_path: '/data/.downloads', content_path: '/data/.downloads/c' },
  ];
  const w = {
    db,
    state,
    settings,
    dataDir,
    stackDir,
    mac,
    sim,
    clock,
    holds,
    log,
    told,
    torrents,
    exits: 0,
    viewing: false,
    importing: false as boolean | null,
    containersAnswer: true,
    containersRunAnyway: false,
    enginesError: null as string | null,
    plexLinkNow: '/Volumes/Main/CineHarbor' as string | null,
    rechecked: [] as string[],
    started: [] as string[],
    onTrial: false,
    movesBusy: false,
    plexOn: o.plex !== false,
    parts: null as unknown as RenameParts,
    m: null as unknown as DiskRename,
    rec: () => state.get<RenameRecord>(RENAME_KEY),
  };
  w.parts = {
    state,
    settings,
    db,
    dataDir,
    stackDir,
    remembered: () => {
      const main = JSON.parse(fs.readFileSync(path.join(stackDir, 'library-disk.json'), 'utf8')) as { root: string; uuid: string };
      const extra = JSON.parse(fs.readFileSync(path.join(stackDir, 'extra-disks.json'), 'utf8')) as Record<string, string>;
      return [main, ...Object.entries(extra).map(([root, uuid]) => ({ root, uuid }))];
    },
    facts: async (id) => {
      const d = byId(id);
      return d && !d.away ? { mountPoint: d.mount, uuid: d.uuid, name: d.mount.slice(9), fsType: d.fs } : { mountPoint: null, uuid: d && !d.away ? d.uuid : null, name: null, fsType: null };
    },
    renameVolume: async (uuid, name) => {
      mac.renames.push(`${uuid} -> ${name}`);
      const d = byId(uuid)!;
      if (mac.renameMode === 'ok' || mac.renameMode === 'error_but_made') d.mount = `/Volumes/${name}`;
      if (mac.renameMode === 'numbered') d.mount = `/Volumes/${name} 1`;
      if (mac.renameMode === 'away') d.away = true;
      if (mac.renameMode === 'error_but_made' || mac.renameMode === 'throws') throw new Error('diskutil: Error renaming');
    },
    diskList: async () => (mac.listFails ? null : [...mac.disks.map((d) => ({ name: d.mount.slice(9), uuid: d.uuid, mountPoint: d.away ? null : d.mount })), ...mac.otherNames.map((n) => ({ name: n.name, uuid: n.uuid, mountPoint: null }))] as never),
    // As Core wires it (server.ts): a list that leaves out a mounted external disk names no free name.
    namesTaken: async (listed) => namesTaken(listed, mac.disks.filter((d) => !d.away).map((d) => ({ mountPoint: d.mount, external: true }))),
    mounted: (p) => mac.disks.some((d) => !d.away && (p === d.mount || p.startsWith(`${d.mount}/`))),
    isFolder: (p) => mac.folders.has(p),
    fileExists: exists,
    hold: async (r) => void holds.push(r),
    release: async (r) => void holds.splice(0, holds.length, ...holds.filter((h) => h !== r)),
    holds: () => [...holds],
    engines: async () => ({ phase: holds.length ? 'idle' : w.enginesError ? 'error' : 'ready', error: w.enginesError }),
    containers: async () => (w.containersAnswer ? ['qbittorrent', 'sonarr', 'radarr', 'bazarr', 'prowlarr'].map((service) => ({ service, state: holds.length && !w.containersRunAnyway ? 'exited' : 'running' })) : null),
    torrents: async () => (holds.length ? null : torrents.map((t) => ({ ...t }))),
    recheck: async (h) => void w.rechecked.push(...h),
    startTorrents: async (h) => void w.started.push(...h),
    importing: async () => w.importing,
    viewing: () => w.viewing,
    organizeBusy: () => false,
    movesBusy: () => w.movesBusy,
    eraseBusy: () => null,
    updating: () => false,
    onTrial: () => w.onTrial,
    plex: () => (w.plexOn ? (simSide(sim) as never) : null),
    plexLink: async () => w.plexLinkNow,
    plexRelink: async () => void (w.plexLinkNow = settings.get().libraryRoot ?? null),
    dropFolders: (pick) => dropFolders(simSide(sim), pick),
    exit: () => void w.exits++,
    notify: (t) => void told.push(t.en),
    log: (m) => void log.push(m),
    // The tests drive the machine itself; Core keeps it closed until the version that opens it (`RENAME_OPEN`).
    open: () => true,
    now: () => clock.t,
    sleep: async (ms) => void (clock.t += ms),
  };
  w.m = new DiskRename(w.parts);
  return w;
}
export type World = ReturnType<typeof world>;

/** A restart of Core: the sweep before anything (renameAtStart), then a new machine resumed. */
export async function restartCore(w: World) {
  await renameAtStart(w.db, { stackDir: w.stackDir, dataDir: w.dataDir, facts: w.parts.facts });
  w.m = new DiskRename(w.parts);
  w.m.resume();
  await w.m.kick();
}

/** Runs the rename on: Core's own exits answered by a restart, a minute tick every turn. Ends at a final phase. */
export async function runOn(w: World, max = 60): Promise<RenameRecord> {
  let exits = w.exits;
  for (let i = 0; i < max; i++) {
    await w.m.kick();
    // Core exited for a sweep (in this turn or inside the last restart's own drive): the next Core starts.
    while (w.exits > exits || w.rec()?.sweepDue) {
      exits = w.exits;
      await restartCore(w);
    }
    const r = w.rec()!;
    if (['done', 'undone', 'failed'].includes(r.phase) && r.torrentsChecked !== false) return r;
    w.clock.t += 60_000;
    await w.m.tick();
  }
  return w.rec()!;
}
