/**
 * This Mac's address on the home network (where the TVs reach Plex), wired first.
 */
import os from 'node:os';
import { execFile } from 'node:child_process';

/** This Mac's address on the home network (where Plex players reach the server). */
export function lanAddress(): string | null {
  // Wi-Fi/Ethernet (en0, en1…) first: Docker/OrbStack bridges also use private addresses.
  const nets = Object.entries(os.networkInterfaces())
    .sort(([a], [b]) => Number(!a.startsWith('en')) - Number(!b.startsWith('en')))
    .flatMap(([, l]) => l ?? [])
    .filter((n) => n.family === 'IPv4' && !n.internal);
  return nets.find((n) => /^(192\.168|10)\./.test(n.address) || /^172\.(1[6-9]|2\d|3[01])\./.test(n.address))?.address ?? null;
}

let ethCache: { at: number; ip: string | null } | null = null;
/** The Mac's Ethernet address (macOS: the hardware port named Ethernet/LAN), or null. */
export async function macEthernetAddress(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  if (ethCache && Date.now() - ethCache.at < 10 * 60_000) return ethCache.ip;
  const out = await new Promise<string>((resolve) => execFile('networksetup', ['-listallhardwareports'], { timeout: 5000 }, (_e, so) => resolve(String(so ?? ''))));
  const devices = parseHardwarePorts(out).filter((x) => /ethernet|lan/i.test(x.port) && !/bluetooth|wi-?fi/i.test(x.port)).map((x) => x.device);
  const nets = os.networkInterfaces();
  const ip = devices.map((d) => nets[d]?.find((n) => n.family === 'IPv4' && !n.internal)?.address).find(Boolean) ?? null;
  ethCache = { at: Date.now(), ip };
  return ip;
}

/** "Hardware Port: Ethernet / Device: en0" blocks from networksetup. */
export function parseHardwarePorts(text: string): { port: string; device: string }[] {
  const out: { port: string; device: string }[] = [];
  let port = '';
  for (const line of text.split(/\r?\n/)) {
    const p = line.match(/^Hardware Port:\s*(.+)$/);
    if (p) port = p[1].trim();
    const d = line.match(/^Device:\s*(\S+)/);
    if (d && port) out.push({ port, device: d[1] }), (port = '');
  }
  return out;
}

