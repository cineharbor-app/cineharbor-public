/**
 * "The engines' host does not answer": one fact, kept here and nowhere else.
 *
 * Why (Nov 16): the host stopped answering in stretches of up to four minutes while the router and the internet
 * answered every time, and docker did not answer in ten seconds. The app showed "not known" lines and a VPN that
 * looked down, and the owner could not tell whether it was the VPN, the home network or something else.
 *
 * It is true when BOTH held for two minutes in a row: every look of the home-network watch at the engines' host got
 * no answer, AND docker itself did not answer (silent or failed; a docker that answers and lists nothing has
 * answered). Also when the page alone has been silent for five minutes while docker answers (1 December 2026: the
 * host's network hung, every engine silent, docker up). The first answer of the page ends it. It is said only while the engines are meant to run (ready or
 * starting, not held, not being stopped): a host that is stopped under "Stop everything" is as it should be.
 * "Nothing listens there" is an answer too: that is engines stopped or starting, not a host that hangs.
 *
 * It only SAYS: Home's health card, the Telegram alert, State now and the report read it. Nothing here starts,
 * stops or restarts anything, and nothing may act on it (rule 6: a silent docker tells nothing about containers).
 *
 * No timer of its own: `step` runs after each round of the watch (every 30 seconds), and reads the shared docker
 * view as the engines' manager last saw it. Only while the host's page is silent and nobody has asked docker for a
 * minute does it ask, through the shared view (one flight, docker's own ten seconds), at most once a minute.
 *
 * In memory, with its start. Stored is only `host.silent`: the last 10 stretches, so that the report can say when
 * it last happened after Core restarted. While a stretch is open the time of its last silent look is stored with it
 * (`seen`), because a stretch is only as long as somebody looked:
 *  - Looks that stopped for more than five minutes (Core was away, the Mac slept or was switched off) end what was
 *    said. Until a look says which, nothing is said (neither "does not answer" nor "answers again").
 *  - After such a gap, and after any restart of Core, "does not answer" needs two minutes that THIS run saw itself:
 *    the card advises to restart the Mac, and the first minute after a boot, when nothing answers yet, must not say
 *    "not answering since yesterday".
 *  - Then: last stored look and this run's first silent look at most five minutes apart (Core's own restart) → the
 *    same stretch, from its first start. Further apart → the old stretch ends at its last look, marked "its end was
 *    not seen", and a new one begins at this run's first silent look. Time nobody looked is never counted as silence.
 *  - Engines that were not meant to run (a hold, an error) and are meant to again: the silence counts from then,
 *    since until then the host was allowed to be down. So a stretch never begins inside a hold, and no two stretches
 *    begin at the same moment.
 */
import { chosenHostId, type HostId } from '../stack/hosts.ts';

export type HostSaid = { state: 'silent'; since: number } | { state: 'answers' } | { state: 'unsaid' };
/** `seen`: the last silent look, while open. `endSeen: false`: the looks stopped in it, and `until` is the last of them. */
type Stretch = { since: string; seen?: string; until?: string; endSeen?: false; mac?: string[] };
type Read = { kind: 'silent'; since: number } | { kind: 'answers' | 'notMeant' | 'unknown' };

const KEY = 'host.silent';
const KEEP = 10;
/** Both silent this long before it is said. */
export const HOST_SILENT_AFTER_MS = 2 * 60_000;
/**
 * The host's page alone silent this long, docker answering: said too (1 December 2026: the host's network hung for
 * minutes, every engine silent, the VPN and the tunnel down, while docker answered at once and listed them running).
 * Longer than the two minutes above, so a busy moment of the engine alone is not taken for it.
 */
export const PAGE_SILENT_AFTER_MS = 5 * 60_000;
/** A look or a docker answer older than this says nothing about now (a Mac that slept, a view nobody asked). */
const FRESH_MS = 90_000;
const ASK_EVERY_MS = 60_000;
/** Silent looks further apart than this are not one stretch (the watch looks every 30 seconds; Core's own restart takes a minute or two). */
const SAME_STRETCH_MS = 5 * 60_000;
/** The last look at which an open stretch was seen silent (a record from before `seen` was kept: its start). */
const lastSeen = (s: Stretch) => Date.parse(s.seen ?? s.since);

export interface HostSilenceParts {
  /** The home-network watch: since when its looks at the host got no answer in a row (null: the last one did), and when it last looked. */
  watch: { hostRun: () => { silentSince: number | null; lastAt: number | null } };
  /** The engines' manager: whether the engines are meant to run, what docker last said and when, and one look through the shared view. */
  stack: { meantToRun: () => boolean; dockerAnswers: () => { at: number; quietSince: number | null } | null; lookAtDocker: () => void };
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  now?: () => number;
  /**
   * What the Mac looks like, taken once when a stretch begins (Nov 22: ten stretches during a long disk copy, and only
   * the one that ended in a restart kept anything). Figures and fixed words only; never throws.
   */
  snapshot?: () => Promise<string[]>;
}

export class HostSilence {
  private now: () => number;
  /** Since when it holds, as this run of Core saw it (null: it does not). */
  private since: number | null = null;
  private list: Stretch[];
  /** The open stretch was said before a gap in the looks (a restart of Core, a sleep), and no look has yet said whether it goes on. */
  private carried: boolean;
  /** Since when the engines are meant to run, as this run saw it (null: they are not). */
  private meantSince: number | null = null;
  private asked = 0;

  constructor(private d: HostSilenceParts) {
    this.now = d.now ?? Date.now;
    const stored = d.state.get<Stretch[]>(KEY);
    this.list = Array.isArray(stored) ? stored.filter((s) => s && typeof s.since === 'string').slice(-KEEP) : [];
    this.carried = !!this.open();
  }

  private open(): Stretch | null {
    const last = this.list[this.list.length - 1];
    return last && !last.until ? last : null;
  }

  /** Whether the looks of what is said stopped: then it is no longer said, only carried until a look says which. */
  private stale(now: number): boolean {
    const open = this.open();
    return this.since != null && !!open && now - lastSeen(open) > SAME_STRETCH_MS;
  }

  /** From memory only: asks nobody. */
  private read(): Read {
    const now = this.now();
    if (!this.d.stack.meantToRun()) {
      this.meantSince = null;
      return { kind: 'notMeant' };
    }
    this.meantSince ??= now;
    const run = this.d.watch.hostRun();
    const dock = this.d.stack.dockerAnswers();
    const host = run.lastAt == null || now - run.lastAt > FRESH_MS ? 'unknown' : (run.silentSince ?? 'answers');
    const docker = !dock || now - dock.at > FRESH_MS ? 'unknown' : (dock.quietSince ?? 'answers');
    if (host === 'answers') return { kind: 'answers' };
    if (docker === 'answers') {
      // Docker answers, the page does not: said only after five minutes of it, from when the page went silent.
      if (typeof host !== 'number') return { kind: 'answers' };
      const from = Math.max(host, this.meantSince);
      return now - from >= PAGE_SILENT_AFTER_MS ? { kind: 'silent', since: this.since ?? from } : { kind: 'answers' };
    }
    // Nothing has answered. What was said stays said while the looks go on.
    const stale = this.stale(now);
    if (this.since != null && !stale) return { kind: 'silent', since: this.since };
    const before = this.carried || stale ? this.open() : null;
    if (typeof host === 'number' && typeof docker === 'number') {
      // Silent in this run's own eyes, and only since the engines are meant to run.
      const both = Math.max(host, docker, this.meantSince);
      if (now - both < HOST_SILENT_AFTER_MS) return before ? { kind: 'unknown' } : { kind: 'answers' };
      return { kind: 'silent', since: before && both - lastSeen(before) <= SAME_STRETCH_MS ? Date.parse(before.since) : both };
    }
    return before ? { kind: 'unknown' } : { kind: 'answers' };
  }

  /** Ends the open stretch: now, or at its last look when the looks stopped long before now (its end was not seen). */
  private close(open: Stretch, now: number): void {
    const seen = lastSeen(open);
    if (now - seen > SAME_STRETCH_MS) {
      open.until = new Date(seen).toISOString();
      open.endSeen = false;
    } else open.until = new Date(now).toISOString();
    delete open.seen;
  }

  /** What to say right now. `unsaid`: the engines are not meant to run, or a stretch was said before a gap in the looks and no look has yet said whether it goes on. */
  said(): HostSaid {
    const r = this.read();
    return r.kind === 'silent' ? { state: 'silent', since: r.since } : r.kind === 'answers' ? { state: 'answers' } : { state: 'unsaid' };
  }

  /** After each round of the watch: keeps the fact and its stored stretch in step with what was seen. Never throws. */
  step(): void {
    try {
      const now = this.now();
      // Docker is asked for this only when the answer can matter and nobody else has asked for a minute.
      if (this.d.stack.meantToRun() && (this.d.watch.hostRun().silentSince != null || this.since != null)) {
        const dock = this.d.stack.dockerAnswers();
        if ((!dock || now - dock.at >= ASK_EVERY_MS) && now - this.asked >= ASK_EVERY_MS) {
          this.asked = now;
          this.d.stack.lookAtDocker();
        }
      }
      const r = this.read();
      if (this.stale(now)) {
        this.since = null;
        this.carried = true;
      }
      let open = this.open();
      if (r.kind === 'silent') {
        // After a gap too long to be one stretch, the old one ends at its last look and a new one begins.
        if (open && this.since == null && Date.parse(open.since) !== r.since) {
          this.close(open, now);
          open = null;
        }
        this.since = r.since;
        this.carried = false;
        if (open) open.seen = new Date(now).toISOString();
        else {
          const fresh: Stretch = { since: new Date(r.since).toISOString(), seen: new Date(now).toISOString() };
          this.list = [...this.list, fresh].slice(-KEEP);
          this.snap(fresh);
        }
        // Written at every silent round (a few bytes every 30 seconds, only while it lasts): the last look is what a
        // later run needs to tell silence from time nobody looked.
        this.d.state.set(KEY, this.list);
      } else if (r.kind !== 'unknown') {
        this.since = null;
        this.carried = false;
        if (open) {
          this.close(open, now);
          this.d.state.set(KEY, this.list);
        }
      }
    } catch {
      // The store failed: the next round tries again.
    }
  }

  private snapping = false;
  /** Once per stretch, in the background (one at a time): kept with the stretch when it comes. */
  private snap(s: Stretch): void {
    if (!this.d.snapshot || this.snapping) return;
    this.snapping = true;
    void this.d
      .snapshot()
      .then((lines) => {
        s.mac = lines.slice(0, 10);
        if (this.list.includes(s)) this.d.state.set(KEY, this.list);
      })
      .catch(() => {})
      .finally(() => (this.snapping = false));
  }

  /** The report's lines: each kept stretch from when until when and how long. Times only. */
  lines(): string[] {
    const head = "The host's silent stretches (the last 10):";
    if (!this.list.length) return [`${head} none seen`];
    const day = (iso: string) => iso.slice(0, 10);
    const clock = (iso: string) => iso.slice(11, 16);
    const long = (from: string, to: number) => `${Math.max(0, Math.round((to - Date.parse(from)) / 60_000))} min`;
    const to = (s: Stretch, iso: string) => `${day(iso) === day(s.since) ? '' : `${day(iso)} `}${clock(iso)}`;
    const now = this.now();
    return [
      head,
      ...this.list.flatMap((s) => {
        const from = `${day(s.since)} ${clock(s.since)}`;
        const mac = s.mac?.length ? [`    at its start: ${s.mac.join('; ')}`] : [];
        if (s.until) return [`  ${from}–${to(s, s.until)} UTC (${long(s.since, Date.parse(s.until))}${s.endSeen === false ? ' seen; its end was not seen' : ''})`, ...mac];
        if (this.since != null && !this.stale(now)) return [`  ${from} UTC – not over (${long(s.since, now)} so far)`, ...mac];
        return [`  ${from} UTC – last seen at ${to(s, new Date(lastSeen(s)).toISOString())}, its end was not seen yet`, ...mac];
      }),
    ];
  }
}

/** Where the stretches are stored (read by the disk placement stage, which waits for a quiet host: docs 6.25). */
export const HOST_SILENT_KEY = KEY;

/**
 * When the engines' host was last silent, from the stored stretches alone: the end of the latest one; now while one is
 * open and still looked at; its last look when the looks stopped in it. Null: none kept (or nothing that reads).
 */
export function lastSilentAt(stored: unknown, now: number): number | null {
  if (!Array.isArray(stored)) return null;
  let last: number | null = null;
  for (const s of stored as Stretch[]) {
    if (!s || typeof s.since !== 'string') continue;
    const end = s.until ? Date.parse(s.until) : now - lastSeen(s) > SAME_STRETCH_MS ? lastSeen(s) : now;
    if (Number.isFinite(end)) last = Math.max(last ?? end, end);
  }
  return last;
}

/** The one Core runs (set where Core starts); health, State now and the report read it. Not set: nothing is said. */
export const hostSilence: { instance: HostSilence | null } = { instance: null };

/** The programs of each host whose load is said at a silence (Docker Desktop's: not seen on a real Mac by whoever wrote this). */
const HELPERS: Record<HostId, { label: string; names: string[] }> = {
  orbstack: { label: 'OrbStack Helper', names: ['OrbStack Helper'] },
  'docker-desktop': { label: "Docker Desktop's back end and virtual machine", names: ['com.docker.backend', 'com.docker.virtualization', 'com.apple.Virtualization.VirtualMachine'] },
};

/**
 * What the Mac looked like at a silence, from the programs' own output: the load, the memory (free as macOS counts it,
 * the compressed part and the swap: "0.2 GB free" alone is the Mac's file cache, not a shortage), the chosen host's own
 * programs (their processor and resident memory: on Nov 21 OrbStack's ran at 200 % while the engines' host was silent;
 * Docker Desktop's are its back end and the Mac's virtual machine it runs in), the rsync copies
 * running, whether Core's own disk copy runs, and qBittorrent's torrents by state at its last list. Figures and fixed
 * words only: no title, folder or user name.
 */
export function snapshotLines(o: { load: number[]; cpus: number; ps: string | null; pressure: string | null; swap: string | null; vmstat: string | null; copying: string | null; torrents?: string | null; host?: HostId }): string[] {
  const out = [`load average ${o.load.map((x) => x.toFixed(1)).join(' ')} (${o.cpus} processors)`];
  const free = o.pressure && /free percentage:\s*(\d+)%/.exec(o.pressure)?.[1];
  out.push(`memory free: ${free ? `${free}%` : 'not known'}`);
  const page = Number(o.vmstat && /page size of (\d+) bytes/.exec(o.vmstat)?.[1]);
  const comp = Number(o.vmstat && /Pages occupied by compressor:\s*(\d+)/.exec(o.vmstat)?.[1]);
  out.push(`compressed: ${page && Number.isFinite(comp) && o.vmstat?.includes('compressor') ? `${((page * comp) / 1e9).toFixed(1)} GB` : 'not known'}`);
  const used = o.swap && /used = (\S+)/.exec(o.swap)?.[1];
  const total = o.swap && /total = (\S+)/.exec(o.swap)?.[1];
  out.push(`swap used: ${used && total ? `${used} of ${total}` : 'not known'}`);
  // `ps -A -o pcpu=,rss=,comm=`: the processor share, the resident memory in KB, the program's path.
  const rows = (o.ps ?? '')
    .split('\n')
    .map((l) => /^\s*([\d.]+)\s+(\d+)\s+(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ cpu: Number(m[1]), kb: Number(m[2]), name: m[3].trim().split('/').pop() ?? '' }));
  const sum = (...names: string[]) => {
    const these = rows.filter((r) => names.includes(r.name));
    return { n: these.length, cpu: Math.round(these.reduce((a, r) => a + r.cpu, 0)), mb: Math.round(these.reduce((a, r) => a + r.kb, 0) / 1024) };
  };
  const helper = HELPERS[o.host ?? chosenHostId()];
  if (o.ps == null) out.push(`${helper.label}: not known`, 'rsync: not known');
  else {
    const h = sum(...helper.names);
    out.push(h.n ? `${helper.label}: ${h.cpu}% of one processor, ${h.mb} MB resident` : `${helper.label}: not running`);
    const rs = sum('rsync');
    out.push(rs.n ? `rsync: ${rs.n} running, ${rs.cpu}% of one processor, ${rs.mb} MB resident` : 'rsync: none running');
  }
  out.push(`Core's own disk copy: ${o.copying ? `copying ${o.copying}` : 'none'}`);
  // qBittorrent's torrents by state at its last list (engines/stucklimit.ts, every 10 minutes): the host cannot be asked
  // now, and the hangs of Nov 25–26 came with about 220 torrents trying at once.
  if (o.torrents) out.push(o.torrents);
  return out;
}

/** The snapshot from the real programs, each within 3 seconds; what a program did not say is "not known". Never throws. */
export async function silenceSnapshot(copying: () => string | null, torrents: () => string | null = () => null): Promise<string[]> {
  const { execFile } = await import('node:child_process');
  const os = await import('node:os');
  const ask = (cmd: string, args: string[]) =>
    new Promise<string | null>((resolve) => {
      execFile(cmd, args, { timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)));
    });
  const [ps, pressure, swap, vmstat] = await Promise.all([ask('ps', ['-A', '-o', 'pcpu=,rss=,comm=']), ask('memory_pressure', ['-Q']), ask('sysctl', ['-n', 'vm.swapusage']), ask('vm_stat', [])]);
  let copy: string | null = null;
  try {
    copy = copying();
  } catch {
    copy = null;
  }
  let states: string | null = null;
  try {
    states = torrents();
  } catch {
    states = null;
  }
  return snapshotLines({ load: os.loadavg(), cpus: os.cpus().length, ps, pressure, swap, vmstat, copying: copy, torrents: states });
}
