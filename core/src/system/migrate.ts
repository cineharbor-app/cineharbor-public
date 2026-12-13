import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { STACK_DIR } from '../stack/layout.ts';
import { promisify } from 'node:util';
import type { StateStore } from '../discovery/candidates.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import { diskInfo, listDisks, volumeMounted, type Disk } from './disks.ts';
import { hardlinksWork } from './hardlinks.ts';
import { plexRunning, quitPlex, startPlex } from './plexapp.ts';

const run = promisify(execFile);

/**
 * Moves the whole library disk (e.g. an exFAT disk named "Media") to another disk formatted for the Mac, with
 * almost no downtime: everything is copied while the app and Plex keep running, then a short switch
 * stops the engines and Plex, copies what changed, takes the old disk offline and gives the new disk
 * the old one's name. All paths stay the same, so Plex, Sonarr, Radarr and qBittorrent need no changes.
 * Nothing is deleted from the old disk.
 */

export type MigratePhase = 'idle' | 'copying' | 'paused' | 'copied' | 'switching' | 'done' | 'error';

export interface MigrateState {
  phase: MigratePhase;
  source?: string;
  sourceName?: string;
  sourceDevice?: string;
  target?: string;
  targetName?: string;
  targetDevice?: string;
  totalBytes?: number;
  targetBaseBytes?: number;
  startedAt?: string;
  copiedAt?: string;
  finishedAt?: string;
  step?: string;
  error?: string;
  warning?: string;
  pid?: number;
  /** What the switch has done so far — so a switch cut off by a restart can be put back in order. */
  plexStopped?: boolean;
  pausedDownloads?: boolean;
  sourceOffline?: boolean;
  renamed?: boolean;
  /** The engines are held stopped by the switch (StackManager.hold). */
  engineHold?: boolean;
  /**
   * Volume UUIDs: /dev ids can change after a restart, and once the new disk took the old one's name
   * the path no longer says which disk is which.
   */
  sourceUuid?: string;
  targetUuid?: string;
  /**
   * The first copy: which run of rsync it is in (it is run again when it stopped early), and how much was
   * already on the new disk when that run began.
   */
  pass?: number;
  passBase?: number;
  /** The copy is waiting for one of the two disks to be connected again. */
  disksAway?: boolean;
  /** After the switch the old disk could not be given another name (two disks with one name). */
  oldNotRenamed?: boolean;
}

const HOLD = 'library_switch';
const GIB = 2 ** 30;
/** How many times the first copy is run again by itself after stopping early. */
const MAX_PASSES = 8;
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Names to try for the old disk once the new one took its name: "<name> old", and for a long name a short
 * form too — an exFAT (or FAT) label holds 11 characters at most, and renaming to a longer one fails.
 */
export function oldDiskNames(name: string): string[] {
  const full = `${name} old`;
  return full.length <= 11 ? [full] : [full, `${name.slice(0, 7).trimEnd()} old`];
}

/**
 * The mount point of a library copy's target, while that copy is not finished or put away: such a disk is
 * called "<name> 2" and has the library's folders, and must not be taken for the library disk under
 * another name (StackManager.notTheLibrary).
 */
export function copyTargetMount(s: Pick<MigrateState, 'phase' | 'target'>): string | null {
  return s.target && ['copying', 'copied', 'switching', 'error'].includes(s.phase) ? s.target : null;
}

export { diskInfo };

const KEY = 'migrate';
const SAMPLES = 'migrate.samples';
const EXCLUDE = ['._*', '.Spotlight-V100', '.fseventsd', '.Trashes', '.TemporaryItems', '.DocumentRevisions-V100', '.apdisk', '.cineharbor-link-test-*', '$RECYCLE.BIN', 'System Volume Information'];
const MAC_FORMATS = new Set(['apfs', 'hfs']);

/**
 * `hardlinks`: the source disk has them (APFS/HFS) — a file seeding in the downloads folder and the same
 * file in the library are one file there; without -H the copy would take twice the space.
 */
export function rsyncArgs(source: string, target: string, del: boolean, hardlinks = false): string[] {
  return ['-a', ...(hardlinks ? ['-H'] : []), ...(del ? ['--delete'] : []), ...EXCLUDE.flatMap((e) => ['--exclude', e]), `${source}/`, `${target}/`];
}

/**
 * The first copy runs while everything works: files appear, change and vanish (downloads), and rsync —
 * on recent macOS "openrsync", whose exit codes differ — may end with an error for that. It counts as
 * done when nearly everything arrived; the switch copies the rest with everything stopped, strictly.
 * An error code with much still missing is never "done" (a disk that dropped off ends rsync with 23 too).
 */
export function firstCopyOk(code: number | null, copiedBytes: number | undefined, totalBytes: number | undefined): boolean {
  if (code === 0) return true;
  if (code == null) return false; // killed (cancelled)
  return !!totalBytes && copiedBytes != null && copiedBytes >= totalBytes * 0.95;
}

/** The disk the library lives on (the longest mount point that contains it). */
export function sourceDisk(disks: Disk[], libraryRoot: string | null | undefined): Disk | null {
  if (!libraryRoot) return null;
  return disks.filter((d) => d.external && (libraryRoot === d.mountPoint || libraryRoot.startsWith(`${d.mountPoint}/`))).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0] ?? null;
}

/** Visible files/folders on a disk (system folders and dot files don't count). */
function visibleEntries(mount: string): string[] {
  try {
    return fs.readdirSync(mount).filter((n) => !n.startsWith('.') && !['$RECYCLE.BIN', 'System Volume Information'].includes(n));
  } catch {
    return [];
  }
}

export type TargetProblem = 'not_mac_format' | 'read_only' | 'not_empty' | 'too_small' | 'no_hardlinks';

export function targetProblem(t: Disk, source: Disk, entries: string[], hardlinks: boolean): TargetProblem | null {
  if (t.readOnly) return 'read_only';
  if (!MAC_FORMATS.has(t.fsType ?? '')) return 'not_mac_format';
  if (entries.length) return 'not_empty';
  if (t.availableBytes < source.usedBytes * 1.02) return 'too_small';
  if (!hardlinks) return 'no_hardlinks';
  return null;
}

const ok = (code: number | null) => code === 0 || code === 24; // 24 = files vanished while copying (normal while running)

export class LibraryMigration {
  /** Copied bytes over time, for the current speed. */
  /** The source disk's format (for -H), read when copying starts. */
  private sourceFs: string | null = null;

  constructor(
    private state: StateStore,
    private settings: SettingsStore,
    private stack: StackManager,
    private busy: () => string | null,
    private log: (m: string) => void,
  ) {}

  /** Mount points of the other library disks: they hold library items, never a move target. */
  private otherLibraryMounts(): string[] {
    return (this.settings.get().libraryDisks ?? []).map((d) => d.root.split('/').slice(0, 3).join('/'));
  }

  get(): MigrateState {
    return this.state.get<MigrateState>(KEY) ?? { phase: 'idle' };
  }

  private set(p: Partial<MigrateState>) {
    this.state.set(KEY, { ...this.get(), ...p });
  }

  /** Told about the moments worth a message to the owner (set by the server: a Telegram message). */
  notify: (event: 'copy_done' | 'copy_failed' | 'copy_disk_away' | 'switch_done' | 'switch_back', params?: { to?: string; name?: string }) => void = () => {};

  // The Mac's side and the waits (replaced in tests).
  private mounted = volumeMounted;
  private wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  /** How often a running rsync is looked at. */
  private poll = 5_000;
  /** Bytes on the new disk that the copy put there. */
  private copiedNow = async (): Promise<number | undefined> => (await this.status()).copiedBytes;

  /** The id of the volume mounted at a path right now (replaced in tests). */
  private uuidAt = async (mount: string): Promise<string | null> => (await diskInfo(mount)).uuid;

  /**
   * Are both disks really there? A path under /Volumes whose disk is gone is only an empty folder on the
   * Mac's own disk: a copy from it with --delete would empty the new disk, and a copy into it would fill
   * the Mac's disk with the library.
   */
  private bothMounted(): boolean {
    const s = this.get();
    return !!s.source && !!s.target && this.mounted(s.source) && this.mounted(s.target);
  }

  /**
   * Before a copy that deletes: null when both disks are there AND are the same two disks the copy began
   * with (by volume id). Names are not enough: after a disk dropped off and came back, or was renamed by
   * hand, the old disk's path can hold the new disk — and the copy would then delete from the library
   * itself whatever the half-copied disk lacks. A disk that cannot be identified is not trusted.
   */
  private async disksProblem(): Promise<'disk_not_connected' | 'disk_changed' | null> {
    if (!this.bothMounted()) return 'disk_not_connected';
    const s = this.get();
    for (const [mount, was] of [[s.source!, s.sourceUuid], [s.target!, s.targetUuid]] as const) {
      if (was && (await this.uuidAt(mount)) !== was) return 'disk_changed';
    }
    return null;
  }

  /**
   * Not while "Stop everything" is on: it is about to stop the engines and eject the disks, or already did.
   * (While everything is coming back — "starting" — nothing is stopped or about to be.)
   */
  private notWhileStopped(): void {
    const quiet = this.state.get<{ phase?: string }>('quiet.all')?.phase;
    if (quiet && quiet !== 'idle' && quiet !== 'starting') throw new Error('stop_everything_on');
  }

  /**
   * Not while the engines' host is being moved (stack/hostswitch.ts): it holds and starts the engines itself, and so
   * does the switch of a copy; and it refuses to begin while a copy runs, so neither may begin under the other.
   */
  private notWhileHostMoves(): void {
    const phase = this.state.get<{ phase?: string }>('host.switch')?.phase;
    if (phase && phase !== 'done') throw new Error('host_switch_running');
  }

  /**
   * Long work that runs on its own. A failure nobody caught must not be thrown into nothing (that stops
   * CineHarbor): it is logged, and `onFail` leaves a state the owner can act on.
   */
  private background(work: Promise<void>, onFail: (err: unknown) => Promise<void> | void): void {
    work.catch(async (err) => {
      this.log(`Library move: unexpected error — ${msg(err)}`);
      try {
        await onFail(err);
      } catch {
        /* the state itself cannot be saved: nothing more to do here */
      }
    });
  }

  private runCopy(attachTo?: number): void {
    this.background(this.copy(attachTo), (err) => {
      if (this.get().phase !== 'copying') return;
      this.set({ phase: 'error', error: `unexpected: ${msg(err)}` });
      this.notify('copy_failed');
    });
  }

  /** After a restart: a copy that was running continues; a switch that was cut off is reported. */
  async resume(): Promise<void> {
    const s = this.get();
    // Our rsync still running (it outlives CineHarbor)?
    const cmd = s.pid ? await run('ps', ['-p', String(s.pid), '-o', 'command=']).then((r) => r.stdout.trim()).catch(() => '') : '';
    const ours = /rsync/.test(cmd);
    // A process id from before a reboot may belong to some other program by now ("cancel" signals it): forgotten.
    if (s.pid && !ours) this.set({ pid: undefined });
    // The end of a switch (engines, then Plex, then the downloads) cut off by a restart: finished now, in
    // whatever phase the record is by now (a come-back never touches a copy or its rsync).
    if (s.phase !== 'switching' && (s.engineHold || s.plexStopped)) this.background(this.comeBack(), () => {});
    else if (s.pausedDownloads && s.phase !== 'switching') this.resumeLater();
    if (s.phase === 'switching') {
      // The cut-off switch's own copy deletes on the new disk what is gone from the old one: it must not go
      // on behind the recovery, nor end later into the result file of the next run.
      if (ours) await this.stopRsync(s.pid!);
      return this.recoverSwitch();
    }
    // The first copy: wait for it instead of starting over.
    if (s.phase === 'copying') this.runCopy(ours ? s.pid : undefined);
    else if (ours) this.killRsync(s.pid);
  }

  /**
   * CineHarbor stopped in the middle of a switch (the Mac restarted, an update…). Put things back in
   * order: if the new disk already took the old name, the move is done; otherwise the old disk comes
   * back. Plex and downloads are started again either way.
   */
  private async recoverSwitch(): Promise<void> {
    const s = this.get();
    const src = s.sourceUuid ?? s.sourceDevice;
    const tgt = s.targetUuid ?? s.targetDevice;
    // Did the new disk take the library's name? The flag is written right after the rename, so a restart in
    // that moment is told by the disk itself: it sits at the library's path, or carries its name.
    const newDisk = tgt && !s.renamed && s.sourceOffline ? await diskInfo(tgt) : null;
    const tookName = !!s.renamed || (!!newDisk && (newDisk.mountPoint === s.source || (!!newDisk.name && newDisk.name === s.sourceName)));
    if (tookName && tgt) {
      // The new disk had taken the name. After a restart either disk may have come up under it: the old
      // one gets "<name> old", the new one (found by its UUID) the library's name.
      const oldRenamed = await this.renameOld(src, s.sourceName!);
      if (!oldRenamed) this.set({ oldNotRenamed: true });
      await run('diskutil', ['mount', tgt]).catch(() => {});
      if ((await diskInfo(tgt)).mountPoint !== s.source) await run('diskutil', ['rename', tgt, s.sourceName!]).catch(() => {});
      for (let i = 0; i < 15 && (await diskInfo(tgt)).mountPoint !== s.source; i++) await new Promise((r) => setTimeout(r, 1000));
      if ((await diskInfo(tgt)).mountPoint === s.source) {
        this.set({ phase: 'done', step: undefined, finishedAt: new Date().toISOString() });
        this.log('Library move: the switch had finished renaming before CineHarbor stopped — done');
        this.notify('switch_done', { name: s.sourceName });
      } else {
        this.set({ phase: 'error', step: undefined, error: 'interrupted_check_disks' });
        this.log('Library move: the switch was cut off after renaming, and the new disk is not where the library should be — check the disks');
      }
    } else {
      if (s.sourceOffline && src) await run('diskutil', ['mount', src]).catch(() => {});
      this.set({ phase: 'copied', step: undefined, error: 'interrupted' });
      this.log('Library move: the switch was cut off — the old disk is back; you can switch again');
      this.notify('switch_back');
    }
    await this.comeBack();
  }

  /**
   * After a switch (done, rolled back or recovered): the engines start again first — downloads can only
   * be resumed in a running qBittorrent — then Plex, then the downloads the switch paused.
   */
  private async comeBack(): Promise<void> {
    const now = this.get();
    if (now.engineHold) await this.stack.release(HOLD).catch((err) => this.log(`Library move: the engines did not start (${err instanceof Error ? err.message : err})`));
    else this.stack.apply();
    if (now.plexStopped) await this.startPlex();
    // When the engines did not come up, the downloads cannot be resumed yet: the duty stays (it used to be dropped).
    const stillPaused = !!now.pausedDownloads && !(await this.resumeDownloads());
    // (A switch that began meanwhile owns these flags now; `switchNow` refuses while they are set, so this is a second line of defence.)
    if (this.get().phase === 'switching') return;
    this.set({ plexStopped: false, pausedDownloads: stillPaused, sourceOffline: false, renamed: false, engineHold: false });
    if (stillPaused) {
      this.log('Library move: downloads are still paused — they are resumed once the engines answer');
      this.resumeLater();
    }
  }

  /** Downloads paused by a switch and not resumed yet: tried again every minute (for a day at most). */
  private resumeLater(): void {
    const again = async () => {
      for (let i = 0; i < 24 * 60; i++) {
        await this.wait(60_000);
        const s = this.get();
        if (!s.pausedDownloads || s.phase === 'switching') return;
        if (await this.resumeDownloads()) {
          this.set({ pausedDownloads: false });
          this.log('Library move: downloads resumed');
          return;
        }
      }
    };
    this.background(again(), () => {});
  }

  private async pauseDownloads(): Promise<void> {
    const { pauseDownloads } = await import('../engines/pause.ts');
    await pauseDownloads(this.stack, this.state).catch(() => 0);
  }

  private async resumeDownloads(): Promise<boolean> {
    const { resumeDownloads } = await import('../engines/pause.ts');
    return resumeDownloads(this.stack, this.state).then(
      () => true,
      () => false,
    );
  }

  async status() {
    const s = this.get();
    const disks = await listDisks().catch(() => [] as Disk[]);
    const source = sourceDisk(disks, this.settings.get().libraryRoot);
    const inUse = this.otherLibraryMounts();
    const targets = source
      ? await Promise.all(
          disks
            .filter((d) => d.external && d.mountPoint !== source.mountPoint && !inUse.includes(d.mountPoint))
            .map(async (d) => {
              const writable = !d.readOnly && MAC_FORMATS.has(d.fsType ?? '');
              // Not told within its limit counts as no hard links: a disk that cannot be checked is not offered.
              const links = s.target === d.mountPoint || !writable ? false : (await hardlinksWork(d.mountPoint, 10_000)) === true;
              const problem = s.target === d.mountPoint ? null : targetProblem(d, source, visibleEntries(d.mountPoint), writable && links);
              return { name: d.name, mount: d.mountPoint, fsType: d.fsType, freeBytes: d.availableBytes, sizeBytes: d.sizeBytes, problem };
            }),
        )
      : [];
    const target = disks.find((d) => d.mountPoint === s.target);
    const copiedBytes = target && s.targetBaseBytes != null ? Math.max(0, target.usedBytes - s.targetBaseBytes) : undefined;
    // Speed over the last 10 minutes (the average since the start includes the slow file listing). The
    // samples are kept across restarts (an app update must not hide the speed again), and when the page
    // was closed for a while, the speed since the last sample (up to 2 hours back) is shown instead.
    let rateBps: number | undefined;
    if (copiedBytes != null && s.phase === 'copying') {
      const now = Date.now();
      const kept = (this.state.get<{ at: number; bytes: number }[]>(SAMPLES) ?? []).filter((x) => now - x.at < 2 * 3_600_000 && x.bytes <= copiedBytes);
      // One sample a minute is plenty; the last 2 hours.
      const samples = kept.length && now - kept[kept.length - 1].at < 60_000 ? kept : [...kept, { at: now, bytes: copiedBytes }];
      this.state.set(SAMPLES, samples.slice(-150));
      const first = samples.find((x) => now - x.at < 10 * 60_000 && now - x.at > 60_000) ?? [...samples].reverse().find((x) => now - x.at > 60_000);
      if (first) rateBps = Math.max(0, (copiedBytes - first.bytes) / ((now - first.at) / 1000));
    } else if (this.state.get(SAMPLES)) this.state.set(SAMPLES, null);
    return {
      ...s,
      pid: undefined,
      copiedBytes,
      rateBps,
      canRetry: this.canRetry(s),
      // While the copy waits for a disk: which one (by the name it must come back under).
      away: s.disksAway ? [s.source && !this.mounted(s.source) ? s.sourceName : null, s.target && !this.mounted(s.target) ? s.targetName : null].filter((x): x is string => !!x) : undefined,
      current: source ? { name: source.name, mount: source.mountPoint, fsType: source.fsType, usedBytes: source.usedBytes, hardlinks: MAC_FORMATS.has(source.fsType ?? '') } : null,
      targets,
    };
  }

  /**
   * What the last switch still has to bring back (the engines, Plex, the downloads). Kept when the card is
   * closed, the move cancelled or a new copy started: `resume()` finishes it after a restart, and an update
   * waits for it.
   */
  private duties(s: MigrateState): Partial<MigrateState> {
    return { ...(s.engineHold ? { engineHold: true } : {}), ...(s.plexStopped ? { plexStopped: true } : {}), ...(s.pausedDownloads ? { pausedDownloads: true } : {}) };
  }

  /** A start() being checked (two quick requests must not start two copies). */
  private starting = false;

  async start(targetMount: string): Promise<void> {
    if (this.starting) throw new Error('already_running');
    this.starting = true;
    try {
      await this.doStart(targetMount);
    } finally {
      this.starting = false;
    }
  }

  private async doStart(targetMount: string): Promise<void> {
    this.notWhileStopped();
    this.notWhileHostMoves();
    const s = this.get();
    if (s.phase === 'copying' || s.phase === 'switching') throw new Error('already_running');
    // The last switch is still bringing the engines and Plex back: a copy begun now would carry that duty
    // into a phase in which nothing finishes it after a restart.
    if (s.engineHold || s.plexStopped) throw new Error('coming_back');
    const disks = await listDisks();
    const source = sourceDisk(disks, this.settings.get().libraryRoot);
    const target = disks.find((d) => d.mountPoint === targetMount);
    if (!source) throw new Error('library_not_on_external_disk');
    if (!target || target.mountPoint === source.mountPoint) throw new Error('target_not_found');
    if (this.otherLibraryMounts().includes(target.mountPoint)) throw new Error('target_in_use');
    // "Could not tell" (a write macOS holds) is no: nothing is copied to a disk that could not be checked.
    const problem = targetProblem(target, source, visibleEntries(target.mountPoint), (await hardlinksWork(target.mountPoint)) === true);
    if (problem) throw new Error(problem);
    this.state.set(KEY, {
      ...this.duties(s),
      phase: 'copying',
      source: source.mountPoint,
      sourceName: source.name,
      sourceDevice: source.device,
      target: target.mountPoint,
      targetName: target.name,
      targetDevice: target.device,
      sourceUuid: (await diskInfo(source.device)).uuid ?? undefined,
      targetUuid: (await diskInfo(target.device)).uuid ?? undefined,
      totalBytes: source.usedBytes,
      targetBaseBytes: target.usedBytes,
      startedAt: new Date().toISOString(),
    } satisfies MigrateState);
    this.log(`Library move: copying ${source.mountPoint} → ${target.mountPoint}`);
    this.runCopy();
  }

  /** A first copy that failed can be carried on: rsync skips what is already on the new disk. */
  private canRetry(s: MigrateState): boolean {
    return s.phase === 'error' && !s.copiedAt && !!s.source && !!s.target;
  }

  /** "Try again" after a failed first copy (the new disk keeps what was copied; nothing is erased). */
  async retry(): Promise<void> {
    if (this.starting) throw new Error('already_running');
    this.starting = true;
    try {
      const s = this.get();
      if (!this.canRetry(s)) throw new Error('not_ready');
      if (s.engineHold || s.plexStopped) throw new Error('coming_back');
      this.notWhileStopped();
      if (!this.bothMounted()) throw new Error('disk_not_connected');
      // Still the same new disk, not another one that came up under its name?
      const uuid = s.targetUuid ? (await diskInfo(s.target!)).uuid : null;
      if (uuid && uuid !== s.targetUuid) throw new Error('target_not_found');
      if (!this.canRetry(this.get())) throw new Error('not_ready');
      this.set({ phase: 'copying', error: undefined, warning: undefined, pass: undefined, passBase: undefined });
      this.log(`Library move: trying the copy again, ${s.source} → ${s.target} (what is already there is skipped)`);
      this.runCopy();
    } finally {
      this.starting = false;
    }
  }

  /**
   * rsync runs on its own (detached, through a small shell that records its exit code), so a restart of
   * CineHarbor — an update — does not kill it: the copy carries on and is picked up again. Killing it on
   * every update made rsync list every file and restart the current one from scratch each time.
   */
  private runFiles() {
    const dir = path.join(STACK_DIR, 'migrate');
    fs.mkdirSync(dir, { recursive: true });
    return { exit: path.join(dir, 'rsync.exit'), err: path.join(dir, 'rsync.err') };
  }

  private rsync(del: boolean): Promise<{ code: number | null; err: string }> {
    const s = this.get();
    const f = this.runFiles();
    fs.rmSync(f.exit, { force: true });
    fs.writeFileSync(f.err, '');
    const hardlinks = MAC_FORMATS.has(this.sourceFs ?? '');
    const child = spawn('/bin/sh', ['-c', 'rsync "$@" 2>>"$CH_ERR"; echo $? > "$CH_EXIT"', 'sh', ...rsyncArgs(s.source!, s.target!, del, hardlinks)], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CH_ERR: f.err, CH_EXIT: f.exit },
    });
    child.unref();
    this.set({ pid: child.pid });
    return this.waitRsync(child.pid!);
  }

  /** Waits for the rsync started under this process group (also one started before a restart). */
  private async waitRsync(pid: number): Promise<{ code: number | null; err: string }> {
    const f = this.runFiles();
    // The shell makes the exit file and only then writes the code into it. A file that is there and still empty
    // is one being written: read as "no code", a copy that was going well stopped as failed, and a switch went
    // back to the old disk. So the wait is for the code itself, as long as the shell lives.
    const written = () => {
      try {
        return fs.readFileSync(f.exit, 'utf8').trim();
      } catch {
        return '';
      }
    };
    while (!/^\d+$/.test(written()) && alive(pid)) await new Promise((r) => setTimeout(r, this.poll));
    const text = written();
    const code = /^\d+$/.test(text) ? Number(text) : null; // the shell is gone and left no code: it was killed
    const err = (fs.existsSync(f.err) ? fs.readFileSync(f.err, 'utf8') : '').trim().split('\n').slice(-5).join('\n');
    if (this.get().pid === pid) this.set({ pid: undefined });
    return { code, err };
  }

  /** Stops a running rsync (its whole process group: the shell and rsync's two processes). */
  private killRsync(pid?: number) {
    if (!pid) return;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
  }

  /** Stops a running rsync and waits (some seconds at most) until it is gone. */
  private async stopRsync(pid: number): Promise<void> {
    this.killRsync(pid);
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 200));
    if (this.get().pid === pid) this.set({ pid: undefined });
  }

  private async readSourceFs() {
    const disks = await listDisks().catch(() => [] as Disk[]);
    this.sourceFs = disks.find((d) => d.mountPoint === this.get().source)?.fsType ?? null;
  }

  /** The newest copy() is the one that counts (an older one that is still waiting somewhere gives way). */
  private copyRun = 0;

  /** One run of rsync for the first copy; what was already copied when it began is remembered. */
  private async startPass(): Promise<{ code: number | null; err: string }> {
    this.set({ pass: (this.get().pass ?? 0) + 1, passBase: (await this.copiedNow()) ?? 0 });
    return this.rsync(false);
  }

  /**
   * The first copy, while everything keeps running. rsync is run again by itself when it stopped early
   * with a lot still to copy (a disk that dropped off for a moment, files that could not be read): it
   * skips what is already there.
   */
  private async copy(attachTo?: number): Promise<void> {
    const me = ++this.copyRun;
    const copying = () => this.copyRun === me && this.get().phase === 'copying';
    // With a disk not mounted rsync would fail (or copy nothing, or copy into a folder on the Mac's own
    // disk). Both are waited for; false when the copy was cancelled meanwhile.
    let waited = false;
    const disksBack = async () => {
      waited = false;
      while (copying() && !this.bothMounted()) {
        waited = true;
        if (!this.get().disksAway) {
          this.set({ disksAway: true });
          this.log('Library move: one of the two disks is not connected — the copy carries on when it is back');
          this.notify('copy_disk_away');
        }
        await this.wait(60_000);
      }
      if (copying() && this.get().disksAway) this.set({ disksAway: undefined });
      return copying();
    };
    for (;;) {
      // After a restart the disks may not be mounted yet.
      if (!(await disksBack())) return;
      await this.readSourceFs();
      let ran: { code: number | null; err: string };
      if (attachTo) {
        const pid = attachTo;
        attachTo = undefined;
        if (this.get().pass == null) this.set({ pass: 1 });
        ran = await this.waitRsync(pid);
        // The rsync we waited for ended without telling how (one from before this version, or killed):
        // not a failure — run it again (it skips what is already there), after the disks are checked again.
        if (ran.code === null) {
          if (!copying()) return;
          continue;
        }
      } else ran = await this.startPass();
      if (!copying()) return; // cancelled
      const { code, err } = ran;
      // It may have ended because a disk dropped off: what arrived can only be measured with both back.
      if (code !== 0 && !(await disksBack())) return;
      const wasAway = waited;
      const s = this.get();
      const copied = await this.copiedNow();
      if (!copying()) return;
      const done = firstCopyOk(code, copied, s.totalBytes);
      const gained = (copied ?? 0) - (s.passBase ?? 0);
      // Not done, and this run was cut short by a disk dropping off, or it did copy a real amount before it
      // stopped: another run (rsync skips what is already there). A run that fails with the disks in place
      // and nothing new copied is a failure to look at ("Try again" stays possible).
      if (!done && code !== null && (s.pass ?? 1) < MAX_PASSES && (wasAway || gained >= Math.max(GIB, (s.totalBytes ?? 0) * 0.001))) {
        const pct = s.totalBytes ? Math.round(((copied ?? 0) / s.totalBytes) * 100) : 0;
        this.log(`Library move: the copy stopped early (rsync ${code}: ${err.split('\n').pop()}) with ${pct}% copied — carrying on`);
        continue;
      }
      if (done) {
        // Files that changed or could not be read now (being written) are copied again by the switch.
        this.set({ phase: 'copied', copiedAt: new Date().toISOString(), warning: code ? err : undefined });
        this.log(`Library move: first copy finished${code ? ` (rsync ${code}: ${err.split('\n').pop()})` : ''} — ready to switch`);
        this.notify('copy_done', { to: s.targetName });
      } else {
        this.set({ phase: 'error', error: `rsync ${code}: ${err}` });
        this.log(`Library move: copy failed (${code}) ${err}`);
        this.notify('copy_failed');
      }
      return;
    }
  }

  cancel(): void {
    const s = this.get();
    if (s.phase === 'switching') throw new Error('switching');
    this.state.set(KEY, { phase: 'idle', ...this.duties(s) });
    this.killRsync(s.pid);
    this.log('Library move: cancelled (files already copied were left on the new disk)');
  }

  /** Clears a finished or failed move from the screen. */
  dismiss(): void {
    const s = this.get();
    if (['done', 'error', 'idle'].includes(s.phase)) this.state.set(KEY, { phase: 'idle', ...this.duties(s) });
  }

  private plexRunning = plexRunning;
  private quitPlex = quitPlex;
  private startPlex = startPlex;

  private async unmount(mount: string): Promise<string | null> {
    let last = '';
    for (let i = 0; i < 4; i++) {
      try {
        await run('diskutil', ['unmount', mount]);
        return null;
      } catch (err) {
        last = String((err as { stderr?: string }).stderr || err).trim();
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    // Which apps keep it busy, for the message.
    const users = await run('lsof', ['-Fc', '+D', mount], { timeout: 20_000 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? '').catch(() => '');
    const apps = [...new Set(users.split('\n').filter((l) => l.startsWith('c')).map((l) => l.slice(1)))].slice(0, 6);
    return `${last}${apps.length ? ` — in use by: ${apps.join(', ')}` : ''}`;
  }

  /**
   * Renames the old (unmounted) disk to "<name> old" (or a shorter form its format accepts); left unmounted
   * again. True when it has the new name; a failure is logged and shown with the finished move.
   */
  private async renameOld(device: string | undefined, name: string): Promise<boolean> {
    if (!device) return false;
    try {
      await run('diskutil', ['mount', device]);
      let given = '';
      let last: unknown = null;
      for (const candidate of oldDiskNames(name)) {
        try {
          await run('diskutil', ['rename', device, candidate]);
          given = candidate;
          break;
        } catch (err) {
          last = err;
        }
      }
      if (!given) throw last;
      await run('diskutil', ['unmount', device]).catch(() => {});
      this.log(`Library move: the old disk is now named "${given}" (disconnected; nothing on it was deleted)`);
      return true;
    } catch (err) {
      this.log(`Library move: could not rename the old disk (${err instanceof Error ? err.message : err}) — rename it yourself before connecting both disks at once`);
      await run('diskutil', ['unmount', device]).catch(() => {});
      return false;
    }
  }

  /** Short downtime: engines and Plex stop, the rest is copied, the new disk takes the old one's name. */
  async switchNow(): Promise<void> {
    const ready = () => {
      const s = this.get();
      if (s.phase !== 'copied') throw new Error('not_ready');
      // The switch before this one (rolled back, or cut off by a restart) is still bringing the engines and
      // Plex back: its end would overwrite this one's flags, and the engines would stay held.
      if (s.engineHold || s.plexStopped) throw new Error('coming_back');
      // A disk taken out on purpose: "Connected, start everything" during the switch would start Plex under
      // it, and the switch would go back after its downtime.
      if (this.state.get('disks.disconnected') || this.stack.holds().some((h) => h.startsWith('disk_disconnected:'))) throw new Error('disk_disconnected');
      const why = this.busy();
      if (why) throw new Error(why);
      this.notWhileStopped();
      this.notWhileHostMoves();
    };
    ready();
    // The copies of the switch delete on the new disk whatever is not on the old one: both disks must be
    // there, and be the same two disks (see disksProblem).
    const problem = await this.disksProblem();
    if (problem) throw new Error(problem);
    ready(); // the button pressed twice: only one switch begins
    this.set({ phase: 'switching', step: 'sync', error: undefined, warning: undefined });
    // doSwitch rolls back by itself; if even that fails, things are put in order like after a restart.
    this.background(this.doSwitch(), () => this.recoverSwitch());
  }

  private async doSwitch(): Promise<void> {
    const s = this.get();
    const step = (name: string) => {
      this.set({ step: name });
      this.log(`Library move: ${name}`);
    };
    const src = s.sourceUuid ?? s.sourceDevice;
    const tgt = s.targetUuid ?? s.targetDevice;
    const rollback = async (error: string) => {
      if (this.get().sourceOffline && src) await run('diskutil', ['mount', src]).catch(() => {});
      this.set({ phase: 'copied', step: undefined, error });
      await this.comeBack();
      this.log(`Library move: switch stopped, everything back on the old disk — ${error}`);
      this.notify('switch_back');
    };
    try {
      await this.readSourceFs();
      // 1. Downloads paused (they rewrite whole files, which the last copy would have to copy again), then
      //    what changed since the first copy is copied while everything still runs (short downtime).
      step('sync');
      // Already paused (by the owner, or by an earlier switch that could not resume them yet): left as it
      // is, and whose pause it is does not change. Otherwise the pause is noted before it is made, so that a
      // restart in the middle of it still resumes the downloads.
      if (!(await import('../engines/pause.ts')).downloadsPaused(this.state)) {
        this.set({ pausedDownloads: true });
        await this.pauseDownloads();
      }
      // A disk can drop off at any moment: checked again right before each copy that deletes (see disksProblem).
      let gone = await this.disksProblem();
      if (gone) return await rollback(gone);
      await this.rsync(true);
      // 2. Downtime starts.
      gone = await this.disksProblem();
      if (gone) return await rollback(gone);
      // The first copy can take long, and the engines were running all along: items being moved between
      // disks, or Organize, may have begun meanwhile (asked only at the tap until now). Stopping the engines
      // would cut them in the middle — the switch goes back instead (nothing was stopped yet).
      const working = this.busy();
      if (working) return await rollback(working);
      step('stopping');
      // Held, not just stopped: nothing (a button, a retry, a watchdog) starts the engines until the end.
      this.set({ engineHold: true });
      await this.stack.hold(HOLD);
      // Noted before Plex is quit (that can take a minute): a restart in the middle still starts it again.
      if (await this.plexRunning()) this.set({ plexStopped: true });
      // (Plex that came up between the two looks — starting at login after a reboot — is quit too: noted as well.)
      if (await this.quitPlex()) this.set({ plexStopped: true });
      step('final');
      gone = await this.disksProblem();
      if (gone) return await rollback(gone);
      const last = await this.rsync(true);
      if (!ok(last.code)) return await rollback(`copy_failed: rsync ${last.code} ${last.err}`);
      // 3. Old disk offline, new disk takes its name (same paths everywhere).
      step('unmount');
      // Noted before the old disk is taken offline: a restart right after it must mount it again (mounting
      // a disk that is mounted does nothing).
      this.set({ sourceOffline: true });
      const busy = await this.unmount(s.source!);
      if (busy) return await rollback(`source_busy: ${busy}`);
      step('rename');
      await run('diskutil', ['rename', s.target!, s.sourceName!]);
      this.set({ renamed: true });
      // The new disk must really be mounted at the library's path — a folder of that name is not enough.
      for (let i = 0; i < 15 && !this.mounted(s.source!); i++) await new Promise((r) => setTimeout(r, 1000));
      if (!this.mounted(s.source!) && tgt) {
        await run('diskutil', ['unmount', s.target!]).catch(() => {});
        await run('diskutil', ['mount', tgt]).catch(() => {});
      }
      if (!this.mounted(s.source!)) {
        await run('diskutil', ['rename', tgt ?? s.target!, s.targetName!]).catch(() => {});
        this.set({ renamed: false });
        return await rollback('rename_failed');
      }
      // 4. The old disk gets another name ("<name> old"): with two disks of the same name, whichever
      //    the Mac mounts first after a restart would be taken for the library — maybe the old one.
      const oldRenamed = await this.renameOld(src, s.sourceName!);
      // 5. Back up: engines, then Plex, then the downloads (see comeBack).
      step('starting');
      this.set({ phase: 'done', step: undefined, finishedAt: new Date().toISOString(), ...(oldRenamed ? {} : { oldNotRenamed: true }) });
      await this.comeBack();
      this.log(`Library move: done — the library now runs from the new disk (named "${s.sourceName}"); the old disk is offline`);
      this.notify('switch_done', { name: s.sourceName });
    } catch (err) {
      await rollback(err instanceof Error ? err.message : String(err));
    }
  }
}
