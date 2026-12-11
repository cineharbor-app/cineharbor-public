import { execFile } from 'node:child_process';

/**
 * True when a VPN service on the Mac itself is connected (NordVPN and other VPN apps register a
 * Network Extension that `scutil --nc list` shows as "(Connected)"). CineHarbor's own VPN then
 * runs inside it — double encryption and two hops make downloads crawl.
 *
 * (Checking the default route's interface is not reliable: OrbStack, iCloud Private Relay and
 * other system services also use utun interfaces.)
 *
 * On the owner's Mac `scutil --nc list` hangs until its 5 s limit (Nov 21), and every VPN status waited on it: 5.2 s
 * for each look. So the answer is kept, and asked again in the background at most once a minute; the VPN status
 * takes the last answer at once. A look that failed or ran out of time told nothing: the last answer stays (rule 6).
 */
export async function hostVpnActive(): Promise<boolean> {
  return hostVpnWatch.get();
}

/** One look at the Mac's VPN list: true / false, or null when the program did not answer in time or failed. */
export function askHostVpn(cmd = 'scutil', args: string[] = ['--nc', 'list'], limitMs = 5000): Promise<boolean | null> {
  return new Promise((resolve) => {
    // execFile's timeout must be a whole number of milliseconds, or Node refuses before starting the program.
    execFile(cmd, args, { timeout: Math.max(1, Math.round(limitMs)), killSignal: 'SIGKILL' }, (err, stdout) => {
      resolve(err ? null : parseNcList(String(stdout)));
    });
  });
}

/** The Mac's way out to the internet: the interface `route -n get 1.1.1.1` names, or null when it could not be read. */
export function askRouteInterface(cmd = 'route', args: string[] = ['-n', 'get', '1.1.1.1'], limitMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: Math.max(1, Math.round(limitMs)), killSignal: 'SIGKILL' }, (err, stdout) => {
      const m = err ? null : /^\s*interface:\s*(\S+)/m.exec(String(stdout));
      resolve(m ? m[1] : null);
    });
  });
}

/** Interfaces a VPN carries the internet through (a tunnel); anything else (en0, a bridge) is the Mac's own network. */
const TUNNEL = /^(utun|ipsec|ppp|tun|tap|wg)\d*$/;

/**
 * Is the Mac's own internet going through a VPN? A connected VPN is not enough (4 Dec 2026, the owner's Mac): Tailscale
 * with no exit node is listed as connected but carries only the owner's own network, and downloads still go out through
 * the Mac's own network. So, once a VPN is connected, the way out to the internet decides: a tunnel is "on", anything
 * else "off". The way out not read: "on", as before (a warning that is wrong costs less than double VPN unseen).
 * null: the VPN list did not answer (nothing told, rule 6).
 */
export async function lookHostVpn(
  nc: () => Promise<boolean | null> = () => askHostVpn(),
  route: () => Promise<string | null> = () => askRouteInterface(),
): Promise<{ on: boolean; why: string } | null> {
  const connected = await nc();
  if (connected === null) return null;
  if (!connected) return { on: false, why: 'no VPN connected' };
  const via = await route().catch(() => null);
  if (via === null) return { on: true, why: 'a VPN is connected; the way out to the internet could not be read' };
  if (TUNNEL.test(via)) return { on: true, why: `a VPN is connected and the internet goes out through it (${via})` };
  return { on: false, why: `a VPN is connected but the internet goes out through ${via}, not through it (a VPN for its own network only, such as Tailscale with no exit node)` };
}

export interface HostVpnLook {
  /** The answer the VPN status gives now (false until a look answered). */
  answer: boolean;
  /** When a look last answered, and how long it took (ms); null before any. */
  answeredAt: number | null;
  tookMs: number | null;
  /** Looks in a row that did not answer (a hang or a failure). */
  failedInARow: number;
  /** Why the last answer is what it is (the report). */
  why?: string;
}

export class HostVpnWatch {
  private answer = false;
  private answeredAt: number | null = null;
  private tookMs: number | null = null;
  private failedInARow = 0;
  private why: string | undefined;
  private askedAt = -Infinity;
  private asking: Promise<void> | null = null;

  constructor(
    private ask: () => Promise<boolean | { on: boolean; why: string } | null> = () => lookHostVpn(),
    private now: () => number = Date.now,
    private everyMs = 60_000,
    private onMac: () => boolean = () => process.platform === 'darwin',
  ) {}

  /** The last answer, at once. Starts a look in the background when none ran in the last minute (one at a time). */
  get(): boolean {
    if (!this.onMac()) return false;
    if (!this.asking && this.now() - this.askedAt >= this.everyMs) this.look();
    return this.answer;
  }

  /** What the report shows of it. */
  state(): HostVpnLook {
    return { answer: this.answer, answeredAt: this.answeredAt, tookMs: this.tookMs, failedInARow: this.failedInARow, ...(this.why ? { why: this.why } : {}) };
  }

  /** The look in flight, for tests that wait for it. */
  settled(): Promise<void> {
    return this.asking ?? Promise.resolve();
  }

  private look(): void {
    const t0 = this.now();
    this.askedAt = t0;
    const p = this.ask()
      .catch(() => null)
      .then((v) => {
        if (v === null) {
          this.failedInARow++;
          return;
        }
        this.answer = typeof v === 'boolean' ? v : v.on;
        this.why = typeof v === 'boolean' ? undefined : v.why;
        this.answeredAt = this.now();
        this.tookMs = this.answeredAt - t0;
        this.failedInARow = 0;
      })
      .finally(() => {
        if (this.asking === p) this.asking = null;
      });
    this.asking = p;
  }
}

export const hostVpnWatch = new HostVpnWatch();

/** `scutil --nc list` lines look like: `* (Connected)  <uuid> VPN (com.nordvpn...) "NordVPN" [VPN/...]`. */
export function parseNcList(out: string): boolean {
  return out.split('\n').some((l) => /\(Connected\)/.test(l));
}
