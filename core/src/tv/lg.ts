/**
 * LG webOS TVs on the home network: find them (SSDP), pair once (the TV asks "allow?" on screen),
 * then turn them on (Wake-on-LAN) and open Plex. No LG account: everything stays on the LAN.
 */
import dgram from 'node:dgram';
import WebSocket from 'ws';

export const PLEX_APP_ID = 'cdp-30';

export interface FoundTv {
  ip: string;
  usn: string;
  location: string;
  friendlyName?: string;
  model?: string;
}

/** Parses one SSDP reply (HTTP-like headers). */
export function parseSsdp(text: string): { usn?: string; location?: string; st?: string } {
  const h: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { usn: h.usn, location: h.location, st: h.st };
}

/** LG TVs answering on the network within `ms` (then each one's description, `describeMs` at most). */
export async function discoverLgTvs(ms = 3000, describeMs = 3000): Promise<FoundTv[]> {
  const found = new Map<string, FoundTv>();
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const msg = Buffer.from(
    ['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', 'ST: urn:lge-com:service:webos-second-screen:1', '', ''].join('\r\n'),
  );
  await new Promise<void>((resolve) => {
    sock.on('message', (buf, rinfo) => {
      const r = parseSsdp(buf.toString());
      if (!r.location || !/lge|webos/i.test(`${r.st ?? ''} ${buf.toString()}`)) return;
      const usn = (r.usn ?? rinfo.address).split('::')[0];
      found.set(usn, { ip: rinfo.address, usn, location: r.location });
    });
    sock.on('error', () => resolve());
    sock.bind(0, () => {
      sock.send(msg, 1900, '239.255.255.250');
      setTimeout(() => sock.send(msg, 1900, '239.255.255.250'), 500);
      setTimeout(resolve, ms);
    });
  });
  sock.close();
  // Name and model from each TV's description.
  await Promise.all(
    [...found.values()].map(async (tv) => {
      const xml = await fetch(tv.location, { signal: AbortSignal.timeout(describeMs) })
        .then((r) => r.text())
        .catch(() => '');
      tv.friendlyName = xml.match(/<friendlyName>([^<]*)<\/friendlyName>/)?.[1]?.trim() || undefined;
      tv.model = xml.match(/<modelName>([^<]*)<\/modelName>/)?.[1]?.trim() || undefined;
    }),
  );
  return [...found.values()];
}

/** The 102-byte Wake-on-LAN packet for a MAC address. */
export function magicPacket(mac: string): Buffer {
  const hex = mac.replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) throw new Error('bad_mac');
  const m = Buffer.from(hex, 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => m)]);
}

/** Wakes a TV ("Turn on via Wi-Fi" / "LG Connect Apps" must be on in the TV's settings). */
export async function wakeOnLan(mac: string, ip?: string): Promise<void> {
  const pkt = magicPacket(mac);
  const sock = dgram.createSocket('udp4');
  await new Promise<void>((resolve) => sock.bind(0, () => resolve()));
  sock.setBroadcast(true);
  const targets = ['255.255.255.255', ...(ip ? [ip.replace(/\.\d+$/, '.255')] : [])];
  for (let i = 0; i < 3; i++) for (const t of targets) for (const port of [9, 7]) sock.send(pkt, port, t);
  await new Promise((r) => setTimeout(r, 300));
  sock.close();
}

const MANIFEST = {
  manifestVersion: 1,
  appVersion: '1.1',
  signed: {
    created: '20140509',
    appId: 'com.lge.test',
    vendorId: 'com.lge',
    localizedAppNames: { '': 'CineHarbor' },
    localizedVendorNames: { '': 'CineHarbor' },
    permissions: ['TEST_SECURE', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD', 'READ_INSTALLED_APPS', 'READ_LGE_SDX', 'READ_NOTIFICATIONS', 'SEARCH', 'WRITE_SETTINGS', 'WRITE_NOTIFICATION_ALERT', 'CONTROL_POWER', 'READ_CURRENT_CHANNEL', 'READ_RUNNING_APPS', 'READ_UPDATE_INFO', 'UPDATE_FROM_REMOTE_APP', 'READ_LGE_TV_INPUT_EVENTS', 'READ_TV_CURRENT_TIME'],
    serial: '2f930e2d2cfe083771f68e4fe7bb07',
  },
  permissions: ['LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'TEST_OPEN', 'TEST_PROTECTED', 'CONTROL_AUDIO', 'CONTROL_DISPLAY', 'CONTROL_INPUT_JOYSTICK', 'CONTROL_INPUT_MEDIA_RECORDING', 'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_TV', 'CONTROL_POWER', 'READ_APP_STATUS', 'READ_CURRENT_CHANNEL', 'READ_INPUT_DEVICE_LIST', 'READ_NETWORK_STATE', 'READ_RUNNING_APPS', 'READ_TV_CHANNEL_LIST', 'WRITE_NOTIFICATION_TOAST', 'READ_POWER_STATE', 'READ_COUNTRY_INFO', 'READ_SETTINGS'],
};

/** One control connection to a TV (wss://ip:3001, else ws://ip:3000). */
export class LgTv {
  private ws: WebSocket | null = null;
  private seq = 0;
  private waiting = new Map<string, (m: { type: string; payload?: Record<string, unknown>; error?: string }) => void>();

  constructor(private ip: string) {}

  async connect(timeoutMs = 5000): Promise<void> {
    let lastErr: unknown;
    for (const url of [`wss://${this.ip}:3001`, `ws://${this.ip}:3000`]) {
      try {
        this.ws = await new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: timeoutMs });
          ws.once('open', () => resolve(ws));
          ws.once('error', reject);
        });
        this.ws.on('message', (data) => {
          let m: { id?: string; type: string; payload?: Record<string, unknown>; error?: string };
          try {
            m = JSON.parse(String(data));
          } catch {
            return;
          }
          if (m.id && this.waiting.has(m.id)) this.waiting.get(m.id)!(m);
        });
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(`tv_unreachable: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }

  /**
   * Registers (pairs). Without a key the TV shows "allow CineHarbor?" and this waits for the answer;
   * returns the key to keep for next time.
   */
  register(clientKey?: string, timeoutMs = 60_000, promptIsRefusal = false): Promise<string> {
    const id = `register_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('tv_pairing_timeout'));
      }, timeoutMs);
      this.waiting.set(id, (m) => {
        if (m.type === 'registered') {
          clearTimeout(timer);
          this.waiting.delete(id);
          resolve(String(m.payload?.['client-key'] ?? clientKey ?? ''));
        } else if (m.type === 'error') {
          clearTimeout(timer);
          this.waiting.delete(id);
          reject(new Error(`tv_pairing_refused: ${m.error ?? ''}`));
        }
        // "response" with pairingType PROMPT: the question is on the TV screen — keep waiting. A caller with a
        // kept key that only asks something (`promptIsRefusal`) is told at once: the TV no longer knows that key.
        else if (promptIsRefusal && m.type === 'response' && m.payload?.pairingType === 'PROMPT') {
          clearTimeout(timer);
          this.waiting.delete(id);
          reject(new Error('tv_pairing_refused: the kept key is not known'));
        }
      });
      this.ws!.send(JSON.stringify({ type: 'register', id, payload: { forcePairing: false, pairingType: 'PROMPT', ...(clientKey ? { 'client-key': clientKey } : {}), manifest: MANIFEST } }));
    });
  }

  request<T = Record<string, unknown>>(uri: string, payload: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    const id = `req_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`tv_timeout ${uri}`));
      }, timeoutMs);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        if (m.type === 'error' || m.payload?.returnValue === false) reject(new Error(`tv_error ${uri}: ${m.error ?? m.payload?.errorText ?? ''}`));
        else resolve((m.payload ?? {}) as T);
      });
      this.ws!.send(JSON.stringify({ type: 'request', id, uri, payload }));
    });
  }

  /** The TV's MAC addresses (for Wake-on-LAN), wired first. */
  async macs(): Promise<string[]> {
    const r = await this.request<{ wiredInfo?: { macAddress?: string }; wifiInfo?: { macAddress?: string } }>('ssap://com.webos.service.connectionmanager/getinfo').catch(() => null);
    return [r?.wiredInfo?.macAddress, r?.wifiInfo?.macAddress].filter((x): x is string => !!x && /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i.test(x) && !/^(00[:-]?){5}00$/.test(x));
  }

  async model(): Promise<string | undefined> {
    const r = await this.request<{ modelName?: string }>('ssap://system/getSystemInfo').catch(() => null);
    return r?.modelName;
  }

  launchPlex() {
    return this.request('ssap://system.launcher/launch', { id: PLEX_APP_ID });
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  close() {
    this.ws?.close();
    this.ws = null;
  }
}

/** A Plex player's answer to "who is there?" (GDM): its id, and its own address on the network. */
export function parseGdm(text: string): { id: string; name?: string; product?: string } | null {
  const h: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const id = h['resource-identifier'];
  return id ? { id, name: h['name'], product: h['product'] } : null;
}

/**
 * Asks the Plex players on the home network to answer (Plex's own discovery, GDM): each answers from
 * its own address — so a player is tied to the TV with that address, even when all the TVs are the
 * same model and their players have the same name. Player id → IP address.
 */
export async function discoverPlexPlayers(ms = 1500): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise<void>((resolve) => {
    sock.on('message', (msg, rinfo) => {
      const r = parseGdm(msg.toString());
      if (r) found.set(r.id, rinfo.address);
    });
    sock.on('error', () => resolve());
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        /* ignore */
      }
      const q = Buffer.from('M-SEARCH * HTTP/1.0\r\n\r\n');
      for (const host of ['239.0.0.250', '255.255.255.255']) sock.send(q, 32412, host, () => {});
      setTimeout(resolve, ms);
    });
  });
  sock.close();
  return found;
}
