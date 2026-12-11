/**
 * "Move to a new Mac" — the old Mac's side (docs/STATE-MACHINES.md 11.20). The owner taps "Prepare for the move";
 * CineHarbor waits for no viewing, pauses new downloads (its own pause), takes a complete backup, writes down what
 * the new Mac must find again (the move manifest), stops the engines with a hold of its own, gives back the Plex
 * settings Core holds, quits Plex so its database is copied whole, and says ready. Then Apple's Migration Assistant
 * copies the whole user account, this data folder included.
 *
 *   idle → waiting (no viewing) → pausing → backup → stopping → plex → ready (handed over)
 *   any of waiting…plex, failed → undoing → idle;  ready → undoing (Undo the move) → idle
 *
 * The copy carries every stored value to the new Mac, the "handed over" mark too: so the mark names the old Mac
 * by its hardware id. A start on that same Mac with the mark set serves the web page only (system/handedover.ts):
 * no engines, no timers. A start on another Mac with a manifest is the arrival: the hold made here is let go and
 * the after-move checks begin (system/movechecks.ts).
 *
 * Each phase is saved before its work begins and every step can be done again, so a restart of Core in the
 * middle carries on where it was. Requests answer at once; the work runs in the minute tick, one at a time.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { STACK_DIR } from '../stack/layout.ts';
import { names, sitesLabel } from '../sites/index.ts';

export const PREPARE_KEY = 'move.prepare';
export const MANIFEST_KEY = 'move.manifest';
export const AFTER_KEY = 'move.after';
/** The engines' hold this machine owns (stack/holds.json). */
export const MOVE_HOLD = 'move_to_new_mac';
/** Its saved wait for no viewing (system/nowatch.ts), by key and by step. */
export const WAIT_KEY = 'move-to-new-mac';
export const WAIT_STEP = 'move.prepare';
/** A step that keeps failing for this long ends the preparation as failed (rule 7): the owner decides. */
export const TROUBLE_LIMIT_MS = 30 * 60_000;
/** An incomplete backup is tried this many times (one a minute) before the preparation fails. */
export const BACKUP_TRIES = 3;
/**
 * On the new Mac the move's pause is the move's for this long after the arrival at most: past it (or once a disk or
 * the torrent check failed) the pause is the owner's, and Home's Resume works. Nothing is held for ever.
 */
export const MOVE_PAUSE_MS = 60 * 60_000;

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export type PreparePhase = 'idle' | 'waiting' | 'pausing' | 'backup' | 'stopping' | 'plex' | 'ready' | 'failed' | 'undoing';
/** The phases in which the preparation is on its way (the owner can cancel). */
export const PREPARING: PreparePhase[] = ['waiting', 'pausing', 'backup', 'stopping', 'plex'];

export interface PrepareState {
  phase: PreparePhase;
  /** When "Prepare for the move" was tapped. */
  at?: number;
  /** When the phase began (State now and the card count from it). */
  phaseAt?: number;
  /** Downloads were already paused before: that pause is not this machine's, and is left as it is. */
  wasPaused?: boolean;
  /** The pause is being made: saved before it, so that a restart in between still knows the pause is this machine's. */
  pausing?: boolean;
  /** The pause made here (the time in "downloads.paused"): only that one is resumed. */
  pausedAt?: string;
  backupTries?: number;
  backupDir?: string;
  /** The engines' hold is (being) made by this machine: saved before the hold is asked for. */
  held?: boolean;
  // (The private sites' helper programs stopped here, and started again by an undo, are marked under the name the
  // installed site stores it by: `helperStopped` below.)
  /** Plex was running and is quit here (saved before it quits; started again by an undo or on the new Mac). */
  plexWasRunning?: boolean;
  plexStarted?: boolean;
  /** A step that failed and is tried again every minute: what failed, and since when. */
  error?: string;
  errorSince?: number;
  /** The preparation stopped: why (a code the card words), in which phase, and what was said. */
  failed?: { code: string; from: PreparePhase; at: number; detail?: string };
  /** Ready: this Mac (by its hardware id) handed over to a new one, at this time. */
  handedOver?: { uuid: string; at: number };
  /**
   * Core restarts itself into the handed-over page right after "ready": the first start after that keeps the outside
   * address running (an undo from away stays possible). Any later start of a handed-over Mac (a login after Migration
   * Assistant, a restart of the Mac) stops it: two Macs answering at one home address would split the owner's requests.
   */
  restartAsked?: number;
  /** An undo that could not resume the downloads for half an hour ended without it: the pause is the owner's (said on the card). */
  pauseLeft?: boolean;
}

/** What the new Mac must find again. Written in the backup phase, completed in the later ones. */
/**
 * The old Mac's torrents in the manifest. The private sites' torrents are listed under the installed site's stored name
 * (`names().manifestList`, read with `siteList`): the other Mac's Core, another version, reads it. A site may declare
 * that list here by its name.
 */
export interface ManifestTorrents {
  total: number;
  byCategory: Record<string, number>;
}

export interface MoveManifest {
  at: number;
  /** The old Mac's hardware id. */
  uuid: string;
  version: string;
  /** The old Mac's address on the home network (never printed; compared after the move). */
  lan: string | null;
  torrents: ManifestTorrents;
  /** How many torrents qBittorrent itself had saved (its BT_backup folder), counted once the engines were stopped. */
  resumeFiles?: number | null;
  sonarr: number | null;
  radarr: number | null;
  plex: { id: string; name: string; sections: { title: string; type: string; count: number }[] } | null;
  plexWasRunning?: boolean;
  /** Paired TVs and boxes: a name, a kind, and where they answer. */
  tvs: { name: string; kind: string; ip?: string; port?: number }[];
  disks: { root: string; name: string; uuid: string | null }[];
  settings: { channel: string; remote: boolean; telegram: boolean; libraryRoot: string | null };
  /** The pause made by the preparation (none: downloads were paused before, by the owner). */
  pausedAt: string | null;
  wasPaused: boolean;
  backupDir?: string;
}

/**
 * The manifest's list of the private sites' torrents, under its stored name. None there (a manifest written by a build
 * with no site, or by one that spells the list another way): an empty list.
 */
export const siteList = (m: Pick<MoveManifest, 'torrents'>): { hash: string; name: string }[] => (m.torrents as unknown as Record<string, { hash: string; name: string }[] | undefined>)[names().manifestList] ?? [];

/** The parts of the manifest that are counted (the rest is filled in by the machine). */
export type Counts = Omit<MoveManifest, 'at' | 'uuid' | 'version' | 'pausedAt' | 'wasPaused' | 'backupDir' | 'resumeFiles' | 'plexWasRunning'>;

/** The Mac's hardware id from `ioreg -rd1 -c IOPlatformExpertDevice`, or from `system_profiler SPHardwareDataType`. */
export function parseHardwareUuid(text: string): string | null {
  const m = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(text) ?? /Hardware UUID:\s*([0-9A-Fa-f-]{36})/.exec(text);
  return m ? m[1].toUpperCase() : null;
}

const tool = (file: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(file, args, { timeout: 15_000, maxBuffer: 1024 * 1024 }, (_e, out) => resolve(String(out ?? ''))));

/** This Mac's hardware id; null when it cannot be read (not a Mac, a tool that failed). "Not known" decides nothing. */
export async function readHardwareUuid(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  return parseHardwareUuid(await tool('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])) ?? parseHardwareUuid(await tool('/usr/sbin/system_profiler', ['SPHardwareDataType']));
}

/**
 * How Core starts (pure): `handed_over` (this Mac handed over; also when its id cannot be read, rule 5), `arrive`
 * (another Mac with a manifest: the move's arrival, also again when a start cut it off), or `normal`.
 */
export function startMode(p: { prepare: PrepareState | null; manifest: MoveManifest | null; after: { manifestAt?: number } | null; uuid: string | null; holds: string[] }): 'normal' | 'handed_over' | 'arrive' {
  const { prepare, manifest, after, uuid } = p;
  if (prepare?.phase === 'ready' && prepare.handedOver) return uuid === null || sameId(uuid, prepare.handedOver.uuid) ? 'handed_over' : 'arrive';
  const elsewhere = !!manifest?.uuid && !!uuid && !sameId(uuid, manifest.uuid);
  if (elsewhere && (after?.manifestAt !== manifest!.at || p.holds.includes(MOVE_HOLD))) return 'arrive';
  return 'normal';
}
const sameId = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/**
 * The arrival on the new Mac, before anything else starts (each part can be done again): the checks' record first
 * (the intent), the preparation's record ended, the Mac's own addresses learned on the old Mac forgotten, and the
 * engines' hold this machine made let go (only that reason).
 */
export function arrive(d: { state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void }; holdsFile?: string; log: (m: string) => void; now?: number }): void {
  const now = d.now ?? Date.now();
  const manifest = d.state.get<MoveManifest>(MANIFEST_KEY);
  const after = d.state.get<{ manifestAt?: number }>(AFTER_KEY);
  if (manifest && after?.manifestAt !== manifest.at) d.state.set(AFTER_KEY, { phase: 'checking', arrivedAt: now, manifestAt: manifest.at, checks: {} });
  const prep = d.state.get<PrepareState>(PREPARE_KEY);
  if (prep && prep.phase !== 'idle') d.state.set(PREPARE_KEY, { phase: 'idle' });
  // Where the TVs reached Plex on the old Mac: learned again from Plex's own list on this one.
  if (d.state.get('tv.serverAddresses')) d.state.set('tv.serverAddresses', null);
  removeHold(d.holdsFile ?? path.join(STACK_DIR, 'holds.json'));
  d.log(`Move to a new Mac: this is a new Mac (the move was prepared ${manifest ? new Date(manifest.at).toISOString() : 'at an unknown time'}); the engines start and the checks begin`);
}

/** Takes this machine's reason out of the engines' holds file (other reasons stay). */
export function removeHold(file: string): void {
  let holds: string[] = [];
  try {
    holds = JSON.parse(fs.readFileSync(file, 'utf8')) as string[];
  } catch {
    return;
  }
  if (!Array.isArray(holds) || !holds.includes(MOVE_HOLD)) return;
  fs.writeFileSync(file, JSON.stringify(holds.filter((h) => h !== MOVE_HOLD)));
}

export interface PrepareDeps {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  stack: { hold: (r: string) => Promise<void>; release: (r: string) => Promise<void>; holds: () => string[] };
  /** The engines answer (the backup and the counts need them). */
  ready: () => Promise<boolean>;
  setupComplete: () => boolean;
  /** Work the preparation must not cut (a library move, a rename, an erase, Organize, an update, a self-test…): its code, or null. */
  busy: () => string | null;
  /** The saved wait for no viewing (system/nowatch.ts); null: `nobody` is asked at every tick. */
  waits: { waitNoViewing: (key: string, step: string) => unknown } | null;
  nobody: () => boolean;
  pause: () => Promise<unknown>;
  resume: () => Promise<unknown>;
  backup: () => Promise<{ complete: boolean; errors: string[]; dir: string }>;
  counts: () => Promise<Counts>;
  /** qBittorrent's own saved torrents, counted on disk (null: not found). */
  resumeFiles: () => number | null;
  uuid: () => Promise<string | null>;
  /** The private sites' helper programs (containers of their own): stopped with the engines, started again by an undo. */
  stopHelpers: () => Promise<unknown>;
  startHelpers: () => void;
  /** Gives back the Plex settings Core holds (a library copy's, kept by mistake): throws when Plex did not take them. */
  plexBack: () => Promise<void>;
  plexRunning: () => Promise<boolean>;
  /** The running version is still on trial (`Updater.onTrial`): a restart now could roll it back after the handover. */
  onTrial: () => boolean;
  quitPlex: () => Promise<unknown>;
  startPlex: () => Promise<unknown>;
  /** Ends Core (launchd starts it again): into the handed-over page, or back from it. */
  restart: () => void;
  version: string;
  log: (m: string) => void;
  now?: () => number;
}

/** A promise with a limit (the work itself goes on; its end is no longer waited for). */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what} did not end in ${Math.round(ms / 60_000)} minutes`)), ms)))]).finally(() => clearTimeout(timer));
}

export class MovePrepare {
  private chain: Promise<unknown> = Promise.resolve();
  private queued: Promise<void> | null = null;
  /** What runs right now (a step can take minutes). */
  working: PreparePhase | null = null;
  limits = { hold: 10 * 60_000, release: 45 * 60_000, backup: 10 * 60_000, counts: 3 * 60_000, plex: 2 * 60_000, helpers: 60_000 };
  /** How long after "ready" Core restarts into the handed-over page (the answer gets out first). */
  restartAfterMs = 3_000;

  constructor(private d: PrepareDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }
  get(): PrepareState {
    return this.d.state.get<PrepareState>(PREPARE_KEY) ?? { phase: 'idle' };
  }
  private save(s: PrepareState): PrepareState {
    this.d.state.set(PREPARE_KEY, s);
    return s;
  }
  private serial<R>(fn: () => Promise<R>): Promise<R> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }
  private pausedAtNow = () => this.d.state.get<{ at?: string }>('downloads.paused')?.at;
  private to(s: PrepareState, phase: PreparePhase, extra: Partial<PrepareState> = {}): PrepareState {
    const next: PrepareState = { ...s, ...extra, phase, phaseAt: this.now() };
    delete next.error;
    delete next.errorSince;
    return this.save(next);
  }

  /** "Prepare for the move": refused with a code while other work runs; a second tap changes nothing. */
  async start(): Promise<void> {
    if (!this.d.setupComplete()) throw new Error('setup_not_complete');
    await this.serial(async () => {
      const cur = this.get();
      if (cur.phase !== 'idle') return;
      const busy = this.d.busy();
      if (busy) throw new Error(busy);
      const t = this.now();
      this.save({ phase: 'waiting', at: t, phaseAt: t });
      this.d.waits?.waitNoViewing(WAIT_KEY, WAIT_STEP);
      this.d.log('Move to a new Mac: preparing (waiting until nobody watches)');
    });
    void this.tick().catch(() => {});
  }

  /** The saved wait for no viewing ended (its step): the preparation goes on. */
  async afterViewing(): Promise<void> {
    await this.serial(async () => {
      const s = this.get();
      if (s.phase === 'waiting') this.to(s, 'pausing');
    });
    void this.tick().catch(() => {});
  }

  /** Cancel (on its way or failed), or undo a handover that Core has not yet restarted from. */
  async cancel(): Promise<void> {
    await this.serial(async () => {
      const s = this.get();
      if (s.phase === 'idle' || s.phase === 'undoing') return;
      const next: PrepareState = { ...s, phase: 'undoing', phaseAt: this.now() };
      delete next.failed;
      delete next.handedOver;
      delete next.restartAsked;
      delete next.error;
      delete next.errorSince;
      this.save(next);
      this.d.log('Move to a new Mac: cancelled — everything starts again');
    });
    void this.tick().catch(() => {});
  }

  /** "Try again" after a failure: back to the phase that failed. */
  async retry(): Promise<void> {
    await this.serial(async () => {
      const s = this.get();
      if (s.phase !== 'failed' || !s.failed) return;
      const busy = this.d.busy();
      if (busy) throw new Error(busy);
      const next: PrepareState = { ...s, phase: s.failed.from, phaseAt: this.now(), backupTries: 0 };
      delete next.failed;
      this.save(next);
    });
    void this.tick().catch(() => {});
  }

  /** Every minute and after a request: carries the phase on. One at a time; ticks asked meanwhile join the one waiting. */
  tick(): Promise<void> {
    return (this.queued ??= this.serial(async () => {
      this.queued = null;
      const s = this.get();
      if (s.phase === 'idle' || s.phase === 'ready' || s.phase === 'failed') return;
      this.working = s.phase;
      try {
        await this.step(s);
      } catch (err) {
        this.trouble(err);
      } finally {
        this.working = null;
      }
    }));
  }

  /** A step failed: tried again at the next tick; after `TROUBLE_LIMIT_MS` of failing, the preparation fails. */
  private trouble(err: unknown, code = 'step_failed'): void {
    const s = this.get();
    if (!PREPARING.includes(s.phase) && s.phase !== 'undoing') return;
    const since = s.errorSince ?? this.now();
    const what = msg(err);
    // The steps' own errors begin with a code ("engines_not_ready: …"); anything else is a failed step.
    const own = /^([a-z_]+):/.exec(what)?.[1];
    if (s.phase !== 'undoing' && this.now() - since >= TROUBLE_LIMIT_MS) return this.fail(s, own ?? code, what);
    if (s.error !== what) this.d.log(`Move to a new Mac: ${s.phase}: ${what} — tried again in a minute`);
    this.save({ ...s, error: what, errorSince: since });
  }

  private fail(s: PrepareState, code: string, detail?: string): void {
    const next: PrepareState = { ...s, phase: 'failed', phaseAt: this.now(), failed: { code, from: s.phase, at: this.now(), ...(detail ? { detail: detail.slice(0, 300) } : {}) } };
    delete next.error;
    delete next.errorSince;
    this.save(next);
    this.d.log(`Move to a new Mac: stopped in ${s.phase} (${code}${detail ? `: ${detail}` : ''}) — the owner can try again or cancel`);
  }

  private async step(s: PrepareState): Promise<void> {
    switch (s.phase) {
      case 'waiting':
        // The saved wait carries it on; one dropped by a restart in the middle of its step is saved again.
        if (this.d.waits) this.d.waits.waitNoViewing(WAIT_KEY, WAIT_STEP);
        else if (this.d.nobody()) this.to(s, 'pausing');
        return;
      case 'pausing':
        return this.pausing(s);
      case 'backup':
        return this.backingUp(s);
      case 'stopping':
        return this.stopping(s);
      case 'plex':
        return this.plex(s);
      case 'undoing':
        return this.undoing(s);
    }
  }

  private async pausing(s: PrepareState): Promise<void> {
    const busy = this.d.busy();
    if (busy) throw new Error(`${busy}: waiting for it to end`);
    if (!(await this.d.ready())) throw new Error('engines_not_ready: the engines do not answer');
    if (!s.pausing && s.pausedAt === undefined) s = this.save({ ...s, pausing: true, wasPaused: !!this.pausedAtNow() });
    if (!s.wasPaused && !this.pausedAtNow()) await this.d.pause();
    const at = this.pausedAtNow();
    if (!s.wasPaused && !at) throw new Error('pause_failed: the downloads did not pause');
    // Read again after the wait (rule 3): a cancel may have come first.
    const now = this.get();
    if (now.phase !== 'pausing') return;
    const next = this.to(now, 'backup', s.wasPaused ? {} : { pausedAt: at });
    delete next.pausing;
    this.save(next);
    this.d.log(`Move to a new Mac: ${s.wasPaused ? 'downloads were paused already (left as they are)' : 'new downloads paused'}; taking a backup`);
  }

  private async backingUp(s: PrepareState): Promise<void> {
    if (!(await this.d.ready())) throw new Error('engines_not_ready: the engines do not answer');
    const uuid = await this.d.uuid();
    if (!uuid) throw new Error('uuid_unknown: this Mac\'s hardware id could not be read');
    const b = await within(this.d.backup(), this.limits.backup, 'the backup');
    let now = this.get();
    if (now.phase !== 'backup') return;
    if (!b.complete) {
      const tries = (now.backupTries ?? 0) + 1;
      if (tries >= BACKUP_TRIES) return this.fail(now, 'backup_incomplete', b.errors.join('; '));
      this.save({ ...now, backupTries: tries, error: `backup_incomplete: ${b.errors.join('; ')}`, errorSince: now.errorSince ?? this.now() });
      return;
    }
    const counts = await within(this.d.counts(), this.limits.counts, 'counting what is there');
    now = this.get();
    if (now.phase !== 'backup') return;
    const manifest: MoveManifest = { at: this.now(), uuid, version: this.d.version, ...counts, pausedAt: now.pausedAt ?? null, wasPaused: !!now.wasPaused, backupDir: b.dir };
    this.d.state.set(MANIFEST_KEY, manifest);
    const next = this.to(now, 'stopping', { backupDir: b.dir });
    delete next.backupTries;
    this.save(next);
    this.d.log(`Move to a new Mac: backup taken and the manifest written (${counts.torrents.total} torrents, ${siteList(counts).length} from ${sitesLabel()}); stopping the engines`);
  }

  private async stopping(s: PrepareState): Promise<void> {
    // Saved before the hold is asked for (rule 1): a restart in the middle still knows the hold is this machine's.
    if (!s.held) s = this.save({ ...s, held: true });
    // Asked again also when the reason is on file already: a restart may have cut the stop itself.
    await within(this.d.stack.hold(MOVE_HOLD), this.limits.hold, 'stopping the engines');
    if (!helperStopped(s)) {
      s = this.save({ ...this.get(), [names().helperStopped]: true });
      // A helper keeps trying by itself when docker does not answer: not waited for long.
      await within(this.d.stopHelpers(), this.limits.helpers, "stopping the sites' helper programs").catch(() => {});
    }
    const manifest = this.d.state.get<MoveManifest>(MANIFEST_KEY);
    if (manifest) this.d.state.set(MANIFEST_KEY, { ...manifest, resumeFiles: this.d.resumeFiles() });
    const now = this.get();
    if (now.phase !== 'stopping') return;
    this.to(now, 'plex');
    this.d.log('Move to a new Mac: engines stopped; giving back the Plex settings and quitting Plex');
  }

  private async plex(s: PrepareState): Promise<void> {
    await within(this.d.plexBack(), this.limits.plex, 'giving back the Plex settings');
    if (s.plexWasRunning === undefined) s = this.save({ ...this.get(), plexWasRunning: await this.d.plexRunning() });
    if (s.plexWasRunning && (await this.d.plexRunning())) {
      await this.d.quitPlex();
      if (await this.d.plexRunning()) throw new Error('plex_not_quit: Plex did not quit');
    }
    const uuid = await this.d.uuid();
    const manifest = this.d.state.get<MoveManifest>(MANIFEST_KEY);
    if (!uuid) throw new Error('uuid_unknown: this Mac\'s hardware id could not be read');
    // A version still proving itself rolls back if its starts fail: not handed over in the middle of that (tried next minute).
    if (this.d.onTrial()) throw new Error('update_on_trial: the new version of CineHarbor is still on trial');
    if (!manifest) return this.fail(this.get(), 'manifest_missing');
    if (!sameId(uuid, manifest.uuid)) return this.fail(this.get(), 'uuid_changed');
    this.d.state.set(MANIFEST_KEY, { ...manifest, plexWasRunning: !!s.plexWasRunning });
    const now = this.get();
    if (now.phase !== 'plex') return;
    const t = this.now();
    this.to(now, 'ready', { handedOver: { uuid, at: t }, restartAsked: t });
    this.d.log('Move to a new Mac: ready — this Mac is handed over; Core restarts to show only the handed-over page');
    const timer = setTimeout(() => this.d.restart(), this.restartAfterMs);
    timer.unref?.();
  }

  private async undoing(s: PrepareState): Promise<void> {
    if (this.d.stack.holds().includes(MOVE_HOLD)) await within(this.d.stack.release(MOVE_HOLD), this.limits.release, 'starting the engines');
    if (s.plexWasRunning && !s.plexStarted) {
      if (!(await this.d.plexRunning())) await this.d.startPlex();
      s = this.save({ ...this.get(), plexStarted: true });
    }
    if (helperStopped(s)) {
      this.d.startHelpers();
      s = this.save({ ...this.get(), [names().helperStopped]: false });
    }
    // Only the pause made here, and only while it is still that one (the owner may have paused again since). A pause
    // cut off in the making (`pausing`, no time noted yet) is this machine's when one stands now and none stood before.
    const now = this.pausedAtNow();
    const ours = !s.wasPaused && !!now && (s.pausedAt ? now === s.pausedAt : !!s.pausing);
    let pauseLeft = false;
    if (ours) {
      if (await this.d.ready()) await this.d.resume();
      else if (s.errorSince !== undefined && this.now() - s.errorSince >= TROUBLE_LIMIT_MS) pauseLeft = true;
      else throw new Error('engines_not_ready: waiting for the engines to resume the downloads');
    }
    if (this.get().phase !== 'undoing') return;
    // An undone move leaves no manifest: a later copy to another Mac without a new preparation is no arrival.
    this.d.state.set(MANIFEST_KEY, null);
    this.save(pauseLeft ? { phase: 'idle', pauseLeft: true } : { phase: 'idle' });
    this.d.log(pauseLeft ? 'Move to a new Mac: undone, but the engines did not answer for half an hour — the downloads stay paused for the owner to resume' : 'Move to a new Mac: undone — everything runs again on this Mac');
  }
}

/**
 * "Undo the move" on a handed-over Mac (its page only, no machine runs there): the record goes to `undoing` (the
 * mark is gone with it), and Core restarts into its full self, where the preparation's tick finishes the undo.
 */
export function undoHandover(state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void }, now = Date.now()): boolean {
  const s = state.get<PrepareState>(PREPARE_KEY);
  if (s?.phase !== 'ready') return false;
  const next: PrepareState = { ...s, phase: 'undoing', phaseAt: now };
  delete next.handedOver;
  delete next.restartAsked;
  state.set(PREPARE_KEY, next);
  return true;
}

/** Whether this machine owns the downloads' pause now (Home's Resume is refused meanwhile). */
export function movePausing(get: <T>(k: string) => T | null, now = Date.now()): boolean {
  const at = get<{ at?: string }>('downloads.paused')?.at;
  if (!at) return false;
  const p = get<PrepareState>(PREPARE_KEY);
  if (p && [...PREPARING, 'failed', 'ready'].includes(p.phase) && (p.pausing || p.pausedAt === at)) return true;
  const after = get<{ phase?: string; pauseResumed?: unknown; arrivedAt?: number; checks?: Record<string, { status?: string } | undefined> }>(AFTER_KEY);
  const m = get<MoveManifest>(MANIFEST_KEY);
  if (after?.phase !== 'checking' || after.pauseResumed || !m?.pausedAt || m.pausedAt !== at) return false;
  // Never for ever: a failed disk or torrent check, or an hour after the move, and the pause is the owner's.
  if (after.checks?.disks?.status === 'failed' || after.checks?.torrents?.status === 'failed') return false;
  return now - (after.arrivedAt ?? 0) <= MOVE_PAUSE_MS;
}

/** qBittorrent's own saved torrents (`*.fastresume` in its BT_backup folder, found under its config folder). */
export function countResumeFiles(configDir: string): number | null {
  const find = (dir: string, depth: number): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) if (e.isDirectory() && e.name === 'BT_backup') return path.join(dir, e.name);
    if (depth <= 0) return null;
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) {
      const f = find(path.join(dir, e.name), depth - 1);
      if (f) return f;
    }
    return null;
  };
  const bt = find(configDir, 3);
  if (!bt) return null;
  try {
    return fs.readdirSync(bt).filter((n) => n.endsWith('.fastresume')).length;
  } catch {
    return null;
  }
}

/** Other machines refuse to begin while the move prepares or undoes itself (its steps stop the engines and Plex). */
export function moveMacBusy(get: <T>(k: string) => T | null): 'move_preparing' | null {
  const phase = get<PrepareState>(PREPARE_KEY)?.phase;
  return phase && ([...PREPARING, 'undoing'] as PreparePhase[]).includes(phase) ? 'move_preparing' : null;
}

/** Whether a start must ask this Mac's hardware id: only when a move was prepared here or copied here (no tool runs otherwise). */
export function needsHardwareId(p: { prepare: { phase?: string } | null; manifest: MoveManifest | null }): boolean {
  return p.prepare?.phase === 'ready' || !!p.manifest;
}

/** The mark that the preparation stopped the sites' helper programs, read under the name the installed site stores it by. */
const helperStopped = (p: object | null): boolean => !!(p as Record<string, unknown> | null)?.[names().helperStopped];

/** The move stopped a site's helper program and is not over: a start of Core leaves it stopped (the move starts it again on undo). */
export function helpersHeldByMove(p: object | null): boolean {
  return !!p && (p as { phase?: string }).phase !== 'idle' && helperStopped(p);
}
