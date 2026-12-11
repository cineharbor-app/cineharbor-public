/**
 * The engines' host's network freezes, with the download speed just before each. On 1 December 2026 the host's virtual
 * network card stopped sending for 20 to 45 seconds at a time, five times in twenty minutes (its kernel wrote "NETDEV
 * WATCHDOG: transmit queue 0 timed out"), while downloads ran at about 22 MB/s. The owner asked to see the speed beside
 * each freeze, to tell whether heavy downloading brings them on.
 *
 * Every 30 s: the download speed is noted (kept 15 minutes, in memory), and the new part of the host's own log is read.
 * A watchdog line of about five seconds starts a freeze; the longer ones that follow (10, 15, … s) widen it. Each freeze
 * keeps the last speed noted before it (two minutes old at most; none when older). The kernel's lines carry no clock
 * time, so a freeze is dated when it is read: up to 30 s late. The last 50 are saved; where the log was read up to is
 * saved too, so a restart neither counts a freeze twice nor misses one (a log that got shorter was turned over: read
 * from its start).
 *
 * The log read is the chosen host's own (stack/hosts.ts: Docker Desktop's virtual machine console; OrbStack's
 * `vmgr.log` on a Mac still on it), each freeze is tagged with the host, and the saved offset with the host whose log
 * it is: after the move to Docker Desktop its log starts at its end, as a first look. (The comparison of the two hosts
 * the owner read while he tried both went with OrbStack, 10 December 2026.)
 */
import type { HostId } from './hosts.ts';

export const STALLS_KEY = 'host.netstalls';
export const STALLS_EVERY_MS = 30_000;
export const STALLS_KEPT = 50;
const SPEED_FRESH_MS = 2 * 60_000;
const SPEEDS_KEPT_MS = 15 * 60_000;
/** The first watchdog line of a freeze says about 5000 ms; the ones after it say more. */
const FIRST_LINE_MS = 7_500;

export interface NetStall {
  /** When the freeze was read (up to 30 s after it began). */
  at: number;
  /** How long the card was stuck, as the last watchdog line of it said (seconds, at least). */
  stuckSec: number;
  /** Bytes a second just before it, when a speed was noted in the two minutes before. */
  dl?: number;
  up?: number;
  /** The host whose log said it (none: OrbStack, before there were two). */
  host?: HostId;
}
export interface StallsRecord {
  stalls: NetStall[];
  /** How far into the host's log was read, and its size then. */
  offset: number;
  /** Whose log the offset is in (none: OrbStack). */
  host?: HostId;
}

export interface StallsDeps {
  get: <T>(k: string) => T | null;
  set: (k: string, v: unknown) => void;
  /** The host's log from `offset` on (at most a few hundred KB), and its whole size; null when it cannot be read (also when it is not there). */
  readLog: (offset: number, host: HostId) => Promise<{ text: string; size: number } | null>;
  /** The chosen host (not given: OrbStack). */
  host?: () => HostId;
  /** Download and upload speed now (bytes a second); null when the download program did not answer. */
  speed: () => Promise<{ dl: number; up: number } | null>;
  now?: () => number;
}

const WATCHDOG = /NETDEV WATCHDOG: .*transmit queue \d+ timed out (\d+) ms/;

export class NetStalls {
  private speeds: { at: number; dl: number; up: number }[] = [];
  private flight: Promise<void> | null = null;
  constructor(private d: StallsDeps) {}

  record(): StallsRecord | null {
    const r = this.d.get<StallsRecord>(STALLS_KEY);
    return r && Array.isArray(r.stalls) && typeof r.offset === 'number' ? r : null;
  }

  look(): Promise<void> {
    this.flight ??= this.run().finally(() => (this.flight = null));
    return this.flight;
  }

  private async run(): Promise<void> {
    const now = () => (this.d.now ?? Date.now)();
    const host = this.d.host?.() ?? 'orbstack';
    // The speed first: a freeze read in this look is given the speed noted before it.
    const before = this.lastSpeed(now());
    const s = await this.d.speed().catch(() => null);
    if (s) {
      this.speeds.push({ at: now(), ...s });
      this.speeds = this.speeds.filter((x) => now() - x.at <= SPEEDS_KEPT_MS);
    }
    await this.readFreezes(host, before, now);
  }

  /** Reads the new part of the host's log; the freezes it began (new ones only). */
  private async readFreezes(host: HostId, before: { dl: number; up: number } | null, now: () => number): Promise<NetStall[]> {
    const r = this.record();
    // The first look ever, or the first at this host's log (a switch): it starts at the log's end, what is already in
    // it is not dated now. The freezes kept so far stay.
    if (!r || (r.host ?? 'orbstack') !== host) {
      const log = await this.d.readLog(Number.MAX_SAFE_INTEGER, host).catch(() => null);
      if (log) this.d.set(STALLS_KEY, { stalls: r?.stalls ?? [], offset: log.size, ...(host !== 'orbstack' ? { host } : {}) } satisfies StallsRecord);
      return [];
    }
    const log = await this.d.readLog(r.offset, host).catch(() => null);
    if (!log) return [];
    // Turned over (shorter than where it was read up to): read the new one from its start.
    const fresh = log.size < r.offset ? await this.d.readLog(0, host).catch(() => null) : log;
    if (!fresh) return [];
    // Re-read after the waits (rule 3).
    const cur = this.record() ?? r;
    const stalls = [...cur.stalls];
    const begun: NetStall[] = [];
    let open = false;
    for (const line of fresh.text.split('\n')) {
      const m = WATCHDOG.exec(line);
      if (!m) continue;
      const ms = Number(m[1]);
      const last = stalls[stalls.length - 1];
      if (ms < FIRST_LINE_MS || !last || !open) {
        // A new freeze (or the rest of one whose start was read in the look before).
        if (ms >= FIRST_LINE_MS && last && now() - last.at < 3 * 60_000) {
          last.stuckSec = Math.max(last.stuckSec, Math.round(ms / 1000));
          open = true;
          continue;
        }
        const st: NetStall = { at: now(), stuckSec: Math.round(ms / 1000), ...(before ? { dl: before.dl, up: before.up } : {}), ...(host !== 'orbstack' ? { host } : {}) };
        stalls.push(st);
        begun.push(st);
        open = true;
      } else last.stuckSec = Math.max(last.stuckSec, Math.round(ms / 1000));
    }
    this.d.set(STALLS_KEY, { stalls: stalls.slice(-STALLS_KEPT), offset: fresh.size, ...(host !== 'orbstack' ? { host } : {}) } satisfies StallsRecord);
    return begun;
  }

  private lastSpeed(now: number) {
    const s = this.speeds[this.speeds.length - 1];
    return s && now - s.at <= SPEED_FRESH_MS ? s : null;
  }
}

const mbs = (b?: number) => (b === undefined ? 'not known' : `${(b / 1e6).toFixed(1)} MB/s`);
const hm = (t: number) => new Date(t).toISOString().slice(11, 16);

/** State now's line: freezes in the last two hours and the last day, each with its time, length and the speed before it. */
export function stallsLine(r: StallsRecord | null, now: number): { machine: string; state: string; detail?: string } | null {
  if (!r) return null;
  const day = r.stalls.filter((s) => now - s.at < 86_400_000);
  const two = day.filter((s) => now - s.at < 2 * 3_600_000);
  const state = `${two.length} in the last two hours, ${day.length} in the last day`;
  const list = day.slice(-12).map((s) => `${hm(s.at)} UTC ${s.stuckSec} s (downloads ${mbs(s.dl)}, uploads ${mbs(s.up)})${s.host === 'docker-desktop' ? ' on Docker Desktop' : ''}`);
  return { machine: "Engines' host network freezes", state, detail: list.length ? list.join('; ') : undefined };
}
