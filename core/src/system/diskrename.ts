/**
 * Renaming a library disk from the app (the owner, Nov 25: after the whole-disk move the new disk carries the old disk's
 * name, so that every path stayed the same; he wants to give it another name). A rename in Finder breaks every path:
 * the engines' binds, Core's records, Plex's folders. This is the safe way. Design: docs/STATE-MACHINES.md, "Disk rename".
 *
 * In short: the refusals, then the intent saved (`stopping`); Plex's "scan by itself" and "empty the trash" switched off
 * and everything Plex has on the disk written down; the torrents written down; the engines held and proven stopped; the
 * disk renamed by its volume id (`renaming`) and read back from the disk itself; Core exits (`restarting`) and the NEXT
 * Core moves every stored path before any module reads one (`renameAtStart`, in index.ts); the engines start with the
 * new binds (`starting`); Plex gets the new folder beside the old, one movie and one episode first (`plex_try`), then all
 * (`plex_scan`), every title checked; only then the old folder goes (`plex_old`) and Plex's settings are given back.
 *
 * Any failure before `done` turns to the way back (`undoing`), step by step, each step saved before it is made and a
 * no-op when already true. A disk that is away is a wait, never a failure. `failed` is only for what the owner must
 * change (a folder left on the Mac, another disk with the old name): the engines are given back as soon as the disk and
 * the stored paths agree, and "Try again" goes on from the step it stopped at.
 *
 * Nothing here changes migrate.ts or moveall.ts: the library move is only read (its phase, duties, `oldNotRenamed`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from '../db.ts';
import { emptyKept, mapIdentityFiles, mapPath, PathCollision, rewritePaths } from './renamepaths.ts';
import { nameRefusal, nfc, sameName } from './renamename.ts';
import { oldDiskNames } from './migrate.ts';
import { plistText, sameVolumeId, type ListedVolume } from './disks.ts';
import { diskDownloads, diskOfContainerPath } from '../notify/imports.ts';
import { addBeside, backCheck, checkAll, listItems, partOutcome, putBackOld, readItem, recentHolds, RENAME_PREFS, scansNow, sectionsOn, takeSnapshot, under, watchKept, type NotSame, type PartOutcome, type RenamePlex, type Snapshot } from '../plex/renameplex.ts';

const run = promisify(execFile);

export const RENAME_KEY = 'disks.rename';
/**
 * The design's order of the build (section 10): the version with the report's counts of stored paths and Plex's four
 * settings went out first (0.9.300), and the lead read them on the owner's data (Nov 26: every stored path begins with
 * a disk's root, none only contains it; Plex finds every one of its files on the disk) before the button could be
 * tapped. Set back to false, a tap is refused (`not_open_yet`), the row shows no button and the Mac is not asked for ids.
 */
export const RENAME_OPEN = true;
export const HOLD = 'disk_rename';
/** Hold reasons this version knows (State now marks any other: an older version that rolled back left it). */
export const KNOWN_HOLDS = [/^stop_everything$/, /^library_switch$/, /^disk_disconnected:/, /^disk_rename$/];

export type RenamePhase = 'idle' | 'stopping' | 'renaming' | 'restarting' | 'starting' | 'plex_try' | 'plex_scan' | 'plex_old' | 'done' | 'undoing' | 'undone' | 'failed';
export type UndoStep = 'plex_restore' | 'hold' | 'rename' | 'paths' | 'start' | 'plex_back' | 'plex_drop_new' | 'prefs';
const UNDO_ORDER: UndoStep[] = ['plex_restore', 'hold', 'rename', 'paths', 'start', 'plex_back', 'plex_drop_new', 'prefs'];

export interface RenameRecord {
  phase: RenamePhase;
  id: string;
  which: string;
  uuid: string;
  fsType: 'apfs' | 'hfs';
  fromName: string;
  toName: string;
  fromMount: string;
  toMount: string;
  at: number;
  phaseAt: number;
  plexPrefs?: Record<string, string>;
  plexPrefsPending?: boolean;
  /** Plex was connected at the tap: the Plex part runs. */
  plex?: boolean;
  engineHold?: boolean;
  heldAt?: number;
  torrentsChecked?: boolean;
  /** The torrent check after the start: when it began, and the last count read. */
  tcheck?: { since: number; count?: number; countAt?: number; back?: boolean };
  renameSent?: boolean;
  resent?: boolean;
  sweepDue?: 'forward' | 'back';
  exitedAt?: number;
  waitDisk?: { since: number; step: 'renaming' | 'rename' };
  plexAdded?: string[];
  plexOldDropped?: string[];
  tries?: { key: string; kind: 'movie' | 'episode'; outcome?: PartOutcome }[];
  scanAsked?: boolean;
  /** Titles not found yet in the whole scan: their folders were asked again, and the next look is not before this. */
  scanNextAt?: number;
  /**
   * The whole scan: `pct` is Plex's own progress while it scans; `done` counts the titles kept, and is known only once
   * the titles were checked after a scan (`checked`). Before that `done` is 0 and means nothing (the card said
   * "0 of 4471 (87%)" for a whole scan, Nov 26).
   */
  scanned?: { done: number; total: number; pct?: number | null; at: number; checked?: boolean };
  /** The way back's scan of the old folders: when it was asked ("Keep waiting" sets it again). */
  backScanAt?: number;
  /** The way back: the next look at the old folders is not before this (titles not found under the old name yet). */
  backNextAt?: number;
  /** The way back: how many titles Plex did not list under the old name at the last look (for the question's words). */
  backMissing?: number;
  /** The owner's "Finish without them" on the way back: the new folders go without waiting for the rest. */
  backWithout?: boolean;
  /** Since when the whole scan has been waited for (the six hours count from here; "Keep waiting" sets it again). */
  scanFrom?: number;
  newSince?: number;
  /** The whole scan's titles not found by their own part (the first 100, keys only), and how many in all. */
  notSame?: NotSame[];
  notSameN?: number;
  /** Titles kept by a new part beside the old: their old parts go with Plex's trash emptying, asked at the end. */
  newPartsKept?: number;
  plexOldRemoved?: string[];
  undoStep?: UndoStep;
  why?: string;
  /** For `refused_later`: the refusal that became true while getting ready. */
  refusal?: string;
  blockedBy?: string;
  recovering?: string[];
  torrentsNotRecovered?: string[];
  warning?: string[];
  askedAt?: number;
  /** Telegram: when each kind of message was last sent (daily repeats). */
  told?: Record<string, number>;
  error?: string;
  endedAt?: number;
}

const BUSY_NOT: RenamePhase[] = ['idle', 'done', 'undone'];
/** A rename on its way, `failed` included: every gate (G1-G7) refuses while this is true. */
export function renameBusy(state: { get: <T>(k: string) => T | null }): boolean {
  const r = state.get<RenameRecord>(RENAME_KEY);
  return !!r && !BUSY_NOT.includes(r.phase);
}
/** Core's own torrent cleaners do nothing while the rename's torrent check has not passed (G6). */
export function torrentsUnchecked(state: { get: <T>(k: string) => T | null }): boolean {
  return state.get<RenameRecord>(RENAME_KEY)?.torrentsChecked === false;
}
/** An update's install waits in the short steps (its restart would start a version on trial in the middle). */
export function renameHoldsInstall(state: { get: <T>(k: string) => T | null }): boolean {
  const r = state.get<RenameRecord>(RENAME_KEY);
  if (!r) return false;
  if (['stopping', 'renaming', 'restarting', 'starting'].includes(r.phase)) return true;
  return r.phase === 'undoing' && UNDO_ORDER.indexOf(r.undoStep ?? 'plex_restore') < UNDO_ORDER.indexOf('plex_back');
}

/** A torrent's state as a class: only a healthy one before the tap is judged after the start. */
export type TorrentClass = 'seeding' | 'stopped' | 'downloading' | 'broken' | 'checking' | 'other';
export function torrentClass(state: string): TorrentClass {
  if (['uploading', 'stalledUP', 'queuedUP', 'forcedUP'].includes(state)) return 'seeding';
  if (['stoppedUP', 'stoppedDL', 'pausedUP', 'pausedDL'].includes(state)) return 'stopped';
  if (['downloading', 'stalledDL', 'queuedDL', 'forcedDL', 'metaDL', 'forcedMetaDL'].includes(state)) return 'downloading';
  if (['missingFiles', 'error'].includes(state)) return 'broken';
  if (['checkingUP', 'checkingDL', 'checkingResumeData', 'moving'].includes(state)) return 'checking';
  return 'other';
}
const HEALTHY: TorrentClass[] = ['seeding', 'stopped', 'downloading'];

export interface Torrent {
  hash: string;
  state: string;
  save_path?: string;
  content_path?: string;
}

/**
 * Whether the engines' queues are putting files into the library right now (the rename's "imports running" gate).
 * Only "importing" is: "importPending" waits for the engine's next look and writes nothing yet, and with hundreds of
 * downloads one is nearly always waiting, which refused every tap (the owner's sixth refusal, Nov 26). The engines are
 * stopped for the rename, so one that starts its import later does it after the restart, under the same /data.
 */
export function importsNow(records: { trackedDownloadState?: string }[]): boolean {
  return records.some((r) => r.trackedDownloadState === 'importing');
}

/** What `diskutil info -plist <id>` says of a volume (nulls when it says none). */
export interface VolumeFacts {
  mountPoint: string | null;
  uuid: string | null;
  name: string | null;
  fsType: string | null;
}
export function volumeFactsOf(out: string): VolumeFacts {
  const key = (k: string) => {
    const v = new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`).exec(out)?.[1];
    return v == null ? null : plistText(v);
  };
  return { mountPoint: key('MountPoint') || null, uuid: key('VolumeUUID'), name: key('VolumeName') || null, fsType: (key('FilesystemType') || key('FilesystemName') || '').toLowerCase() || null };
}
/** The volume by its id (or its mount), asked of the Mac; never throws (nothing known: all nulls). */
export async function volumeFacts(id: string): Promise<VolumeFacts> {
  const out = await run('diskutil', ['info', '-plist', id], { timeout: 30_000 }).then((r) => r.stdout, () => '');
  return volumeFactsOf(out);
}
/** The rename itself, by the volume's id, the name as one argument (no shell, no quoting). Whatever it answers, the disk is read back. */
export async function diskutilRename(uuid: string, name: string): Promise<void> {
  await run('diskutil', ['rename', uuid, nfc(name)], { timeout: 25_000 });
}

/** The Mac, the engines, Plex and the rest of Core, as the rename sees them (tests hand in fakes). */
export interface RenameParts {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  settings: { get: () => { libraryRoot?: string | null; libraryDisks?: { slug: string; name: string; root: string }[] } };
  db: DatabaseSync;
  dataDir: string;
  stackDir: string;
  /** The volume ids on file per library root (StackManager.rememberedDisks). */
  remembered: () => { root: string; uuid: string }[];
  facts: (id: string) => Promise<VolumeFacts>;
  renameVolume: (uuid: string, name: string) => Promise<void>;
  /** The Mac's list of disks (null: not read), and the mounted ones (for `namesTaken`). */
  diskList: () => Promise<ListedVolume[] | null>;
  namesTaken: (listed: ListedVolume[] | null) => Promise<string[] | null>;
  mounted: (p: string) => boolean;
  isFolder: (p: string) => boolean;
  fileExists: (p: string) => boolean;
  hold: (reason: string) => Promise<void>;
  release: (reason: string) => Promise<void>;
  holds: () => string[];
  /** The engines' phase now ('ready' …) and why a start refuses a disk, if it does (`library_disk_*`). */
  engines: () => Promise<{ phase: string; error?: string | null }>;
  /** Docker's list of containers read fresh (null: docker did not answer). */
  containers: () => Promise<{ service: string; state: string }[] | null>;
  torrents: () => Promise<Torrent[] | null>;
  /** Answers what the start gate held (docs 6.25), when it says. */
  recheck: (hashes: string[]) => Promise<{ held?: { hash: string }[] } | void>;
  startTorrents: (hashes: string[]) => Promise<void>;
  /** Sonarr/Radarr importing or about to (null: an engine did not answer). */
  importing: () => Promise<boolean | null>;
  viewing: () => boolean;
  organizeBusy: () => boolean;
  /** Item moves between disks, a move-all, waiting moves. */
  movesBusy: () => boolean;
  /** An erase on its way (`erase_running`), or never seen to end (`erase_pending`). */
  eraseBusy: () => 'erase_running' | 'erase_pending' | null;
  updating: () => boolean;
  /** The version that runs is still on trial (`app/pending`). */
  onTrial: () => boolean;
  plex: () => RenamePlex | null;
  /** The engines' Plex link (`mapTo` of their Plex notification), and sending it again. */
  plexLink: () => Promise<string | null>;
  plexRelink: () => Promise<void>;
  /** Takes folders out of Plex (dropfolders.ts), as the rename's own caller. */
  dropFolders: (pick: (folder: string) => boolean) => Promise<{ outcome: string; removed: string[]; left: { folder: string; why: string }[] }>;
  /** Core's own exit, the one an update uses (shutdown.ts): the next Core sweeps the paths before anything reads them. */
  exit: () => void;
  notify: (t: { en: string; he: string }) => void;
  log: (m: string) => void;
  /** Whether a tap may start a rename (default `RENAME_OPEN`; the tests open it). */
  open?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Every wait has its limit (rule 7). */
const LIMITS = {
  snapshot: 3 * 60_000,
  hold: 5 * 60_000,
  proveStopped: 2 * 60_000,
  readBack: 15_000,
  engines: 10 * 60_000,
  torrentVerdict: 10 * 60_000,
  recover: 30 * 60_000,
  tryAll: 20 * 60_000,
  oneScan: 10 * 60_000,
  scan: 6 * 3_600_000,
  /** Between two looks at titles not found yet (each look reads every library of the disk). */
  scanPause: 30 * 60_000,
  plexOld: 5 * 60_000,
  stuck: 30 * 60_000,
};

const within = <T>(p: Promise<T>, ms: number, what = 'timeout'): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]).finally(() => clearTimeout(timer));
};
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const mountOf = (root: string) => /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? null;
/** Containers that bind the disk: the main one is bound into qBittorrent too. */
const bindsOf = (which: string) => (which === 'main' ? ['qbittorrent', 'sonarr', 'radarr', 'bazarr'] : ['sonarr', 'radarr', 'bazarr']);

class TurnBack extends Error {
  constructor(public why: string, public extra: Partial<RenameRecord> = {}) {
    super(why);
  }
}
class Blocked extends Error {
  constructor(public blockedBy: string) {
    super(blockedBy);
  }
}
/** The step waits (a disk away, an answer to come): the drive stops here and the minute tick carries on. */
class Wait extends Error {}

/** A library disk (not Main) whose downloads are not off (docs 6.25). */
const downloadsNotOff = (st: { libraryDisks?: { slug: string; downloads?: string }[] }, slug: string) => slug !== 'main' && (st.libraryDisks?.find((d) => d.slug === slug)?.downloads ?? 'off') !== 'off';

export class DiskRename {
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  /** The request in flight (one at a time with the saved phase: rule 4). */
  private requesting = false;
  private driving: Promise<void> | null = null;
  limits = { ...LIMITS };

  constructor(private p: RenameParts) {
    this.now = p.now ?? Date.now;
    this.sleep = p.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Whether a tap may start a rename in this version (see `RENAME_OPEN`). */
  opened(): boolean {
    return (this.p.open ?? (() => RENAME_OPEN))();
  }

  get(): RenameRecord | null {
    return this.p.state.get<RenameRecord>(RENAME_KEY);
  }
  private save(patch: Partial<RenameRecord>): RenameRecord {
    const cur = this.get();
    if (!cur) throw new Error('no_rename');
    const next = { ...cur, ...patch };
    if (patch.phase && patch.phase !== cur.phase) next.phaseAt = this.now();
    this.p.state.set(RENAME_KEY, next);
    return next;
  }
  private runDir(r: RenameRecord) {
    return path.join(this.p.dataDir, 'rename', r.id);
  }
  private writeFile(r: RenameRecord, name: string, v: unknown) {
    fs.mkdirSync(this.runDir(r), { recursive: true });
    const f = path.join(this.runDir(r), name);
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(v));
    fs.renameSync(`${f}.tmp`, f);
  }
  private readFile<T>(r: RenameRecord, name: string): T | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.runDir(r), name), 'utf8')) as T;
    } catch {
      return null;
    }
  }

  /** The library disk a slug names: its root, mount and name in the settings. */
  private diskOf(slug: string): { root: string; mount: string; name: string } | null {
    const st = this.p.settings.get();
    const root = slug === 'main' ? st.libraryRoot : st.libraryDisks?.find((d) => d.slug === slug)?.root;
    const mount = root ? mountOf(root) : null;
    return root && mount ? { root, mount, name: mount.slice('/Volumes/'.length) } : null;
  }

  // ------------------------------------------------------------------------------------------------------------------
  // The refusals (section 3 of the design). Each says why and what to do on the screen.

  /** The ones read from what is stored and from memory (asked at the tap, and the starred ones again before the stop). */
  private storedRefusal(): string | null {
    if (renameBusy(this.p.state)) return 'rename_running';
    const mig = this.p.state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean; pausedDownloads?: boolean; oldNotRenamed?: boolean }>('migrate');
    if (mig && (['copying', 'paused', 'copied', 'switching', 'error'].includes(mig.phase ?? '') || mig.engineHold || mig.plexStopped || mig.pausedDownloads)) return 'library_move_running';
    if (mig?.oldNotRenamed) return 'old_disk_same_name';
    return this.laterRefusal();
  }
  /** The starred refusals of the design: asked again in `stopping`, right before the engines stop. */
  private laterRefusal(): string | null {
    if (this.p.movesBusy()) return 'move_running';
    const erase = this.p.eraseBusy();
    if (erase) return erase;
    if (this.p.state.get('disks.disconnected') || this.p.holds().some((h) => h.startsWith('disk_disconnected'))) return 'disk_disconnected';
    const quiet = this.p.state.get<{ phase?: string }>('quiet.all')?.phase;
    if (quiet && quiet !== 'idle') return 'stop_everything_on';
    if (this.p.viewing()) return 'viewing_now';
    if (this.p.organizeBusy()) return 'organize_running';
    if (this.p.updating()) return 'update_installing';
    if (this.p.onTrial()) return 'version_on_trial';
    return null;
  }

  /**
   * The owner's tap. Answers at once (rule 8): a refusal, or the record saved as `stopping` with the work going on in
   * the background. `uuid`: the volume id the row showed (another disk at that mount by now: `not_that_disk`).
   */
  async request(slug: string, rawTo: string, uuid: string): Promise<{ ok: true; rename: RenameRecord } | { ok: false; error: string; rule?: string }> {
    if (!this.opened()) return { ok: false, error: 'not_open_yet' };
    if (this.requesting) return { ok: false, error: 'rename_running' };
    this.requesting = true;
    try {
      return await this.requestNow(slug, rawTo, uuid);
    } finally {
      this.requesting = false;
    }
  }

  private async requestNow(slug: string, rawTo: string, uuid: string): Promise<{ ok: true; rename: RenameRecord } | { ok: false; error: string }> {
    const no = (error: string) => ({ ok: false as const, error });
    const to = nfc(String(rawTo ?? ''));
    const first = this.storedRefusal();
    if (first) return no(first);
    const disk = this.diskOf(slug);
    if (!disk) return no('not_a_library_disk');
    const st = this.p.settings.get();
    // A disk whose downloads are not off is mounted in the download program by its name on the Mac: a new name changes
    // that bind's source under every torrent there (docs 6.25). Refused until its downloads are off.
    if (downloadsNotOff(st, slug)) return no('disk_downloads_on');
    const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)].filter((r): r is string => !!r);
    if (roots.some((r) => !this.p.mounted(r))) return no('disk_away');
    for (const dir of [this.p.dataDir, this.p.stackDir]) if (under(path.resolve(dir), disk.mount)) return no('core_data_on_disk');
    if (this.p.holds().length) return no('engines_not_ready');
    // The name's own rules first (no disk is asked for a name that cannot be).
    const own = nameRefusal(to, { present: disk.name, taken: [] });
    if (own) return no(own);
    // Asked at the tap, 10 s at most (a sleeping disk); a read that fails or does not answer is "not known", a refusal.
    const facts = await within(this.p.facts(disk.mount), 10_000).catch(() => null);
    if (!facts?.uuid || facts.mountPoint !== disk.mount) return no('disk_unknown');
    // A row whose id was not read when the card was drawn (a sleeping disk) names no id: the disk is then the one at
    // the row's mount, and the id on file just below still has to be its own (rule 5: known by its volume id).
    if (uuid && !sameVolumeId(facts.uuid, uuid)) return no('not_that_disk');
    const onFile = this.p.remembered().find((x) => x.root === disk.root)?.uuid;
    if (!sameVolumeId(onFile, facts.uuid)) return no('disk_unknown');
    if (facts.fsType !== 'apfs' && facts.fsType !== 'hfs') return no('format_not_supported');
    const listed = await this.p.diskList();
    const taken = await this.p.namesTaken(listed);
    const mig = this.p.state.get<{ phase?: string; sourceName?: string; targetName?: string }>('migrate');
    // A finished move gave its target the old disk's name, so the target's name of the copy belongs to no disk any
    // more (a disk that still bears it is in `taken`); the old disk's names stay known (one is on the disk set aside).
    const moveNames = mig?.phase === 'done' ? [mig.sourceName] : [mig?.sourceName, mig?.targetName];
    const known = [
      ...(st.libraryDisks ?? []).map((d) => d.name),
      ...roots.map((r) => mountOf(r)!.slice('/Volumes/'.length)),
      ...moveNames.filter((n): n is string => !!n).flatMap((n) => [n, ...oldDiskNames(n)]),
    ].filter((n) => !sameName(n, disk.name));
    const named = nameRefusal(to, { present: disk.name, taken: taken?.filter((n) => !sameName(n, disk.name)) ?? null, known });
    if (named === 'name_taken') {
      // Said which list holds the name, so a refusal can be read from the report (the owner's "Shelf1", Nov 26).
      const byDisk = (taken ?? []).some((n) => sameName(n, to));
      const byLib = (st.libraryDisks ?? []).some((d) => sameName(d.name, to)) || roots.some((r) => sameName(mountOf(r)!.slice('/Volumes/'.length), to));
      const byMove = moveNames.filter((n): n is string => !!n).some((n) => [n, ...oldDiskNames(n)].some((x) => sameName(x, to)));
      this.p.log(`Disk rename refused: the name is ${byDisk ? 'borne by a disk the Mac lists' : byLib ? 'a library disk\'s name in the settings' : byMove ? 'a name of the library move' : 'known for another reason'}`);
    }
    if (named) return no(named);
    const toMount = `/Volumes/${to}`;
    if (this.p.isFolder(toMount)) return no('name_folder_left');
    // The sweep's dry run: a stored value or key already under the new mount (a disk that once bore the name) refuses.
    try {
      const dry = rewritePaths(this.p.db, disk.mount, toMount, { dryRun: true });
      if (dry.alreadyThere > 0) {
        // Said where, so a refusal by a stored value (not by a disk) can be told apart in the report.
        this.p.log(`Disk rename refused: ${dry.alreadyThere} stored value(s) already under the new name, in ${(dry.alreadyWhere ?? []).join(', ')}`);
        return no('name_taken');
      }
    } catch (err) {
      if (err instanceof PathCollision) {
        this.p.log(`Disk rename refused: a stored value would become one that is already there, in ${err.where}`);
        return no('name_taken');
      }
      throw err;
    }
    // The engines: ready, every download under /data or under the /disks/<slug> of a disk that takes downloads (docs 6.25:
    // the paths inside the containers do not change with a disk's name on the Mac), none checking or moving, nothing
    // importing.
    const eng = await this.p.engines().catch(() => null);
    if (eng?.phase !== 'ready') return no('engines_not_ready');
    const torrents = await this.p.torrents().catch(() => null);
    if (!torrents) return no('engines_not_ready');
    // A download with no file list yet (a magnet nobody shares) has an empty content path: its save path alone says where
    // it is (the owner's fifth refusal, Nov 26). Each one refused is said in the log by its state and folder, never by name.
    const onKnownDisk = (p: unknown) => {
      const disk = diskOfContainerPath(String(p ?? ''));
      return disk === 'main' ? String(p).startsWith('/data/') : !!disk && diskDownloads(disk) !== 'off';
    };
    const elsewhere = torrents.filter((t) => !onKnownDisk(t.save_path) || (t.content_path != null && t.content_path !== '' && !onKnownDisk(t.content_path)));
    if (elsewhere.length) {
      const say = elsewhere.slice(0, 5).map((t) => `${t.state}: ${String(t.save_path ?? '?').split('/').slice(0, 3).join('/')} / ${String(t.content_path ?? '?').split('/').slice(0, 3).join('/')}`);
      this.p.log(`Disk rename refused: ${elsewhere.length} download(s) not under /data (state: save folder / content folder): ${say.join('; ')}`);
      return no('engines_paths_unknown');
    }
    if (torrents.some((t) => torrentClass(t.state) === 'checking')) return no('imports_running');
    const imp = await this.p.importing().catch(() => null);
    if (imp === null) return no('engines_not_ready');
    if (imp) return no('imports_running');
    // Plex: its four settings known, no music or photos on the disk, no scan of this disk now.
    const plex = this.p.plex();
    if (plex) {
      const prefs = await within(plex.prefs(), 20_000).catch(() => null);
      if (!prefs) return no('plex_no_answer');
      if (RENAME_PREFS.some((k) => !(k in prefs))) return no('plex_settings_unknown');
      const sections = await within(plex.sections(), 20_000).catch(() => null);
      if (!sections) return no('plex_no_answer');
      if (sectionsOn(sections, disk.mount).otherKind) return no('plex_library_kind');
      const scans = await scansNow(plex).catch(() => null);
      if (!scans) return no('plex_no_answer');
      if (scans.any) return no('plex_scanning');
    }
    // Asked again after every wait above (rule 3), in the same step as the save.
    const again = this.storedRefusal();
    if (again) return no(again);
    if (downloadsNotOff(this.p.settings.get(), slug)) return no('disk_downloads_on');
    if (this.p.holds().length) return no('engines_not_ready');
    const now = this.now();
    const rec: RenameRecord = {
      phase: 'stopping',
      id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      which: slug,
      uuid: facts.uuid,
      fsType: facts.fsType,
      fromName: disk.name,
      toName: to,
      fromMount: disk.mount,
      toMount,
      at: now,
      phaseAt: now,
      plex: !!plex,
    };
    this.p.state.set(RENAME_KEY, rec);
    this.p.log(`Disk rename: asked (disk ${slug}); getting ready`);
    this.kick();
    return { ok: true, rename: rec };
  }

  // ------------------------------------------------------------------------------------------------------------------
  // The drive: one run at a time, from the saved phase.

  /** Carries the saved phase on (after the tap, at Core's start, from the minute tick). Never throws. */
  kick(): Promise<void> {
    if (this.driving) return this.driving;
    const d = this.drive()
      .catch((err) => this.p.log(`Disk rename: ${msg(err)}`))
      .finally(() => {
        if (this.driving === d) this.driving = null;
      });
    this.driving = d;
    return d;
  }

  private async drive(): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const r = this.get();
      if (!r) return;
      const before = `${r.phase}|${r.undoStep ?? ''}`;
      try {
        await this.step(r);
      } catch (err) {
        if (err instanceof Wait) return;
        if (err instanceof TurnBack) {
          this.turnBack(err.why, err.extra);
          continue;
        }
        if (err instanceof Blocked) {
          this.fail(err.blockedBy);
          return;
        }
        throw err;
      }
      const after = this.get();
      if (!after || `${after.phase}|${after.undoStep ?? ''}` === before) return;
    }
  }

  private async step(r: RenameRecord): Promise<void> {
    switch (r.phase) {
      case 'stopping':
        return this.stopping(r);
      case 'renaming':
        return this.renaming(r);
      case 'restarting':
        // The running Core never sweeps: it saved the intent and exits; `renameAtStart` of the next one does the rest.
        if (!r.exitedAt) {
          this.save({ exitedAt: this.now() });
          this.p.exit();
        }
        throw new Wait();
      case 'starting':
        return this.starting(r);
      case 'plex_try':
        return this.plexTry(r);
      case 'plex_scan':
        return this.plexScan(r);
      case 'plex_old':
        return this.plexOld(r);
      case 'undoing':
        return this.undo(r);
      default:
        return;
    }
  }

  private turnBack(why: string, extra: Partial<RenameRecord> = {}) {
    const r = this.get();
    if (!r || ['undoing', 'undone', 'failed', 'done'].includes(r.phase)) return;
    this.p.log(`Disk rename: turning back (${why}) from ${r.phase}`);
    this.save({ ...extra, phase: 'undoing', why, undoStep: 'plex_restore', waitDisk: undefined });
  }
  private fail(blockedBy: string) {
    const r = this.save({ phase: 'failed', blockedBy });
    this.p.log(`Disk rename: stopped on the way back at step ${r.undoStep} (${blockedBy}); it needs the owner`);
    this.tell('failed', r);
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Forward

  private async stopping(r: RenameRecord): Promise<void> {
    const plex = r.plex ? this.p.plex() : null;
    // (a) Plex's own settings: the owner's values saved before Plex is asked, never read again once saved.
    if (plex) {
      let prefs = r.plexPrefs;
      if (!prefs) {
        const now = await within(plex.prefs(), 20_000).catch(() => null);
        if (!now || RENAME_PREFS.some((k) => !(k in now))) throw new TurnBack('plex_snapshot_slow');
        prefs = Object.fromEntries(RENAME_PREFS.map((k) => [k, now[k]]));
        this.save({ plexPrefs: prefs, plexPrefsPending: true });
      }
      await within(plex.setPrefs(Object.fromEntries(RENAME_PREFS.map((k) => [k, '0']))), 20_000).catch(() => {
        throw new TurnBack('plex_snapshot_slow');
      });
      this.save({ plexPrefsPending: false });
      // (b) What Plex has on the disk, before anything changes.
      if (!this.readFile<Snapshot>(r, 'plex-before.json')) {
        const snap = await within(takeSnapshot(plex, r.fromMount, this.now()), this.limits.snapshot).catch(() => null);
        if (!snap) throw new TurnBack('plex_snapshot_slow');
        this.writeFile(r, 'plex-before.json', snap);
        this.p.log(`Disk rename: Plex written down: ${snap.items.length} title(s) in ${snap.sections.length} library(ies); ${snap.tries.length} to try first`);
      }
    }
    // (c) The starred refusals again, right before the engines stop.
    const later = this.laterRefusal();
    if (later) throw new TurnBack('refused_later', { refusal: later });
    const imp = await this.p.importing().catch(() => null);
    if (imp !== false) throw new TurnBack('refused_later', { refusal: imp ? 'imports_running' : 'engines_not_ready' });
    if (plex) {
      const scans = await scansNow(plex).catch(() => null);
      if (!scans || scans.any) throw new TurnBack('refused_later', { refusal: scans ? 'plex_scanning' : 'plex_no_answer' });
    }
    // (d) The torrents, right before the hold: a torrent added meanwhile is in it.
    if (!this.readFile(r, 'torrents-before.json')) {
      const list = await this.p.torrents().catch(() => null);
      if (!list) throw new TurnBack('refused_later', { refusal: 'engines_not_ready' });
      if (list.some((t) => torrentClass(t.state) === 'checking')) throw new TurnBack('refused_later', { refusal: 'imports_running' });
      this.writeFile(r, 'torrents-before.json', list.map((t) => ({ hash: t.hash, class: torrentClass(t.state) })));
    }
    if (this.laterRefusal()) throw new TurnBack('refused_later', { refusal: this.laterRefusal()! });
    // (e) The engines held: saved together with the duty that keeps the torrent cleaners still.
    if (!r.engineHold || !this.p.holds().includes(HOLD)) {
      this.save({ engineHold: true, heldAt: this.get()!.heldAt ?? this.now(), torrentsChecked: false });
      await within(this.p.hold(HOLD), this.limits.hold).catch((err) => this.p.log(`Disk rename: the hold did not end within its limit (${msg(err)})`));
    }
    // (f) Proven stopped by docker's own list (no answer is not "stopped": rule 6).
    if (!(await this.proveStopped(r.which))) throw new TurnBack('engines_not_stopped');
    this.save({ phase: 'renaming' });
  }

  private async proveStopped(which: string): Promise<boolean> {
    const until = this.now() + this.limits.proveStopped;
    for (;;) {
      const list = await this.p.containers().catch(() => null);
      if (list && !list.some((c) => bindsOf(which).includes(c.service) && c.state === 'running')) return true;
      if (this.now() >= until) return false;
      await this.sleep(10_000);
    }
  }

  private async renaming(r: RenameRecord): Promise<void> {
    if (r.waitDisk) throw new Wait();
    const f = await this.p.facts(r.uuid);
    if (r.renameSent) {
      // Sent by a Core before this one, and the disk still bears the old name: sent once more (after the same checks).
      if (f.mountPoint === r.fromMount && !r.resent) {
        this.save({ resent: true, renameSent: false });
        return this.renaming(this.get()!);
      }
      return this.readBack(r);
    }
    // (1) The same disk, still at its place, and the new name still free.
    if (!f.uuid || !this.p.mounted(r.fromMount)) return this.diskAway('renaming');
    if (!sameVolumeId(f.uuid, r.uuid) || f.mountPoint !== r.fromMount) throw new TurnBack('disk_changed');
    if (this.p.isFolder(r.toMount)) throw new TurnBack('refused_later', { refusal: 'name_folder_left' });
    const taken = await this.p.namesTaken(await this.p.diskList());
    if (!taken || taken.some((n) => sameName(n, r.toName))) throw new TurnBack('refused_later', { refusal: taken ? 'name_taken' : 'name_unknown' });
    // (2) Somebody began watching: back at once (nothing is renamed yet).
    if (this.p.viewing()) throw new TurnBack('viewing_started');
    // (3) The containers still stopped.
    if (!(await this.proveStopped(r.which))) throw new TurnBack('engines_not_stopped');
    // (4) Sent; what the Mac answers does not decide, the disk read back does.
    this.save({ renameSent: true });
    this.p.log('Disk rename: asking the Mac to rename the disk (by its volume id)');
    await this.p.renameVolume(r.uuid, r.toName).catch((err) => this.p.log(`Disk rename: the Mac answered the rename with an error (${msg(err).slice(0, 120)}); the disk decides`));
    return this.readBack(this.get()!);
  }

  /** The disk read back by its id every second for 15 s: done only at exactly /Volumes/<new name>. */
  private async readBack(r: RenameRecord): Promise<void> {
    const until = this.now() + this.limits.readBack;
    for (;;) {
      const f = await this.p.facts(r.uuid);
      if (f.mountPoint && f.mountPoint !== r.fromMount) {
        if (f.mountPoint === r.toMount && this.p.mounted(r.toMount)) {
          this.p.log(`Disk rename: renamed; mount point moved (disk ${r.which}); Core restarts to change its records`);
          this.save({ phase: 'restarting', sweepDue: 'forward', exitedAt: this.now() });
          this.p.exit();
          throw new Wait();
        }
        // "<new name> 1": a folder was in the way. Not taken: the old name comes back.
        throw new TurnBack('mounted_numbered');
      }
      if (!f.mountPoint || !f.uuid) return this.diskAway('renaming');
      if (this.now() >= until) throw new TurnBack('rename_refused');
      await this.sleep(1000);
    }
  }

  private diskAway(step: 'renaming' | 'rename'): never {
    const r = this.get()!;
    if (!r.waitDisk) {
      this.save({ waitDisk: { since: this.now(), step } });
      this.p.log('Disk rename: the disk is not connected; waiting for it (the engines stay stopped)');
      this.tell('away', this.get()!);
    }
    throw new Wait();
  }

  private async starting(r: RenameRecord): Promise<void> {
    if (this.p.holds().includes(HOLD) || r.engineHold) {
      await this.p.release(HOLD).catch((err) => this.p.log(`Disk rename: the engines did not start yet (${msg(err)})`));
      this.save({ engineHold: false, tcheck: this.get()!.tcheck ?? { since: this.now() } });
    }
    // The engines ready, or their own retry going on: a refusal of the disk turns back; a slow start goes on with a warning.
    const until = this.now() + this.limits.engines;
    for (;;) {
      const e = await this.p.engines().catch(() => null);
      if (e?.phase === 'ready') break;
      if (e?.error && /^library_disk_(missing|changed|unknown)/.test(e.error)) throw new TurnBack('engines_disk_refused');
      if (this.now() >= until) {
        this.warn('engines_slow');
        break;
      }
      await this.sleep(15_000);
    }
    // The engines' Plex link names the new main root (the one Mac path inside an engine).
    if (r.which === 'main' && r.plex) await this.checkLink();
    const snap = r.plex ? this.readFile<Snapshot>(r, 'plex-before.json') : null;
    this.still(r);
    this.save({ phase: snap && snap.sections.length ? 'plex_try' : 'plex_old' });
  }

  private async checkLink(): Promise<void> {
    const root = this.p.settings.get().libraryRoot;
    const ok = async () => (await this.p.plexLink().catch(() => null)) === root;
    if (await ok()) return;
    await this.p.plexRelink().catch(() => {});
    if (!(await ok())) this.warn('engines_plex_link');
  }
  private warn(w: string) {
    const r = this.get()!;
    if (!(r.warning ?? []).includes(w)) this.save({ warning: [...(r.warning ?? []), w] });
  }

  private plexOrBack(): RenamePlex {
    const plex = this.p.plex();
    if (!plex) throw new TurnBack('plex_try_slow');
    return plex;
  }

  /**
   * The record still at the phase (and way-back step) this step began in: the torrent check, on its own timer, may have
   * turned the rename back meanwhile, and a step must not then save its own next phase over the way back (rule 3).
   */
  private still(r: RenameRecord): void {
    const now = this.get();
    if (!now || now.phase !== r.phase || now.undoStep !== r.undoStep) throw new Wait();
  }

  /** Waits until Plex lists no scan, `ms` at most. Answers whether it ended. */
  private async scanEnd(plex: RenamePlex, ms: number, onPct?: (pct: number | null) => void, r?: RenameRecord): Promise<boolean> {
    const until = this.now() + ms;
    for (;;) {
      await this.sleep(3_000);
      if (r) this.still(r);
      const s = await scansNow(plex).catch(() => null);
      if (s && !s.any) return true;
      if (s) onPct?.(s.pct);
      if (this.now() >= until) return false;
    }
  }

  private async plexTry(r: RenameRecord): Promise<void> {
    const plex = this.plexOrBack();
    const snap = this.readFile<Snapshot>(r, 'plex-before.json');
    if (!snap) throw new TurnBack('plex_snapshot_slow');
    const began = r.phaseAt;
    const late = () => this.now() - began > this.limits.tryAll;
    // 1. The new folder beside the old, in the same libraries and order (each read again before and after).
    for (const s of snap.sections) {
      const res = await addBeside(plex, s.key, r.fromMount, r.toMount).catch((err) => {
        throw new TurnBack('plex_try_slow', { error: msg(err).slice(0, 120) });
      });
      const now = this.get()!;
      this.save({ plexAdded: [...new Set([...(now.plexAdded ?? []), s.key])], ...(res.oldDropped ? { plexOldDropped: [...new Set([...(now.plexOldDropped ?? []), s.key])] } : {}) });
    }
    // 2. A scan Plex begins by itself for these folders is stopped: the rehearsal comes first.
    for (let i = 0; i < 10; i++) {
      const s = await scansNow(plex).catch(() => null);
      for (const a of s?.ids ?? []) if (a.cancellable) await plex.cancelActivity(a.uuid).catch(() => {});
      await this.sleep(3_000);
    }
    // 3. One movie and one episode per kind: their folders at the new name scanned.
    const tries: { key: string; kind: 'movie' | 'episode'; outcome?: PartOutcome }[] = snap.tries.map((t) => ({ ...t }));
    const folderOf = (key: string) => {
      const it = snap.items.find((i) => i.key === key)!;
      return mapPath(it.media[0].parts[0].file, r.fromMount, r.toMount).replace(/\/[^/]*$/, '');
    };
    const scanOne = async (key: string) => {
      const it = snap.items.find((i) => i.key === key)!;
      await plex.refreshSection(it.section, folderOf(key)).catch(() => {});
      if (!(await this.scanEnd(plex, this.limits.oneScan, undefined, r))) throw new TurnBack('plex_try_slow');
    };
    for (const t of tries) await scanOne(t.key);
    if (late()) throw new TurnBack('plex_try_slow');
    // 4. Each one read again and classed; only the same part counts as kept.
    const known = new Set(snap.items.map((i) => i.key));
    for (const t of tries) {
      const it = snap.items.find((i) => i.key === t.key)!;
      const judge = async () => {
        const now = await readItem(plex, t.key, it.section, t.kind);
        const others = (await listItems(plex, { key: it.section, type: t.kind === 'movie' ? 'movie' : 'show' })).filter((o) => !known.has(o.key));
        return { now, o: partOutcome(it, now, others, r.fromMount, r.toMount, true) };
      };
      let j = await judge();
      if (j.o === 'not_found') {
        await scanOne(t.key);
        j = await judge();
      }
      t.outcome = j.o;
      this.save({ tries });
      this.p.log(`Disk rename: rehearsal ${t.kind}: ${j.o}`);
      if (j.o === 'new_part_beside_old') throw new TurnBack('plex_new_part');
      if (j.o === 'new_item') throw new TurnBack('plex_made_again');
      if (j.o === 'not_found') throw new TurnBack('plex_not_found');
      if (j.now && !watchKept(it, j.now)) throw new TurnBack('plex_made_again');
      // An episode's show and season keep their key, added date and counts.
      if (t.kind === 'episode') {
        for (const pk of [it.show, it.season].filter((x): x is string => !!x)) {
          const before = snap.parents.find((x) => x.key === pk);
          const cur = await plex.readLong<{ MediaContainer?: { Metadata?: { addedAt?: number; leafCount?: number; viewedLeafCount?: number }[] } }>(`/library/metadata/${pk}`, 20_000).then((x) => x?.MediaContainer?.Metadata?.[0] ?? null, () => null);
          if (!before || !cur || cur.addedAt !== before.addedAt || (cur.leafCount ?? 0) < (before.leafCount ?? 0) || (cur.viewedLeafCount ?? 0) < (before.viewedLeafCount ?? 0)) throw new TurnBack('plex_recent_changed');
        }
      }
    }
    // Recently added: the same order as before among the titles the engines did not touch (they run meanwhile: an
    // upgrade or a new episode moves a title or season to the top); a rehearsal title moved to the top by Plex is not.
    for (const s of snap.sections) {
      const items = await listItems(plex, s).catch(() => null);
      if (!items) continue;
      if ((await recentHolds(plex, snap, s.key, items)) === false) throw new TurnBack('plex_recent_changed');
    }
    if (late()) throw new TurnBack('plex_try_slow');
    this.still(r);
    this.save({ phase: 'plex_scan', scanFrom: this.now(), scanned: { done: 0, total: snap.items.length, at: this.now() } });
  }

  private async plexScan(r: RenameRecord): Promise<void> {
    if (r.askedAt) throw new Wait();
    // Titles not found yet: the folders were asked again, and the next look waits (each look reads every library).
    if (r.scanNextAt && this.now() < r.scanNextAt) throw new Wait();
    const plex = this.plexOrBack();
    const snap = this.readFile<Snapshot>(r, 'plex-before.json');
    if (!snap) throw new TurnBack('plex_snapshot_slow');
    if (!r.scanAsked) {
      // One library at a time: each new folder scanned.
      for (const s of snap.sections)
        for (const l of s.locations.filter((x) => under(x, r.fromMount))) await plex.refreshSection(s.key, mapPath(l, r.fromMount, r.toMount)).catch(() => {});
      this.save({ scanAsked: true });
    }
    const from = r.scanFrom ?? r.phaseAt;
    const left = Math.max(0, this.limits.scan - (this.now() - from));
    const ended = await this.scanEnd(plex, left, (pct) => {
      const cur = this.get()!;
      if (!cur.scanned || this.now() - cur.scanned.at >= 60_000) this.save({ scanned: { done: cur.scanned?.done ?? 0, total: snap.items.length, pct, at: this.now(), ...(cur.scanned?.checked ? { checked: true } : {}) } });
    }, r);
    if (!ended) return this.ask();
    // The disk away: a missing file says nothing (it would count titles as deleted by the engines).
    if (!this.p.mounted(r.toMount)) throw new Wait();
    const c = await checkAll(plex, snap, r.toMount, (f) => this.p.fileExists(f));
    this.still(r);
    this.save({ scanned: { done: c.kept, total: snap.items.length, pct: 100, at: this.now(), checked: true }, newSince: c.newSince, notSame: c.notSame.length ? c.notSame.slice(0, 100) : undefined, notSameN: c.notSame.length || undefined, newPartsKept: c.keptNewPart || undefined });
    this.p.log(`Disk rename: whole scan checked: ${c.kept} kept${c.keptNewPart ? ` (${c.keptNewPart} by a new part beside the old)` : ''}, ${c.notKept} not kept, ${c.notFound} not found yet, ${c.apart} gone meanwhile, ${c.newSince} new`);
    if (c.why) throw new TurnBack(c.why);
    if (c.notFound > 0) {
      // The owner is asked only once the whole wait is over; until then Plex is asked again now and then.
      if (this.now() - from >= this.limits.scan) return this.ask();
      for (const s of snap.sections) for (const dir of c.again) await plex.refreshSection(s.key, dir).catch(() => {});
      this.still(r);
      this.save({ scanNextAt: this.now() + this.limits.scanPause });
      throw new Wait();
    }
    this.save({ phase: 'plex_old' });
  }

  /** The six-hour question (nothing is removed while it waits; Telegram asks again daily). */
  private ask(): never {
    const r = this.get()!;
    if (!r.askedAt) {
      this.save({ askedAt: this.now() });
      this.tell('asked', this.get()!);
    }
    throw new Wait();
  }

  private async plexOld(r: RenameRecord): Promise<void> {
    // The old folder goes only once the downloads were found as before (their check may still turn the rename back).
    if (r.torrentsChecked === false) throw new Wait();
    const snap = r.plex ? this.readFile<Snapshot>(r, 'plex-before.json') : null;
    const plex = r.plex ? this.p.plex() : null;
    if (snap && snap.sections.length && plex) {
      const keys = new Set(snap.sections.map((s) => s.key));
      const res = await within(this.p.dropFolders((f) => under(f, r.fromMount)), this.limits.plexOld).catch(() => null);
      const sections = await plex.sections().catch(() => null);
      if (!res || !sections) throw new Wait();
      const still = sections.filter((s) => keys.has(s.key) && s.locations.some((l) => under(l, r.fromMount)));
      this.save({ plexOldRemoved: snap.sections.map((s) => s.key).filter((k) => !still.some((s) => s.key === k)) });
      if (still.length) throw new Wait();
    }
    this.still(r);
    await this.givePrefsBack(r);
    // Titles kept by a new part still list their old part, whose file is now outside every folder of the library: one
    // scan of each library with the owner's trash setting back lets Plex's own emptying take it (no Plex item is ever
    // deleted by Core). Asked, not waited on: Plex's scheduled scans would do the same later.
    if (r.newPartsKept && snap && plex) for (const s of snap.sections) await plex.refreshSection(s.key).catch(() => {});
    if (r.which === 'main' && r.plex) await this.checkLink();
    this.still(r);
    const done = this.save({ phase: 'done', endedAt: this.now() });
    this.p.log(`Disk rename: done (disk ${r.which}); ${done.scanned?.done ?? 0} title(s) kept in Plex`);
    this.tell('done', done);
  }

  private async givePrefsBack(r: RenameRecord): Promise<void> {
    if (!r.plexPrefs) return;
    const plex = this.p.plex();
    if (!plex) throw new Wait();
    await within(plex.setPrefs(r.plexPrefs), 20_000).catch(() => {
      throw new Wait();
    });
    this.save({ plexPrefs: undefined, plexPrefsPending: undefined });
  }

  // ------------------------------------------------------------------------------------------------------------------
  // The way back, in the safe order. Each step saved before it is made, a no-op when already true.

  private next(step: UndoStep) {
    const i = UNDO_ORDER.indexOf(step);
    if (i + 1 < UNDO_ORDER.length) this.save({ undoStep: UNDO_ORDER[i + 1] });
  }

  private async undo(r: RenameRecord): Promise<void> {
    const step = r.undoStep ?? 'plex_restore';
    const snap = r.plex ? this.readFile<Snapshot>(r, 'plex-before.json') : null;
    switch (step) {
      case 'plex_restore': {
        // The old folders put back where they were taken out; the new ones STAY until every title is found again.
        if (snap && r.plexOldRemoved?.length) {
          const plex = this.p.plex();
          if (!plex) throw new Wait();
          for (const s of snap.sections.filter((x) => r.plexOldRemoved!.includes(x.key))) if (!(await putBackOld(plex, s, r.fromMount).catch(() => false))) throw new Wait();
        }
        return this.next(step);
      }
      case 'hold': {
        // Nothing renamed: nothing to hold (the way back is then only Plex's settings and the engines' start).
        if (r.renameSent && !r.engineHold) {
          this.save({ engineHold: true, heldAt: this.now(), torrentsChecked: false });
          await within(this.p.hold(HOLD), this.limits.hold).catch(() => {});
          if (!(await this.proveStopped(r.which))) throw new Blocked('engines_not_stopped');
        }
        return this.next(step);
      }
      case 'rename': {
        if (r.renameSent) await this.renameBack(r);
        return this.next(step);
      }
      case 'paths': {
        const root = this.diskOf(r.which)?.root;
        if (root && under(root, r.toMount)) {
          this.save({ sweepDue: 'back', exitedAt: this.now() });
          this.p.log('Disk rename: the disk has its old name again; Core restarts to change its records back');
          this.p.exit();
          throw new Wait();
        }
        return this.next(step);
      }
      case 'start': {
        if (r.engineHold || this.p.holds().includes(HOLD)) {
          await this.p.release(HOLD).catch((err) => this.p.log(`Disk rename: the engines did not start yet (${msg(err)})`));
          // The way back's own torrent check: recheck and start what broke, never turn back again.
          this.save({ engineHold: false, tcheck: { since: this.now(), back: true } });
        }
        return this.next(step);
      }
      case 'plex_back': {
        if (snap && r.plexAdded?.length && !r.backWithout) {
          if (r.askedAt) throw new Wait();
          if (r.backNextAt && this.now() < r.backNextAt) throw new Wait();
          const plex = this.p.plex();
          if (!plex) throw new Wait();
          const scanOld = async () => {
            for (const s of snap.sections) for (const l of s.locations.filter((x) => under(x, r.fromMount))) await plex.refreshSection(s.key, l).catch(() => {});
          };
          if (!r.backScanAt) {
            await scanOld();
            this.save({ backScanAt: this.now(), askedAt: undefined });
          }
          const since = this.get()!.backScanAt ?? this.now();
          if (!(await this.scanEnd(plex, Math.max(0, this.limits.scan - (this.now() - since))))) return this.ask();
          // The disk away: nothing can be told of its files (rule 6); the tick carries on once it is back.
          if (!this.p.mounted(r.fromMount)) throw new Wait();
          const c = await backCheck(plex, snap, r.toMount, (f) => this.p.fileExists(f));
          this.p.log(`Disk rename: the way back's look at Plex: ${c.missing} not under the old name yet, ${c.gone} gone meanwhile, ${c.moved} found by another part`);
          if (c.missing > 0) {
            if (this.now() - since >= this.limits.scan) {
              this.save({ backMissing: c.missing });
              return this.ask();
            }
            await scanOld();
            this.save({ backMissing: c.missing, backNextAt: this.now() + this.limits.scanPause });
            throw new Wait();
          }
          if (c.moved) this.warn('plex_back_new_part');
        }
        return this.next(step);
      }
      case 'plex_drop_new': {
        if (snap && r.plexAdded?.length) {
          const plex = this.p.plex();
          if (!plex) throw new Wait();
          // Read again right before (rule 3): only then do the new folders go (or at once, on the owner's word).
          if (!r.backWithout) {
            if (!this.p.mounted(r.fromMount)) throw new Wait();
            if ((await backCheck(plex, snap, r.toMount, (f) => this.p.fileExists(f))).missing > 0) {
              this.save({ undoStep: 'plex_back' });
              throw new Wait();
            }
          }
          const res = await within(this.p.dropFolders((f) => under(f, r.toMount)), this.limits.plexOld).catch(() => null);
          if (!res) throw new Wait();
        }
        return this.next(step);
      }
      case 'prefs': {
        await this.givePrefsBack(r);
        const done = this.save({ phase: 'undone', endedAt: this.now() });
        this.p.log(`Disk rename: everything is back as it was (${done.why})`);
        this.tell('undone', done);
        return;
      }
    }
  }

  /**
   * The names the Mac's OTHER disks bear (null: not known). The whole list is judged: a list without this disk, which
   * is mounted, reads as a list the Mac left a disk out of (`namesTaken`: null), and the way back then waited for ever
   * for a disk that was there (the owner, Nov 26, until he renamed it by hand). This disk's own name is dropped after.
   */
  private async namesOfOthers(r: RenameRecord): Promise<string[] | null> {
    const listed = await this.p.diskList();
    const taken = await this.p.namesTaken(listed);
    if (!listed || !taken) return null;
    const out = [...taken];
    for (const v of listed.filter((x) => sameVolumeId(x.uuid, r.uuid) && x.name)) {
      const i = out.indexOf(v.name!);
      if (i >= 0) out.splice(i, 1);
    }
    return out;
  }

  private async renameBack(r: RenameRecord): Promise<void> {
    const f = await this.p.facts(r.uuid);
    if (!f.uuid || !f.mountPoint) return this.diskAway('rename');
    if (f.mountPoint === r.fromMount) return;
    // The old name's place must be free: a folder left on the Mac, or another disk bearing it (the move's old disk).
    if (this.p.isFolder(r.fromMount)) throw new Blocked('name_folder_left');
    const taken = await this.namesOfOthers(r);
    if (!taken) return this.diskAway('rename');
    if (taken.some((n) => sameName(n, r.fromName))) throw new Blocked('old_disk_same_name');
    this.p.log('Disk rename: giving the disk its old name back (by its volume id)');
    await this.p.renameVolume(r.uuid, r.fromName).catch((err) => this.p.log(`Disk rename: the Mac answered with an error (${msg(err).slice(0, 120)}); the disk decides`));
    const until = this.now() + this.limits.readBack;
    for (;;) {
      const g = await this.p.facts(r.uuid);
      if (g.mountPoint === r.fromMount) return;
      if (g.mountPoint && g.mountPoint !== f.mountPoint) throw new Blocked('name_folder_left');
      if (!g.mountPoint) return this.diskAway('rename');
      if (this.now() >= until) throw new Blocked('rename_back_refused');
      await this.sleep(1000);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------
  // The minute tick: the disk-away wait, `failed`'s check, the torrent check, Telegram's daily repeats.

  async tick(): Promise<void> {
    const r = this.get();
    if (!r || r.phase === 'idle') return;
    await this.torrentRound().catch((err) => this.p.log(`Disk rename: the torrent check could not read the list (${msg(err)})`));
    if (this.driving) await this.driving;
    const now = this.get()!;
    if (now.waitDisk) {
      const f = await this.p.facts(now.uuid);
      if (f.mountPoint && f.uuid && sameVolumeId(f.uuid, now.uuid)) {
        this.save({ waitDisk: undefined });
        this.p.log('Disk rename: the disk is back');
        if (now.waitDisk.step === 'renaming' && f.mountPoint === now.fromMount && !now.renameSent) {
          /* not renamed yet: the drive goes on from the top of `renaming` */
        } else if (now.waitDisk.step === 'renaming' && f.mountPoint === now.fromMount) this.turnBack('rename_refused');
      } else if (this.now() - now.waitDisk.since > 86_400_000 && this.now() - (now.told?.away ?? 0) > 86_400_000) this.tell('away', now);
    }
    if (now.phase === 'failed') await this.failedCheck(now);
    if ((now.askedAt && this.now() - (now.told?.asked ?? 0) > 86_400_000) || (now.phase === 'failed' && this.now() - (now.told?.failed ?? 0) > 86_400_000)) this.tell(now.phase === 'failed' ? 'failed' : 'asked', now);
    const after = this.get()!;
    if (!['done', 'undone', 'failed', 'idle'].includes(after.phase) && !after.waitDisk && !after.askedAt) void this.kick();
  }

  /** In `failed`: the engines are given back as soon as the disk is mounted where the stored root says (whichever name). */
  private async failedCheck(r: RenameRecord): Promise<void> {
    if (!r.engineHold && !this.p.holds().includes(HOLD)) return;
    const root = this.diskOf(r.which)?.root;
    const f = await this.p.facts(r.uuid);
    if (root && f.mountPoint && sameVolumeId(f.uuid, r.uuid) && under(root, f.mountPoint) && this.p.mounted(f.mountPoint)) {
      this.save({ engineHold: false, tcheck: { since: this.now(), back: true } });
      this.p.log('Disk rename: the disk and the stored paths agree; the engines start while the rest waits for the owner');
      await this.p.release(HOLD).catch(() => {});
    }
  }

  /** The torrent check after a start (forward: may turn back; after the way back: recheck and start, never turn back). */
  async torrentRound(): Promise<void> {
    const r = this.get();
    if (!r || r.torrentsChecked !== false || r.engineHold || !r.tcheck) return;
    const before = this.readFile<{ hash: string; class: TorrentClass }[]>(r, 'torrents-before.json') ?? [];
    const list = await this.p.torrents().catch(() => null);
    if (!list) return; // qBittorrent not answering yet: nothing known (rule 6)
    const byHash = new Map(list.map((t) => [t.hash, t]));
    const judged = before.filter((b) => HEALTHY.includes(b.class));
    const broken = judged.filter((b) => byHash.has(b.hash) && torrentClass(byHash.get(b.hash)!.state) === 'broken');
    const checking = judged.filter((b) => byHash.has(b.hash) && torrentClass(byHash.get(b.hash)!.state) === 'checking');
    const missing = judged.filter((b) => !byHash.has(b.hash));
    const now = this.now();
    if (r.tcheck.back) {
      // After the way back: what broke is rechecked, then started (only what was seeding or downloading).
      const rec = new Set(r.recovering ?? []);
      const fresh = broken.filter((b) => !rec.has(b.hash));
      if (fresh.length) {
        this.save({ recovering: [...rec, ...fresh.map((b) => b.hash)] });
        const r = await this.p.recheck(fresh.map((b) => b.hash)).catch(() => undefined);
        // What the start gate held was never rechecked: off the list again, so the next round asks again (read again
        // after the await: rule 3).
        const held = new Set((r?.held ?? []).map((x) => x.hash));
        if (held.size) {
          const now = this.get()?.recovering ?? [];
          this.save({ recovering: now.filter((h) => !held.has(h)) });
          for (const h of held) rec.delete(h);
        } else for (const b of fresh) rec.add(b.hash);
      }
      const ready = [...rec].filter((h) => {
        const t = byHash.get(h);
        const b = before.find((x) => x.hash === h);
        return t && ['stopped', 'other'].includes(torrentClass(t.state)) && b && (b.class === 'seeding' || b.class === 'downloading');
      });
      if (ready.length) await this.p.startTorrents(ready).catch(() => {});
      if (now - r.tcheck.since >= this.limits.recover) {
        const notOk = [...rec].filter((h) => {
          const t = byHash.get(h);
          return !t || ['broken', 'checking'].includes(torrentClass(t.state));
        });
        this.save({ torrentsChecked: true, torrentsNotRecovered: notOk, tcheck: undefined });
        if (notOk.length) {
          this.p.log(`Disk rename: ${notOk.length} download(s) did not come back after the way back`);
          this.p.notify({ en: 'Some downloads did not come back after the disk name change. Open the download list.', he: 'חלק מההורדות לא חזרו אחרי שינוי שם הדיסק. פתח את רשימת ההורדות.' });
        }
      }
      return;
    }
    if (broken.length) {
      this.p.log(`Disk rename: ${broken.length} download(s) that were fine before now miss their files: turning back`);
      this.save({ tcheck: undefined, torrentsChecked: false });
      this.turnBack('engines_files_missing');
      void this.kick();
      return;
    }
    const steady = r.tcheck.count === list.length && r.tcheck.countAt != null && now - r.tcheck.countAt >= 30_000;
    if (!checking.length && steady) {
      this.save({ torrentsChecked: true, tcheck: undefined, ...(missing.length ? { warning: [...new Set([...(r.warning ?? []), 'torrents_not_listed'])] } : {}) });
      this.p.log(`Disk rename: the downloads are as before (${judged.length - missing.length} checked${missing.length ? `, ${missing.length} not listed` : ''})`);
      return;
    }
    if (now - r.tcheck.since >= this.limits.torrentVerdict && !checking.length) {
      this.save({ torrentsChecked: true, tcheck: undefined, warning: [...new Set([...(r.warning ?? []), 'torrents_not_listed'])] });
      return;
    }
    if (r.tcheck.count !== list.length) this.save({ tcheck: { ...r.tcheck, count: list.length, countAt: now } });
  }

  /** "Keep waiting" or "Put everything back", in the six-hour question. */
  answer(id: string, keep: boolean): { ok: boolean; error?: string } {
    const r = this.get();
    if (!r || r.id !== id || !r.askedAt) return { ok: false, error: 'not_asked' };
    // "Keep waiting": Plex is asked to look again (at once), and the owner is asked again only after a whole wait.
    if (keep) this.save(r.phase === 'undoing' ? { askedAt: undefined, backScanAt: undefined, backNextAt: undefined } : { askedAt: undefined, scanFrom: this.now(), scanNextAt: undefined });
    // On the way back there is nothing further back: the owner's way out is to finish without the titles not found.
    else if (r.phase === 'undoing') {
      this.save({ askedAt: undefined, backWithout: true });
      this.warn('plex_back_not_all');
      this.p.log(`Disk rename: the owner asked to finish the way back without ${r.backMissing ?? 0} title(s) Plex did not find under the old name`);
    } else this.turnBack('owner_asked', { askedAt: undefined });
    void this.kick();
    return { ok: true };
  }

  /** "Try again" in `failed`: the way back goes on from the step it stopped at, once what blocked it is gone. */
  async retry(id: string): Promise<{ ok: boolean; error?: string }> {
    const r = this.get();
    if (!r || r.id !== id || r.phase !== 'failed') return { ok: false, error: 'not_failed' };
    if (this.requesting || this.driving) return { ok: false, error: 'rename_running' };
    if (r.blockedBy === 'name_folder_left' && this.p.isFolder(r.fromMount)) return { ok: false, error: 'name_folder_left' };
    if (r.blockedBy === 'old_disk_same_name') {
      const taken = await this.namesOfOthers(r);
      if (!taken || taken.some((n) => sameName(n, r.fromName))) return { ok: false, error: 'old_disk_same_name' };
    }
    if (this.get()?.phase !== 'failed') return { ok: false, error: 'not_failed' };
    this.save({ phase: 'undoing', blockedBy: undefined });
    void this.kick();
    return { ok: true };
  }

  /** At Core's start (after `buildServer`, before the engines' first start): the saved phase carried on. */
  resume(): void {
    const r = this.get();
    if (!r || ['idle', 'done', 'undone'].includes(r.phase)) {
      // A duty left by any phase is finished.
      if (r?.torrentsChecked === false && !r.tcheck) this.save({ tcheck: { since: this.now(), back: r.phase === 'undone' } });
      return;
    }
    // A Core that was cut in `stopping` (a) left the "off" values half sent: they are sent again by the drive.
    if (r.phase === 'starting' && r.torrentsChecked === false && !r.tcheck) this.save({ tcheck: { since: this.now() } });
    if (!['failed'].includes(r.phase)) void this.kick();
  }

  start(): () => void {
    const t = setInterval(() => void this.tick().catch(() => {}), 60_000);
    t.unref?.();
    return () => clearInterval(t);
  }

  /**
   * Each library disk's volume id as the Mac says it now (for the row's tap to name the very disk it showed), only when
   * it is the id on file for that root; asked together, 10 s at most. A disk whose id cannot be told has none.
   * A read that did not answer (a sleeping disk's read timed out, the Mac did not find it just now) is no news about
   * the disk: the id read within the last five minutes is kept (the row would otherwise flip at each refresh), and once
   * that is too old the row is only "not read" (`rowIdsUnread`): the card says nothing and the tap asks again.
   */
  private idsKept: { at: number; key: string; ids: Record<string, string>; unread: string[] } | null = null;
  private idsAsking: Promise<Record<string, string>> | null = null;
  /** The last id really read per disk (its root, when). */
  private idsGood = new Map<string, { root: string; uuid: string; at: number }>();
  /** The disks whose unread id was written in the log (once until it is read again). */
  private idsLogged = new Set<string>();
  async rowIds(rows: { slug: string; root: string; mounted: boolean }[]): Promise<Record<string, string>> {
    // Keyed on what decides the answer only (the route hands whole rows, whose free space changes all the time). The
    // card asks every 15 seconds: the Mac is asked at most once a minute, and a page that has an answer never waits on
    // it (a later one is asked in the background).
    const key = JSON.stringify(rows.map((r) => [r.slug, r.root, r.mounted]));
    const kept = this.idsKept?.key === key ? this.idsKept : null;
    if (kept && this.now() - kept.at < 60_000) return kept.ids;
    const asking = this.idsAsking ?? (this.idsAsking = this.askIds(rows, key).finally(() => (this.idsAsking = null)));
    if (kept) {
      asking.catch(() => {});
      return kept.ids;
    }
    return asking;
  }
  /** The rows of the last answer whose id was not read (not "another disk"): the card says nothing under them. */
  rowIdsUnread(): Set<string> {
    return new Set(this.idsKept?.unread ?? []);
  }
  private async askIds(rows: { slug: string; root: string; mounted: boolean }[], key: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const unread: string[] = [];
    const filed = this.p.remembered();
    await Promise.all(
      rows.map(async (r) => {
        const mount = mountOf(r.root);
        if (!mount || !r.mounted) return;
        let why: string | null = null;
        const f = await within(this.p.facts(mount), 10_000).catch((err) => ((why = /timeout|timed out/i.test(msg(err)) ? 'timeout' : msg(err).slice(0, 80)), null));
        if (f && (!f.uuid || f.mountPoint !== mount)) why = 'the Mac did not find it';
        if (!why && f?.uuid) {
          // Read: on file, or really not the library's disk (said on the row as before).
          this.idsLogged.delete(r.slug);
          if (sameVolumeId(filed.find((x) => x.root === r.root)?.uuid, f.uuid)) {
            out[r.slug] = f.uuid;
            this.idsGood.set(r.slug, { root: r.root, uuid: f.uuid, at: this.now() });
          } else this.idsGood.delete(r.slug);
          return;
        }
        const good = this.idsGood.get(r.slug);
        if (good && good.root === r.root && this.now() - good.at < 5 * 60_000) {
          out[r.slug] = good.uuid;
          return;
        }
        unread.push(r.slug);
        if (!this.idsLogged.has(r.slug)) {
          this.idsLogged.add(r.slug);
          this.p.log(`Disk rename: the volume id of disk ${r.slug} could not be read just now (${why}); its row says nothing until a tap asks again`);
        }
      }),
    );
    this.idsKept = { at: this.now(), key, ids: out, unread };
    return out;
  }

  /** For the card: the record without paths beyond the two names. */
  view(): Omit<RenameRecord, 'fromMount' | 'toMount' | 'recovering' | 'torrentsNotRecovered' | 'plexPrefs'> & { notRecovered?: number } | null {
    const r = this.get();
    if (!r) return null;
    const { fromMount: _a, toMount: _b, recovering: _c, torrentsNotRecovered, plexPrefs: _d, ...rest } = r;
    return { ...rest, notRecovered: torrentsNotRecovered?.length ?? 0 };
  }

  /** Telegram, in the owner's language: done, undone, failed, the disk away, the six-hour question. */
  private tell(kind: 'done' | 'undone' | 'failed' | 'away' | 'asked', r: RenameRecord): void {
    const w = renameWords(kind, r);
    this.p.notify(w);
    this.p.state.set(RENAME_KEY, { ...this.get()!, told: { ...(this.get()!.told ?? {}), [kind]: this.now() } });
  }
}

/** The Telegram sentences (the screen's own words are in web/src/i18n, libraryDisks.rename). */
export function renameWords(kind: 'done' | 'undone' | 'failed' | 'away' | 'asked', r: RenameRecord): { en: string; he: string } {
  const to = `⁨${r.toName}⁩`;
  const from = `⁨${r.fromName}⁩`;
  switch (kind) {
    case 'done':
      return { en: `The disk is now called "${r.toName}". Nothing was moved or deleted, and Plex kept what you watched.`, he: `הדיסק נקרא עכשיו ${to}. שום דבר לא הוזז ולא נמחק, ו־Plex שמר את מה שצפית.` };
    case 'undone':
      return { en: `The disk name change did not go through: everything is back as it was, and the disk is called "${r.fromName}" again. Settings shows why.`, he: `שינוי שם הדיסק לא הושלם: הכול חזר למצב הקודם, והדיסק נקרא שוב ${from}. בהגדרות כתוב למה.` };
    case 'failed':
      return { en: `The disk name change stopped half way and needs you: see Library disks in Settings. Do not rename the disk in Finder.`, he: `שינוי שם הדיסק נעצר באמצע וצריך אותך: ראה "דיסקים של הספרייה" בהגדרות. אל תשנה את שם הדיסק ב־Finder.` };
    case 'away':
      return { en: 'The disk is not connected. Connect it, and the name change goes on by itself. Downloads stay stopped until then.', he: 'הדיסק לא מחובר. חבר אותו, ושינוי השם ימשיך מעצמו. עד אז ההורדות עצורות.' };
    case 'asked': {
      const h = askedHours(r);
      if (r.phase === 'undoing')
        return { en: `While putting everything back, Plex has not found every title under the old name "${r.fromName}" after ${h} hours. They are safe on the disk. Open Library disks in Settings to keep waiting or finish without them.`, he: `בזמן ההחזרה למצב הקודם, Plex עדיין לא מצא את כל הכותרים תחת השם הישן ${from} אחרי ${h} שעות. הם בטוחים על הדיסק. פתח "דיסקים של הספרייה" בהגדרות כדי להמשיך לחכות או לסיים בלעדיהם.` };
      return { en: `Plex has not found every title under the new disk name after ${h} hours. They are safe on the disk. Open Library disks in Settings to keep waiting or put everything back.`, he: `Plex עדיין לא מצא את כל הכותרים תחת השם החדש אחרי ${h} שעות. הם בטוחים על הדיסק. פתח "דיסקים של הספרייה" בהגדרות כדי להמשיך לחכות או להחזיר הכול.` };
    }
  }
}

/** How long the question's wait has been, in whole hours (the words say it; at least 1). */
export function askedHours(r: Pick<RenameRecord, 'phase' | 'askedAt' | 'scanFrom' | 'phaseAt' | 'backScanAt'>): number {
  const from = r.phase === 'undoing' ? r.backScanAt : r.scanFrom ?? r.phaseAt;
  return Math.max(1, Math.round(((r.askedAt ?? 0) - (from ?? r.askedAt ?? 0)) / 3_600_000));
}

/** Every `why` and `blockedBy` a run can produce (a test runs each through both languages of the screen). */
export const RENAME_WHYS = ['rename_refused', 'mounted_numbered', 'disk_changed', 'paths_failed', 'engines_not_stopped', 'engines_disk_refused', 'engines_files_missing', 'viewing_started', 'refused_later', 'plex_snapshot_slow', 'plex_new_part', 'plex_made_again', 'plex_recent_changed', 'plex_not_found', 'plex_try_slow', 'owner_asked'];
export const RENAME_BLOCKERS = ['name_folder_left', 'old_disk_same_name', 'engines_not_stopped', 'paths_failed', 'rename_back_refused'];

// ----------------------------------------------------------------------------------------------------------------------
// At Core's start, between `openDb()` and `buildServer()`: no module has read anything yet.

/**
 * The sweep, when a run left it due (`sweepDue`), in one transaction with the record's own change; then the two identity
 * files and the kept page answers. Also: a rename sent by a Core that stopped before reading it back is read here (the
 * disk decides). An await on the Mac is fine here (nothing else runs yet); 30 s at most. It never exits.
 */
export async function renameAtStart(db: DatabaseSync, o: { stackDir: string; dataDir: string; facts?: (id: string) => Promise<VolumeFacts>; log?: (m: string) => void }): Promise<void> {
  const log = o.log ?? (() => {});
  const get = () => {
    const row = db.prepare('SELECT value FROM state WHERE key = ?').get(RENAME_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as RenameRecord) : null;
  };
  const set = (r: RenameRecord) => db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(RENAME_KEY, JSON.stringify(r));
  let r = get();
  if (!r) return;
  if (r.phase === 'renaming' && r.renameSent && !r.sweepDue) {
    const f = await within((o.facts ?? volumeFacts)(r.uuid), 30_000).catch(() => null);
    if (f?.uuid && sameVolumeId(f.uuid, r.uuid) && f.mountPoint === r.toMount) {
      r = { ...r, phase: 'restarting', sweepDue: 'forward' };
      set(r);
    }
  }
  if (r.sweepDue) {
    const forward = r.sweepDue === 'forward';
    const [from, to] = forward ? [r.fromMount, r.toMount] : [r.toMount, r.fromMount];
    const rec = r;
    try {
      inTransaction(db, () => {
        const res = rewritePaths(db, from, to);
        // Another library disk's name in the settings follows (a name, not a path).
        if (rec.which !== 'main') {
          const row = db.prepare("SELECT value FROM settings WHERE key = 'libraryDisks'").get() as { value: string } | undefined;
          if (row) {
            const disks = JSON.parse(row.value) as { slug: string; name: string; root: string }[];
            const next = disks.map((d) => (d.slug === rec.which ? { ...d, name: forward ? rec.toName : rec.fromName } : d));
            db.prepare("UPDATE settings SET value = ? WHERE key = 'libraryDisks'").run(JSON.stringify(next));
          }
        }
        const after: RenameRecord = forward ? { ...rec, sweepDue: undefined, phase: 'starting', phaseAt: Date.now() } : { ...rec, sweepDue: undefined, undoStep: 'start' };
        set(after);
        log(`Disk rename: Core's records moved to the ${forward ? 'new' : 'old'} name before anything read them (${res.changed} value(s) in ${res.where.length} place(s))`);
      });
    } catch (err) {
      log(`Disk rename: Core's records could not be changed (${msg(err)}); nothing was changed`);
      set(forward ? { ...rec, sweepDue: undefined, phase: 'undoing', undoStep: 'rename', why: 'paths_failed' } : { ...rec, sweepDue: undefined, phase: 'failed', blockedBy: 'paths_failed' });
      return;
    }
    r = get()!;
  }
  // The identity files and the cache, after the commit; again at every start while `starting` (idempotent).
  if (r.phase === 'starting' || (r.phase === 'undoing' && r.undoStep === 'start')) {
    const [from, to] = r.phase === 'starting' ? [r.fromMount, r.toMount] : [r.toMount, r.fromMount];
    try {
      if (mapIdentityFiles(o.stackDir, from, to)) emptyKept(o.dataDir);
    } catch (err) {
      log(`Disk rename: the identity files could not be written (${msg(err)}); tried again at the next start`);
    }
  }
}

// ----------------------------------------------------------------------------------------------------------------------
// State now: one line, and its checks (each one should never be true).

/** The whole scan's titles not found by their own part, by outcome, then their keys (no names: the report is shared). */
function notSameLine(r: RenameRecord): string {
  if (!r.notSameN || !r.notSame) return '';
  const by = new Map<string, NotSame[]>();
  for (const x of r.notSame) by.set(x.outcome, [...(by.get(x.outcome) ?? []), x]);
  const counts = [...by].map(([o, xs]) => (o === 'new_part_beside_old' ? `${o} ${xs.length}, watched state as before ${xs.filter((x) => x.watchSame).length}` : `${o} ${xs.length}`));
  const what = (x: NotSame) => (x.outcome === 'new_part_beside_old' ? `new part${x.watchSame ? '' : ', watched state changed'}` : x.outcome === 'same_part' ? 'watched state changed' : x.outcome.replace(/_/g, ' '));
  const keys = r.notSame.map((x) => `${x.kind} ${x.key} (${what(x)})`).join(', ');
  return `not found by their own part in the scan: ${r.notSameN} (${counts.join('; ')})${r.notSameN > r.notSame.length ? `; the first ${r.notSame.length}` : ''}; keys: ${keys}`;
}

export function renameStateLine(r: RenameRecord | null, d: { now: number; holds: string[]; settingsRoot: (which: string) => string | null; mounted: (p: string) => boolean; runningSince?: number; storedUnderOther?: number | null; plexLink?: string | null; mainRoot?: string | null }): { state: string; since?: number; detail?: string; broken: string[] } {
  const broken: string[] = [];
  const unknown = d.holds.filter((h) => !KNOWN_HOLDS.some((k) => k.test(h)));
  if (unknown.length) broken.push(`the engines are held for a reason this version does not know (${unknown.join(', ')}): nothing here will release it`);
  if (d.plexLink && d.mainRoot && d.plexLink !== d.mainRoot) broken.push("the engines' Plex link does not name the main library folder");
  if (!r) return { state: 'idle', broken };
  const mins = (t?: number) => (t ? Math.round((d.now - t) / 60_000) : 0);
  const held = d.holds.includes(HOLD);
  const heldPhase = ['stopping', 'renaming', 'restarting', 'starting', 'failed'].includes(r.phase) || (r.phase === 'undoing' && UNDO_ORDER.indexOf(r.undoStep ?? 'plex_restore') <= UNDO_ORDER.indexOf('start'));
  if (held && r.heldAt && mins(r.heldAt) > 30) broken.push(`the engines have been held for the disk rename for ${mins(r.heldAt)} minutes${r.waitDisk ? ' (the disk is not connected)' : ''}`);
  if (held && !heldPhase) broken.push(`the engines are held for the disk rename, which is ${r.phase}`);
  if (['starting', 'plex_try', 'plex_scan', 'plex_old', 'done'].includes(r.phase)) {
    const root = d.settingsRoot(r.which);
    if (!root || !d.mounted(root)) broken.push('the renamed disk is not mounted at the stored folder');
  }
  if (['done', 'undone'].includes(r.phase) && d.storedUnderOther) broken.push(`${d.storedUnderOther} stored value(s) still name the disk's other name`);
  if (r.plexPrefs && ['idle', 'done', 'undone'].includes(r.phase)) broken.push("Plex's own settings were not given back");
  const long = r.phase !== 'plex_scan' && !(r.phase === 'undoing' && r.undoStep === 'plex_back') && !['idle', 'done', 'undone', 'failed'].includes(r.phase) && mins(r.phaseAt) > 30;
  if (long && !r.waitDisk) broken.push(`${r.phase} has gone on for ${mins(r.phaseAt)} minutes`);
  if (r.phase === 'plex_scan' && mins(r.scanFrom ?? r.phaseAt) > 6 * 60 && !r.askedAt) broken.push('the Plex scan has gone on for over 6 hours');
  if (r.askedAt) broken.push(`the owner was asked ${mins(r.askedAt)} minutes ago (keep waiting or put back) and has not answered`);
  if (r.phase === 'restarting' || r.sweepDue) broken.push('a sweep of the stored paths is due and this Core did not run it');
  if (r.phase === 'failed') broken.push(`stopped on the way back (${r.blockedBy}); the engines are ${held ? 'held' : 'running'}`);
  if (r.torrentsChecked === false && !held && !r.engineHold && r.tcheck && mins(r.tcheck.since) > 30) broken.push('the downloads have not been checked 30 minutes after the engines started');
  if (r.torrentsNotRecovered?.length) broken.push(`${r.torrentsNotRecovered.length} download(s) did not come back after the way back`);
  const which = r.which === 'main' ? 'the main disk' : `library disk ${r.which}`;
  const part =
    // A count only once the titles were checked; while Plex scans, only its percent (the two said together disagreed).
    r.phase === 'plex_scan' && r.scanned
      ? r.scanned.checked
        ? ` — ${r.scanned.done} of ${r.scanned.total} titles kept so far, Plex asked again`
        : ` — Plex scanning${r.scanned.pct != null ? `: ${r.scanned.pct} %` : ''} (${r.scanned.total} titles to check after)`
    : r.phase === 'done' ? ` — ${r.scanned ? `${r.scanned.done} of ${r.scanned.total} titles kept` : 'no title to check'}${r.newSince ? `, ${r.newSince} new meanwhile` : ''}`
    : r.phase === 'undoing' || r.phase === 'undone' ? ` — why: ${r.why}${r.refusal ? ` (${r.refusal})` : ''}${r.undoStep && r.phase === 'undoing' ? `; step ${r.undoStep}` : ''}`
    : r.phase === 'failed' ? ` — step ${r.undoStep}: ${r.blockedBy}`
    : '';
  const detail = [r.waitDisk ? `the disk is not connected since ${new Date(r.waitDisk.since).toISOString().slice(0, 16)} UTC` : '', r.warning?.length ? `warnings: ${r.warning.join(', ')}` : '', r.tries?.length ? `rehearsal: ${r.tries.map((t) => `${t.kind} ${t.outcome ?? 'not yet'}`).join(', ')}` : '', notSameLine(r), r.plexOldDropped?.length ? `Plex dropped the old folder itself in ${r.plexOldDropped.length} library(ies)` : '', r.torrentsChecked === false ? 'downloads not checked yet (the cleaners wait)' : ''].filter(Boolean).join('; ');
  return { state: `${r.phase} (${which})${part}`, since: r.phaseAt, detail: detail || undefined, broken };
}
