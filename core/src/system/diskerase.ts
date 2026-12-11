/**
 * Erasing an external disk and making it ready for the library: the one act in the app with no way back.
 *
 * The rule of this file: a disk is erased only when, at that very moment, it was proved to be none of the library's —
 * and every library disk was proved to be somewhere else. Every doubt refuses: a read that failed, came late, was
 * empty or lacked what was asked tells nothing, and nothing is erased. A false refusal costs the owner a second try;
 * a false yes costs a library.
 *
 * The machine (docs/STATE-MACHINES.md, "Disk erase"): one stored record, `checking` → `erasing` → `looking` → an end.
 * The command that deletes is given in one place (`act`), by the volume's own id, from the process that made the
 * record. After a restart Core only looks at what the Mac shows; it never gives the command again.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { libraryCopy, namesTaken, namesWhole, parseDf, parseMount, parsePlist, readCopy, readDiskList, sameVolumeId, volumeMounted, type Disk, type ListedVolume } from './disks.ts';
import { dockerEnv, findDocker } from '../stack/docker.ts';
import { dropSaid, type DropOptions, type DropResult, type LeftWhy } from '../plex/dropfolders.ts';
import { LIBRARY } from '../stack/layout.ts';
import { names } from '../sites/index.ts';
import { PLEX_PROC } from './plexapp.ts';
import { BUSY as PLEX_FOLDERS_BUSY } from '../plex/folderwriter.ts';
import { markNow } from './spotlight.ts';
import {
  ACTIVE,
  ERASE,
  ERASE_LIBRARY_COPIES,
  ERASE_LOG,
  ERASE_PENDING,
  eraseFormat,
  eraseIdForm,
  eraseNameWhy,
  eraseOffer,
  eraseShape,
  eraseTwin,
  libraryTwin,
  likelyKind,
  moveSourceOf,
  namedLike,
  noteCovers,
  partIdOf,
  physOf,
  proposeName,
  saidKind,
  wholeOf,
  type EraseFormat,
  type EraseNote,
} from './diskeraserules.ts';

/** Another change of Plex's folders ran: this run's own refusal, or a wait for the one writer's turn that ran out. Plex was never asked. */
const busyNow = (e: Error): boolean => e.message === 'busy' || e.message === PLEX_FOLDERS_BUSY;

type Dict = { [k: string]: unknown };
const dict = (v: unknown): Dict | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const under = (p: string, mount: string) => p === mount || p.startsWith(`${mount}/`);
const mountOfRoot = (root: string): string | null => /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? null;

/** A wait on an engine or on Plex with its limit (the Mac's own tools get their limit from `ask`). */
const within = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    t.unref?.();
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });

/** A "no" with its code (the key of its sentence) and what the sentence names. */
export class EraseRefusal extends Error {
  constructor(
    public code: string,
    public data?: Record<string, string | number>,
  ) {
    super(code);
  }
}
const refuse = (code: string, data?: Record<string, string | number>): never => {
  throw new EraseRefusal(code, data);
};
/** The check found its record gone or ended by somebody else: it simply stops. */
class Stopped extends Error {}

export type EraseMode = 'ready' | 'stopped';
export type ErasePhase = 'checking' | 'erasing' | 'looking' | 'done' | 'failed' | 'unknown' | 'refused';

/** The whole disk under a volume, as the Mac describes it. Two disks of one model are the same here: these never tell disks apart. */
export interface WholeSeen {
  media: string | null;
  size: number;
  internal: boolean | null;
  removable: boolean | null;
  virtual: string | null;
  bus: string | null;
  content: string | null;
  solid: boolean | null;
}

/** A volume as it was read by its id: what says which disk it is (the id) and everything that must not contradict it. */
export interface Seen {
  uuid: string;
  device: string;
  mount: string;
  name: string | null;
  fsType: string | null;
  size: number;
  readOnly: boolean;
  /** The partition's id (for a volume of a container: its store's); null: the Mac says none, and it must stay so. */
  partUuid: string | null;
  whole: string;
  disk: WholeSeen;
  /** The kernel's device number of the mount, and the mark the guards tell volumes apart by. */
  dev: number;
  mark: string;
  /** Whether it holds a copy of a library (then the tick is asked), and by which of the three ways (`libraryCopy`). */
  holds: boolean;
  copy?: 'library' | 'folder' | 'move' | null;
  used: number;
}

export interface EraseRecord {
  id: string;
  phase: ErasePhase;
  mode: EraseMode;
  target: Seen;
  newName: string;
  format: EraseFormat;
  /** The very arguments given to the Mac's tool (set with `erasing`). */
  argv?: string[];
  /** Every id the Mac's list held right before the act, each with its name. */
  census?: { id: string; name: string | null }[];
  boot?: number | null;
  startedAt: number;
  actAt?: number;
  lookAt?: number;
  endedAt?: number;
  toolEnd?: { seen: boolean; code?: number | null; at?: number };
  code?: string;
  data?: Record<string, string | number>;
  /** The Mac's own words. */
  said?: string;
  result?: { uuid: string; mount: string; name: string; fsType: string | null; partKept: 'yes' | 'no' | 'not said'; device?: string };
  /** What the last look showed while the end is not known. */
  missing?: string[];
  unchanged?: boolean;
  notes: string[];
  times: Record<string, number>;
}

/** Everything the erase asks of the rest of the app, handed in by the server (a test hands in fakes). */
export interface EraseWorld {
  settings: () => { libraryRoot?: string | null; libraryDisks?: { root: string; name: string }[] };
  /** The volume ids on file for the library's disks (StackManager.rememberedDisks). */
  filed: () => { root: string; uuid: string }[];
  holds: () => string[];
  engines: () => { phase: string; busy: boolean };
  /** Stop everything working in this process right now. */
  quietWorking: () => 'stopping' | 'starting' | null;
  /** A disconnect, Connect, a rename or "Connected, start everything" on its way: its own code. */
  disksBusy: () => string | null;
  movesRunning: () => boolean;
  /** An update installing, or waiting to restart. */
  updateBusy: () => boolean;
  organize: { phase: () => string; onDisk: (mount: string) => boolean; forget: (mount: string) => void };
  /** qBittorrent's list, really read, each torrent's folders as the Mac's paths. Throws when not read. */
  torrents: () => Promise<{ hash: string; name: string; tracker?: string | null; paths: string[] }[]>;
  /**
   * The torrent is a private site's (the server asks `fromSite` of every installed site); null: could not find out
   * (counts as a site's).
   */
  isSite: (t: { hash: string; tracker?: string | null }) => Promise<boolean | null>;
  /** Sonarr's and Radarr's root folders as the Mac's paths. Throws when either was not read. */
  rootFolders: () => Promise<string[]>;
  /** Plex's library folders; null: Plex is not connected in the app. Throws when it did not answer. */
  plexFolders: () => Promise<string[] | null>;
  /** Takes the folders `pick` names out of every Plex library (plex/dropfolders.ts); null: Plex is not connected. Throws `busy` while another such change runs. */
  plexDrop?: (pick: (folder: string) => boolean, opts?: DropOptions) => Promise<DropResult | null>;
  /** The compose file on disk: its containers' names and the Mac's folders they mount (null: not read). */
  compose: () => { containers: string[]; binds: string[] } | null;
  /** Every folder something of the app, the engines or Plex runs from or keeps its data in. */
  appFolders: () => string[];
  /** Why the library's list of disks may not change now (routes/api.ts `libraryLocked`). */
  locked: () => string | null;
}

interface LibSeen {
  root: string;
  mount: string;
  uuid: string;
  name: string | null;
  dev: number;
  device: string;
  wholes: string[];
  used: number;
}
interface Survey {
  seen: Seen;
  entry: ListedVolume;
  list: ListedVolume[];
  mounts: Disk[];
  libs: LibSeen[];
  formats: string[];
  taken: string[] | null;
  libNames: string[];
  boot: number;
  notes: string[];
}
interface Look {
  id: string;
  key: string;
  at: number;
  state: 'reading' | 'ready' | 'refused';
  code?: string;
  data?: Record<string, string | number>;
  repeated?: boolean;
  token?: string;
  used?: boolean;
  mode?: EraseMode;
  seen?: Seen;
  show?: Record<string, unknown>;
  libNames?: string[];
}

const CHECK_LIMIT = 4 * 60_000;
const TOOL_WAIT = 10 * 60_000;
const LOOK_LIMIT = 30 * 60_000;
const TOKEN_LIFE = 10 * 60_000;
const DISCONNECTED = 'disks.disconnected';
/** The erase sheet's "Remove it from Plex": its saved phase (one record: the run that works, or how the last one ended). */
export const PLEX_REMOVE = 'disks.erase.plexRemove';
/** How long that removal may work before it is said as not answered (each of its waits on Plex has its own limit too). */
const PLEX_REMOVE_LIMIT = 4 * 60_000;

/**
 * "Remove it from Plex" from the erase sheet, saved before Plex is asked (rule 1) and worked on in the background (rule
 * 8: away from home a request lives 100 seconds, and Plex can take longer). `end`: done — the folder is out of Plex (or
 * was not there); left — Plex still lists it (`why`); no_answer — Plex did not answer, so the folder may still be listed;
 * not_connected — Plex is not connected in the app; busy — another change of Plex's folders was running, nothing was tried.
 */
export interface PlexRemoveRecord {
  id: string;
  /** The disk's volume id and the folder, as the tap named them. */
  key: string;
  folder: string;
  /** The owner's yes to giving the library the library disk's folder first (for a library's only folder). */
  give: boolean;
  phase: 'working' | 'ended';
  startedAt: number;
  endedAt?: number;
  end?: 'done' | 'left' | 'no_answer' | 'not_connected' | 'busy';
  /** `cut`: a restart of Core came in the middle, and Plex still lists the folder. */
  why?: LeftWhy | 'cut';
  /** For a library's only folder: the library's name, and the folder it can be given first (null: none). */
  library?: string;
  canGive?: string | null;
  /** Ended by the look after a restart of Core, not by the run itself. */
  afterRestart?: boolean;
}
/** The refusals that say "ask again in a few minutes": the third in a row for one disk says that waiting will not mend it. */
const AGAIN = ['erase_unknown', 'erase_mac_silent', 'erase_names_unknown', 'erase_engines_silent'];

export class DiskErase {
  constructor(
    private state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void },
    private world: EraseWorld,
    private log: (m: string) => void,
  ) {}

  // ── The Mac's side: every one a private member, replaced in tests. Nothing else in this file reaches the Mac. ──

  /**
   * One question to a program of the Mac that only reads, with its limit. Never throws: `code` null is "no answer"
   * (late, not there, could not run). Of the Mac's disk tool only the verbs that read are let through.
   */
  private ask = (cmd: string, args: string[], ms: number): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      if (cmd === 'diskutil' && !['info', 'list', 'listFilesystems', 'apfs'].includes(args[0])) return resolve({ code: null, out: '' });
      execFile(cmd === 'docker' ? (findDocker() ?? 'docker') : cmd, args, { timeout: ms, maxBuffer: 8 << 20, ...(cmd === 'docker' ? { env: dockerEnv() } : {}) }, (err, out) => {
        const e = err as (Error & { code?: unknown; killed?: boolean }) | null;
        resolve({ code: !e ? 0 : typeof e.code === 'number' && !e.killed ? e.code : null, out: String(out ?? '') });
      });
    });
  /** The Mac's disk tool, for the one command that deletes: called by `act` and by nothing else. No limit: it is never killed. */
  private eraseTool = (argv: string[]): Promise<{ code: number | null; said: string }> =>
    new Promise((resolve) => {
      execFile('diskutil', argv, { maxBuffer: 1 << 20 }, (err, out, errOut) => {
        const code = (err as { code?: unknown } | null)?.code;
        resolve({ code: !err ? 0 : typeof code === 'number' ? code : null, said: `${errOut ?? ''}\n${out ?? ''}`.trim() });
      });
    });
  private now = (): number => Date.now();
  private wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref?.());
  private isMount = volumeMounted;
  private exists = (p: string): boolean => fs.existsSync(p);
  private realpath = (p: string): string => fs.realpathSync(p);
  /** The kernel's device number of a path, through links (null: it cannot be read). */
  private statDev = (p: string): number | null => {
    try {
      return fs.statSync(fs.realpathSync(p)).dev;
    } catch {
      return null;
    }
  };
  /** What tells one volume from another at the same mount (the guards' `volumeMark`; null: it cannot be read). */
  private mark = (mount: string): string | null => {
    try {
      const top = fs.statSync(mount);
      let folder = '-';
      try {
        const f = fs.statSync(path.join(mount, 'CineHarbor'));
        folder = `${f.ino}:${f.birthtimeMs}`;
      } catch {
        /* no CineHarbor folder on it */
      }
      return `${top.ino}:${top.birthtimeMs}/${folder}`;
    } catch {
      return null;
    }
  };
  /** The names in a folder (null: it cannot be read). */
  private names = (dir: string): string[] | null => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return null;
    }
  };
  /** What the disk's CineHarbor folder holds (the files on the disk itself; see `libraryCopy`). */
  private copyRead = readCopy;
  /** The marker that keeps macOS from indexing a disk (system/spotlight.ts): it asks itself whether the disk is there. */
  private noIndex = markNow;
  private openDir = (root: string): { closeSync: () => void } => fs.opendirSync(root);
  /** The gate of the copies (`ERASE_LIBRARY_COPIES`: open). A private member so that a test can close it. */
  private copies = ERASE_LIBRARY_COPIES;

  // ── Memory only ──
  private looks = new Map<string, Look>();
  /** One read of the Mac for the looks at a time: the next look waits for the one before it. */
  private turn: Promise<unknown> = Promise.resolve();
  private listShare: { at: number; p: Promise<ListedVolume[] | null> } | null = null;
  private again = new Map<string, number>();
  /** The record this process is working on (a record nobody here works on is only looked at after `resume`). */
  private flight: string | null = null;
  private handles = new Map<string, { dir: { closeSync: () => void }; dev: number | null }>();
  private handleNotes = { opened: 0, failed: 0, early: 0 };
  private lateLook: { at: number; p: Promise<void> } | null = null;
  /** The "Remove it from Plex" this process works on (a saved `working` nobody here works on is looked at by `resume`). */
  private plexRun: string | null = null;
  private plexLimit = PLEX_REMOVE_LIMIT;

  // ── Reading the Mac ──

  private timed = async <T>(t: Record<string, number>, label: string, p: Promise<T>): Promise<T> => {
    const from = Date.now();
    try {
      return await p;
    } finally {
      t[label] = (t[label] ?? 0) + (Date.now() - from);
    }
  };
  private info = async (id: string): Promise<Dict | null> => {
    const r = await this.ask('diskutil', ['info', '-plist', id], 15_000);
    return r.code === 0 ? dict(parsePlist(r.out)) : null;
  };
  private readList = (): Promise<ListedVolume[] | null> =>
    readDiskList((args) =>
      this.ask('diskutil', args, 20_000).then((r) => {
        if (r.code !== 0) throw new Error('no answer');
        return r.out;
      }),
    );
  /** What the kernel shows mounted, with each mount's device, used space and whether it is open for reading only (null: not read). */
  private mounts = async (): Promise<Disk[] | null> => {
    const [df, mount] = await Promise.all([this.ask('df', ['-kP'], 10_000), this.ask('mount', [], 10_000)]);
    return df.code === 0 && mount.code === 0 ? parseDf(df.out, parseMount(mount.out)) : null;
  };
  /** When the Mac itself started, in seconds (null: not read). */
  private bootTime = async (): Promise<number | null> => {
    const r = await this.ask('sysctl', ['-n', 'kern.boottime'], 5_000);
    const m = r.code === 0 ? /sec\s*=\s*(\d+)/.exec(r.out) : null;
    return m ? Number(m[1]) : null;
  };

  private rec = (): EraseRecord | null => this.state.get<EraseRecord>(ERASE);
  private notes = (): EraseNote[] => this.state.get<EraseNote[]>(ERASE_PENDING) ?? [];
  private roots = (): string[] => {
    const st = this.world.settings();
    return [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)].filter((r): r is string => !!r);
  };

  /**
   * The notes that still stand. A note goes when the Mac itself has restarted since it was written (whatever the Mac
   * was doing to that disk, it does no more); a start time that cannot be read leaves every note standing.
   */
  async freshNotes(): Promise<EraseNote[]> {
    const notes = this.notes();
    if (!notes.length) return notes;
    const boot = await this.bootTime();
    // Read again after the wait (rule 3): a note written meanwhile is kept.
    const left = this.notes().filter((n) => boot === null || boot * 1000 <= n.at);
    if (left.length !== this.notes().length) {
      this.state.set(ERASE_PENDING, left);
      this.log('Disk erase: the Mac has restarted since an erase whose end was never seen — its disk is an ordinary disk again');
    }
    return left;
  }

  /** Whether an erase is pending for the volume at a mount (the Mac's list not read: yes — a doubt refuses). */
  async pendingAt(mount: string): Promise<boolean> {
    const notes = await this.freshNotes();
    if (!notes.length) return false;
    const l = await this.readList();
    const e = l?.find((v) => v.mountPoint === mount);
    return !l || !e || notes.some((n) => noteCovers(n, l, e));
  }

  // ── B6: when an erase may run. Synchronous: read with no wait before whatever rests on it. ──

  private calm(): EraseMode {
    const w = this.world;
    const not = (now: string): never => refuse('erase_not_calm', { now });
    if (this.state.get(DISCONNECTED)) not('disconnected');
    const busy = w.disksBusy();
    if (busy) refuse(busy);
    const mig = this.state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
    if (['copying', 'paused', 'copied', 'switching'].includes(mig?.phase ?? '')) not('move');
    // A move that stopped half-way (also one in `error`) still owns its two disks.
    if (mig && ((mig.phase && !['idle', 'done'].includes(mig.phase)) || mig.engineHold || mig.plexStopped)) refuse('erase_move_unfinished');
    if (w.movesRunning()) not('itemMoves');
    // The engines' host being moved (stack/hostswitch.ts): its last step lets go of its hold with the engines starting.
    if (((p) => !!p && p !== 'done')(this.state.get<{ phase?: string }>('host.switch')?.phase)) not('hostMove');
    if (w.updateBusy()) not('update');
    const q = this.state.get<{ phase?: string; short?: unknown }>('quiet.all');
    const phase = q?.phase ?? 'idle';
    const holds = w.holds();
    const working = w.quietWorking();
    if (phase === 'waiting') not('stopWaiting');
    if (phase === 'stopping' || working === 'stopping') not('stopping');
    if (phase === 'starting' || working === 'starting') not('starting');
    if (phase === 'idle') {
      if (holds.length) not('held');
      const e = w.engines();
      if (e.phase === 'ready' && !e.busy) return 'ready';
      return not(e.phase === 'starting' || e.busy ? 'enginesStarting' : 'engines');
    }
    // Stopped by "Stop everything", and by nothing else; never during a short break.
    if (phase !== 'stopped') not('held');
    if (q?.short) not('shortBreak');
    if (holds.length !== 1 || holds[0] !== 'stop_everything') not('held');
    return 'stopped';
  }

  // ── B3: the library is proved to be somewhere else ──

  private async libraryProof(l: ListedVolume[], mounts: Disk[], mode: EraseMode, t: Record<string, number>): Promise<LibSeen[]> {
    const notSeen = mode === 'stopped' ? 'erase_library_not_seen_stopped' : 'erase_library_not_seen';
    const filed = this.world.filed();
    const out: LibSeen[] = [];
    for (const root of this.roots()) {
      const mount = mountOfRoot(root);
      if (!mount) {
        // The library on the Mac's own disk needs no id; a link from there to an outside disk has none and can get none.
        let real: string;
        try {
          real = this.realpath(root);
        } catch {
          return refuse(notSeen);
        }
        if (mountOfRoot(real)) refuse('erase_library_link');
        continue;
      }
      const uuid = filed.find((f) => f.root === root)?.uuid;
      if (!uuid) refuse('erase_library_id_missing');
      // A path that is no mount is a folder on the Mac's own disk: the Mac is not even asked about it.
      if (!this.isMount(root)) refuse(notSeen);
      const dev = this.statDev(mount);
      const mark = this.mark(mount);
      const i = await this.timed(t, 'libraryByMount', this.info(mount));
      const df = mounts.find((m) => m.mountPoint === mount);
      if (!i || dev === null || mark === null || !df) return refuse(notSeen);
      if (str(i.MountPoint) !== mount || !sameVolumeId(str(i.VolumeUUID), uuid) || df.device !== `/dev/${str(i.DeviceIdentifier)}`) refuse(notSeen);
      // The same volume after the answer as before it: the answer is about what is there now.
      if (this.statDev(mount) !== dev || this.mark(mount) !== mark || !this.isMount(root)) refuse(notSeen);
      const entries = l.filter((v) => sameVolumeId(v.uuid, uuid));
      if (entries.length !== 1 || entries[0].mountPoint !== mount) refuse(notSeen);
      // Down to real disks, through every store; each of them counts as a library disk.
      const wholes = physOf(entries[0]);
      for (const w of wholes) {
        const wi = await this.timed(t, 'libraryWhole', this.info(w));
        if (!wi) return refuse(notSeen);
        if (str(wi.VirtualOrPhysical) !== 'Physical' || !/^disk\d+$/.test(w) || l.some((v) => v.whole === w && v.stores?.length)) refuse('erase_library_set');
      }
      out.push({ root, mount, uuid: uuid!, name: str(i.VolumeName), dev, device: df.device, wholes, used: df.usedBytes });
    }
    return out;
  }

  // ── B2: the target, read from the Mac by its id ──

  private async readTarget(key: string, l: ListedVolume[], mounts: Disk[], t: Record<string, number>): Promise<{ seen: Seen; entry: ListedVolume }> {
    if (!eraseIdForm(key)) refuse('erase_id_form');
    const i = await this.timed(t, 'targetById', this.info(key));
    if (!i) return refuse('erase_mac_silent');
    const device = str(i.DeviceIdentifier);
    const mount = str(i.MountPoint);
    // Erased only while mounted, and only when the answer is about the id that was asked.
    if (!sameVolumeId(str(i.VolumeUUID), key) || !device || !mount || !mount.startsWith('/Volumes/')) return refuse('erase_unknown');
    const entries = l.filter((v) => sameVolumeId(v.uuid, key));
    const twin = eraseTwin(l, key, entries[0] ? partIdOf(l, entries[0]) : null, str(i.FilesystemType));
    if (twin) refuse(twin);
    const entry = entries[0];
    // The list and the answer by id must name one volume at one place.
    if (!entry || entry.device !== device || entry.mountPoint !== mount) return refuse('erase_unknown');
    if (entry.external !== true) refuse('erase_not_external');
    const shape = eraseShape(l, entry);
    if (shape) refuse(shape);
    const whole = physOf(entry)[0];
    const wi = await this.timed(t, 'wholeDisk', this.info(whole));
    if (!wi) return refuse('erase_mac_silent');
    const df = mounts.find((m) => m.mountPoint === mount);
    const dev = this.statDev(mount);
    const mark = this.mark(mount);
    // The kernel must show the same device at that mount as the Mac's tool said.
    if (!df || df.device !== `/dev/${device}` || dev === null || mark === null || !this.isMount(mount)) return refuse('erase_unknown');
    // Whether it holds a copy of a library: the one answer the card's row gives too, read here at the question and at
    // both reads of the check. A folder that could not be read is "could not find out": no tick stands in for it.
    const copy = libraryCopy(mount, key, moveSourceOf(this.state), this.copyRead);
    if (copy === 'unknown') return refuse('erase_unknown');
    const seen: Seen = {
      uuid: key.toUpperCase(),
      device,
      mount,
      name: str(i.VolumeName),
      fsType: str(i.FilesystemType),
      size: typeof i.TotalSize === 'number' ? i.TotalSize : 0,
      readOnly: df.readOnly,
      partUuid: partIdOf(l, entry),
      whole,
      disk: {
        media: str(wi.MediaName),
        size: typeof wi.TotalSize === 'number' ? wi.TotalSize : 0,
        internal: bool(wi.Internal),
        removable: bool(wi.RemovableMediaOrExternalDevice),
        virtual: str(wi.VirtualOrPhysical),
        bus: str(wi.BusProtocol),
        content: str(wi.Content),
        solid: bool(wi.SolidState),
      },
      dev,
      mark,
      holds: copy !== null,
      copy,
      used: df.usedBytes,
    };
    return { seen, entry };
  }

  /** B3c: the target is none of the library's disks, by every measure there is. */
  private notLibrary(seen: Seen, libs: LibSeen[]): void {
    const filed = this.world.filed();
    const is =
      filed.some((f) => sameVolumeId(f.uuid, seen.uuid) || sameVolumeId(f.uuid, seen.partUuid)) ||
      libs.some((b) => b.wholes.includes(seen.whole) || under(seen.mount, b.mount) || under(b.mount, seen.mount) || b.dev === seen.dev || b.device === `/dev/${seen.device}`) ||
      this.roots().some((r) => under(r, seen.mount) || under(seen.mount, r));
    if (is) refuse('erase_is_library');
  }

  /** B4: never the Mac's own disk, anything the app runs from, a backup disk of the Mac, a disk image. Positive proof only. */
  private async notTheMacs(seen: Seen, entry: ListedVolume, l: ListedVolume[], mounts: Disk[], t: Record<string, number>): Promise<void> {
    const d = seen.disk;
    if (d.internal !== false || d.removable !== true || d.virtual !== 'Physical' || !d.bus || d.bus === 'Disk Image' || entry.external !== true) refuse('erase_not_external');
    for (const f of ['/', '/System/Volumes/Data', os.homedir(), ...this.world.appFolders()]) {
      if (!this.exists(f)) continue;
      const dev = this.statDev(f);
      // By the kernel's device number, never by the path: a link leads anywhere.
      if (dev === null || dev === seen.dev) refuse('erase_holds_app_data');
    }
    const rootDisk = /^\/dev\/(disk\d+)/.exec(mounts.find((m) => m.mountPoint === '/')?.device ?? '')?.[1];
    const rootEntries = rootDisk ? l.filter((v) => v.whole === rootDisk) : [];
    if (!rootDisk || !rootEntries.length) refuse('erase_unknown');
    if ([rootDisk!, ...rootEntries.flatMap(physOf)].includes(seen.whole)) refuse('erase_holds_app_data');
    const [tm, apfs] = await Promise.all([this.timed(t, 'tmutil', this.ask('tmutil', ['destinationinfo', '-X'], 15_000)), this.timed(t, 'apfsList', this.ask('diskutil', ['apfs', 'list', '-plist'], 15_000))]);
    const top = this.names(seen.mount);
    const dl = tm.code === 0 ? dict(parsePlist(tm.out))?.Destinations : null;
    const dests = Array.isArray(dl) ? dl.map(dict) : null;
    const cl = apfs.code === 0 ? dict(parsePlist(apfs.out))?.Containers : null;
    const roles = Array.isArray(cl) ? cl.flatMap((c) => list(dict(c)?.Volumes)).map(dict) : null;
    const isBackup = dests?.some((x) => str(x?.MountPoint) === seen.mount) || roles?.some((v) => str(v?.DeviceIdentifier) === seen.device && list(v?.Roles).includes('Backup')) || top?.includes('Backups.backupdb');
    if (isBackup) refuse('erase_backup_disk');
    // A backup disk the Mac has and does not place, or nothing at all that could be read: it may be this one.
    if (dests?.some((x) => str(x?.Kind) === 'Local' && !str(x?.MountPoint)) || (!dests && (!roles || !top))) refuse('erase_backup_unknown');
  }

  /** B5: nothing uses the disk now. Every user that did not answer is a refusal. */
  private async unused(seen: Seen, mode: EraseMode, notes: string[], t: Record<string, number>): Promise<void> {
    const w = this.world;
    const mount = seen.mount;
    if (['scanning', 'identifying', 'applying'].includes(w.organize.phase()) || w.organize.onDisk(mount)) refuse('erase_organize');
    const silent = mode === 'stopped' ? 'erase_engines_not_stopped' : 'erase_engines_silent';
    const docker = async () => {
      const ps = await this.timed(t, 'docker', this.ask('docker', ['ps', '-a', '--format', '{{.Names}} {{.State}}'], 20_000));
      const compose = w.compose();
      if (ps.code !== 0 || !compose) return refuse(silent);
      const states = new Map(ps.out.split('\n').map((x) => x.trim().split(/\s+/)).filter((x) => x.length === 2 && x[0].startsWith('cineharbor-')).map((x) => [x[0], x[1]] as const));
      // Stopped by the app: the engines cannot answer, so they are proved not to run — every one of them, exactly "exited".
      if (mode === 'stopped' && (!compose.containers.length || compose.containers.some((c) => states.get(c) !== 'exited'))) refuse('erase_engines_not_stopped');
      if (!states.size) return refuse(silent);
      // What the containers really mount (a stopped container still answers), and what the compose file says.
      const ins = await this.timed(t, 'docker', this.ask('docker', ['inspect', '--format', '{{range .Mounts}}{{println .Source}}{{end}}', ...states.keys()], 20_000));
      if (ins.code !== 0) return refuse(silent);
      // Each without the slashes at its end ("/Volumes/" is /Volumes); "/" is then nothing at all, and is above every mount.
      const binds = [...ins.out.split('\n').map((x) => x.trim()).filter(Boolean), ...compose.binds].map((x) => x.replace(/\/+$/, ''));
      // A folder on the disk, or a folder above its mount (a container that sees all of /Volumes sees this disk).
      if (binds.some((b) => b === '' || under(b, mount) || under(mount, b))) refuse('erase_used_by_mount');
    };
    const engines = async () => {
      const [torrents, folders] = await Promise.all([within(w.torrents(), 30_000), within(w.rootFolders(), 30_000)]).catch(() => refuse('erase_engines_silent'));
      // A path still inside the engines (`/disks/<slug>…` of a disk no longer in the library, taken out by hand): which
      // disk it is on cannot be told, so it counts as this one (rule 5).
      const on = torrents.filter((x) => x.paths.some((p) => under(p, mount) || p === '/disks' || p.startsWith('/disks/')));
      if (on.length) {
        // "Could not find out" counts as a private site's: such a download must go on seeding. The refusal's code and its
        // count's key are the installed site's stored names (`names()`: the same bytes as before the split).
        const site = (await Promise.all(on.map((x) => w.isSite(x).catch(() => null)))).map((h) => h !== false);
        const n = site.filter(Boolean).length;
        if (n) refuse(names().eraseCode, { n: on.length, [names().eraseCount]: n, name: on[site.indexOf(true)].name });
        refuse(on.length === 1 ? 'erase_used_by_download' : 'erase_used_by_downloads', { n: on.length, name: on[0].name });
      }
      const folder = folders.find((f) => under(f, mount));
      if (folder) refuse('erase_used_by_rootfolder', { folder });
    };
    const plex = async () => {
      const folders = await within(w.plexFolders(), 30_000).catch(() => refuse('erase_plex_silent'));
      if (!folders) return void notes.push('Plex not asked: not connected');
      const on = folders.find((f) => under(f, mount) || (this.exists(f) && this.statDev(f) === seen.dev));
      // `offer`: the sheet may offer "Remove it from Plex" — only for a folder under this disk's own mount point (one
      // found through a link is said, never offered). The disk is none of the library's: that refusal comes first.
      if (on) refuse('erase_used_by_plex', { folder: on, ...(under(on, mount) ? { offer: 1 } : {}) });
    };
    const plexStopped = async () => {
      const r = await this.timed(t, 'pgrep', this.ask('pgrep', ['-f', PLEX_PROC], 10_000));
      // Only "ended with 1 and printed nothing" is "not there"; a hit, any other end, no answer: not proved.
      if (r.code !== 1 || r.out.trim()) refuse('erase_plex_not_stopped');
    };
    if (mode === 'stopped') {
      await Promise.all([docker(), plexStopped()]);
      notes.push('the engines and Plex not asked: proved not running');
    } else await Promise.all([docker(), engines(), plex()]);
  }

  /** Everything read from the Mac for one disk, in the order of the check (its steps 3 to 8). Throws the refusal. */
  private async survey(key: string, mode: EraseMode, t: Record<string, number>, shared = false): Promise<Survey> {
    const notes: string[] = [];
    const boot = await this.timed(t, 'sysctl', this.bootTime());
    if (boot === null) return refuse('erase_mac_silent');
    const [l, mounts] = await Promise.all([this.timed(t, 'list', shared ? this.sharedList() : this.readList()), this.mounts()]);
    this.wholeList(l, mounts);
    const twinOf = libraryTwin(l!, this.world.filed());
    if (twinOf) refuse('erase_twin_library', { name: mountOfRoot(twinOf)?.slice('/Volumes/'.length) ?? twinOf });
    const libs = await this.libraryProof(l!, mounts!, mode, t);
    const { seen, entry } = await this.readTarget(key, l!, mounts!, t);
    // The settings name no library at all, and this disk holds a library's files: there is nothing to prove it is not
    // the library itself (the proof above had no disk to find elsewhere). "Could not find out" means "do not".
    if (!this.roots().length && (seen.copy === 'library' || seen.copy === 'folder')) refuse('erase_unknown');
    await Promise.all([Promise.resolve().then(() => this.notLibrary(seen, libs)), this.notTheMacs(seen, entry, l!, mounts!, t), this.unused(seen, mode, notes, t)]);
    const fs0 = await this.timed(t, 'formats', this.ask('diskutil', ['listFilesystems', '-plist'], 15_000));
    const fl = fs0.code === 0 ? parsePlist(fs0.out) : null;
    if (!Array.isArray(fl)) return refuse('erase_mac_silent');
    const formats = fl.map((x) => str(dict(x)?.Personality)).filter((x): x is string => !!x);
    const st = this.world.settings();
    const libNames = [...new Set([...libs.flatMap((b) => [b.mount.slice('/Volumes/'.length), b.name ?? '']), ...this.roots().map((r) => mountOfRoot(r)?.slice('/Volumes/'.length) ?? ''), ...(st.libraryDisks ?? []).map((d) => d.name)].filter(Boolean))];
    return { seen, entry, list: l!, mounts: mounts!, libs, formats, taken: this.takenNow(l!, mounts!), libNames, boot, notes };
  }

  /** A list is a list: read, whole, saying which disks are outside, and holding every volume the kernel shows mounted. */
  private wholeList(l: ListedVolume[] | null, mounts: Disk[] | null): void {
    if (!l || !mounts || !namesWhole(l) || l.some((v) => v.external === null)) return refuse('erase_unknown');
    const lacks = mounts.filter((m) => m.mountPoint.startsWith('/Volumes/')).some((m) => !l.some((v) => v.mountPoint === m.mountPoint && `/dev/${v.device}` === m.device));
    if (lacks) refuse('erase_unknown');
  }

  /** Every name in use now: the Mac's list, and whatever stands in /Volumes, a leftover folder too (null: not known). */
  private takenNow(l: ListedVolume[], mounts: Disk[]): string[] | null {
    const listed = namesTaken(l, mounts);
    const there = this.names('/Volumes');
    return listed && there ? [...listed, ...there] : null;
  }

  /** The list for the looks: two looks asked together (two devices, two taps) read the Mac's list once. Five seconds, no more. */
  private sharedList(): Promise<ListedVolume[] | null> {
    if (!this.listShare || Date.now() - this.listShare.at > 5_000) this.listShare = { at: Date.now(), p: this.readList() };
    return this.listShare.p;
  }

  /** Counts the "ask again" refusals in a row for one disk; any other outcome begins the count again. */
  private repeated(key: string, code: string | null): boolean {
    const k = key.toUpperCase();
    if (!code || !AGAIN.includes(code)) {
      this.again.delete(k);
      return false;
    }
    const n = (this.again.get(k) ?? 0) + 1;
    this.again.set(k, n);
    return n >= 3;
  }

  // ── B7: the question — a look in the background, and a token ──

  /** Answers at once with the look's id; the Mac is read in the background (90 seconds at most). */
  look(key: string): { look: string } {
    const now = this.now();
    for (const [id, x] of this.looks) if (now - x.at > TOKEN_LIFE) this.looks.delete(id);
    while (this.looks.size >= 4) this.looks.delete(this.looks.keys().next().value!);
    const look: Look = { id: crypto.randomBytes(8).toString('hex'), key: String(key), at: now, state: 'reading' };
    this.looks.set(look.id, look);
    const read = async () => {
      try {
        const mode = this.calm();
        const s = await within(this.survey(look.key, mode, {}, true), 90_000).catch((err) => (err instanceof EraseRefusal ? Promise.reject(err) : refuse(err instanceof Error && err.message === 'timed out' ? 'erase_mac_silent' : 'erase_unknown')));
        this.notNamedLikeLibrary(s);
        const notes = await this.freshNotes();
        const offer = eraseOffer(s.list, s.entry, { reason: s.seen.readOnly ? 'read_only' : null, fsType: s.seen.fsType, holds: s.seen.holds }, notes, this.copies);
        if (offer && 'why' in offer) refuse(offer.why);
        if (s.taken === null) refuse('erase_names_unknown');
        Object.assign(look, { state: 'ready', mode, seen: s.seen, libNames: s.libNames, token: crypto.randomBytes(16).toString('hex'), show: this.shown(s) });
        this.repeated(look.key, null);
      } catch (err) {
        const r = err instanceof EraseRefusal ? err : new EraseRefusal('erase_unknown');
        Object.assign(look, { state: 'refused', code: r.code, data: r.data, repeated: this.repeated(look.key, r.code) });
      }
    };
    // One look reads the Mac at a time; a look that throws ends as a refusal above, so the chain never breaks.
    this.turn = this.turn.then(read).catch(() => {});
    return { look: look.id };
  }

  /**
   * A disk that bears a library disk's name is renamed first, from its row: the owner is never asked to type his
   * library disk's name in order to erase something. The card's row offers no erase for it, by the same comparison
   * (`namedLike`); this is the rule for a question made by hand, and for a name that changed since the row was read —
   * of the asked disk or of a library disk. Its own code: nothing here is about two disks with one mark.
   */
  private notNamedLikeLibrary(s: Survey): void {
    const like = namedLike(s.seen.name, s.libNames);
    if (like) refuse('erase_name_like_library', { name: like });
  }

  /** What the owner is shown before he answers: read from the disk at this look and from nowhere else. */
  private shown(s: Survey): Record<string, unknown> {
    const { seen } = s;
    const libHolds = s.libs.reduce((n, b) => n + b.used, 0);
    const mig = this.state.get<{ phase?: string; sourceUuid?: string; finishedAt?: string }>('migrate');
    const fmt = (kind: 'ssd' | 'hdd') => {
      const f = eraseFormat(seen.disk.solid, kind, seen.disk.content, seen.fsType);
      if ('refused' in f) return { why: f.refused };
      if ('ask' in f) return { why: 'erase_unknown' };
      return s.formats.includes(f.format) ? { format: f.format, reason: f.why } : { why: 'erase_format_missing', data: { format: f.format } };
    };
    const twin = s.list.some((v) => v !== s.entry && v.mountPoint && v.external === true && v.content !== 'EFI' && (v.name ?? '') === (seen.name ?? '') && v.sizeBytes === s.entry.sizeBytes);
    return {
      // A name of nothing but spaces is shown, and confirmed, as no name.
      name: seen.name?.trim() ? seen.name : null,
      mount: seen.mount,
      size: seen.size,
      fsType: seen.fsType,
      readOnly: seen.readOnly,
      // Only the Mac's plain "yes" makes an SSD; otherwise the owner is asked, with the likelier answer marked.
      kind: seen.disk.solid === true ? 'ssd' : null,
      kindLikely: likelyKind(seen.fsType, seen.size),
      formats: { ssd: fmt('ssd'), hdd: seen.disk.solid === true ? null : fmt('hdd') },
      used: seen.used,
      almostEmpty: seen.used < 1e9,
      holdsCopy: seen.holds,
      // Which of the three ways says so: the warning's words go by it.
      copyBy: seen.holds ? (seen.copy ?? 'library') : null,
      libHolds: seen.holds ? libHolds : null,
      moreHere: seen.holds && seen.used > libHolds,
      moveEnded: mig?.phase === 'done' && sameVolumeId(mig.sourceUuid, seen.uuid) ? (mig.finishedAt ?? null) : null,
      sameAsOther: twin,
      proposedName: proposeName({ libNames: s.libNames, taken: s.taken }),
    };
  }

  /** A look's answer, only to whoever names that look: no request gets another look's token. */
  lookView(id: string): Record<string, unknown> | null {
    const x = this.looks.get(id);
    if (!x || this.now() - x.at > TOKEN_LIFE) return null;
    return { id: x.id, state: x.state, ...(x.state === 'refused' ? { code: x.code, data: x.data, repeated: x.repeated } : {}), ...(x.state === 'ready' && !x.used ? { token: x.token, show: x.show } : {}) };
  }

  // ── B11: the machine ──

  /**
   * The owner's answer. One synchronous stretch: the token is taken, the answer checked against what Core itself read,
   * "no other erase", "calm" and the record's write — the Mac is asked nothing here. The check runs in the background.
   */
  start(body: { token?: unknown; typed?: unknown; name?: unknown; kind?: unknown; knowsCopy?: unknown }): { ok: true; id: string } {
    const look = [...this.looks.values()].find((x) => x.token && x.token === body.token);
    // Taken once, before anything else: a second tap, a replayed request and an old page all end here.
    if (!look || look.used || look.state !== 'ready' || this.now() - look.at > TOKEN_LIFE) return refuse('erase_question_old');
    look.used = true;
    const seen = look.seen!;
    const typed = String(body.typed ?? '').trim().normalize('NFC');
    // The name as Core read it, never one the page sends; the case of its letters counts.
    // A name of nothing but spaces is no name: typing nothing must never confirm an erase.
    const typedRight = !seen.name?.trim() ? typed.toLowerCase() === 'erase' || typed === 'מחק' : typed === seen.name.trim().normalize('NFC');
    if (!typedRight) refuse('erase_wrong_name');
    if (seen.holds && body.knowsCopy !== true) refuse('erase_copy_not_confirmed');
    const name = String(body.name ?? '');
    const bad = eraseNameWhy(name, { libNames: look.libNames ?? [] });
    if (bad) refuse(bad, { name });
    const f = eraseFormat(seen.disk.solid, typeof body.kind === 'string' ? body.kind : null, seen.disk.content, seen.fsType);
    if ('ask' in f) return refuse('erase_question_old');
    if ('refused' in f) return refuse(f.refused);
    const old = this.rec();
    if (old && ACTIVE.includes(old.phase)) refuse('erase_running');
    // By what the token holds: the list is not read here. The check reads it and judges again.
    if (this.notes().some((n) => sameVolumeId(n.uuid, seen.uuid) || n.whole === seen.whole || (!!n.partUuid && sameVolumeId(n.partUuid, seen.partUuid)))) refuse('erase_pending');
    const mode = this.calm();
    // Asked while everything ran and answered while everything is stopped (or the other way round): what was read
    // for the question was read in another world. The owner asks again.
    if (mode !== look.mode) refuse('erase_question_old');
    if (old) this.toLog(old);
    const rec: EraseRecord = { id: crypto.randomBytes(6).toString('hex'), phase: 'checking', mode, target: seen, newName: name, format: f.format, startedAt: this.now(), notes: [], times: {} };
    this.state.set(ERASE, rec);
    this.flight = rec.id;
    this.log(`Disk erase: checking ${this.diskText(seen)} once more before it is erased and named "${name}"`);
    // Begun after this request's own stretch has ended: the request asks the Mac nothing, not even a first question.
    void Promise.resolve()
      .then(() => this.check(rec.id))
      .catch((err) => {
        if (err instanceof Stopped) return;
        const r = err instanceof EraseRefusal ? err : new EraseRefusal('erase_unknown');
        if (!(err instanceof EraseRefusal)) this.log(`Disk erase: the check failed (${err instanceof Error ? err.message : err}) — nothing was erased`);
        const now = this.rec();
        // Only a record still being checked is ended here: once the act began, nothing may call it "not erased".
        if (now?.id === rec.id && now.phase === 'checking') this.end(now, 'refused', { code: r.code, data: r.data });
      })
      .catch((err) => this.log(`Disk erase: ${err instanceof Error ? err.message : err}`));
    return { ok: true, id: rec.id };
  }

  private diskText = (seen: { name: string | null; size: number }) => (seen.name ? `"${seen.name}"` : `the disk with no name (${Math.round(seen.size / 1e9)} GB)`);

  private toLog(rec: EraseRecord): void {
    const { said: _said, ...rest } = rec;
    this.state.set(ERASE_LOG, [...(this.state.get<EraseRecord[]>(ERASE_LOG) ?? []), rest].slice(-10));
  }

  /** The record of this check, read again after a wait (rule 3): gone, ended, too old or no longer calm — the check stops. */
  private still(id: string): EraseRecord {
    const rec = this.rec();
    if (!rec || rec.id !== id || rec.phase !== 'checking' || this.flight !== id) throw new Stopped();
    if (this.now() - rec.startedAt > CHECK_LIMIT) refuse('erase_mac_silent');
    if (this.calm() !== rec.mode) refuse('erase_not_calm', { now: rec.mode === 'stopped' ? 'starting' : 'stopping' });
    return rec;
  }

  /** B12: the check right before the act. Everything is read again from the Mac and compared with what the owner was asked about. */
  private async check(id: string): Promise<void> {
    let rec = this.still(id);
    const t: Record<string, number> = {};
    const from = Date.now();
    this.openHandles();
    const s = await this.survey(rec.target.uuid, rec.mode, t);
    rec = this.still(id);
    const asked = rec.target;
    const changed = (a: Seen, b: Seen, strict: boolean) => {
      // The device number and the mount may differ between the question and the check (the disk dropped off and came
      // back: an erase by id is not misled by that); between the check's two reads nothing may differ.
      const face = (x: Seen) => JSON.stringify([x.name, x.fsType, x.size, x.readOnly, x.partUuid, x.disk, x.mark, x.holds, ...(strict ? [x.device, x.mount, x.whole, x.dev] : [])]);
      return !sameVolumeId(a.uuid, b.uuid) || face(a) !== face(b) || Math.abs(a.used - b.used) > 1e9;
    };
    if (changed(asked, s.seen, false)) refuse('erase_disk_changed');
    this.notNamedLikeLibrary(s);
    const notes = await this.freshNotes();
    const offer = eraseOffer(s.list, s.entry, { reason: s.seen.readOnly ? 'read_only' : null, fsType: s.seen.fsType, holds: s.seen.holds }, notes, this.copies);
    if (!offer || 'why' in offer) refuse(offer?.why ?? 'erase_unknown');
    if (!s.formats.includes(rec.format)) refuse('erase_format_missing', { format: rec.format });
    const nameWhy = eraseNameWhy(rec.newName, { libNames: s.libNames, taken: s.taken, own: s.seen.name });
    if (nameWhy) refuse(nameWhy, { name: rec.newName });
    // The last re-read, from the very volume about to be erased: the list once more (it gives the census), the volume
    // by its id once more, the kernel's witnesses once more.
    rec = this.still(id);
    const [l2, m2] = await Promise.all([this.timed(t, 'list', this.readList()), this.mounts()]);
    this.wholeList(l2, m2);
    const again = await this.readTarget(asked.uuid, l2!, m2!, t);
    if (changed(s.seen, again.seen, true)) refuse('erase_disk_changed');
    const twinOf = libraryTwin(l2!, this.world.filed());
    if (twinOf) refuse('erase_twin_library', { name: mountOfRoot(twinOf)?.slice('/Volumes/'.length) ?? twinOf });
    for (const b of s.libs) if (l2!.filter((v) => sameVolumeId(v.uuid, b.uuid) && v.mountPoint === b.mount).length !== 1 || this.statDev(b.mount) !== b.dev) refuse(rec.mode === 'stopped' ? 'erase_library_not_seen_stopped' : 'erase_library_not_seen');
    this.notLibrary(again.seen, s.libs);
    const nameNow = eraseNameWhy(rec.newName, { libNames: s.libNames, taken: this.takenNow(l2!, m2!), own: again.seen.name });
    if (nameNow) refuse(nameNow, { name: rec.newName });
    const census = l2!.flatMap((v) => [v.uuid, v.partUuid].filter((x): x is string => !!x).map((x) => ({ id: x, name: v.name })));
    t.check = Date.now() - from;
    this.act(id, again.seen, census, s.boot, [...s.notes], t);
  }

  /**
   * The act. The ONLY place in the app that gives a command that deletes a disk, and it gives exactly one, by the
   * volume's id. Nothing is awaited from its first line to the start of the tool: "still calm", "still my record",
   * the record saved as `erasing` with the very arguments, and the note that outlives the record, are written first
   * (rule 1) — a restart at any later moment finds both and only looks.
   */
  private act(id: string, seen: Seen, census: { id: string; name: string | null }[], boot: number, notes: string[], times: Record<string, number>): void {
    const rec = this.still(id);
    const other = this.notes().some((n) => n.id !== id && (sameVolumeId(n.uuid, seen.uuid) || n.whole === seen.whole));
    // The id and nothing else names the disk: it was read from the Mac for this very record and has an id's form.
    if (other || !eraseIdForm(seen.uuid) || !sameVolumeId(seen.uuid, rec.target.uuid) || eraseNameWhy(rec.newName, { libNames: [] }) || !['APFS', 'Journaled HFS+'].includes(rec.format)) return refuse('erase_unknown');
    const argv = ['eraseVolume', rec.format, rec.newName, seen.uuid];
    const at = this.now();
    const note: EraseNote = { id, uuid: seen.uuid, partUuid: seen.partUuid, whole: seen.whole, wholeSize: seen.disk.size, model: seen.disk.media, name: seen.name, size: seen.size, newName: rec.newName, boot, at };
    this.state.set(ERASE_PENDING, [...this.notes(), note]);
    this.state.set(ERASE, { ...rec, phase: 'erasing', target: seen, argv, census, boot, actAt: at, notes: [...rec.notes, ...notes, this.handleText()], times });
    this.log(`Disk erase: the Mac is asked to erase ${this.diskText(seen)} (volume id ${seen.uuid}) as "${rec.newName}", ${rec.format}`);
    const tool = this.eraseTool(argv).catch((err) => ({ code: null as number | null, said: `the tool could not be started: ${err instanceof Error ? err.message : err}` }));
    let ended = false;
    const seenEnd = tool.then((r) => {
      ended = true;
      // Written down whenever this process sees it, also long after the wait ran out; never by another process.
      const now = this.rec();
      if (now?.id !== id || !['erasing', 'looking', 'unknown'].includes(now.phase) || now.toolEnd?.seen || now.toolEnd?.at) return;
      // An end with no exit code (the tool was stopped from outside, or could not be started) told nothing about the
      // disk: the Mac's own service may still erase it. It is written down as "not seen", with its words: the look
      // can then say `done`, or `unknown` with the note kept — never "the Mac did not erase it".
      const told = typeof r.code === 'number';
      this.state.set(ERASE, { ...now, toolEnd: { seen: told, code: told ? r.code : null, at: this.now() }, said: r.said, times: { ...now.times, tool: this.now() - at } });
      this.closeHandles();
      this.log(`Disk erase: the Mac's tool ended (${r.code === 0 ? 'no error' : told ? `exit code ${r.code}` : 'with no exit code: nothing is known from it'})`);
    });
    const go = async () => {
      // Ten minutes at most; the tool is left alone after that (the Mac's own service does the work).
      await Promise.race([seenEnd, this.wait(TOOL_WAIT)]);
      const now = this.rec();
      if (now?.id !== id || now.phase !== 'erasing') return;
      this.state.set(ERASE, { ...now, phase: 'looking', lookAt: this.now(), toolEnd: now.toolEnd ?? { seen: false } });
      if (!ended) this.log('Disk erase: the Mac did not finish within 10 minutes — its tool is left to work, and Core looks at the disks');
      await this.watch(id);
    };
    void go().catch((err) => this.log(`Disk erase: the look stopped (${err instanceof Error ? err.message : err})`));
  }

  // ── B13: after the act Core looks, and says what it found ──

  /** One look at the Mac after the act, judged against the census. Questions only. */
  private async judge(rec: EraseRecord, t: Record<string, number> = {}): Promise<{ v: 'done'; result: NonNullable<EraseRecord['result']> } | { v: 'failed' } | { v: 'not'; missing: string[]; unchanged: boolean }> {
    const [l, mounts] = await Promise.all([this.readList(), this.mounts()]);
    const not = (missing: string[] = [], unchanged = false) => ({ v: 'not' as const, missing, unchanged });
    try {
      this.wholeList(l, mounts);
    } catch {
      return not();
    }
    const old = rec.target;
    const own = (x: string) => sameVolumeId(x, old.uuid) || sameVolumeId(x, old.partUuid);
    const has = (x: string) => l!.some((v) => sameVolumeId(v.uuid, x) || sameVolumeId(v.partUuid, x));
    const gone = [...new Set((rec.census ?? []).filter((c) => !own(c.id) && !has(c.id)).map((c) => c.name ?? 'a disk with no name'))];
    // The Mac's small helper partition goes with its disk: named only when nothing else of that disk can be.
    const missing = gone.some((x) => x !== 'EFI') ? gone.filter((x) => x !== 'EFI') : gone;
    let library = true;
    try {
      await this.libraryProof(l!, mounts!, rec.mode, t);
    } catch {
      library = false;
    }
    const oldEntries = l!.filter((v) => sameVolumeId(v.uuid, old.uuid));
    const oldInfo = oldEntries.length === 1 ? await this.info(old.uuid) : null;
    const asItWas = oldEntries.length === 1 && oldEntries[0].name === old.name && !!oldInfo && str(oldInfo.FilesystemType) === old.fsType && str(oldInfo.VolumeName) === old.name;
    const whole = !missing.length && library;
    // "Unchanged" is said only of a volume that is also mounted where it was.
    const unchanged = asItWas && str(oldInfo!.MountPoint) === old.mount;
    // "The Mac did not erase it": only when THIS process saw the tool end with an error — an exit code that is a
    // number other than 0; no code at all is no answer — the old volume is as it was and mounted where it was, and
    // nothing else is missing.
    const sawError = rec.toolEnd?.seen === true && typeof rec.toolEnd.code === 'number' && rec.toolEnd.code !== 0;
    if (whole && sawError && unchanged) return { v: 'failed' };
    const named = l!.filter((v) => v.name === rec.newName);
    const e = named[0];
    if (!whole || named.length !== 1 || e.external !== true || !e.mountPoint || !e.uuid) return not(missing, unchanged);
    // The old volume is not there as it was: its id is gone — or the Mac kept the id, and the volume that bears it is
    // this very one, under the new name, with nothing on it.
    const kept = sameVolumeId(e.uuid, old.uuid);
    if (oldEntries.length && !(kept && oldEntries.length === 1)) return not(missing, unchanged);
    const i = await this.info(e.uuid);
    const wi = await this.info(physOf(e)[0]);
    const want = rec.format === 'APFS' ? 'apfs' : 'hfs';
    const size = typeof i?.TotalSize === 'number' ? i.TotalSize : 0;
    if (!i || !wi || !sameVolumeId(str(i.VolumeUUID), e.uuid) || str(i.FilesystemType) !== want || str(i.MountPoint) !== e.mountPoint) return not(missing, false);
    if (Math.abs(size - old.size) > old.size * 0.02 || str(wi.MediaName) !== old.disk.media || wi.TotalSize !== old.disk.size) return not(missing, false);
    if (this.world.filed().some((f) => sameVolumeId(f.uuid, e.uuid))) return not(missing, false);
    if (kept) {
      const top = this.names(e.mountPoint);
      const used = mounts!.find((m) => m.mountPoint === e.mountPoint)?.usedBytes;
      if (!top || top.some((n) => !n.startsWith('.')) || used === undefined || used >= 1e9) return not(missing, false);
    }
    const part = partIdOf(l!, e);
    return { v: 'done', result: { uuid: e.uuid, mount: e.mountPoint, name: rec.newName, fsType: want, device: e.device, partKept: !part || !old.partUuid ? 'not said' : sameVolumeId(part, old.partUuid) ? 'yes' : 'no' } };
  }

  /** Looks until the end is known, every 10 seconds for 3 minutes and then every minute, 30 minutes at most. */
  private async watch(id: string): Promise<void> {
    for (;;) {
      const before = this.rec();
      if (before?.id !== id || before.phase !== 'looking') return;
      this.tendHandles();
      const t: Record<string, number> = {};
      const v = await this.judge(before, t).catch(() => ({ v: 'not' as const, missing: [] as string[], unchanged: false }));
      const rec = this.rec();
      if (rec?.id !== id || rec.phase !== 'looking') return;
      const since = this.now() - (rec.lookAt ?? this.now());
      if (v.v === 'done') return this.end(rec, 'done', { result: v.result, times: { ...rec.times, found: this.now() - (rec.actAt ?? this.now()) } });
      if (v.v === 'failed') return this.end(rec, 'failed', {});
      if (since >= LOOK_LIMIT) return this.end(rec, 'unknown', { missing: v.missing, unchanged: v.unchanged });
      this.state.set(ERASE, { ...rec, missing: v.missing, unchanged: v.unchanged });
      await this.wait(since < 3 * 60_000 ? 10_000 : 60_000);
    }
  }

  /** Ends the record. The note goes only with `done` and `failed`: after `unknown` it stays until the Mac restarts. */
  private end(rec: EraseRecord, phase: ErasePhase, more: Partial<EraseRecord>): void {
    const ended: EraseRecord = { ...rec, ...more, phase, endedAt: this.now(), notes: [...rec.notes.filter((n) => !n.startsWith('handles:')), this.handleText()] };
    this.state.set(ERASE, ended);
    this.closeHandles();
    if (this.flight === rec.id) this.flight = null;
    if (phase === 'done' || phase === 'failed') this.state.set(ERASE_PENDING, this.notes().filter((n) => n.id !== rec.id));
    if (phase === 'done') {
      try {
        // Organize's own remembered folders on that disk are gone with it (it forgets them itself: one owner).
        this.world.organize.forget(rec.target.mount);
      } catch {
        /* its next scan finds out */
      }
    }
    if (phase === 'done' && ended.result) {
      try {
        // macOS starts indexing a new volume at once: its marker is left now, not at the next 10-minute round.
        this.noIndex(ended.result.mount, this.log);
      } catch {
        /* the round leaves it */
      }
    }
    if (phase === 'refused') this.repeated(rec.target.uuid, ended.code ?? null);
    const how = { done: `done — "${rec.newName}" is ready`, failed: 'the Mac did not erase it; nothing on it was changed', unknown: 'it is not known whether the disk was erased', refused: `refused (${ended.code}) — nothing was erased` }[phase as 'done'] ?? phase;
    this.log(`Disk erase of ${this.diskText(rec.target)}: ${how}`);
  }

  /**
   * After a restart of Core: only looks. A check that was cut never began the act and is not carried on (the owner's
   * answer was to a question of another run); an act that had begun may or may not have reached the Mac, so the
   * record is looked at and can end `done` or `unknown` — never "the Mac did not erase it", which only the process
   * that saw the tool's end may say.
   */
  async resume(): Promise<void> {
    await Promise.all([this.plexAfterRestart().catch(() => {}), this.resumeErase()]);
  }
  private async resumeErase(): Promise<void> {
    const rec = this.rec();
    if (!rec || !ACTIVE.includes(rec.phase)) return;
    this.openHandles();
    if (rec.phase === 'checking') return this.end(rec, 'refused', { code: 'erase_interrupted' });
    if (rec.phase === 'erasing') this.state.set(ERASE, { ...rec, phase: 'looking', lookAt: rec.actAt ?? this.now(), toolEnd: { seen: false } });
    this.flight = rec.id;
    this.log(`Disk erase: picking up after a restart — looking at what the Mac shows of ${this.diskText(rec.target)} (nothing is erased again)`);
    await this.watch(rec.id);
  }

  /** When the Mac itself started, in seconds (null: not read), for State now and the report. */
  bootNow = (): Promise<number | null> => this.bootTime();

  /** Whether this process is working on the active record (State now: "a job nothing is finishing"). */
  running(): boolean {
    const rec = this.rec();
    return !!rec && ACTIVE.includes(rec.phase) && this.flight === rec.id;
  }

  // ── B14: a handle on every library disk — a help, never a proof. No guard counts it and nothing waits on it. ──

  private openHandles(): void {
    for (const root of this.roots()) {
      // Only on a disk that is there: nothing is made or opened in a missing disk's place.
      if (this.handles.has(root) || !mountOfRoot(root) || !this.isMount(root)) continue;
      try {
        this.handles.set(root, { dir: this.openDir(root), dev: this.statDev(mountOfRoot(root)!) });
        this.handleNotes.opened++;
      } catch {
        this.handleNotes.failed++;
      }
    }
  }
  private closeHandle(root: string): void {
    try {
      this.handles.get(root)?.dir.closeSync();
    } catch {
      /* closed already */
    }
    this.handles.delete(root);
  }
  /** A handle whose disk is no longer the one it was opened on is closed at once. */
  private tendHandles(): void {
    for (const [root, h] of this.handles) {
      if (this.isMount(root) && this.statDev(mountOfRoot(root)!) === h.dev) continue;
      this.closeHandle(root);
      this.handleNotes.early++;
    }
  }
  private closeHandles(): void {
    for (const root of [...this.handles.keys()]) this.closeHandle(root);
  }
  private handleText = () => `handles: opened on ${this.handleNotes.opened} library folder(s), ${this.handleNotes.failed} could not be opened, ${this.handleNotes.early} closed early because the mount changed`;

  // ── What the card reads ──

  /**
   * After `unknown` nothing runs by itself, but a read of the card looks (questions only): the new volume found under
   * the asked name on that disk with another id than the erased one's ends the record `done`; a late end of the tool
   * that this process saw is judged the same way as it would have been in time.
   */
  private lookLate(rec: EraseRecord): Promise<void> {
    if (this.lateLook && Date.now() - this.lateLook.at < 15_000) return this.lateLook.p;
    const p = (async () => {
      const v = await this.judge(rec);
      const now = this.rec();
      if (now?.id !== rec.id || now.phase !== 'unknown') return;
      if (v.v === 'failed') return this.end(now, 'failed', {});
      if (v.v !== 'done' || sameVolumeId(v.result.uuid, rec.target.uuid)) return;
      const l = await this.readList();
      const e = l?.find((x) => sameVolumeId(x.uuid, v.result.uuid));
      const again = this.rec();
      if (e && physOf(e).includes(rec.target.whole) && again?.id === rec.id && again.phase === 'unknown') this.end(again, 'done', { result: v.result });
    })().catch(() => {});
    this.lateLook = { at: Date.now(), p };
    return p;
  }

  /** The job and the pending notes, for the card; a look only to whoever names it. */
  async status(lookId?: string): Promise<Record<string, unknown>> {
    const rec = this.rec();
    if (rec?.phase === 'unknown') await this.lookLate(rec);
    const notes = await this.freshNotes();
    const now = this.rec();
    return { job: now ? this.view(now) : null, pending: notes.map((n) => ({ name: n.name, size: n.size, newName: n.newName, at: n.at })), plexRemove: this.plexRemoveView(), ...(lookId ? { look: this.lookView(lookId) } : {}) };
  }

  private view(rec: EraseRecord): Record<string, unknown> {
    const active = ACTIVE.includes(rec.phase);
    const otherMount = rec.phase === 'done' && rec.result?.mount !== `/Volumes/${rec.newName}`;
    const locked = rec.phase === 'done' ? this.world.locked() : null;
    const kind = saidKind(rec.said);
    const sentence =
      rec.phase === 'looking' ? (rec.toolEnd?.seen ? 'looking' : 'lookingUnseen')
      : rec.phase === 'done' ? (otherMount ? 'doneOtherMount' : locked ? 'doneStopped' : 'done')
      : rec.phase === 'failed' ? (kind === 'inUse' ? 'failedInUse' : kind === 'notAllowed' ? 'failedNotAllowed' : kind === 'gone' ? 'failedGone' : 'failed')
      : rec.phase === 'unknown' ? (rec.missing?.length ? 'unknownOthers' : rec.unchanged ? 'unknownUnchanged' : 'unknown')
      : rec.phase === 'refused' ? null
      : rec.phase;
    return {
      id: rec.id,
      phase: rec.phase,
      mode: rec.mode,
      disk: { name: rec.target.name?.trim() ? rec.target.name : null, size: rec.target.size },
      newName: rec.newName,
      format: rec.format,
      startedAt: rec.startedAt,
      actAt: rec.actAt ?? null,
      lookAt: rec.lookAt ?? null,
      endedAt: rec.endedAt ?? null,
      // Until when this phase lasts at the latest (a long wait says until when).
      until: rec.phase === 'checking' ? rec.startedAt + CHECK_LIMIT : rec.phase === 'erasing' ? (rec.actAt ?? 0) + TOOL_WAIT : rec.phase === 'looking' ? (rec.lookAt ?? 0) + LOOK_LIMIT : null,
      toolSeen: rec.toolEnd?.seen ?? false,
      sentence,
      code: rec.code ?? null,
      data: rec.data ?? null,
      repeated: rec.phase === 'refused' && AGAIN.includes(rec.code ?? '') && (this.again.get(rec.target.uuid.toUpperCase()) ?? 0) >= 3,
      said: rec.said ?? null,
      result: rec.result ?? null,
      missing: rec.missing ?? [],
      // "Start everything again" met the erase: both go on, and the card says so.
      startMeanwhile: active && (this.state.get<{ phase?: string }>('quiet.all')?.phase === 'starting' || this.world.quietWorking() === 'starting'),
      // The one button after success: only at the place the name promises, and only while the library may change.
      add: rec.phase === 'done' && !otherMount && !locked ? { mount: rec.result!.mount, uuid: rec.result!.uuid } : null,
      addWhy: rec.phase !== 'done' ? null : otherMount ? 'other_mount' : locked ? locked : null,
    };
  }

  // ── "Remove it from Plex", from the erase sheet's refusal ──

  private plexRec = (): PlexRemoveRecord | null => this.state.get<PlexRemoveRecord>(PLEX_REMOVE);

  /** The saved removal as the sheet reads it (null: none was ever asked). `until`: when a run that still works is given up on. */
  plexRemoveView(): Record<string, unknown> | null {
    const r = this.plexRec();
    return r ? { ...r, until: r.phase === 'working' ? r.startedAt + this.plexLimit : null } : null;
  }

  /**
   * The library disk's own folder of a Plex library's kind, for a library whose only folder is on the disk asked about
   * (Plex cannot have a library with no folder). Only when nothing is guessed: the kind is films or shows, the library
   * disk is there and the folder is on it, and no Plex library shows that folder yet, itself or through a folder above
   * or below it (given to a second library, everything in it would show twice). Otherwise null: nothing is offered.
   */
  private giveFolder(s: { type: string }, all: { locations: string[] }[]): string | null {
    const root = this.world.settings().libraryRoot;
    const sub = s.type === 'movie' ? LIBRARY.movies : s.type === 'show' ? LIBRARY.tv : null;
    if (!root || !sub) return null;
    const folder = path.join(root, sub);
    if (!this.isMount(root) || !this.exists(folder)) return null;
    // Compared as loosely as a Mac's disk names them (a closing slash, the case of letters, the spelling of pointed
    // letters): on a doubt the folder counts as shown already, and nothing is offered.
    const plain = (p: string) => p.replace(/\/+$/, '').normalize('NFC').toLowerCase();
    const mine = plain(folder);
    if (all.some((x) => x.locations.some((l) => under(mine, plain(l)) || under(plain(l), mine)))) return null;
    return folder;
  }

  /**
   * "Remove it from Plex": takes one Plex folder of a disk that is not a library disk out of every Plex library (the
   * owner, Nov 23: a disk removed from the library had left its folders in Plex). The disk is read again by its volume
   * id at the tap; the folder must be under that disk's own mount point. Every doubt refuses ("could not find out" means
   * "do not"). It erases nothing: the sheet asks the question again afterwards.
   *
   * It answers once the disk is known (one question to the Mac), with the saved phase `working`; Plex is asked in the
   * background (it waited up to two minutes inside the request, longer than a request lives away from home). One run at
   * a time: the same tap again gets the run that works, another folder is refused until it has ended (`erase_plex_busy`).
   * `give`: the owner's yes, for a library's only folder, to giving that library the library disk's folder first.
   */
  async plexRemove(key: string, folder: string, give = false): Promise<Record<string, unknown>> {
    if (!eraseIdForm(key)) refuse('erase_id_form');
    const i = await this.info(key).catch(() => null);
    if (!i) return refuse('erase_mac_silent');
    const mount = str(i.MountPoint);
    if (!sameVolumeId(str(i.VolumeUUID), key) || !mount || !mount.startsWith('/Volumes/')) return refuse('erase_unknown');
    // None of the library's disks: by the ids on file, and by the library's folders.
    const lib = this.world.filed().some((f) => sameVolumeId(f.uuid, key)) || this.roots().some((r) => under(r, mount) || under(mount, r));
    if (lib) refuse('erase_is_library');
    if (!folder || !under(folder, mount)) refuse('erase_plex_not_on_disk');
    const drop = this.world.plexDrop;
    if (!drop) return refuse('erase_plex_silent');
    // Read again after the wait on the Mac (rule 3), with no wait from here to the save: a second tap finds the first.
    const cur = this.plexRec();
    if (cur?.phase === 'working' && this.plexRun === cur.id) {
      if (sameVolumeId(cur.key, key) && cur.folder === folder && cur.give === give) return this.plexRemoveView()!;
      refuse('erase_plex_busy');
    }
    const rec: PlexRemoveRecord = { id: crypto.randomBytes(6).toString('hex'), key, folder, give, phase: 'working', startedAt: this.now() };
    this.state.set(PLEX_REMOVE, rec);
    this.plexRun = rec.id;
    void this.plexWork(rec, drop).catch((err) => this.log(`Disk erase: the removal of a Plex folder could not be followed (${err instanceof Error ? err.message : err})`));
    return this.plexRemoveView()!;
  }

  /** The work behind the saved phase: Plex is asked, with a limit; a run that outlives the limit is said when it ends. */
  private async plexWork(rec: PlexRemoveRecord, drop: NonNullable<EraseWorld['plexDrop']>): Promise<void> {
    const pick = (f: string) => f === rec.folder;
    const run = Promise.resolve().then(() => drop(pick, { give: (s, all) => this.giveFolder(s, all), swap: rec.give }));
    const said = (r: DropResult | null | Error) => this.plexEnd(rec.id, r);
    const late = Symbol('late');
    const first = await within<DropResult | null | Error | typeof late>(run.catch((e: Error) => e), this.plexLimit).catch(() => late);
    if (first !== late) return said(first as DropResult | null | Error);
    said({ outcome: 'plex_no_answer', removed: [], left: [] });
    // It was not stopped: what it does to Plex after the limit is still said, on the same record.
    void run.then(said, said).catch(() => {});
  }

  /** How a run ended, saved on its own record only (a newer tap's record is never written over). */
  private plexEnd(id: string, r: DropResult | null | Error, afterRestart = false): void {
    const rec = this.plexRec();
    if (rec?.id !== id) return;
    const left = r && !(r instanceof Error) ? r.left[0] : undefined;
    const end: Pick<PlexRemoveRecord, 'end' | 'why' | 'library' | 'canGive'> =
      r === null ? { end: 'not_connected' }
      : r instanceof Error ? { end: busyNow(r) ? 'busy' : 'no_answer' }
      : r.outcome === 'plex_no_answer' || left?.why === 'plex_no_answer' ? { end: 'no_answer' }
      : left ? { end: 'left', why: left.why, ...(left.library !== undefined ? { library: left.library, canGive: left.give ?? null } : {}) }
      : { end: 'done' };
    // Found still listed by the look after a restart: the run was cut, Plex did not keep anything against a request.
    if (afterRestart && end.end === 'left') end.why = 'cut';
    const { why: _w, library: _l, canGive: _c, ...kept } = rec;
    this.state.set(PLEX_REMOVE, { ...kept, phase: 'ended', endedAt: this.now(), ...end, ...(afterRestart ? { afterRestart: true } : {}) });
    if (this.plexRun === id) this.plexRun = null;
    // Counts and fixed words only: never a folder or a disk name.
    this.log(`Disk erase: a Plex folder on a disk that is not a library disk, on the owner's tap — ${r === null ? 'Plex is not connected' : r instanceof Error ? (busyNow(r) ? 'another change of Plex folders was running; nothing was tried' : 'Plex did not answer: the folder may still be in Plex') : dropSaid(r)}${afterRestart ? ' (looked at after a restart)' : ''}`);
  }

  /**
   * After a restart of Core: a removal that was cut is not done again (the owner's tap was for the disk as it was read
   * then). Plex is asked, once and with a limit, whether it still lists the folder, and that is what is saved and said:
   * out of Plex, still listed (`cut`), or not known because Plex did not answer.
   */
  private async plexAfterRestart(): Promise<void> {
    const rec = this.plexRec();
    if (!rec || rec.phase !== 'working' || this.plexRun === rec.id) return;
    const folders = await within(this.world.plexFolders(), 30_000).catch(() => new Error('silent'));
    const now = this.plexRec();
    if (now?.id !== rec.id || now.phase !== 'working') return;
    if (folders === null || folders instanceof Error) return this.plexEnd(rec.id, folders, true);
    const listed = folders.includes(rec.folder);
    this.plexEnd(rec.id, { outcome: listed ? 'partial' : 'done', removed: listed ? [] : [rec.folder], left: listed ? [{ folder: rec.folder, why: 'plex_kept' }] : [] }, true);
  }

  /** The card's close ("OK", "Not now"): only an ended record goes; the note of an `unknown` stays. */
  close(id: string): void {
    const rec = this.rec();
    if (!rec || rec.id !== id || ACTIVE.includes(rec.phase)) return;
    this.toLog(rec);
    this.state.set(ERASE, null);
    if (this.flight === id) this.flight = null;
  }

  /** The owner added the erased disk to the library: the card's work is done. */
  added(mount: string): void {
    const rec = this.rec();
    if (rec?.phase === 'done' && rec.result?.mount === mount) {
      this.state.set(ERASE, { ...rec, notes: [...rec.notes, 'added to the library by the owner'] });
      this.close(rec.id);
    }
  }
}
