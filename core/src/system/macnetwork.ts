/**
 * How the Mac itself is connected to the home network: by which connection its traffic leaves, which connections
 * work, and a cable's speed. Questions only, to three tools of the Mac, five seconds each; asked once in five
 * minutes and kept in memory, never stored. Nothing here that is printed, sent or logged holds an address, a
 * hardware address or a network's name: a reading is kinds, device names (`en0`) and speeds.
 *
 * Why (Nov 15): the owner's Mac was plugged in by cable and also on Wi-Fi, and worked over the Wi-Fi for twelve
 * hours; the app looked dead for minutes when a heavy film started. Home's health card says such a thing before
 * it hurts (the item `network`), and the report says what was read.
 *
 * A question that failed tells nothing (rule 6): no reading, so no item and no claim.
 */
import { parseHardwarePorts } from '../tv/network.ts';
import { runTool, type Run } from './hostreport.ts';
import type { HealthItem } from './health.ts';

export type Iface = {
  device: string;
  kind: 'wifi' | 'cable';
  active: boolean;
  /** It has a place on a network: an address that it did not give itself. Only this yes or no is kept, never the address. */
  onNetwork: boolean;
  /** A cable's speed in Mbps, when its media line says one. */
  speed: number | null;
};
/** `via`: the device the Mac's traffic leaves by. */
export type NetworkReading = { via: string; ifaces: Iface[] };

const ASK_MS = 5_000;
const EVERY_MS = 5 * 60_000;
/** While the card shows a warning, and after an asking that failed: the owner is fixing it now, or the tools were only slow. */
const SOON_MS = 60_000;
/** A reading older than this is not shown (nobody looked for a long while, and the new asking is still out). */
const KEEP_MS = 15 * 60_000;

/** A hardware port's kind by its name: Wi-Fi, a network cable (built in, Thunderbolt or USB), or neither. */
export function portKind(port: string): 'wifi' | 'cable' | null {
  if (/wi-?fi|airport/i.test(port)) return 'wifi';
  if (/bluetooth|bridge/i.test(port)) return null;
  return /ethernet|\blan\b/i.test(port) ? 'cable' : null;
}

/** `ifconfig <device>`: whether the connection works, and a cable's speed. Null when the answer has no status line. */
export function parseIfconfig(out: string): { active: boolean; speed: number | null; onNetwork: boolean } | null {
  const status = /^\s*status:\s*(\S+)/m.exec(out)?.[1];
  if (!status) return null;
  const media = /^\s*media:\s*(.+)$/m.exec(out)?.[1] ?? '';
  // "autoselect (1000baseT <full-duplex>)": the real one is in the brackets. "10Gbase-T" counts in thousands.
  const m = /(\d+)(G?)base/i.exec(/\(([^)]*)\)/.exec(media)?.[1] ?? media);
  // An address the connection gave itself (169.254.*) is no place on the home network: a cable to a disk box, or
  // to a switch with no router behind it.
  const onNetwork = [...out.matchAll(/^\s*inet\s+(\S+)/gm)].some((a) => !a[1].startsWith('169.254.'));
  return { active: status === 'active', speed: m ? Number(m[1]) * (m[2] ? 1000 : 1) : null, onNetwork };
}

/**
 * The health card's line, or none when the reading does not say enough (the traffic leaves by something that is
 * neither Wi-Fi nor a cable, such as a VPN on the Mac itself; a cable in use whose speed is not said).
 */
export function networkItem(r: NetworkReading): HealthItem | null {
  const used = r.ifaces.find((i) => i.device === r.via);
  if (!used) return null;
  // A cable counts only when it works and has a place on a network: "switch the Wi-Fi off" said for a cable that
  // leads nowhere would cut the Mac off.
  const cable = r.ifaces.some((i) => i.kind === 'cable' && i.active && i.onNetwork);
  if (used.kind === 'wifi') return { id: 'network', level: cable ? 'warn' : 'info', params: { state: cable ? 'wifiUsed' : 'wifiOnly' } };
  if (used.speed == null) return null;
  return used.speed < 1000 ? { id: 'network', level: 'warn', params: { state: 'slowCable', speed: used.speed } } : { id: 'network', level: 'ok', params: { state: 'cable', speed: used.speed } };
}

/** The report's lines: one per Wi-Fi or cable connection. */
export function networkLines(r: NetworkReading | null): string[] {
  if (!r) return ['not known: the Mac did not answer how it is connected (or this is not a Mac)'];
  const lines = r.ifaces.map((i) => {
    const name = `${i.kind === 'wifi' ? 'Wi-Fi' : 'cable'} (${i.device})`;
    if (!i.active) return `${name}: not working (${i.kind === 'cable' ? 'nothing plugged in, or the other side is off' : 'off, or not joined to a network'})`;
    return [`${name}: working`, ...(i.kind === 'cable' ? [i.speed == null ? 'speed not said' : `${i.speed} Mbps`] : []), ...(i.onNetwork ? [] : ['no place on a network (no address, or one it gave itself)']), i.device === r.via ? "the Mac's traffic leaves by it" : "the Mac's traffic does not leave by it"].join(' · ');
  });
  if (!r.ifaces.some((i) => i.device === r.via)) lines.push(`the Mac's traffic leaves by ${/^[a-z]+\d*$/.test(r.via) ? r.via : 'another connection'}, which is neither Wi-Fi nor a cable`);
  return lines;
}

export class MacNetwork {
  /** The Mac's side, replaced by tests. */
  private run: Run = runTool;
  private platform: string = process.platform;
  private now: () => number = Date.now;
  private limitMs = ASK_MS;

  private kept: { at: number; reading: NetworkReading } | null = null;
  /** The router's address as the Mac's route names it: for the home-network watch only, never printed. */
  private gateway: string | null = null;
  private askedAt = -Infinity;
  /** The last asking failed, or its item was a warning: the next asking comes after one minute, not five. */
  private soon = false;
  private flight: Promise<NetworkReading | null> | null = null;

  /**
   * Asks the Mac now (one asking at a time) and keeps the answer. A failed asking forgets the last reading (rule 6)
   * but not the router's address: the watch goes on looking at the router it knew.
   */
  read(): Promise<NetworkReading | null> {
    if (this.platform !== 'darwin') return Promise.resolve(null);
    this.askedAt = this.now();
    this.flight ??= this.ask()
      .catch(() => null)
      .then((r) => {
        this.kept = r ? { at: this.now(), reading: r.reading } : null;
        if (r) this.gateway = r.gateway;
        this.soon = !r || networkItem(r.reading)?.level === 'warn';
        this.flight = null;
        return r?.reading ?? null;
      });
    return this.flight;
  }

  /**
   * What is in memory, at once; starts a new asking in the background when the last is five minutes old, or one
   * minute old while the card shows a warning (the owner switches the Wi-Fi off and looks again) or after an
   * asking that failed.
   */
  look(): NetworkReading | null {
    if (this.platform !== 'darwin') return null;
    if (!this.flight && this.now() - this.askedAt >= (this.soon ? SOON_MS : EVERY_MS)) void this.read().catch(() => {});
    return this.kept && this.now() - this.kept.at < KEEP_MS ? this.kept.reading : null;
  }

  /** The router's address, in memory only (for the watch's probe). */
  router(): string | null {
    return this.gateway;
  }

  /** Ends when no asking is out (for tests). */
  async settled(): Promise<void> {
    await this.flight;
  }

  /** One tool with a limit of its own: a tool that never ends (its own limit should end it) cannot leave the asking out for ever. */
  private tool(cmd: string, args: string[]): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const asked = Promise.resolve().then(() => this.run(cmd, args, ASK_MS));
    asked.catch(() => {});
    return Promise.race([asked, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), this.limitMs + 500)))]).finally(() => clearTimeout(timer));
  }

  private async ask(): Promise<{ reading: NetworkReading; gateway: string | null } | null> {
    const [route, ports] = await Promise.all([this.tool('route', ['-n', 'get', 'default']), this.tool('networksetup', ['-listallhardwareports'])]);
    const via = /^\s*interface:\s*(\S+)/m.exec(route)?.[1];
    if (!via) return null;
    const devices = parseHardwarePorts(ports)
      .map((p) => ({ device: p.device, kind: portKind(p.port) }))
      .filter((p): p is { device: string; kind: 'wifi' | 'cable' } => !!p.kind);
    if (!devices.length) return null;
    const ifaces: Iface[] = [];
    for (const [i, out] of (await Promise.all(devices.map((d) => this.tool('ifconfig', [d.device])))).entries()) {
      const read = parseIfconfig(out);
      // An answer without its status line says nothing about this connection, so nothing is said at all.
      if (!read) return null;
      ifaces.push({ ...devices[i], active: read.active, onNetwork: read.onNetwork, speed: devices[i].kind === 'cable' ? read.speed : null });
    }
    // The router is what the default route names only when that is an address and the route leaves by Wi-Fi or a
    // cable: with a VPN on the Mac the route names the VPN's far end, and some routes name a link, not a place.
    const named = /^\s*gateway:\s*(\S+)/m.exec(route)?.[1] ?? '';
    const gateway = /^\d{1,3}(\.\d{1,3}){3}$/.test(named) && ifaces.some((i) => i.device === via) ? named : null;
    return { reading: { via, ifaces }, gateway };
  }
}

/** The one the health card, the report and the watch share. */
export const macNetwork = new MacNetwork();
