import { seasonPlaceOpen } from '../engines/seasonopen.ts';
/**
 * Several library disks. The main one (settings.libraryRoot, mounted at /data) also holds the downloads;
 * the others (settings.libraryDisks, mounted at /disks/<slug>) hold Movies and TV folders only. Sonarr and
 * Radarr know every disk's folders as root folders, so a movie or a show can be moved from disk to disk
 * (they move the files themselves), and new ones can be sent to any disk.
 *
 * A disk can also be disconnected on purpose (e.g. to change its cable): the engines and Plex stop and
 * the disk is ejected; after reconnecting, everything starts again. Nothing starts while a library disk
 * is missing (see StackManager), so nothing is written to the Mac's own disk in its place.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SettingsStore, LibraryDisk } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { diskMount, diskSlug, LIBRARY } from '../stack/layout.ts';
import { diskInfo, externalPartitions, holdsLibrary, libraryCopy, listDisks, listUnmounted, makeDirOnDisk, namesTaken, readCopy, readDiskList, sameVolumeId, volumeMounted, type Disk, type ListedVolume, type Unmounted } from './disks.ts';
import { hardlinksWork } from './hardlinks.ts';
import { plexRunning, quitPlex, startPlex } from './plexapp.ts';
import { toHostPath } from '../notify/imports.ts';
import { ViewingHeld } from './viewingjobs.ts';
import { afterLook, MOVE_WAITS, MOVE_WAITS_ENDED, NOT_NOW, sameWait, splitPlaying, tooOld, viewingOver, WAITS_MAX, withEnded, type MoveWait, type MoveWaitEnded, type PlayLook, type WaitOutcome } from './movewait.ts';
import { oldDiskNames } from './migrate.ts';
import { ERASE_LIBRARY_COPIES, ERASE_PENDING, eraseActive, eraseOffer, moveSourceOf, namedLike, type EraseNote } from './diskeraserules.ts';
import { markNow } from './spotlight.ts';
import { dropFolders, dropSaid, underRoot, type DropResult, type PlexFolderSide } from '../plex/dropfolders.ts';
import { BACK_HANDLED, MOVE_ALL, MoveAll } from './moveall.ts';
import { listTellsNothing, type QuietRow } from './quietall.ts';
import { countedAsSite, duty as seedDuty } from '../sites/index.ts';
import { dutyCode, dutyOnDisk, tagId, torrentOnDisk } from '../engines/diskdownloads.ts';
import { ESTIMATE, PLACEMENT_KEY, PLACE_LOG_KEY, capPlaceLog, RESERVE_MS, TALLY_MS, pickDisk, placeFor, placementSaid, reservedOf, type DiskIn, type Origin, type PlaceDisk, type PlaceLogEntry, type PlacementRecord } from './placement.ts';
import { stageOn } from './placementstage.ts';
import { noteMoved } from './movedlately.ts';
import { isEngineCategory } from '../engines/categories.ts';
import { PACKS_CATEGORY } from '../engines/seriespacks.ts';
import { diskOfContainerPath } from '../notify/imports.ts';
import { diskLabel } from './playstarts.ts';

const run = promisify(execFile);
const MOVES = 'disks.moves';
/** When he last tapped where new titles go, and stage (b)'s one-time turn of the default into "Automatic". */
const NEW_ITEMS_TAPPED = 'placement.newItemsTapped';
const AUTO_MIGRATED = 'placement.autoMigrated';
const DISCONNECTED = 'disks.disconnected';
const DISCONNECT_FAILED = 'disks.disconnectFailed';
/** Room left free on a disk after a move (it must never fill up). */
const MARGIN = 30e9;
/** How long a move the engine did not confirm is given to show up there before the items are looked at. */
const UNCONFIRMED_GRACE = 15 * 60_000;
/** How long the card says a move that ended well, and one that did not finish (as long as its cancel is offered, moveall.ts). */
const MOVE_SAID_FOR = 86_400_000;
const MOVE_PROBLEM_SAID_FOR = 7 * 86_400_000;

/**
 * A disk disconnected on purpose. `stopping`: on its way (the engines and Plex are being stopped, the disk
 * is not ejected yet — it must not be unplugged); `stopped`: ejected (or gone), it can be unplugged. A
 * record with no stage is from an older version and is taken as `stopped`.
 */
interface Disconnected {
  slug: string;
  name: string;
  at: number;
  stage?: 'stopping' | 'stopped';
  /** Saved before Plex is quit: whether it has to be started again. */
  plexWasRunning?: boolean;
}

export type Kind = 'movie' | 'tv';

/**
 * Thrown by a move whose titles play now (or of which Core cannot tell): it was saved as a waiting move, not sent to
 * the engine. The route answers with the wait; a move-all collects it.
 */
export class PlayingWait extends Error {
  constructor(public wait: MoveWait) {
    super('title_playing');
  }
}

export interface MoveJob {
  id: string;
  kind: Kind;
  ids: number[];
  titles: string[];
  to: string;
  /** Folders (inside the engines) the items were in, to rescan in Plex when the move ends. */
  fromFolders: string[];
  toFolder: string;
  bytes: number;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Each item's folder (inside the engines) before the move, in the order of `ids`: to see afterwards what really moved. */
  fromPaths?: string[];
  /** The engine did not answer the request: the move may or may not have begun. */
  unconfirmed?: boolean;
  /** The engine's own move command was seen since the job began (so "none left" means it ended). */
  seen?: boolean;
  /** Not a clean end: cut off by an engine restart, or never begun. */
  problem?: 'interrupted' | 'not_started';
  /** How many items did not move (they are listed on their old disk again). */
  left?: number;
  /** Titles found in both places (moved only in part): for the owner to look at. */
  half?: string[];
  /** Titles that could not be listed on their old disk again (they show as missing): for the owner too. */
  stuck?: string[];
  /** Rounds in which the items could not be pointed back. */
  tries?: number;
  /** The owner closed its line on the card: saved here, so it stays closed after a restart and on his other device. */
  closedAt?: number;
}

interface Item {
  id: number;
  title: string;
  path?: string;
  sizeOnDisk?: number;
  statistics?: { sizeOnDisk?: number };
}

/** The container folder of a disk ("main" = /data). */
export const diskPrefix = (slug: string) => (slug === 'main' ? '/data' : diskMount(slug));

/** Which disk an engine path is on ("main", a slug, or null). */
export function diskOf(p: string | undefined, slugs: string[]): string | null {
  if (!p) return null;
  if (p === '/data' || p.startsWith('/data/')) return 'main';
  return slugs.find((s) => p === diskMount(s) || p.startsWith(`${diskMount(s)}/`)) ?? null;
}

export class LibraryDisks {
  constructor(
    private settings: SettingsStore,
    private stack: StackManager,
    private state: StateStore,
    private log: (m: string) => void,
    /** Plex: make sure every disk's folders are in its libraries; scan folders (on the Mac) after a move. */
    private plex: { ensure: () => Promise<void>; scan: (kind: Kind, hostFolders: string[]) => Promise<void> },
  ) {
    this.queue = new MoveAll({
      settings,
      stack,
      state,
      log,
      plex,
      slugs: () => this.extra().map((d) => d.slug),
      hostRoot: (slug) => this.hostRoot(slug),
      diskName: (slug) => this.diskName(slug),
    });
    this.queue.viewingHold = () => this.viewingHold();
    this.queue.playingNow = () => this.playingNow();
  }

  /**
   * "Move all", one title at a time, copied by Core on the Mac, and "Cancel the move and bring everything back"
   * (system/moveall.ts): its own saved queue. Its rounds are run by server.ts.
   */
  readonly queue: MoveAll;

  private extra(): LibraryDisk[] {
    return this.settings.get().libraryDisks ?? [];
  }

  private hostRoot(slug: string): string | null {
    if (slug === 'main') return this.settings.get().libraryRoot;
    return this.extra().find((d) => d.slug === slug)?.root ?? null;
  }

  private items = async (kind: Kind, limitMs = 120_000) =>
    kind === 'movie' ? this.stack.engines().radarr.get<Item[]>('/movie', limitMs) : this.stack.engines().sonarr.get<Item[]>('/series', limitMs);
  /**
   * What the disks' list counts on each disk, as the engines last gave it, and when. The list is a page's answer: it
   * gives the engines `listWaitMs` and no more (on Nov 16, with the engines silent, it waited 30 to 120 seconds), and
   * with no answer in time it counts from the answer before and says so (`itemsNotKnown`, `itemsSeenAt`). Only the
   * list reads this: every move asks the engines itself, with its own limit and its own refusal.
   */
  private listWaitMs = 5_000;
  /** How long it waits when it has an answer from before to show: a second (Nov 19: 5.35 s at every look). */
  private listFastMs = 1_000;
  /**
   * The read itself gets a minute and runs on after the list's wait, one per kind at a time: its answer, late or not,
   * is kept for the next look. Cut at the list's five seconds (as before Nov 19), an engine that takes six never gave
   * the list a fresh answer at all.
   */
  private itemsReadMs = 60_000;
  private lastItems: Partial<Record<Kind, { at: number; items: Item[] }>> = {};
  private itemsReads: Partial<Record<Kind, Promise<Item[]>>> = {};
  private async itemsForList(kind: Kind): Promise<{ items: Item[]; at: number | null; fresh: boolean }> {
    let read = this.itemsReads[kind];
    if (!read) {
      const began = Date.now();
      read = this.items(kind, this.itemsReadMs);
      const mine = read;
      this.itemsReads[kind] = mine;
      // Kept when it ends, unless an answer begun later is already kept (rule 3).
      mine
        .then((items) => {
          const last = this.lastItems[kind];
          if (!last || began >= last.at) this.lastItems[kind] = { at: began, items };
        })
        .catch(() => {})
        .finally(() => {
          if (this.itemsReads[kind] === mine) delete this.itemsReads[kind];
        })
        .catch(() => {});
    }
    const had = this.lastItems[kind];
    try {
      const items = await within(read, had ? Math.min(this.listFastMs, this.listWaitMs) : this.listWaitMs + 200);
      return { items, at: Date.now(), fresh: true };
    } catch {
      // Read again after the wait: the answer may have come meanwhile.
      const last = this.lastItems[kind];
      return { items: last?.items ?? [], at: last?.at ?? null, fresh: false };
    }
  }

  private size = (i: Item) => i.sizeOnDisk ?? i.statistics?.sizeOnDisk ?? 0;
  /** The Mac's side (replaced in tests): its disks, Plex, the eject, and what is on a disk. */
  private listDisks = listDisks;
  private mounted = volumeMounted;
  private exists = (p: string) => fs.existsSync(p);
  private plexRunning = plexRunning;
  private quitPlex = quitPlex;
  private startPlex = startPlex;
  private eject = async (mount: string): Promise<void> => void (await run('diskutil', ['eject', mount], { timeout: 120_000 }));
  /**
   * The external disks' partitions as the Mac lists them, one question per partition (only "Connect" reads them so:
   * it needs each volume's format, which the plain list does not say), and the mount of one (60 seconds at most; a mount ended
   * by that limit throws with `killed` set, as Node's child process says it).
   */
  private partitions = externalPartitions;
  private mountDevice = async (device: string): Promise<void> => void (await run('diskutil', ['mount', device], { timeout: 60_000 }));
  /** Gives the volume mounted at `mount` another name (25 seconds at most; a rename deletes nothing). */
  private renameVolume = async (mount: string, name: string): Promise<void> => void (await run('diskutil', ['rename', mount, name], { timeout: 25_000 }));
  /** The volume id and the volume's own name of the disk mounted at a mount point (null: the Mac did not say). */
  private volumeInfo = async (mount: string): Promise<{ uuid: string | null; name: string | null }> => {
    const i = await diskInfo(mount);
    return { uuid: i.uuid, name: i.name };
  };
  /** The device number of the volume mounted at a mount point (null: it cannot be read); another one is another volume. */
  private deviceOf = (mount: string): number | null => {
    try {
      return fs.statSync(mount).dev;
    } catch {
      return null;
    }
  };
  /**
   * What tells one volume from another at the same mount and device number (null: it cannot be read): the top folder's
   * own number and birth time, and the CineHarbor folder's when there is one. Two disks of one model that drop off
   * together and come back in the other order can take each other's mount and device number; their folders were made
   * apart. On a disk whose top folder keeps no times of its own (exFAT) only the CineHarbor folder tells them apart.
   */
  private volumeMark = (mount: string): string | null => {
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
  /**
   * The Mac's plain list of its disks, every one, mounted or not (`readDiskList`): the names and volume ids the rows
   * of the card and the rename rest on, from one read and no question per disk (null: no list). Replaced in tests.
   */
  private diskList: () => Promise<ListedVolume[] | null> = readDiskList;
  /**
   * How long one read of the card's list waits for the Mac's list, once, for every row together: a row whose disk is
   * not known by then cannot be told this time (`disk_unknown`, no button), and the rows that do not need the Mac's
   * list (the library's own disks, the moves) are answered all the same.
   */
  private idWait = 6_000;
  /** What tells the volume at a mount from another one there: its device number and `volumeMark`. */
  private volumeKey = (mount: string): string => `${this.deviceOf(mount)}|${this.volumeMark(mount)}`;
  /**
   * One read of the Mac's list, shared while it is out and, when it gave a list, for 15 seconds once it has ended (the
   * card reads every 15 seconds, on two devices at times; a read that outlasts the wait goes on, its answer there for
   * the next read). `keys`: what was at each mount when the list was asked for — an answer says nothing of a volume
   * that came to a mount after that (rule 3), so a read is shared only while every mount still holds what it held
   * then. `fresh`: never shared — a disk that holds a library's folders is asked about at every read (such disks are
   * few: the old disk of a move): the advice to erase it rests only on what the Mac says now, never on an answer
   * given for whatever was at that mount before. Never throws: a read that failed is no list. Memory only.
   */
  private listRead: { ended: number | null; ok: boolean; keys: Map<string, string>; p: Promise<ListedVolume[] | null> } | null = null;
  private macList(mounts: string[], fresh: boolean): { keys: Map<string, string>; p: Promise<ListedVolume[] | null> } {
    const r = this.listRead;
    if (r && !fresh && (r.ended === null || (r.ok && Date.now() - r.ended < 15_000)) && mounts.every((m) => r.keys.get(m) === this.volumeKey(m))) return r;
    const entry: NonNullable<typeof this.listRead> = {
      ended: null,
      ok: false,
      keys: new Map(mounts.map((m) => [m, this.volumeKey(m)])),
      p: Promise.resolve()
        .then(() => this.diskList())
        .catch(() => null),
    };
    void entry.p.then((l) => ((entry.ok = !!l), (entry.ended = Date.now())));
    this.listRead = entry;
    return entry;
  }
  /**
   * The names borne by any disk the Mac lists — mounted or not, external or not — from one read of its plain list
   * (null: nothing is known). A list that does not hold every disk mounted from outside at this moment (`mounted`:
   * the very disk asked about is one of them) is a read that failed (rule 6): a cut list would call a name free that
   * a plugged-in disk bears.
   */
  private namesTaken = namesTaken;
  /**
   * The disk erase's side (set by the server; see system/diskerase.ts). `eraseNotes`: the notes of erases whose end the
   * Mac never told, that still stand. `erasePending`: whether one stands for the volume at a mount. Until they are set,
   * what is stored is believed as it is, and any note refuses: a doubt never adds or renames a disk.
   */
  eraseNotes: () => Promise<EraseNote[]> = async () => this.state.get<EraseNote[]>(ERASE_PENDING) ?? [];
  erasePending: (mount: string) => Promise<boolean> = async () => (this.state.get<EraseNote[]>(ERASE_PENDING) ?? []).length > 0;
  /** Whether a disk that holds a copy of a library is offered for an erase (`ERASE_LIBRARY_COPIES`: it is; a test can close it). */
  private eraseCopies = ERASE_LIBRARY_COPIES;
  /** What a disk's CineHarbor folder holds, for the erase's offer (see `libraryCopy`; a test hands in a read that failed). */
  private copyRead = readCopy;
  /** The marker that keeps macOS from indexing a disk (system/spotlight.ts): it asks itself whether the disk is there. */
  private noIndex = markNow;
  /** While a disk is being erased nothing else changes which disks there are (the mode "A disk being erased"). */
  private eraseRefused(): void {
    if (eraseActive(this.state)) throw new Error('disk_erase_running');
  }
  /** A disconnect, a Connect, a rename or "Connected, start everything" on its way in this run: an erase does not begin beside it. */
  busyNow(): string | null {
    return this.disconnecting ? 'busy_disconnecting' : this.connecting ? 'busy_connecting' : this.renaming ? 'busy_renaming' : this.reconnecting ? 'busy_reconnecting' : null;
  }
  /**
   * Since when a row could not be told because the Mac's list did not say which disk it is, by its mount and what
   * was there (`volumeKey`): after ten minutes on end the row stops saying that the app checks again by itself
   * (`disk_unknown_long`). Memory only: a restart of Core begins the ten minutes again.
   */
  private silentSince = new Map<string, { key: string; since: number }>();
  private silentLong = 10 * 60_000;
  /**
   * Whether the library disk keeps hard links (it writes and removes a test file on it): off Core's own thread, with a
   * limit (system/hardlinks.ts; null: could not tell in time, said as not known).
   */
  private hardlinks: (root: string, limitMs?: number) => Promise<boolean | null> | boolean | null = hardlinksWork;
  /**
   * Gives a library disk back as "<name> 1" its name back; answers those still under another name. Waits 3
   * seconds after each rename, not the engines' 10 (a request must answer within seconds).
   */
  private restoreDiskNames = async (): Promise<{ root: string; name: string }[]> => this.stack.restoreDiskNames(3);
  /** Only looks which library disks are seen under another name right now (renames nothing). */
  private lookForDisks = async (): Promise<{ root: string; name: string }[]> => this.stack.seenUnderOtherName();
  /** How long "Connected, start everything" waits for that (a request must answer within seconds). */
  private renameLimit = 12_000;
  /** How long the look after a rename-back that ran out of time may take. */
  private lookLimit = 3_000;
  /** "Connected, start everything" running now: a second tap joins it (Plex and the engines start once). */
  private reconnecting: Promise<void> | null = null;
  /** The disk a disconnect is working on right now (in this run of CineHarbor). */
  private disconnecting: string | null = null;
  /**
   * Whether viewing mode holds heavy jobs now (set by server.ts). Off until then, so nothing changes for
   * whoever does not set it.
   */
  viewingHold: () => boolean = () => false;
  /**
   * What plays now (set by server.ts: Plex's sessions and the followed TVs, `playingTitles`); null when that cannot be
   * told. Nothing until then: whoever does not set it moves as before.
   */
  playingNow: () => Promise<PlayLook[] | null> = async () => [];
  /** How long a look at what plays may take before it has told nothing (a page's question; the tap must answer). */
  private playLookMs = 15_000;
  private playLook = (): Promise<PlayLook[] | null> => within(Promise.resolve().then(() => this.playingNow()), this.playLookMs).catch(() => null);

  /** Every library disk with its space and what is on it, the disks that could be added, and the moves. */
  async list() {
    const st = this.settings.get();
    const disks = await this.listDisks().catch(() => [] as Disk[]);
    const mountOf = (root: string) => disks.filter((d) => root === d.mountPoint || root.startsWith(`${d.mountPoint}/`)).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
    const slugs = this.extra().map((d) => d.slug);
    const mig = this.state.get<{ phase?: string; target?: string }>('migrate');
    const moveTarget = ['copying', 'copied', 'switching'].includes(mig?.phase ?? '') ? mig!.target : undefined;
    const used = new Set([st.libraryRoot, ...this.extra().map((d) => d.root)].filter(Boolean).map((r) => mountOf(r!)?.mountPoint));
    // Not the disk the library is being copied to.
    // A disk the Mac opened for reading only is a row too (no Add): the one thing to do with it is to erase it.
    const free = disks.filter((d) => d.external && !used.has(d.mountPoint) && d.mountPoint !== moveTarget);
    // Each disk's volume id and name, from one read of the Mac's list, asked while the engines are asked and waited
    // for once (`idWait`): the library's own disk, mounted under another name because another disk holds its place, is
    // known only by its id (see `whyNotAdd`). What tells each volume apart is read before the Mac is asked: a volume
    // swapped at the same mount with the same device number while the Mac answered is another volume, and the answer is
    // not about it.
    const had = free.map((d) => holdsLibrary(path.join(d.mountPoint, 'CineHarbor')));
    const keys = free.map((d) => this.volumeKey(d.mountPoint));
    const marks = free.map((d) => this.volumeMark(d.mountPoint));
    const read = this.macList(free.map((d) => d.mountPoint), had.some(Boolean));
    const [moviesRead, showsRead, listed, notes] = await Promise.all([
      this.itemsForList('movie'),
      this.itemsForList('tv'),
      within(read.p, this.idWait).catch(() => null),
      // On a doubt the stored notes stand as they are.
      this.eraseNotes().catch(() => this.state.get<EraseNote[]>(ERASE_PENDING) ?? []),
    ]);
    const [movies, shows] = [moviesRead.items, showsRead.items];
    const count = (slug: string) => ({
      movies: movies.filter((m) => diskOf(m.path, slugs) === slug).length,
      shows: shows.filter((s) => diskOf(s.path, slugs) === slug).length,
      itemsBytes: [...movies, ...shows].filter((x) => diskOf(x.path, slugs) === slug).reduce((n, x) => n + this.size(x), 0),
    });
    // The main disk's hard links, asked once for this list, before its rows are made.
    const mainRoot = st.libraryRoot;
    const mainLinks = mainRoot && volumeMounted(mainRoot) && !!mountOf(mainRoot) && !this.stack.refusesLibraryDisk() ? await this.hardlinks(mainRoot, 5_000) : null;
    const entry = (slug: string, name: string, root: string, dl?: Pick<LibraryDisk, 'downloads' | 'parked'>) => {
      const d = mountOf(root);
      const mounted = volumeMounted(root) && !!d;
      return {
        slug,
        name,
        root,
        main: slug === 'main',
        mounted,
        fsType: d?.fsType ?? null,
        sizeBytes: d?.sizeBytes ?? 0,
        freeBytes: d?.availableBytes ?? 0,
        // Never while the engines' start refuses the disk at the library's path: nothing of ours writes to it.
        hardlinks: mounted && slug === 'main' ? mainLinks : null,
        // Its own downloads (docs 6.25): Main always takes them; another disk by its saved state, and why it is parked.
        downloads: slug === 'main' ? 'on' : (dl?.downloads ?? 'off'),
        parked: slug === 'main' ? null : (dl?.parked?.why ?? null),
        ...count(slug),
      };
    };
    // `reason`: why it cannot be added (null: Add), the same answer `add` gives (read again there).
    const rows = free.map((d, i) => {
      // Read again after the wait (rule 3): the Mac's answer is about this row only when the volume at that mount is the
      // one that was there when the list was asked for (by this read, or by the one it shares) and is there now. A disk
      // that holds a library must also have a mark that can be read (the advice to erase it rests on this), and one
      // that did not hold a library and does now has no answer of this moment.
      const has = holdsLibrary(path.join(d.mountPoint, 'CineHarbor'));
      const ofNow = read.keys.get(d.mountPoint) === keys[i] && this.volumeKey(d.mountPoint) === keys[i] && (had[i] ? marks[i] != null : !has);
      const e = ofNow ? listed?.find((v) => v.mountPoint === d.mountPoint) : undefined;
      const sameNameAs = this.sameNameAs(d, e?.name ?? null, listed);
      const why = this.whyNotAdd(e?.uuid ?? null, has, sameNameAs);
      return { d, e, has, sameNameAs, silent: !e?.uuid, reason: why === null && d.readOnly ? ('read_only' as const) : why };
    });
    // A disk known to be none of the library's that bears a library disk's name is given another name from its row: the
    // names that are taken come from the same read of the Mac's list.
    const renamed = (r: (typeof rows)[number]) => (r.reason === 'disk_has_library_same_name' || r.reason === 'disk_same_name') && !!r.sameNameAs;
    for (const m of this.silentSince.keys()) if (!free.some((d) => d.mountPoint === m)) this.silentSince.delete(m);
    return {
      disks: [
        ...(st.libraryRoot ? [entry('main', mountOf(st.libraryRoot)?.name ?? st.libraryRoot.split('/')[2] ?? 'main', st.libraryRoot)] : []),
        ...this.extra().map((d) => entry(d.slug, d.name, d.root, d)),
      ],
      // `renameTo`: the name such a disk can be given first, for these two reasons only (null with one of them: every
      // name is taken, no button). The Mac's list not read, or read without a disk that is mounted now: which names are
      // free is not known, and the row cannot be told this time (`disk_unknown`, no advice, no button).
      candidates: rows.map((r, i) => {
        const { d, has, sameNameAs } = r;
        const taken = renamed(r) ? this.namesTaken(listed, disks) : null;
        // The Mac's list did not say which disk this is, or which names are taken: said as "checks again by itself"
        // only for ten minutes on end; after that the row says what is true and what to do (`disk_unknown_long`).
        const silent = r.silent || (renamed(r) && !taken);
        const since = silent ? (this.silentSince.get(d.mountPoint)?.key === keys[i] ? this.silentSince.get(d.mountPoint)!.since : Date.now()) : 0;
        if (silent) this.silentSince.set(d.mountPoint, { key: keys[i], since });
        else this.silentSince.delete(d.mountPoint);
        const reason = silent ? (Date.now() - since >= this.silentLong ? ('disk_unknown_long' as const) : ('disk_unknown' as const)) : r.reason;
        // A disk open for reading only cannot be renamed either.
        const renameTo = renamed(r) && taken && !d.readOnly ? this.twinName(sameNameAs!, d.fsType, disks, taken) : null;
        // The erase: offered with the volume's own id, from the same read of the Mac's list and only when that read is
        // about the volume at the mount now (`e` is set only then); or why it is not; or null for a row it is never for.
        // Whether it holds a copy of a library is the erase's own answer (`libraryCopy`, the one its question and its
        // check give): wider than `has`, which is about adding — also a file anywhere in its CineHarbor folder, and
        // the old disk of the library move by its id. Asked only for a volume the Mac named.
        const copy = r.e?.uuid ? libraryCopy(d.mountPoint, r.e.uuid, moveSourceOf(this.state), this.copyRead) : null;
        const erase = eraseOffer(listed, r.e, { reason, fsType: d.fsType, holds: copy !== null && copy !== 'unknown', unread: copy === 'unknown' }, notes, this.eraseCopies);
        return { name: d.name, mount: d.mountPoint, fsType: d.fsType, freeBytes: d.availableBytes, sizeBytes: d.sizeBytes, holdsLibrary: has, sameNameAs, reason, renameTo, readOnly: d.readOnly, erase };
      }),
      // The engines did not say just now what is on each disk: the counts are from `itemsSeenAt` (null: never seen
      // since Core started, and the counts are zeros that mean nothing).
      ...(moviesRead.fresh && showsRead.fresh ? {} : { itemsNotKnown: true, itemsSeenAt: moviesRead.at && showsRead.at ? new Date(Math.min(moviesRead.at, showsRead.at)).toISOString() : null }),
      newItemsDisk: st.newItemsDisk ?? 'main',
      // Stage (b) of the disk placement is on (docs 6.25): the card's help and the "Stop downloads to this disk" button.
      placementOpen: this.placementOpen(),
      // "Automatic": where the last new title went, and when (only in that mode, and only while that disk is a library disk).
      newItemsLast: ((l) => (st.newItemsDisk === 'auto' && l && (l.slug === 'main' || slugs.includes(l.slug)) ? { slug: l.slug, name: this.diskName(l.slug), at: new Date(l.at).toISOString(), kind: l.kind } : null))(this.state.get<PlacementRecord>(PLACEMENT_KEY)?.last.at(-1)),
      moves: this.shownMoves(),
      moveWaits: this.moveWaits(),
      // Core's own move-all (or its cancel), and whether "Cancel the move and bring everything back" is offered.
      moveAll: this.queue.status(),
      moveBackOffer: ((o) => (o ? { from: o.from, to: o.to, fromName: this.diskName(o.from), toName: this.diskName(o.to) } : null))(this.queue.active() && this.queue.status()?.mode === 'back' ? null : this.queue.backOffer()),
      disconnected: this.state.get<Disconnected>(DISCONNECTED),
      // A disconnect that did not work, for a while: the request itself may have been cut before it could say so.
      disconnectFailed: ((f) => (f && Date.now() - f.at < 30 * 60_000 ? f : null))(this.state.get<{ name: string; error: string; at: number }>(DISCONNECT_FAILED)),
    };
  }

  /**
   * The name of the library's disk this disk is named like (null: none). Only a volume whose own name is a library
   * disk's name (`volumeName`, as the Mac says it) can take that disk's path: after a restart of the Mac the two can
   * swap places, and the one that comes second is mounted as "<name> 1". A volume really named "<name> 2" mounts at
   * its own path and is not. When the Mac did not say the volume's name, its mount decides: "<name>" or "<name> <n>".
   * Names are compared by the one rule the disk erase asks by (`namedLike`: case does not count, one spelling of pointed
   * letters), and against the same names: each library disk's place, the name it has in the settings, and — when the
   * Mac's list is at hand (`listed`) — the name its own volume bears. So a row never offers an erase that the question
   * would refuse for the disk's name.
   */
  private sameNameAs(disk: { mountPoint: string }, volumeName: string | null, listed?: ListedVolume[] | null): string | null {
    const st = this.settings.get();
    const names = [st.libraryRoot, ...this.extra().map((d) => d.root)].flatMap((r) => (r && /^\/Volumes\/[^/]+/.test(r) ? [r.split('/')[2]] : []));
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (volumeName) {
      const filed = listed ? this.stack.rememberedDisks() : [];
      const own = (listed ?? []).filter((v) => v.name && filed.some((f) => sameVolumeId(f.uuid, v.uuid))).map((v) => v.name!);
      return namedLike(volumeName, [...names, ...this.extra().map((d) => d.name), ...own]);
    }
    return names.find((n) => new RegExp(`^${esc(n)}( \\d+)?$`, 'i').test(path.basename(disk.mountPoint))) ?? null;
  }

  /**
   * Why a disk cannot be added (null: it can), one answer for the list and for Add, in this order:
   * - `disk_unknown`: the Mac did not say its id, so it cannot be told from the library's own disks;
   * - `disk_is_library`: its id is the one on file of a library disk (the ids the engines' start compares): the owner's
   *   own library disk, mounted under another name;
   * - `disk_has_library`: it holds a library's folders with files and is known to be none of the library's disks —
   *   known only when EVERY library disk has its id on file; otherwise it could be the library disk whose id is
   *   missing (the file never written, unreadable, or filed under another root), and it is `disk_unknown`;
   *   `disk_has_library_same_name` when its volume also bears a library disk's name: Disk Utility would show two disks
   *   of one name, the same model and size, so it is not told to be erased but to be renamed first (`renameTwin`);
   * - `disk_same_name`: its volume has the name of one of the library's disks (`same`), and it is known to be none of
   *   them under the same condition (every library disk's id on file): it is given another name from its row
   *   (`renameTwin`); with an id missing from file it is `disk_unknown`.
   * The first two are never told to be erased or renamed: that advice is only for a disk known to be another one.
   */
  private whyNotAdd(uuid: string | null, has: boolean, same: string | null): 'disk_is_library' | 'disk_unknown' | 'disk_has_library' | 'disk_has_library_same_name' | 'disk_same_name' | null {
    if (!uuid) return 'disk_unknown';
    const filed = this.stack.rememberedDisks();
    if (filed.some((r) => sameVolumeId(r.uuid, uuid))) return 'disk_is_library';
    if (has) return !this.everyIdOnFile(filed) ? 'disk_unknown' : same ? 'disk_has_library_same_name' : 'disk_has_library';
    return !same ? null : this.everyIdOnFile(filed) ? 'disk_same_name' : 'disk_unknown';
  }

  /**
   * The name a disk that bears the library disk's name (`same`) is given: the one the library move gives an old disk
   * (`oldDiskNames`), then the same names with a number at the end, 2 to 9, shortened the way the move shortens a name.
   * Never a name mounted now (the disk would come up as "<name> 1"), nor one of any disk the Mac lists, mounted or not,
   * external or not (`listed`, of the same read), nor a library disk's, and one its format takes (exFAT and FAT: 11 letters at
   * most). Null: every one of them is taken.
   */
  private twinName(same: string, fsType: string | null, mounted: { name: string; external: boolean }[], listed: string[]): string | null {
    const st = this.settings.get();
    const taken = [st.libraryRoot, ...this.extra().map((d) => d.root)].flatMap((r) => (r && /^\/Volumes\/[^/]+/.test(r) ? [r.split('/')[2]] : []));
    taken.push(...mounted.filter((d) => d.external).map((d) => d.name), ...listed);
    const short = /^(exfat|msdos)$/i.test(fsType ?? '');
    const numbered = [2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`${same} old ${n}`, `${same.slice(0, 5).trimEnd()} old ${n}`]);
    return [...oldDiskNames(same), ...numbered].find((n) => (!short || n.length <= 11) && !taken.some((t) => t.toLowerCase() === n.toLowerCase())) ?? null;
  }

  /** A rename of a disk that bears the library disk's name, running now (one at a time). */
  private renaming = false;

  /**
   * "Rename it": gives a disk that bears a library disk's name (a copy of a library, or an empty disk) another name, so
   * that the two disks cannot be mixed up (in Finder or Disk Utility) before it is erased or added. The name is one no
   * disk the Mac lists bears at this tap (`twinName`; its list not read: nothing renamed). Only on what the Mac says of that very
   * volume now: its id, read at the tap, said, every library disk's id on file and this id none of them (the very
   * condition of the advice to erase it), and the same volume at that mount before the question, after the answer and
   * right before the rename (its device number and `volumeMark`). Renaming deletes nothing. One at a time; refused while
   * a library move runs (its switch renames disks); every step has its limit (a minute in all). Answers the new name.
   * `wanted`: the name the row offered; when it is taken by now the tap is refused (`rename_no_name`) and no other name
   * is given in its place: the row, read again, offers the next one.
   */
  async renameTwin(mount: string, wanted?: string): Promise<{ to: string }> {
    if (this.renaming) throw new Error('busy_renaming');
    this.movingLibraryRefused();
    this.eraseRefused();
    this.renaming = true;
    try {
      // A disk whose erase was begun and never seen to end is not given another name: the Mac may still erase it.
      if (await this.erasePending(mount).catch(() => true)) throw new Error('erase_pending');
      return await this.doRenameTwin(mount, wanted);
    } finally {
      this.renaming = false;
      // Whatever came of it, the list read next asks the Mac for its disks' names afresh.
      this.listRead = null;
    }
  }

  private movingLibraryRefused(): void {
    if (['copying', 'copied', 'switching'].includes(this.state.get<{ phase?: string }>('migrate')?.phase ?? '')) throw new Error('library_move_running');
  }

  private async doRenameTwin(mount: string, wanted?: string): Promise<{ to: string }> {
    const disks = await within(this.listDisks(), 15_000);
    const disk = disks.find((d) => d.mountPoint === mount && d.external);
    if (!disk) throw new Error('disk_not_found');
    const dev = this.deviceOf(mount);
    const mark = this.volumeMark(mount);
    const same = () => dev != null && mark != null && this.deviceOf(mount) === dev && this.volumeMark(mount) === mark;
    // The disk's id, asked about this one disk, and the Mac's list for the names that are taken, asked together: each
    // within 20 seconds, a minute for the whole rename.
    const [{ uuid, name }, listed] = await Promise.all([
      within(this.volumeInfo(mount), 20_000).catch(() => ({ uuid: null, name: null })),
      within(Promise.resolve().then(() => this.diskList()), 20_000).catch(() => null),
    ]);
    // Read again after the wait (rule 3): the answer is about the volume there now, or nothing is known. Nothing is
    // waited for from here to the rename, so this is also the read right before it.
    if (!same()) throw new Error('rename_unknown');
    this.movingLibraryRefused();
    const twin = this.sameNameAs(disk, name, listed);
    const why = this.whyNotAdd(uuid, holdsLibrary(path.join(mount, 'CineHarbor')), twin);
    if (why === 'disk_is_library') throw new Error('disk_is_library');
    if ((why !== 'disk_has_library_same_name' && why !== 'disk_same_name') || !twin) throw new Error('rename_unknown');
    // Which names are taken could not be found out: no name is given (rule 6).
    const taken = this.namesTaken(listed, disks);
    if (!taken) throw new Error('rename_unknown');
    // The Mac's two answers about this disk must name one volume: a list that says another id at this mount is of
    // another moment, and nothing is known.
    const inList = listed?.find((v) => v.mountPoint === mount)?.uuid;
    if (inList && !sameVolumeId(inList, uuid)) throw new Error('rename_unknown');
    const to = this.twinName(twin, disk.fsType, disks, taken);
    if (!to || (wanted && to !== wanted)) throw new Error('rename_no_name');
    try {
      await within(this.renameVolume(mount, to), 25_000);
    } catch (err) {
      const said = String((err as { stderr?: string }).stderr || (err instanceof Error ? err.message : err)).trim();
      const why = said === 'timed out' ? 'the Mac did not answer within 25 seconds' : said;
      this.log(`Library disks: the Mac did not rename "${disk.name}" to "${to}" (${why})`);
      throw new Error(`rename_failed: ${why}`);
    }
    this.log(`Library disks: "${disk.name}" (volume id ${uuid}) ${why === 'disk_same_name' ? 'had' : "holds a library's folders and had"} the library disk's name — renamed to "${to}" (nothing on it was changed)`);
    return { to };
  }

  /** Every library disk on a disk of its own (under /Volumes) has its id on file. */
  private everyIdOnFile(filed: { root: string }[]): boolean {
    const st = this.settings.get();
    return [st.libraryRoot, ...this.extra().map((d) => d.root)].every((r) => !r || !/^\/Volumes\/[^/]+/.test(r) || filed.some((f) => f.root === r));
  }

  /** Adds a connected disk as a library disk (its Movies/TV folders, in the engines and in Plex). */
  async add(mount: string, wantUuid?: string): Promise<LibraryDisk> {
    const disk = (await this.listDisks()).find((d) => d.mountPoint === mount);
    if (!disk || !disk.external) throw new Error('disk_not_found');
    if (disk.readOnly) throw new Error('read_only');
    // A disk whose erase was begun and never seen to end may be half erased, or erased a minute from now.
    if (await this.erasePending(mount).catch(() => true)) throw new Error('erase_pending');
    // Read before the checks, so that nothing is awaited between them and the settings' write: two taps (two
    // devices) add the disk once, and the second is told it is a library disk already (rule 3).
    // The Mac's list with it, for the names the library's own volumes bear: the row compares with them too, and Add
    // takes the row's own read while it is fresh (`macList`), so the two agree. A list that was not read only leaves
    // those names out: the place and the settings' names are compared all the same.
    const [{ uuid, name: volumeName }, listed] = await Promise.all([
      this.volumeInfo(mount).catch(() => ({ uuid: null, name: null })),
      within(this.macList([mount], false).p, 20_000).catch(() => null),
    ]);
    // The button after an erase names the very volume that was made: another one at that mount, or one the Mac does not
    // name, is not it.
    if (wantUuid && !sameVolumeId(uuid, wantUuid)) throw new Error('not_that_disk');
    // An erase that began during the waits above: nothing changes which disks there are while it runs.
    this.eraseRefused();
    const st = this.settings.get();
    const roots = [st.libraryRoot, ...this.extra().map((d) => d.root)].filter(Boolean) as string[];
    if (roots.some((r) => r === mount || r.startsWith(`${mount}/`))) throw new Error('already_library');
    const root = path.join(mount, 'CineHarbor');
    // The library's own disk under another name, a disk the Mac would not name, a disk that already holds a library's
    // folders with files (the old disk of a library move: a full copy would put every film and episode into Plex a
    // second time, and removing it later leaves its folders in Plex), a disk named like a library disk: refused before
    // anything is written or restarted, with the very reason the list gave.
    const same = this.sameNameAs(disk, volumeName, listed);
    const not = this.whyNotAdd(uuid, holdsLibrary(root), same);
    if (not) throw new Error(not === 'disk_same_name' ? `disk_same_name: ${same}` : not);
    // Adding a disk recreates Sonarr/Radarr (a new folder in them): never in the middle of a move.
    if (this.movesRunning()) throw new Error('move_running');
    for (const sub of [LIBRARY.movies, LIBRARY.tv]) makeDirOnDisk(path.join(root, sub));
    // The owner chose this disk for this place: its id is the one on file from now on, whatever was there for the
    // same name before (a disk removed, erased and added again has another id). Before the engines restart, so their
    // start knows it.
    this.stack.noteExtraDisk(root, uuid);
    const d: LibraryDisk = { slug: diskSlug(disk.name, this.extra().map((x) => x.slug)), name: disk.name, root };
    this.settings.update({ libraryDisks: [...this.extra(), d] });
    this.log(`Library disks: added "${d.name}" (${root}) — the engines restart to see it`);
    try {
      // macOS is asked now not to index it (not at the next 10-minute round). Not an error of the add.
      this.noIndex(mount, this.log);
    } catch {
      /* the round leaves the marker */
    }
    await this.stack.applyAndWait().catch(() => {});
    await this.plex.ensure().catch((err) => this.log(`Library disks: Plex folders not added (${err instanceof Error ? err.message : err})`));
    return d;
  }

  /** The last read of the disks that are plugged in and not mounted, shared for a short while. */
  private unmountedRead: { at: number; p: Promise<Unmounted[]> } | null = null;
  /** A "Connect" running now (one at a time). */
  private connecting = false;

  /**
   * The disks that are plugged in and not mounted, which the Mac could mount ("Connect"). Each read starts a
   * few programs of the Mac's, so two devices or a page that asks again within 15 seconds share one read.
   * Never throws: a tool that fails gives an empty list.
   */
  unmounted(): Promise<Unmounted[]> {
    if (this.unmountedRead && Date.now() - this.unmountedRead.at < 15_000) return this.unmountedRead.p;
    const p = this.partitions()
      .then((parts) => listUnmounted(parts))
      .catch(() => [] as Unmounted[]);
    this.unmountedRead = { at: Date.now(), p };
    return p;
  }

  /**
   * The same list for the page's own look (GET, every 30 seconds): the read asks the Mac one question per partition
   * and took 2 to 18 seconds also on a calm Mac. The last answer is given at once; one older than 30 seconds starts a
   * new read in the background (one at a time), and the next look has it. With no answer yet the look waits for the
   * read, `unmountedWaitMs` at most, and then says "none" for now. "Connect" never reads this: it asks the Mac itself.
   */
  private unmountedLast: { at: number; began: number; list: Unmounted[] } | null = null;
  /** When a mount was last tried ("Connect"): no read begun before it is kept. */
  private mountTriedAt = 0;
  private unmountedWaitMs = 5_000;
  async unmountedForPage(): Promise<Unmounted[]> {
    const last = this.unmountedLast;
    if (last && Date.now() - last.at < 30_000) return last.list;
    const p = this.unmounted();
    const began = this.unmountedRead?.at ?? Date.now();
    // (A mount tried since the read began drops its answer, since the disk has left the list. A later look that started
    // another read does not: on Nov 19 a Mac slower than half a minute had every answer thrown away, and every look waited.)
    void p.then((list) => {
      if (began >= this.mountTriedAt && (!this.unmountedLast || began >= this.unmountedLast.began)) this.unmountedLast = { at: Date.now(), began, list };
    });
    if (last) return last.list;
    let timer: NodeJS.Timeout | undefined;
    return (await Promise.race([p, new Promise<null>((r) => (timer = setTimeout(() => r(null), this.unmountedWaitMs)))]).finally(() => clearTimeout(timer))) ?? [];
  }

  /** Why "Connect" cannot run now (null: it can). Synchronous: asked again after every wait. */
  private connectRefused(): string | null {
    const quiet = this.state.get<{ phase?: string }>('quiet.all')?.phase;
    // Stop everything ejects the library disks and tells the owner when they can be unplugged.
    if (quiet && quiet !== 'idle') return 'stop_everything_on';
    // A library copy reads and writes its two disks for days; its switch unmounts and renames them.
    if (['copying', 'switching'].includes(this.state.get<{ phase?: string }>('migrate')?.phase ?? '')) return 'library_move_running';
    return null;
  }

  /**
   * Volumes whose mount was ended by its time limit, and when: the Mac goes on checking such a disk (a 24 TB exFAT
   * disk pulled out without an eject is checked whole) and mounts it by itself when the check ends. A second tap
   * within ten minutes starts no other mount. Memory only.
   */
  private mountChecks = new Map<string, number>();

  /**
   * "Connect": mounts the disk (plugged in, not mounted) whose volume id the screen showed, found again in a
   * fresh list (its device id can change when it is plugged in again). Nothing else: the mount starts nothing.
   * A library disk is mounted too — nothing else in the app mounts a disk that is plugged in and not mounted, and
   * the owner is often away from home — and the answer says what comes next, only when it is true: `reconnect`
   * for the disk disconnected on purpose (then "Connected, start everything"); `engines` when the engines' start
   * waits for this disk alone (`library_disk_missing`, every other library disk mounted: it is tried every minute,
   * and its identity check runs as always). While another disk holds a library disk's path, or cannot be told,
   * the disk mounted comes up under another name and the engines stay stopped: `enginesStopped`. The list read
   * here is the one the page reads next (a mount clears it: the disk has left it).
   */
  async connect(uuid: string): Promise<{ name: string | null; next?: 'reconnect' | 'engines'; enginesStopped?: true }> {
    if (this.connecting) throw new Error('busy_connecting');
    this.eraseRefused();
    this.connecting = true;
    let mountTried = false;
    let fresh: Unmounted[] | null = null;
    try {
      const refused = this.connectRefused();
      if (refused) throw new Error(refused);
      // The Mac still checks this disk (a mount ended by its minute): answered at once, before its list is read —
      // that read can be slow while the Mac checks a large disk, and the owner away from home waits for it.
      const checking = this.mountChecks.get(uuid);
      if (uuid && checking && Date.now() - checking < 10 * 60_000) throw new Error('mount_checking');
      const list = await listUnmounted(await this.partitions().catch(() => []));
      fresh = list;
      // Asked again after the wait (rule 3).
      const again = this.connectRefused();
      if (again) throw new Error(again);
      const disk = list.find((d) => sameVolumeId(d.uuid, uuid));
      if (!uuid || !disk) {
        this.mountChecks.delete(uuid);
        throw new Error('disk_not_found');
      }
      const lib = this.stack.rememberedDisks().find((r) => sameVolumeId(r.uuid, uuid));
      const away = this.state.get<Disconnected>(DISCONNECTED);
      const wait = this.stack.diskWait();
      // The library disks the start still waits for, this one included (it is not mounted yet).
      const missing = lib && wait === 'missing' ? [this.settings.get().libraryRoot, ...this.extra().map((d) => d.root)].filter((r): r is string => !!r && !this.mounted(r)) : [];
      const next = !lib ? undefined : away ? (this.hostRoot(away.slug) === lib.root ? 'reconnect' : undefined) : missing.length === 1 && missing[0] === lib.root ? 'engines' : undefined;
      const enginesStopped = !!lib && !away && (wait === 'changed' || wait === 'unknown');
      mountTried = true;
      try {
        await this.mountDevice(disk.device);
      } catch (err) {
        const why = String((err as { stderr?: string }).stderr || (err instanceof Error ? err.message : err)).trim();
        if ((err as { killed?: boolean }).killed) {
          this.mountChecks.set(uuid, Date.now());
          this.log(`Library disks: the Mac is still checking "${disk.name ?? disk.device}" after a minute — it connects it by itself when the check ends`);
          throw new Error('mount_checking');
        }
        this.log(`Library disks: the Mac did not connect "${disk.name ?? disk.device}" (${why})`);
        throw new Error('mount_failed');
      }
      this.mountChecks.delete(uuid);
      this.log(`Library disks: "${disk.name ?? disk.device}" connected (mounted by the owner's tap)${next === 'reconnect' ? ' — "Connected, start everything" starts everything' : next === 'engines' ? ' — the engines\' start finds it within a minute' : ''}`);
      return { name: disk.name, ...(next ? { next } : {}), ...(enginesStopped ? { enginesStopped: true as const } : {}) };
    } finally {
      this.connecting = false;
      // The page reads the list next: after a mount (tried) a fresh read, else the list read just now.
      if (mountTried) {
        this.unmountedRead = this.listRead = null;
        this.unmountedLast = null;
        this.mountTriedAt = Date.now();
      }
      else if (fresh) {
        this.unmountedRead = { at: Date.now(), p: Promise.resolve(fresh) };
        this.unmountedLast = { at: Date.now(), began: Date.now(), list: fresh };
      }
    }
  }

  /** Plex, when connected in the app (null: no token). Set where Core starts; tests hand in a fake. */
  plexFolders: () => PlexFolderSide | null = () => null;

  /**
   * Removes a library disk that holds nothing any more. Its folders go from Plex too (the owner, Nov 23: they stayed,
   * and the erase of that disk then refused). `plex`: how that went (null: Plex not connected) — a Plex that did not
   * answer does not keep the disk in the library; it is said, so the owner knows a folder may be left there.
   */
  async remove(slug: string, eject = false): Promise<{ plex: { outcome: DropResult['outcome']; removed: number; left: number } | null }> {
    if (slug === 'main') throw new Error('main_disk');
    const d = this.extra().find((x) => x.slug === slug);
    if (!d) throw new Error('disk_not_found');
    // A disk whose downloads are not off may hold torrents that owe the private site their sharing (docs 6.25, design
    // 3.7.3): never removed while one is saved on it, nor when that cannot be told.
    if ((d.downloads ?? 'off') !== 'off') await this.refuseForDownloads(slug, d.root);
    const slugs = this.extra().map((x) => x.slug);
    const [movies, shows] = await Promise.all([this.items('movie'), this.items('tv')]);
    if ([...movies, ...shows].some((x) => diskOf(x.path, slugs) === slug)) throw new Error('disk_not_empty');
    // A disk that looks empty while files are still being copied off it (Sonarr/Radarr change an item's
    // path at once, the files follow) is not removed. Nor while any other move runs: removing a disk
    // starts the engines again, and they are the ones doing the moving.
    if (this.movesRunning()) throw new Error('move_running');
    this.settings.update({ libraryDisks: this.extra().filter((x) => x.slug !== slug), ...(this.settings.get().newItemsDisk === slug ? { newItemsDisk: 'main' } : {}) });
    // The lines of the moves that ended on it are closed with it (none runs now: checked above).
    this.closeMovesTo((to) => to === slug);
    // Its root folders go from Sonarr/Radarr (nothing uses them now).
    for (const [client, sub] of [
      [this.stack.engines().radarr, LIBRARY.movies],
      [this.stack.engines().sonarr, LIBRARY.tv],
    ] as const) {
      const roots = await client.get<{ id: number; path: string }[]>('/rootfolder').catch(() => []);
      for (const r of roots.filter((x) => x.path.replace(/\/$/, '') === `${diskMount(slug)}/${sub}`)) await client.delete(`/rootfolder/${r.id}`).catch(() => {});
    }
    // Its folders go from every Plex library (every other folder sent unchanged; a library never left with none).
    const px = this.plexFolders();
    let plex: { outcome: DropResult['outcome']; removed: number; left: number } | null = null;
    if (px) {
      const r = await dropFolders(px, (f) => underRoot(f, d.root)).catch((): DropResult => ({ outcome: 'plex_no_answer', removed: [], left: [] }));
      plex = { outcome: r.outcome, removed: r.removed.length, left: r.left.length };
      this.log(`Library disks: removing "${d.name}" — ${dropSaid(r)}`);
    }
    // Its id is no longer the library's: a disk added later under the same name is not compared with it.
    try {
      this.stack.forgetExtraDisk(d.root);
    } catch (err) {
      this.log(`Library disks: could not forget which disk "${d.name}" was (${err instanceof Error ? err.message : err}); adding a disk there notes its own`);
    }
    this.log(`Library disks: removed "${d.name}" (its files were left as they are)`);
    // The engines restart without it (it is no longer mounted in them); then it can be ejected.
    await this.stack.applyAndWait().catch(() => {});
    if (eject) {
      const mount = (await listDisks()).find((x) => d.root === x.mountPoint || d.root.startsWith(`${x.mountPoint}/`))?.mountPoint;
      if (mount) {
        try {
          await run('diskutil', ['eject', mount]);
          this.log(`Library disks: "${d.name}" ejected — it can be unplugged`);
        } catch {
          throw new Error('eject_failed');
        }
      }
    }
    return { plex };
  }

  /**
   * The download program's list, really read: no answer (or a list still loading) refuses `disk_downloads_unknown`; any
   * torrent saved on the disk or in its categories refuses `disk_has_downloads` with what they owe (the sentence's
   * numbers); a disk not mounted refuses `disk_away`.
   */
  private async refuseForDownloads(slug: string, root: string): Promise<void> {
    if (!this.diskThere(root)) throw new Error('disk_away');
    const memory = seedDuty().memory(this.state as never);
    const now = Date.now();
    const list = (await this.stack.engines().qbit.torrents(60_000).catch(() => null)) as unknown as QuietRow[] | null;
    if (!list || listTellsNothing(list, memory, now)) throw new Error('disk_downloads_unknown');
    const on = list.filter((t) => torrentOnDisk(t, slug));
    if (!on.length) return;
    const duty = dutyOnDisk(on, (t) => ({ private: countedAsSite(t as never), ...seedDuty().owed(t as never, memory) }), now);
    this.log(`Library disks: not removed — ${duty.n} download(s) on it, ${duty.k} owing the private site`);
    throw new Error(dutyCode(duty));
  }
  /** Whether a disk's folder is on a mounted disk (replaced in tests). */
  private diskThere = (root: string) => volumeMounted(root);

  /** 'main', a library disk's slug, or 'auto' (the disk with the most room at each add, `placeAuto`). */
  setNewItemsDisk(slug: string) {
    if (slug !== 'main' && slug !== 'auto' && !this.extra().some((d) => d.slug === slug)) throw new Error('disk_not_found');
    this.settings.update({ newItemsDisk: slug });
    // His tap is his choice: "main" tapped is never turned into "Automatic" by stage (b).
    this.state.set(NEW_ITEMS_TAPPED, Date.now());
  }

  /**
   * Stage (b)'s turn-on (docs 6.25, design 3.5.5): the default "main", which he may never have tapped, becomes
   * "Automatic" once (`placement.autoMigrated`). A disk he chose, or "main" he tapped, is kept.
   */
  migrateToAuto(): void {
    if (this.state.get(AUTO_MIGRATED)) return;
    const mode = this.settings.get().newItemsDisk ?? 'main';
    const tapped = !!this.state.get(NEW_ITEMS_TAPPED);
    this.state.set(AUTO_MIGRATED, { at: Date.now(), from: mode, changed: mode === 'main' && !tapped });
    if (mode !== 'main' || tapped) return;
    this.settings.update({ newItemsDisk: 'auto' });
    this.log('Library disks: new titles now go by themselves to the disk with the most room (the default "main" was never chosen by hand)');
  }

  /**
   * Root folder (inside the engines) for a NEW movie or show (engines/library.ts asks only when the title is not in the
   * engine yet: a new episode or season of a show already there stays in the show's own folder, and nothing asks).
   */
  newItemsFolder(kind: Kind): string {
    const slug = this.settings.get().newItemsDisk ?? 'main';
    const sub = kind === 'movie' ? LIBRARY.movies : LIBRARY.tv;
    if (slug === 'auto') return `${diskPrefix(this.placeAuto(kind))}/${sub}`;
    const ok = slug === 'main' || this.extra().some((d) => d.slug === slug);
    return `${diskPrefix(ok ? slug : 'main')}/${sub}`;
  }

  /**
   * Stage (b) is on (docs 6.25): the stage is (b) or later, the kill switch is off, and an extra disk has downloads
   * (on, closed or draining). Then new titles go only to Main and the disks whose downloads are on with their clients
   * open (L2); none such: Main. Until then "Automatic" stays place-312's (`placeAuto`, the import a copy), unchanged.
   */
  placementOpen(): boolean {
    const st = this.settings.get();
    const stage = stageOn((k) => this.state.get(k), st);
    return (stage === 'b' || stage === 'c') && this.extra().some((d) => (d.downloads ?? 'off') !== 'off');
  }

  /**
   * Stage (b): whether a new title (a show, the larger estimate) would find a disk now, by the last download list read
   * (not read: nothing reserved but the recent homes). Null before stage (b). For Discovery's pause (system/space.ts).
   */
  roomForNew(): boolean | null {
    if (!this.placementOpen()) return null;
    const now = Date.now();
    const log = this.state.get<PlaceLogEntry[]>(PLACE_LOG_KEY) ?? [];
    const homes = log.filter((x) => x.disk).map((x) => ({ at: x.at, slug: x.disk!, kind: x.kind, engineId: x.engineId, origin: x.origin }));
    const reserved = reservedOf(this.lastTorrents?.rows ?? [], diskOfContainerPath, homes, null, now);
    const disks: DiskIn[] = this.placeDisks().map((d) => {
      const x = this.extra().find((y) => y.slug === d.slug);
      return { ...d, downloads: d.slug === 'main' ? 'on' : x?.parked ? 'closed' : (x?.downloads ?? 'off'), reserved: reserved.get(d.slug) ?? 0 };
    });
    const p = placeFor({ kind: 'tv', origin: 'list', showDisk: null, override: null, disks });
    // The disks not read is not "full": Discovery goes on (its adds are placed one by one and refused if need be).
    return p.disk !== null || p.why === 'no-disk-known';
  }

  /** One placement at a time (design 3.6): two adds in the same second each count the one before. */
  private placing: Promise<unknown> = Promise.resolve();
  private placeSeq = 0;
  /** The last list of qBittorrent really read, kept for `RESERVE_MS` (a list that does not come uses it). */
  private lastTorrents: { at: number; rows: { save_path?: string; amount_left?: number; progress?: number }[] } | null = null;

  /**
   * Where a NEW title goes, with the tag its POST carries (engines/library.ts). Before stage (b): exactly as before
   * (`newItemsFolder`, no tag). From stage (b): `placeFor` with each disk read now and the running tally; `settle`
   * saves the engine's id on the record once the POST answered (its estimate then stops counting once it is queued).
   * No disk can take it: `no_room`; the disks or the download list could not be read: `placement_unknown` (never a guess).
   */
  async newItemsHome(kind: Kind, origin: Origin = 'owner'): Promise<{ root: string; tag: string | null; settle?: (engineId: number) => void }> {
    if (!this.placementOpen()) return { root: this.newItemsFolder(kind), tag: null };
    const run = this.placing.then(() => this.placeB(kind, origin));
    this.placing = run.catch(() => {});
    return run;
  }

  private async placeB(kind: Kind, origin: Origin): Promise<{ root: string; tag: string | null; settle?: (engineId: number) => void }> {
    const now = Date.now();
    const e = this.stack.engines() as unknown as {
      qbit?: { torrents: (ms?: number) => Promise<unknown[]> };
      radarr?: { get: <T>(p: string, ms?: number) => Promise<T> };
      sonarr?: { get: <T>(p: string, ms?: number) => Promise<T> };
    };
    const rows = (await e.qbit?.torrents(20_000).catch(() => null)) as (QuietRow & { save_path?: string; amount_left?: number })[] | null | undefined;
    if (rows && !listTellsNothing(rows, seedDuty().memory(this.state as never), now)) this.lastTorrents = { at: now, rows };
    const kept = this.lastTorrents && now - this.lastTorrents.at < RESERVE_MS ? this.lastTorrents.rows : null;
    const queueIds = async (c: typeof e.radarr, field: 'movieId' | 'seriesId') => {
      const q = await c?.get<{ records?: Record<string, unknown>[] }>('/queue?pageSize=1000', 20_000).catch(() => null);
      return q?.records ? new Set(q.records.map((r) => Number(r[field])).filter(Number.isFinite)) : null;
    };
    const [qm, qt] = await Promise.all([queueIds(e.radarr, 'movieId'), queueIds(e.sonarr, 'seriesId')]);
    const log = this.state.get<PlaceLogEntry[]>(PLACE_LOG_KEY) ?? [];
    const homes = log.filter((x) => x.disk).map((x) => ({ at: x.at, slug: x.disk!, kind: x.kind, engineId: x.engineId, origin: x.origin }));
    const reserved = kept ? reservedOf(kept, diskOfContainerPath, homes, qm && qt ? { movie: qm, tv: qt } : null, now) : null;
    const st = this.settings.get();
    const mode = st.newItemsDisk ?? 'main';
    const disks: DiskIn[] | null = reserved
      ? this.placeDisks().map((d) => {
          const x = this.extra().find((y) => y.slug === d.slug);
          return { ...d, downloads: d.slug === 'main' ? 'on' : x?.parked ? 'closed' : (x?.downloads ?? 'off'), reserved: reserved.get(d.slug) ?? 0 };
        })
      : null;
    const sub = kind === 'movie' ? LIBRARY.movies : LIBRARY.tv;
    let list = disks;
    let p = placeFor({ kind, origin, showDisk: null, override: mode === 'auto' ? null : mode, disks: list });
    // The chosen disk's folder, made the disk-aware way when missing; one where it cannot be made is passed over.
    while (p.disk && p.disk !== 'main' && list) {
      const dir = path.join(this.hostRoot(p.disk) ?? '', sub);
      try {
        if (!this.exists(dir)) this.makeDir(dir);
        break;
      } catch {
        const bad = p.disk;
        list = list.map((d) => (d.slug === bad ? { ...d, busy: 'folder could not be made' } : d));
        p = placeFor({ kind, origin, showDisk: null, override: mode === 'auto' ? null : mode, disks: list });
      }
    }
    const label = (slug: string) => diskLabel(slug, { extra: this.extra().map((x) => ({ slug: x.slug, root: x.root })) });
    // Its own id: two adds in the same millisecond must each get their own engine id.
    const entry: PlaceLogEntry = { id: `${now}-${++this.placeSeq}`, at: now, kind, origin, disk: p.disk, why: p.why, room: p.disk ? (p.room ?? null) : null, reserved: p.disk && reserved ? (reserved.get(p.disk) ?? 0) : null };
    // Saved before the answer (rule 1): the next add in the flight, and a restart, count it. No disk: nothing to count.
    if (p.disk) this.state.set(PLACE_LOG_KEY, capPlaceLog([...log, entry]));
    const others = [...p.eligible.filter((x) => x.slug !== p.disk).map((x) => `${label(x.slug)} ${Math.round(x.room / 1e9)} GB`), ...p.skipped.map((x) => `${label(x.slug)} ${x.why}`)].join(', ') || 'none';
    this.log(`Placement: ${kind === 'movie' ? 'film' : 'show'} → ${p.disk ? label(p.disk) : 'none'} (${p.why}; others: ${others})`);
    if (!p.disk) throw Object.assign(new Error(p.why === 'no-room' ? 'no_room' : 'placement_unknown'), { statusCode: p.why === 'no-room' ? 409 : 503 });
    const settle = (engineId: number) => {
      const all = this.state.get<PlaceLogEntry[]>(PLACE_LOG_KEY) ?? [];
      this.state.set(PLACE_LOG_KEY, all.map((x) => (x.id === entry.id ? { ...x, engineId } : x)));
    };
    return { root: `${diskPrefix(p.disk)}/${sub}`, tag: p.disk === 'main' ? null : `disk-${p.disk}`, settle };
  }

  /** Called after each move job ends (set by server.ts: the tag repair). */
  onMoveEnded: () => void = () => {};

  /** A library folder's size and free room, from `statfs` at the moment it is asked (replaced in tests). */
  private space = (root: string): { size: number; free: number } | null => {
    try {
      const s = fs.statfsSync(root);
      return { size: s.blocks * s.bsize, free: s.bavail * s.bsize };
    } catch {
      return null;
    }
  };
  /** Makes a folder only on a disk that is there now (`makeDirOnDisk`; replaced in tests). */
  private makeDir = makeDirOnDisk;
  /** The names of the disks a disk-health warning stands for now (set by server.ts; none until then). */
  warnedDisks: () => string[] = () => [];
  /**
   * What the adds of the last ten minutes are counted for, per disk: the Mac's free room drops only once the files are
   * imported, hours later, so a burst of adds would otherwise all go to the same disk. Memory only: lost at a restart,
   * which costs at most one burst's spread.
   */
  private tally: { slug: string; bytes: number; at: number }[] = [];

  /** Each library disk as the picker needs it, read now: Main first, then the stored order. */
  private placeDisks(): PlaceDisk[] {
    const st = this.settings.get();
    const disc = this.state.get<Disconnected>(DISCONNECTED);
    const rename = this.state.get<{ phase?: string; which?: string }>('disks.rename');
    const renaming = rename && !['idle', 'done', 'undone', 'failed'].includes(rename.phase ?? 'idle') ? rename.which : null;
    const all = this.queue.active() ? this.queue.status() : null;
    const movesTo = new Set(this.moves().filter((m) => !m.finishedAt).map((m) => m.to));
    let warned: string[] = [];
    try {
      warned = this.warnedDisks();
    } catch {
      warned = [];
    }
    const mainName = /^\/Volumes\/([^/]+)/.exec(st.libraryRoot ?? '')?.[1] ?? null;
    const disks = [...(st.libraryRoot ? [{ slug: 'main', name: mainName, root: st.libraryRoot }] : []), ...this.extra()];
    return disks.map((d) => {
      // Whether it is there is asked right before its room is read: the folder of a disk that is away is on the Mac's own disk.
      const mounted = this.mounted(d.root);
      const sp = mounted ? this.space(d.root) : null;
      const busy =
        disc?.slug === d.slug || this.disconnecting === d.slug
          ? 'disconnected'
          : renaming === d.slug
            ? 'being renamed'
            : all && (all.from === d.slug || all.to === d.slug)
              ? 'move-all'
              : movesTo.has(d.slug)
                ? 'a move to it'
                : null;
      return { slug: d.slug, mounted, busy, warned: !!d.name && warned.includes(d.name), sizeBytes: sp?.size ?? null, freeBytes: sp?.free ?? null };
    });
  }

  /**
   * "Automatic": the disk with the most room for this one new title (system/placement.ts), its folder made when it is
   * missing, counted in the tally, said in the log and kept for State now. Synchronous: no wait between the reads and
   * the answer. A disk where the folder cannot be made is passed over; none left is Main, as before.
   */
  private placeAuto(kind: Kind): string {
    const now = Date.now();
    this.tally = this.tally.filter((t) => now - t.at < TALLY_MS);
    const counted = new Map<string, number>();
    for (const t of this.tally) counted.set(t.slug, (counted.get(t.slug) ?? 0) + t.bytes);
    let disks = this.placeDisks();
    const sub = kind === 'movie' ? LIBRARY.movies : LIBRARY.tv;
    let p = pickDisk(disks, kind, counted);
    while (!p.fallback) {
      const dir = path.join(this.hostRoot(p.slug) ?? '', sub);
      try {
        if (!this.exists(dir)) this.makeDir(dir);
        break;
      } catch {
        const bad = p.slug;
        disks = disks.map((d) => (d.slug === bad ? { ...d, busy: 'folder could not be made' } : d));
        p = pickDisk(disks, kind, counted);
      }
    }
    this.tally.push({ slug: p.slug, bytes: ESTIMATE[kind], at: now });
    this.log(placementSaid(kind, p));
    const rec = this.state.get<PlacementRecord>(PLACEMENT_KEY);
    const entry: PlacementRecord['last'][number] = { at: now, kind, slug: p.slug, mode: 'auto', free: p.free, ...(p.fallback ? { fallback: p.fallback } : {}), ...(p.skipped.length ? { skipped: p.skipped } : {}) };
    this.state.set(PLACEMENT_KEY, { last: [...(rec?.last ?? []), entry].slice(-10) });
    return p.slug;
  }

  /** An engine move job, or a move-all / cancel of Core's own queue, that has not ended. */
  movesRunning(): boolean {
    return this.moves().some((m) => !m.finishedAt) || this.queue.active();
  }

  private moves(): MoveJob[] {
    return this.state.get<MoveJob[]>(MOVES) ?? [];
  }

  private saveMove(j: MoveJob) {
    this.state.set(MOVES, [...this.moves().filter((x) => x.id !== j.id), j].slice(-50));
  }

  /**
   * The moves the card shows: every one that still runs, and of those that ended only what is still true (the owner,
   * Nov 23: two red lines "The move to … did not finish. Items not moved: 423" stayed after a cancel had brought
   * everything back and the disk they name had left the library). Not shown: a line he closed; a move to a disk that is
   * no longer a library disk; a move that began before a cancel that has ended (its run, or the "handled up to" time
   * moveall.ts keeps once the run is closed: that cancel took the move on); a move that began more than seven days ago
   * (its cancel is offered that long); a move that ended well, a day after its end (web/src/outcomes.ts). `toName`: the disk's name, so
   * a line never says the disk's lower-case id.
   */
  private shownMoves(): (MoveJob & { toName: string })[] {
    const now = Date.now();
    const ours = new Set(['main', ...this.extra().map((d) => d.slug)]);
    const run = this.state.get<{ mode?: string; stage?: string; startedAt?: number }>(MOVE_ALL);
    // While a cancel still brings things back, "did not finish" is still true.
    const handled = run?.mode === 'back' && run.stage !== 'done' ? 0 : Math.max(run?.mode === 'back' ? (run.startedAt ?? 0) : 0, this.state.get<number>(BACK_HANDLED) ?? 0);
    const said = (m: MoveJob) =>
      !m.closedAt && ours.has(m.to) && m.startedAt > handled && now - m.startedAt < MOVE_PROBLEM_SAID_FOR && (!!m.problem || !!m.error || now - (m.finishedAt ?? now) < MOVE_SAID_FOR);
    return this.moves()
      .filter((m) => !m.finishedAt || said(m))
      .slice(-20)
      .map((m) => ({ ...m, toName: this.diskName(m.to) }));
  }

  /**
   * The "x" on a move's line. Saved on the job itself (no wait between the read and the save), so the line stays closed
   * after a restart and on the owner's other device. Only a move that has ended has a line to close (false for one that
   * still runs). The job is kept: the cancel's offer and the space checks read it as before. A second tap, or an id
   * that is no longer on the list, closes nothing more and is no error.
   */
  closeMove(id: string): boolean {
    const all = this.moves();
    const j = all.find((x) => x.id === id);
    if (j && !j.finishedAt) return false;
    if (j && !j.closedAt) this.state.set(MOVES, all.map((x) => (x.id === id ? { ...x, closedAt: Date.now() } : x)));
    return true;
  }

  /**
   * A disk that leaves the library takes the lines of its ended moves with it, for good: `shownMoves` hides them by the
   * disk's id, and a disk added later under the same name gets the same id, so without the saved close the old lines
   * would come back for a disk they were never about. No wait between the read and the save.
   */
  private closeMovesTo(gone: (slug: string) => boolean): void {
    const all = this.moves();
    const mine = (m: MoveJob) => !!m.finishedAt && !m.closedAt && gone(m.to);
    if (all.some(mine)) this.state.set(MOVES, all.map((m) => (mine(m) ? { ...m, closedAt: Date.now() } : m)));
  }

  /**
   * Moves movies or shows to another disk. Sonarr/Radarr copy the files there and delete them here, one
   * item after another, in the background. Checked first: the disk is connected and has room.
   */
  async move(kind: Kind, ids: number[], to: string, opts: { anyway?: boolean; wait?: MoveWait } = {}): Promise<MoveJob> {
    // Not while "Stop everything" is on: it is about to stop the engines (they do the moving) and eject the disks.
    const quiet = this.state.get<{ phase?: string }>('quiet.all')?.phase;
    if (quiet && quiet !== 'idle' && quiet !== 'starting') throw new Error('stop_everything_on');
    // Nor during a library move: its copy counted the space once, and its switch stops the engines.
    if (['copying', 'copied', 'switching'].includes(this.state.get<{ phase?: string }>('migrate')?.phase ?? '')) throw new Error('library_move_running');
    // A season's files in a holding folder (engines/placeseason.ts): no show's folder moves until that run has ended.
    if (seasonPlaceOpen((k) => this.state.get(k))) throw new Error('season_place_running');
    // A title that already waits for its viewing: the same tap gets its wait back, another move of it is refused.
    this.waitedFor(kind, ids, to, opts.wait?.id);
    // A title in Core's own move-all (or its cancel) is moved by it, one at a time: not by the engine beside it.
    if (ids.some((id) => this.queue.holds(kind, id))) throw new Error('move_all_running');
    const root = this.hostRoot(to);
    if (!root) throw new Error('disk_not_found');
    if (!volumeMounted(root)) throw new Error('disk_not_connected');
    const slugs = this.extra().map((d) => d.slug);
    const all = await this.items(kind);
    const chosen = all.filter((x) => ids.includes(x.id) && diskOf(x.path, slugs) !== to);
    if (!chosen.length) throw new Error('nothing_to_move');
    const fromDisks = new Set(chosen.map((x) => diskOf(x.path, slugs)));
    for (const f of fromDisks) {
      const r = f ? this.hostRoot(f) : null;
      if (r && !volumeMounted(r)) throw new Error('disk_not_connected');
    }
    const bytes = chosen.reduce((n, x) => n + this.size(x), 0);
    const free = (await this.listDisks()).filter((d) => root === d.mountPoint || root.startsWith(`${d.mountPoint}/`)).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0]?.availableBytes ?? 0;
    // What other moves are still bringing to this disk counts too (on the safe side: all of it).
    const coming = this.moves().filter((m) => !m.finishedAt && m.to === to).reduce((n, m) => n + m.bytes, 0);
    if (bytes + coming + MARGIN > free) throw new Error('not_enough_space');
    const toFolder = `${diskPrefix(to)}/${kind === 'movie' ? LIBRARY.movies : LIBRARY.tv}`;
    const e = this.stack.engines();
    const job: MoveJob = {
      id: `${Date.now()}`,
      kind,
      ids: chosen.map((x) => x.id),
      titles: chosen.map((x) => x.title).slice(0, 50),
      to,
      fromFolders: [...new Set(chosen.map((x) => x.path!.replace(/\/[^/]+\/?$/, '')))],
      fromPaths: chosen.map((x) => x.path!.replace(/\/$/, '')),
      toFolder,
      bytes,
      startedAt: Date.now(),
    };
    // Does any of it play now? Asked after every other check (a doomed move is refused now, not after the film), and
    // before the checks below are read again. A title that plays, or of which Core cannot tell (rule 6), is not sent to
    // the engine: the whole move waits until that viewing ends. "Anyway" does not pass this: the owner's yes was to
    // the viewing mode's hold, not to a copy from under the TV.
    const look = await this.playLook();
    // Asked again after the waits above (rule 3), with no wait from here to the save: a disconnect, Stop
    // everything or a library copy that began meanwhile, or a disk that went away, refuses the move. (A
    // disconnect saves its record before its first wait: one of the two is always refused.)
    this.checkStillFree(root, fromDisks);
    const playing = splitPlaying(look, kind, job.ids);
    if (playing.wait.length) {
      this.waitedFor(kind, job.ids, to, opts.wait?.id);
      throw new PlayingWait(this.saveWaitFor(kind, chosen, to, playing, opts));
    }
    // Someone is watching: the files would be copied from disk to disk during the film. Asked after every
    // other check (a doomed move is refused now, not after the film) and right before the job is saved, with
    // no wait in between: a saved job counts as running and blocks Stop everything, the switch, a disconnect
    // and cleanup, so nothing may be saved for a move that only waits. "anyway" skips only this.
    if (!opts.anyway && this.viewingHold()) throw new ViewingHeld();
    // Stage (b): nothing of it in flight (its engine's queue and qBittorrent's list, both really read), and its disk tag
    // goes with its path in the same call (design 3.5.4). The reads come last: an await here, so the checks are read again.
    const tags = this.placementOpen() ? await this.moveTags(kind, chosen.map((x) => x.id), to) : null;
    if (tags) this.checkStillFree(root, fromDisks);
    // Saved before the engine is asked: when its answer comes too late (it is slow with many items) the
    // move may be running all the same, and must be followed — nothing that restarts the engines, ejects
    // a disk or switches the library may happen meanwhile. Only a clear refusal takes it off the list.
    this.saveMove(job);
    if (tags) noteMoved(this.state, kind, job.ids);
    try {
      if (tags) {
        // One call per set of his other tags: each title's path and its new disk tag together, his tags kept.
        for (const g of tags) {
          if (kind === 'movie') await e.radarr.put('/movie/editor', { movieIds: g.ids, rootFolderPath: toFolder, moveFiles: true, tags: g.tags, applyTags: 'replace' });
          else await e.sonarr.put('/series/editor', { seriesIds: g.ids, rootFolderPath: toFolder, moveFiles: true, tags: g.tags, applyTags: 'replace' });
        }
      } else if (kind === 'movie') await e.radarr.put('/movie/editor', { movieIds: chosen.map((x) => x.id), rootFolderPath: toFolder, moveFiles: true });
      else await e.sonarr.put('/series/editor', { seriesIds: chosen.map((x) => x.id), rootFolderPath: toFolder, moveFiles: true });
    } catch (err) {
      if (/HTTP 4\d\d/.test(String(err instanceof Error ? err.message : err))) {
        this.state.set(MOVES, this.moves().filter((x) => x.id !== job.id));
        throw err;
      }
      this.log(`Library disks: the engine did not confirm the move (${err instanceof Error ? err.message : err}) — following it anyway`);
      // Not known to have begun: it is ended only once the engine has shown it, or the items have been looked at.
      this.saveMove({ ...job, unconfirmed: true });
    }
    this.log(`Library disks: moving ${chosen.length} ${kind === 'movie' ? 'movie(s)' : 'show(s)'} (${(bytes / 1e9).toFixed(0)} GB) to "${this.diskName(to)}"`);
    return job;
  }

  /**
   * Stage (b), before his move (design 3.5.4): nothing of these titles may be in flight. Both reads must come: the
   * engine's queue (no item of the title) and qBittorrent's list (no torrent in an engine category or Core's packs that
   * the title's history says was grabbed and not imported yet). A torrent whose import is in the history only seeds:
   * not in flight. Either read missing: not known, refused (`download_unknown`); in flight: `download_in_flight`. Then the
   * tags each title gets with its new path: its own tags less every `disk-*` / `park-*`, plus `disk-<to>` for a disk that
   * takes downloads (none for Main), grouped so each group is one call.
   */
  private async moveTags(kind: Kind, ids: number[], to: string): Promise<{ ids: number[]; tags: number[] }[]> {
    const e = this.stack.engines();
    const c = (kind === 'movie' ? e.radarr : e.sonarr) as unknown as { get: <T>(p: string, ms?: number) => Promise<T>; post: <T>(p: string, b: unknown) => Promise<T> };
    const field = kind === 'movie' ? 'movieId' : 'seriesId';
    const [queue, rows] = await Promise.all([
      c.get<{ records?: Record<string, unknown>[] }>('/queue?pageSize=1000', 30_000).catch(() => null),
      (e.qbit.torrents(30_000) as Promise<unknown>).catch(() => null) as Promise<(QuietRow & { hash: string; category?: string })[] | null>,
    ]);
    if (!queue?.records || !rows || listTellsNothing(rows, seedDuty().memory(this.state as never), Date.now())) throw new Error('download_unknown');
    if (queue.records.some((r) => ids.includes(Number(r[field])))) throw new Error('download_in_flight');
    const held = new Set(rows.filter((t) => isEngineCategory(t.category) || t.category === PACKS_CATEGORY).map((t) => t.hash.toLowerCase()));
    type Hist = { eventType?: string; downloadId?: string };
    const settled = /imported|failed|ignored/i;
    for (const id of ids) {
      const h = await c.get<Hist[] | { records?: Hist[] }>(kind === 'movie' ? `/history/movie?movieId=${id}` : `/history/series?seriesId=${id}`, 30_000).catch(() => null);
      const list = Array.isArray(h) ? h : h?.records;
      if (!list) throw new Error('download_unknown');
      const done = new Set(list.filter((x) => settled.test(x.eventType ?? '') && x.downloadId).map((x) => x.downloadId!.toLowerCase()));
      if (list.some((x) => x.eventType === 'grabbed' && x.downloadId && held.has(x.downloadId.toLowerCase()) && !done.has(x.downloadId.toLowerCase()))) throw new Error('download_in_flight');
    }
    const labels = await c.get<{ id: number; label: string }[]>('/tag', 30_000).catch(() => null);
    if (!labels) throw new Error('download_unknown');
    const ours = new Set(labels.filter((t) => /^(disk|park)-/i.test(t.label)).map((t) => t.id));
    const toTag = to !== 'main' && (this.extra().find((d) => d.slug === to)?.downloads ?? 'off') !== 'off' ? await tagId(c, `disk-${to}`) : null;
    const groups = new Map<string, { ids: number[]; tags: number[] }>();
    for (const id of ids) {
      const t = await c.get<{ tags?: number[] }>(`${kind === 'movie' ? '/movie' : '/series'}/${id}`, 30_000).catch(() => null);
      if (!t) throw new Error('download_unknown');
      const tags = [...(t.tags ?? []).filter((x) => !ours.has(x)), ...(toTag == null ? [] : [toTag])].sort((a, b) => a - b);
      const k = tags.join(',');
      groups.set(k, { ids: [...(groups.get(k)?.ids ?? []), id], tags });
    }
    return [...groups.values()];
  }

  /** The checks of a move that can change while it waits for the engine and the Mac; synchronous. */
  private checkStillFree(root: string, fromDisks: Set<string | null>) {
    const quiet = this.state.get<{ phase?: string }>('quiet.all')?.phase;
    if (quiet && quiet !== 'idle' && quiet !== 'starting') throw new Error('stop_everything_on');
    if (['copying', 'copied', 'switching'].includes(this.state.get<{ phase?: string }>('migrate')?.phase ?? '')) throw new Error('library_move_running');
    if (this.disconnecting) throw new Error('busy_disconnecting');
    if (this.state.get(DISCONNECTED)) throw new Error('disk_disconnected');
    for (const r of [root, ...[...fromDisks].map((f) => (f ? this.hostRoot(f) : null))]) if (r && !this.mounted(r)) throw new Error('disk_not_connected');
  }

  /**
   * Everything (of one kind, or both) from one disk to another: Core's own queue, one title at a time (system/moveall.ts).
   * Never handed to the engines in bulk any more: on 21 November that set every title's new path at once, and the engines'
   * refresh called every title not copied yet "missing". A title that plays waits for its viewing inside the queue, and
   * the copy pauses between files while viewing mode holds heavy jobs.
   */
  async startMoveAll(from: string, to: string, kind?: Kind) {
    this.eraseRefused();
    if (this.disconnecting) throw new Error('busy_disconnecting');
    return this.queue.start(from, to, kind, this.moves().some((m) => !m.finishedAt));
  }

  // ---- Moves that wait for a title's viewing to end (rules in movewait.ts) ----

  private waits(): MoveWait[] {
    return this.state.get<MoveWait[]>(MOVE_WAITS) ?? [];
  }

  private waitsEnded(): MoveWaitEnded[] {
    return this.state.get<MoveWaitEnded[]>(MOVE_WAITS_ENDED) ?? [];
  }

  private saveWait(w: MoveWait) {
    const list = this.waits();
    const i = list.findIndex((x) => x.id === w.id);
    if (i >= 0) list[i] = w;
    else list.push(w);
    this.state.set(MOVE_WAITS, list);
  }

  /** Taken off the list, with what became of it, in one step (no await in between). */
  private endWait(w: MoveWait, outcome: WaitOutcome, error?: string) {
    const now = Date.now();
    this.state.set(MOVE_WAITS, this.waits().filter((x) => x.id !== w.id));
    this.state.set(MOVE_WAITS_ENDED, withEnded(this.waitsEnded(), { id: w.id, kind: w.kind, ids: w.ids, to: w.to, at: w.at, endedAt: now, outcome, ...(error ? { error } : {}) }, now));
    const what = { started: 'started', expired: 'waited a day, dropped', gone: 'has nothing left to move', failed: `did not start (${error})`, cancelled: 'cancelled' }[outcome];
    this.log(`Library disks: a move that waited for a viewing ${what}`);
  }

  /**
   * A tap for titles that already wait: the very same move (a double tap, a second device) throws its wait back;
   * any other move of one of them is refused (`move_waiting`). `self`: the wait being started, which is not "another".
   */
  private waitedFor(kind: Kind, ids: number[], to: string, self?: string) {
    for (const w of this.waits()) {
      if (w.id === self || w.kind !== kind || !w.ids.some((id) => ids.includes(id))) continue;
      if (sameWait(w, kind, ids, to)) throw new PlayingWait(w);
      throw new Error('move_waiting');
    }
  }

  /** Saved as waiting (rule 1: before anything else is said). A wait being started again keeps its id and its tap's time. */
  private saveWaitFor(kind: Kind, items: Item[], to: string, s: { tv: string | null; unknown: boolean }, opts: { anyway?: boolean; wait?: MoveWait }): MoveWait {
    const prev = opts.wait;
    if (!prev && this.waits().length >= WAITS_MAX) throw new Error('move_waits_full');
    const used = new Set([...this.waits(), ...this.waitsEnded()].map((x) => x.id));
    let n = Date.now();
    while (used.has(`w${n}`)) n++;
    const w: MoveWait = {
      id: prev?.id ?? `w${n}`,
      kind,
      ids: items.map((x) => x.id),
      titles: items.map((x) => x.title).slice(0, 50),
      to,
      at: prev?.at ?? Date.now(),
      ...((prev?.anyway ?? opts.anyway) ? { anyway: true } : {}),
      tv: s.tv,
      ...(s.unknown ? { unknown: true } : {}),
      clearSince: null,
    };
    this.saveWait(w);
    this.log(`Library disks: a move of ${w.ids.length} ${kind === 'movie' ? 'movie(s)' : 'show(s)'} waits until ${s.tv ? 'its viewing' : 'it can be told that nobody watches it'}`);
    return w;
  }

  /** "Cancel" on a waiting move. False: it is not waiting any more (started, ended, or being started right now). */
  cancelWait(id: string): boolean {
    const w = this.waits().find((x) => x.id === id);
    if (!w || w.starting) return false;
    this.endWait(w, 'cancelled');
    return true;
  }

  /** For the page and the disks' list: what waits, and how the last day's waits ended. */
  moveWaits(): { waiting: MoveWait[]; ended: MoveWaitEnded[] } {
    const now = Date.now();
    return { waiting: this.waits(), ended: this.waitsEnded().filter((e) => now - e.endedAt < 24 * 3_600_000) };
  }

  /**
   * Called every minute: drops what waited a day or has nothing left to move, looks at what plays, and starts at most
   * one move whose titles have not played for two minutes. One round at a time (rule 4); a slow engine makes a round
   * outlast its minute, and the start itself is awaited inside the round.
   */
  async checkWaits(): Promise<void> {
    if (this.waitChecking) return;
    this.waitChecking = true;
    try {
      await this.checkWaitsOnce();
    } finally {
      this.waitChecking = false;
    }
  }
  private waitChecking = false;

  private async checkWaitsOnce(): Promise<void> {
    const first = Date.now();
    for (const w of this.waits()) {
      if (tooOld(w, first)) this.endWait(w, 'expired');
      else if (w.starting) {
        // A start cut off by a restart (one round at a time: no start of this run is in flight here). Its job, saved
        // before the engine was asked, says whether it went out; with none, it waits again.
        const job = this.moves().find((m) => m.kind === w.kind && m.startedAt >= w.starting! - 1_000 && m.ids.some((id) => w.ids.includes(id)));
        if (job) this.endWait(w, 'started');
        else this.saveWait({ ...w, starting: undefined });
      }
    }
    const kinds = [...new Set(this.waits().map((w) => w.kind))];
    if (!kinds.length) return;
    // An engine that did not answer has told nothing (rule 6): its waits are left as they are this round.
    const items: Partial<Record<Kind, Item[]>> = {};
    for (const k of kinds) {
      const got = await this.items(k).catch(() => null);
      if (got) items[k] = got;
    }
    const look = await this.playLook();
    // Read again after the waits (rule 3): a cancel, a tap or another device may have changed the list.
    const now = Date.now();
    const slugs = this.extra().map((d) => d.slug);
    for (const w of this.waits()) {
      const list = items[w.kind];
      if (!list) continue;
      const left = w.ids.filter((id) => {
        const it = list.find((x) => x.id === id);
        return !!it?.path && diskOf(it.path, slugs) !== w.to;
      });
      if (!left.length) {
        this.endWait(w, 'gone');
        continue;
      }
      this.saveWait(afterLook({ ...w, ids: left, titles: w.titles.filter((_t, i) => left.includes(w.ids[i])) }, look, now));
    }
    // Nothing starts while Stop everything, the switch or a disconnect is on: it waits on (the day still counts).
    const quiet = this.state.get<{ phase?: string }>('quiet.all')?.phase;
    const mig = this.state.get<{ phase?: string }>('migrate')?.phase ?? '';
    if ((quiet && quiet !== 'idle' && quiet !== 'starting') || ['copying', 'copied', 'switching'].includes(mig) || this.disconnecting || this.state.get(DISCONNECTED)) return;
    const next = this.waits().find((w) => viewingOver(w, now) && !w.starting && (w.anyway || !this.viewingHold()));
    if (!next) return;
    // Saved before the move is asked for (rule 1): a restart in between is judged by the jobs saved (above).
    this.saveWait({ ...next, starting: now });
    try {
      // The move makes every check of a fresh move, its look at what plays included: one that plays again is saved as
      // waiting again, with the same id and tap time. "anyway" only as the owner tapped it: the hold asked above is read
      // before the waits of this start (the engine's lists, the look), so the move asks it again right before its save,
      // and a viewing that began meanwhile keeps the wait (`viewing_now` is a "not now").
      await this.move(next.kind, next.ids, next.to, { anyway: !!next.anyway, wait: next });
      this.endWait(next, 'started');
    } catch (err) {
      if (err instanceof PlayingWait) return;
      const code = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      const still = this.waits().find((x) => x.id === next.id);
      if (!still) return;
      if (NOT_NOW.has(code)) this.saveWait({ ...still, starting: undefined });
      else if (code === 'nothing_to_move') this.endWait(still, 'gone');
      else this.endWait(still, 'failed', code);
    }
  }

  private diskName(slug: string) {
    if (slug === 'main') return this.settings.get().libraryRoot?.split('/')[2] ?? 'main';
    return this.extra().find((d) => d.slug === slug)?.name ?? slug;
  }

  /** Which disk a movie/show is on, the disks it can go to, and whether it is being moved. */
  /** `limitMs`: how long the engine is given (a page passes its own limit: on Nov 19 the page waited the client's 30 s). */
  async itemPlacement(kind: Kind, id: number, limitMs = 30_000) {
    const slugs = this.extra().map((d) => d.slug);
    const e = this.stack.engines();
    const it = await within(kind === 'movie' ? e.radarr.get<Item>(`/movie/${id}`, limitMs) : e.sonarr.get<Item>(`/series/${id}`, limitMs), limitMs + 200);
    const moving = this.moves().some((m) => !m.finishedAt && m.kind === kind && m.ids.includes(id));
    // A move of it that waits for its viewing, or how the last one ended (for the page's plain sentence).
    const { waiting, ended } = this.moveWaits();
    const w = waiting.find((x) => x.kind === kind && x.ids.includes(id));
    const last = ended.filter((x) => x.kind === kind && x.ids.includes(id)).at(-1);
    return {
      disk: diskOf(it.path, slugs),
      moving,
      // In Core's move-all queue (or its cancel): "In the library — being moved to <disk> (n of M)".
      moveAll: this.queue.placement(kind, id),
      bytes: this.size(it),
      waiting: w ? { id: w.id, to: w.to, tv: w.tv, unknown: !!w.unknown, at: w.at, starting: !!w.starting } : null,
      waitEnded: last ? { outcome: last.outcome, to: last.to, endedAt: last.endedAt, ...(last.error ? { error: last.error } : {}) } : null,
    };
  }

  /**
   * Follows running moves. A move ends cleanly when the engine's own move command is seen completed, or —
   * when there is no trace of the command (the engine restarted, or never answered) — when the items are
   * found on the new disk and gone from the old one. Anything else is said as it is: cut off, or never
   * begun. Then Plex scans the old and the new folders. Called every minute.
   */
  async checkMoves(): Promise<void> {
    // One round at a time (a slow engine makes a round outlast its minute).
    if (this.checking) return;
    this.checking = true;
    try {
      await this.checkMovesOnce();
    } finally {
      this.checking = false;
    }
  }
  private checking = false;

  private async checkMovesOnce(): Promise<void> {
    const running = this.moves().filter((m) => !m.finishedAt);
    if (!running.length) return;
    const e = this.stack.engines();
    type Cmd = { name: string; status: string; message?: string; queued?: string };
    for (const kind of ['movie', 'tv'] as const) {
      const mine = running.filter((m) => m.kind === kind);
      if (!mine.length) continue;
      const cmds = await (kind === 'movie' ? e.radarr : e.sonarr).get<Cmd[]>('/command').catch(() => null);
      if (!cmds) continue; // the engine did not answer: nothing is known this round
      const isMove = (c: Cmd) => /^(bulk)?move(movie|series)/i.test(c.name);
      const busy = cmds.some((c) => isMove(c) && ['queued', 'started'].includes(c.status));
      for (const m of mine) {
        // This move's own commands (not those of older moves).
        const own = cmds.filter((c) => isMove(c) && Date.parse(c.queued ?? '') >= m.startedAt - 10_000);
        if (own.length && !m.seen) {
          m.seen = true;
          this.saveMove(m);
        }
        if (busy) continue;
        const age = Date.now() - m.startedAt;
        if (age < 60_000) continue; // the command may not have started yet
        // Asked of an engine that never answered and has shown nothing yet: it may still be on its way.
        if (m.unconfirmed && !m.seen && !own.length && age < UNCONFIRMED_GRACE) continue;
        // No move command is running any more. What a command says about itself is not enough to call the
        // move done: one that failed half-way, or was cut by a restart, leaves the rest listed on the new
        // disk; a later move's command would pass for this one's; and the engine puts single items back
        // by itself when their files cannot be moved. So the items themselves are looked at, every time.
        const end = await this.whatMoved(kind, m);
        if (!end) continue; // cannot be told now: next round
        // The engine's own words about a failure of this move (not of a later one of the same kind).
        const later = Math.min(...this.moves().filter((x) => x.kind === kind && x.startedAt > m.startedAt).map((x) => x.startedAt), Infinity);
        const failed = own.filter((c) => c.status === 'failed' && Date.parse(c.queued ?? '') < later - 10_000).map((c) => c.message).filter(Boolean);
        if (failed.length) end.error = failed.join('; ').slice(0, 300);
        Object.assign(m, end, { finishedAt: Date.now() });
        this.saveMove(m);
        const root = this.settings.get().libraryRoot ?? '';
        const folders = [...m.fromFolders, m.toFolder].map((f) => toHostPath(f, root));
        await this.plex.scan(kind, folders).catch(() => {});
        // Stage (b): the moved titles' disk tags follow their new folders (system/tagrepair.ts).
        try {
          this.onMoveEnded();
        } catch {
          // a hook that fails changes nothing of the move
        }
        const how = m.problem === 'not_started' ? 'moved nothing' : m.problem ? `did not finish (${m.left ?? 0} item(s) not moved${m.half?.length ? `, ${m.half.length} moved in part` : ''}${m.stuck?.length ? `, ${m.stuck.length} still listed on the new disk` : ''})` : 'finished';
        this.log(`Library disks: move to "${this.diskName(m.to)}" ${how}${m.error ? ` — the engine said: ${m.error}` : ''} — Plex rescans the folders`);
      }
    }
  }

  /**
   * Where are a move's items now? Sonarr/Radarr point every item at the new disk at once and then move the
   * folders one by one, so after a cut (or a command that failed half-way) the rest is listed on the new
   * disk while its files are still on the old one — shown as missing, and downloaded again. Those are
   * listed in their old folder again (nothing is moved or deleted). An item the engine itself put back
   * (its files could not be moved) is simply counted as not moved. Null: cannot be told now (a disk is
   * away, or the engine does not answer) — asked again next round.
   */
  private async whatMoved(kind: Kind, m: MoveJob): Promise<Partial<MoveJob> | null> {
    const client = kind === 'movie' ? this.stack.engines().radarr : this.stack.engines().sonarr;
    const items = await this.items(kind).catch(() => null);
    if (!items) return null;
    const slugs = this.extra().map((d) => d.slug);
    const root = this.settings.get().libraryRoot ?? '';
    const notBegun: number[] = [];
    const left: { id: number; old: string; title: string }[] = [];
    const half: string[] = [];
    for (const [i, id] of m.ids.entries()) {
      const it = items.find((x) => x.id === id);
      if (!it?.path) continue; // removed from the library meanwhile
      const old = m.fromPaths?.[i];
      if (diskOf(it.path, slugs) !== m.to) {
        notBegun.push(id); // the engine never changed it
        continue;
      }
      if (!old) continue; // a job from before this was noted: taken as moved, as it used to be
      const oldHost = toHostPath(old, root);
      if (!this.mounted(oldHost)) return null;
      if (!this.exists(oldHost)) continue; // moved
      if (this.exists(toHostPath(it.path, root))) half.push(it.title);
      else left.push({ id, old, title: it.title });
    }
    if (!notBegun.length && !left.length && !half.length) return {};
    if (notBegun.length === m.ids.length) return { problem: 'not_started', left: notBegun.length };
    // Listed again in the very folder the files are in (no file is touched). One by one, with the exact
    // old folder: the engine may have given the item another folder name at the new place.
    try {
      for (const x of left) {
        const one = `/${kind === 'movie' ? 'movie' : 'series'}/${x.id}`;
        const full = await client.get<Record<string, unknown>>(one);
        await client.put(`${one}?moveFiles=false`, { ...full, path: x.old });
      }
    } catch (err) {
      // Tried again for a while; a job must end all the same (it holds back a disk switch). Then the
      // titles are named: they are still listed on the new disk, with their files on the old one.
      m.tries = (m.tries ?? 0) + 1;
      this.saveMove(m);
      this.log(`Library disks: could not list ${left.length} item(s) on their old disk again (${err instanceof Error ? err.message : err})`);
      if (m.tries < 10) return null;
      return { problem: 'interrupted', left: notBegun.length, stuck: left.map((x) => x.title).slice(0, 20), ...(half.length ? { half: half.slice(0, 20) } : {}) };
    }
    return { problem: 'interrupted', left: left.length + notBegun.length, ...(half.length ? { half: half.slice(0, 20) } : {}) };
  }

  /**
   * Disconnects a library disk on purpose (e.g. to change its cable): downloads, the engines and Plex
   * stop, then the disk is ejected. Nothing starts until it is back (see reconnect()).
   */
  async disconnect(slug: string): Promise<void> {
    const root = this.hostRoot(slug);
    if (!root) throw new Error('disk_not_found');
    if (this.disconnecting) throw new Error('busy_disconnecting');
    this.eraseRefused();
    // (Core's own move-all too: it copies from and to the library disks.)
    if (this.movesRunning()) throw new Error('move_running');
    // One at a time: the record of a disconnect says what to undo (Plex), and a second one would overwrite it.
    if (this.state.get(DISCONNECTED)) throw new Error('already_disconnected');
    // Not during the library switch (it stops and starts the engines itself), not a disk that a library
    // copy reads from or writes to (ejecting it breaks the copy), and not while "Stop everything" is on
    // (it ejects every library disk itself). While it is only trying to start everything again the engines
    // are down anyway, and the disk that keeps them down may be the very one to take out.
    const mig = this.state.get<{ phase?: string; source?: string; target?: string }>('migrate');
    const inCopy = (m?: string) => !!m && (root === m || root.startsWith(`${m}/`));
    if (mig?.phase === 'switching' || (['copying', 'copied'].includes(mig?.phase ?? '') && (inCopy(mig?.source) || inCopy(mig?.target)))) throw new Error('library_move_running');
    // Nor while the last switch is still bringing the engines and Plex back: its Plex start would come
    // after this disconnect had ejected the disk.
    const mf = this.state.get<{ engineHold?: boolean; plexStopped?: boolean }>('migrate');
    if (mf?.engineHold || mf?.plexStopped) throw new Error('coming_back');
    const quiet = this.state.get<{ phase?: string; plexWasRunning?: boolean; plexStarted?: boolean }>('quiet.all');
    // (…unless it still has Plex to start: the same clash.)
    if (quiet?.phase && quiet.phase !== 'idle' && (quiet.phase !== 'starting' || (quiet.plexWasRunning && !quiet.plexStarted))) throw new Error('stop_everything_on');
    // The record first: a restart of CineHarbor, or engines that fail to stop, must leave something the
    // screen can show and that can be carried on or undone — not engines held for a reason nobody remembers.
    const record: Disconnected = { slug, name: this.diskName(slug), at: Date.now(), stage: 'stopping' };
    this.state.set(DISCONNECTED, record);
    this.state.set(DISCONNECT_FAILED, null);
    await this.carryOut(record);
  }

  /** At start: a disconnect that a restart cut off is carried on (the owner is waiting to unplug the disk). */
  async resume(): Promise<void> {
    // Lines of ended moves to a disk that left the library under an older version (the owner's, Nov 23) are closed for
    // good here: see `closeMovesTo`.
    const ours = new Set(['main', ...this.extra().map((x) => x.slug)]);
    this.closeMovesTo((to) => !ours.has(to));
    const d = this.state.get<Disconnected>(DISCONNECTED);
    if (!d) {
      // Engines held for a disconnect that nothing remembers (an older version saved the hold first, and
      // was cut off before its record): nobody could ever let them go.
      for (const h of this.stack.holds().filter((x) => x.startsWith('disk_disconnected:'))) {
        this.log(`Library disks: the engines were held for a disconnect that left no record (${h}) — letting them go`);
        void this.stack.release(h).catch(() => {});
      }
      return;
    }
    if (d.stage !== 'stopping') return;
    this.log(`Library disks: carrying on with disconnecting "${d.name}" (cut off by a restart)`);
    await this.carryOut(d).catch(() => {}); // what went wrong is saved for the screen
  }

  /**
   * The work of a disconnect, from its saved record. Ends as "stopped", or — when it did not work and the
   * disk is still connected — with everything started again and the reason kept for the screen. When it did
   * not work because the disk is gone already (it dropped off, or was pulled out), the disk IS disconnected:
   * the record stays, and Plex and the engines are not started on a library with a disk missing.
   */
  private async carryOut(record: Disconnected): Promise<void> {
    const { slug } = record;
    this.disconnecting = slug;
    const root = this.hostRoot(slug);
    const gone = () => !!root && !this.mounted(root);
    const giveUp = async (rec: Disconnected, error: string): Promise<never> => {
      await this.undo(rec);
      this.state.set(DISCONNECT_FAILED, { name: record.name, error, at: Date.now() });
      throw new Error(error);
    };
    try {
      this.log(`Library disks: disconnecting "${record.name}" — stopping the engines and Plex`);
      // Held (not just stopped): nothing starts the engines — not a retry, a restart of CineHarbor or the
      // disk coming back — until "reconnect".
      try {
        await this.stack.hold(`disk_disconnected:${slug}`);
      } catch (err) {
        this.log(`Library disks: the engines did not stop (${err instanceof Error ? err.message : err})${gone() ? ' — the disk is gone already: carrying on' : ' — starting everything again'}`);
        // Plex was not touched by this run (unless an earlier one, before a restart, noted otherwise).
        if (!gone()) await giveUp({ ...record, plexWasRunning: record.plexWasRunning ?? false }, 'engines_not_stopped');
      }
      // Whether Plex has to be started again is saved before it is quit (and kept if a restart came in between).
      let rec = record;
      if (rec.plexWasRunning === undefined) {
        rec = { ...rec, plexWasRunning: await this.plexRunning() };
        this.state.set(DISCONNECTED, rec);
      }
      await this.quitPlex();
      // (A disk on a bad cable can make the Mac's own tools hang: both steps have a time limit.)
      const disks = await within(this.listDisks(), 120_000).catch(() => [] as Disk[]);
      const mount = root ? disks.find((d) => root === d.mountPoint || root.startsWith(`${d.mountPoint}/`))?.mountPoint : undefined;
      try {
        if (mount) await within(this.eject(mount), 150_000);
        // Not found among the disks, yet its folder is there: still connected, and not ejected.
        else if (!gone() && root) throw new Error('the disk was not found among the connected disks');
      } catch (err) {
        const why = String((err as { stderr?: string }).stderr || (err instanceof Error ? err.message : err)).trim();
        this.log(`Library disks: the Mac did not eject "${record.name}" (${why})${gone() ? ' — but the disk is gone: it is disconnected' : ' — starting everything again'}`);
        // Nothing left stopped for a disk that is still connected.
        if (!gone()) await giveUp(rec, 'eject_failed');
      }
      this.state.set(DISCONNECTED, { ...rec, stage: 'stopped' });
      this.log(`Library disks: "${record.name}" can be unplugged now`);
    } finally {
      this.disconnecting = null;
    }
  }

  /**
   * Puts back what a disconnect stopped. The record goes last, so that a restart in the middle leaves the
   * screen with something to press again; the engines start in the background (that takes minutes).
   */
  private async undo(d: Disconnected | null): Promise<void> {
    if (d && d.plexWasRunning !== false) await this.startPlex().catch(() => {});
    for (const h of this.stack.holds().filter((x) => x.startsWith('disk_disconnected:'))) {
      // (The reason is taken off the list at once; the start of the engines that follows is not waited for.)
      void this.stack.release(h).catch((err) => this.log(`Library disks: the engines did not start (${err instanceof Error ? err.message : err})`));
    }
    this.state.set(DISCONNECTED, null);
  }

  /** The disk is back: Plex and the engines start again. */
  async reconnect(): Promise<void> {
    // Still on its way down: starting everything now would cross it (the disk ejected under running engines).
    if (this.disconnecting) throw new Error('busy_disconnecting');
    return (this.reconnecting ??= this.doReconnect().finally(() => (this.reconnecting = null)));
  }

  private async doReconnect(): Promise<void> {
    const d = this.state.get<Disconnected>(DISCONNECTED);
    // Nothing is disconnected (an old page, a second device): nothing is started — Plex may be quit on
    // purpose by a switch or by Stop everything. Only a hold left without its record is let go.
    if (!d) return this.undo(null);
    const root = this.hostRoot(d.slug);
    if (root && !this.mounted(root)) {
      // Back from a cable swap as "<name> 1": given its name back first (the engines' own start, which would
      // do it, does not run while they are held). Not waited for beyond the limit; it may finish later.
      // When that runs out of time, one more look (renaming nothing) says what is there instead of a guess.
      const elsewhere = await within(this.restoreDiskNames(), this.renameLimit).catch(() => within(this.lookForDisks(), this.lookLimit).catch(() => []));
      // Read again after the wait: it may have been renamed, or be at its path for another reason.
      if (!this.mounted(root)) {
        const other = elsewhere.find((e) => e.root === root);
        throw new Error(other ? `disk_other_name: ${other.name}` : 'disk_not_connected');
      }
      // The record may have changed meanwhile (another device): only what is disconnected now is undone.
      if (this.state.get<Disconnected>(DISCONNECTED)?.at !== d.at) return;
    }
    this.log(`Library disks: "${d.name}" is back — starting everything again`);
    await this.undo(d);
  }
}

/** `work`, or a rejection when it takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Named as a time limit, so a page's route says "not answering" (503) and not a refusal of its own.
    const t = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), ms);
    t.unref?.();
    work.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
