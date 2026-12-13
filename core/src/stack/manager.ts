import type { LibraryDisk } from '../settings.ts';
import type { PrefsOutcome } from '../engines/qbitprefs.ts';
import type { DiskProvisionOutcome, DownloadDisk } from '../engines/diskdownloads.ts';
import { SEEN_KEY, SEEN_RETRY_MS, seeDisksInside, type SeenRecord } from './diskseen.ts';
import fs from 'node:fs';
import path from 'node:path';
import { buildCompose, changedServices, healthOnlyWhenRemade, PORT_FORWARDING_PROVIDERS, type VpnConfig } from './compose.ts';
import { isIP } from 'node:net';
import { composePs, docker, dockerReady, findDocker, noteStoppedByCore, readContainerFile, stopSeq, stoppedByCore, type ContainerState } from './docker.ts';
import { COMPOSE_FILE, HOST_PORTS, LIBRARY, STACK_DIR } from './layout.ts';
import { chosenHostId, HOSTS, hostInstalled, onOrbstack, openHostInstaller, startHost, waitForHostInstall } from './hosts.ts';
import { seedArr, seedQbittorrent } from './seed.ts';
import { ArrClient } from '../engines/arr.ts';
import { QbitClient } from '../engines/qbittorrent.ts';
import { provision, type Engines } from '../engines/provision.ts';
import { recommendedNordServer } from '../vpn/nordvpn.ts';
import { hardlinksWork } from '../system/hardlinks.ts';
import { diskInfo, libraryCopiesIn, listDisks, makeDirOnDiskAsync, renamedLibraryDisk, sameVolumeId, volumeMounted, type Disk } from '../system/disks.ts';
import { hostVpnActive } from '../system/hostvpn.ts';
import { BazarrClient, provisionBazarr, readBazarrApiKey } from '../engines/bazarr.ts';
import { plainWizdomName, WIZDOM_KEY } from '../engines/wizdomname.ts';
import { waitFor } from '../engines/http.ts';
import { addresses } from './layout.ts';
import type { SettingsStore } from '../settings.ts';
import type { SecretsStore } from '../secrets.ts';
import { directProxyWanted } from '../sites/index.ts';

export const DEFAULT_VPN_COUNTRY = 'Netherlands';

/**
 * Words in the VPN engine's last log lines that mean the VPN itself did not come up (the owner is told to check
 * the VPN details). "not valid" / "not set": the engine's own words for a stored key it refuses before it stops.
 */
export const VPN_FAILED_WORDS = /auth|handshake|unauthorized|invalid|not valid|not set|healthcheck|i\/o timeout/i;

export type Phase = 'idle' | 'installing_docker' | 'waiting_for_host' | 'starting_docker' | 'pulling' | 'starting' | 'configuring' | 'ready' | 'error';

export interface StackStatus {
  /** Docker answered and its list of the containers did not (in its limit): `containers` is empty and tells nothing. */
  containersNotKnown?: boolean;
  phase: Phase;
  message: string;
  error: string | null;
  log: string[];
  dockerInstalled: boolean;
  dockerRunning: boolean;
  containers: ContainerState[];
  /** The engines answer: 'ready', or a start that failed after it had started them (see `enginesUp`). */
  enginesUp: boolean;
  /**
   * Another disk than the library disk is mounted at a library disk's path (`library_disk_changed`): what is
   * there, for the owner to tell (its size, how much is on it, whether it holds a library's folders). Null otherwise.
   */
  diskChanged: DiskChanged | null;
  /**
   * Since when the start refuses a library disk whose id the Mac does not say (`library_disk_unknown`): a copy of a
   * library is mounted too, or the volume is not the one of the last good look; null otherwise. Memory only: counted
   * again from a restart.
   */
  diskUnknownSince: number | null;
  /** While `library_disk_unknown`: whether a copy of a library was mounted on another disk when it was ruled. */
  diskUnknownCopy: boolean;
  /**
   * Library disks whose library folder (its number or birth time) changed more than three times in the last hour under
   * the same device number and volume id: what tells the volume apart (`devOf`) does not hold still on that disk (State
   * now marks it). A disk remounted (another device number) or replaced (another id) does not count. Memory only.
   */
  diskLookChurn: { name: string; times: number }[];
  /**
   * While the start refuses a library disk (missing, another disk in its place, or one that cannot be told): the very
   * library disk, known by its id on file, connected under another name (`diskElsewhere`). Null otherwise, and when
   * the Mac did not say the ids (then it is not known).
   */
  diskElsewhere: DiskElsewhere | null;
  /**
   * While the start refuses a library disk: a disk named like it with a number after it ("Library 1"), with the
   * library's folders, whose id the Mac did not say. It may be the library disk, so no other disk is taken as the
   * library disk meanwhile (`adoptDisk` refuses `library_disk_maybe_elsewhere`). Null otherwise.
   */
  diskMaybeElsewhere: DiskMaybeElsewhere | null;
  /**
   * While `library_disk_unknown`: no id is on file for the library disk, and a copy of a library is mounted on another
   * disk, so the disk at its path is not noted as the library disk; the owner says which one it is (`diskChanged`).
   */
  diskUnnoted: boolean;
  /** While `diskUnnoted`: the disk that holds the copy, as the Library disks card names it (its mount's last part). */
  diskUnnotedCopy: string | null;
  /**
   * While the start refuses a library disk: its look at the other disks failed as a whole (the Mac's list of disks not
   * read, or not within its limit), so where the library disk is, is not known; no disk is taken as the library disk
   * meanwhile (`adoptDisk` refuses `library_disk_look_failed`). False otherwise.
   */
  diskLookFailed: boolean;
  /** A start runs now: `phase` keeps the last one until it reaches Docker, so "ready" may be the one from before. */
  applying: boolean;
  /**
   * The start failed and is tried again by itself at this time: two minutes after the failure, three times in a row
   * at most (`startWorthTryingAgain`). Null: no such try waits (none was set, a start began, or a hold took it away).
   */
  retryAt: number | null;
  /** One engine is being restarted or started by the manager right now (the VPN watchdog's restart, the revive round). */
  startingOne: boolean;
  /** When the manager's own "docker compose up" last ended well, in this run of Core. Null: not yet. */
  upAt: number | null;
}

/** A disk found at a library disk's path that is not that disk (or cannot be told from it). */
export interface DiskChanged {
  root: string;
  name: string;
  /** Its volume id as the Mac said it (null: the Mac did not say); the owner's "this is the library disk now" sends it back. */
  uuid: string | null;
  /** Null: the Mac's list of disks could not be read (never "0 of 0", which would make a full disk look empty). */
  sizeBytes: number | null;
  usedBytes: number | null;
  holdsLibrary: boolean;
}

/** The library disk, known by its id on file, mounted under another name while the start refuses its place. */
export interface DiskElsewhere {
  root: string;
  /** Where it is mounted: the mount's last part ("Library 1"). */
  mount: string;
  /** The disk that holds its usual place (its mount's last part); null: no disk, only a folder left there (or nothing). */
  other: string | null;
  /** With no disk in its place: the start's rename-back gives it its name back by itself (`restoreDiskNames`). */
  renamesBack: boolean;
}

/** A disk that may be the library disk under another name: the Mac did not say its id (`diskMaybeElsewhere`). */
export interface DiskMaybeElsewhere {
  root: string;
  /** Where it is mounted: the mount's last part ("Library 1"). */
  mount: string;
}

/** How often the minute check asks the Mac which disk is at a library's path when nothing else says it changed. */
const LOOK_AGAIN_MS = 30 * 60_000;
/** The state store's key of the last good look at each library disk (`keepLook`). */
const LOOKS_KEY = 'stack.diskLooks';
/** A kept look that has not changed is written again only after a day: a few writes a day at most. */
const LOOK_REWRITE_MS = 24 * 60 * 60_000;
/**
 * More changes than this in an hour of the library folder (its number or birth time) under the same device number and
 * id says that `devOf` does not hold still on that disk.
 */
const LOOK_CHURN = 3;

/** The last look that read a library disk's id and found it right: what `devOf` said there, the id, and when. */
interface Look {
  dev: string;
  uuid: string;
  at: number;
}

/** Owns the engine containers: install Docker if needed, write config, start, and provision. */
/**
 * The disks whose downloads the start sets up (docs 6.25): every disk whose downloads are not off; with the lead's kill
 * switch on (the stage off), only a draining one (its clients parked: its way back), and nothing new on any other.
 */
export function downloadDisksToSet(disks: LibraryDisk[] | Pick<LibraryDisk, 'slug' | 'root' | 'downloads' | 'parked'>[], placementOn: boolean): DownloadDisk[] {
  return (disks as Pick<LibraryDisk, 'slug' | 'root' | 'downloads' | 'parked'>[])
    .filter((d) => (placementOn ? (d.downloads ?? 'off') !== 'off' : d.downloads === 'draining'))
    .map((d) => ({ slug: d.slug, root: d.root, parked: !!d.parked, open: d.parked?.open ?? [] }));
}


export class StackManager {
  private phase: Phase = 'idle';
  private message = '';
  private error: string | null = null;
  private logLines: string[] = [];
  private autoRetries = 0;
  /** When the try that follows a failed start by itself is due (see `StackStatus.retryAt`). */
  private retryAt: number | null = null;
  /** When the manager's own "docker compose up" last ended well (see `StackStatus.upAt`). */
  private upAt: number | null = null;
  private running: Promise<void> | null = null;
  /** An apply asked for while one was running: run again when it ends (with the settings as they are then). */
  private again = false;

  /**
   * Reasons the engines must stay stopped (a library disk switch, a disk disconnected on purpose).
   * While any is set, nothing starts them — not a button, a retry timer or a watchdog. Kept in a file,
   * so a restart of CineHarbor does not start them either.
   */
  private holdsFile = path.join(STACK_DIR, 'holds.json');
  holds(): string[] {
    try {
      return JSON.parse(fs.readFileSync(this.holdsFile, 'utf8')) as string[];
    } catch {
      return [];
    }
  }
  private setHolds(h: string[]) {
    fs.mkdirSync(STACK_DIR, { recursive: true });
    fs.writeFileSync(this.holdsFile, JSON.stringify([...new Set(h)]));
  }

  /**
   * Mount points known to be some other disk than the library's — the target of a library copy — which
   * must never be taken for the library disk "under another name" (see `restoreDiskName`). Set by the server.
   */
  notTheLibrary: () => string[] = () => [];

  /** The Mac's side (replaced in tests, as QuietAll's is): which volume is at a path, and whether a disk is mounted there. */
  private diskInfo = diskInfo;
  private mounted = volumeMounted;
  /**
   * The host's side of the start (replaced in tests): whether docker answers, opening the chosen host (stack/hosts.ts),
   * whether it is installed.
   */
  private host = {
    dockerReady: () => dockerReady(),
    startHost: (log: (m: string) => void, limitMs?: number, opening?: (on: boolean) => void) => startHost(chosenHostId(), log, limitMs, opening),
    installed: () => hostInstalled(chosenHostId()),
  };
  /**
   * Which host the docker that answers is, against the chosen one (set where the server is built): a reason to refuse
   * the start, or null. Two hosts must never run the engines at once (two download programs seeding the same files);
   * every call goes to the chosen host's own socket, and this is the start's own look that it really is that host.
   */
  hostCheck: () => Promise<string | null> = async () => null;
  /**
   * Core itself is quitting and opening the engines' host right now (stack/hostrestart.ts; set where Core starts): the
   * start does not open it meanwhile (rule 4), 25 minutes at most.
   */
  hostRestarting: () => boolean = () => false;
  private hostWaitPollMs = 5_000;
  /** The start is opening the chosen host itself right now (its `open`, not its wait for docker). */
  private openingNow = false;
  openingHost(): boolean {
    return this.openingNow;
  }
  /** The engines that use the library disks are known stopped by Core's own stop (docker.ts). */
  containersKnownStopped(): boolean {
    return stoppedByCore();
  }
  private opening = (on: boolean) => {
    this.openingNow = on;
  };
  /** An open of the host still waiting for docker (the disk-away one runs in the background). */
  private remoteOpen: Promise<void> | null = null;
  /** Opens the host: `startHost` says "opening" before its first await, so Core's restart cannot begin meanwhile. */
  private openHost(): Promise<void> {
    const p = this.host.startHost(this.log, undefined, this.opening);
    this.remoteOpen = p;
    const done = () => {
      if (this.remoteOpen === p) this.remoteOpen = null;
    };
    p.then(done, done);
    return p;
  }
  /**
   * Opens the host unless Core itself restarts it; then waits for that, and opens it only if docker still does
   * not answer. The last read of `hostRestarting` and the open have no await between them (rule 4). `background`:
   * the wait for docker is not waited for here.
   */
  private async openUnlessRestarting(background: boolean): Promise<void> {
    for (;;) {
      if (!this.hostRestarting()) {
        const p = this.openHost();
        if (!background) return p;
        p.catch(() => {});
        return;
      }
      if (await this.waitHostRestart()) return;
    }
  }
  /**
   * Waits while Core itself restarts the host (25 minutes at most), then reads the holds again (rule 3: one that came
   * meanwhile ends the start, `held`). True when it waited and docker answers now: Core's restart opened it.
   */
  private async waitHostRestart(): Promise<boolean> {
    if (!this.hostRestarting()) return false;
    this.log("Waiting while CineHarbor restarts the engines' host…");
    const until = Date.now() + 25 * 60_000;
    while (this.hostRestarting() && Date.now() < until) await new Promise((r) => setTimeout(r, this.hostWaitPollMs));
    if (this.holds().length) throw new Error('held');
    return this.host.dockerReady();
  }
  /** The disks mounted now, with their size (only asked to tell the owner what is at a library's path). */
  private disksNow = listDisks;
  /**
   * What says, without starting a program, which mounted volume is at a library's path: the device number of the
   * mount, with the library folder's own number and birth time. A restart of Core changes none of them (the disk
   * stays mounted); another disk at the same path has its own library folder, made on that disk at another time
   * (a copy made with rsync does not keep a folder's birth time). The device number alone is not enough: the Mac can
   * give a disk plugged in later the node another disk had. The birth time of the volume's top folder is left out:
   * it was not shown to hold still on the owner's disks (an exFAT volume's top folder has no times of its own), and
   * nothing needed it. Throws when there is no library folder: then nothing tells two disks apart, and the caller
   * asks the Mac. The report prints the parts (`lookReport`), so the owner's reports show whether they hold still.
   */
  private devParts = (root: string): { dev: number; ino: number; birthtimeMs: number } => {
    const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? root;
    const m = fs.statSync(mount);
    const f = fs.statSync(root);
    return { dev: m.dev, ino: f.ino, birthtimeMs: f.birthtimeMs };
  };
  private devOf = (root: string): string => {
    const p = this.devParts(root);
    return `${p.dev}/${p.ino}:${p.birthtimeMs}`;
  };
  /**
   * The state store (set by the server): the last good look at each library disk is kept there, so that after a
   * restart of Core a Mac that does not answer cannot stop engines running on the very disk that was identified.
   */
  state: { get<T>(key: string): T | null; set(key: string, value: unknown): void } | null = null;
  /** A kept look could not be written: said once in the log until a write works again. */
  private lookUnwritable = false;
  /**
   * The last good look at each library path in this run of Core: newer than the stored one, and true for this run
   * even when the store refused it. It rules when there is one (`keptLook`).
   */
  private looksNow = new Map<string, Look>();
  /**
   * Each time a look of this run changed only in its library folder (the same id, the same device number), per library
   * path, in the last hour: what State now's mark counts (`lookChurn`).
   */
  private lookKeeps = new Map<string, { at: number; uuid: string }[]>();
  /**
   * The stored record of a library move (set by the server): its handover is the one time another disk takes
   * the library disk's place on purpose (see `checkIdentity`).
   */
  moveRecord: () => { phase?: string; source?: string; targetUuid?: string } | null = () => null;
  /**
   * Every library bind in the long form (docs 6.25, `buildCompose`'s `longBinds`): read at each start of the engines,
   * from the disk placement stage's saved record (server.ts). Off: the short form, as before.
   */
  longBinds: () => boolean = () => false;
  /** Where a start that wrote the long form and failed on a mount says so (server.ts marks the binds' apply failed). */
  /** A long-form start failed: the hook marks the binds' apply (or, the Mac having had no internet, does not: 'offline'). */
  longBindsFailed: (why: string) => void | Promise<'counted' | 'offline' | 'none'> = () => {};
  /** This start wrote the long form and docker has not yet taken it (set by `doApply`). */
  private startLong = false;
  /** The disk placement stage is on (docs 6.25): the start sets qBittorrent's settings that keep data in place. */
  placementOn: () => boolean = () => false;
  /** Where the start hands what those settings read back (server.ts stores it for State now and the report). */
  placementNoted: (o: PrefsOutcome) => void = () => {};
  /** Where the start hands each disk's downloads set-up (docs 6.25), and the disks qBittorrent mounts (server.ts stores them). */
  diskDownloadsNoted: (o: DiskProvisionOutcome, mounted: string[]) => void = () => {};
  /**
   * The last look at each library path in this run of Core: what `devOf` said, and when the Mac last said the id
   * (0: not yet in this run, so the minute check asks it at its next round).
   */
  private looked = new Map<string, { key: string; at: number }>();
  /** Another disk at a library disk's path, while a start refuses it (for the screen). */
  private changed: DiskChanged | null = null;
  /** The library disk connected under another name, found by the start that refused its place (for the screen). */
  private elsewhere: DiskElsewhere | null = null;
  /** A disk that may be the library disk under another name, the Mac silent about its id (for the screen). */
  private maybeElsewhere: DiskMaybeElsewhere | null = null;
  /** The disk at the library's path was not noted as the library disk: no id on file, a copy mounted elsewhere. */
  private unnoted = false;
  /** While `unnoted`: the disk that holds the copy of a library (its mount's last part). */
  private unnotedCopy: string | null = null;
  /** The refused start's look at the other disks failed as a whole: nothing is known of where the library disk is. */
  private lookFailed = false;
  /** Since when a library disk could not be told from a copy of the library (`library_disk_unknown`). */
  private unknownSince: number | null = null;
  /** Whether a copy of a library was mounted on another disk when the disk could not be told (for State now). */
  private unknownCopy = false;
  /**
   * Copies of a library on the mounted disks (the list Organize keeps out of its scans, `libraryCopiesIn`): the
   * library's own folders, and a running copy's target, are not copies. While one is mounted, a library disk whose
   * id the Mac does not say is not taken on its folders: the old disk of a move holds exactly those folders.
   */
  private copiesMounted = (): string[] => {
    const own = this.libraryRoots().map((r) => path.resolve(r.root));
    const notIt = this.notTheLibrary();
    return libraryCopiesIn('/Volumes', own).filter((c) => !notIt.some((m) => c === m || c.startsWith(`${m}/`)));
  };

  /**
   * Which disk the library is on (its volume id), remembered every time the engines start with it mounted
   * where it belongs (`stack/library-disk.json`). Only used to refuse renaming some other disk into its place.
   */
  private libraryDiskFile = path.join(STACK_DIR, 'library-disk.json');
  private knownLibraryDisk(root: string): string | null {
    try {
      const j = JSON.parse(fs.readFileSync(this.libraryDiskFile, 'utf8')) as { root?: string; uuid?: string };
      return j.root === root && j.uuid ? j.uuid : null;
    } catch {
      return null;
    }
  }
  /**
   * Notes which disk the library is on. A known id is never overwritten here by itself: only when none is
   * known for this root, or `replace` (a library move's handover, the owner's "this is the library disk now").
   */
  private async rememberLibraryDisk(root: string, given?: string, replace = false): Promise<void> {
    const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0];
    if (!mount) return;
    const uuid = given ?? (await this.diskInfo(mount)).uuid;
    // Read again after the wait (rule 3).
    const known = this.knownLibraryDisk(root);
    if (!uuid || sameVolumeId(uuid, known) || (known && !replace)) return;
    fs.mkdirSync(STACK_DIR, { recursive: true });
    fs.writeFileSync(this.libraryDiskFile, JSON.stringify({ root, uuid }));
  }

  /** The same for the other library disks: their volume ids by library folder (`stack/extra-disks.json`). */
  private extraDisksFile = path.join(STACK_DIR, 'extra-disks.json');
  private extraDisks(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.extraDisksFile, 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  }
  private async rememberExtraDisk(root: string, given?: string, replace = false): Promise<void> {
    const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0];
    if (!mount) return;
    const uuid = given ?? (await this.diskInfo(mount)).uuid;
    // Read again after the wait: another disk may have been noted meanwhile.
    const all = this.extraDisks();
    if (!uuid || sameVolumeId(uuid, all[root]) || (all[root] && !replace)) return;
    fs.mkdirSync(STACK_DIR, { recursive: true });
    fs.writeFileSync(this.extraDisksFile, JSON.stringify({ ...all, [root]: uuid }));
  }

  /**
   * The owner added a disk to the library (`LibraryDisks.add`): this disk is the one at `root` from now on, whatever
   * was on file for that root before (a disk removed and then erased under the same name has another id). An id that
   * cannot be read now drops the entry: the next start notes the disk as a first sighting. Throws when the file
   * cannot be written (the owner is watching: the add says so).
   */
  noteExtraDisk(root: string, uuid: string | null): void {
    const all = this.extraDisks();
    if (uuid ? sameVolumeId(all[root], uuid) : !(root in all)) return;
    const next = { ...all };
    if (uuid) next[root] = uuid;
    else delete next[root];
    fs.mkdirSync(STACK_DIR, { recursive: true });
    fs.writeFileSync(this.extraDisksFile, JSON.stringify(next));
  }

  /** A disk removed from the library (`LibraryDisks.remove`): its id is no longer the library's. */
  forgetExtraDisk(root: string): void {
    this.noteExtraDisk(root, null);
  }

  /** Stops the engines and keeps them stopped for this reason (waits for a start in progress first). */
  async hold(reason: string): Promise<void> {
    this.setHolds([...this.holds(), reason]);
    this.again = false;
    this.retryAt = null;
    this.recreateAllNext = false;
    if (this.running) await this.running.catch(() => {});
    await this.stop();
    this.phase = 'idle';
    this.log(`Engines stopped (${reason})`);
  }

  /** This reason no longer holds them; when none is left, the engines start (awaited). */
  async release(reason: string): Promise<void> {
    this.setHolds(this.holds().filter((h) => h !== reason));
    if (!this.holds().length) await this.applyAndWait();
  }

  constructor(
    private settings: SettingsStore,
    private secrets: SecretsStore,
  ) {}

  bazarr(): BazarrClient {
    return new BazarrClient(`http://127.0.0.1:${HOST_PORTS.bazarr}`, readBazarrApiKey() ?? this.secrets.get().bazarrApiKey);
  }

  /**
   * The subtitles' settings are owed to Bazarr: they did not go in at the last start of the engines, were
   * saved while it was stopped, or a newer translation model was chosen. Self-heal sends them.
   */
  subtitlesPending = false;

  /**
   * Re-applies subtitle settings only (after the user changes subtitle accounts).
   * `waitMs`: how long to wait for Bazarr to answer. The retry rounds give it a few seconds: while it is
   * stopped on purpose (a library copy) they would otherwise wait two minutes every time.
   */
  async configureSubtitles(waitMs = 120_000): Promise<void> {
    const b = this.bazarr();
    await waitFor(() => b.status(), { timeoutMs: waitMs });
    // Read after the wait: accounts or a key saved while Bazarr was coming up are the ones sent.
    const vpnOn = ['nordvpn', 'other'].includes(this.settings.get().vpn.provider ?? '');
    const ip = addresses(vpnOn);
    const s = this.secrets.get();
    await provisionBazarr(b, {
      sonarr: { host: ip.sonarr, apiKey: s.sonarrApiKey },
      radarr: { host: ip.radarr, apiKey: s.radarrApiKey },
      creds: s,
      proxy: vpnOn ? ip.gluetun : null,
    });
    this.subtitlesPending = false;
  }

  engines(): Engines {
    const s = this.secrets.get();
    const local = (port: number) => `http://127.0.0.1:${port}`;
    return {
      sonarr: new ArrClient(local(HOST_PORTS.sonarr), s.sonarrApiKey),
      radarr: new ArrClient(local(HOST_PORTS.radarr), s.radarrApiKey),
      prowlarr: new ArrClient(local(HOST_PORTS.prowlarr), s.prowlarrApiKey, 'v1'),
      qbit: new QbitClient(local(HOST_PORTS.qbittorrent)),
    };
  }

  private log = (msg: string) => {
    this.message = msg;
    this.logLines.push(`${new Date().toISOString().slice(11, 19)} ${msg}`);
    if (this.logLines.length > 200) this.logLines.shift();
  };

  /**
   * Docker's view (is it running, which containers) is asked at most every 10 seconds: about thirty timers
   * read the status (mostly just the phase), and each answer used to run "docker info" and "docker compose
   * ps" — together a steady third of a CPU core. Callers asking at the same moment share one answer.
   * The ten seconds count from when the view ENDED (Nov 19): counted from its start, a view that took five seconds
   * on a busy host was shared for five, and every reader after it waited for the next one.
   */
  private dockerView: { at: number; p: Promise<{ dockerRunning: boolean; containers: ContainerState[]; containersNotKnown?: boolean }> } | null = null;
  /** How long an ended view is shared (tests make it short). */
  private viewFreshMs = 10_000;
  /** `docker compose ps` gets this long (rule 7: docker's default for it is five minutes, and every reader waits on it). */
  private viewComposeMs = 20_000;
  /** The last view that ended, and when: what a page is shown while a new one is asked (`statusSoon`). */
  private lastView: { at: number; began: number; view: { dockerRunning: boolean; containers: ContainerState[] } } | null = null;
  private viewDocker() {
    // In flight (at: 0), or ended less than its ten seconds ago: shared.
    if (this.dockerView && (this.dockerView.at === 0 || Date.now() - this.dockerView.at < this.viewFreshMs)) return this.dockerView.p;
    const p = (async () => {
      const dockerRunning = await dockerReady();
      // Remembered for "the engines' host does not answer" (system/hostsilent.ts), which only says it.
      const now = Date.now();
      this.dockerSaid = { at: now, quietSince: dockerRunning ? null : (this.dockerSaid?.quietSince ?? now) };
      // A list that got no answer (or failed) tells nothing of the containers (rule 6): it is said as not known, never
      // as "docker runs nothing", and it is not kept for the pages (below). The list stays empty here: whatever acts
      // on this view starts nothing from an empty list, and must not act on an old one.
      let containersNotKnown = false;
      const containers =
        dockerRunning && fs.existsSync(COMPOSE_FILE)
          ? await composePs(COMPOSE_FILE, this.viewComposeMs).catch(() => ((containersNotKnown = true), [] as ContainerState[]))
          : [];
      return containersNotKnown ? { dockerRunning, containers, containersNotKnown } : { dockerRunning, containers };
    })();
    const mine = { at: 0, p };
    const began = Date.now();
    this.dockerView = mine;
    // Ended: shared from now on for its ten seconds, and kept for the pages unless a view begun later ended first.
    p.then(
      (view) => {
        mine.at = Date.now();
        if (!view.containersNotKnown && began >= this.viewForgotAt && (!this.lastView || began >= this.lastView.began)) this.lastView = { at: Date.now(), began, view };
      },
      () => {
        if (this.dockerView === mine) this.dockerView = null;
      },
    ).catch(() => {});
    return p;
  }

  /** The containers are being changed (a start, a stop): no view from before is shared, nor shown to a page. */
  private forgetView() {
    this.dockerView = null;
    this.lastView = null;
    // A view begun before this says nothing of after it: it is not kept when it ends.
    this.viewForgotAt = Date.now();
  }
  private viewForgotAt = 0;

  /**
   * The status for a PAGE (Home's health, the Stop everything card): a view that ended within the last minute is the
   * answer at once, with Core's own live part over it, while a new one is asked when it is older than its ten
   * seconds. Without one, it waits like `status`. Never for anything that acts: those read `status` (rule 6).
   */
  async statusSoon(maxAgeMs = 60_000): Promise<StackStatus> {
    const last = this.lastView;
    if (!last || Date.now() - last.at > maxAgeMs) return this.status();
    if (Date.now() - last.at >= this.viewFreshMs) void this.viewDocker().catch(() => {});
    return this.statusOver(last.view);
  }

  /**
   * What docker itself last said through the shared view, and when: `quietSince` is when it first gave no answer
   * (silent in its ten seconds, or failed) with no answer since; null once it answered, also when it listed
   * nothing. Only "the engines' host does not answer" reads it, and that only says so: a docker that does not
   * answer tells nothing about the containers (rule 6).
   */
  private dockerSaid: { at: number; quietSince: number | null } | null = null;
  dockerAnswers(): { at: number; quietSince: number | null } | null {
    return this.dockerSaid;
  }
  /** One look at docker through the shared view (a view younger than 10 seconds is the answer; never a second question beside one that is out). */
  lookAtDocker(): void {
    void this.viewDocker().catch(() => {});
  }
  /**
   * A library disk is not at its place: not mounted at its path, or the start waits for one (missing, another disk
   * there, or one that cannot be told). Asks nobody. The restart of the engines' host does not open it then.
   */
  disksAway(): boolean {
    if (this.diskWait()) return true;
    return this.libraryRoots().some((r) => !this.mounted(r.root));
  }

  /** The start's last error as Core holds it now (null: none), asking nobody (the host switch reads it). */
  errorNow(): string | null {
    return this.error;
  }
  /** The phase as Core holds it now, asking nobody (the restart of the engines' host reads it while docker is silent). */
  phaseNow(): Phase {
    return this.phase;
  }
  /** Ready or starting, not held, not being stopped: only then is a host that does not answer worth saying. */
  meantToRun(): boolean {
    return ['starting_docker', 'pulling', 'starting', 'configuring', 'ready'].includes(this.phase) && !this.stopping && !this.holds().length;
  }

  async status(): Promise<StackStatus> {
    return this.statusOver(await this.viewDocker());
  }

  /**
   * The status with Core's own, live part (the phase, the message, the error, the disk fields) laid over a view of
   * Docker that the caller holds. For the engines card while Docker does not answer: it shows the containers as
   * last seen, and never an old phase. Asks nothing.
   */
  statusOver({ dockerRunning, containers, containersNotKnown }: { dockerRunning: boolean; containers: ContainerState[]; containersNotKnown?: boolean }): StackStatus {
    return {
      ...(containersNotKnown ? { containersNotKnown } : {}),
      phase: this.phase,
      message: this.message,
      error: this.error,
      log: this.logLines.slice(-50),
      dockerInstalled: !!findDocker() || hostInstalled(chosenHostId()),
      dockerRunning,
      containers,
      enginesUp: this.enginesUp(containers),
      applying: this.applying(),
      retryAt: this.retryAt,
      startingOne: !!this.restarting,
      upAt: this.upAt,
      // Also while the start cannot note the disk at the path (`diskUnnoted`): the owner then says whether it is the one.
      diskChanged: this.phase === 'error' && (/^library_disk_changed/.test(this.error ?? '') || (/^library_disk_unknown/.test(this.error ?? '') && this.unnoted)) ? this.changed : null,
      diskUnknownSince: this.phase === 'error' && /^library_disk_unknown/.test(this.error ?? '') ? this.unknownSince : null,
      diskUnknownCopy: this.phase === 'error' && /^library_disk_unknown/.test(this.error ?? '') && this.unknownCopy,
      diskLookChurn: this.lookChurn(),
      diskElsewhere: this.phase === 'error' && DISK_WAIT.test(this.error ?? '') ? this.elsewhere : null,
      diskMaybeElsewhere: this.phase === 'error' && DISK_WAIT.test(this.error ?? '') ? this.maybeElsewhere : null,
      diskUnnoted: this.phase === 'error' && /^library_disk_unknown/.test(this.error ?? '') && this.unnoted,
      diskUnnotedCopy: this.phase === 'error' && /^library_disk_unknown/.test(this.error ?? '') && this.unnoted ? this.unnotedCopy : null,
      diskLookFailed: this.phase === 'error' && DISK_WAIT.test(this.error ?? '') && this.lookFailed,
    };
  }

  /**
   * A start that failed after it had started the engines (a setting an engine refused, subtitles slow to
   * answer) leaves 'error' on top of running engines, and every guard that waited for 'ready' stopped with
   * it. The guards that only protect — seeding limits, the copy's upload cap and Bazarr stop, stopping
   * downloads while paused — follow qBittorrent itself instead. Anything that deletes or starts downloads
   * still waits for 'ready'. Never while a start runs (it sets qBittorrent up) or while held (stopped on purpose).
   */
  private enginesUp(containers: ContainerState[]): boolean {
    if (this.phase === 'ready') return true;
    if (this.phase !== 'error' || this.running || this.holds().length) return false;
    return containers.some((c) => c.service === 'qbittorrent' && c.state === 'running');
  }

  private wantNewVpnServer = false;
  /**
   * The next start may make every engine again at its second try (`--force-recreate` with no engine named): asked by
   * the owner's own button, or the last of the tries that follow a failure by themselves. Used up by that start. Any
   * other start makes again only what failed (see `doApply`): making everything again gives the VPN a new connection
   * and stops every download for minutes.
   */
  private recreateAllNext = false;
  /**
   * The engines the next start makes again one at a time, in this order (the long form's apply, docs 6.25): each waited
   * for until docker says it runs and is well before the next is touched, so a host that stalls on one stop or start
   * (Nov 27: 17 minutes, all four engines made again at once) holds that engine, not all of them. Used up by that start.
   */
  private oneByOneNext: readonly string[] | null = null;
  /** The one "is the library disk back?" check waiting (each failed start used to add one more, for good). */
  private diskRetry: ReturnType<typeof setTimeout> | null = null;

  /**
   * Starts (or restarts) the whole flow in the background. Returns immediately.
   * `newVpnServer`: pick a fresh NordVPN server instead of keeping the current one.
   */
  apply({ newVpnServer = false, recreateAll = false, oneByOne }: { newVpnServer?: boolean; recreateAll?: boolean; oneByOne?: readonly string[] } = {}): void {
    if (newVpnServer) this.wantNewVpnServer = true;
    const held = this.holds();
    if (held.length) {
      this.log(`Not starting the engines: ${held.join(', ')}`);
      return;
    }
    // The owner's own "Restart & reconfigure engines": should the start fail, its second try makes every engine again.
    // Marked only for a start that is not refused: a tap while the engines are held must not make everything again
    // at whatever start follows the release, days later.
    if (recreateAll) this.recreateAllNext = true;
    if (oneByOne?.length) this.oneByOneNext = oneByOne;
    if (this.running) {
      this.again = true;
      return;
    }
    // A start that waits for a library disk keeps saying so while its check runs again (every minute): the disk's
    // own lines stay on the screen, and nothing writes to a disk the start refuses. Cleared when the start moves on.
    if (!DISK_WAIT.test(this.error ?? '')) this.error = null;
    this.retryAt = null;
    this.running = this.doApply()
      // A view begun while the engines were being started is not the picture after it.
      .finally(() => this.forgetView())
      .then(async () => {
        this.phase = 'ready';
        this.error = null;
        this.autoRetries = 0;
        this.log('Ready');
        await this.syncForwardedPort();
      })
      .catch((err) => {
        // A hold that came while the start paused between two tries ended it there (`doApply`): not a failure. The
        // one who holds stops the engines next (`hold` waits for this run).
        if (err instanceof Error && err.message === 'held') {
          this.phase = 'idle';
          this.error = null;
          this.log('The start ended there: the engines are held');
          return;
        }
        this.phase = 'error';
        this.error = err instanceof Error ? err.message : String(err);
        // A start that wrote the long form and failed before docker's "up" went through, whatever docker's words (they
        // differ by host and version): the binds' apply is marked failed, so the next start writes the short form and the
        // engines run (docs 6.25). Each such failure uses up one of the apply's three tries, whatever its cause.
        if (this.startLong) {
          const blamed = 'The engines did not start with every library bind in the long form: the next start writes the short form';
          try {
            const r = this.longBindsFailed(this.error.slice(0, 200));
            if (r instanceof Promise) {
              void r
                .then((v) => this.log(v === 'offline' ? 'The engines did not start, but the Mac itself had no internet then: the library binds are not blamed, and the next start keeps the long form' : blamed))
                .catch(() => this.log(blamed));
            } else this.log(blamed);
          } catch {
            /* the next failed start says it again */
          }
        }
        this.startLong = false;
        this.log(`Error: ${this.error}`);
        // Counted only while it is the reason: a disk away for two hours is not two hours of "cannot be told".
        if (!/^library_disk_unknown/.test(this.error)) this.unknownSince = null;
        // Still only "too busy / not up yet": start over by itself in 2 minutes (3 times at most), no
        // need for anyone to press "Restart & reconfigure engines".
        // A library disk not connected (e.g. Mac just started, cable being swapped), another disk in its place
        // (the library disk may come back there), or one that cannot be told from a copy of the library right now
        // (the Mac's tool may answer the next time): check again every minute.
        if (DISK_WAIT.test(this.error)) {
          this.log(/^library_disk_missing/.test(this.error) ? 'Waiting for the library disk to be connected — checking again every minute…' : 'Waiting for the library disk itself to be at its place — checking again every minute…');
          if (this.diskRetry) clearTimeout(this.diskRetry);
          this.diskRetry = setTimeout(() => this.phase === 'error' && DISK_WAIT.test(this.error ?? '') && this.apply(), 60_000);
          this.diskRetry.unref?.();
          return;
        }
        // Every failure is tried again, except the ones that last until the owner mends them (`startWorthTryingAgain`).
        if (startWorthTryingAgain(err) && this.autoRetries < 3) {
          this.autoRetries++;
          this.log(`Trying again by itself in 2 minutes (${this.autoRetries}/3)…`);
          // Said to whoever asks (Home's health): engines about to be started again are not "not running, restart them".
          const due = Date.now() + this.retryAfterMs;
          this.retryAt = due;
          const last = this.autoRetries >= 3;
          setTimeout(() => {
            // Only the try that still waits: a start begun since, or a hold, took it away (`retryAt`). And only while
            // the engines are still in error: stopped meanwhile (a disk that dropped), they are not started from here.
            if (this.retryAt !== due) return;
            this.retryAt = null;
            if (this.phase === 'error') this.apply({ recreateAll: last });
          }, this.retryAfterMs).unref?.();
        }
      })
      .finally(() => {
        this.running = null;
        // Asked again meanwhile (e.g. a disk added): once more, with the settings as they are now.
        if (this.again) {
          this.again = false;
          this.apply();
          return;
        }
        // Once the engines are ready and the start is over (a restart may follow): Wizdom's name, in the background.
        if (this.phase === 'ready') this.wizdomName().catch(() => {});
      });
  }

  /** The look at Wizdom's name running now (one at a time). */
  private wizdomRun: Promise<void> | null = null;
  /**
   * The subtitle engine's name on the site Wizdom (engines/wizdomname.ts): looked at after each start of the engines,
   * and by the self-heal round while its restart is owed (`restartOnly`). Never throws; one at a time.
   */
  wizdomName(restartOnly = false): Promise<void> {
    const state = this.state;
    if (this.wizdomRun || !state) return this.wizdomRun ?? Promise.resolve();
    const work = plainWizdomName(
      {
        docker: (args, limitMs) => this.dockerCmd(args, undefined, limitMs),
        bazarr: () => this.bazarr(),
        state,
        // The restart is said "no" to whatever the engines are doing on purpose, and while somebody watches.
        mayRestart: () => {
          if (!this.mayStartOne()) return 'the engines are held, stopped or being started';
          if (this.restarting) return 'another engine is being restarted';
          if (state.get<boolean>('migrate.bazarrStopped')) return 'subtitles are stopped while a library copy runs';
          if (state.get<{ on?: boolean }>('viewing.state')?.on) return 'somebody is watching';
          return null;
        },
        log: this.log,
      },
      { restartOnly },
    )
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.wizdomRun === work) this.wizdomRun = null;
      });
    this.wizdomRun = work;
    return work;
  }

  /** A restart for Wizdom's name is owed (the self-heal round makes it once it may). */
  wizdomRestartOwed(): boolean {
    return this.state?.get<{ outcome?: string }>(WIZDOM_KEY)?.outcome === 'restart owed';
  }

  /**
   * What the engines' start waits for, tried every minute: a library disk not mounted (`missing`), another disk at a
   * library disk's path (`changed`), or one that cannot be told (`unknown`). Null: it waits for none (the engines
   * run, start, failed for another reason, or are held on purpose).
   */
  diskWait(): 'missing' | 'changed' | 'unknown' | null {
    if (this.phase !== 'error' || this.holds().length) return null;
    return (DISK_WAIT.exec(this.error ?? '')?.[1] as 'missing' | 'changed' | 'unknown' | undefined) ?? null;
  }

  /**
   * The library disks the engines' start waits for because they are not connected (their folder names under
   * /Volumes, as the start's error says them); empty when it waits for none. Read from memory: asks nothing.
   */
  missingDisks(): string[] {
    if (this.diskWait() !== 'missing') return [];
    return (/^library_disk_missing: (.*)$/.exec(this.error ?? '')?.[1] ?? '').split(', ').filter(Boolean);
  }

  /**
   * The start refuses the disk at a library disk's path (another disk, or one that cannot be told): nothing of
   * CineHarbor's writes to it, not even the Library disks panel's hard-link probe.
   */
  refusesLibraryDisk(): boolean {
    return this.phase === 'error' && /^library_disk_(changed|unknown)/.test(this.error ?? '');
  }

  /** A start of the engines is under way (it may still set them up with settings read before now). */
  applying(): boolean {
    return !!this.running;
  }

  /** For tests and callers that need to await completion. */
  async applyAndWait(o: { oneByOne?: readonly string[] } = {}): Promise<void> {
    this.apply(o);
    // A run that was already going used the old settings: wait for the one asked for now too.
    while (this.running) await this.running;
    if (this.phase === 'error') throw new Error(this.error ?? 'apply failed');
  }

  private async vpnConfig(): Promise<VpnConfig | null> {
    const { vpn } = this.settings.get();
    const s = this.secrets.get();
    if (vpn.provider === 'nordvpn' || vpn.provider === 'other') {
      if (!s.wireguardPrivateKey) throw new Error('vpn_missing_key');
      const country = !vpn.serverCountries || vpn.serverCountries === 'auto' ? undefined : vpn.serverCountries;
      if (vpn.provider === 'nordvpn') {
        // Keep the same server across restarts/updates: a new endpoint recreates gluetun and every
        // container that tunnels through it, interrupting downloads. Only switch when the chosen
        // location changed or the watchdog asks for a new server (current one stopped working).
        type Saved = { hostname: string; ip: string; port: number; publicKey: string; country: string; city: string; load: number; forCountry?: string; forCity?: string };
        let saved: Saved | null = null;
        try {
          saved = s.vpnEndpoint ? (JSON.parse(s.vpnEndpoint) as Saved) : null;
        } catch {
          saved = null;
        }
        const city = country ? vpn.serverCity : undefined;
        if (saved && !this.wantNewVpnServer && saved.forCountry === country && saved.forCity === city) {
          this.log(`VPN server: ${saved.hostname} (${[saved.city, saved.country].filter(Boolean).join(', ')})`);
          return { provider: 'nordvpn', wireguardPrivateKey: s.wireguardPrivateKey, endpoint: saved };
        }
        try {
          const server = await recommendedNordServer(country, city);
          this.wantNewVpnServer = false;
          this.secrets.set({ vpnEndpoint: JSON.stringify({ ...server, forCountry: country, forCity: city }) });
          this.log(`VPN server: ${server.hostname} (${[server.city, server.country].filter(Boolean).join(', ')}, load ${server.load}%)`);
          return { provider: 'nordvpn', wireguardPrivateKey: s.wireguardPrivateKey, endpoint: server };
        } catch (err) {
          if (saved) return { provider: 'nordvpn', wireguardPrivateKey: s.wireguardPrivateKey, endpoint: saved };
          // NordVPN API unreachable: fall back to gluetun's built-in server list.
          this.log(`Could not get a NordVPN server recommendation (${err instanceof Error ? err.message : err}); using built-in list`);
        }
      }
      return {
        provider: vpn.provider === 'nordvpn' ? 'nordvpn' : (vpn.otherProvider ?? ''),
        wireguardPrivateKey: s.wireguardPrivateKey,
        wireguardAddresses: s.wireguardAddresses,
        // Another provider's preshared key (AirVPN, Windscribe); never NordVPN's (it has none).
        ...(vpn.provider === 'other' && s.wireguardPresharedKey ? { wireguardPresharedKey: s.wireguardPresharedKey } : {}),
        // Fallback (built-in list): the UK blocks many torrent sites by court order (HTTP 451).
        serverCountries: country ?? DEFAULT_VPN_COUNTRY,
      };
    }
    return null;
  }

  private async doApply(): Promise<void> {
    // Nothing of an earlier start's long form is this start's (one that ended held or early left it set).
    this.startLong = false;
    this.forgetView();
    const settings = this.settings.get();
    if (!settings.libraryRoot) throw new Error('library_not_set');

    if (!(await this.host.dockerReady())) {
      // Nothing installs OrbStack any more. A Mac still on it whose app is gone has nothing to open: its engines wait
      // for their move to Docker Desktop (stack/hostswitch.ts, `leaveTick`), which happens by itself once Docker
      // Desktop is there, and starts them; the screen says what the owner must do meanwhile.
      if (onOrbstack() && !this.host.installed()) throw new Error('host_moving');
      if (!this.host.installed() && !findDocker()) {
        this.phase = 'installing_docker';
        this.error = null;
        await openHostInstaller(this.log);
        this.phase = 'waiting_for_host';
        this.log(`Waiting for ${HOSTS['docker-desktop'].name} to be dragged into Applications…`);
        await waitForHostInstall();
      }
      this.phase = 'starting_docker';
      this.error = null;
      // Core itself is quitting and opening the host: its quit must not meet this open (rule 4). It opens it itself.
      await this.waitHostRestart();
      if (!(await this.host.dockerReady())) {
        // The host opened starts every container by itself (their rule is "unless stopped"): with a library disk away
        // they would write into the empty folder at its path. So the disks are looked at before it is opened, with the
        // rename-back first (a disk back as "<name> 1" is at its place once renamed). Their identity is checked below,
        // once docker answers, as before.
        await this.restoreDiskNames();
        const away = [settings.libraryRoot, ...(settings.libraryDisks ?? []).map((d) => d.root)].filter((r) => !this.mounted(r));
        if (away.length) {
          // Known stopped by Core's own stop, the engines that use the disks stay stopped when it opens (their rule is
          // "unless stopped"): it is opened all the same, for the remote-access tunnel, and they are started only once
          // the disk is back. Not known: it stays closed (remote access too) until the disk is back. The wait for
          // docker goes on in the background (up to 15 minutes): the start says "waiting for the disk" at once, and
          // the disk's every-minute retry does not open it again meanwhile.
          if (this.containersKnownStopped() && !this.remoteOpen) {
            this.log('The library disk is away, and the engines that use it are stopped: the host is opened for remote access only');
            await this.openUnlessRestarting(true);
          }
          ({ at: this.elsewhere, maybe: this.maybeElsewhere, failed: this.lookFailed } = await this.lookElsewhere(away));
          throw new Error(`library_disk_missing: ${away.map((r) => r.split('/')[2] ?? r).join(', ')}`);
        }
        // An open for remote access still waiting for docker is this open: it is waited for, not asked again.
        if (this.remoteOpen) await this.remoteOpen;
        else await this.openUnlessRestarting(false);
      }
    }

    // Docker answers: it must be the chosen host's (never the engines on a host that is not the chosen one).
    const wrongHost = await this.hostCheck();
    if (wrongHost) throw new Error(`host_not_chosen: ${wrongHost}`);

    const vpn = await this.vpnConfig();

    // Every library disk must be connected before anything is created or started (see volumeMounted).
    const disks = settings.libraryDisks ?? [];
    // A library disk back under another name ("Media 1") is given its name back, so every path stays right.
    await this.restoreDiskNames();
    this.elsewhere = null;
    this.maybeElsewhere = null;
    this.lookFailed = false;
    const missing = [settings.libraryRoot, ...disks.map((d) => d.root)].filter((r) => !this.mounted(r));
    if (missing.length) {
      // The engines must not keep running against a disk that is gone (they would recreate its folders on
      // the Mac's own disk): the minute watch only stops them while everything was "ready", so they are
      // stopped here too — after a restart of CineHarbor, or a start that had failed, with a disk away.
      await this.stop().catch(() => {});
      ({ at: this.elsewhere, maybe: this.maybeElsewhere, failed: this.lookFailed } = await this.lookElsewhere(missing));
      throw new Error(`library_disk_missing: ${missing.map((r) => r.split('/')[2] ?? r).join(', ')}`);
    }
    // Each library disk must be the very disk it was (its volume id), before anything is made on it or
    // started: another disk that came up under its name would get the library's folders and the engines.
    const other = await this.checkLibraryDisks(settings.libraryRoot, disks.map((d) => d.root));
    if (other) {
      await this.stop().catch(() => {});
      ({ at: this.elsewhere, maybe: this.maybeElsewhere, failed: this.lookFailed } = await this.lookElsewhere([other.disk.root]));
      throw new Error(`library_disk_${other.unknown ? 'unknown' : 'changed'}: ${other.disk.name}`);
    }
    // Library folders on the disks (downloads only on the main one).
    for (const sub of Object.values(LIBRARY)) fs.mkdirSync(path.join(settings.libraryRoot, sub), { recursive: true });
    for (const d of disks) for (const sub of [LIBRARY.movies, LIBRARY.tv]) fs.mkdirSync(path.join(d.root, sub), { recursive: true });

    // Engine configs with our API keys.
    const keys = this.secrets.get();
    const actual = {
      sonarr: seedArr('sonarr', keys.sonarrApiKey),
      radarr: seedArr('radarr', keys.radarrApiKey),
      prowlarr: seedArr('prowlarr', keys.prowlarrApiKey),
    };
    this.secrets.set({ sonarrApiKey: actual.sonarr, radarrApiKey: actual.radarr, prowlarrApiKey: actual.prowlarr });
    seedQbittorrent({ vpn: !!vpn });

    const compose = buildCompose({
      libraryRoot: settings.libraryRoot,
      libraryDisks: disks,
      vpn,
      uid: process.getuid?.() ?? 501,
      gid: process.getgid?.() ?? 20,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      caBundle: process.env.CINEHARBOR_CA_BUNDLE,
      tunnelToken: this.secrets.get().tunnelToken,
      // The small proxy outside the VPN, for an installed private site that must not be reached through one.
      directProxy: directProxyWanted(this.secrets.get()),
      longBinds: (this.startLong = this.longBinds()),
      // qBittorrent mounts every disk whose downloads are not off (docs 6.25); a disk away stops the start above.
      downloadDisks: disks.filter((d) => (d.downloads ?? 'off') !== 'off'),
    });
    fs.mkdirSync(STACK_DIR, { recursive: true });
    // Said in the manager's lines: docker makes a container again when its definition changed, so a start that made
    // the VPN's container again (Nov 16, at an update that changed nothing of the engines) can be read afterwards.
    let before: unknown = null;
    try {
      before = JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8'));
    } catch {
      /* no file yet, or one that cannot be read: said as such */
    }
    // The VPN's quieter health check only when its container is made again anyway (a changed health check makes it,
    // and the three engines on its network, again: never a surprise restart for this alone).
    healthOnlyWhenRemade(before, compose as never);
    const changed = changedServices(before, compose);
    this.log(changed === null ? "The engines' definition: none was there to compare with" : changed.length ? `The engines' definition changed since the last start for: ${changed.join(', ')}` : "The engines' definition is the same as at the last start");
    fs.writeFileSync(COMPOSE_FILE, JSON.stringify(compose, null, 2), { mode: 0o600 });

    this.phase = 'pulling';
    this.error = null;
    this.log('Downloading engines (first time only)…');
    try {
      await docker(['compose', '-f', COMPOSE_FILE, 'pull', '--quiet']);
    } catch (err) {
      // The image registry is down now and then (e.g. lscr.io "Bad Gateway"). The engines are already
      // on this Mac after the first install, so carry on with them; only a missing image is fatal.
      const images = [...new Set(Object.values((compose as { services: Record<string, { image?: string }> }).services).map((x) => x.image).filter((x): x is string => !!x))];
      const missing: string[] = [];
      for (const img of images) if (!(await docker(['image', 'inspect', img]).then(() => true, () => false))) missing.push(img);
      if (missing.length) throw err;
      this.log(`Image registry not reachable right now (${String(err).match(/Bad Gateway|timeout|TLS|connection refused|no such host|\d{3} [A-Z][a-z]+/i)?.[0] ?? 'error'}) — using the engines already on this Mac`);
    }

    this.phase = 'starting';
    // What docker says of the engines right before they are started (ten seconds at most): an engine found stopped
    // or unwell here is why the start that follows had work to do.
    this.log(`Before the start: ${enginesSaid(await composePs(COMPOSE_FILE, 10_000).catch(() => null))}`);
    // The VPN's container as docker has it right before the start (one question, five seconds at most): only written
    // down, for the next report. What the start does about a container that will not start is below.
    if (vpn) {
      const said = (await docker(['inspect', '-f', '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', 'cineharbor-gluetun'], undefined, 5000).catch(() => '')).trim().split(/\s+/);
      if (['exited', 'dead', 'created'].includes(said[0])) this.log(`Before the start: the VPN's container was found stopped (${said[0]})`);
      // "unhealthy" is docker's word once its own checks failed for as long as it allows; "starting" is not it.
      else if (said[0] === 'running' && said[1] === 'unhealthy') this.log("Before the start: the VPN's container was found unhealthy");
    }
    this.log('Starting engines…');
    // Used up by this start, whether or not it comes to a second try.
    const all = this.recreateAllNext;
    this.recreateAllNext = false;
    const steps = this.oneByOneNext;
    this.oneByOneNext = null;
    /** Docker's lines of the last "up": the error it ends with keeps only the last three. */
    let said: string[] = [];
    let ups = 0;
    /**
     * One "docker compose up". `only`: the engines named (none: all of them). `waitS`: how long docker waits for the
     * engines to be up and well. The first one gets five minutes, every further one of the same start two: a start is
     * then at most about 13 minutes (300 s, and four more of 120 s with their pauses) before it ends in `error`.
     * Before every further one the holds are read again (rule 3): the engines held meanwhile ends the start there.
     */
    const up = async (extra: string[] = [], only: string[] = [], waitS = 300) => {
      if (ups++ && this.holds().length) throw new Error('held');
      // What docker did to each container, by its own progress lines: made again ("Recreate", "Create") or only started.
      const did = new Map<string, 'made' | 'started' | 'left'>();
      said = [];
      const of = (what: string) => [...did].filter(([, w]) => w === what).map(([name]) => name).sort();
      const done = () => {
        const [made, started] = [of('made'), of('started')];
        return `${made.length ? ` made again: ${made.join(', ')}` : ''}${made.length && started.length ? ';' : ''}${started.length ? ` started: ${started.join(', ')}` : ''}`;
      };
      try {
        // Named engines: only they (and what they depend on) are touched, so nothing else is taken for an orphan here.
        await docker(['compose', '-f', COMPOSE_FILE, 'up', '-d', ...(only.length ? [] : ['--remove-orphans']), ...extra, '--wait', '--wait-timeout', String(waitS), ...only], (l) => {
          said.push(l);
          if (/error/i.test(l)) this.log(`docker: ${l}`);
          for (const m of l.matchAll(/Container cineharbor-([a-z]+)\s+([A-Z][a-z]+)/g)) {
            const now = /^(Recreate|Create)/.test(m[2]) ? 'made' : /^Start/.test(m[2]) ? 'started' : 'left';
            const was = did.get(m[1]);
            if (!was || now === 'made' || (now === 'started' && was === 'left')) did.set(m[1], now);
          }
        });
        this.upAt = Date.now();
        this.log(!did.size ? 'This start: docker did not say what it did to the engines' : done() ? `This start${done()}` : 'This start left every engine as it was');
      } catch (err) {
        // Only what is known of a try that failed: never "left as it was".
        this.log(!did.size ? 'This try failed; docker did not say what it did to the engines' : done() ? `This try failed after docker${done()}` : 'This try failed before docker made or started any engine');
        throw err;
      }
    };
    const project = (compose as { name: string }).name;
    const services = (compose as { services: Record<string, { network_mode?: string }> }).services;
    /** One of the project's own engines (not a word that only looks like one: a site's helper program is outside the project). */
    const own = (name: string) => Object.hasOwn(services, name);
    /** A pause inside the start; the holds are read again after it (rule 3). */
    const pause = async (ms: number) => {
      await new Promise((r) => setTimeout(r, ms));
      if (this.holds().length) throw new Error('held');
    };
    /**
     * The engines to make again together: the ones given, the engines that use the network of one of them, and the
     * engines that use the same other engine's network as one of them. For the VPN's container: it and the three
     * that use its network. For the download program: it and the two search engines beside it, not the VPN's container.
     */
    const group = (names: string[]): string[] => {
      const beside = (n: string) => names.some((x) => services[n].network_mode === `service:${x}` || (!!services[x].network_mode?.startsWith('service:') && services[n].network_mode === services[x].network_mode));
      return Object.keys(services).filter((n) => names.includes(n) || beside(n)).sort();
    };
    /**
     * The containers docker said it could not stop ("did not receive an exit event"), removed: only ids docker itself
     * named in this failure after those very words, and only a container whose name docker says is exactly that of one
     * of the project's own engines (rule 5: a name docker did not say means "do not"). Removing a container takes none
     * of its engine's files: see `buildCompose`. Answers the engines removed.
     */
    const removeStuck = async (err: unknown): Promise<string[]> => {
      const ids = new Set([...`${String(err)}\n${said.join('\n')}`.matchAll(/cannot stop container: ([0-9a-f]{12,64})(?![0-9A-Za-z])/g)].map((m) => m[1]));
      const removed: string[] = [];
      for (const id of ids) {
        const name = (await docker(['inspect', '-f', '{{.Name}}', id], undefined, 5000).catch(() => '')).trim();
        const engine = /^\/?cineharbor-([a-z]+)$/.exec(name)?.[1];
        if (!engine || !own(engine)) {
          this.log("Not removed: a container docker named is not one of CineHarbor's, or docker did not say whose it is");
          continue;
        }
        if (await docker(['rm', '-f', id]).then(() => true, () => false)) removed.push(engine);
      }
      return removed;
    };
    /**
     * What a making-again that broke off left behind. Docker makes a container again by first making the new one under
     * a passing name ("<12 hex>_cineharbor-<engine>"); when the old one then cannot be stopped, that half-made one
     * stays, and a later start could run it under that name, where nothing of Core finds it. Removed: only containers
     * that carry this project's own label and a name of exactly that shape for one of its own engines. An answer that
     * did not come or is not a list of containers: nothing is removed, and a line says so.
     */
    const removeLeftovers = async (): Promise<void> => {
      const out = await docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project"}}'], undefined, 5000).catch(() => null);
      const rows = out?.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => /^([0-9a-f]{12,64}) (\S+) (\S+)$/.exec(l));
      if (!rows || rows.some((r) => !r)) {
        this.log("What a making-again that broke off may have left behind could not be listed: nothing of it is removed");
        return;
      }
      const gone: string[] = [];
      for (const r of rows) {
        const engine = /^[0-9a-f]{12}_cineharbor-([a-z]+)$/.exec(r![2])?.[1];
        if (r![3] !== project || !engine || !own(engine)) continue;
        if (await docker(['rm', '-f', r![1]]).then(() => true, () => false)) gone.push(engine);
      }
      if (gone.length) this.log(`Removed what a making-again that broke off left behind: ${gone.join(', ')}`);
    };
    /**
     * The engines that will not start as they are: named by docker as a dependency that failed to start, or listed
     * by docker as dead or exited right after the failed try.
     */
    const wontStart = async (err: unknown): Promise<string[]> => {
      const text = `${String(err)}\n${said.join('\n')}`;
      const named = [...text.matchAll(/dependency ([a-z]+) failed to start/g), ...text.matchAll(/dependency failed to start: container cineharbor-([a-z]+)/g)].map((m) => m[1]);
      const listed = (await composePs(COMPOSE_FILE, 10_000).catch(() => [] as ContainerState[])).filter((c) => c.state === 'dead' || c.state === 'exited').map((c) => c.service);
      return [...new Set([...named, ...listed])].filter(own).sort();
    };
    /** The named engines made again, then everything else started as it is and waited for. */
    const again = async (names: string[]): Promise<void> => {
      await up(['--force-recreate'], group(names), 120);
      // An engine that was down for another reason is started, and all are waited for.
      await up([], [], 120);
    };
    const others = (names: string[]) => group(names).filter((n) => !names.includes(n));
    // One engine at a time, each alone (`--no-deps`: what it depends on is left as it is) and waited for before the
    // next. One that fails ends the start here, with no second try that would make the rest again together: the
    // others are left as they are, and the start's failure says why (the long form's apply then falls back).
    for (const svc of (steps ?? []).filter(own)) {
      this.log(`One engine at a time: ${svc}`);
      await up(['--no-deps'], [svc], 300);
    }
    try {
      await up();
    } catch (first) {
      // Why the first try failed is said: on Nov 16 nothing was left to say what had brought the second one on.
      this.log(`The first try to start failed: ${failureWords(first)}`);
      // The second try. It used to make every engine again whatever had failed: a new VPN connection and minutes with
      // no downloads, for a first try that failed within a second (Nov 16). Now only what failed is made again.
      const second = async (): Promise<void> => {
        // Docker sometimes fails to stop a container ("tried to kill container, but did not receive an exit event").
        const removed = await removeStuck(first);
        await pause(this.retryPauseMs);
        if (removed.length) await removeLeftovers();
        if (all) {
          this.log('Second try: making every engine again (asked by the owner, or the last try by itself)');
          return up(['--force-recreate']);
        }
        const names = [...new Set([...removed, ...(await wontStart(first))])].sort();
        if (names.length) {
          const beside = others(names);
          this.log(
            `Second try: ${removed.length ? `removed the container docker could not stop (${removed.join(', ')}); ` : ''}making again only ${names.join(', ')}${beside.length ? ` and the engines that use the same network (${beside.join(', ')})` : ''}; the other engines are left as they are`,
          );
          return again(names);
        }
        this.log('Second try: starting again as it is (no engine is made again)');
        return up([], [], 120);
      };
      const failed = async (err: unknown): Promise<never> => {
        if (err instanceof Error && err.message === 'held') throw err;
        // --wait fails if any container is unhealthy; gluetun is the usual suspect (bad VPN credentials).
        if (vpn) {
          const logs = await docker(['logs', '--tail', '20', 'cineharbor-gluetun']).catch(() => '');
          if (VPN_FAILED_WORDS.test(logs)) {
            // A remembered server that has died would be used again by every later start: the next one asks
            // for another — when it is the VPN itself that did not come up (its log has these words on a
            // good day too, and another engine can be the one that failed).
            if (this.settings.get().vpn.provider === 'nordvpn') {
              if (vpnContainerDown(await composePs(COMPOSE_FILE).catch(() => [] as ContainerState[]))) this.wantNewVpnServer = true;
            }
            throw new Error('vpn_connect_failed');
          }
        }
        throw err;
      };
      try {
        await second();
      } catch (err) {
        // The second try itself ran into a container docker could not stop (Nov 16: the download program, 67 seconds
        // in). It is removed at once and the start tried again after a short wait, once per start, instead of
        // ending in "error" and waiting two minutes with nothing running. What was removed is made again by name,
        // with the engines beside it: a plain start is not known to mend what a making-again left half done.
        const removed = await removeStuck(err);
        if (!removed.length) await failed(err);
        this.log(`The second try failed on a container docker could not stop (${removed.join(', ')}): removed, trying once more in 15 seconds`);
        await pause(this.quickRetryMs);
        await removeLeftovers();
        await again(removed).catch(failed);
      }
    }

    // Docker took the compose file (the long form included, when written): a later failure is not the binds'.
    this.startLong = false;
    // Each disk qBittorrent mounts is seen from inside before anything of Core starts a torrent (docs 6.25, A7).
    // With the kill switch on, nothing is made again for it (the look is still made, and marks).
    const seen = await this.seeFromInside('start', this.placementOn() ? () => up(['--force-recreate', '--no-deps'], ['qbittorrent'], 120) : null);
    if (seen === 'away') throw new Error(`library_disk_missing: ${disks.filter((d) => !this.mounted(d.root)).map((d) => d.root.split('/')[2] ?? d.root).join(', ')}`);

    this.phase = 'configuring';
    // Which case it is, at every start: what qBittorrent is set to below (provision) follows from it. Not told within
    // its limit (a write macOS holds): taken as hard links, the Mac's own formats: the other case would stop finished
    // downloads seeding, which a private site counts against the account (rule 5: nothing is given up on a guess).
    const found = settings.libraryRoot ? await hardlinksWork(settings.libraryRoot) : false;
    if (found === null) this.log('Library disk: whether it has hard links could not be told within 20 s (a write held by macOS?); taken as yes, as on the Mac\'s own formats');
    const hardlinks = found !== false;
    if (!hardlinks) this.log('Library disk has no hardlinks (exFAT?): downloads stop seeding when complete so imports are instant');
    else this.log('Library disk has hard links: finished downloads keep sharing until ratio 1 or 24 hours, and an import is a second name for the same file (no extra space)');
    const run = () =>
      provision(this.engines(), {
        vpn: !!vpn,
        hardlinks,
        plex: this.secrets.get().plexToken ? { token: this.secrets.get().plexToken!, libraryRoot: settings.libraryRoot! } : undefined,
        devices: settings.devices,
        apiKeys: actual,
        log: this.log,
        // Read now, not when the start began: a private site's pause may have been tapped meanwhile.
        sitesNow: { secrets: this.secrets.get(), settings: this.settings.get() },
        extraRoots: disks.map((d) => d.slug),
        placement: { on: this.placementOn(), noted: (r) => this.placementNoted(r) },
        diskDownloads: {
          disks: downloadDisksToSet(disks, this.placementOn()),
          // Leftovers of a disk taken back are looked for only while the stage is on (before it, no disk ever had any).
          offDisks: this.placementOn() ? disks.filter((d) => (d.downloads ?? 'off') === 'off').map((d) => d.slug) : [],
          makeDir: makeDirOnDiskAsync,
          noted: (r) => this.diskDownloadsNoted(r, disks.filter((d) => (d.downloads ?? 'off') !== 'off').map((d) => d.slug)),
        },
      });
    try {
      // An engine that has just started can be too busy to answer in time (its database waking up,
      // a big queue loading): that is not a failure — wait and configure again.
      for (let attempt = 1; ; attempt++) {
        try {
          await run();
          break;
        } catch (err) {
          if (!transientEngineError(err) || attempt >= 4) throw err;
          const wait = 20 * attempt;
          this.log(`The engines are still busy starting (${String(err instanceof Error ? err.message : err).slice(0, 80)}) — trying again in ${wait} s`);
          await new Promise((r) => setTimeout(r, wait * 1000));
        }
      }
    } catch (err) {
      // 401 = a running engine still has an old API key in memory (its config was replaced
      // underneath it, e.g. after a reinstall). Recreate the containers so they reload config.
      if (!/HTTP 401/.test(String(err))) throw err;
      this.log('Engines have outdated keys; restarting them…');
      await docker(['compose', '-f', COMPOSE_FILE, 'up', '-d', '--force-recreate', '--wait', '--wait-timeout', '300']);
      await run();
    }

    this.log('Configuring subtitles…');
    // Subtitles alone are no reason to call every engine broken (Bazarr slow to answer, a setting a new
    // version refuses): the engines are ready, and the subtitles' settings are tried again later.
    await this.configureSubtitles().catch((err) => {
      this.subtitlesPending = true;
      this.log(`Subtitles settings not applied yet (${err instanceof Error ? err.message : err}) — trying again in 10 minutes`);
    });
  }

  /**
   * Each disk qBittorrent mounts (its downloads not off), seen from inside the container (stack/diskseen.ts): a file
   * Core has just written on the disk must be there for the container. Not seen: qBittorrent made again once (`recreate`,
   * at most once per start; none for the 30-minute look) and asked again. Still not: nothing is stopped or held (Main
   * holds every private-site torrent); only that disk's torrents wait at the start gate, the disk is marked, and
   * `lookAgainNotSeen` looks again every `SEEN_RETRY_MS`. Answers `away` only when a disk is really not mounted (the
   * disk's own wait follows), else `ok`.
   */
  private async seeFromInside(by: SeenRecord['by'], recreate: (() => Promise<void>) | null): Promise<'ok' | 'away'> {
    const disks = (this.settings.get().libraryDisks ?? []).filter((d) => (d.downloads ?? 'off') !== 'off');
    // No disk but Main takes downloads (every install before the placement stage turns one on): nothing to look at, and
    // nothing written unless a look of a disk is still stored (it would be stale).
    if (!disks.length) {
      if (Object.keys(this.state?.get<SeenRecord>(SEEN_KEY)?.disks ?? {}).length) this.state?.set(SEEN_KEY, { at: Date.now(), by, disks: {} } satisfies SeenRecord);
      return 'ok';
    }
    const { record } = await seeDisksInside(disks, by, { docker: (a) => this.dockerCmd(a, undefined, 30_000), recreate: recreate ?? (async () => {}), noRecreate: !recreate, log: this.log, mounted: this.mounted });
    this.state?.set(SEEN_KEY, record);
    if (Object.values(record.disks).includes('not seen')) this.log('A disk is not seen from inside the download program: its downloads wait; nothing else is stopped (looked at again in 30 minutes)');
    return Object.values(record.disks).includes('disk away') ? 'away' : 'ok';
  }

  /** After a restart or a start of the download program alone: the same look (one making-again at most). */
  private async seenAfterRestart(): Promise<void> {
    await this.seeFromInside(
      'restart',
      this.placementOn()
        ? async () => {
            await this.dockerCmd(['compose', '-f', COMPOSE_FILE, 'up', '-d', '--force-recreate', '--no-deps', '--wait', '--wait-timeout', '120', 'qbittorrent'], undefined, 3 * 60_000);
          }
        : null,
    );
  }

  /** Every minute: a disk not seen is looked at again once `SEEN_RETRY_MS` has gone by (nothing made again, nothing stopped). */
  private seenAgain: Promise<void> | null = null;
  async lookAgainNotSeen(now = Date.now()): Promise<void> {
    const r = this.state?.get<SeenRecord>(SEEN_KEY);
    if (!r || !Object.values(r.disks).includes('not seen') || now - r.at < SEEN_RETRY_MS) return;
    if (!this.mayStartOne() || this.restarting || this.seenAgain) return;
    this.seenAgain = this.seeFromInside('again', null)
      .then(() => undefined)
      .finally(() => (this.seenAgain = null));
    await this.seenAgain;
  }

  /** The pause between a failed first try to start and the second one (a test shortens it). */
  private retryPauseMs = 5000;
  /** How long after a failed start the try by itself follows (a test shortens it). */
  private retryAfterMs = 120_000;
  /** The pause before the one more try that follows a stuck container removed in the second try (a test shortens it). */
  private quickRetryMs = 15_000;

  /**
   * The manager's own last lines (50 at most), for the report's "Engines' start" section. Read from memory: nobody
   * is asked, so the section is there also when docker does not answer. Lost when Core restarts.
   */
  startLines(): string[] {
    return this.logLines.slice(-50);
  }

  /** docker, through a member a test replaces. */
  private dockerCmd: (args: string[], onLine?: (line: string) => void, limitMs?: number) => Promise<string> = docker;
  /** The restart or start of one engine running now (one at a time). */
  private restarting: Promise<void> | null = null;
  /** Nothing stopped the engines on purpose and no start is running: one engine may be started by itself. */
  private mayStartOne(): boolean {
    return this.phase === 'ready' && !this.running && !this.stopping && !this.holds().length;
  }

  /**
   * Restarts one engine. A restart is a stop and then a start: when the start half fails or never answers
   * (the engines' host stalling), the engine is down and nobody else would start it — so it is started
   * here, unless the engines were stopped on purpose meanwhile. Never throws for the start half.
   */
  restartService(name: string, why = 'no network connectivity'): Promise<void> {
    if (this.restarting) return this.restarting;
    // The caller read "ready" some calls ago: the engines may have been stopped on purpose since.
    if (!this.mayStartOne()) return Promise.resolve();
    const container = `cineharbor-${name}`;
    const work = (async () => {
      this.log(`Restarting ${name} (${why})…`);
      try {
        await this.dockerCmd(['restart', container]);
        // A restart ends in a start: the engines stopped on purpose meanwhile, so it is stopped again.
        await this.stopIfStopped(container);
        if (name === 'qbittorrent' && this.mayStartOne()) await this.seenAfterRestart();
      } catch (err) {
        if (!this.mayStartOne()) return;
        this.log(`${name} did not come back from its restart (${String(err instanceof Error ? err.message : err).slice(0, 80)}) — starting it`);
        await this.startOne(container).catch(() => {});
      }
    })().finally(() => {
      this.forgetView();
      if (this.restarting === work) this.restarting = null;
    });
    this.restarting = work;
    return work;
  }

  /**
   * The download program found stopped while the engines are ready is started again. Docker brings back an
   * engine that crashed, never one that was stopped (a restart cut between its stop and its start, as on
   * the owner's Mac on Nov 15: the lists waited on it for good). Left alone while the engines are held, not
   * ready or starting, while a restart runs, and when docker did not say what runs (that says nothing).
   * Answers whether it started it.
   */
  async reviveDownloads(): Promise<boolean> {
    const stopped = async () => {
      if (!this.mayStartOne() || this.restarting) return false;
      const { dockerRunning, containers } = await this.viewDocker();
      const q = containers.find((c) => c.service === 'qbittorrent');
      // Asked again after the wait: a hold or a start may have begun meanwhile.
      return dockerRunning && !!q && (q.state === 'exited' || q.state === 'created') && this.mayStartOne() && !this.restarting;
    };
    if (!(await stopped())) return false;
    const work = this.startOne('cineharbor-qbittorrent').then(() => (this.mayStartOne() ? this.seenAfterRestart() : undefined)).finally(() => {
        this.forgetView();
        if (this.restarting === work) this.restarting = null;
    });
    this.restarting = work;
    await work;
    return true;
  }

  /**
   * Starts one engine's container. The engines stopped on purpose while docker was starting it (a hold, a
   * disk that dropped): what was started here is stopped again, so that nothing runs against their will.
   */
  private async startOne(container: string): Promise<void> {
    await this.dockerCmd(['start', container], undefined, 2 * 60_000);
    await this.stopIfStopped(container);
  }

  private async stopIfStopped(container: string): Promise<void> {
    if (this.mayStartOne() || this.running) return; // a start under way brings everything up itself
    this.log(`The engines were stopped meanwhile: stopping ${container.replace('cineharbor-', '')} again`);
    await this.dockerCmd(['stop', container], undefined, 2 * 60_000).catch(() => {});
  }

  /** The rename-back running now, and since when (one at a time: see `restoreDiskNames`). */
  private naming: { work: Promise<{ root: string; name: string }[]>; since: number } | null = null;

  /**
   * Every library disk that is not at its path and is seen under another name ("Media 1") is given its name
   * back: the main one, and the other ones the same way (e.g. after the Mac restarted, or a cable swap) —
   * without their name back the engines would wait for them for ever. Used by the engines' start, and by
   * "Start everything again" and "Connected, start everything", which run while the engines are held.
   * Answers the library disks still seen under another name afterwards (and that name), so the screen can
   * say so. Never throws. Two calls at once share one try; a try that has hung for minutes (a Mac command
   * that never returns) is not joined any more.
   * `wait`: seconds to wait after each rename for the disk to come up under its name. The engines' start has
   * time (10); a request does not (it must answer within seconds, and the disks are tried one after another).
   */
  restoreDiskNames(wait = 10): Promise<{ root: string; name: string }[]> {
    if (this.naming && Date.now() - this.naming.since < 3 * 60_000) return this.naming.work;
    const work = (async () => {
      const still: { root: string; name: string }[] = [];
      for (const { root, extra } of this.libraryRoots()) {
        if (this.mounted(root)) continue;
        const found = await this.restoreDiskName(root, extra, wait).catch(() => null);
        if (found) still.push({ root, name: found.slice('/Volumes/'.length) });
      }
      return still;
    })().catch(() => []);
    const mine = { work, since: Date.now() };
    this.naming = mine;
    void work.finally(() => {
      if (this.naming === mine) this.naming = null;
    });
    return work;
  }

  /**
   * Which library disks that are not at their path are seen under another name right now ("Media 1"), by
   * the very rules of the rename-back (`seenAt`), without renaming anything. For a request whose wait for the
   * rename-back ran out: it says what is there instead of guessing "not connected". Never throws; a disk
   * list that cannot be read answers nothing seen.
   */
  async seenUnderOtherName(): Promise<{ root: string; name: string }[]> {
    try {
      const { listDisks } = await import('../system/disks.ts');
      const mounts = (await listDisks()).map((d) => d.mountPoint);
      const away = this.libraryRoots().filter((r) => !this.mounted(r.root));
      const seen = await Promise.all(away.map(async ({ root, extra }) => ({ root, seen: await this.seenAt(root, extra, mounts).catch(() => null) })));
      return seen.flatMap(({ root, seen: s }) => (s && s.is !== 'other' ? [{ root, name: s.at.slice('/Volumes/'.length) }] : []));
    } catch {
      return [];
    }
  }

  /** The library disks: the main one, then the others. */
  private libraryRoots(): { root: string; extra: boolean }[] {
    const st = this.settings.get();
    return [...(st.libraryRoot ? [{ root: st.libraryRoot, extra: false }] : []), ...(st.libraryDisks ?? []).map((d) => ({ root: d.root, extra: true }))];
  }

  /**
   * Where a library disk that is not at its path is seen under another name ("<name> N"), among `mounts`:
   * `it` (to be renamed back), `unsure` (one of the other library disks whose remembered id cannot be read
   * right now: not renamed, but that is where it is), or `other` (known by its volume id to be another disk).
   */
  private async seenAt(libraryRoot: string, extra: boolean, mounts: string[]): Promise<{ at: string; is: 'it' | 'unsure' | 'other' } | null> {
    const found = this.renameCandidate(libraryRoot, extra, mounts);
    if (!found || !libraryRoot.split('/')[2]) return null;
    const known = extra ? (this.extraDisks()[libraryRoot] ?? null) : this.knownLibraryDisk(libraryRoot);
    if (!known) return { at: found, is: 'it' };
    const uuid = (await this.diskInfo(found)).uuid;
    if (uuid && !sameVolumeId(uuid, known)) return { at: found, is: 'other' };
    // For one of the other library disks its folders alone say little (Movies or TV is enough), so a disk
    // whose id cannot be read right now is not renamed: asked again with the next start.
    if (extra && !uuid) return { at: found, is: 'unsure' };
    return { at: found, is: 'it' };
  }

  /** The mount the rename-back would take for this library disk, among `mounts` (by its folders and its name). */
  private renameCandidate(libraryRoot: string, extra: boolean, mounts: string[]): string | null {
    return renamedLibraryDisk(libraryRoot, mounts, this.knownOthers(extra), extra);
  }

  /** The mounts never taken for a library disk under another name: known to be some other disk. */
  private knownOthers(extra: boolean): string[] {
    // Never a disk known to be something else: a library copy's target ("<name> 2", with the library's
    // folders on it — the engines would start on a half-copied disk), or another library disk.
    const others = [...this.notTheLibrary(), ...(this.settings.get().libraryDisks ?? []).map((d) => d.root.split('/').slice(0, 3).join('/'))];
    // For one of the other library disks, never the main one either (it has the same folders).
    const main = this.settings.get().libraryRoot;
    if (extra && main) others.push(main.split('/').slice(0, 3).join('/'));
    return others;
  }

  /**
   * Where the library disk of one of `roots` (refused by the start) is connected under another name (`at`): a mounted
   * disk whose volume id, as the Mac says it now, is the id on file of that root. Else (`maybe`) a disk under any
   * other name ("<name> 1", or a name given by hand), not a library disk's own place nor a running copy's target, with
   * the library's folders on it, whose id the Mac did not say at this look: it may be the library disk, so nothing may
   * be taken in its place (rule 5). A disk whose id the Mac said, and which is not the one on file, stops nothing. Neither: nothing of the kind is known. Each mounted
   * disk's id is asked at once (30 seconds at most each); never throws. `failed`: the look itself failed (the Mac's list
   * of disks not read, or not within 30 seconds, or read with no disk in it or without the disk of a library root that
   * is mounted at that moment, or anything in the look that throws): nothing is known of where the library disk is, and "could not find
   * out" means "do not" (rule 5): no disk is taken in its place.
   */
  private async lookElsewhere(roots: string[]): Promise<{ at: DiskElsewhere | null; maybe: DiskMaybeElsewhere | null; failed: boolean }> {
    const none = { at: null, maybe: null, failed: false };
    try {
      const st = this.settings.get();
      const homes = this.libraryRoots().map((r) => /^\/Volumes\/[^/]+/.exec(r.root)?.[0]);
      const want = roots.flatMap((root) => {
        const extra = root !== st.libraryRoot;
        const known = extra ? (this.extraDisks()[root] ?? null) : this.knownLibraryDisk(root);
        const home = /^\/Volumes\/[^/]+/.exec(root)?.[0];
        return home ? [{ root, extra, known, home }] : [];
      });
      if (!want.length) return none;
      const disks = await within(this.disksNow(), 30_000).catch(() => null);
      if (!disks) return { ...none, failed: true };
      // An answer with no disk in it, or without the disk of a library root that is mounted at this moment, is not the
      // Mac's list of disks (rule 6): what it does not hold says nothing of where the library disk is.
      const seen = this.libraryRoots().flatMap((r) => (this.mounted(r.root) ? [/^\/Volumes\/[^/]+/.exec(r.root)?.[0]] : []));
      if (!disks.length || seen.some((m) => m && !disks.some((d) => d.mountPoint === m))) return { ...none, failed: true };
      const notIt = this.notTheLibrary();
      // The disks not at a library disk's own place (nor a running copy's target): where it can be under another name.
      const away = disks.filter((d) => d.external && /^\/Volumes\/[^/]+$/.test(d.mountPoint) && !homes.includes(d.mountPoint) && !notIt.includes(d.mountPoint));
      const ids = await Promise.all(away.map((d) => this.diskInfo(d.mountPoint).then((i) => i.uuid, () => null)));
      const mounts = disks.map((d) => d.mountPoint);
      for (const w of want) {
        const at = w.known ? away.find((d, i) => sameVolumeId(ids[i], w.known)) : undefined;
        if (!at) continue;
        // Read after the wait (rule 3): what holds its place now.
        const taken = this.mounted(w.root) || this.mounted(w.home);
        return {
          at: {
            root: w.root,
            mount: at.mountPoint.slice('/Volumes/'.length),
            other: taken ? w.home.slice('/Volumes/'.length) : null,
            // Whether the rename-back takes it once its place is free (it runs only then): the same rule either way.
            renamesBack: this.renameCandidate(w.root, w.extra, mounts) === at.mountPoint,
          },
          maybe: null,
          failed: false,
        };
      }
      // A disk whose id the Mac did not say at this look and which holds the library's folders may be the library disk,
      // whatever its name: a disk renamed by hand, or by a rename-back that failed, bears any name at all.
      for (const w of want) {
        const rest = w.root.slice(w.home.length);
        const silent = away.find((d, i) => !ids[i] && this.holdsLibraryFolders(`${d.mountPoint}${rest}`, w.extra));
        if (silent) return { at: null, maybe: { root: w.root, mount: silent.mountPoint.slice('/Volumes/'.length) }, failed: false };
      }
      return none;
    } catch {
      return { ...none, failed: true };
    }
  }

  /**
   * The library disk came up as "<name> 1" (another disk of the same name was connected): it is renamed
   * back, so Plex, Sonarr, Radarr and qBittorrent find it where they expect it.
   * `extra`: one of the other library disks, under the same rules and never into the main disk's place.
   * `wait`: seconds to wait for it to come up under its name after the rename.
   * Answers the mount point it is still seen at when the rename did not take (null: renamed, not found, or
   * found to be another disk).
   */
  private async restoreDiskName(libraryRoot: string, extra = false, wait = 10): Promise<string | null> {
    const { listDisks } = await import('../system/disks.ts');
    const mounts = (await listDisks().catch(() => [])).map((d) => d.mountPoint);
    const seen = await this.seenAt(libraryRoot, extra, mounts);
    if (!seen) return null;
    const found = seen.at;
    const wanted = libraryRoot.split('/')[2];
    if (seen.is === 'other') {
      this.log(`"${found.slice('/Volumes/'.length)}" has the library's folders but is another disk — not renamed`);
      return null;
    }
    if (seen.is === 'unsure') {
      this.log(`"${found.slice('/Volumes/'.length)}" may be the library disk "${wanted}", but the Mac did not say which disk it is — not renamed for now`);
      return found;
    }
    this.log(`The library disk is connected as "${found.slice('/Volumes/'.length)}" — renaming it back to "${wanted}"`);
    const { execFile } = await import('node:child_process');
    // (A time limit: a Mac command that never returns must not hold every later start.)
    await new Promise<void>((resolve) => execFile('diskutil', ['rename', found, wanted], { timeout: 60_000 }, () => resolve()));
    for (let i = 0; i < wait && !this.mounted(libraryRoot); i++) await new Promise((r) => setTimeout(r, 1000));
    const back = this.mounted(libraryRoot);
    // Its volume already bears that name (only its mount has the number): a rename in Finder would change nothing.
    const at = found.slice('/Volumes/'.length);
    this.log(back ? `The library disk is "${wanted}" again` : `It did not come back to its place — eject "${at}" safely, unplug it and plug it in again; if it comes back as "${at}" again, restart the Mac`);
    return back ? null : found;
  }

  /**
   * Every minute while running: a library disk that disappeared (unplugged, cable) stops the engines at
   * once — otherwise qBittorrent would recreate its folders on the Mac's own disk. So does another disk that
   * took a library disk's path (asked of the Mac only when the mount looks different, or every half hour:
   * not a program started every minute for nothing). They start again by themselves when it is back (see
   * apply's retry).
   */
  async checkDisks(): Promise<void> {
    if (this.phase !== 'ready' || this.running || this.holds().length) return;
    const st = this.settings.get();
    if (!st.libraryRoot) return;
    const missing = [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)].filter((r) => !this.mounted(r));
    if (missing.length) {
      this.log(`Library disk disconnected (${missing.map((r) => r.split('/')[2]).join(', ')}) — stopping the engines until it is back`);
      await this.stop().catch(() => {});
      this.apply(); // fails with library_disk_missing and checks again every minute
      return;
    }
    const other = await this.checkLibraryDisks(st.libraryRoot, (st.libraryDisks ?? []).map((d) => d.root), true);
    // Read again after the wait (rule 3): a start or a hold that began meanwhile has its own disk check.
    if (!other || this.phase !== 'ready' || this.running || this.holds().length) return;
    this.log(
      other.unknown
        ? `The disk at the library's path ("${other.disk.name}") changed and the Mac did not say which disk it is — stopping the engines until it does; they write nothing to it`
        : `Another disk is at the library's path ("${other.disk.name}") — stopping the engines; they write nothing to it`,
    );
    await this.stop().catch(() => {});
    this.apply(); // fails with library_disk_changed (or _unknown) and checks again every minute
  }

  /**
   * Is each library disk the very disk it was? Its volume id is read and compared with the one on file
   * (`stack/library-disk.json`, `stack/extra-disks.json`):
   * - the same: it is, and what was seen is kept (`keepLook`); no id on file for this root: a first start, it is noted;
   * - another id: not that disk — unless it is the target of the library move's handover (its switch or
   *   just after), which is then noted as the library disk;
   * - the Mac did not say: never without the library's folders (nothing is ever made on a disk that cannot be told);
   *   then the last good look decides (`keptLook`, for the id on file): the very volume it saw (`devOf`) is the
   *   disk, another one cannot be told (`unknown`) until the Mac answers. With no look kept (the first start of
   *   this version, a root just added), the disk is taken on its folders unless another mounted disk holds a copy
   *   of a library (the old disk of a move holds exactly those folders: then `unknown`).
   * Answers the first disk that is not its library disk (null: all are). `minute`: the minute check, which
   * asks the Mac only when the mount looks different from the last good look, or every half hour; when the
   * mount looks the same and the Mac does not answer, the identity settled for this device stands and the Mac
   * is asked again the next minute.
   */
  private async checkLibraryDisks(main: string, extra: string[], minute = false): Promise<{ disk: DiskChanged; unknown: boolean } | null> {
    for (const [root, isExtra] of [[main, false], ...extra.map((r) => [r, true] as const)] as const) {
      const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0];
      if (!mount) continue; // not on a disk of its own (the Mac's own disk): nothing to tell apart
      const key = this.devNow(root);
      const last = this.looked.get(root);
      const sameDevice = !!key && last?.key === key;
      if (minute && sameDevice && Date.now() - last!.at < LOOK_AGAIN_MS) continue;
      const known = isExtra ? (this.extraDisks()[root] ?? null) : this.knownLibraryDisk(root);
      const uuid = (await this.diskInfo(mount).catch(() => ({ uuid: null }))).uuid;
      // A look is of one moment (rule 5): when the volume at the path is not the one whose device was read before the
      // Mac was asked, nothing of this look is known to be about the disk there now. That root cannot be told this
      // round: nothing is made on it, the engines are not started (or are stopped), and the next minute asks again.
      const swapped = () => !!key && this.devNow(root) !== key;
      if (swapped()) return this.swappedAt(root, mount);
      // The same device as at the last good look, and no answer: nothing changed; asked again at the next minute
      // (the last look's time is kept, so the half hour has passed).
      if (minute && sameDevice && !uuid && known) continue;
      const verdict = await this.isLibraryDisk(root, isExtra, known, uuid, key);
      // Read again after the wait (rule 3).
      if (swapped()) return this.swappedAt(root, mount);
      if (verdict !== true) {
        this.looked.delete(root);
        const disk = await this.whatIsAt(root, uuid);
        const unknown = verdict !== false;
        this.unnoted = verdict === 'unnoted';
        // Which other disk holds the copy, for the card's "if it is not your library disk" (null: none known).
        this.unnotedCopy = this.unnoted ? (this.copiesMounted()[0]?.split('/')[2] ?? null) : null;
        if (unknown) {
          this.unknownSince ??= Date.now();
          this.unknownCopy = verdict === 'unknown' || verdict === 'unnoted' || this.copiesMounted().length > 0;
          // Not noted: what is at the path, for the owner to say whether it is the library disk.
          this.changed = this.unnoted ? disk : null;
          this.log(
            verdict === 'unnoted'
              ? `"${disk.name}" at the library's path: no id is on file for the library disk, and another disk holds a copy of a library — which one is the library disk is not known, so nothing is noted or made and the engines stay stopped until the owner says it`
              : verdict === 'moved'
              ? `"${disk.name}" at the library's path: the Mac did not say which disk it is, and it is not the volume the last good look saw there — not taken on its folders; nothing is made on it and the engines stay stopped`
              : `"${disk.name}" at the library's path: the Mac did not say which disk it is, and another disk holds a copy of the library — not taken on its folders; nothing is made on it and the engines stay stopped`,
          );
        } else {
          this.unknownSince = null;
          this.changed = disk;
          this.log(`"${disk.name}" at the library's path is not the library disk that was there (${uuid ? 'another volume id' : 'the Mac did not say which disk it is, and the library\'s folders are not on it'}) — nothing is made on it and the engines stay stopped`);
        }
        return { disk, unknown };
      }
      if (uuid) {
        // A look that read the id and found it right, of the very volume whose device was read before the Mac was
        // asked (checked just above): kept here and across restarts of Core.
        if (key) {
          this.looked.set(root, { key, at: Date.now() });
          this.keepLook(root, key, uuid);
        }
      } else if (key) {
        // Taken without the Mac's word: the Mac is asked again at the next round of the minute check.
        this.looked.set(root, { key, at: last?.key === key ? last.at : 0 });
      }
    }
    this.changed = null;
    this.unknownSince = null;
    this.unnoted = false;
    return null;
  }

  /** The disk at a library path changed while the Mac was asked which disk it is: it cannot be told this round. */
  private async swappedAt(root: string, mount: string): Promise<{ disk: DiskChanged; unknown: boolean }> {
    this.looked.delete(root);
    this.unnoted = false;
    const disk = await this.whatIsAt(root, null);
    this.unknownSince ??= Date.now();
    this.unknownCopy = this.copiesMounted().length > 0;
    this.changed = null;
    this.log(`The disk at the library's path ("${mount.split('/')[2]}") changed while the Mac was asked which disk it is — nothing is kept from that look, nothing is made on it and the engines stay stopped; asked again in a minute`);
    return { disk, unknown: true };
  }

  /**
   * The kept look at a library path: the one of this run of Core when there is one (the newest, and true for this
   * run even when the store refused it), else the stored one (null: none, or the store cannot be read).
   */
  private keptLook(root: string): Look | null {
    const mine = this.looksNow.get(root);
    if (mine) return mine;
    try {
      const l = this.state?.get<Record<string, Look>>(LOOKS_KEY)?.[root];
      return l && typeof l.dev === 'string' && l.dev && typeof l.uuid === 'string' && l.uuid ? l : null;
    } catch {
      return null;
    }
  }

  /**
   * Keeps what a look that read the right id saw (`dev` empty: nothing to keep). Written only when something
   * changed or the kept look is over a day old. A write that fails is logged once and changes nothing else.
   */
  private keepLook(root: string, dev: string, uuid: string): void {
    if (!dev) return;
    const mine = this.looksNow.get(root);
    if (!mine || mine.dev !== dev || !sameVolumeId(mine.uuid, uuid)) {
      this.looksNow.set(root, { dev, uuid, at: Date.now() });
      this.lookKeepsAll.set(root, (this.lookKeepsAll.get(root) ?? 0) + 1);
      // Toward State now's mark only the change it is for: the same id, the same mount (its device number), and yet
      // another library folder (its number or birth time). A disk that dropped off and came back has another device
      // number; another disk made the library disk has another id: neither is the identity drifting.
      if (mine && sameVolumeId(mine.uuid, uuid) && devicePart(mine.dev) === devicePart(dev)) {
        const hour = Date.now() - 60 * 60_000;
        this.lookKeeps.set(root, [...(this.lookKeeps.get(root) ?? []).filter((k) => k.at > hour), { at: Date.now(), uuid }]);
      }
    }
    if (!this.state) return;
    try {
      const all = this.state.get<Record<string, Look>>(LOOKS_KEY) ?? {};
      const k = all[root];
      if (k && k.dev === dev && sameVolumeId(k.uuid, uuid) && Date.now() - k.at < LOOK_REWRITE_MS) return;
      this.state.set(LOOKS_KEY, { ...all, [root]: { dev, uuid, at: Date.now() } });
      this.lookUnwritable = false;
    } catch (err) {
      if (!this.lookUnwritable)
        this.log(
          `Could not keep the last good look at the library disk (${String(err instanceof Error ? err.message : err).split('\n')[0]}): until CineHarbor restarts, it goes by the look it made itself; after a restart, a start while the Mac does not answer may wait until the Mac answers`,
        );
      this.lookUnwritable = true;
    }
  }

  /** How many looks were kept per library path since Core started (the report). */
  private lookKeepsAll = new Map<string, number>();

  /** The library disks whose library folder changed under the same device and id more than `LOOK_CHURN` times in an hour. */
  private lookChurn(): { name: string; times: number }[] {
    const hour = Date.now() - 60 * 60_000;
    return [...this.lookKeeps].flatMap(([root, keeps]) => {
      const recent = keeps.filter((k) => k.at > hour);
      const times = Math.max(0, ...[...new Set(recent.map((k) => k.uuid.toUpperCase()))].map((u) => recent.filter((k) => sameVolumeId(k.uuid, u)).length));
      return times > LOOK_CHURN ? [{ name: /^\/Volumes\/([^/]+)/.exec(root)?.[1] ?? root, times }] : [];
    });
  }

  /**
   * For the report, per library disk: the parts of `devOf` now (null: no library folder, or no disk), the kept look
   * (this run's, else the stored one), and how many looks were kept since Core started. So the owner's reports show
   * whether the parts hold still on his disks.
   */
  lookReport(): { root: string; now: { dev: number; ino: number; birthtimeMs: number } | null; kept: Look | null; keptTimes: number }[] {
    return this.libraryRoots().map(({ root }) => {
      let now: { dev: number; ino: number; birthtimeMs: number } | null = null;
      try {
        now = this.devParts(root);
      } catch {
        /* no library folder, or no disk: nothing tells it apart */
      }
      return { root, now, kept: this.keptLook(root), keptTimes: this.lookKeepsAll.get(root) ?? 0 };
    });
  }

  /** `devOf`, or '' when it cannot say (no mount, no library folder). */
  private devNow(root: string): string {
    try {
      return this.devOf(root);
    } catch {
      return '';
    }
  }

  /** Notes an id from the start's own check; a file that cannot be written does not stop the start (noted next time). */
  private async note(work: Promise<void>): Promise<void> {
    await work.catch((err) => this.log(`Could not note which disk is the library disk (${String(err instanceof Error ? err.message : err).split('\n')[0]}): it will be noted at the next start`));
  }

  /**
   * `unknown`: cannot be told from a copy of a library; `moved`: not the volume the last good look saw; `unnoted`: no id
   * on file for the main library disk, and a copy of a library is mounted on another disk: which of them is the library
   * disk is not known, so the one at the path is not noted (the owner says it, `adoptDisk`).
   */
  private async isLibraryDisk(root: string, extra: boolean, known: string | null, uuid: string | null, key: string): Promise<boolean | 'unknown' | 'moved' | 'unnoted'> {
    const move = this.moveRecord();
    const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0];
    // The library move's handover: its target took the library's name in the switch (rule 5: by its id).
    const handover = !!uuid && !extra && !!move && ['switching', 'done'].includes(move.phase ?? '') && sameVolumeId(move.targetUuid, uuid) && move.source === mount;
    if (!known) {
      // A first sighting of the main disk while the library's folders are also on another mounted disk (the id file
      // missing, unreadable, or filed under another root): the disk at the path may be the old one (rule 5).
      if (!extra && !handover && this.copiesMounted().length) return 'unnoted';
      // A first start with this root: it is the library disk (as before), and noted.
      if (uuid) await this.note(extra ? this.rememberExtraDisk(root, uuid) : this.rememberLibraryDisk(root, uuid));
      return true;
    }
    if (uuid) {
      if (sameVolumeId(uuid, known)) return true;
      if (handover) {
        this.log(`The library disk is now the new disk of the library move (volume id ${uuid})`);
        await this.note(this.rememberLibraryDisk(root, uuid, true));
        return true;
      }
      return false;
    }
    // The Mac did not say: the library's own folders must be there already.
    if (!this.holdsLibraryFolders(root, extra)) return false;
    // The last good look of the disk on file decides: the very volume it saw, or not taken (could not find out
    // means do not). A look of another id (a disk replaced since) says nothing of this one.
    const kept = this.keptLook(root);
    if (kept && sameVolumeId(kept.uuid, known)) return key && kept.dev === key ? true : 'moved';
    // No look kept: no copy of a library elsewhere that the disk could be.
    return this.copiesMounted().length ? 'unknown' : true;
  }

  /** The library's folders are on the disk: the downloads folder and Movies (main), Movies or TV (another one). */
  private holdsLibraryFolders(root: string, extra: boolean): boolean {
    const has = (sub: string) => fs.existsSync(path.join(root, sub));
    return extra ? has(LIBRARY.movies) || has(LIBRARY.tv) : has(LIBRARY.downloads) && has(LIBRARY.movies);
  }

  /** What is at a library disk's path, for the owner to tell (never throws). */
  private async whatIsAt(root: string, uuid: string | null): Promise<DiskChanged> {
    const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? root;
    const d = (await this.disksNow().catch(() => [] as Disk[])).find((x) => x.mountPoint === mount);
    const extra = (this.settings.get().libraryDisks ?? []).some((x) => x.root === root);
    return { root, name: mount.split('/')[2] ?? mount, uuid, sizeBytes: d?.sizeBytes ?? null, usedBytes: d?.usedBytes ?? null, holdsLibrary: this.holdsLibraryFolders(root, extra) };
  }

  /**
   * The owner's "this is the library disk now", for a library disk replaced on purpose under the same name:
   * only for the disk the screen showed (`uuid`), read again now. It is noted, and the engines start. Refused
   * (`held`) while any hold keeps the engines stopped: then "the engines are starting" would not be true; and
   * (`library_disk_elsewhere`) while the library disk on file is connected under another name.
   */
  async adoptDisk(root: string, uuid: string): Promise<void> {
    const st = this.settings.get();
    const extra = (st.libraryDisks ?? []).some((d) => d.root === root);
    if (root !== st.libraryRoot && !extra) throw new Error('disk_not_found');
    const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0];
    if (!mount || !uuid || !this.mounted(root)) throw new Error('disk_not_found');
    // Held stopped (Stop everything, a disk disconnected on purpose, a library switch…): the engines would not
    // start, and the id on file must not change under whoever holds them. Asked again after the wait (rule 3).
    if (this.holds().length) throw new Error('held');
    const before = this.devNow(root);
    const now = (await this.diskInfo(mount).catch(() => ({ uuid: null }))).uuid;
    if (!now || !sameVolumeId(now, uuid)) throw new Error('not_that_disk');
    // The library disk itself is connected under another name (its place is taken): the disk on file is here, and
    // taking the other one would run the engines on it, the library disk forgotten. It comes back once the other
    // disk is ejected. A disk that may be it, its id not said by the Mac: not known, so not done (rule 5).
    const look = await this.lookElsewhere([root]);
    // Where the library disk is could not be found out at all: not done (rule 5).
    if (look.failed) throw new Error('library_disk_look_failed');
    if (look.at) throw new Error('library_disk_elsewhere');
    if (look.maybe) throw new Error(`library_disk_maybe_elsewhere: ${look.maybe.mount}`);
    if (this.holds().length) throw new Error('held');
    await (extra ? this.rememberExtraDisk(root, now, true) : this.rememberLibraryDisk(root, now, true));
    // A look of one moment: kept only when the volume there is the one whose device was read before the Mac was asked.
    if (before && this.devNow(root) === before) this.keepLook(root, before, now);
    this.log(`The owner made "${mount.split('/')[2]}" (volume id ${now}) the library disk — starting the engines`);
    this.changed = null;
    this.unnoted = false;
    this.apply();
  }

  /** The volume ids on file for the library disks (which disks are the library's, whether mounted or not). */
  rememberedDisks(): { root: string; uuid: string; extra: boolean }[] {
    const st = this.settings.get();
    const main = st.libraryRoot;
    const m = main ? this.knownLibraryDisk(main) : null;
    const extra = this.extraDisks();
    return [...(main && m ? [{ root: main, uuid: m, extra: false }] : []), ...(st.libraryDisks ?? []).flatMap((d) => (extra[d.root] ? [{ root: d.root, uuid: extra[d.root], extra: true }] : []))];
  }

  /**
   * Stops the engines. The remote-access tunnel keeps running: it touches no disk, and with it stopped
   * the owner, when away, could not reach CineHarbor to start everything again (see `stoppable`).
   */
  async stop(): Promise<void> {
    this.forgetView();
    // Said before docker is asked: the phase is still 'ready' while the containers go down, and the revive
    // round must not take an engine that is being stopped for one that fell.
    this.stopping++;
    try {
      await this.stopContainers();
    } finally {
      this.stopping--;
      // A view begun while the containers went down is not the picture after it (also when the stop failed).
      this.forgetView();
    }
    this.phase = 'idle';
  }

  /** Stops under way (see `stop`). */
  private stopping = 0;

  private async stopContainers(): Promise<void> {
    if (fs.existsSync(COMPOSE_FILE)) {
      let services: string[] = [];
      try {
        services = Object.keys((JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8')) as { services?: Record<string, unknown> }).services ?? {});
      } catch {
        /* unreadable: stop everything */
      }
      // Read before the stop: a start asked while it ran (another tap, the disk's retry) leaves no mark.
      const seq = stopSeq();
      await docker(['compose', '-f', COMPOSE_FILE, 'stop', ...stoppable(services)]);
      // Known stopped from here until a start is asked (docker.ts takes it back).
      noteStoppedByCore(seq);
    }
  }

  /** Public IP seen from inside the VPN container (or the host's when there is no VPN). */
  /** Tells qBittorrent the VPN's forwarded port (it may have started after gluetun announced it). */
  async syncForwardedPort(): Promise<void> {
    for (let i = 0; i < 12; i++) {
      const port = await this.forwardedPort();
      if (port) {
        const q = this.engines().qbit;
        const prefs = await q.preferences().catch(() => null);
        if (prefs && prefs.listen_port !== port) {
          await q.setPreferences({ listen_port: port, random_port: false, upnp: false }).catch(() => {});
          this.log(`Open port ${port} set in qBittorrent`);
        }
        return;
      }
      if (!PORT_FORWARDING_PROVIDERS.has(this.settings.get().vpn.otherProvider ?? '') || this.settings.get().vpn.provider !== 'other') return;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  /**
   * The VPN's open port, read from its container's file: a number, null when it was read and there is none, or
   * undefined when the read itself failed (a slow or busy docker): rule 6, a failed answer says nothing. A port read
   * in the last ten minutes stands in for a failed read, so a busy minute neither warns "no open port" on Home nor
   * hides a port that is there (the owner, Nov 18: the warning showed while qBittorrent listened on the port).
   * Read with `docker cp`, not `docker exec … cat`: no program is started inside the container (stack/execcount.ts).
   */
  async forwardedPort(): Promise<number | null | undefined> {
    let failed = false;
    const out = await this.gluetunFile('/tmp/gluetun/forwarded_port').catch(() => {
      failed = true;
      return '';
    });
    if (failed) return this.lastPort && this.now() - this.lastPort.at < 10 * 60_000 ? this.lastPort.port : undefined;
    const port = Number(out.trim().split(/\s+/)[0]);
    const read = Number.isInteger(port) && port > 1024 ? port : null;
    this.lastPort = { at: this.now(), port: read };
    return read;
  }
  private lastPort: { at: number; port: number | null } | null = null;

  /** A file of the VPN's container, copied out by docker (20 s at most, rule 7). Tests replace it. */
  private gluetunFile = (file: string) => readContainerFile('cineharbor-gluetun', file, 20_000);
  /** The clock of the VPN's caches (tests move it). */
  now: () => number = Date.now;

  /**
   * The VPN's exit address as gluetun itself wrote it (`/tmp/gluetun/ip`, after every connection): undefined when it
   * could not be read or holds no address (an older gluetun, a busy docker), which says nothing (rule 6).
   */
  private async addressInFile(): Promise<string | undefined> {
    const text = (await this.gluetunFile('/tmp/gluetun/ip').catch(() => '')).trim();
    if (!text) return undefined;
    let word = text.split(/\s+/)[0];
    if (text.startsWith('{')) {
      try {
        const j = JSON.parse(text) as { public_ip?: string; ip?: string };
        word = j.public_ip ?? j.ip ?? '';
      } catch {
        return undefined;
      }
    }
    return isIP(word) ? word : undefined;
  }

  /** The last address lookup from inside, its country, and when it was made. */
  private lastVpnInfo: { at: number; ip: string; country: string } | null = null;
  /** The last double check of a container that is unwell (at most one a minute): its answer, and when. */
  private lastDownCheck: { at: number; info: { ip: string; country: string } | null } | null = null;

  /**
   * Whether the VPN tunnel works, and its exit IP/country. Asking an IP service from inside the
   * tunnel can fail on its own (rate limits on shared VPN IPs), so several services are tried, the
   * answer is kept, and gluetun's own health check decides "connected" when no service answers — a
   * failed lookup is not a down VPN. The address gluetun wrote in its file is read at every look without
   * starting anything inside the container; the lookup from inside (for the country) runs only when that
   * address changed (and every six hours), or every ten minutes when the file cannot be read.
   */
  async vpnStatus(): Promise<{ enabled: boolean; connected: boolean; ip?: string; country?: string; hostVpn: boolean; forwardedPort?: number | null | undefined; notKnown?: true }> {
    // Callers at the same moment (the badge on every page, Settings, Home's health, the watchdog) share one look:
    // each was its own three programs. Only the look that is out is shared, never an answer that ended (the VPN's
    // line is never shown from before, 1.16b I5).
    if (this.vpnLook) return this.vpnLook;
    const p = this.lookAtVpn().finally(() => {
      if (this.vpnLook === p) this.vpnLook = null;
    });
    this.vpnLook = p;
    return p;
  }
  private vpnLook: ReturnType<StackManager['lookAtVpn']> | null = null;

  private async lookAtVpn(): Promise<{ enabled: boolean; connected: boolean; ip?: string; country?: string; hostVpn: boolean; forwardedPort?: number | null | undefined; notKnown?: true }> {
    const { vpn } = this.settings.get();
    const enabled = vpn.provider === 'nordvpn' || vpn.provider === 'other';
    if (!enabled) return { enabled, connected: false, hostVpn: await hostVpnActive() };
    // The Mac's own VPN, the container's health, its forwarded port and its address do not depend on each other: asked
    // side by side (one after another they were programs' time on a busy host, Nov 19). Each docker question has 20 s.
    const [hostVpn, health, port, inFile] = await Promise.all([
      hostVpnActive(),
      docker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', 'cineharbor-gluetun'], undefined, 20_000)
        .catch(() => '')
        .then((x) => x.trim()),
      this.forwardedPort(),
      this.addressInFile(),
    ]);
    // Docker did not answer about the container: that says nothing about the VPN (rule 6), never "down".
    if (!health) return { enabled, connected: false, hostVpn, notKnown: true };
    if (health === 'exited' || health === 'unhealthy') {
      // Double-check with a lookup before calling it down (health can lag a few seconds). At most once a minute: the
      // badge on every open page asks every 30 seconds, and each lookup is up to three programs inside the container.
      const last = this.lastDownCheck;
      let info: { ip: string; country: string } | null;
      if (last && this.now() - last.at < 60_000) info = last.info;
      else {
        info = await this.exitInfo().catch(() => null);
        this.lastDownCheck = { at: this.now(), info };
      }
      if (info) return { enabled, connected: true, ...info, hostVpn, forwardedPort: port };
      // No address from inside, but the download program moves data: it reaches the internet only through the VPN, so
      // the VPN is up (1 December 2026: "VPN disconnected — downloads stopped" beside 15 MB/s).
      const moving = await this.engines()
        .qbit.transferInfo(8_000)
        .then((t) => t.dl_info_speed + t.up_info_speed > 0, () => null);
      const { vpnVerdict } = await import('./vpnverdict.ts');
      return vpnVerdict({ health, exit: false, downloading: moving }) === 'up' ? { enabled, connected: true, hostVpn, forwardedPort: port } : { enabled, connected: false, hostVpn };
    }
    this.lastDownCheck = null;
    const last = this.lastVpnInfo;
    // The file names the address the lookup last found: its country still holds, nothing asked inside. Still asked
    // every six hours, so a file gluetun stopped writing cannot hold an old address for ever.
    const confirmed = inFile && last && last.ip === inFile && this.now() - last.at < 6 * 3_600_000 ? last : null;
    const fresh = !inFile && last && this.now() - last.at < 10 * 60_000 ? last : null;
    const info = confirmed ?? fresh ?? (await this.exitInfo().catch(() => null));
    // A lookup that failed while the file names an address: the address is known, its country is not.
    const ip = info?.ip ?? inFile;
    return { enabled, connected: true, ip, country: info ? info.country : undefined, hostVpn, forwardedPort: port };
  }

  /** Exit IP and country as seen from inside the tunnel (first service that answers). */
  private async exitInfo(): Promise<{ ip: string; country: string }> {
    const services: [string, (j: Record<string, string>) => { ip?: string; country?: string }][] = [
      ['https://ipinfo.io/json', (j) => ({ ip: j.ip, country: j.country })],
      ['https://ipapi.co/json/', (j) => ({ ip: j.ip, country: j.country_code })],
      ['https://ifconfig.co/json', (j) => ({ ip: j.ip, country: j.country_iso })],
    ];
    for (const [url, pick] of services) {
      try {
        const out = await docker(['exec', 'cineharbor-gluetun', 'wget', '-qO-', '-T', '8', url], undefined, 20_000);
        const v = pick(JSON.parse(out) as Record<string, string>);
        if (v.ip) {
          this.lastVpnInfo = { at: this.now(), ip: v.ip, country: v.country ?? '' };
          return this.lastVpnInfo;
        }
      } catch {
        /* next service */
      }
    }
    throw new Error('no_ip_service');
  }

}


/**
 * The services a stop names: all of them except the remote-access tunnel. An empty list means "all" to
 * docker compose — used when there is no tunnel, so nothing changes there.
 */
export function stoppable(services: string[]): string[] {
  return services.includes('cloudflared') ? services.filter((s) => s !== 'cloudflared') : [];
}

/** The VPN container is there and is not up and well. (Not listed: nothing is known, so no.) */
export function vpnContainerDown(containers: ContainerState[]): boolean {
  const v = containers.find((c) => c.service === 'gluetun');
  return !!v && (v.state !== 'running' || v.health !== 'healthy');
}

/** What docker listed of the engines, in a few words: how many run, and each one that does not (or is not well). */
export function enginesSaid(containers: ContainerState[] | null): string {
  if (!containers) return 'docker did not list the engines';
  if (!containers.length) return 'no engine is there yet';
  const off = containers.filter((c) => c.state !== 'running' || (c.health && c.health !== 'healthy'));
  if (!off.length) return `all ${containers.length} engines running`;
  return `${containers.length - off.length} of ${containers.length} engines running; ${off.map((c) => `${c.service} ${c.state}${c.state === 'running' && c.health ? ` (${c.health})` : ''}`).join(', ')}`;
}

/** A docker failure without the command in front of it (the command holds the Mac's paths): docker's own last words. */
export function failureWords(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return (/ failed \(\d+\): ([\s\S]*)$/.exec(m)?.[1] ?? m.replace(/^docker .*? (timed out)/, '$1')).replace(/\s+/g, ' ').trim().slice(0, 240) || 'no reason given';
}

/** The mount's device number in what tells a volume apart (`devOf`: "<device>/<folder number>:<folder birth time>"). */
const devicePart = (dev: string) => dev.split('/')[0];

/** The engines' start waits for a library disk and is tried every minute (see `apply`). */
const DISK_WAIT = /^library_disk_(missing|changed|unknown)/;

/**
 * The failures of a start that last until the owner mends them: trying again by itself cannot help, and each has its
 * own words on the screen that say what to do. The whole list, by what the start can throw today:
 * no library chosen yet; a VPN chosen with no key stored; the VPN itself did not connect (the check of its log after
 * a failed start: a key or an account it refuses); a library disk away, replaced or not told apart (that one has its
 * own check every minute); no docker on the Mac; not a Mac; Docker Desktop still waiting to be installed by hand
 * (stack/hosts.ts); a Mac still on OrbStack whose app is gone, waiting for its move to Docker Desktop (`host_moving`:
 * the move starts the engines itself). Engines held on purpose (Stop everything, a disk switch, a library move) never
 * come here: `apply` refuses to start them before anything is tried.
 */
export const LASTING_START_ERRORS = [/^library_not_set$/, /^vpn_missing_key$/, /^vpn_connect_failed$/, /^library_disk_(missing|changed|unknown)\b/, /^docker_not_found$/, /^host_requires_macos$/, /^host_install_timeout$/, /^host_moving$/];

/**
 * Whether a failed start is tried again by itself two minutes later (three times at most): yes, whatever failed,
 * unless it is one of the lasting ones. The owner is often away, and on Nov 16 it was this try that brought the
 * engines back after docker could not stop a container. Until then every failure was tried again only by accident
 * (the command repeated in the error holds "--wait-timeout", which was read as a timeout); now it is on purpose. A
 * missing image with the Mac offline, docker slow to come up, an engine that refused a setting: all tried.
 */
export function startWorthTryingAgain(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return !LASTING_START_ERRORS.some((r) => r.test(m));
}

/** An engine not ready yet or too busy (worth waiting for and asking again), rather than something really wrong. */
export function transientEngineError(err: unknown): boolean {
  const all = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  // A failed docker command repeats the command before its own words, and the start's command holds
  // "--wait-timeout": read as a timeout, it made every failed start "worth trying again". Only docker's own words count.
  const m = / failed \(\d+\): ([\s\S]*)$/.exec(all)?.[1] ?? all;
  return /timeout|timed out|aborted|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed|database is locked|HTTP 50[234]/i.test(m);
}

/** `work`, or a rejection when it takes longer than `ms` (the work itself is not stopped). */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    t.unref?.();
    work.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
