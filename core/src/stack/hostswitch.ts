/**
 * The engines moved from one host to the other: the machine that takes a Mac still on OrbStack to Docker Desktop.
 * Built on 1 December 2026 as a one-tap switch both ways (the owner tried both under download load); on 10 December
 * 2026 the owner removed OrbStack ("remove OrbStack entirely: code, the switch button, the words"). Nothing switches to
 * OrbStack any more, and no tap begins a switch: Core begins it itself (`leaveTick`) on a Mac whose engines still run
 * on OrbStack (an install from before), once Docker Desktop is on that Mac and nothing makes it a bad moment (below,
 * `leaving`). Without Docker Desktop the engines keep running on OrbStack, untouched, and Home and Settings say what the
 * owner of that Mac must do. The table of the two hosts is stack/hosts.ts; this is the move itself.
 *
 * The rule that never breaks: never both hosts with CineHarbor's containers at once. Two download programs seeding the
 * same files would corrupt them and announce twice to the private tracker. So:
 *  - `stopping`: the engines are held (`host_switch`, the engines' own stop), then every container of CineHarbor on the
 *    old host is removed (`compose down`, then whatever else is named `cineharbor-…`: a private site's helper, a probe). Removed,
 *    not stopped: either app opens by itself at the Mac's login, and a stopped container with "unless stopped" may
 *    still be started by a later `up` on that host; a removed one cannot come back by itself. The list is read again
 *    afterwards: one still running ends the switch there (the engines start again on the old host).
 *  - `quitting`: the old app is quit (its own processes, by their place inside its folder: TERM, then KILL), and only
 *    when its processes are known gone does the new host open. Not known, or still there: the switch ends there.
 *  - `starting`: the choice is saved (`host.engine` = the new host), then the new app is opened and its docker waited
 *    for (10 minutes; Docker Desktop's first run waits for the owner to accept its terms on the Mac). The docker that
 *    answers must say it is the new host.
 *  - `up`: the hold is let go and the engines' own start runs on the new host (the first time it downloads the images:
 *    a few GB). 35 minutes at most.
 *  - `done`, outcome `switched`. A failure at `starting` or `up` → `rolling_back`: the engines held again, every
 *    container on the new host removed, the new app quit, the choice back, the old app opened, the hold let go.
 * And the engines' start itself refuses a docker that says it is the other host (`StackManager.hostCheck`), and a
 * watch every 5 minutes removes CineHarbor's containers from the host that is not chosen and quits it, should it ever
 * find them running there (the owner opened it by hand with an old copy of the containers, say).
 *
 * Saved before every step (`host.switch`, rule 1): a restart of Core in any phase carries on from that phase (each
 * step can be taken again: a hold that is there, a down of nothing, a quit of a quit app, an open of an open one).
 * One switch at a time (rule 4): a second begin for the same host joins it, any other is refused. Every wait has its
 * limit (rule 7). It runs in the background (rule 8). A move that went back is begun again once Docker Desktop answers
 * (its owner opened it on the Mac), an hour at least after the engines came back; after two that went back, only on a
 * tap of that Mac's owner (`moveNow`). On a Mac whose OrbStack runs anything else besides CineHarbor (its own Linux
 * machines, other containers), the move quits all of it: there it waits for that owner's tap too.
 *
 * The Mac's side (`mac`) is a private member that tests replace: a test never runs osascript, open, ps or docker.
 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { eraseHolds } from '../system/diskeraserules.ts';
import { docker as runDocker, dockerReady, hostKnownClear, noteHostCleared } from './docker.ts';
import { chosenHostId, HOSTS, hostApp, hostInstalled, hostOfDaemon, otherHost, setChosenHost, type HostId } from './hosts.ts';
import { pidsInside } from './hostrestart.ts';
import { COMPOSE_FILE } from './layout.ts';

export const SWITCH_KEY = 'host.switch';
/** The move off OrbStack's own record (`LeaveRecord`): its tries, the owner's tap, the last look at what else runs in OrbStack. */
export const LEAVE_KEY = 'host.leave';
/** The last look at the host that is not chosen (the watch). */
export const OTHER_KEY = 'host.other';
export const HOLD = 'host_switch';

export type SwitchPhase = 'stopping' | 'quitting' | 'starting' | 'up' | 'rolling_back' | 'done';
export type SwitchOutcome = 'switched' | 'rolled_back' | 'failed';

export interface HostSwitchRecord {
  from: HostId;
  to: HostId;
  phase: SwitchPhase;
  /** When it was asked, and when the phase now began. */
  at: number;
  phaseAt: number;
  /** Why it did not end as asked (fixed words). */
  why?: string;
  outcome?: SwitchOutcome;
  /** The phase at which it failed (`rolling_back` and after). */
  failedAt?: SwitchPhase;
  /** Each step in fixed words, with its seconds from `at`. */
  steps: string[];
  endedAt?: number;
  /** Carried on after a restart of Core, at this time. */
  resumed?: number;
  /**
   * Ended with the engines held (the new host could not be cleared or quit, so the old one was not opened): Core keeps
   * trying to open the chosen host and let go of the hold, remote access first (`retryTick`).
   */
  retry?: { tries: number; nextAt: number; lastAt?: number; recoveredAt?: number; toldAt?: number };
  /** The new host's docker answered during this switch (from then on the engines may have been made there). */
  toAnswered?: boolean;
  /** Begun by Core itself: the move off OrbStack (every switch since 10 December 2026; the owner's taps had none). */
  auto?: true;
}

/** How long each phase may take before State now marks it (each step inside has its own, shorter limit). */
export const PHASE_LIMIT_MS: Record<Exclude<SwitchPhase, 'done'>, number> = {
  stopping: 45 * 60_000,
  quitting: 5 * 60_000,
  starting: 12 * 60_000,
  up: 40 * 60_000,
  rolling_back: 70 * 60_000,
};
/** A start of the engines still running on a host that is being cleared (image pulls, `compose up`) is waited for this long. */
export const START_SETTLE_MS = 15 * 60_000;
/** A start of a private site's helper program already asking docker is waited for this long. */
export const HELPERS_SETTLE_MS = 60_000;
/** A host whose docker did not answer, quit and opened again: its docker gets this long. */
export const REVIVE_WAIT_MS = 5 * 60_000;
/** The remote-access tunnel's own start (its image may have to be downloaded first). */
export const TUNNEL_LIMIT_MS = 10 * 60_000;
/** After a switch that left the engines held: the next tries to open the chosen host, 10 minutes apart, then an hour. */
export const RETRY_FAST_MS = 10 * 60_000;
export const RETRY_SLOW_MS = 60 * 60_000;
export const RETRY_FAST_TRIES = 6;
const TUNNEL = 'cineharbor-cloudflared';
/** The engines' own stop (it first waits for a start on its way). */
export const HOLD_LIMIT_MS = 10 * 60_000;
/** `compose down` and each removal. */
export const DOWN_LIMIT_MS = 3 * 60_000;
export const LIST_LIMIT_MS = 20_000;
export const QUIT_ASK_MS = 20_000;
export const STOP_ASK_MS = 60_000;
export const QUIT_WAIT_MS = 60_000;
export const TERM_WAIT_MS = 10_000;
export const KILL_WAIT_MS = 5_000;
export const OPEN_ASK_MS = 120_000;
/** The new host's docker must answer within this of its open; the app is asked to open again every 90 s meanwhile. */
export const DOCKER_WAIT_MS = 10 * 60_000;
export const OPEN_AGAIN_MS = 90_000;
/** The engines' start on the new host, its first image downloads included. */
export const ENGINES_WAIT_MS = 35 * 60_000;
/** A start in error, with no start on its way, this long: it is not coming up (its own tries are 2 minutes apart, 3 of them). */
export const ENGINES_ERROR_MS = 8 * 60_000;
/** The watch of the host that is not chosen. */
export const WATCH_EVERY_MS = 5 * 60_000;
/** The move off OrbStack is not begun in Core's first minutes: a restart (an update, say) settles first. */
export const LEAVE_AFTER_START_S = 5 * 60;
/**
 * A move off OrbStack that went back is begun again at the earliest this long after the engines came back, and only
 * when Docker Desktop's docker answers then (its owner opened it on the Mac: the roll-back quit it).
 */
export const LEAVE_SOON_MS = 3_600_000;
/**
 * Tries of the move begun by Core itself, at most (the owner, 10 December 2026: "stop after two automatic tries that
 * went back"). Each try stops the downloads and seeding for minutes; one that cannot work would do so every day.
 */
export const LEAVE_TRIES = 2;
/** While the move waits for the owner's tap because OrbStack runs other things: they are looked at again this often. */
export const OTHERS_LOOK_EVERY_MS = 30 * 60_000;
/** While a failed move leaves the engines held: Telegram is told again this long after it was last told. */
export const HELD_TELL_EVERY_MS = 24 * 3_600_000;
/** How often the move asks Docker Desktop's docker while it waits for a try again. */
const LEAVE_ASK_EVERY_MS = 5 * 60_000;
const POLL_MS = 5_000;
const KEEP_STEPS = 60;

/** Why a switch is not begun now. */
export type Refusal =
  | 'not_mac'
  | 'setup'
  | 'already'
  | 'switching'
  | 'not_installed'
  | 'held'
  | 'stop_everything'
  | 'library_move'
  | 'disk_disconnect'
  | 'disk_erase'
  | 'disk_away'
  | 'update'
  | 'host_restart'
  | 'item_moves'
  | 'organize'
  | 'busy';

/**
 * Why the move off OrbStack waits: a refusal, somebody watching, Core only just started, a try that went back
 * (`later`), or Docker Desktop not yet known to be ready (`not_open`: below).
 */
export type LeaveWait = Refusal | 'viewing' | 'just_started' | 'later' | 'not_open';

/**
 * Where a Mac still on OrbStack stands (null: its engines are not on OrbStack, or this is not a Mac). `install`: no
 * Docker Desktop on this Mac, the engines keep running on OrbStack; `waiting`: for `why`; `moving`: on its way; `due`:
 * begun at the next look. Only its owner can help: `approve` (OrbStack runs other things too, or that could not be
 * told: the move would stop them, so it waits for a tap), `stopped` (two tries went back: no more by itself; a tap
 * while Docker Desktop answers tries once more), `held` (a failed move left the engines stopped: Docker Desktop could
 * not be closed, and they are never started in OrbStack beside it), `terms` (OrbStack is gone and Docker Desktop
 * does not answer: on the Mac, it waits for its terms to be accepted).
 */
export interface LeaveState {
  state: 'install' | 'waiting' | 'moving' | 'due' | 'approve' | 'stopped' | 'held' | 'terms';
  why?: LeaveWait;
  /** The next try, after one that went back. */
  nextAt?: number;
  /** The last try that did not end on Docker Desktop. */
  last?: { at: number; outcome?: SwitchOutcome; why?: string };
}

/** The move off OrbStack's own record (`LEAVE_KEY`). */
export interface LeaveRecord {
  /** Tries begun, by Core or on the owner's tap: counted before each is saved (rule 1). */
  tries: number;
  /** The owner's tap: the move may stop whatever else runs in OrbStack. */
  approvedAt?: number;
  /** The last look at what else runs in OrbStack (null: not known). */
  others?: { at: number; containers: number | null; machines: number | null };
}

const othersClear = (o: LeaveRecord['others']) => !!o && o.containers === 0 && o.machines === 0;

/** The Mac's side. Replaced in tests. */
export interface SwitchMac {
  installed(host: HostId): boolean;
  /** Runs one program with a limit; rejects when it fails or passes its limit. */
  run(cmd: string, args: string[], limitMs: number): Promise<string>;
  /** The processes whose program lies inside the host's app folder (null: could not be found out). */
  pids(host: HostId): Promise<number[] | null>;
  kill(pids: number[], signal: 'SIGTERM' | 'SIGKILL'): void;
  /** `docker <args>` sent to this host's own socket. */
  docker(host: HostId, args: string[], limitMs: number): Promise<string>;
  /** Whether this host's docker answers (`docker info`, 10 s). */
  dockerAnswers(host: HostId): Promise<boolean>;
  /** Whether the compose file is there (nothing to `down` without it). */
  composeThere(): boolean;
  /** The services the compose file names (the tunnel is started first only when it is one of them). */
  composeServices(): string[];
  /** Known to hold none of CineHarbor's containers: cleared, and nothing started there since (docker.ts). */
  knownClear(host: HostId): boolean;
  noteCleared(host: HostId): void;
  /** OrbStack's own Linux machines (`orbctl list`), counted; null: could not be told. */
  orbMachines(): Promise<number | null>;
  sleep(ms: number): Promise<void>;
}

/** OrbStack's command-line tool inside its app (null: not there). */
const orbctlOf = (): string | null => {
  const app = hostApp('orbstack');
  return (app && [`${app}/Contents/MacOS/xbin/orbctl`, `${app}/Contents/MacOS/bin/orbctl`].find((p) => fs.existsSync(p))) || null;
};

/**
 * The machines `orbctl list` prints: one row each, under a header row ("NAME  STATE  DISTRO…"), nothing (or a line
 * saying there are none) when there is none. Not known on a real Mac in every version: anything unexpected is a row.
 */
export const countMachines = (out: string): number =>
  out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^NAME\s/i.test(l) && !/^no machines/i.test(l)).length;

const runProgram = (cmd: string, args: string[], limitMs: number) =>
  new Promise<string>((resolve, reject) => {
    execFile(cmd, args, { timeout: limitMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });

export const switchMacSide: SwitchMac = {
  installed: (h) => hostInstalled(h),
  run: runProgram,
  pids: async (h) => {
    try {
      return pidsInside(await runProgram('ps', ['-axww', '-o', 'pid=,ppid=,args='], 10_000), HOSTS[h].apps, process.pid, true);
    } catch {
      return null;
    }
  },
  kill: (pids, signal) => {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        /* already gone */
      }
    }
  },
  docker: (h, args, limitMs) => runDocker(args, undefined, limitMs, h),
  dockerAnswers: (h) => dockerReady(h),
  composeThere: () => fs.existsSync(COMPOSE_FILE),
  knownClear: (h) => hostKnownClear(h),
  noteCleared: (h) => noteHostCleared(h),
  orbMachines: async () => {
    const orbctl = orbctlOf();
    if (!orbctl) return null;
    try {
      return countMachines(await runProgram(orbctl, ['list'], LIST_LIMIT_MS));
    } catch {
      return null;
    }
  },
  composeServices: () => {
    try {
      return Object.keys((JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8')) as { services?: Record<string, unknown> }).services ?? {});
    } catch {
      return [];
    }
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface HostSwitchParts {
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  stack: {
    hold: (reason: string) => Promise<void>;
    /** Lets go of the hold; when none is left the engines' start runs (its promise ends with that start). */
    release: (reason: string) => Promise<void>;
    holds: () => string[];
    applying: () => boolean;
    phaseNow: () => string;
    /** The start's last error (null: none). */
    errorNow: () => string | null;
    disksAway: () => boolean;
  };
  /** An update of CineHarbor is being installed. */
  updating: () => boolean;
  /** Core itself restarts the engines' host (stack/hostrestart.ts): one on its way. */
  hostRestarting: () => boolean;
  setupComplete: () => boolean;
  /** Anything else that must not meet a switch (the move to a new Mac, a disk rename): its code, or null. */
  otherBusy?: () => string | null;
  /** Titles being moved between disks by an engine (Stop everything refuses them too: stopping the engines cuts them). */
  itemMoves?: () => boolean;
  /** Organize scanning, identifying or applying (it moves files the engines know of). */
  organizing?: () => boolean;
  /** Nobody watches now, nor did in the last half hour (system/viewing.ts). Not given: not known, so somebody might. */
  nobodyWatching?: () => boolean;
  /** Core's uptime in seconds (not given: the process's). */
  uptimeS?: () => number;
  log: (m: string) => void;
  notify?: (text: { he: string; en: string }) => void;
  onMac?: boolean;
  now?: () => number;
  /** A clock that stops while the Mac sleeps: every wait's limit goes by it. */
  mono?: () => number;
}

const secs = (ms: number) => Math.max(0, Math.round(ms / 1000));
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
/** A container of CineHarbor's, by its name (compose's names, a site's helper's, the probes'). */
const ours = (name: string) => /^cineharbor-[a-z0-9_.-]+$/i.test(name.trim());

export class HostSwitch {
  private mac: SwitchMac = switchMacSide;
  private now: () => number;
  private mono: () => number;
  private flight: Promise<void> | null = null;
  /**
   * After a switch ends, whatever its outcome, and after the engines are let go following one that left them held (set
   * where Core starts): what has its own start beside the engines, on the chosen host (a private site's helper program).
   */
  afterEnd: (() => void) | null = null;
  /** Waits for a start of a site's helper program that is already asking docker (set where Core starts). */
  helpersSettled: (() => Promise<void>) | null = null;
  private watchFlight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private d: HostSwitchParts) {
    this.now = d.now ?? Date.now;
    this.mono = d.mono ?? (() => performance.now());
  }

  record(): HostSwitchRecord | null {
    const r = this.d.state.get<HostSwitchRecord>(SWITCH_KEY);
    return r && typeof r.at === 'number' && r.from && r.to ? r : null;
  }

  /** The switch on its way (stored), if any. */
  active(): HostSwitchRecord | null {
    const r = this.record();
    return r && r.phase !== 'done' ? r : null;
  }

  /** Whether this run of Core works on a switch now. */
  working(): boolean {
    return !!this.flight;
  }

  /** The watch's own steps (a quit of the host that is not chosen): kept in its log line, never stored as a switch. */
  private watching: HostSwitchRecord | null = null;

  private save(r: HostSwitchRecord): void {
    r.steps = r.steps.slice(-KEEP_STEPS);
    if (r !== this.watching) this.d.state.set(SWITCH_KEY, r);
  }

  private note(r: HostSwitchRecord, words: string): void {
    r.steps = [...r.steps, `+${secs(this.now() - r.at)} s ${words}`];
    this.save(r);
    this.d.log(`${r === this.watching ? "Engines' host watch" : "Engines' host switch"}: ${words}`);
  }

  private setPhase(r: HostSwitchRecord, phase: SwitchPhase): void {
    r.phase = phase;
    r.phaseAt = this.now();
    this.save(r);
  }

  /** What keeps a switch from beginning now (null: nothing). From memory and the store. */
  refusal(to: HostId): Refusal | null {
    if (!(this.d.onMac ?? process.platform === 'darwin')) return 'not_mac';
    if (!this.d.setupComplete()) return 'setup';
    if (this.active() || this.flight) return 'switching';
    // A switch that left the engines held is still being finished (`retryTick`): nothing else begins meanwhile.
    const last = this.record();
    if (last?.retry && !last.retry.recoveredAt) return 'switching';
    if (to === chosenHostId()) return 'already';
    if (!this.mac.installed(to)) return 'not_installed';
    // Core's own restart of the host quits and opens the chosen host: it must not meet this quit and open (rule 4).
    if (this.d.hostRestarting()) return 'host_restart';
    const quiet = this.d.state.get<{ phase?: string }>('quiet.all');
    if (quiet?.phase && quiet.phase !== 'idle') return 'stop_everything';
    const mig = this.d.state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
    if (['copying', 'copied', 'paused', 'switching'].includes(mig?.phase ?? '') || mig?.engineHold || mig?.plexStopped) return 'library_move';
    if (this.d.state.get('disks.disconnected')) return 'disk_disconnect';
    if (eraseHolds(this.d.state, this.now())) return 'disk_erase';
    if (this.d.updating()) return 'update';
    // Held for anything else (one owner per hold): a switch would let go only its own, and the engines stay down.
    if (this.d.stack.holds().some((h) => h !== HOLD)) return 'held';
    if (this.d.stack.disksAway()) return 'disk_away';
    // What Stop everything refuses as well: stopping the engines would cut them in the middle.
    if (this.d.itemMoves?.()) return 'item_moves';
    if (this.d.organizing?.()) return 'organize';
    if (this.d.otherBusy?.()) return 'busy';
    return null;
  }

  /**
   * Begins the move to Docker Desktop (the only host a switch goes to). Answers at once: `joined` when one is already
   * on its way, else the refusal, else begun (in the background). `auto`: begun by Core itself (`leaveTick`).
   */
  switchTo(to: 'docker-desktop', auto = false): { ok: true; joined?: true; record: HostSwitchRecord } | { ok: false; refused: Refusal; record: HostSwitchRecord | null } {
    const on = this.active();
    if (on && on.to === to) return { ok: true, joined: true, record: on };
    const why = this.refusal(to);
    if (why) return { ok: false, refused: why, record: this.record() };
    const now = this.now();
    // Counted before the move is saved (rule 1): a restart in between never gives a try for free.
    if (auto) this.saveLeave({ ...this.leaveRec(), tries: this.leaveRec().tries + 1 });
    const rec: HostSwitchRecord = { from: chosenHostId(), to, phase: 'stopping', at: now, phaseAt: now, steps: [], ...(auto ? { auto: true as const } : {}) };
    // Saved before anything is done (rule 1): a restart of Core from here on carries it on.
    this.save(rec);
    this.d.log(`Engines' host switch: from ${HOSTS[rec.from].name} to ${HOSTS[to].name}, ${auto ? 'begun by CineHarbor (OrbStack is no longer supported)' : 'asked'}`);
    this.go(rec, 'stopping');
    return { ok: true, record: rec };
  }

  leaveRec(): LeaveRecord {
    const r = this.d.state.get<LeaveRecord>(LEAVE_KEY);
    return r && typeof r.tries === 'number' ? r : { tries: 0 };
  }

  private saveLeave(r: LeaveRecord): void {
    this.d.state.set(LEAVE_KEY, r);
  }

  /** The engines' start waits for Docker Desktop's docker (its first run waits for its terms on the Mac's screen). */
  private waitsForDocker(): boolean {
    return this.d.stack.phaseNow() === 'starting_docker' || /^docker_start_timeout/.test(this.d.stack.errorNow() ?? '');
  }

  /**
   * Where a Mac still on OrbStack stands, from memory and the store only (null: not on OrbStack, or not a Mac). The
   * move waits for Docker Desktop to be installed, Core's first five minutes, everything a switch refuses (a library
   * copy, Stop everything, a disk away, an update, a hold of anybody else, titles moving between disks, Organize...),
   * and a time nobody watches.
   * The first try waits for Docker Desktop to be known ready: its docker answering now (`answering`, asked by
   * `leaveTick`), or known to hold nothing of CineHarbor's (docker.ts, a clear). Else a try could leave the engines
   * stopped for good: a Docker Desktop never opened waits for its terms to be accepted on the Mac's screen, its docker
   * never answers, and a roll-back must not open OrbStack beside a host whose containers are not known (they would
   * come back at its next open). So Home asks its owner to open it once; the move begins once it answers. A Mac whose
   * OrbStack app is gone has nothing to protect: Core opens Docker Desktop itself, and Home says to accept its terms.
   * A try after one that went back needs Docker Desktop answering now (the mark of a clear never runs out, and the
   * roll-back sets it again), an hour at least after the engines came back; after `LEAVE_TRIES` such tries, none by
   * itself (`stopped`): only a tap of the owner while Docker Desktop answers (`moveNow`).
   * And when OrbStack was last seen running anything else besides CineHarbor (or that could not be told), the move
   * waits for its owner's tap (`approve`): quitting OrbStack stops all of it.
   */
  leaving(answering = false): LeaveState | null {
    if (!(this.d.onMac ?? process.platform === 'darwin')) return null;
    const r = this.record();
    const on = this.active();
    // A failed move that left the engines held, before anything else: the choice may still be Docker Desktop until
    // the first try to finish it, and "they went back" would not be true.
    if (r && r.auto && r.from === 'orbstack' && r.phase === 'done' && r.retry && !r.retry.recoveredAt) return { state: 'held', nextAt: r.retry.nextAt };
    if (on && on.from === 'orbstack') return { state: !this.mac.installed('orbstack') && !on.toAnswered ? 'terms' : 'moving' };
    if (chosenHostId() !== 'orbstack') {
      // OrbStack gone and the move could not reach Docker Desktop's docker: the engines stay with it, and its start
      // waits for it (its terms, the first time). Said until the engines run.
      if (r && r.auto && r.from === 'orbstack' && r.phase === 'done' && r.outcome === 'failed' && !r.toAnswered && this.waitsForDocker()) return { state: 'terms' };
      return null;
    }
    const lr = this.leaveRec();
    const last = r && r.auto && r.from === 'orbstack' && r.phase === 'done' && r.outcome !== 'switched' ? { at: r.at, outcome: r.outcome, ...(r.why ? { why: r.why } : {}) } : undefined;
    const with_ = (x: LeaveState): LeaveState => (last ? { ...x, last } : x);
    if (!this.mac.installed('docker-desktop')) return with_({ state: 'install' });
    // Two tries went back: none more by itself, whatever else is true now (a lasting warning).
    if (last && lr.tries >= LEAVE_TRIES) return with_({ state: 'stopped' });
    if ((this.d.uptimeS ?? process.uptime)() < LEAVE_AFTER_START_S) return with_({ state: 'waiting', why: 'just_started' });
    const refused = this.refusal('docker-desktop');
    if (refused) return with_({ state: 'waiting', why: refused });
    if (last && r) {
      // Counted from when the engines came back (a roll-back finished by `retryTick` may come a day after it ended).
      const nextAt = (r.retry?.recoveredAt ?? r.endedAt ?? r.at) + LEAVE_SOON_MS;
      if (this.now() < nextAt || !answering) return with_({ state: 'waiting', why: 'later', nextAt });
    }
    const orbGone = !this.mac.installed('orbstack');
    if (!last && !answering && !orbGone && !this.mac.knownClear('docker-desktop')) return with_({ state: 'waiting', why: 'not_open' });
    if (!orbGone && !lr.approvedAt && lr.others && !othersClear(lr.others)) return with_({ state: 'approve' });
    if (!(this.d.nobodyWatching?.() ?? false)) return with_({ state: 'waiting', why: 'viewing' });
    return with_({ state: 'due' });
  }

  private leaveFlight: Promise<void> | null = null;
  private leaveAskedAt = -Infinity;
  private othersAskedAt = -Infinity;

  /**
   * What else runs in OrbStack: containers that are not CineHarbor's (neither in its compose project nor named as its
   * own), and OrbStack's own Linux machines. Null in either: could not be told (counted as "runs other things"). An
   * OrbStack with none of its processes running runs nothing.
   */
  private async othersInOrbStack(): Promise<{ containers: number | null; machines: number | null }> {
    const pids = await this.mac.pids('orbstack');
    if (pids !== null && pids.length === 0) return { containers: 0, machines: 0 };
    const containers = await this.mac.docker('orbstack', ['ps', '-a', '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}'], LIST_LIMIT_MS).then(
      (out) =>
        out
          .split('\n')
          .filter((l) => l.trim())
          .filter((l) => {
            const [name, project] = l.split('\t');
            return (project ?? '').trim() !== 'cineharbor' && !ours(name ?? '');
          }).length,
      () => null,
    );
    const machines = await this.mac.orbMachines().catch(() => null);
    return { containers, machines };
  }

  /**
   * Every minute (on a Mac): the move off OrbStack begun when it is due. While it waits only for Docker Desktop to be
   * ready (`not_open`), or for a try again after one that went back (`later`, once its hour is over), Docker Desktop's
   * docker is asked every 5 minutes: one that answers (opened on the Mac, its terms accepted) lets the move begin.
   * Right before a begin, what else runs in OrbStack is asked (unless its owner approved): anything, or not known,
   * and the move waits for that owner's tap (looked at again every half hour meanwhile: it may have ended).
   */
  leaveTick(): Promise<void> {
    if (this.flight || this.leaveFlight) return this.leaveFlight ?? Promise.resolve();
    const l = this.leaving();
    if (!l) return Promise.resolve();
    const ask = l.state === 'waiting' && (l.why === 'not_open' || (l.why === 'later' && this.now() >= (l.nextAt ?? 0)));
    if (l.state !== 'due' && l.state !== 'approve' && !ask) return Promise.resolve();
    const p = (async () => {
      let answering = false;
      if (ask) {
        if (this.mono() - this.leaveAskedAt < LEAVE_ASK_EVERY_MS) return;
        this.leaveAskedAt = this.mono();
        if (!(await this.mac.dockerAnswers('docker-desktop'))) return;
        answering = true;
      }
      if (l.state === 'approve' && this.mono() - this.othersAskedAt < OTHERS_LOOK_EVERY_MS) return;
      // Re-read after the wait (rule 3).
      const now = this.leaving(answering);
      if (this.flight || (now?.state !== 'due' && now?.state !== 'approve')) return;
      if (!this.leaveRec().approvedAt && !(await this.gone('orbstack'))) {
        this.othersAskedAt = this.mono();
        const others = await this.othersInOrbStack();
        const before = this.leaveRec().others;
        const look = { at: this.now(), ...others };
        this.saveLeave({ ...this.leaveRec(), others: look });
        // Said when it changes, not every half hour.
        if (!before || othersClear(before) !== othersClear(look))
          this.d.log(
            `Engines' host: OrbStack runs ${othersClear(look) ? "nothing besides CineHarbor's containers" : `other things too (containers: ${others.containers ?? 'not known'}, its own machines: ${others.machines ?? 'not known'}), so the move waits for the owner's tap on Home`}`,
          );
      }
      if (this.flight || this.leaving(answering)?.state !== 'due') return;
      if (ask) this.d.log("Engines' host: Docker Desktop answers, so the move off OrbStack begins");
      const r = this.switchTo('docker-desktop', true);
      if (!r.ok) this.d.log(`Engines' host: the move off OrbStack did not begin (${r.refused})`);
    })()
      .catch((err) => this.d.log(`Engines' host: the move off OrbStack failed to begin (${msg(err)})`))
      .finally(() => (this.leaveFlight = null));
    this.leaveFlight = p;
    return p;
  }

  /**
   * The owner's tap on Home. While the move waits for an approval (`approve`), it is given: the move begins at the next
   * look at a quiet moment, and may quit whatever else runs in OrbStack. After two tries that went back (`stopped`):
   * one more try now, only when Docker Desktop's docker answers now (asked here, 10 s), never on a mark left on disk.
   * Answers at once with what was done, or why not.
   */
  async moveNow(): Promise<{ ok: true; begun?: true; joined?: true } | { ok: false; error: string }> {
    const l = this.leaving();
    if (!l) return { ok: false, error: 'not_on_orbstack' };
    if (l.state === 'moving' || l.state === 'terms') return { ok: true, joined: true };
    if (l.state === 'approve') {
      this.saveLeave({ ...this.leaveRec(), approvedAt: this.now() });
      this.d.log("Engines' host: the owner approved the move off OrbStack (whatever else runs there stops with it)");
      return { ok: true };
    }
    if (l.state !== 'stopped') return { ok: false, error: 'not_now' };
    if (this.flight || this.leaveFlight) return { ok: false, error: 'switching' };
    if (!(await this.mac.dockerAnswers('docker-desktop'))) return { ok: false, error: 'not_answering' };
    // Re-read after the wait (rule 3): a second tap, or anything that began meanwhile.
    const again = this.leaving();
    if (again?.state === 'moving') return { ok: true, joined: true };
    if (this.flight || again?.state !== 'stopped') return { ok: false, error: 'not_now' };
    this.saveLeave({ ...this.leaveRec(), approvedAt: this.now() });
    this.d.log("Engines' host: the owner asked for one more try of the move off OrbStack, and Docker Desktop answers");
    const r = this.switchTo('docker-desktop', true);
    return r.ok ? { ok: true, begun: true } : { ok: false, error: r.refused };
  }

  private go(rec: HostSwitchRecord, from: SwitchPhase): void {
    // After a look of the watch on its way (it may be quitting the very host this opens): one at a time (rule 4).
    const p = (this.watchFlight ?? Promise.resolve()).then(() => this.steps(rec, from)).catch((err) => {
      // A step that threw where none was expected: said, and the record ends so nothing waits on it for ever.
      this.d.log(`Engines' host switch: failed (${msg(err)})`);
      const cur = this.record();
      if (!cur || cur.at !== rec.at || cur.phase === 'done') return;
      // Before the new host was opened, the engines start again on the old one; after, they stay held (said in State
      // now) rather than start on a host that may not be the only one.
      if (cur.phase === 'stopping' || cur.phase === 'quitting') void this.endBack(cur, `unexpected: ${msg(err)}`, 'the switch stops here and the engines start again on the old host');
      else this.endHeld(cur, `unexpected: ${msg(err)}`);
    });
    this.flight = p.finally(() => {
      this.flight = null;
    });
  }

  /** At Core's start: a switch left on its way is carried on from its saved phase. */
  resume(): void {
    const rec = this.active();
    if (!rec || this.flight) return;
    rec.resumed = this.now();
    this.note(rec, `carried on after a restart of Core (it was at "${rec.phase}")`);
    this.go(rec, rec.phase);
  }

  /** Waits until `done` says yes, every `every` ms, `limitMs` at most by the clock that stops while the Mac sleeps. */
  private async until(done: () => Promise<boolean> | boolean, limitMs: number, every = POLL_MS): Promise<boolean> {
    const end = this.mono() + limitMs;
    for (;;) {
      if (await Promise.resolve().then(done).catch(() => false)) return true;
      if (this.mono() >= end) return false;
      await this.mac.sleep(every);
    }
  }

  /** A promise given up after `limitMs` (its own work may go on; nothing waits on it any longer). */
  private async within<T>(p: Promise<T>, limitMs: number): Promise<{ ok: true; value: T } | { ok: false; why: string }> {
    p.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no end within ${secs(limitMs)} s`)), limitMs)))]);
      return { ok: true, value };
    } catch (err) {
      return { ok: false, why: msg(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  private async steps(rec: HostSwitchRecord, from: SwitchPhase): Promise<void> {
    if (from === 'rolling_back') return this.rollBack(rec, rec.failedAt ?? 'up', rec.why ?? 'carried on');
    if (from === 'stopping') {
      if (!(await this.stopping(rec))) return;
      this.setPhase(rec, 'quitting');
      from = 'quitting';
    }
    if (from === 'quitting') {
      if (!(await this.quitting(rec))) return;
      this.setPhase(rec, 'starting');
      from = 'starting';
    }
    if (from === 'starting') {
      const why = await this.starting(rec);
      if (why) return this.rollBack(rec, 'starting', why);
      this.setPhase(rec, 'up');
      from = 'up';
    }
    if (from === 'up') {
      const why = await this.up(rec);
      if (why) return this.rollBack(rec, 'up', why);
    }
  }

  /**
   * The engines held, then every container of CineHarbor's on `host` removed and the list read again. Null: none is
   * left. `not_answering`: its docker did not answer, not even after it was quit and opened again ("could not find out"
   * is "do not": its containers keep "unless stopped" and come back at its next open). `not_cleared`: anything else.
   */
  private async clear(rec: HostSwitchRecord, host: HostId): Promise<{ code: 'not_answering' | 'not_cleared'; words: string } | null> {
    const name = HOSTS[host].name;
    // The engines' own stop first (it waits for a start on its way, and marks them stopped by Core). The tunnel stays.
    const held = await this.within(this.d.stack.hold(HOLD), HOLD_LIMIT_MS);
    this.note(rec, held.ok ? 'the engines are stopped (held for the switch)' : `the engines' stop did not end well (${held.why}); held all the same`);
    // A start that may still run on this host (image pulls, `compose up`) would make containers after the list.
    if (this.d.stack.applying()) {
      this.note(rec, "a start of the engines is still on its way: waited for");
      if (!(await this.until(() => !this.d.stack.applying(), START_SETTLE_MS))) return { code: 'not_cleared', words: `a start of the engines on ${name} did not end within ${START_SETTLE_MS / 60_000} minutes` };
    }
    // A site's helper does not start while a switch is on its way (its own check); one already asking docker is waited for.
    if (this.helpersSettled) await this.within(this.helpersSettled(), HELPERS_SETTLE_MS);
    // An app that is not on this Mac, with none of its processes running, runs nothing of CineHarbor's: nothing to clear
    // (a Mac still on OrbStack whose app was removed). Not known: cleared the usual way below.
    if (await this.gone(host)) {
      this.note(rec, `${name} is not on this Mac and none of its processes runs: nothing of CineHarbor's can run there`);
      this.mac.noteCleared(host);
      return null;
    }
    if (!(await this.mac.dockerAnswers(host))) {
      this.note(rec, `${name}'s docker does not answer: it is quit and opened again, so its containers can be removed`);
      const quit = await this.quit(rec, host);
      if (quit) return { code: 'not_cleared', words: `${name}'s docker did not answer and it could not be quit (${quit})` };
      const back = await this.openAndWait(rec, host, REVIVE_WAIT_MS);
      if (back) return { code: 'not_answering', words: `${name}'s docker did not answer, not even after it was opened again` };
    }
    const left = await this.listOurs(host, false);
    if (left === null) return { code: 'not_cleared', words: `the list of ${name}'s containers did not come back: whether any is left is not known` };
    // Remote access last: while anything else is being removed, the owner away from home can still reach CineHarbor.
    for (const c of [...left.filter((c) => c !== TUNNEL), ...left.filter((c) => c === TUNNEL)]) {
      // A site's helper says goodbye to its server when stopped (it is not part of compose); then removed.
      await this.mac.docker(host, ['stop', '-t', '5', c], DOWN_LIMIT_MS).catch(() => '');
      const r = await this.mac.docker(host, ['rm', '-f', c], DOWN_LIMIT_MS).then(
        () => 'removed',
        (e) => `not removed (${msg(e)})`,
      );
      this.note(rec, `${c.slice('cineharbor-'.length)} on ${name}: ${r}`);
    }
    // What compose still knows of (its network, a container under another name).
    if (this.mac.composeThere()) {
      const down = await this.mac.docker(host, ['compose', '-f', COMPOSE_FILE, 'down', '--remove-orphans', '--timeout', '30'], DOWN_LIMIT_MS).then(
        () => 'ended well',
        (e) => `failed (${msg(e)})`,
      );
      this.note(rec, `compose down on ${name}: ${down}`);
    }
    const still = await this.listOurs(host, true);
    if (still === null) return { code: 'not_cleared', words: `the list of ${name}'s containers did not come back after the removal: whether any still runs is not known` };
    if (still.length) return { code: 'not_cleared', words: `still running on ${name}: ${still.map((c) => c.slice('cineharbor-'.length)).join(', ')}` };
    this.note(rec, `no container of CineHarbor's is left on ${name}`);
    this.mac.noteCleared(host);
    return null;
  }

  /** Remote access first on the host that ends up running, before the other engines (its failure is said, not fatal). */
  private async tunnelFirst(rec: HostSwitchRecord, host: HostId): Promise<void> {
    if (!this.mac.composeThere() || !this.mac.composeServices().includes('cloudflared')) return;
    const r = await this.mac.docker(host, ['compose', '-f', COMPOSE_FILE, 'up', '-d', '--no-deps', 'cloudflared'], TUNNEL_LIMIT_MS).then(
      () => 'up',
      (e) => `did not start (${msg(e)})`,
    );
    this.note(rec, `remote access on ${HOSTS[host].name} first: ${r}`);
  }

  /** CineHarbor's containers on `host` (running only, or all); null: docker did not say (rule 6). */
  private async listOurs(host: HostId, runningOnly: boolean): Promise<string[] | null> {
    try {
      const out = await this.mac.docker(host, ['ps', ...(runningOnly ? [] : ['-a']), '--filter', 'name=cineharbor-', '--format', '{{.Names}}'], LIST_LIMIT_MS);
      return out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && ours(l));
    } catch {
      return null;
    }
  }

  private async stopping(rec: HostSwitchRecord): Promise<boolean> {
    const not = await this.clear(rec, rec.from);
    if (!not) return true;
    // Whether the old host still runs CineHarbor's containers is not known, or it does: the new host is not opened.
    this.note(rec, not.words);
    await this.endBack(
      rec,
      not.code === 'not_answering' ? 'old_host_not_answering' : 'old_host_not_cleared',
      `${not.code === 'not_answering' ? `${HOSTS[rec.from].name} does not answer: nothing was switched` : `the engines could not be removed from ${HOSTS[rec.from].name}: the switch stops here`}, and the engines start again there`,
    );
    return false;
  }

  /** The host's app is not on this Mac, its docker does not answer and none of its processes runs (all three known). */
  private async gone(host: HostId): Promise<boolean> {
    if (this.mac.installed(host) || (await this.mac.dockerAnswers(host))) return false;
    const pids = await this.mac.pids(host);
    return pids !== null && pids.length === 0;
  }

  /** Quits `host`'s app and waits for its processes to end. Null: they ended; else why not. */
  private async quit(rec: HostSwitchRecord, host: HostId): Promise<string | null> {
    const h = HOSTS[host];
    // Not on this Mac and nothing of it running: nothing to quit (the Mac's "quit app" would ask where the app is).
    if (await this.gone(host)) {
      this.note(rec, `${h.name} is not on this Mac and none of its processes runs: nothing to quit`);
      return null;
    }
    if (host === 'orbstack') {
      const orbctl = orbctlOf();
      if (orbctl) this.note(rec, `quit asked (orbctl stop): ${await this.ask(orbctl, ['stop'], STOP_ASK_MS)}`);
    }
    this.note(rec, `quit asked (quit app "${h.appName}"): ${await this.ask('osascript', ['-e', `quit app "${h.appName}"`], QUIT_ASK_MS)}`);
    let left: number[] | null = null;
    const t0 = this.mono();
    const gone = await this.until(async () => {
      left = await this.mac.pids(host);
      return left !== null && left.length === 0;
    }, QUIT_WAIT_MS);
    if (gone) {
      this.note(rec, `${h.name} quit in ${secs(this.mono() - t0)} s`);
      return null;
    }
    if (left === null) return `whether ${h.name} quit is not known (the list of processes could not be read)`;
    // Still there: its own processes (by their place inside the app's folder) are ended, TERM then KILL.
    this.note(rec, `${h.name} still running after ${secs(QUIT_WAIT_MS)} s: ending its ${(left as number[]).length} process(es) (TERM)`);
    this.mac.kill(left, 'SIGTERM');
    let after = await this.waitGone(host, TERM_WAIT_MS);
    if (after?.length) {
      this.note(rec, `${after.length} process(es) still there after ${secs(TERM_WAIT_MS)} s: KILL`);
      this.mac.kill(after, 'SIGKILL');
      after = await this.waitGone(host, KILL_WAIT_MS);
    }
    if (after === null) return `whether ${h.name} quit is not known after the forced stop`;
    if (after.length) return `${after.length} process(es) of ${h.name} outlived KILL`;
    this.note(rec, `${h.name} ended by force in ${secs(this.mono() - t0)} s`);
    return null;
  }

  private async waitGone(host: HostId, limitMs: number): Promise<number[] | null> {
    let left: number[] | null = null;
    await this.until(async () => {
      left = await this.mac.pids(host);
      return left !== null && left.length === 0;
    }, limitMs, 1_000);
    return left;
  }

  private async ask(cmd: string, args: string[], limitMs: number): Promise<string> {
    const t0 = this.mono();
    try {
      await this.mac.run(cmd, args, limitMs);
      return `ended in ${secs(this.mono() - t0)} s`;
    } catch (err) {
      const e = err as { killed?: boolean; code?: string; signal?: string };
      if (e.code === 'ENOENT') return 'the tool is not there';
      if (e.killed || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT') return `no answer in ${secs(limitMs)} s`;
      return `failed after ${secs(this.mono() - t0)} s`;
    }
  }

  private async quitting(rec: HostSwitchRecord): Promise<boolean> {
    const why = await this.quit(rec, rec.from);
    if (!why) return true;
    // The old host is not known to be closed: the new one is not opened.
    await this.endBack(rec, 'old_host_not_quit', `${why}: the switch stops here and the engines start again on ${HOSTS[rec.from].name}`);
    return false;
  }

  /** Opens `host` and waits for its docker (10 minutes unless given), asking the app to open again every 90 s. Null: it answers. */
  private async openAndWait(rec: HostSwitchRecord, host: HostId, limitMs = DOCKER_WAIT_MS): Promise<string | null> {
    const h = HOSTS[host];
    const open = async () => {
      const app = hostApp(host);
      this.note(rec, `${h.name} asked to open: ${await this.ask('open', app ? [app] : ['-a', h.appName], OPEN_ASK_MS)}`);
    };
    await open();
    const t0 = this.mono();
    let againAt = t0 + OPEN_AGAIN_MS;
    const up = await this.until(async () => {
      if (await this.mac.dockerAnswers(host)) return true;
      // An open of an app that is starting does nothing; one that was refused (the Mac busy) is asked again.
      if (this.mono() >= againAt) {
        againAt = this.mono() + OPEN_AGAIN_MS;
        await open();
      }
      return false;
    }, limitMs);
    if (!up) return `${h.name}'s docker did not answer within ${limitMs / 60_000} minutes of its open${host === 'docker-desktop' ? ' (its first run waits for its terms to be accepted on the Mac)' : ''}`;
    this.note(rec, `${h.name}'s docker answers after ${secs(this.mono() - t0)} s`);
    return null;
  }

  private async starting(rec: HostSwitchRecord): Promise<string | null> {
    // The choice first (saved): from here on every docker call of Core goes to the new host, the old one is closed.
    if (chosenHostId() !== rec.to) {
      setChosenHost(rec.to);
      this.note(rec, `the chosen host is now ${HOSTS[rec.to].name}`);
    }
    const why = await this.openAndWait(rec, rec.to);
    if (why) return why;
    rec.toAnswered = true;
    this.save(rec);
    // The docker that answers on the new socket must say it is the new host.
    const said = await this.mac.docker(rec.to, ['info', '--format', '{{.OperatingSystem}}'], LIST_LIMIT_MS).catch(() => null);
    const is = said === null ? null : hostOfDaemon(said);
    if (is && is !== rec.to) return `the docker that answers says it is ${HOSTS[is].name}`;
    if (!is) this.note(rec, 'which host the docker that answers is could not be read from it (going on: its socket is the new host\'s)');
    return null;
  }

  /** The hold let go and the engines' own start waited for. Null: up (or held meanwhile by someone else); else why not. */
  private async up(rec: HostSwitchRecord): Promise<string | null> {
    await this.tunnelFirst(rec, rec.to);
    this.note(rec, `the engines' start asked on ${HOSTS[rec.to].name} (the first time it downloads the images)`);
    void this.d.stack.release(HOLD).catch((err) => this.d.log(`Engines' host switch: the engines' start failed (${msg(err)})`));
    let errorSince: number | null = null;
    const t0 = this.mono();
    const ready = await this.until(() => {
      if (this.d.stack.holds().length) return true;
      if (this.d.stack.phaseNow() === 'ready' && !this.d.stack.applying()) return true;
      // A start in error with nothing on its way for long: it is not coming up (its own tries are spent).
      if (this.d.stack.phaseNow() === 'error' && !this.d.stack.applying()) errorSince ??= this.mono();
      else errorSince = null;
      return errorSince != null && this.mono() - errorSince >= ENGINES_ERROR_MS;
    }, ENGINES_WAIT_MS, 10_000);
    const error = this.d.stack.phaseNow() === 'error' ? this.d.stack.errorNow() : null;
    if (this.d.stack.holds().length) {
      this.end(rec, 'switched', undefined, `${HOSTS[rec.to].name} runs; the engines were held meanwhile (${this.d.stack.holds().join(', ')}): they start there once that is over`);
      return null;
    }
    // What a change of host cannot cause (a library disk away, the VPN refused, an image download that failed): going
    // back would not mend it, and would stop the downloads twice more. The engines stay and try again by themselves.
    if (error && !hostCaused(error)) {
      this.end(rec, 'switched', undefined, `${HOSTS[rec.to].name} runs; the engines' start failed for a reason a change of host does not cause, and tries again there by itself (${error.slice(0, 120)})`);
      return null;
    }
    // Still starting at the limit (the first download of every image, slow) on a docker that answers: not the host's
    // doing either. A silent docker is.
    if (!ready && !error && this.d.stack.applying() && (await this.mac.dockerAnswers(rec.to))) {
      this.end(rec, 'switched', undefined, `${HOSTS[rec.to].name} runs and answers; the engines' start is still on its way after ${ENGINES_WAIT_MS / 60_000} minutes (the images being downloaded) and goes on there`);
      return null;
    }
    if (!ready || error) return error ? `the engines did not start on ${HOSTS[rec.to].name} (${error.slice(0, 120)})` : `the engines were not up within ${ENGINES_WAIT_MS / 60_000} minutes`;
    this.note(rec, `the engines are up after ${secs(this.mono() - t0)} s`);
    this.end(rec, 'switched', undefined, `done: the engines run on ${HOSTS[rec.to].name}`);
    return null;
  }

  /** A failure at `starting` or `up`: everything back to the old host. */
  private async rollBack(rec: HostSwitchRecord, at: SwitchPhase, why: string): Promise<void> {
    if (rec.phase !== 'rolling_back') {
      rec.failedAt = at;
      rec.why = why;
      this.setPhase(rec, 'rolling_back');
      this.note(rec, `going back to ${HOSTS[rec.from].name}: ${why}`);
    }
    // Nothing to go back to: the old host is not on this Mac (a Mac still on OrbStack whose app was removed). The engines
    // stay with the new host, whose own start opens it and tries again by itself (its first run may wait for its terms).
    if (await this.gone(rec.from)) {
      void this.d.stack.release(HOLD).catch((err) => this.d.log(`Engines' host switch: the engines' start failed (${msg(err)})`));
      this.end(rec, 'failed', why, `${HOSTS[rec.from].name} is not on this Mac: there is nothing to go back to, so the engines stay with ${HOSTS[rec.to].name} and start once it answers`);
      return;
    }
    // The engines held again (a start still on its way there waited for), and the new host cleared and quit, before
    // the old one opens (never both).
    const left = await this.leave(rec);
    if (left) {
      // The new host may still hold CineHarbor's containers, which would come back at its next open: the old one is
      // not opened. The engines stay held and Core keeps trying to finish this roll-back (`retryTick`).
      this.endHeld(rec, `${why}; then ${left}: left held`);
      return;
    }
    setChosenHost(rec.from);
    this.note(rec, `the chosen host is ${HOSTS[rec.from].name} again`);
    const notBack = await this.openAndWait(rec, rec.from);
    if (!notBack) await this.tunnelFirst(rec, rec.from);
    void this.d.stack.release(HOLD).catch((err) => this.d.log(`Engines' host switch: the engines' start failed (${msg(err)})`));
    if (notBack) this.end(rec, 'failed', `${why}; then ${notBack}`, `the engines' start was asked on ${HOSTS[rec.from].name} all the same (it opens the host and tries again by itself)`);
    else this.end(rec, 'rolled_back', why, `back on ${HOSTS[rec.from].name}: the engines' start asked`);
  }

  /**
   * The new host cleared (a silent docker: quit hard, opened again, 5 minutes) and quit. Null: done, the old host may
   * open. A host whose docker never answered in this switch and that was known clear before it holds nothing of
   * CineHarbor's: quitting it is enough. Else why not (the old host must not open).
   */
  private async leave(rec: HostSwitchRecord): Promise<string | null> {
    const not = await this.clear(rec, rec.to);
    if (not) this.note(rec, not.words);
    const empty = not?.code === 'not_answering' && !rec.toAnswered && this.mac.knownClear(rec.to);
    if (not && !empty) return not.words;
    const quit = await this.quit(rec, rec.to);
    if (quit) return quit;
    if (empty) this.note(rec, `${HOSTS[rec.to].name}'s docker never answered in this switch, and nothing of CineHarbor's was on it before: it is closed`);
    return null;
  }

  /** Ends with the engines held: said, and tried again (`retryTick`) until the roll-back is finished. */
  private endHeld(rec: HostSwitchRecord, why: string): void {
    rec.retry = { tries: 0, nextAt: this.now() + RETRY_FAST_MS, toldAt: this.now() };
    this.end(rec, 'failed', why, `the engines are left stopped (held for the switch); CineHarbor tries again every ${RETRY_FAST_MS / 60_000} minutes to clear ${HOSTS[rec.to].name} and go back to ${HOSTS[rec.from].name}`);
  }

  /**
   * After a switch that left the engines held (every minute; acts when a try is due): finishes its roll-back. The
   * choice goes back to the host the switch started from (so the host being cleared is not the chosen one: a host the
   * owner opens by hand while it is chosen is never quit), the other host is revived, cleared and quit as in
   * `rollBack`, then the old host is opened, remote access started there first, and the hold let go. Each try is
   * saved; 10 minutes apart for the first six, then an hour, with no end.
   */
  retryTick(): Promise<void> {
    const r = this.record();
    if (this.flight || !r || r.phase !== 'done' || !r.retry || r.retry.recoveredAt || this.now() < r.retry.nextAt) return this.flight ?? Promise.resolve();
    const p = this.retryOnce(r).catch((err) => this.d.log(`Engines' host switch: a try after the failed switch failed (${msg(err)})`));
    this.flight = p.finally(() => {
      this.flight = null;
    });
    return this.flight;
  }

  private async retryOnce(r: HostSwitchRecord): Promise<void> {
    const retry = r.retry!;
    retry.tries++;
    retry.lastAt = this.now();
    this.save(r);
    const later = (why: string) => {
      retry.nextAt = this.now() + (retry.tries < RETRY_FAST_TRIES ? RETRY_FAST_MS : RETRY_SLOW_MS);
      // Still held a day after the owner was last told: told again (nobody may have read it, and only the Mac mends it).
      const tell = this.now() - (retry.toldAt ?? r.endedAt ?? r.at) >= HELD_TELL_EVERY_MS;
      if (tell) retry.toldAt = this.now();
      this.note(r, `try ${retry.tries} after the failed switch: ${why}; the next at ${new Date(retry.nextAt).toISOString().slice(11, 16)} UTC`);
      if (tell) this.d.notify?.(heldWords(HOSTS[r.to].name, true));
    };
    if (chosenHostId() !== r.from) {
      // Saved first: from here on the host being left is not the chosen one, and nothing starts on either (held).
      setChosenHost(r.from);
      this.note(r, `the chosen host is ${HOSTS[r.from].name} again (the roll-back is being finished)`);
    }
    const left = await this.leave(r);
    if (left) return later(left);
    const notUp = await this.openAndWait(r, r.from, REVIVE_WAIT_MS);
    if (notUp) return later(notUp);
    await this.tunnelFirst(r, r.from);
    retry.recoveredAt = this.now();
    r.outcome = 'rolled_back';
    this.note(r, `try ${retry.tries} after the failed switch: back on ${HOSTS[r.from].name}; the engines' start asked`);
    void this.d.stack.release(HOLD).catch((err) => this.d.log(`Engines' host switch: the engines' start failed (${msg(err)})`));
    this.again();
    this.d.notify?.({ he: `✅ מנועי ההורדה חזרו ל-${HOSTS[r.from].name} והופעלו שוב.`, en: `✅ The download engines went back to ${HOSTS[r.from].name} and were started again.` });
  }

  /** What has its own start beside the engines (a site's helper program), on the chosen host. Never throws. */
  private again(): void {
    try {
      this.afterEnd?.();
    } catch {
      /* its own code tries again */
    }
  }

  /** Ends a switch that never opened the new host: the hold let go, the engines start again on the old one. */
  private async endBack(rec: HostSwitchRecord, code: string, words: string): Promise<void> {
    rec.failedAt = rec.phase;
    void this.d.stack.release(HOLD).catch((err) => this.d.log(`Engines' host switch: the engines' start failed (${msg(err)})`));
    this.end(rec, 'failed', code, words);
  }

  private end(rec: HostSwitchRecord, outcome: SwitchOutcome, why: string | undefined, words: string): void {
    this.note(rec, words);
    rec.phase = 'done';
    rec.phaseAt = this.now();
    rec.outcome = outcome;
    if (why) rec.why = why;
    rec.endedAt = this.now();
    this.save(rec);
    // Whatever the outcome: a site's helper refused to start while the switch was on; it starts on the chosen host now.
    this.again();
    const from = HOSTS[rec.from].name;
    const to = HOSTS[rec.to].name;
    this.d.log(`Engines' host switch from ${from} to ${to}: ${outcome}${why ? ` (${why})` : ''}, ${secs(rec.endedAt - rec.at)} s in all`);
    if (outcome === 'switched') this.d.notify?.({ he: `✅ מנועי ההורדה עברו ל-${to}.`, en: `✅ The download engines moved to ${to}.` });
    else if (outcome === 'rolled_back')
      this.d.notify?.({ he: `⚠️ המעבר ל-${to} לא הצליח, ולכן מנועי ההורדה חזרו ל-${from}. הפרטים בהגדרות.`, en: `⚠️ The move to ${to} did not work, so the download engines went back to ${from}. Details in Settings.` });
    else if (rec.retry) this.d.notify?.(heldWords(to, false));
    else
      this.d.notify?.({
        he: rec.failedAt === 'stopping' || rec.failedAt === 'quitting' ? `⚠️ המעבר ל-${to} לא התחיל: ${from} לא נסגר כמו שצריך. מנועי ההורדה ממשיכים ב-${from}.` : `⚠️ המעבר בין התוכנות שמריצות את מנועי ההורדה נכשל. הפרטים בהגדרות.`,
        en: rec.failedAt === 'stopping' || rec.failedAt === 'quitting' ? `⚠️ The move to ${to} did not begin: ${from} did not close properly. The download engines go on with ${from}.` : `⚠️ The switch between the programs that run the download engines failed. Details in Settings.`,
      });
  }

  /**
   * The watch of the host that is not chosen (every 5 minutes, not while a switch is on): CineHarbor's containers
   * found running there are removed and the app quit. Saved as `host.other` for State now and the card.
   */
  watchOther(): Promise<void> {
    if (this.flight || this.active() || !(this.d.onMac ?? process.platform === 'darwin')) return Promise.resolve();
    this.watchFlight ??= this.lookAtOther()
      .catch((err) => this.d.log(`Engines' host watch: failed (${msg(err)})`))
      .finally(() => (this.watchFlight = null));
    return this.watchFlight;
  }

  private async lookAtOther(): Promise<void> {
    const chosen = chosenHostId();
    const other = otherHost(chosen);
    const save = (o: OtherLook) => this.d.state.set(OTHER_KEY, o);
    const at = this.now();
    if (!this.mac.installed(other)) return save({ at, host: other, installed: false, running: false });
    const pids = await this.mac.pids(other);
    if (pids === null) return save({ at, host: other, installed: true, running: null });
    if (!pids.length) return save({ at, host: other, installed: true, running: false });
    const all = (await this.mac.dockerAnswers(other)) ? await this.listOurs(other, false) : null;
    const list = all === null ? null : await this.listOurs(other, true);
    // Re-read after the waits (rule 3): a switch begun meanwhile owns both hosts now.
    if (this.flight || this.active() || chosenHostId() !== chosen) return;
    // None at all, running or not: known clear (a switch may go back beside it while its docker does not answer).
    if (all && !all.length) this.mac.noteCleared(other);
    // Stopped ones only: removed quietly (they would start at its next open, "unless stopped" after a quit).
    if (all?.length && list && !list.length) {
      for (const c of all) await this.mac.docker(other, ['rm', '-f', c], DOWN_LIMIT_MS).catch(() => '');
      this.d.log(`Engines' host watch: ${all.length} stopped container(s) of CineHarbor's removed from ${HOSTS[other].name}, which is not the chosen host`);
    }
    if (!list?.length) return save({ at, host: other, installed: true, running: true, ours: list === null ? null : [] });
    const names = list.map((c) => c.slice('cineharbor-'.length));
    this.d.log(`Engines' host watch: CineHarbor's containers run on ${HOSTS[other].name}, which is not the chosen host (${names.join(', ')}): removed, and ${HOSTS[other].name} quit`);
    save({ at, host: other, installed: true, running: true, ours: names });
    // Removed without the engines' hold: those of the chosen host are not touched.
    if (this.mac.composeThere()) await this.mac.docker(other, ['compose', '-f', COMPOSE_FILE, 'down', '--remove-orphans', '--timeout', '30'], DOWN_LIMIT_MS).catch(() => '');
    for (const c of (await this.listOurs(other, false)) ?? list) await this.mac.docker(other, ['rm', '-f', c], DOWN_LIMIT_MS).catch(() => '');
    const left = await this.listOurs(other, true);
    const rec: HostSwitchRecord = { from: other, to: chosen, phase: 'done', at, phaseAt: at, steps: [] };
    this.watching = rec;
    let quit: string | null;
    try {
      quit = left && !left.length ? await this.quit(rec, other) : 'its containers could not all be removed';
    } finally {
      this.watching = null;
    }
    this.d.log(`Engines' host watch: ${rec.steps.join('; ')}${quit ? `; not quit: ${quit}` : ''}`);
    save({ at, host: other, installed: true, running: !!quit, ours: left ?? names, removedAt: left && !left.length ? this.now() : undefined });
    this.d.notify?.({
      he: `⚠️ מנועי ההורדה רצו גם ב-${HOSTS[other].name}, שאינה התוכנה שנבחרה. CineHarbor עצר אותם שם${quit ? '' : ' וסגר אותה'}.`,
      en: `⚠️ The download engines were also running in ${HOSTS[other].name}, which is not the chosen program. CineHarbor stopped them there${quit ? '' : ' and closed it'}.`,
    });
  }

  /** The last look at the host that is not chosen. */
  otherLook(): OtherLook | null {
    return this.d.state.get<OtherLook>(OTHER_KEY);
  }

  /** Whether each host's app runs now (null: not known). Asks `ps` once per host. */
  async running(): Promise<Record<HostId, boolean | null>> {
    const look = async (h: HostId) => {
      const p = await this.mac.pids(h).catch(() => null);
      return p === null ? null : p.length > 0;
    };
    const [o, d] = await Promise.all([look('orbstack'), look('docker-desktop')]);
    return { orbstack: o, 'docker-desktop': d };
  }

  installed(h: HostId): boolean {
    return this.mac.installed(h);
  }

  start(): () => void {
    this.resume();
    // One look at once (a host opened by itself at the Mac's login is found now, not five minutes later).
    void this.watchOther();
    this.timer = setInterval(() => void this.watchOther(), WATCH_EVERY_MS);
    this.timer.unref?.();
    // Each minute: a switch that left the engines held is finished, and a Mac still on OrbStack moved when it is due.
    const retry = setInterval(() => {
      void this.retryTick();
      void this.leaveTick();
    }, 60_000);
    retry.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      clearInterval(retry);
    };
  }
}

export interface OtherLook {
  at: number;
  host: HostId;
  installed: boolean;
  /** Its app runs (null: not known). */
  running: boolean | null;
  /** CineHarbor's containers found running there (null: docker did not say). */
  ours?: string[] | null;
  removedAt?: number;
}

const hm = (t: number) => new Date(t).toISOString().slice(11, 16);

/**
 * Telegram's words while a failed move leaves the engines held: they stay stopped (never started in the old program
 * beside the new one, which could not be closed: they would run twice), and what to do on the Mac. `still`: told again.
 */
function heldWords(to: string, still: boolean): { he: string; en: string } {
  return {
    he: `⚠️ מנועי ההורדה ${still ? 'עדיין ' : ''}עצורים. המעבר ל-${to} לא הצליח, ואת ${to} אי אפשר היה לסגור, ולכן CineHarbor לא מפעיל אותם בשום מקום אחר (אחרת הם עלולים לרוץ פעמיים). ב-Mac: סגור את ${to}, או הפעל את ה-Mac מחדש. אחר כך CineHarbor יפעיל אותם שוב לבד.`,
    en: `⚠️ The download engines are ${still ? 'still ' : ''}stopped. The move to ${to} did not work, and ${to} could not be closed, so CineHarbor does not start them anywhere else (they could run twice). On the Mac: quit ${to}, or restart the Mac. CineHarbor then starts them again by itself.`,
  };
}

/**
 * Whether a failed start of the engines can be the host's doing, so that going back to the old host may mend it. Not
 * the host's: the library's disks and folder, the VPN (its key, its server refusing), the public address service, an
 * image download from the internet that failed (the registry, its limits, the internet itself), an engine that
 * answered and refused a setting (an HTTP status). Everything else is (rule 6: not known is "may be"): docker not
 * answering or not starting in time (`docker_start_timeout`), another program answering (`host_not_chosen`), docker
 * missing, a folder not shared with the host ("Mounts denied"), a container docker could not make or start.
 */
const NOT_THE_HOSTS: RegExp[] = [
  /^library_/,
  /^vpn_/,
  /^no_ip_service/,
  /\b(toomanyrequests|pull rate limit|manifest unknown|pull access denied|registry-1\.docker\.io|ghcr\.io|TLS handshake timeout|failed to resolve reference)\b/i,
  /\bHTTP [1-5]\d\d\b/,
];
export const hostCaused = (error: string): boolean => !NOT_THE_HOSTS.some((r) => r.test(error));

/**
 * State now's line "Engines' host": the chosen one, the switch's phase and since when, the host that is not chosen as
 * last seen (only while it is on the Mac, or something of CineHarbor's was found there), and, for a Mac still on
 * OrbStack, where its move to Docker Desktop stands (`leave`, from the instance; none in a test or not on a Mac). `!!`
 * when CineHarbor's containers were seen running on the host that is not chosen and are not known removed, or a switch
 * has been in one phase past its limit.
 */
export function hostLine(get: <T>(key: string) => T | null, now: number, holds: string[] = [], leave: LeaveState | null = null): { machine: string; state: string; since?: string; detail?: string; broken: string[] } {
  const v = get<string>('host.engine');
  const chosen: HostId = v === 'docker-desktop' ? 'docker-desktop' : 'orbstack';
  const r = get<HostSwitchRecord>(SWITCH_KEY);
  const o = get<OtherLook>(OTHER_KEY);
  const broken: string[] = [];
  let state = `${HOSTS[chosen].name} chosen`;
  let since: string | undefined;
  if (r && r.phase !== 'done') {
    state += `; switching from ${HOSTS[r.from].name} to ${HOSTS[r.to].name}, step "${r.phase}" since ${hm(r.phaseAt)} UTC`;
    since = new Date(r.phaseAt).toISOString();
    const limit = PHASE_LIMIT_MS[r.phase as Exclude<SwitchPhase, 'done'>];
    if (limit && now - r.phaseAt > limit) broken.push(`the switch of the engines' host has been at "${r.phase}" for over ${limit / 60_000} minutes`);
  } else if (r) state += `; last switch ${hm(r.at)} UTC from ${HOSTS[r.from].name} to ${HOSTS[r.to].name}${r.auto ? ' (by CineHarbor)' : ''}: ${r.outcome}${r.why ? ` (${r.why.slice(0, 100)})` : ''}`;
  const said: Partial<Record<LeaveState['state'], string>> = {
    install: 'waits for Docker Desktop to be installed on this Mac (the engines keep running on OrbStack)',
    due: 'begins now',
    approve: "waits for the owner's approval on Home: OrbStack runs other things too, or that could not be told",
    stopped: 'went back twice: no try by itself any more (a tap on Home while Docker Desktop answers tries once more)',
    held: 'failed and left the engines held (above)',
    terms: "waits for Docker Desktop's docker (OrbStack is gone; on the Mac, Docker Desktop may wait for its terms)",
  };
  if (leave && leave.state !== 'moving')
    state += `; the move to Docker Desktop ${said[leave.state] ?? `waits (${leave.why}${leave.nextAt ? `, next try ${hm(leave.nextAt)} UTC at the earliest` : ''})`}`;
  if (leave?.state === 'stopped') broken.push("the move of the engines to Docker Desktop did not work twice: CineHarbor does not try again by itself, and Home asks the owner to open Docker Desktop and tap");
  // The other host as last looked at: only while it is on the Mac (a Mac that never had OrbStack, or removed it, is not
  // told about it every time), or when something of CineHarbor's was found there.
  if (o && (o.installed || o.ours?.length)) {
    const name = HOSTS[o.host].name;
    // Said as a look, not an event: "closed at 20:46" was read as if something closed it then (1 December 2026).
    state += `; ${name}: ${!o.installed ? 'not installed' : o.running === null ? 'open or not, not known' : o.running ? 'open' : 'not open'} (last looked at ${hm(o.at)} UTC)`;
  }
  if (o) {
    const name = HOSTS[o.host].name;
    if (o.ours?.length && !o.removedAt) broken.push(`CineHarbor's containers run on ${name}, which is not the chosen host (${o.ours.join(', ')})`);
    // Open with a silent docker: what runs in it is not known (rule 6), and it may be the engines.
    if (o.running && o.ours === null) broken.push(`${name} is open and its docker does not answer: CineHarbor's containers may run there, beside the chosen host`);
  }
  const retrying = !!r?.retry && !r.retry.recoveredAt;
  if (r?.retry && retrying)
    broken.push(`the engines are held after a switch that failed: trying again to clear ${HOSTS[r.to].name} and go back to ${HOSTS[r.from].name} (${r.retry.tries} tries so far, the next at ${hm(r.retry.nextAt)} UTC)`);
  if (holds.includes(HOLD) && !(r && r.phase !== 'done') && !retrying) broken.push('held for a switch of the engines\' host that is not on its way');
  return { machine: "Engines' host", state, ...(since ? { since } : {}), ...(r?.steps.length ? { detail: r.steps.slice(-6).join('; ') } : {}), broken };
}

/**
 * The engines' start's own look (`StackManager.hostCheck`): the docker that answers must be the chosen host. A reason
 * to refuse, or null. A question that fails says nothing either way: docker answered a moment before, on the chosen
 * host's own socket, and the start's next steps fail by themselves if it is gone.
 */
export async function chosenHostCheck(ask: (args: string[]) => Promise<string> = (args) => runDocker(args, undefined, LIST_LIMIT_MS)): Promise<string | null> {
  const chosen = chosenHostId();
  const said = await ask(['info', '--format', '{{.OperatingSystem}}']).catch(() => null);
  const is = said === null ? null : hostOfDaemon(said);
  return is && is !== chosen ? `${HOSTS[is].name} answers where ${HOSTS[chosen].name} was asked` : null;
}

/** The one Core runs (set where the server is built); index.ts starts it on a Mac. */
export const hostSwitch: { instance: HostSwitch | null } = { instance: null };

export type InstallPhase = 'downloading' | 'waiting_for_drag' | 'installed' | 'failed';

/**
 * "Install Docker Desktop" (for a Mac still on OrbStack: its move begins once it is there): the installer downloaded
 * and opened in Finder, then a wait for the owner's drag into Applications (30 minutes). One at a time; in memory only
 * (a restart of Core in the middle loses nothing that matters: the download is kept in Downloads, and a tap again
 * opens it again).
 */
export class HostInstall {
  now: { host: HostId; phase: InstallPhase; at: number; error?: string } | null = null;
  private flight: Promise<void> | null = null;
  constructor(
    private log: (m: string) => void,
    private steps: { open: (log: (m: string) => void) => Promise<void>; wait: () => Promise<void>; installed: (host: HostId) => boolean } | null = null,
  ) {}

  start(): { ok: true; joined?: true } | { ok: false; error: string } {
    const host: HostId = 'docker-desktop';
    if (this.flight) return { ok: true, joined: true };
    const s = this.steps;
    if (!s) return { ok: false, error: 'host_requires_macos' };
    if (s.installed(host)) {
      this.now = { host, phase: 'installed', at: Date.now() };
      return { ok: true };
    }
    this.now = { host, phase: 'downloading', at: Date.now() };
    this.flight = (async () => {
      await s.open(this.log);
      this.now = { host, phase: 'waiting_for_drag', at: Date.now() };
      await s.wait();
      this.now = { host, phase: 'installed', at: Date.now() };
      this.log(`${HOSTS[host].name} is installed`);
    })()
      .catch((err) => {
        this.now = { host, phase: 'failed', at: Date.now(), error: msg(err) };
        this.log(`Installing ${HOSTS[host].name} failed (${msg(err)})`);
      })
      .finally(() => (this.flight = null));
    return { ok: true };
  }
}
