/**
 * The engines' host restarted by Core (the owner's decision, Nov 18).
 *
 * Why: the host's VM hung (its own log: "sampling stacks due to VM hang"; `docker info` gave no answer in 10 s; the
 * forwards of its ports failed) and only quitting and opening OrbStack on the Mac brought it back. The owner is
 * mostly away from home: Core does it by itself now.
 *
 * When: "the engines' host does not answer" (system/hostsilent.ts: Core's own looks at the host AND docker, both
 * without an answer, while the engines are meant to run) has held for 5 minutes. A host that answers slowly answers:
 * that fact is not said, so nothing happens. Not while the engines are held, "Stop everything", a library switch, a
 * disk disconnect or a disk erase is on, an update installs, or a start of the engines is on its way (except one that
 * is itself waiting for docker to answer: the hung host is what it waits for). At most once in 30 minutes, at most 3
 * times in 6 hours: after that it only says so, and the owner decides.
 *
 * How (each step with a limit, written down before it is taken, and logged in fixed words):
 *  1. quit: `orbctl stop` (OrbStack's own tool, when it is there) and the Mac's "quit app"; then wait for the app's
 *     processes to end. Still there after a minute: they are ended by their place on disk, the app's own folder
 *     (never by a name that could match another program): TERM, then KILL.
 *  2. start: open the app, and `orbctl start`.
 *  3. wait for docker to answer, 10 minutes at most. A start OrbStack refused (on Nov 22 and 26 its machine from
 *     before was still shutting down, "stuck exiting", for up to 8 minutes after the quit) is asked again every 90
 *     seconds meanwhile; that old process is waited for, never ended by Core.
 *  4. the engines' own start (`apply`, with its single flight, its holds and its disk checks) brings the containers
 *     up; this waits for it, 10 minutes at most. Nothing here starts a container itself.
 *
 * Saved first (`host.restart`, the last 20 restarts): a restart of Core in the middle carries on from the start of
 * the host (an open of a running app does nothing), or, when the record is older than everything can take, ends it as
 * "cut". One run at a time (`flight`, and a record on its way). Nothing here touches a torrent: a host that is away
 * pauses seeding for minutes, and every guard reads a list it could not get as "nothing known" (rule 6).
 *
 * The host restarted is the chosen one (stack/hosts.ts): Docker Desktop (the Mac's "quit app" and `open`), or OrbStack
 * on a Mac that still runs its engines there until its move (with its own `orbctl stop` first). Never while a switch of the host is
 * on its way (stack/hostswitch.ts): it quits one host and opens the other itself.
 *
 * The Mac's side (`mac`) is a private member that tests replace: a test never runs osascript, open, ps or docker.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { HostSaid } from '../system/hostsilent.ts';
import { eraseHolds } from '../system/diskeraserules.ts';
import { dockerReady } from './docker.ts';
import { chosenHostId, HOSTS, hostApp, type HostId } from './hosts.ts';

export const KEY = 'host.restart';
const KEEP = 20;
/** The host must have been silent this long (Core's own looks) before it is restarted. */
export const SILENT_FOR_MS = 5 * 60_000;
/** No second restart within this time of the last one (whatever became of it). */
export const COOLDOWN_MS = 30 * 60_000;
/** At most this many automatic restarts in `CAP_WINDOW_MS`; then only said. */
export const CAP = 3;
export const CAP_WINDOW_MS = 6 * 3_600_000;

/** `orbctl stop` gets this long; the Mac's "quit app" its own. */
export const STOP_ASK_MS = 60_000;
export const QUIT_ASK_MS = 20_000;
/** How long the app's processes are given to end after they were asked to. */
export const QUIT_WAIT_MS = 60_000;
/** After TERM, after KILL. */
export const TERM_WAIT_MS = 10_000;
export const KILL_WAIT_MS = 5_000;
/** Opening the app; `orbctl start`. */
export const START_ASK_MS = 120_000;
/**
 * Docker must answer within this, counted from the start. Four minutes were too short: on Nov 26 OrbStack's machine
 * from before took eight minutes to end after the quit, and the host came back by itself 100 s after Core gave up.
 */
export const DOCKER_WAIT_MS = 10 * 60_000;
/** While docker does not answer, a start OrbStack refused is asked again this often. */
export const START_AGAIN_MS = 90_000;
/** The engines' own start must end within this. */
export const ENGINES_WAIT_MS = 10 * 60_000;
/** Longer than all the steps together (about 27 minutes): a record still on its way after this was left by a run that died. */
export const ACTIVE_LIMIT_MS = 35 * 60_000;
const POLL_MS = 5_000;
const TICK_MS = 30_000;

export type Phase = 'quitting' | 'starting' | 'waiting' | 'engines' | 'done';
/** `back`: docker answers and the engines are up (or held meanwhile). `engines_late`: docker answers, the engines' start did not end in its 10 minutes. */
export type Outcome = 'back' | 'engines_late' | 'failed' | 'cut' | 'left_quit';
/** `left_quit`'s `why` is the reason that appeared while it quit (a `Wait`). */
export type FailWhy = 'no_app' | 'could_not_quit' | 'docker_not_back' | Wait;

export interface Restart {
  /** When it was decided (the record is written before the first step). */
  at: number;
  /** Since when the host had not answered. */
  silentSince: number;
  phase: Phase;
  /** Each step in fixed words, with its seconds from `at`. */
  steps: string[];
  /** The app's processes had to be ended (they did not end when asked). */
  forced?: boolean;
  outcome?: Outcome;
  why?: FailWhy;
  endedAt?: number;
  dockerAfterS?: number;
  enginesAfterS?: number;
  /** What the Mac looked like at the decision: fixed words and figures. */
  snapshot?: string[];
  /** The host's own last lines about a hang (masked as the report masks a host's log): for the report only. */
  hangLines?: string[];
  /** Carried on after a restart of Core, at this time. */
  resumed?: number;
  /** Left closed (`left_quit`): when the engines' own start was asked to open it again, once the reason was over. */
  reopenAsked?: number;
}

/** Why a restart is not made now (each said once in the log, while it lasts). */
export type Wait = 'held' | 'stop_everything' | 'library_switch' | 'disk_disconnect' | 'disk_erase' | 'disk_away' | 'update' | 'host_switch' | 'engines_starting' | 'cooldown' | 'cap';

const WAIT_WORDS: Record<Wait, string> = {
  held: 'the engines are held on purpose',
  stop_everything: '"Stop everything" is on',
  library_switch: 'a library switch is on its way',
  disk_disconnect: 'a disk is being disconnected',
  disk_erase: 'a disk is being erased',
  disk_away: 'a library disk is not at its place',
  update: 'an update of CineHarbor is being installed',
  host_switch: "the engines' host is being switched",
  engines_starting: 'a start of the engines is on its way',
  cooldown: 'it was restarted less than 30 minutes ago',
  cap: `it was restarted ${CAP} times in the last 6 hours: the owner decides now`,
};

/** The Mac's side. Replaced in tests. */
export interface HostMac {
  /** The app's folder (null: not there). */
  app(): string | null;
  /** OrbStack's own command-line tool inside the app, when it is there. */
  orbctl(app: string): string | null;
  /** Runs one program with a limit; rejects when it fails or passes its limit. */
  run(cmd: string, args: string[], limitMs: number): Promise<string>;
  /** The processes whose program lies inside the app's folder, in /Applications or ~/Applications (null: could not be found out). */
  pids(): Promise<number[] | null>;
  /** How many processes of the Mac's own virtual machine service run (OrbStack's machine runs in one; null: not known). Only counted, never ended. */
  vmLeft(): Promise<number | null>;
  kill(pids: number[], signal: 'SIGTERM' | 'SIGKILL'): void;
  /** Whether docker answers (`docker info`, its own 10 seconds). */
  dockerAnswers(): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  /** What may explain a hang: the Mac's load and memory, the host's own log. Fixed words and figures; never throws. */
  snapshot(): Promise<{ lines: string[]; hang: string[] }>;
}

const runProgram = (cmd: string, args: string[], limitMs: number) =>
  new Promise<string>((resolve, reject) => {
    // A failure keeps what the program printed (OrbStack says why it refused a start).
    execFile(cmd, args, { timeout: limitMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })) : resolve(String(stdout))));
  });

/**
 * The processes of `ps` whose program is inside one of `apps` (its folder and a slash: "OrbStack.app2" is not it). The
 * Mac's disk ignores case, so the folder is matched in any case.
 *
 * Left out: Core itself; with `withParent` (lines "pid ppid args"), every process Core started; and the docker programs
 * that live inside an app (Docker Desktop keeps its `docker`, its compose plugin and its key helpers in
 * `Contents/Resources/bin` and `cli-plugins`, OrbStack in `xbin`). Those are Core's own commands or someone's at a
 * Terminal, not the app: counted, a quit would kill Core's commands and never see the list empty.
 */
export function pidsInside(psOut: string, apps: string[], self = process.pid, withParent = false): number[] {
  const prefixes = apps.map((a) => `${a.replace(/\/+$/, '')}/`.toLowerCase());
  const out: number[] = [];
  for (const line of psOut.split('\n')) {
    const m = withParent ? /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) : /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const parent = withParent ? Number(m[2]) : null;
    const prog = (withParent ? m[3] : m[2]).toLowerCase();
    if (parent === self) continue;
    const inside = prefixes.find((p) => prog.startsWith(p));
    if (!inside || pid <= 1 || pid === self) continue;
    if (/^contents\/(resources\/(bin|cli-plugins)|macos\/xbin)\/(docker|docker-compose|docker-credential-[^\s/]*|com\.docker\.cli)(\s|$)/.test(prog.slice(inside.length))) continue;
    if (/\/cli-plugins\//.test(prog.split(' ')[0])) continue;
    out.push(pid);
  }
  return out;
}

/** One of the host's own lines, as kept with a restart: the report's masks for a host's log, and IPv4 addresses too. */
export function maskHang(line: string, mask: (t: string) => string = (t) => t): string {
  return mask(line).replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[address]').slice(0, 300);
}

/** The lines of the host's own log that tell of a hang, in the last 64 KB of up to four `.log` files (the newest first). */
export function hangLinesOf(dir: string): { count: number; last: string[] } {
  let files: { name: string; at: number; size: number }[] = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.log'))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, at: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, 4);
  } catch {
    return { count: 0, last: [] };
  }
  let count = 0;
  const last: string[] = [];
  for (const f of files) {
    try {
      const len = Math.min(f.size, 64 * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(path.join(dir, f.name), 'r');
      try {
        fs.readSync(fd, buf, 0, len, f.size - len);
      } finally {
        fs.closeSync(fd);
      }
      const lines = buf.toString('utf8').split('\n').filter((l) => /\bhang\b|\bhung\b/i.test(l));
      count += lines.length;
      last.push(...lines.slice(-3));
    } catch {
      /* not readable: not counted */
    }
  }
  return { count, last: last.slice(-3) };
}

/** The chosen host (stack/hosts.ts): the one restarted. Read at each use: a switch changes it. */
const chosen = () => HOSTS[chosenHostId()];

export const macSide: HostMac = {
  app: () => hostApp(chosenHostId()),
  orbctl: (app) => [path.join(app, 'Contents', 'MacOS', 'xbin', 'orbctl'), path.join(app, 'Contents', 'MacOS', 'bin', 'orbctl')].find((p) => fs.existsSync(p)) ?? null,
  run: runProgram,
  pids: async () => {
    try {
      return pidsInside(await runProgram('ps', ['-axww', '-o', 'pid=,ppid=,args='], 10_000), chosen().apps, process.pid, true);
    } catch {
      return null;
    }
  },
  vmLeft: async () => {
    try {
      const out = await runProgram('ps', ['-axww', '-o', 'pid=,args='], 10_000);
      return out.split('\n').filter((l) => /com\.apple\.Virtualization\.VirtualMachine/i.test(l)).length;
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
  dockerAnswers: () => dockerReady(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  snapshot: async () => {
    const lines: string[] = [];
    const [l1, l5, l15] = os.loadavg();
    lines.push(`load average ${l1.toFixed(1)} ${l5.toFixed(1)} ${l15.toFixed(1)} (${os.cpus().length} processors)`);
    const ask = (cmd: string, args: string[]) => (process.platform === 'darwin' ? runProgram(cmd, args, 3_000).catch(() => null) : Promise.resolve(null));
    const [swap, pressure] = await Promise.all([ask('sysctl', ['-n', 'vm.swapusage']), ask('memory_pressure', ['-Q'])]);
    const used = swap && /used = (\S+)/.exec(swap)?.[1];
    const total = swap && /total = (\S+)/.exec(swap)?.[1];
    lines.push(`swap used: ${used && total ? `${used} of ${total}` : 'not known'}`);
    const free = pressure && /free percentage:\s*(\d+)%/.exec(pressure)?.[1];
    lines.push(`memory free: ${free ? `${free}%` : 'not known'}`);
    const hang = hangLinesOf(chosen().logDir);
    lines.push(`the host's own log: ${hang.count} line(s) about a hang in its last 64 KB`);
    let masked: string[] = [];
    try {
      const { maskHostLog, maskPrivate } = await import('../system/hostreport.ts');
      masked = hang.last.map((l) => maskHang(l, (t) => maskHostLog(maskPrivate(t))));
    } catch {
      masked = [];
    }
    return { lines, hang: masked };
  },
};

export interface HostRestartParts {
  /** "The engines' host does not answer" (system/hostsilent.ts), from memory. */
  said: () => HostSaid;
  /** `disksAway`: a library disk is not at its place (not mounted at its path, or the start waits for one). */
  stack: {
    holds: () => string[];
    applying: () => boolean;
    phaseNow: () => string;
    apply: () => void;
    disksAway: () => boolean;
    /** The engines that use the library disks are known stopped by Core's own stop: OrbStack opened leaves them stopped. */
    containersKnownStopped: () => boolean;
    /** The engines' start is opening OrbStack itself right now. */
    openingHost: () => boolean;
  };
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  /** An update of CineHarbor is being installed (its restart follows). */
  updating: () => boolean;
  setupComplete: () => boolean;
  /** Core's log (and the morning summary's count of what was fixed by itself). */
  log: (m: string) => void;
  /** A message to the owner (Telegram, under "Problems"), in the owner's language. */
  notify?: (text: { he: string; en: string }) => void;
  /** Something playing, for the snapshot: viewing mode's word, and the plays followed on TVs. Fixed words only. */
  playing?: () => string;
  /** The host restarted: the chosen one unless given (stack/hosts.ts). */
  host?: () => HostId;
  now?: () => number;
  /** A clock that does not run while the Mac sleeps: every wait's limit goes by it (a sleep is not "no answer"). */
  mono?: () => number;
}

const clock = (t: number) => new Date(t).toISOString().slice(11, 16);
const secs = (ms: number) => Math.max(0, Math.round(ms / 1000));

export class HostRestart {
  /** The Mac's side: replaced in tests. */
  private mac: HostMac = macSide;
  private now: () => number;
  private mono: () => number;
  private flight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** The silent stretch being watched (its `since`), and how many looks of this watch found it silent. */
  private watched: number | null = null;
  private looks = 0;
  /** The reason last logged for not restarting (logged once while it lasts). */
  private waitSaid: Wait | null = null;
  /** The stretch for which "will not try again by itself" was sent. */
  private capSentFor: number | null = null;

  constructor(private d: HostRestartParts) {
    this.now = d.now ?? Date.now;
    this.mono = d.mono ?? (() => performance.now());
  }

  runs(): Restart[] {
    const s = this.d.state.get<Restart[]>(KEY);
    return Array.isArray(s) ? s.filter((r) => r && typeof r.at === 'number') : [];
  }

  /** The restart on its way (stored), if any. */
  active(): Restart | null {
    const last = this.runs().at(-1);
    return last && last.phase !== 'done' ? last : null;
  }

  /** Whether this run of Core is working on a restart now. */
  working(): boolean {
    return !!this.flight;
  }

  /** This run of Core is quitting or opening the host right now: the engines' start waits (rule 4: its open must not meet this quit). */
  quittingOrOpening(): boolean {
    if (this.deciding) return true;
    const a = this.active();
    return !!this.flight && !!a && (a.phase === 'quitting' || a.phase === 'starting');
  }
  /** From the decision until its record is written (the snapshot's seconds): the engines' start already waits. */
  private deciding = false;

  private save(r: Restart): void {
    const list = this.runs();
    const i = list.findIndex((x) => x.at === r.at);
    if (i >= 0) list[i] = r;
    else list.push(r);
    this.d.state.set(KEY, list.slice(-KEEP));
  }

  /** What keeps a restart from being made now (null: nothing). Reads memory and the store only. */
  private waitReason(now: number): Wait | null {
    const block = this.blocker(now);
    if (block) return block;
    // A start that is itself waiting for docker to answer is waiting for exactly this host: it does not hold it up.
    if (this.d.stack.applying() && this.d.stack.phaseNow() !== 'starting_docker') return 'engines_starting';
    // ... except at the moment it opens OrbStack itself: a quit now would meet that open (rule 4).
    if (this.d.stack.openingHost()) return 'engines_starting';
    const runs = this.runs();
    const last = runs.at(-1);
    if (last && now - last.at < COOLDOWN_MS) return 'cooldown';
    if (runs.filter((r) => now - r.at < CAP_WINDOW_MS).length >= CAP) return 'cap';
    return null;
  }

  /**
   * What forbids the host to be opened now: OrbStack opened starts every container by itself (their rule is "unless
   * stopped"), so whatever holds the engines, or a library disk not at its place, forbids it. Read before the quit and
   * again right before the open.
   */
  private blocker(now: number): Wait | null {
    if (this.d.stack.holds().length) return 'held';
    // A switch of the host quits one and opens the other: a restart must not meet it (rule 4).
    const sw = this.d.state.get<{ phase?: string }>('host.switch');
    if (sw?.phase && sw.phase !== 'done') return 'host_switch';
    // Stop everything forbids the engines only from `stopping` on: while it waits for the private site's seeding it reads the
    // download program, which needs the host open.
    const quiet = this.d.state.get<{ phase?: string }>('quiet.all');
    if (quiet?.phase === 'stopping' || quiet?.phase === 'stopped') return 'stop_everything';
    const mig = this.d.state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
    if (mig?.phase === 'switching' || mig?.engineHold || mig?.plexStopped) return 'library_switch';
    if (this.d.state.get('disks.disconnected')) return 'disk_disconnect';
    if (eraseHolds(this.d.state, now)) return 'disk_erase';
    if (this.d.stack.disksAway()) return 'disk_away';
    if (this.d.updating()) return 'update';
    return null;
  }

  /**
   * For Home's line while the host does not answer: `running` (a restart is on its way), `soon` (one comes once it has
   * lasted five minutes), or why none comes. Null: nothing to say (it answers). From memory and the store.
   */
  prospect(): 'running' | 'soon' | Wait | null {
    if (this.d.said().state !== 'silent') return null;
    if (this.active()) return 'running';
    return this.waitReason(this.now()) ?? 'soon';
  }

  /** The host silent for 5 minutes or more (its `since`), else null. */
  private silentLong(now: number): number | null {
    const s = this.d.said();
    return s.state === 'silent' && now - s.since >= SILENT_FOR_MS ? s.since : null;
  }

  /** Every 30 seconds: decides, from memory and the store. Starts the restart in the background. Never throws. */
  tick(): void {
    try {
      this.step();
    } catch (err) {
      this.d.log(`Engines' host restart: the watch failed (${err instanceof Error ? err.message : err})`);
    }
  }

  private step(): void {
    if (this.flight || !this.d.setupComplete()) return;
    const now = this.now();
    // Left closed for a reason that is over now (a Stop everything given up while it waited, an erase that ended): not
    // every such end starts the engines, so the engines' own start is asked once here (it opens the host).
    const last = this.runs().at(-1);
    if (last?.outcome === 'left_quit' && !last.reopenAsked && !this.blocker(now)) {
      last.reopenAsked = now;
      this.save(last);
      this.d.log(`Engines' host restart: the reason it was left closed is over (${last.why}): the engines' start asked to open it again`);
      this.d.stack.apply();
    }
    const said = this.d.said();
    if (said.state !== 'silent') {
      // The host answers again (or nothing is said): what was watched ends, with one line if it was logged.
      if (this.watched != null && said.state === 'answers') this.d.log(`The engines' host answers again after ${Math.round((now - this.watched) / 60_000)} min without an answer (${this.looks} looks without an answer); it was not restarted`);
      if (said.state === 'answers' || this.watched == null) this.forget();
      return;
    }
    if (said.since !== this.watched) {
      this.watched = said.since;
      this.looks = 0;
      this.waitSaid = null;
      this.d.log(`The engines' host has not answered since ${clock(said.since)} UTC (Core's own looks at it and at docker); it is restarted after ${SILENT_FOR_MS / 60_000} minutes of this`);
    }
    this.looks++;
    // A restart left on its way (Core restarted in the middle) is carried on by `resume`, never begun again here.
    if (this.active()) return;
    const since = this.silentLong(now);
    if (since == null) return;
    const why = this.waitReason(now);
    if (why) {
      if (why !== this.waitSaid) {
        this.waitSaid = why;
        const last = this.runs().at(-1);
        this.d.log(`The engines' host has not answered for ${Math.round((now - since) / 60_000)} min (${this.looks} looks without an answer): not restarting it now — ${WAIT_WORDS[why]}${why === 'cooldown' && last ? ` (at ${clock(last.at)} UTC)` : ''}`);
        if (why === 'cap' && this.capSentFor !== since) {
          this.capSentFor = since;
          this.d.notify?.({
            he: `⚠️ התוכנה שמריצה את ההורדות ב-Mac (${this.hostNames().name}) שוב לא עונה. CineHarbor כבר הפעיל אותה מחדש ${CAP} פעמים ב-6 השעות האחרונות, ולא ינסה שוב לבד. ב-Mac: סגור את ${this.hostNames().name} ופתח אותו שוב.`,
            en: `⚠️ The program that runs the downloads on the Mac (${this.hostNames().name}) stopped answering again. CineHarbor already restarted it ${CAP} times in the last 6 hours and will not try again by itself. On the Mac, quit ${this.hostNames().name} and open it again.`,
          });
        }
      }
      return;
    }
    this.waitSaid = null;
    const p = this.begin(since).catch((err) => this.d.log(`Engines' host restart: failed (${err instanceof Error ? err.message : err})`));
    this.flight = p.finally(() => {
      this.flight = null;
    });
  }

  /** The host's name and the name the Mac's "quit app" knows it by. */
  private hostNames(): { name: string; appName: string } {
    return HOSTS[this.d.host?.() ?? chosenHostId()];
  }

  private forget(): void {
    this.watched = null;
    this.looks = 0;
    this.waitSaid = null;
  }

  private playing(): string {
    try {
      return this.d.playing?.() ?? 'not known';
    } catch {
      return 'not known';
    }
  }

  /** The decision: a snapshot, a second look (rule 3), the record, then the steps. */
  private async begin(since: number): Promise<void> {
    this.deciding = true;
    try {
      await this.decide(since);
    } finally {
      this.deciding = false;
    }
  }

  private async decide(since: number): Promise<void> {
    const decidedAt = this.now();
    const snap = await this.mac.snapshot().catch(() => ({ lines: ['not taken'], hang: [] as string[] }));
    const snapshot = [...snap.lines, `playing: ${this.playing()}`];
    // Read again after the wait: the host may answer now, or somebody may hold the engines.
    const now = this.now();
    if (this.silentLong(now) == null) {
      this.d.log("Engines' host restart: not made — the host answers again");
      return;
    }
    const why = this.waitReason(now);
    if (why) {
      this.d.log(`Engines' host restart: not made — ${WAIT_WORDS[why]}`);
      return;
    }
    const n = this.runs().filter((r) => now - r.at < CAP_WINDOW_MS).length + 1;
    const rec: Restart = { at: now, silentSince: since, phase: 'quitting', steps: [], snapshot, ...(snap.hang.length ? { hangLines: snap.hang } : {}) };
    this.save(rec);
    this.deciding = false;
    this.d.log(
      `The engines' host has not answered for ${Math.round((now - since) / 60_000)} min (${this.looks} looks without an answer): restarting it (restart ${n} of at most ${CAP} in 6 hours; decided in ${secs(now - decidedAt)} s). At this moment: ${snapshot.join('; ')}`,
    );
    await this.steps(rec, 'quitting');
  }

  /** At Core's start: a restart left on its way is carried on, or ended as cut when it is older than everything can take. */
  resume(): void {
    const rec = this.active();
    if (!rec || this.flight) return;
    const now = this.now();
    if (now - rec.at > ACTIVE_LIMIT_MS) {
      this.end(rec, 'cut', undefined, `cut by a restart of Core at the step "${rec.phase}"; not carried on (begun ${Math.round((now - rec.at) / 60_000)} min ago)`);
      return;
    }
    rec.resumed = now;
    // From the start of the host: whether the quit had ended is not known, and an open of a running app does nothing.
    const from: Phase = rec.phase === 'engines' ? 'engines' : rec.phase === 'waiting' ? 'waiting' : 'starting';
    this.note(rec, `carried on after a restart of Core (it was at "${rec.phase}")`);
    const p = this.steps(rec, from).catch((err) => this.d.log(`Engines' host restart: failed (${err instanceof Error ? err.message : err})`));
    this.flight = p.finally(() => {
      this.flight = null;
    });
  }

  /** One step in fixed words: stored with its seconds from the decision, and logged. */
  private note(rec: Restart, words: string): void {
    rec.steps = [...rec.steps, `+${secs(this.now() - rec.at)} s ${words}`];
    this.save(rec);
    this.d.log(`Engines' host restart: ${words}`);
  }

  private setPhase(rec: Restart, phase: Phase): void {
    rec.phase = phase;
    this.save(rec);
  }

  private async ask(cmd: string, args: string[], limitMs: number): Promise<string> {
    return (await this.asked(cmd, args, limitMs)).words;
  }

  /** `ok`: it ended well. `oldMachine`: OrbStack refused because its machine from before is still shutting down. */
  private async asked(cmd: string, args: string[], limitMs: number): Promise<{ words: string; ok: boolean; oldMachine: boolean }> {
    const t0 = this.mono();
    try {
      await this.mac.run(cmd, args, limitMs);
      return { words: `ended in ${secs(this.mono() - t0)} s`, ok: true, oldMachine: false };
    } catch (err) {
      const e = err as { killed?: boolean; code?: string; signal?: string; message?: string; stdout?: string; stderr?: string };
      if (e.code === 'ENOENT') return { words: 'the tool is not there', ok: false, oldMachine: false };
      if (e.killed || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT') return { words: `no answer in ${secs(limitMs)} s`, ok: false, oldMachine: false };
      const said = `${e.message ?? ''} ${e.stdout ?? ''} ${e.stderr ?? ''}`;
      const oldMachine = /stuck (exiting|shutting down)/i.test(said);
      const why = oldMachine ? "; OrbStack's machine from before is still shutting down (waited for, never ended by CineHarbor)" : '';
      return { words: `failed after ${secs(this.mono() - t0)} s${why}`, ok: false, oldMachine };
    }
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

  private async steps(rec: Restart, from: Phase): Promise<void> {
    const app = this.mac.app();
    if (!app) {
      this.end(rec, 'failed', 'no_app', `${this.hostNames().name} is not in Applications: nothing to restart`);
      return;
    }
    const orbctl = this.mac.orbctl(app);
    let couldNotQuit: number | null = null;
    // A start carried on from `waiting` after a restart of Core is not known to have been taken: asked again too.
    let startRefused = from === 'waiting';

    if (from === 'quitting') {
      // 1. Asked to quit: OrbStack's own tool stops its machine; the Mac's "quit app" ends the app.
      if (orbctl) this.note(rec, `quit asked (orbctl stop): ${await this.ask(orbctl, ['stop'], STOP_ASK_MS)}`);
      this.note(rec, `quit asked (quit app): ${await this.ask('osascript', ['-e', `quit app "${this.hostNames().appName}"`], QUIT_ASK_MS)}`);
      const t0 = this.mono();
      let left: number[] | null = null;
      const gone = await this.until(async () => {
        left = await this.mac.pids();
        return left !== null && left.length === 0;
      }, QUIT_WAIT_MS);
      if (gone) this.note(rec, `quit done in ${secs(this.mono() - t0)} s`);
      else if (left === null) this.note(rec, 'whether it quit is not known (the list of processes could not be read): nothing is ended by force');
      else {
        // 2. Still there: its own processes (by their place inside the app's folder) are ended.
        rec.forced = true;
        this.note(rec, `still running after ${secs(QUIT_WAIT_MS)} s: ending its ${(left as number[]).length} process(es) (TERM)`);
        this.mac.kill(left, 'SIGTERM');
        let after = await this.waitGone(TERM_WAIT_MS);
        if (after?.length) {
          this.note(rec, `${after.length} process(es) still there after ${secs(TERM_WAIT_MS)} s: KILL`);
          this.mac.kill(after, 'SIGKILL');
          after = await this.waitGone(KILL_WAIT_MS);
        }
        // The machine itself runs in a process of the Mac's own service, outside the app: only counted (Core never ends it).
        const vm = await this.mac.vmLeft().catch(() => null);
        if (vm) this.note(rec, `${vm} process(es) of the Mac's own virtual machine service still running (OrbStack's machine, possibly other virtual machines too; not ended by Core)`);
        if (after?.length) {
          couldNotQuit = after.length;
          this.note(rec, `${after.length} process(es) still there after the forced stop`);
        } else this.note(rec, after === null ? 'ended by force (whether every process ended is not known)' : `ended by force in ${secs(this.mono() - t0)} s`);
      }
    }

    if (from === 'quitting' || from === 'starting') {
      // 3. Read again right before the open (rule 3): OrbStack opened starts every container by itself, so a hold or a
      // library disk away that came while it quit leaves it closed; the engines' own start opens it once that is over.
      const block = this.blocker(this.now());
      if (block && !this.d.stack.containersKnownStopped()) {
        this.end(rec, 'left_quit', block, `left closed: ${WAIT_WORDS[block]} (the engines' own start opens it again once that is over)`);
        return;
      }
      // Known stopped by Core's own stop, the engines that use the disks stay stopped when it opens: remote access comes back.
      if (block) this.note(rec, `opened all the same: the engines that use the library disks are known stopped (${WAIT_WORDS[block]})`);
      // The record says so first: a restart of Core from here on opens it again, which does nothing to a running app.
      this.setPhase(rec, 'starting');
      // Opened also after a quit that could not be completed: never leave the engines down without a word (an open of
      // a running app does nothing).
      this.note(rec, `start asked (open the app): ${await this.ask('open', ['-a', app], START_ASK_MS)}`);
      if (orbctl) {
        const r = await this.asked(orbctl, ['start'], START_ASK_MS);
        startRefused = !r.ok;
        this.note(rec, `start asked (orbctl start): ${r.words}`);
      }
      if (couldNotQuit != null) {
        this.end(rec, 'failed', 'could_not_quit', 'it could not be quit: opened again as it was');
        return;
      }
      this.setPhase(rec, 'waiting');
    }

    if (from !== 'engines') {
      // 4. Docker answers: the host is back.
      const t0 = this.mono();
      let askAt = t0 + START_AGAIN_MS;
      const up = await this.until(async () => {
        if (await this.mac.dockerAnswers()) return true;
        // A start OrbStack refused (its machine from before still shutting down) is asked again; one it took is left
        // to run. `orbctl start` of a host that is starting or running does nothing.
        if (orbctl && startRefused && this.mono() >= askAt) {
          const r = await this.asked(orbctl, ['start'], START_ASK_MS);
          startRefused = !r.ok;
          askAt = this.mono() + START_AGAIN_MS;
          this.note(rec, `start asked again (orbctl start): ${r.words}`);
        }
        return false;
      }, DOCKER_WAIT_MS);
      if (!up) {
        this.end(rec, 'failed', 'docker_not_back', `docker did not answer within ${DOCKER_WAIT_MS / 60_000} minutes of the start`);
        return;
      }
      rec.dockerAfterS = secs(this.mono() - t0);
      this.note(rec, `docker answers after ${rec.dockerAfterS} s`);
      this.setPhase(rec, 'engines');
    }

    // 5. The engines' own start brings the containers up (refused by itself under a hold, joined to one on its way).
    if (this.d.stack.holds().length) {
      this.end(rec, 'back', undefined, 'the engines are held meanwhile: not started');
      return;
    }
    const block = this.blocker(this.now());
    if (block) {
      this.end(rec, 'back', undefined, `the engines are not started: ${WAIT_WORDS[block]} (their own start does it once that is over)`);
      return;
    }
    this.d.stack.apply();
    this.note(rec, "the engines' start asked");
    const t1 = this.mono();
    const ready = await this.until(() => this.d.stack.holds().length > 0 || (this.d.stack.phaseNow() === 'ready' && !this.d.stack.applying()), ENGINES_WAIT_MS, 10_000);
    if (ready && this.d.stack.holds().length) {
      this.end(rec, 'back', undefined, 'the engines were held meanwhile');
      return;
    }
    if (!ready) {
      this.end(rec, 'engines_late', undefined, `the engines were not up within ${ENGINES_WAIT_MS / 60_000} minutes (their start goes on by itself)`);
      return;
    }
    rec.enginesAfterS = secs(this.mono() - t1);
    this.end(rec, 'back', undefined, `the engines are up after ${rec.enginesAfterS} s`);
  }

  /** The app's processes left after `limitMs` (null: could not be found out). */
  private async waitGone(limitMs: number): Promise<number[] | null> {
    let left: number[] | null = null;
    await this.until(async () => {
      left = await this.mac.pids();
      return left !== null && left.length === 0;
    }, limitMs, 1_000);
    return left;
  }

  private end(rec: Restart, outcome: Outcome, why: FailWhy | undefined, words: string): void {
    this.note(rec, words);
    rec.phase = 'done';
    rec.outcome = outcome;
    if (why) rec.why = why;
    rec.endedAt = this.now();
    this.save(rec);
    const took = `${secs(rec.endedAt - rec.at)} s`;
    const at = clock(rec.at);
    if (outcome === 'back' || outcome === 'engines_late') {
      // Counted by the morning summary among what was fixed by itself (system/autofix.ts).
      this.d.log(`The engines' host was restarted and answers again (restart at ${at} UTC, ${rec.forced ? 'ended by force' : 'quit when asked'}, docker after ${rec.dockerAfterS ?? '?'} s, ${outcome === 'back' ? 'engines up' : 'engines still starting'}; ${took} in all)`);
      this.d.notify?.({
        he: outcome === 'back' ? '✅ התוכנה שמריצה את ההורדות ב-Mac הפסיקה לענות, אז CineHarbor הפעיל אותה מחדש. ההורדות חזרו.' : '✅ התוכנה שמריצה את ההורדות ב-Mac הפסיקה לענות, אז CineHarbor הפעיל אותה מחדש. היא עונה שוב; מנועי ההורדה עוד עולים.',
        en: outcome === 'back' ? '✅ The program that runs the downloads on the Mac stopped answering, so CineHarbor restarted it. Downloads are back.' : '✅ The program that runs the downloads on the Mac stopped answering, so CineHarbor restarted it. It answers again; the download engines are still starting.',
      });
    } else if (outcome === 'left_quit') {
      this.d.log(`Engines' host restart at ${at} UTC: the host was quit and left closed (${why}); the engines' own start opens it again; ${took} in all`);
      this.d.notify?.({
        he: '⚠️ התוכנה שמריצה את ההורדות ב-Mac הפסיקה לענות. CineHarbor סגר אותה כדי להפעיל אותה מחדש, אבל בינתיים משהו ב-Mac דרש שההורדות יישארו עצורות (דיסק שאינו מחובר, "עצור הכול" או החלפת דיסק), ולכן השאיר אותה סגורה. היא תיפתח מעצמה כשזה ייגמר.',
        en: '⚠️ The program that runs the downloads on the Mac stopped answering. CineHarbor closed it to restart it, but meanwhile something on the Mac needed the downloads stopped (a disk not connected, Stop everything or a disk change), so it left it closed. It opens again by itself once that is over.',
      });
    } else {
      this.d.log(`Engines' host restart at ${at} UTC ${outcome === 'cut' ? 'was cut by a restart of Core' : `failed (${why})`}; ${took} in all`);
      if (outcome === 'failed')
        this.d.notify?.({
          he: `⚠️ התוכנה שמריצה את ההורדות ב-Mac (${this.hostNames().name}) הפסיקה לענות. CineHarbor ניסה להפעיל אותה מחדש וזה לא הצליח. ב-Mac: סגור את ${this.hostNames().name} ופתח אותו שוב.`,
          en: `⚠️ The program that runs the downloads on the Mac (${this.hostNames().name}) stopped answering. CineHarbor tried to restart it and it did not come back. On the Mac, quit ${this.hostNames().name} and open it again.`,
        });
    }
  }

  start(): () => void {
    this.resume();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    };
  }

  /** The report's lines: each kept restart with its times, its steps and its outcome. */
  lines(): string[] {
    return restartLines(this.runs(), this.now(), this.working());
  }
}

/** The report's lines from the stored restarts. Times, fixed words and figures only (the host's own lines are masked). */
export function restartLines(runs: Restart[], now: number, working: boolean): string[] {
  const head = `Restarts of the engines' host by Core (the last ${KEEP}; at most ${CAP} in 6 hours, 30 minutes apart):`;
  if (!runs.length) return [`${head} none`];
  const out = [head];
  for (const r of runs) {
    const day = new Date(r.at).toISOString().slice(0, 16).replace('T', ' ');
    const state =
      r.phase !== 'done'
        ? `on its way (step "${r.phase}", ${Math.round((now - r.at) / 60_000)} min)${working ? '' : ' — nothing in this run of Core is working on it'}`
        : `${r.outcome}${r.why ? ` (${r.why})` : ''}, ${secs((r.endedAt ?? r.at) - r.at)} s in all`;
    out.push(`  ${day} UTC — silent since ${clock(r.silentSince)} UTC — ${state}`);
    if (r.snapshot?.length) out.push(`    at the decision: ${r.snapshot.join('; ')}`);
    for (const s of r.steps) out.push(`    ${s}`);
    for (const h of r.hangLines ?? []) out.push(`    the host's own log: ${h}`);
  }
  return out;
}

/**
 * Home's health line for the restarts (null: none to say): one on its way; one that brought the host back in the last
 * 3 hours; one that failed while the host still does not answer; or the cap reached while it does not answer.
 */
export function restartItem(runs: Restart[], said: HostSaid, now: number): { id: 'hostRestart'; level: 'info' | 'warn' | 'error'; params: Record<string, string> } | null {
  const last = runs.at(-1);
  // The host's own name for the two lines that ask the owner to quit and open it (the screen's words name no program).
  const item = (state: string, level: 'info' | 'warn' | 'error', r: Restart) => ({ id: 'hostRestart' as const, level, params: { state, at: new Date(r.at).toISOString(), ...(state === 'failed' || state === 'cap' ? { name: HOSTS[chosenHostId()].name } : {}) } });
  if (last && last.phase !== 'done' && now - last.at <= ACTIVE_LIMIT_MS) return item('running', 'info', last);
  const silentLong = said.state === 'silent' && now - said.since >= SILENT_FOR_MS;
  if (silentLong && runs.filter((r) => now - r.at < CAP_WINDOW_MS).length >= CAP && last && now - last.at >= COOLDOWN_MS) return item('cap', 'warn', last);
  if (!last || last.phase !== 'done' || !last.endedAt) return null;
  // Left closed for a hold or a disk: said until the host answers again (the engines' own start opens it), 6 hours at most.
  if (last.outcome === 'left_quit' && said.state !== 'answers' && now - last.endedAt < CAP_WINDOW_MS) return item('left_quit', 'warn', last);
  // A failure is said only while the host still does not answer: once it answers it needs nobody.
  if ((last.outcome === 'failed' || last.outcome === 'cut') && said.state === 'silent') return item('failed', 'error', last);
  if (now - last.endedAt < 3 * 3_600_000) {
    if (last.outcome === 'back') return item('back', 'info', last);
    if (last.outcome === 'engines_late') return item('late', 'info', last);
  }
  return null;
}

/** The one Core runs (set where Core starts, on a Mac); health and the report read it. */
export const hostRestart: { instance: HostRestart | null } = { instance: null };
