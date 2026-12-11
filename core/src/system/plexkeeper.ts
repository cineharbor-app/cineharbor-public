/**
 * Plex kept running (docs/STATE-MACHINES.md 11.24). Plex Media Server is an app on the Mac, not an engine Core
 * starts: after the move to a new Mac (30 November) it was not running, and every poster, link and position of
 * Recently watched failed with "Plex unavailable" while nothing said why. At every start of Core and every minute,
 * Plex not running is started (`open -a`), unless CineHarbor quit it on purpose; at most once in ten minutes, the
 * start saved before it is made, so that a restart of Core in between does not start it twice.
 *
 * Quit on purpose (never started here): Stop everything, the library move (its switch and its hold), a disk taken
 * away, the move to a new Mac while it quits Plex and once this Mac is handed over. Each of those starts Plex again
 * itself when it ends. A Plex the owner quit by hand cannot be told apart: it is started again, at most every ten
 * minutes (CineHarbor needs Plex to play anything).
 */
import { plexQuitOnPurpose } from './viewing.ts';

export const KEEPER_KEY = 'plex.keeper';
export const START_EVERY_MS = 10 * 60_000;
/** Plex down this long with no start (and no reason): State now marks it. */
export const DOWN_MARK_MS = 30 * 60_000;
const STARTS_KEPT = 20;

export type KeeperWhy = 'core_start' | 'minute' | 'link';
export interface KeeperRecord {
  /** The starts made here, newest last (the last 20). */
  starts: { at: number; why: KeeperWhy }[];
  /** The last start (saved before `open -a`). */
  lastStartAt?: number;
  /** The last look: whether the process ran, and since when it has not (the first look that found it gone). */
  look?: { at: number; running: boolean; since?: number };
  /** Why Plex is left as it is now (quit on purpose), or null. */
  heldBy?: string | null;
}

type Get = <T>(k: string) => T | null;

/** Why Plex is quit on purpose now, or null. */
export function plexHeldBy(get: Get): string | null {
  const quiet = get<{ phase?: string }>('quiet.all')?.phase;
  if (quiet === 'stopping' || quiet === 'stopped') return 'stop_everything';
  const mig = get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
  // (engineHold: the library move holds everything from its stop to its end; it notes plexStopped only once it quit Plex.)
  if (mig?.phase === 'switching' || mig?.engineHold || mig?.plexStopped) return 'library_move';
  const prep = get<{ phase?: string }>('move.prepare')?.phase;
  if (prep === 'plex' || prep === 'ready') return 'move_to_new_mac';
  if (get('disks.disconnected')) return 'disk_taken_away';
  // Anything viewing.ts counts as quit on purpose (kept in step with it).
  if (plexQuitOnPurpose(get)) return 'quit_on_purpose';
  return null;
}

export type KeeperLook = 'running' | 'started' | 'waiting' | 'held' | 'not_linked';

export interface KeeperDeps {
  state: { get: Get; set: (k: string, v: unknown) => void };
  /** Whether the Plex Media Server process runs (`plexapp.ts`). */
  running: () => Promise<boolean>;
  /** `open -a "Plex Media Server"`. */
  start: () => Promise<unknown>;
  /** A Plex account is linked here (no Plex used: nothing to start). */
  linked: () => boolean;
  log: (m: string) => void;
  now?: () => number;
}

export class PlexKeeper {
  private flight: Promise<KeeperLook> | null = null;
  private timer: NodeJS.Timeout | null = null;
  constructor(private d: KeeperDeps) {}

  /**
   * The store's own `get`, bound: handed over bare it loses its store (1 December 2026: every look on the Mac failed
   * with "Cannot read properties of undefined (reading 'db')", so Plex was never started; the tests' store did not mind).
   */
  private get_: Get = (k) => this.d.state.get(k);

  private now() {
    return (this.d.now ?? Date.now)();
  }
  get(): KeeperRecord {
    return this.d.state.get<KeeperRecord>(KEEPER_KEY) ?? { starts: [] };
  }
  private save(r: KeeperRecord) {
    this.d.state.set(KEEPER_KEY, r);
  }

  /** One look (single flight: the minute, Core's start and a failed link share it). */
  look(why: KeeperWhy): Promise<KeeperLook> {
    this.flight ??= this.doLook(why).finally(() => (this.flight = null));
    return this.flight;
  }

  /** At Core's start (after a short wait, as the other timers), then every minute. */
  start(firstAfterMs = 20_000): void {
    const run = (why: KeeperWhy) => void this.look(why).catch((err) => this.d.log(`Plex keeper: the look failed (${err instanceof Error ? err.message : err})`));
    setTimeout(() => run('core_start'), firstAfterMs).unref();
    this.timer = setInterval(() => run('minute'), 60_000);
    this.timer.unref();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async doLook(why: KeeperWhy): Promise<KeeperLook> {
    if (!this.d.linked()) return 'not_linked';
    const t = this.now();
    let held = plexHeldBy(this.get_);
    if (held) {
      this.save({ ...this.get(), heldBy: held });
      return 'held';
    }
    const running = await this.d.running();
    const r = this.get();
    const look = { at: t, running, ...(running ? {} : { since: r.look && !r.look.running ? (r.look.since ?? r.look.at) : t }) };
    // Read again after the wait (rule 3): a Stop everything may have begun quitting Plex meanwhile.
    held = plexHeldBy(this.get_);
    if (running || held) {
      this.save({ ...r, look, heldBy: held });
      return running ? 'running' : 'held';
    }
    if (r.lastStartAt !== undefined && t - r.lastStartAt < START_EVERY_MS) {
      this.save({ ...r, look, heldBy: null });
      return 'waiting';
    }
    // Saved before the start (rule 1): a restart of Core in between waits its ten minutes.
    this.save({ ...r, look, heldBy: null, lastStartAt: t, starts: [...r.starts, { at: t, why }].slice(-STARTS_KEPT) });
    this.d.log(`Plex: Plex Media Server was not running (${why === 'core_start' ? 'at the start of CineHarbor' : why === 'link' ? 'a page asked Plex' : 'the minute look'}) — started it`);
    await this.d.start();
    return 'started';
  }
}

const iso = (t?: number) => (typeof t === 'number' ? new Date(t).toISOString() : undefined);

/** State now's line: whether Plex runs, the starts made here, and Plex down with nothing starting it. */
export function plexKeeperLine(r: KeeperRecord | null, now: number): { machine: string; state: string; since?: string; detail?: string; broken?: string[] } | null {
  if (!r) return null;
  const broken: string[] = [];
  const look = r.look;
  const state = r.heldBy ? `left quit (${r.heldBy.replace(/_/g, ' ')})` : !look ? 'not looked at yet' : look.running ? 'running' : 'not running';
  if (look && !look.running && !r.heldBy && look.since !== undefined && now - look.since > DOWN_MARK_MS && (r.lastStartAt === undefined || now - r.lastStartAt > DOWN_MARK_MS))
    broken.push(`Plex has not been running for ${Math.round((now - look.since) / 60_000)} minutes and nothing started it`);
  // Started and still not running after its ten minutes: `open -a` did not bring it up (not installed, or it fails to start).
  if (look && !look.running && !r.heldBy && r.lastStartAt !== undefined && look.since !== undefined && look.since <= r.lastStartAt && now - r.lastStartAt > START_EVERY_MS + 60_000 && now - look.at < 5 * 60_000)
    broken.push('Plex was started by CineHarbor and is still not running');
  const day = r.starts.filter((s) => now - s.at < 86_400_000).length;
  const detail = r.starts.length ? `started by CineHarbor ${r.starts.length} time(s) kept, ${day} in the last day; the last ${iso(r.lastStartAt)} (${r.starts[r.starts.length - 1].why.replace('_', ' ')})` : 'never started by CineHarbor';
  return { machine: 'Plex app', state, since: look && !look.running ? iso(look.since) : undefined, detail, broken };
}
