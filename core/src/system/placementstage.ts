/**
 * The disk placement stages (docs 6.25; the plan's R1, stage (a): proofs on one extra hard disk). One stored record says
 * which stage runs (`placement.stage`, written once when a version that ships the stage first starts, read back); the
 * lead's kill switch (`PATCH /api/settings { "diskDownloads": false }`) stops every step of it. Each step that would
 * disturb a viewing (a restart of the engines) saves its phase first and runs only through the saved wait for no
 * viewing (`system/nowatch.ts`), under the same locks as every start of the engines (`libraryLocked`).
 *
 * Stage (a)'s steps, in order: the long-form binds (here), then the later slices' steps.
 */
import type { StateStore } from '../discovery/candidates.ts';
import { isLibraryTarget } from '../stack/compose.ts';
import {
  FS_KINDS,
  fsKindOf,
  LINK_STEP,
  LINK_WAIT,
  LINKS_KEY,
  linkLine,
  PROBE_KEY,
  PROBE_PREVIOUS_KEY,
  PROBE_STEP,
  PROBE_WAIT,
  probeAllowedNames,
  probeLines,
  probePassedFor,
  probePreviousLines,
  probeRefusedWords,
  type DiskImageProbe,
  type LinkProbe,
  type LinkRecords,
  type ProbeRecord,
} from './placementproof.ts';
import { prefsBroken, prefsWords, type PrefsOutcome } from '../engines/qbitprefs.ts';
import { diskProvisionBroken, type DiskProvisionOutcome } from '../engines/diskdownloads.ts';
import type { LibraryDisk } from '../settings.ts';
import { listTellsNothing, type QuietRow } from './quietall.ts';
import { duty as seedDuty } from '../sites/index.ts';
import { dutyOnDisk, torrentOnDisk } from '../engines/diskdownloads.ts';
import type { SeedMemory } from '../sites/site.ts';
import { diskLabel } from './playstarts.ts';
import { CANARY_KEY, CANARY_WAIT_KEY, canaryBroken, canaryWords, importLine, plexLine, routingLine, type Canary, type CanaryRecord, type CanaryWait } from './canary.ts';
import { DAY_MS, STAGE_CLOCK } from './stageclock.ts';
import { SEEN_KEY, seenBroken, seenSinceStart, seenWords, type SeenRecord } from '../stack/diskseen.ts';
import { HOST_SILENT_KEY, lastSilentAt } from './hostsilent.ts';
import { REPOINT_KEY, repointWords, type RepointRecord } from './repoint.ts';
import { TAG_REPAIR_KEY, tagRepairBroken, tagRepairWords, type TagRepairRecord } from './tagrepair.ts';
import { diskGate, nextGate, STAGE_C_KEY, STAGE_C_STEP, STAGE_C_WAIT, stageCBroken, stageCCurrent, stageCDiskWords, type GateRows, type StageCDisk, type StageCRecord } from './stagec.ts';
import { PLACE_LOG_KEY } from './placement.ts';

/** The last start's set-up of each disk's downloads (engines/diskdownloads.ts), and the disks qBittorrent mounts. */
export const DISKS_KEY = 'placement.diskSetup';
export const MOUNTS_KEY = 'placement.qbitMounts';
/** Turning one disk's downloads on (stage (a): the first hard disk, its clients parked for the link proof). */
export const ENABLE_KEY = 'placement.enable';
export const ENABLE_WAIT = 'placement:enable';
export const ENABLE_STEP = 'placement-enable';
export type EnableRecord = { slug: string; phase: 'waiting for no viewing' | 'applying' | 'done' | 'failed'; since: number; why?: string; fs?: string };
/** A draining disk with nothing left on it, turned off (its mount removed: one restart of the download program). */
export const OFF_KEY = 'placement.off';
export const OFF_STEP = 'placement-off';
export const offWait = (slug: string) => `placement:off:${slug}`;
export type OffRecord = Record<string, { phase: 'waiting for no viewing' | 'applying'; since: number }>;

/** What the last start of the engines read back of qBittorrent's settings that keep data in place (engines/qbitprefs.ts). */
export const PREFS_KEY = 'placement.qbitPrefs';

export const STAGE_KEY = 'placement.stage';
export type Stage = 'a' | 'b' | 'c';
export type StageRecord = { stage: Stage; since: number; by: 'upgrade' | 'lead' | 'proofs' };
/**
 * Stage (b) turned on (docs 6.25, the plan's B10): only once stage (a) is proven (`placement.clean.provenAt`; Main's
 * play-start baseline is not waited for since Nov 27). The step unparks the disk's clients (both open), writes stage (b), and turns a
 * "main" never tapped into "Automatic" once; then one set-up of the engines (no container made again).
 */
export const STAGE_B_KEY = 'placement.stageB';
export const STAGE_B_WAIT = 'placement:stage-b';
export const STAGE_B_STEP = 'placement-stage-b';
export type StageBRecord = { slug: string; phase: 'waiting for no viewing' | 'applying' | 'done' | 'failed'; since: number; why?: string; tries?: number };
/**
 * A disk whose imports should be links (notify/importlinks.ts `takesDownloads`): stage (b) on (`open`), its downloads on
 * and both clients open. Else a copy onto it is "downloads off on the title's disk", a named cause.
 */
export function diskTakesDownloadsNow(d: Pick<LibraryDisk, 'downloads' | 'parked'> | null | undefined, open: boolean): boolean {
  return open && !!d && d.downloads === 'on' && !d.parked;
}

/**
 * When a disk began to take downloads: its stage (b) turn-on done (`since`), or its stage (c) one (`joinedAt`, both
 * clients read back open). Null: not turned on, or not done yet. A download grabbed before it was saved elsewhere and
 * its import is a copy with a named cause (notify/importlinks.ts).
 */
export function diskTookDownloadsAt(slug: string, get: <T>(k: string) => T | null): number | null {
  const b = get<StageBRecord>(STAGE_B_KEY);
  if (b?.slug === slug && b.phase === 'done') return b.since;
  const c = get<StageCRecord>(STAGE_C_KEY)?.[slug];
  return c?.phase === 'done' ? (c.joinedAt ?? c.since) : null;
}

/** A turn-on whose clients did not open is tried again a day later, three times in all; then the lead decides. */
export const STAGE_B_TRIES = 3;

/**
 * A disk takes its titles' downloads now (a hand pick lands there, the site's hand pick): stage (b) is on (`open`:
 * the stage stored, the kill switch off) and its turn-on is done, the disk's downloads on or closed, its clients open.
 */
export function diskTakesTitlesNow(d: Pick<LibraryDisk, 'downloads' | 'parked'> | null | undefined, stageB: StageBRecord | null, open: boolean): boolean {
  return open && stageB?.phase === 'done' && !!d && (d.downloads === 'on' || d.downloads === 'closed') && !d.parked;
}
/** The stage a version turns on when it first starts (written once; a stage already stored is kept). */
export const SHIPPED_STAGE: Stage = 'a';

export const BINDS_KEY = 'placement.binds';
export const BINDS_WAIT = 'placement:binds';
export const BINDS_STEP = 'placement-binds';
export type BindsPhase = 'waiting for no viewing' | 'applying' | 'checking' | 'done' | 'failed';
/**
 * `readyAt`: after a start that failed with the long form, when the engines were first seen ready again (that start
 * wrote the short form, and docker took it): the short form is in place.
 */
export type BindsRecord = { phase: BindsPhase; since: number; why?: string; checkedAt?: number; tries?: number; readyAt?: number };
/**
 * A failed binds' apply is asked again no sooner than this after its failure (the same half hour as after a silent
 * stretch: a start that failed for another cause is not made again at once), at most `BINDS_TRIES` times in all (then
 * the lead decides).
 */
export const BINDS_RETRY_MS = STAGE_CLOCK.bindsAfterSilentMinutes * 60_000;
export const BINDS_TRIES = STAGE_CLOCK.bindsTries;
/** The engines that bind the library (their long form is checked one by one). */
export const LIBRARY_SERVICES = ['qbittorrent', 'sonarr', 'radarr', 'bazarr'] as const;
/** A step's apply or check left over (cut by a restart, docker silent) is marked after this long. */
export const BINDS_LATE_MS = 2 * 3_600_000;
/**
 * The long form is applied only after this long with no silent stretch of the engines' host (Nov 27: the apply made
 * the engines again all at once, the host then stopped answering for 17 minutes, and no torrent was shared meanwhile).
 * It was a day; the owner opened it the same day: the start one engine at a time, the download program last, is the
 * guard now, and half an hour only lets a host just back settle before it is asked to make an engine again.
 */
export const BINDS_QUIET_MS = STAGE_CLOCK.bindsAfterSilentMinutes * 60_000;
/**
 * The order the apply makes the engines again in, one at a time (`StackManager.apply`'s `oneByOne`): the download
 * program, the one that shares, last, so a host that stalls on one of the others ends the apply before it is touched.
 */
export const BINDS_ONE_BY_ONE = ['bazarr', 'sonarr', 'radarr', 'qbittorrent'] as const;
/** The words a start that failed with the long form leaves in the record (`bindsStartFailed`). */
const START_FAILED = 'the engines did not start with the long form';

type Get = <T>(key: string) => T | null;
type Settings = { diskDownloads?: boolean; libraryDisks?: Pick<LibraryDisk, 'slug' | 'root' | 'downloads' | 'parked'>[] };

/**
 * Why the stage may not restart the engines now: the library's own locks (a library move, Stop everything, a disk
 * disconnected on purpose), a move between disks, or what holds an update (`updateBusy`: an Organize apply, a disk
 * being erased, the self-test) — the same lock the self-updater waits for. Null: it may.
 */
export function stageLocked(o: { library: string | null; moves: boolean; updateBusy: string | null }): string | null {
  return o.library ?? (o.moves ? 'move_running' : null) ?? o.updateBusy;
}

/** The stage that runs now, or null: none stored, or the lead's kill switch is on. */
export function stageOn(get: Get, settings: Settings): Stage | null {
  if (settings.diskDownloads === false) return null;
  return get<StageRecord>(STAGE_KEY)?.stage ?? null;
}

/**
 * Whether the engines' start writes the long form: from the moment its apply was saved, for good (a way back to the
 * short form would be one more restart, and the long form is the safe one). The kill switch does not change it.
 */
export function longBindsWanted(get: Get): boolean {
  const p = get<BindsRecord>(BINDS_KEY)?.phase;
  // A failed apply (the check said otherwise, or a start refused the long form) goes back to the short form.
  return p === 'applying' || p === 'checking' || p === 'done';
}

/**
 * A start that wrote the long form failed (`StackManager.longBindsFailed`): the apply is marked failed, so the
 * next start (the manager's own retry) writes the short form and the engines run. Whatever the kill switch says.
 */
export function bindsStartFailed(state: Pick<StateStore, 'get' | 'set'>, why: string, now = Date.now(), offline = false): 'counted' | 'offline' | 'none' {
  const b = state.get<BindsRecord>(BINDS_KEY);
  if (!b || !['applying', 'checking', 'done'].includes(b.phase)) return 'none';
  // The VPN could not connect while the Mac itself had no internet (4 Dec 2026, the first minute after a restart of
  // the Mac): the binds are not the cause. Nothing is marked; the next start writes the long form again.
  if (offline && /^vpn_connect_failed\b/.test(why)) return 'offline';
  // Every other failure uses up one of the three tries, whatever its cause (Nov 27: a start that ended in the VPN's
  // words, the internet there, still left nothing shared for 17 minutes): three tries in all, then the lead decides.
  const tries = b.tries ?? 1;
  state.set(BINDS_KEY, { phase: 'failed', since: now, why: `${START_FAILED} (${why})`, tries } satisfies BindsRecord);
  return 'counted';
}

/** Until when the engines' host is not quiet enough for the apply (30 minutes after its last silent stretch); null: it is. */
export function hostQuietFrom(get: Get, now: number): number | null {
  const last = lastSilentAt(get(HOST_SILENT_KEY), now);
  return last != null && now - last < BINDS_QUIET_MS ? last + BINDS_QUIET_MS : null;
}

/** A failed start with the long form, and the engines ready again since with the short form. */
const shortBack = (b: BindsRecord) => b.phase === 'failed' && !!b.why?.startsWith(START_FAILED) && b.readyAt != null;
/** When a failed apply is tried again at the earliest (null: no try left). */
function nextTry(get: Get, b: BindsRecord, now: number): number | null {
  if ((b.tries ?? 1) >= BINDS_TRIES) return null;
  return Math.max(b.since + BINDS_RETRY_MS, hostQuietFrom(get, now) ?? 0);
}

/** What `docker inspect` says of one container's library binds: in the long form (Mounts) or the short (Binds). */
export function bindsOf(hostConfig: unknown): { mounts: string[]; binds: string[] } {
  const h = (hostConfig ?? {}) as { Binds?: unknown; Mounts?: unknown };
  const binds = (Array.isArray(h.Binds) ? h.Binds : []).map(String).map((b) => b.split(':')[1] ?? '').filter(isLibraryTarget);
  const mounts = (Array.isArray(h.Mounts) ? h.Mounts : [])
    .filter((m): m is { Type?: string; Target?: string } => !!m && typeof m === 'object')
    .filter((m) => m.Type === 'bind' && isLibraryTarget(String(m.Target ?? '')))
    .map((m) => String(m.Target));
  return { mounts, binds };
}

export interface StageDeps {
  state: Pick<StateStore, 'get' | 'set'>;
  settings: () => Settings;
  waits: { waitNoViewing: (key: string, step: string) => unknown; register: (step: string, fn: () => Promise<unknown>) => void } | null;
  stack: { applyAndWait: (o?: { oneByOne?: readonly string[] }) => Promise<void>; status: () => Promise<{ phase: string }>; holds: () => string[] };
  /** Why the library's engines may not be (re)started now (`libraryLocked`, routes/api.ts), null: they may. */
  locked: () => string | null;
  docker: (args: string[]) => Promise<string>;
  log: (m: string) => void;
  now?: () => number;
  /** The disk-image probe (system/placementproof.ts); not given: the stage stops after the binds. */
  probe?: DiskImageProbe;
  /** The library disks as stored (settings), and a change of one entry. */
  disks?: { list: () => LibraryDisk[]; save: (slug: string, patch: Partial<LibraryDisk>) => void };
  /**
   * The disk stage (a) turns on: the first hard disk by the library disks' order, mounted, its downloads off, among
   * those `allowed` (its file system passed the disk-image probe).
   */
  pickDisk?: (allowed: (slug: string) => boolean) => { slug: string; why: string } | null;
  /** A library disk's file system as the Mac says it now (`hfs`, `apfs`, …); null: not known (not mounted, no answer). */
  fsOf?: (slug: string) => Promise<string | null>;
  /** qBittorrent's list, really read (null: no answer), and the seeding guard's memory (an empty list may tell nothing). */
  torrents?: () => Promise<{ state?: string; category?: string; save_path?: string }[] | null>;
  seedMemory?: () => SeedMemory | null;
  /** The link probe (system/placementproof.ts), Main first; not given: the stage stops once its disk is on. */
  links?: Pick<LinkProbe, 'ask' | 'of' | 'run' | 'resumeAtStart'>;
  /** The routing canary (system/canary.ts); not given: the stage stops once the films' client is open. */
  canary?: Pick<Canary, 'look'> & Partial<Pick<Canary, 'putBack' | 'waiting'>>;
  /** Stage (b)'s turn-on: "main", never tapped, becomes "Automatic" once (LibraryDisks.migrateToAuto). */
  migrateAuto?: () => void;
  /** The one-time re-point of wanted titles with no file (system/repoint.ts), once stage (b) is on. */
  repoint?: { look: () => Promise<void> };
  /** Imports read as linked or copied since a time (notify/importlinks.ts), for stage (c)'s gate; not given: no stage (c). */
  importRows?: (since: number) => GateRows['imports'];
}

/**
 * What qBittorrent holds per disk (A12), read at most every `PER_DISK_EVERY_MS` while any disk takes downloads: per disk
 * (Main included) downloading, seeding, owing the private site and the latest end of a duty; the torrents in automatic
 * management (on Main, and on other disks: those are marked).
 */
export const PER_DISK_KEY = 'placement.perDisk';
export const PER_DISK_EVERY_MS = 10 * 60_000;
export type PerDisk = { at: number; disks: Record<string, { downloading: number; seeding: number; owing: number; until: number | 'ratio' | null; autoTmm: number }> };

/** Stage (a)'s clean days (L5): counted from the canary's linked import, started again at every `!!` of the stage. */
export const CLEAN_KEY = 'placement.clean';
/** Stage (b)'s clean days, toward stage (c)'s gate (L5): the last look that found a `!!` of the stage. */
export const CLEAN_B_KEY = 'placement.cleanB';
export type CleanRecord = { lastBroken?: number; provenAt?: number };

export class PlacementStage {
  /** A step of this run of Core (a record found mid-way at a start was cut by the restart). */
  private busy: Promise<void> | null = null;
  /** The probe cut by a restart, cleaned before the first look. */
  private resumed: Promise<void> | null = null;

  constructor(private d: StageDeps) {
    d.waits?.register(BINDS_STEP, () => this.bindsStep());
    d.waits?.register(PROBE_STEP, () => this.probeStep());
    d.waits?.register(ENABLE_STEP, () => this.enableStep());
    d.waits?.register(OFF_STEP, () => this.offStep());
    d.waits?.register(LINK_STEP, () => this.linkStep());
    d.waits?.register(STAGE_B_STEP, () => this.stageBStep());
    d.waits?.register(STAGE_C_STEP, () => this.stageCStep());
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }
  private get<T>(k: string) {
    return this.d.state.get<T>(k);
  }
  private on() {
    return stageOn((k) => this.get(k), this.d.settings());
  }
  /** A stage was ever turned on (the kill switch aside): a draining disk still drains under the kill switch, its way back. */
  private stored() {
    return !!this.get<StageRecord>(STAGE_KEY);
  }
  private saveBinds(r: BindsRecord) {
    this.d.state.set(BINDS_KEY, r);
  }

  /** Written once when a version that ships the stage first starts (the kill switch does not keep it from being written). */
  upgrade(): void {
    if (this.get<StageRecord>(STAGE_KEY)) return;
    this.d.state.set(STAGE_KEY, { stage: SHIPPED_STAGE, since: this.now(), by: 'upgrade' } satisfies StageRecord);
    this.d.log(`Disk placement: stage (${SHIPPED_STAGE}) turned on by this version`);
  }

  /** One look (at a start and every minute): the next step of the stage is saved, or carried on. */
  async tick(): Promise<void> {
    if (!this.stored()) return;
    if (this.busy) return this.canaryBusy();
    // The kill switch is a way back, not a freeze: nothing new is set up, but a draining disk still drains and turns off.
    if (!this.on()) {
      // The canary film goes back to Main (it would be grabbed onto a disk the lead stopped).
      await this.d.canary?.putBack?.('the kill switch is on').catch(() => {});
      return void (await this.drainLook());
    }
    await this.perDiskLook().catch(() => {});
    // A draining disk with nothing left on it: turned off behind the wait (whatever step the stage is at).
    await this.drainLook();
    // The disk-image probe first (it touches no engine and no library disk; it still waits for no viewing, as every step
    // of the stage does, since a disk image appears on the Mac for a few seconds): what Docker does with a long-form bind
    // whose disk goes away is known before any engine is given one.
    if (this.d.probe) {
      this.d.probe.ask();
      const probe = this.get<ProbeRecord>(PROBE_KEY);
      if (probe?.phase === 'waiting for no viewing') this.d.waits?.waitNoViewing(PROBE_WAIT, PROBE_STEP);
      // The stage goes on once the probe passed for one file system at least: the long form is never worse than the
      // short one, and a disk takes downloads only when its own file system passed (`enableLook`).
      if (!FS_KINDS.some((k) => probePassedFor(probe, k))) return;
    }
    let b = this.get<BindsRecord>(BINDS_KEY);
    // A start that failed with the long form: once the engines are ready again, the start that got them there wrote the
    // short form (State now marks nothing for it from then on, only says when the next try comes).
    if (b?.phase === 'failed' && b.why?.startsWith(START_FAILED) && b.readyAt == null) {
      const st = await this.d.stack.status().catch(() => null);
      const fresh = this.get<BindsRecord>(BINDS_KEY);
      if (st?.phase === 'ready' && !this.d.stack.holds().length && fresh?.phase === 'failed' && fresh.since === b.since) this.saveBinds({ ...fresh, readyAt: this.now() });
      b = this.get<BindsRecord>(BINDS_KEY);
    }
    // A failed apply is asked again half an hour after its failure and after the host's last silent stretch, three times
    // in all (rule 7); then it stays for the lead.
    const tryAt = b?.phase === 'failed' ? nextTry((k) => this.get(k), b, this.now()) : null;
    if (b?.phase === 'failed' && tryAt != null && this.now() >= tryAt) {
      this.saveBinds({ phase: 'waiting for no viewing', since: this.now(), tries: (b.tries ?? 1) + 1 });
      this.d.log('Disk placement: the long-form binds are tried again');
      b = this.get<BindsRecord>(BINDS_KEY);
    }
    if (!b) {
      // The intent first (rule 1), then its wait.
      this.saveBinds({ phase: 'waiting for no viewing', since: this.now() });
      this.d.log('Disk placement: every library bind is to be written in the long form; the engines restart once nobody watches');
    }
    const now = this.get<BindsRecord>(BINDS_KEY)!;
    if (now.phase === 'waiting for no viewing') {
      // Not while the engines' host stalled in the last half hour: the wait is asked once it has answered that long.
      if (hostQuietFrom((k) => this.get(k), this.now()) != null) return;
      this.d.waits?.waitNoViewing(BINDS_WAIT, BINDS_STEP);
      return;
    }
    // The binds checked: the first hard disk, its clients parked, once qBittorrent's settings read back as set.
    if (now.phase === 'done') {
      await this.enableLook();
      const en = this.get<EnableRecord>(ENABLE_KEY);
      if (en?.phase === 'done') await this.linksLook(en.slug);
      await this.stageBLook();
      this.cleanBLook();
      await this.stageCLook();
      if (this.get<StageBRecord>(STAGE_B_KEY)?.phase === 'done') await this.d.repoint?.look().catch((err) => this.d.log(`Disk placement: the re-point failed (${err instanceof Error ? err.message : String(err)})`));
      return;
    }
    // Applied, and not checked yet (a restart of Core cut it, or docker did not answer): the check alone, which
    // restarts nothing (the start of the engines at Core's start wrote the long form already).
    if (now.phase === 'applying' || now.phase === 'checking') {
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return;
      await this.alone(() => this.check());
    }
  }

  private canaryLooking = false;

  /** The canary's disk when its look is due (stage on, the disk on, its link proof passed, its films' client open); else null. */
  private canarySlug(): string | null {
    const en = this.get<EnableRecord>(ENABLE_KEY);
    if (!this.d.canary || en?.phase !== 'done' || !this.on()) return null;
    const disk = this.d.disks?.list().find((x) => x.slug === en.slug);
    if (disk?.downloads !== 'on' || disk.parked?.why !== 'films-only' || this.d.links?.of(en.slug)?.phase !== 'passed') return null;
    return en.slug;
  }

  /** Another step of the stage runs (an engines' start, a probe): the canary's look waits, and says so. */
  private canaryBusy(): void {
    // The step that runs is the canary's own look (its lists can take minutes): nothing to say.
    if (this.canaryLooking) return;
    const slug = this.canarySlug();
    if (slug) this.d.canary?.waiting?.(slug, 'another step of the stage runs');
  }

  private async alone(fn: () => Promise<void>) {
    if (this.busy) return this.busy;
    this.busy = fn().finally(() => (this.busy = null));
    return this.busy;
  }

  /** The step the wait for no viewing runs: the one apply that writes the long form, then the check. */
  bindsStep(): Promise<void> {
    return this.alone(async () => {
      // Read again (rule 3): the kill switch, the record, the locks and the engines may have moved since the wait was saved.
      if (!this.on()) return void this.d.log('Disk placement: the binds wait, the stage is off');
      if (this.get<BindsRecord>(BINDS_KEY)?.phase !== 'waiting for no viewing') return;
      const locked = this.d.locked();
      if (locked) return void this.d.log(`Disk placement: the binds wait (${locked}); asked again at the next look`);
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return void this.d.log('Disk placement: the binds wait for the engines to be ready');
      // The host may have stalled since the wait was asked: then half an hour of answers first (the look asks the wait again).
      const quiet = hostQuietFrom((k) => this.get(k), this.now());
      if (quiet != null) return void this.d.log(`Disk placement: the binds wait for the engines' host to answer for ${STAGE_CLOCK.bindsAfterSilentMinutes} minutes (it was silent lately; at the earliest ${new Date(quiet).toISOString().slice(0, 16)}Z)`);
      this.saveBinds({ phase: 'applying', since: this.now(), tries: this.get<BindsRecord>(BINDS_KEY)?.tries });
      this.d.log('Disk placement: nobody watches — the engines restart one at a time with every library bind in the long form');
      try {
        await this.d.stack.applyAndWait({ oneByOne: BINDS_ONE_BY_ONE });
      } catch (err) {
        // The record stays `applying`: the next start of the engines writes the long form, and the look checks it then.
        this.d.log(`Disk placement: the engines' start failed (${err instanceof Error ? err.message : String(err)}); the binds are checked once they are ready`);
        return;
      }
      await this.check();
    });
  }

  /** The step the wait runs for the probe: with the stage on and the engines ready (docker answers), once. */
  probeStep(): Promise<void> {
    return this.alone(async () => {
      if (!this.on() || !this.d.probe) return;
      if (this.get<ProbeRecord>(PROBE_KEY)?.phase !== 'waiting for no viewing') return;
      const locked = this.d.locked();
      if (locked) return void this.d.log(`Disk placement: the probe waits (${locked}); asked again at the next look`);
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return void this.d.log('Disk placement: the probe waits for the engines to be ready');
      await this.d.probe.run();
    });
  }

  /**
   * A disk's file system, when the disk-image probe passed for it (null: not allowed: not measured, not known, or its
   * answers did not pass). Asked of the Mac each time (a disk can be erased to another file system).
   */
  private async allowedFs(slug: string): Promise<{ ok: boolean; fs: string | null }> {
    const fs = this.d.fsOf ? await this.d.fsOf(slug).catch(() => null) : null;
    const kind = fsKindOf(fs);
    const probe = this.d.probe ? this.get<ProbeRecord>(PROBE_KEY) : null;
    return { ok: !!kind && (!this.d.probe || probePassedFor(probe, kind)), fs };
  }

  /** Saves which disk is turned on (its wait first), or carries on an enable a restart of Core cut. */
  private async enableLook(): Promise<void> {
    const e = this.get<EnableRecord>(ENABLE_KEY);
    if (!e) {
      const prefs = this.get<PrefsOutcome>(PREFS_KEY);
      if (prefs?.triggers !== 'set' || prefs.manual !== 'set') return;
      // Stage (a) turns on one disk only, and none while any is on already (by hand, or an earlier stage).
      const list = this.d.disks?.list() ?? [];
      if (list.some((x) => (x.downloads ?? 'off') !== 'off')) return;
      // Only a disk whose own file system passed the probe (an unknown one does not).
      const allowed = new Map<string, string | null>();
      for (const x of list) {
        const a = await this.allowedFs(x.slug);
        if (a.ok) allowed.set(x.slug, a.fs);
      }
      // Read again after the waits (rule 3): a look of another kind may have saved an enable meanwhile.
      if (this.get<EnableRecord>(ENABLE_KEY) || (this.d.disks?.list() ?? []).some((x) => (x.downloads ?? 'off') !== 'off')) return;
      const pick = this.d.pickDisk?.((slug) => allowed.has(slug));
      if (!pick || !allowed.has(pick.slug)) return;
      this.d.state.set(ENABLE_KEY, { slug: pick.slug, phase: 'waiting for no viewing', since: this.now(), why: pick.why, fs: allowed.get(pick.slug) ?? undefined } satisfies EnableRecord);
      this.d.log(`Disk placement: ${this.label(pick.slug)} is to take downloads, its clients parked (${pick.why}); the download program restarts once nobody watches`);
    }
    const r = this.get<EnableRecord>(ENABLE_KEY)!;
    if (r.phase === 'waiting for no viewing') this.d.waits?.waitNoViewing(ENABLE_WAIT, ENABLE_STEP);
    // Cut by a restart of Core: the start of the engines that followed set it up; its outcome is read, nothing restarts.
    if (r.phase === 'applying') {
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase === 'ready' && !this.d.stack.holds().length) await this.alone(() => this.judgeEnable());
    }
  }

  /**
   * The link probes once the disk is on: Main first (the control), then the disk. Main failing stops the stage here; the
   * disk passing opens Radarr's client (the canary's way there); the disk failing drains it (A6's way back).
   */
  private async linksLook(slug: string): Promise<void> {
    const lp = this.d.links;
    if (!lp) return;
    const disk = this.d.disks?.list().find((x) => x.slug === slug);
    // The disk closed, drains or is off: the canary film (if not imported yet) goes back to Main.
    if (disk?.downloads !== 'on') await this.d.canary?.putBack?.(`the disk ${disk?.downloads === 'closed' ? 'takes no new titles' : disk?.downloads === 'draining' ? 'drains' : 'takes no downloads'}`).catch(() => {});
    if (!disk || (disk.downloads ?? 'off') === 'off') return;
    lp.ask('main');
    const main = lp.of('main');
    if (main?.phase === 'failed') return; // the stage stops: State now says so, the lead decides
    if (main?.phase === 'passed') lp.ask(slug);
    const mine = lp.of(slug);
    if (main?.phase === 'waiting for no viewing' || mine?.phase === 'waiting for no viewing') {
      this.d.waits?.waitNoViewing(LINK_WAIT, LINK_STEP);
      return;
    }
    // Carried on after a restart of Core: the outcome of the disk's probe is acted on (nothing is run again).
    if (mine?.phase === 'passed' && disk.parked?.why === 'link-proof' && disk.downloads === 'on') await this.alone(() => this.openFilms(slug));
    if (mine?.phase === 'failed' && disk.downloads !== 'draining') await this.alone(() => this.drain(slug, 'link-proof'));
    // The films' client open: the canary, one film, routed there and searched once (only while the disk is on).
    if (mine?.phase === 'passed' && disk.parked?.why === 'films-only' && disk.downloads === 'on' && this.d.canary) {
      if (this.busy) this.canaryBusy();
      else
        await this.alone(async () => {
          this.canaryLooking = true;
          try {
            await this.d.canary!.look(slug);
          } finally {
            this.canaryLooking = false;
          }
        });
    }
    this.cleanLook();
  }

  /** The torrents per disk, for State now and the report (a list that tells nothing changes nothing stored). */
  private async perDiskLook(): Promise<void> {
    const on = (this.d.disks?.list() ?? []).filter((x) => (x.downloads ?? 'off') !== 'off');
    if (!on.length || !this.d.torrents) return;
    const last = this.get<PerDisk>(PER_DISK_KEY);
    if (last && this.now() - last.at < PER_DISK_EVERY_MS) return;
    const list = (await this.d.torrents().catch(() => null)) as (QuietRow & { auto_tmm?: boolean; save_path?: string })[] | null;
    const memory = this.d.seedMemory?.() ?? null;
    if (!list || listTellsNothing(list, memory, this.now())) return;
    const out: PerDisk = { at: this.now(), disks: {} };
    for (const disk of ['main', ...on.map((x) => x.slug)]) {
      const rows = list.filter((t) => (disk === 'main' ? (t.save_path ?? '').startsWith('/data') : torrentOnDisk(t, disk)));
      const duty = dutyOnDisk(rows, (t) => ({ private: seedDuty().row?.(t) === true, ...seedDuty().owed(t as never, memory) }), this.now());
      out.disks[disk] = {
        downloading: rows.filter((t) => (t.progress ?? 0) < 1).length,
        seeding: rows.filter((t) => (t.progress ?? 0) >= 1).length,
        owing: duty.k,
        until: duty.until,
        autoTmm: rows.filter((t) => t.auto_tmm === true).length,
      };
    }
    this.d.state.set(PER_DISK_KEY, out);
  }

  /** The clean days after the canary's linked import: any `!!` of the stage starts them again. */
  private cleanLook(): void {
    const c = this.get<CanaryRecord>(CANARY_KEY);
    if (c?.imported?.result !== 'linked') return;
    const rec = this.get<CleanRecord>(CLEAN_KEY) ?? {};
    if (rec.provenAt) return;
    const now = this.now();
    const settings = { ...this.d.settings(), libraryDisks: this.d.disks?.list() ?? this.d.settings().libraryDisks };
    const broken = placementStageLines((k) => this.get(k), settings, now).flatMap((l) => l.broken);
    if (broken.length) return void this.d.state.set(CLEAN_KEY, { ...rec, lastBroken: now } satisfies CleanRecord);
    const from = Math.max(c.imported.at, rec.lastBroken ?? 0);
    if (now - from >= STAGE_CLOCK.stageACleanDays * DAY_MS) {
      this.d.state.set(CLEAN_KEY, { ...rec, provenAt: now } satisfies CleanRecord);
      this.d.log(`Disk placement: stage (a)'s proofs are in: the canary imported linked, then ${cleanDaysWords()} with no mark`);
    }
  }

  /** The step the wait runs: the first probe that waits (Main before the disk), then what its outcome asks. */
  linkStep(): Promise<void> {
    return this.alone(async () => {
      const lp = this.d.links;
      if (!this.on() || !lp) return;
      const en = this.get<EnableRecord>(ENABLE_KEY);
      if (en?.phase !== 'done') return;
      const locked = this.d.locked();
      if (locked) return void this.d.log(`Disk placement: the link probe waits (${locked})`);
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return void this.d.log('Disk placement: the link probe waits for the engines to be ready');
      if (lp.of('main')?.phase === 'waiting for no viewing') {
        const out = await lp.run('main');
        if (out === 'failed') return void this.d.log("Disk placement: the link probe failed on Main — today's imports are copies already; stage (a) stops here and nothing of the other disk is opened");
        // Main passed: the disk's probe in the same quiet moment (read again: the stage may have been stopped meanwhile).
        if (out !== 'passed' || !this.on()) return;
        lp.ask(en.slug);
      }
      if (lp.of(en.slug)?.phase !== 'waiting for no viewing') return;
      const out = await lp.run(en.slug);
      if (out === 'passed') await this.openFilms(en.slug);
      if (out === 'failed') await this.drain(en.slug, 'link-proof');
    });
  }

  /** The disk's link proof passed: Radarr's client is opened (Sonarr's stays parked until stage (b)); no restart. */
  private async openFilms(slug: string): Promise<void> {
    const d = this.d.disks?.list().find((x) => x.slug === slug);
    if (d?.downloads !== 'on' || d.parked?.why !== 'link-proof') return;
    this.d.disks!.save(slug, { parked: { since: this.now(), why: 'films-only', open: ['radarr'] } });
    this.d.log(`Disk placement: ${this.label(slug)}'s link proof passed — the films' client for it is open (no title is sent there but the canary)`);
    // The set-up of the engines changes the client's tag; the compose file is the same, so no container is made again.
    await this.d.stack.applyAndWait().catch((err) => this.d.log(`Disk placement: opening the films' client waits for the next start (${err instanceof Error ? err.message : String(err)})`));
  }

  private label(slug: string) {
    return diskLabel(slug, { extra: (this.d.disks?.list() ?? []).map((x) => ({ slug: x.slug, root: x.root })) });
  }

  /** The step: the disk saved `on` with its clients parked (the intent), then one start of the engines. */
  enableStep(): Promise<void> {
    return this.alone(async () => {
      if (!this.on()) return;
      const r = this.get<EnableRecord>(ENABLE_KEY);
      if (r?.phase !== 'waiting for no viewing') return;
      const locked = this.d.locked();
      if (locked) return void this.d.log(`Disk placement: turning a disk on waits (${locked})`);
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return;
      const disk = this.d.disks?.list().find((x) => x.slug === r.slug);
      if (!disk || (disk.downloads ?? 'off') !== 'off') {
        this.d.state.set(ENABLE_KEY, { ...r, phase: 'failed', since: this.now(), why: disk ? `its downloads are ${disk.downloads} already` : 'no longer a library disk' } satisfies EnableRecord);
        return;
      }
      // Its file system asked again (rule 3): erased to another one, or another disk in its place, since it was picked.
      const fsNow = await this.allowedFs(r.slug);
      if (!fsNow.ok) {
        this.d.state.set(ENABLE_KEY, { ...r, phase: 'failed', since: this.now(), why: `its file system (${fsNow.fs ?? 'not known'}) did not pass the disk-image probe` } satisfies EnableRecord);
        this.d.log(`Disk placement: ${this.label(r.slug)} is not turned on: its file system (${fsNow.fs ?? 'not known'}) did not pass the disk-image probe`);
        return;
      }
      // Read again after that wait (rule 3).
      if (!this.on() || this.get<EnableRecord>(ENABLE_KEY)?.phase !== 'waiting for no viewing' || this.d.locked()) return;
      if ((this.d.disks?.list().find((x) => x.slug === r.slug)?.downloads ?? 'off') !== 'off') return;
      this.d.state.set(ENABLE_KEY, { ...r, phase: 'applying', since: this.now() } satisfies EnableRecord);
      this.d.disks!.save(r.slug, { downloads: 'on', parked: { since: this.now(), why: 'link-proof' } });
      this.d.log(`Disk placement: nobody watches — the download program restarts with ${this.label(r.slug)} mounted, its clients parked`);
      try {
        await this.d.stack.applyAndWait();
      } catch (err) {
        return void this.d.log(`Disk placement: the engines' start failed (${err instanceof Error ? err.message : String(err)}); the disk's set-up is read once they are ready`);
      }
      await this.judgeEnable();
    });
  }

  /** The enable is done once the start set the disk up: mounted, folders, categories, both clients parked. */
  private async judgeEnable(): Promise<void> {
    const r = this.get<EnableRecord>(ENABLE_KEY);
    if (r?.phase !== 'applying') return;
    const set = this.get<DiskProvisionOutcome>(DISKS_KEY);
    const s = set && set.at >= r.since ? set.disks[r.slug] : null;
    if (!s) return; // no start since: read at the next look
    const mounted = (this.get<string[]>(MOUNTS_KEY) ?? []).includes(r.slug);
    const ok = mounted && s.folders === 'made' && s.categories === 'set' && s.clients.sonarr === 'parked' && s.clients.radarr === 'parked';
    const why = ok ? r.why : `mounted ${mounted ? 'yes' : 'no'}, folders ${s.folders}, categories ${s.categories}, clients ${s.clients.sonarr}/${s.clients.radarr}`;
    this.d.state.set(ENABLE_KEY, { ...r, phase: ok ? 'done' : 'failed', since: this.now(), why } satisfies EnableRecord);
    this.d.log(`Disk placement: ${this.label(r.slug)} ${ok ? 'takes downloads, its clients parked until its link proof' : `was not set up as asked (${why})`}`);
    // Not set up as asked: taken back (both clients parked, the mount kept while anything is on it, then off by itself).
    if (!ok) await this.drain(r.slug, 'draining');
  }

  /**
   * The disk stage (b) opens, when everything it needs holds now: stage (a) still stored, proven (the canary imported
   * linked, then a look with no mark), the disk on with only its films' client open, both link probes passed, the kill
   * switch off. Main's play-start baseline is not waited for (Nov 27, the owner opened it now): it is still measured, and
   * the gate toward stage (c) compares the disk's play starts with it. Null: not yet.
   */
  private stageBReady(): string | null {
    if (!this.on() || this.get<StageRecord>(STAGE_KEY)?.stage !== 'a') return null;
    if (!this.get<CleanRecord>(CLEAN_KEY)?.provenAt) return null;
    const en = this.get<EnableRecord>(ENABLE_KEY);
    if (en?.phase !== 'done') return null;
    const disk = this.d.disks?.list().find((x) => x.slug === en.slug);
    if (disk?.downloads !== 'on' || disk.parked?.why !== 'films-only') return null;
    const links = this.get<LinkRecords>(LINKS_KEY) ?? {};
    if (links.main?.phase !== 'passed' || links[en.slug]?.phase !== 'passed') return null;
    return en.slug;
  }

  /** A try again of a turn-on that failed: stage (b) stored and on, the disk closed by it (or on), its link probe passed. */
  private retryReady(slug: string): boolean {
    const on = this.on();
    if (on !== 'b' && on !== 'c') return false;
    const disk = this.d.disks?.list().find((x) => x.slug === slug);
    const links = this.get<LinkRecords>(LINKS_KEY) ?? {};
    return !!disk && (disk.downloads === 'closed' || disk.downloads === 'on') && !disk.parked && links.main?.phase === 'passed' && links[slug]?.phase === 'passed';
  }

  /** Saves stage (b)'s turn-on (its wait first), or reads the outcome of one a restart of Core cut. */
  private async stageBLook(): Promise<void> {
    if (!this.get<StageBRecord>(STAGE_B_KEY)) {
      const slug = this.stageBReady();
      if (!slug) return;
      this.d.state.set(STAGE_B_KEY, { slug, phase: 'waiting for no viewing', since: this.now() } satisfies StageBRecord);
      this.d.log(`Disk placement: stage (a) is proven — ${this.label(slug)} is to take new titles (stage (b)) once nobody watches`);
    }
    let r = this.get<StageBRecord>(STAGE_B_KEY)!;
    // Its clients did not open: tried again a day later, three times in all (rule 7); then it stays for the lead.
    if (r.phase === 'failed' && (r.tries ?? 1) < STAGE_B_TRIES && this.now() - r.since >= DAY_MS && this.on()) {
      this.d.state.set(STAGE_B_KEY, { slug: r.slug, phase: 'waiting for no viewing', since: this.now(), tries: (r.tries ?? 1) + 1 } satisfies StageBRecord);
      this.d.log(`Disk placement: stage (b) is tried again for ${this.label(r.slug)} (try ${(r.tries ?? 1) + 1} of ${STAGE_B_TRIES}) once nobody watches`);
      r = this.get<StageBRecord>(STAGE_B_KEY)!;
    }
    if (r.phase === 'waiting for no viewing') this.d.waits?.waitNoViewing(STAGE_B_WAIT, STAGE_B_STEP);
    if (r.phase === 'applying') {
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase === 'ready' && !this.d.stack.holds().length) await this.alone(() => this.judgeStageB());
    }
  }

  /** The step: everything asked again (rule 3); the intent saved, then the disk's clients open and stage (b) written. */
  stageBStep(): Promise<void> {
    return this.alone(async () => {
      const r = this.get<StageBRecord>(STAGE_B_KEY);
      if (r?.phase !== 'waiting for no viewing') return;
      const locked = this.d.locked();
      if (locked) return void this.d.log(`Disk placement: stage (b) waits (${locked})`);
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return;
      // Read again after that wait: the kill switch, the disk and the proofs may have moved since the wait was saved.
      const again = (r.tries ?? 1) > 1;
      if ((again ? !this.retryReady(r.slug) : this.stageBReady() !== r.slug) || this.get<StageBRecord>(STAGE_B_KEY)?.phase !== 'waiting for no viewing') return void this.d.log('Disk placement: stage (b) waits; what it needs does not hold now');
      this.d.state.set(STAGE_B_KEY, { ...r, phase: 'applying', since: this.now() } satisfies StageBRecord);
      if (again) this.d.disks!.save(r.slug, { downloads: 'on', parked: null });
      else {
        this.d.state.set(STAGE_KEY, { stage: 'b', since: this.now(), by: 'proofs' } satisfies StageRecord);
        this.d.disks!.save(r.slug, { parked: null });
        try {
          this.d.migrateAuto?.();
        } catch (err) {
          this.d.log(`Disk placement: "Automatic" was not set (${err instanceof Error ? err.message : String(err)})`);
        }
      }
      this.d.log(`Disk placement: nobody watches — stage (b): ${this.label(r.slug)}'s clients open; new titles go by the most room among Main and ${this.label(r.slug)}`);
      // The clients' tags change in the set-up; the compose file is the same, so no container is made again.
      try {
        await this.d.stack.applyAndWait();
      } catch (err) {
        return void this.d.log(`Disk placement: the engines' start failed (${err instanceof Error ? err.message : String(err)}); stage (b)'s set-up is read once they are ready`);
      }
      await this.judgeStageB();
    });
  }

  /** Done once a start since set both clients open; else failed, and the disk takes no new titles (closed). */
  private async judgeStageB(): Promise<void> {
    const r = this.get<StageBRecord>(STAGE_B_KEY);
    if (r?.phase !== 'applying') return;
    const set = this.get<DiskProvisionOutcome>(DISKS_KEY);
    const x = set && set.at >= r.since ? set.disks[r.slug] : null;
    if (!x) return;
    const ok = x.clients.sonarr === 'open' && x.clients.radarr === 'open';
    const why = ok ? undefined : `the clients read ${x.clients.sonarr}/${x.clients.radarr}`;
    this.d.state.set(STAGE_B_KEY, { ...r, phase: ok ? 'done' : 'failed', since: this.now(), ...(why ? { why } : {}) } satisfies StageBRecord);
    this.d.log(`Disk placement: stage (b) ${ok ? `on: ${this.label(r.slug)} takes new titles` : `did not open ${this.label(r.slug)}'s clients (${why}); it takes no new titles`}`);
    if (!ok) this.close(r.slug);
  }

  /** Stage (b)'s clean days (toward the gate of stage (c)): any `!!` of the stage starts them again. */
  private cleanBLook(): void {
    if (this.get<StageBRecord>(STAGE_B_KEY)?.phase !== 'done') return;
    const settings = { ...this.d.settings(), libraryDisks: this.d.disks?.list() ?? this.d.settings().libraryDisks };
    if (placementStageLines((k) => this.get(k), settings, this.now()).some((l) => l.broken.length)) this.d.state.set(CLEAN_B_KEY, { lastBroken: this.now() } satisfies CleanRecord);
  }

  // --- Stage (c): the other hard disks, one at a time (system/stagec.ts) ---------------------------------------------

  private cRec(): StageCRecord {
    return this.get<StageCRecord>(STAGE_C_KEY) ?? {};
  }
  private saveC(slug: string, x: StageCDisk | null) {
    const r = this.cRec();
    if (x) r[slug] = x;
    else delete r[slug];
    this.d.state.set(STAGE_C_KEY, r);
  }

  /** The gate that holds the next hard disk now (null: stage (b) not done, or the imports cannot be read). */
  private gateNow() {
    const sb = this.get<StageBRecord>(STAGE_B_KEY);
    if (sb?.phase !== 'done' || !this.d.importRows) return null;
    let imports: GateRows['imports'];
    try {
      imports = this.d.importRows(sb.since);
    } catch {
      return null; // not read: not known (rule 6), never "met"
    }
    const rows: GateRows = { log: this.get<GateRows['log']>(PLACE_LOG_KEY) ?? [], imports };
    return nextGate({ stageB: sb, stageC: this.get<StageCRecord>(STAGE_C_KEY), lastBroken: this.get<CleanRecord>(CLEAN_B_KEY)?.lastBroken ?? null, now: this.now(), rows });
  }

  /** The next hard disk when its turn is due now (the gate met, the disk before still taking new titles); else null. */
  private async nextDiskC(): Promise<{ slug: string; why: string; fs: string | null } | null> {
    const gate = this.gateNow();
    if (!gate || gate.missing.length) return null;
    const prev = this.d.disks?.list().find((x) => x.slug === gate.slug);
    if (prev?.downloads !== 'on' || prev.parked) return null;
    const rec = this.cRec();
    // The picker first (in the list's order, there now, a hard disk, its downloads off), then that disk's file system:
    // the Mac is asked only about a disk that could be next, not about every disk at every look.
    const refused = new Set<string>();
    let pick: { slug: string; why: string } | null = null;
    let fs: string | null = null;
    for (let i = 0; i < 8; i++) {
      pick = this.d.pickDisk?.((slug) => !rec[slug] && !refused.has(slug)) ?? null;
      if (!pick) return null;
      const a = await this.allowedFs(pick.slug);
      if (a.ok) {
        fs = a.fs;
        break;
      }
      refused.add(pick.slug);
      pick = null;
    }
    if (!pick) return null;
    return { slug: pick.slug, why: pick.why.replace('the first hard disk in the list', 'the next hard disk in the list'), fs };
  }

  /**
   * Stage (c)'s look: the disk on its way in carried on (each restart behind the wait for no viewing), or, once the gate
   * holds, the next hard disk's turn saved. A disk whose way in stopped stops stage (c) (the lead decides).
   */
  private async stageCLook(): Promise<void> {
    if (!this.on() || !this.d.disks || this.get<StageBRecord>(STAGE_B_KEY)?.phase !== 'done' || !this.d.importRows) return;
    if (Object.values(this.cRec()).some((x) => x.phase === 'failed')) return;
    let slug = stageCCurrent(this.cRec());
    if (!slug) {
      const next = await this.nextDiskC();
      // Read again after the waits (rule 3).
      if (!next || !this.on() || stageCCurrent(this.cRec()) || this.cRec()[next.slug]) return;
      const t = this.now();
      this.saveC(next.slug, { phase: 'waiting for no viewing', since: t, asked: t, why: next.why, ...(next.fs ? { fs: next.fs } : {}) });
      this.d.log(`Disk placement: stage (c) — ${this.label(next.slug)} is to take downloads (${next.why}), its clients parked until its link proof; the download program restarts once nobody watches`);
      slug = next.slug;
    }
    const x = this.cRec()[slug];
    if (x.phase === 'waiting for no viewing') {
      // Not while the engines' host stalled in the last half hour (as the binds' apply).
      if (hostQuietFrom((k) => this.get(k), this.now()) != null) return;
      this.d.waits?.waitNoViewing(STAGE_C_WAIT, STAGE_C_STEP);
      return;
    }
    if (x.phase === 'applying' || x.phase === 'opening') {
      // Cut by a restart of Core: the start that followed set it up; its outcome is read, nothing restarts.
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase === 'ready' && !this.d.stack.holds().length) await this.alone(() => (x.phase === 'applying' ? this.judgeC(slug) : this.judgeOpenC(slug)));
      return;
    }
    if (x.phase === 'inside check') return void (await this.alone(async () => this.insideC(slug)));
    if (x.phase === 'link probe') {
      const lp = this.d.links;
      if (!lp) return;
      lp.ask(slug);
      const r = lp.of(slug);
      if (r?.phase === 'waiting for no viewing') this.d.waits?.waitNoViewing(STAGE_C_WAIT, STAGE_C_STEP);
      // Its outcome, when a restart of Core cut the step after the probe.
      if (r?.phase === 'passed') await this.alone(() => this.openC(slug));
      if (r?.phase === 'failed') await this.alone(() => this.failC(slug, `its link probe did not pass (${r.why ?? 'not said'})`, 'drain'));
    }
  }

  /** The step the wait runs: the disk's turn-on (one restart of the download program), or its link probe. */
  stageCStep(): Promise<void> {
    return this.alone(async () => {
      if (!this.on()) return void this.d.log('Disk placement: stage (c) waits, the stage is off');
      const slug = stageCCurrent(this.cRec());
      if (!slug) return;
      const locked = this.d.locked();
      if (locked) return void this.d.log(`Disk placement: stage (c) waits (${locked}); asked again at the next look`);
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return void this.d.log('Disk placement: stage (c) waits for the engines to be ready');
      const x = this.cRec()[slug];
      if (x?.phase === 'waiting for no viewing') return this.enableC(slug);
      if (x?.phase !== 'link probe' || this.d.links?.of(slug)?.phase !== 'waiting for no viewing') return;
      const out = await this.d.links.run(slug);
      if (out === 'passed') await this.openC(slug);
      if (out === 'failed') await this.failC(slug, `its link probe did not pass (${this.d.links.of(slug)?.why ?? 'not said'})`, 'drain');
    });
  }

  /** The disk saved on with its clients parked (the intent), then the download program alone made again with its mount. */
  private async enableC(slug: string): Promise<void> {
    const disk = this.d.disks?.list().find((x) => x.slug === slug);
    // No longer a library disk: its turn is dropped (the next look picks the next disk).
    if (!disk) return void this.saveC(slug, null);
    if ((disk.downloads ?? 'off') !== 'off') return void (await this.failC(slug, `its downloads are ${disk.downloads} already`, null));
    // Its file system asked again (rule 3); a disk not there now waits (it may come back), another file system stops.
    const fsNow = await this.allowedFs(slug);
    if (!fsNow.ok && fsNow.fs == null) return void this.d.log(`Disk placement: stage (c) waits for ${this.label(slug)} to be connected`);
    if (!fsNow.ok) return void (await this.failC(slug, `its file system (${fsNow.fs}) did not pass the disk-image probe`, null));
    // Read again after that wait (rule 3): the kill switch, the locks, the record, the gate and the disk.
    if (!this.on() || this.d.locked() || this.cRec()[slug]?.phase !== 'waiting for no viewing') return;
    const gate = this.gateNow();
    if (!gate || gate.missing.length) return void this.d.log(`Disk placement: stage (c) waits; the gate does not hold now (${gate?.missing.join('; ') ?? 'not read'})`);
    if ((this.d.disks?.list().find((x) => x.slug === slug)?.downloads ?? 'off') !== 'off') return;
    const t = this.now();
    this.saveC(slug, { ...this.cRec()[slug], phase: 'applying', since: t });
    if (this.get<StageRecord>(STAGE_KEY)?.stage !== 'c') this.d.state.set(STAGE_KEY, { stage: 'c', since: t, by: 'proofs' } satisfies StageRecord);
    this.d.disks!.save(slug, { downloads: 'on', parked: { since: t, why: 'link-proof' } });
    this.d.log(`Disk placement: nobody watches — stage (c): the download program restarts with ${this.label(slug)} mounted, its clients parked`);
    try {
      // Only the download program's set-up changes (its mount): it alone is made again, then the rest only started.
      await this.d.stack.applyAndWait({ oneByOne: ['qbittorrent'] });
    } catch (err) {
      return void this.d.log(`Disk placement: the engines' start failed (${err instanceof Error ? err.message : String(err)}); ${this.label(slug)}'s set-up is read once they are ready`);
    }
    await this.judgeC(slug);
  }

  /** Done with the restart once a start since set the disk up: mounted, folders, categories, both clients parked. */
  private async judgeC(slug: string): Promise<void> {
    const x = this.cRec()[slug];
    if (x?.phase !== 'applying') return;
    const set = this.get<DiskProvisionOutcome>(DISKS_KEY);
    const s = set && set.at >= x.since ? set.disks[slug] : null;
    if (!s) return; // no start since: read at the next look
    const mounted = (this.get<string[]>(MOUNTS_KEY) ?? []).includes(slug);
    const ok = mounted && s.folders === 'made' && s.categories === 'set' && s.clients.sonarr === 'parked' && s.clients.radarr === 'parked';
    if (!ok) return this.failC(slug, `not set up as asked (mounted ${mounted ? 'yes' : 'no'}, folders ${s.folders}, categories ${s.categories}, clients ${s.clients.sonarr}/${s.clients.radarr})`, 'drain');
    // `since` stays the restart's: a look from inside made by that start or later counts.
    this.saveC(slug, { ...x, phase: 'inside check' });
    this.insideC(slug);
  }

  /** Its link probe is asked only once a start or a later look saw the disk from inside the download program. */
  private insideC(slug: string): void {
    const x = this.cRec()[slug];
    if (x?.phase !== 'inside check') return;
    const seen = this.get<SeenRecord>(SEEN_KEY);
    if (!seen || seen.at < x.since || !seenSinceStart(seen, slug)) return;
    this.saveC(slug, { ...x, phase: 'link probe', since: this.now() });
    this.d.links?.ask(slug);
    this.d.log(`Disk placement: ${this.label(slug)} is seen from inside the download program; its link probe runs once nobody watches`);
  }

  /** Its link probe passed: both its clients open (no canary: the first disk's proved the routing); no container made again. */
  private async openC(slug: string): Promise<void> {
    const x = this.cRec()[slug];
    const d = this.d.disks?.list().find((y) => y.slug === slug);
    if (x?.phase !== 'link probe' || d?.downloads !== 'on' || d.parked?.why !== 'link-proof' || !this.on()) return;
    this.saveC(slug, { ...x, phase: 'opening', since: this.now() });
    this.d.disks!.save(slug, { parked: null });
    this.d.log(`Disk placement: ${this.label(slug)}'s link proof passed — both its clients open`);
    try {
      await this.d.stack.applyAndWait();
    } catch (err) {
      return void this.d.log(`Disk placement: the engines' start failed (${err instanceof Error ? err.message : String(err)}); ${this.label(slug)}'s clients are read once they are ready`);
    }
    await this.judgeOpenC(slug);
  }

  /** Joined once a start since read both clients open; else it takes no new titles (closed) and stage (c) stops. */
  private async judgeOpenC(slug: string): Promise<void> {
    const x = this.cRec()[slug];
    if (x?.phase !== 'opening') return;
    const set = this.get<DiskProvisionOutcome>(DISKS_KEY);
    const s = set && set.at >= x.since ? set.disks[slug] : null;
    if (!s) return;
    if (s.clients.sonarr !== 'open' || s.clients.radarr !== 'open') return this.failC(slug, `its clients read ${s.clients.sonarr}/${s.clients.radarr}`, 'close');
    const t = this.now();
    this.saveC(slug, { ...x, phase: 'done', since: t, joinedAt: t });
    this.d.log(`Disk placement: stage (c) — ${this.label(slug)} joins: new titles go by the most room among Main and every disk that takes them`);
  }

  /** Its way in stopped: said and kept (stage (c) stops, the lead decides); the disk taken back as asked. */
  private async failC(slug: string, why: string, back: 'drain' | 'close' | null): Promise<void> {
    const x = this.cRec()[slug];
    if (!x) return;
    this.saveC(slug, { ...x, phase: 'failed', since: this.now(), why });
    this.d.log(`Disk placement: stage (c) stopped at ${this.label(slug)}: ${why}`);
    if (back === 'close') this.close(slug);
    if (back === 'drain') await this.drain(slug, why.startsWith('its link probe') ? 'link-proof' : 'draining');
  }

  /** "No new homes" (a stage's ordinary way back): its clients stay open, nothing restarts. */
  close(slug: string): void {
    const d = this.d.disks?.list().find((x) => x.slug === slug);
    if (d?.downloads !== 'on') return;
    this.d.disks!.save(slug, { downloads: 'closed' });
    this.d.log(`Disk placement: ${this.label(slug)} takes no new titles now (closed)`);
  }

  /**
   * Taken back (a failed link proof, a removal, his "stop downloads to this disk"): its clients parked, the mount kept
   * while any torrent is saved on it; it turns off by itself once a list really read holds none (`drainLook`). The parking
   * reaches the engines at their next set-up (`repark`, no container made again).
   */
  async drain(slug: string, why: 'draining' | 'link-proof', repark: () => Promise<void> = () => this.d.stack.applyAndWait()): Promise<void> {
    const d = this.d.disks?.list().find((x) => x.slug === slug);
    if (!d || (d.downloads ?? 'off') === 'off' || d.downloads === 'draining') return;
    // Both clients parked (an open one of a disk whose link proof passed included).
    this.d.disks!.save(slug, { downloads: 'draining', parked: { since: d.parked?.since ?? this.now(), why } });
    this.d.log(`Disk placement: ${this.label(slug)} is draining (${why}); it turns off once no download is on it`);
    await repark().catch((err) => this.d.log(`Disk placement: parking ${this.label(slug)}'s clients waits for the next start (${err instanceof Error ? err.message : String(err)})`));
  }

  /** Each draining disk: a list really read with no torrent saved on it or in its categories saves its turn-off. */
  private async drainLook(): Promise<void> {
    const draining = (this.d.disks?.list() ?? []).filter((x) => x.downloads === 'draining');
    if (!draining.length || !this.d.torrents) return;
    const offs = this.get<OffRecord>(OFF_KEY) ?? {};
    const todo = draining.filter((x) => !offs[x.slug]);
    if (todo.length) {
      const list = await this.d.torrents().catch(() => null);
      if (!list || listTellsNothing(list, this.d.seedMemory?.() ?? null, this.now())) return;
      for (const x of todo) {
        if (onDisk(list, x.slug)) continue;
        const now = { ...(this.get<OffRecord>(OFF_KEY) ?? {}), [x.slug]: { phase: 'waiting for no viewing' as const, since: this.now() } };
        this.d.state.set(OFF_KEY, now);
        this.d.log(`Disk placement: no download is left on ${this.label(x.slug)}; it turns off once nobody watches`);
      }
    }
    for (const [slug, o] of Object.entries(this.get<OffRecord>(OFF_KEY) ?? {})) if (o.phase === 'waiting for no viewing') this.d.waits?.waitNoViewing(offWait(slug), OFF_STEP);
  }

  /** The step: read the list again (rule 3); still none: the disk off (mount, clients and categories go), one restart. */
  offStep(): Promise<void> {
    return this.alone(async () => {
      if (!this.stored() || !this.d.torrents) return;
      const offs = this.get<OffRecord>(OFF_KEY) ?? {};
      const waiting = Object.keys(offs).filter((s) => offs[s].phase === 'waiting for no viewing');
      if (!waiting.length || this.d.locked()) return;
      const st = await this.d.stack.status().catch(() => null);
      if (st?.phase !== 'ready' || this.d.stack.holds().length) return;
      const list = await this.d.torrents().catch(() => null);
      if (!list || listTellsNothing(list, this.d.seedMemory?.() ?? null, this.now())) return;
      const next = { ...offs };
      const going: string[] = [];
      for (const slug of waiting) {
        const d = this.d.disks?.list().find((x) => x.slug === slug);
        if (d?.downloads !== 'draining' || onDisk(list, slug)) {
          delete next[slug];
          continue;
        }
        next[slug] = { phase: 'applying', since: this.now() };
        going.push(slug);
      }
      this.d.state.set(OFF_KEY, next);
      for (const slug of going) this.d.disks!.save(slug, { downloads: 'off', parked: null });
      if (!going.length) return;
      this.d.log(`Disk placement: nobody watches — the download program restarts without ${going.map((s) => this.label(s)).join(', ')}`);
      try {
        await this.d.stack.applyAndWait();
      } catch (err) {
        return void this.d.log(`Disk placement: the engines' start failed (${err instanceof Error ? err.message : String(err)}); the next start removes the mount`);
      }
      const after = { ...(this.get<OffRecord>(OFF_KEY) ?? {}) };
      for (const slug of going) delete after[slug];
      this.d.state.set(OFF_KEY, after);
    });
  }

  /** `docker inspect` of every engine that binds the library: each library bind a mount, none in the short form. */
  private async check(): Promise<void> {
    const r = this.get<BindsRecord>(BINDS_KEY);
    if (!r || (r.phase !== 'applying' && r.phase !== 'checking')) return;
    if (r.phase === 'applying') this.saveBinds({ ...r, phase: 'checking' });
    const wrong: string[] = [];
    for (const svc of LIBRARY_SERVICES) {
      const out = await this.d.docker(['inspect', '-f', '{{json .HostConfig}}', `cineharbor-${svc}`]).catch(() => null);
      let hc: unknown = null;
      try {
        hc = out == null ? null : JSON.parse(out);
      } catch {
        hc = null;
      }
      // Docker silent: not known (rule 6); the record stays `checking`, the next look asks again.
      if (!hc) return void this.d.log(`Disk placement: docker did not say how ${svc} binds the library; asked again at the next look`);
      const { mounts, binds } = bindsOf(hc);
      if (binds.length) wrong.push(`${svc}: ${binds.join(', ')} in the short form`);
      if (!mounts.includes('/data')) wrong.push(`${svc}: /data is not a mount`);
    }
    const at = this.now();
    // Held meanwhile (the apply was refused, a stop came): not the long form's fault; looked at again once ready.
    if (wrong.length && this.d.stack.holds().length) return;
    if (wrong.length) {
      this.saveBinds({ phase: 'failed', since: at, checkedAt: at, tries: r.tries, why: wrong.join('; ') });
      this.d.log(`Disk placement: the binds are not as written: ${wrong.join('; ')}`);
      return;
    }
    this.saveBinds({ phase: 'done', since: at, checkedAt: at, tries: r.tries });
    this.d.log('Disk placement: every library bind of every engine is in the long form');
  }

  /** At Core's start and every minute. */
  start(everyMs = 60_000): () => void {
    this.upgrade();
    try {
      this.d.links?.resumeAtStart();
    } catch (err) {
      this.d.log(`Disk placement: cleaning a cut link probe failed (${err instanceof Error ? err.message : String(err)})`);
    }
    this.resumed = (this.d.probe?.resumeAtStart() ?? Promise.resolve()).catch((err) => this.d.log(`Disk placement: cleaning a cut probe failed (${err instanceof Error ? err.message : String(err)})`));
    const look = () => void Promise.resolve(this.resumed).then(() => this.tick()).catch((err) => this.d.log(`Disk placement: a look failed (${err instanceof Error ? err.message : String(err)})`));
    look();
    const id = setInterval(look, everyMs);
    id.unref();
    return () => clearInterval(id);
  }
}

/** The instance while Core runs (null in tests). */
export const placementStage: { instance: PlacementStage | null } = { instance: null };

/** The binds' words, for State now and the report. */
function bindsWords(b: BindsRecord | null, get: Get, now: number): string {
  if (!b) return 'not asked yet';
  if (b.phase === 'done') return 'every library bind long form';
  const at = (t: number) => `${new Date(t).toISOString().slice(0, 16)}Z`;
  if (b.phase === 'failed' && shortBack(b)) {
    // Records from before every failure used a try may hold 0 (a try given back): at least once.
    const n = Math.max(1, b.tries ?? 1);
    const next = nextTry(get, b, now);
    return `tried ${n === 1 ? 'once' : `${n} times`}, the engines' host stalled (${b.why}); the engines run with the short form; ${next == null ? 'no try left: the lead decides' : `next try at ${at(next)} at the earliest, once the engines' host has answered for ${STAGE_CLOCK.bindsAfterSilentMinutes} minutes and nobody watches`}`;
  }
  if (b.phase === 'failed') return `not as written (${b.why ?? 'not said'})`;
  const quiet = b.phase === 'waiting for no viewing' ? hostQuietFrom(get, now) : null;
  return quiet != null ? `${b.phase}, and for the engines' host to answer for ${STAGE_CLOCK.bindsAfterSilentMinutes} minutes (at the earliest ${at(quiet)})` : b.phase;
}

/** State now: "Downloads per disk" (the stage and its steps). No line while no stage was ever turned on. */
/** A torrent of qBittorrent's list is on this disk: saved under its mount, or in one of its categories. */
function onDisk(list: { category?: string; save_path?: string }[], slug: string): boolean {
  return list.some((t) => t.category === `tv-${slug}` || t.category === `movies-${slug}` || (t.save_path ?? '') === `/disks/${slug}` || (t.save_path ?? '').startsWith(`/disks/${slug}/`));
}

type DiskEntry = Pick<LibraryDisk, 'slug' | 'downloads' | 'parked'> & { root?: string };

/** Each disk whose downloads are not off, in words, by the report's own labels (L6). */
function disksWords(disks: DiskEntry[]): string {
  const label = (slug: string) => diskLabel(slug, { extra: disks.map((x) => ({ slug: x.slug, root: x.root ?? '' })) });
  const on = disks.filter((x) => (x.downloads ?? 'off') !== 'off');
  if (!on.length) return 'no disk but Main takes downloads';
  return on.map((x) => `${label(x.slug)} downloads ${x.downloads}${x.parked ? `, parked (${x.parked.why}${x.parked.open?.length ? `; ${x.parked.open.map((e) => (e === 'radarr' ? "the films' client" : "the shows' client")).join(', ')} open` : ''})` : ''}`).join('; ');
}

export function placementStageLines(get: Get, settings: Settings, now: number): { machine: string; state: string; since?: string; detail?: string; broken: string[] }[] {
  const rec = get<StageRecord>(STAGE_KEY);
  if (!rec) return [];
  const b = get<BindsRecord>(BINDS_KEY);
  const probe = get<ProbeRecord>(PROBE_KEY);
  const broken: string[] = [];
  broken.push(...prefsBroken(get<PrefsOutcome>(PREFS_KEY)));
  const disks = settings.libraryDisks ?? [];
  const label = (slug: string) => diskLabel(slug, { extra: disks.map((x) => ({ slug: x.slug, root: x.root })) });
  broken.push(...diskProvisionBroken(get<DiskProvisionOutcome>(DISKS_KEY), label));
  const mounts = get<string[]>(MOUNTS_KEY);
  // Read from the last start: a disk on that the download program did not mount (nothing to say before any start).
  if (mounts) for (const x of disks) if ((x.downloads ?? 'off') !== 'off' && !mounts.includes(x.slug)) broken.push(`${label(x.slug)} takes downloads but the download program does not mount it`);
  // A disk qBittorrent mounts that it did not see from inside at its last start (stack/diskseen.ts).
  broken.push(...seenBroken(get<SeenRecord>(SEEN_KEY), label));
  const en = get<EnableRecord>(ENABLE_KEY);
  if (en?.phase === 'failed') broken.push(`turning ${label(en.slug)} on failed: ${en.why ?? 'not said'}`);
  const sb = get<StageBRecord>(STAGE_B_KEY);
  if (sb?.phase === 'failed') broken.push(`stage (b) did not open ${label(sb.slug)}'s clients: ${sb.why ?? 'not said'} (${(sb.tries ?? 1) >= STAGE_B_TRIES ? 'no try left: the lead decides' : `try ${sb.tries ?? 1} of ${STAGE_B_TRIES}; tried again a day later`})`);
  broken.push(...tagRepairBroken(get<TagRepairRecord>(TAG_REPAIR_KEY), now));
  broken.push(...stageCBroken(get<StageCRecord>(STAGE_C_KEY), label, now));
  // Marked only when no file system passed (the stage stops); one that passed lets the stage go on, the other said below.
  if (probe?.phase === 'failed' && !FS_KINDS.some((k) => probePassedFor(probe, k))) broken.push(`the disk-image probe did not pass: ${probeLines(probe).join(' | ')}`);
  // The link probes (A8): Main failing stops the stage; a disk on whose own probe did not pass.
  const links = get<LinkRecords>(LINKS_KEY) ?? {};
  if (links.main?.phase === 'failed') broken.push(`the link probe failed on Main (${links.main.why ?? 'not said'}): stage (a) stops here, the lead decides`);
  for (const x of disks) if (x.downloads === 'on' && (!x.parked || x.parked.open?.length) && links[x.slug]?.phase !== 'passed') broken.push(`${label(x.slug)} takes downloads but its link probe did not pass`);
  broken.push(...canaryBroken(get<CanaryRecord>(CANARY_KEY)));
  // A torrent on another disk in automatic management would move its data on a category change (design 3.2).
  const per = get<PerDisk>(PER_DISK_KEY);
  for (const [disk, p] of Object.entries(per?.disks ?? {})) if (disk !== 'main' && p.autoTmm) broken.push(`${label(disk)}: ${p.autoTmm} torrent(s) in automatic management`);
  if (links[en?.slug ?? '']?.phase === 'failed') broken.push(`${label(en!.slug)}'s link probe did not pass (${links[en!.slug].why ?? 'not said'}); it drains`);
  // A start that failed with the long form while a try is left, the engines back with the short form: said, not marked.
  if (b?.phase === 'failed' && !(shortBack(b) && nextTry(get, b, now) != null)) broken.push(`a library bind in HostConfig.Binds or missing: ${b.why ?? 'not said'}${shortBack(b) ? ' (no try left: the lead decides)' : ''}`);
  if ((b?.phase === 'applying' || b?.phase === 'checking') && now - b.since > BINDS_LATE_MS) broken.push(`the binds' ${b.phase} has not ended for ${Math.round((now - b.since) / 3_600_000)} h`);
  const off = settings.diskDownloads === false;
  return [
    {
      machine: 'Downloads per disk',
      state: `stage (${rec.stage})${off ? ', stopped by the kill switch' : ''}; binds: ${bindsWords(b, get, now)}${probe ? `; disk-image probe: ${probeWords(probe, get<ProbeRecord>(PROBE_PREVIOUS_KEY))}` : ''}`,
      detail: `${disksWords(disks)}${canaryDue(disks, get) ? `; canary: ${canaryWords(get<CanaryRecord>(CANARY_KEY), get<CanaryWait>(CANARY_WAIT_KEY))}` : ''}${per ? `; ${perDiskWords(per, label)}` : ''}${get<SeenRecord>(SEEN_KEY) ? `; back: ${seenWords(get<SeenRecord>(SEEN_KEY), label)}` : ''}${probeRefusedWords(probe)
        .map((x) => `; ${x}`)
        .join('')}`,
      since: new Date(b?.since ?? rec.since).toISOString(),
      broken,
    },
  ];
}

/** The canary is worth a word on State now: one was chosen or waits, or a disk's films' client is open for it. */
function canaryDue(disks: DiskEntry[], get: Get): boolean {
  return !!get(CANARY_KEY) || !!get(CANARY_WAIT_KEY) || disks.some((x) => x.downloads === 'on' && x.parked?.why === 'films-only');
}

/** The probe's phase for State now: "passed", "passed for Journaled HFS+ only", "failed", or a run again said so. */
function probeWords(r: ProbeRecord, previous: ProbeRecord | null): string {
  if (r.phase === 'done') return 'passed';
  if (r.phase === 'failed') {
    const ok = probeAllowedNames(r);
    return ok.length ? `passed for ${ok.join(', ')} only` : 'failed';
  }
  return `${r.phase}${previous ? ' (run again: the one before did not pass)' : ''}`;
}

/** The link probes' lines, Main first, each disk by the report's own label. */
function linkLines(links: LinkRecords | null, settings: Settings): string[] {
  const label = (disk: string) => (disk === 'main' ? 'Main' : diskLabel(disk, { extra: (settings.libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }));
  const all = links ?? {};
  return [linkLine('main', all.main ?? null, label), ...Object.keys(all).filter((k) => k !== 'main').map((k) => linkLine(k, all[k], label))];
}

/** Per disk: downloading, seeding, owing the private site and until when (Main by its name, the others by their label). */
export function perDiskWords(per: PerDisk, label: (slug: string) => string): string {
  const until = (u: number | 'ratio' | null) => (u === 'ratio' ? ', the last until ratio 1:1' : u ? `, the last until ${new Date(u).toISOString().slice(0, 16)}Z` : '');
  return Object.entries(per.disks)
    .map(([d, p]) => `${d === 'main' ? 'Main' : label(d)}: ${p.downloading} downloading, ${p.seeding} seeding, ${p.owing} owing the private site${until(p.until)}${p.autoTmm ? `, ${p.autoTmm} in automatic management` : ''}`)
    .join('; ');
}

/** The download program's set-up from the last start (A12): each disk's clients open or parked, by the report's labels. */
function clientsWords(o: DiskProvisionOutcome | null, label: (slug: string) => string): string {
  if (!o || !Object.keys(o.disks).length) return "Main's client only";
  return Object.entries(o.disks)
    .map(([s, x]) => `${label(s)}: folders ${x.folders}, categories ${x.categories}, shows' client ${x.clients.sonarr}, films' client ${x.clients.radarr}`)
    .join('; ');
}

/** What is waited for after the canary's linked import: a look with no mark (no clean days since Nov 27), or N clean days. */
const cleanDaysWords = () => (STAGE_CLOCK.stageACleanDays ? `${STAGE_CLOCK.stageACleanDays} clean days` : 'a look');

/** How far stage (a)'s clean days are (L5). */
export function cleanLine(c: CanaryRecord | null, r: CleanRecord | null, now: number): string {
  if (r?.provenAt) return `Stage (a): proven at ${new Date(r.provenAt).toISOString()} (the canary imported linked, then ${cleanDaysWords()} with no mark)`;
  if (c?.imported?.result !== 'linked') return 'Stage (a): proven once the canary is imported linked';
  const from = Math.max(c.imported.at, r?.lastBroken ?? 0);
  if (!STAGE_CLOCK.stageACleanDays) return `Stage (a): proven at the first look with no mark (the last mark ${new Date(from).toISOString()})`;
  return `Stage (a): clean since ${new Date(from).toISOString()} (${((now - from) / DAY_MS).toFixed(1)} of ${STAGE_CLOCK.stageACleanDays} days)`;
}

/** Where stage (b)'s turn-on is, or what it still waits for. */
export function stageBLine(r: StageBRecord | null, c: CleanRecord | null, label: (slug: string) => string): string {
  if (r) return `Stage (b): ${label(r.slug)} ${r.phase} since ${new Date(r.since).toISOString()}${r.why ? ` (${r.why})` : ''}`;
  return c?.provenAt ? 'Stage (b): to start at the next look' : 'Stage (b): waits for stage (a) proven';
}

/**
 * State now's "Placement per disk" (stage (b) on; no line before): the titles homed per disk in 7 days, where stage (c)
 * stands for each disk on its way in or joined, and the gate that holds the next hard disk now (`nextGate`: the disk of
 * stage (b) first, then the last disk that joined). Each disk's play starts are said beside it, not waited for (Nov 27).
 */
export function stageBGateLine(
  get: Get,
  disks: DiskEntry[],
  starts: { disks: { disk: string | null; n: number; medianMs: number | null; worstMs: number | null }[]; baseline: { stored: { medianMs: number; worstMs: number } | null } } | undefined,
  imports: { rows: { lib_disk: string | null; result: string; cause?: string | null; at: number }[] } | undefined,
  now: number,
): { machine: string; state: string; since?: string; detail?: string; broken: string[] } | null {
  const sb = get<StageBRecord>(STAGE_B_KEY);
  if (sb?.phase !== 'done') return null;
  const label = (slug: string) => diskLabel(slug, { extra: disks.map((x) => ({ slug: x.slug, root: x.root ?? '' })) });
  const log = (get<GateRows['log']>(PLACE_LOG_KEY) ?? []).filter((e) => e.disk);
  const week = log.filter((e) => now - e.at < 7 * DAY_MS);
  const per = new Map<string, number>();
  for (const e of week) per.set(e.disk!, (per.get(e.disk!) ?? 0) + 1);
  const homed = [...per].map(([d, n]) => `${label(d)} ${n}`).join(', ') || 'none';
  const base = starts?.baseline.stored ?? null;
  const sec = (ms: number | null) => `${((ms ?? 0) / 1000).toFixed(1)} s`;
  const c = get<StageCRecord>(STAGE_C_KEY);
  const rows: GateRows = { log, imports: imports?.rows ?? [] };
  const gate = nextGate({ stageB: sb, stageC: c, lastBroken: get<CleanRecord>(CLEAN_B_KEY)?.lastBroken ?? null, now, rows });
  const links = get<LinkRecords>(LINKS_KEY) ?? {};
  const parts = [`homed in 7 days: ${homed}`];
  for (const [slug, x] of Object.entries(c ?? {})) {
    const first = diskGate({ slug, kind: 'joined', anchor: x.joinedAt ?? x.since, lastBroken: null, now, rows }).firstLinkedAt;
    parts.push(`${label(slug)}: ${stageCDiskWords(x, first, links[slug]?.phase ?? null)}`);
  }
  if (gate) parts.push(`${label(gate.slug)}: gate to the next hard disk ${gate.missing.length ? `not yet (${gate.missing.join('; ')})` : 'met'}`);
  for (const x of disks.filter((d) => d.downloads === 'on' && !d.parked)) {
    const ps = starts?.disks.find((y) => y.disk === x.slug);
    if (!ps?.n) continue;
    parts.push(`${label(x.slug)} play starts: ${ps.n}, median ${sec(ps.medianMs)}, worst ${sec(ps.worstMs)}${base ? ` (Main's baseline ${sec(base.medianMs)}, worst ${sec(base.worstMs)})` : ''} (said, not waited for)`);
  }
  const inC = Object.entries(c ?? {});
  const state = inC.length ? `stage (c): ${label(sb.slug)} since stage (b); ${inC.map(([slug, x]) => `${label(slug)} ${x.phase === 'done' ? 'joined' : x.phase}`).join('; ')}` : 'stage (b) on, new titles by the most room';
  return { machine: 'Placement per disk', state, since: new Date(sb.since).toISOString(), detail: parts.join('; '), broken: [] };
}

/** The report's line of stage (c): each disk on its way in or joined (the gate is in State now's "Placement per disk"). */
function stageCSectionLine(get: Get, label: (slug: string) => string): string {
  const c = Object.entries(get<StageCRecord>(STAGE_C_KEY) ?? {});
  if (!c.length) return 'Stage (c): no other hard disk turned on yet (the gate is in State now, "Placement per disk")';
  const links = get<LinkRecords>(LINKS_KEY) ?? {};
  return `Stage (c): ${c.map(([slug, x]) => `${label(slug)} ${stageCDiskWords(x, null, links[slug]?.phase ?? null).replace(', no import on it yet', '')}`).join('; ')}`;
}

/** The report's lines of the stage. */
export function placementStageSection(get: Get, settings: Settings): string {
  const rec = get<StageRecord>(STAGE_KEY);
  if (!rec) return 'no stage turned on';
  const b = get<BindsRecord>(BINDS_KEY);
  return [
    `Stage: (${rec.stage}) since ${new Date(rec.since).toISOString()} (${rec.by})${settings.diskDownloads === false ? '; stopped by the kill switch (diskDownloads: false)' : ''}`,
    `Binds: ${bindsWords(b, get, Date.now())}${b ? ` (since ${new Date(b.since).toISOString()})` : ''}`,
    ...probeLines(get<ProbeRecord>(PROBE_KEY)),
    ...probePreviousLines(get<ProbeRecord>(PROBE_PREVIOUS_KEY)),
    ...linkLines(get<LinkRecords>(LINKS_KEY), settings),
    routingLine(get<CanaryRecord>(CANARY_KEY), get<CanaryWait>(CANARY_WAIT_KEY)),
    importLine(get<CanaryRecord>(CANARY_KEY)),
    plexLine(get<CanaryRecord>(CANARY_KEY)),
    cleanLine(get<CanaryRecord>(CANARY_KEY), get<CleanRecord>(CLEAN_KEY), Date.now()),
    stageBLine(get<StageBRecord>(STAGE_B_KEY), get<CleanRecord>(CLEAN_KEY), (slug) => diskLabel(slug, { extra: (settings.libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) })),
    ...(get<StageBRecord>(STAGE_B_KEY)?.phase === 'done' ? [stageCSectionLine(get, (slug) => diskLabel(slug, { extra: (settings.libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }))] : []),
    ...(get<StageBRecord>(STAGE_B_KEY) ? [tagRepairWords(get<TagRepairRecord>(TAG_REPAIR_KEY)), repointWords(get<RepointRecord>(REPOINT_KEY))] : []),
    `qBittorrent preferences: ${prefsWords(get<PrefsOutcome>(PREFS_KEY))}`,
    `Downloads per disk: ${disksWords(settings.libraryDisks ?? [])}`,
    `Download program: ${clientsWords(get<DiskProvisionOutcome>(DISKS_KEY), (slug) => diskLabel(slug, { extra: (settings.libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }))}`,
    ...(get<PerDisk>(PER_DISK_KEY) ? [`Torrents per disk: ${perDiskWords(get<PerDisk>(PER_DISK_KEY)!, (slug) => diskLabel(slug, { extra: (settings.libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }))}`] : []),
    `Back: ${seenWords(get<SeenRecord>(SEEN_KEY), (slug) => diskLabel(slug, { extra: (settings.libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }))}`,
  ].join('\n');
}
