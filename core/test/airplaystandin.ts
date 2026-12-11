// A stand-in Apple TV's AirPlay port, for the tests of core/src/tv/airplay/ (step A). Its pairing (SRP with the code,
// transient with 3939), pair-verify, sealing and HTTP/RTSP are its own lines, written after pyatv's description of the
// box's side, so that a slip in Core's code is not hidden by the same slip here. It listens on the loopback only.
// The binary plists it reads and writes use Core's reader and writer (tested apart, against bytes Python made).
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import { plistRead, plistWrite, type Plist } from '../src/tv/airplay/bplist.ts';

export interface AirPlayScript {
  pin: string;
  /** Lets anyone on the network play (transient pairing, no code). */
  transient: boolean;
  /** /play answered with this status (a box that refuses). */
  playStatus: number;
  /** /playback-info: playing for this many askings, then nothing (ended); or an error. */
  playsFor: number;
  infoError: boolean;
  /** The box fetches the film's URL (bytes 0-99) when told to play it, as a real one does. */
  fetch: boolean;
  /** Its event channel sends one message. */
  event: boolean;
  /** Its answer to /scrub (a refused jump), how long it takes; its answer to /rate 0 (a refused pause). */
  scrubStatus?: number;
  /** The film's length it says (seconds; 7200.5 when not said). */
  duration?: number;
  scrubDelayMs?: number;
  pauseStatus?: number;
  /**
   * The shape of /play the box takes (airplay-play2), as pyatv sends it: `v2` (AirPlay 2: after SETUP and RECORD
   * on the sealed connection, with an `X-Apple-Session-ID` header and pyatv's body) or `v1` (AirPlay 1: after
   * pair-verify, not sealed, `MediaControl/1.0`, `Start-Position` and `X-Apple-Session-ID` in the body). A /play of
   * another shape is answered 200 and then nothing: the film is never asked for (the owner's spinner).
   */
  takes: 'v2' | 'v1' | 'queue';
  /**
   * `/playback-info` answered with this status and no body (tvOS 27 answered 403 to pyatv's play: issue 2906). A box
   * that takes the queue way says what it plays only on its event channel.
   */
  infoStatus?: number;
  /** It answers the queue's own question of where it is (`playbackInfo`, a response on its event channel). */
  answersInfo?: boolean;
  /**
   * A box whose player keeps its own clock (the self-test): /rate 0 and 1 pause and play it, /scrub moves it, /stop ends
   * it, and /playback-info says where it is, `speed` seconds of film for each real second. Without it, the positions
   * are made up per asking as before.
   */
  live?: { speed: number };
  /** How long after a queued film it says "playing" (default 5 ms). */
  playDelayMs?: number;
  /**
   * The queue's own jump (`seek` on /command, the item by its uuid, the place a CMTime): its answer (a refusal is 4xx);
   * taken, its live player moves there and says so on its event channel. A queued film never moves by /scrub (the
   * owner's box on Nov 19: /scrub taken, the film where it was).
   */
  queueSeekStatus?: number;
  /** How long it takes to answer /playback-info (a box that answers a look slowly; in order, as the rest). */
  infoDelayMs?: number;
}

const LOOPBACK = [127, 0, 0, 1].join('.');
const N = BigInt(`0x${crypto.getDiffieHellman('modp15').getPrime().toString('hex')}`);
const G = 5n;
const sha = (...p: Buffer[]) => p.reduce((h, x) => h.update(x), crypto.createHash('sha512')).digest();
const num = (b: Buffer) => BigInt(`0x${b.toString('hex') || '0'}`);
const bytes = (n: bigint, pad = 0) => {
  const h = n.toString(16);
  const b = Buffer.from(h.length % 2 ? `0${h}` : h, 'hex');
  return b.length < pad ? Buffer.concat([Buffer.alloc(pad - b.length), b]) : b;
};
const pow = (b: bigint, e: bigint) => {
  let r = 1n;
  for (b %= N; e > 0n; e >>= 1n, b = (b * b) % N) if (e & 1n) r = (r * b) % N;
  return r;
};
const hkdf = (salt: string, info: string, secret: Buffer) => Buffer.from(crypto.hkdfSync('sha512', secret, salt, info, 32));
const named = (name: string) => Buffer.concat([Buffer.alloc(4), Buffer.from(name)]);
const counted = (n: number) => {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(BigInt(n), 4);
  return b;
};
const lock = (key: Buffer, nonce: Buffer, plain: Buffer, aad?: Buffer) => {
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  if (aad) c.setAAD(aad, { plaintextLength: plain.length });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
};
const unlock = (key: Buffer, nonce: Buffer, sealed: Buffer, aad?: Buffer) => {
  const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  if (aad) d.setAAD(aad, { plaintextLength: sealed.length - 16 });
  d.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
};
const edKey = (seed: Buffer) => crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
const edPub = (seed: Buffer) => Buffer.from(crypto.createPublicKey(edKey(seed)).export({ format: 'der', type: 'spki' })).subarray(-32);
const edCheck = (pub: Buffer, msg: Buffer, sig: Buffer) => crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' }), sig);
const tlv = (items: [number, Buffer][]) => Buffer.concat(items.flatMap(([t, v]) => (v.length ? Array.from({ length: Math.ceil(v.length / 255) }, (_, i) => Buffer.concat([Buffer.from([t, Math.min(255, v.length - i * 255)]), v.subarray(i * 255, i * 255 + 255)])) : [Buffer.from([t, 0])])));
const untlv = (b: Buffer) => {
  const m: Record<number, Buffer> = {};
  for (let i = 0; i + 2 <= b.length; i += 2 + b[i + 1]) m[b[i]] = Buffer.concat([m[b[i]] ?? Buffer.alloc(0), b.subarray(i + 2, i + 2 + b[i + 1])]);
  return m;
};

/** One sealed direction pair: what the box reads with, and writes with, and their counts. */
type Sealing = { read: Buffer; write: Buffer; got: number; sent: number };

export class StandInAirPlay {
  script: AirPlayScript = { pin: '4826', transient: false, playStatus: 200, playsFor: 3, infoError: false, fetch: true, event: true, takes: 'v2' };
  port = 0;
  /** What the tests read. */
  pinsShown = 0;
  setups: Record<string, Plist>[] = [];
  played: { url: string; start: number }[] = [];
  /** The headers of each /play, and the /play requests the box took but will never play (another shape). */
  playHeads: string[] = [];
  ignored = 0;
  /** The last /play was of another shape: the box plays nothing (its playback-info says no length). */
  lastIgnored = false;
  /** The whole plist of each /play. */
  playBodies: Record<string, Plist>[] = [];
  /** Keep-alive messages (POST /feedback) the sender sent. */
  feedbacks = 0;
  rates: string[] = [];
  /** The places it was told to go to (/scrub). */
  scrubs: number[] = [];
  /** The queue's jumps it got: the item's uuid named, the place in seconds. */
  seeks: { uuid: string; sec: number; kind: string }[] = [];
  stops = 0;
  /** The live player (`script.live`): where it was, whether it plays, since when. */
  private clock: { pos: number; rate: number; at: number; on: boolean } = { pos: 0, rate: 0, at: Date.now(), on: false };
  private here(): number {
    const c = this.clock;
    return c.pos + (c.rate * (Date.now() - c.at) * (this.script.live?.speed ?? 1)) / 1000;
  }
  fetched: { status: number; length: number; range: string | undefined }[] = [];
  eventAnswered = 0;
  timingAnswered = 0;
  infoAsked = 0;
  /** The queue way: remote control streams set up, the commands it got (their type), the items queued. */
  rcStreams = 0;
  commands: string[] = [];
  commandHeads: string[] = [];
  queued: { url: string; item: Record<string, Plist> }[] = [];
  /** Messages it sent on its event channel (the queue way's playback states). */
  eventsSent: string[] = [];
  private eventSend: ((command: Record<string, Plist>) => void) | null = null;
  /** Sends a command on its event channel now, as the box would (tests of what Core makes of it). */
  say(command: Record<string, Plist>): void {
    this.eventSend?.(command);
  }
  /** Every request line the box got, in order (method and path; no body). */
  asked: string[] = [];
  /** The same with each path's question (which property was set). */
  paths: string[] = [];
  private paired = new Map<string, Buffer>();
  private seed = crypto.randomBytes(32);
  private id = Buffer.from('AA:BB:CC:00:00:01');
  private server: net.Server | null = null;
  private events: net.Server | null = null;
  private sockets = new Set<net.Socket>();

  constructor(script: Partial<AirPlayScript> = {}) {
    Object.assign(this.script, script);
  }
  get open(): number {
    return this.sockets.size;
  }
  async start(): Promise<number> {
    this.server = net.createServer((s) => this.serve(s));
    await new Promise<void>((r) => this.server!.listen(0, LOOPBACK, r));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this.port;
  }
  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    await new Promise<void>((r) => (this.events ? this.events.close(() => r()) : r()));
  }

  private serve(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const mem: { salt?: Buffer; b?: bigint; B?: bigint; v?: bigint; K?: Buffer; transient?: boolean; mine?: Buffer; theirs?: Buffer; shared?: Buffer; vkey?: Buffer } = {};
    let sealing: Sealing | null = null;
    let raw = Buffer.alloc(0);
    let plain = Buffer.alloc(0);
    let playing = 0;
    const write = (text: string, body: Buffer = Buffer.alloc(0)) => {
      const out = Buffer.concat([Buffer.from(text.replace('{len}', String(body.length)), 'latin1'), body]);
      if (!sealing) return void socket.write(out);
      for (let at = 0; at < out.length; at += 1024) {
        const frame = out.subarray(at, at + 1024);
        const len = Buffer.alloc(2);
        len.writeUInt16LE(frame.length, 0);
        socket.write(Buffer.concat([len, lock(sealing.write, counted(sealing.sent++), frame, len)]));
      }
    };
    // Answers go out in the order the requests came, as a real box answers one connection (a slow one holds the rest).
    let order: Promise<void> = Promise.resolve();
    let holding = 0;
    const replyNow = (proto: string, status: number, body: Buffer = Buffer.alloc(0), extra = '') => write(`${proto} ${status} ${status === 200 ? 'OK' : 'No'}\r\nContent-Length: {len}\r\n${extra}\r\n`, body);
    const reply = (proto: string, status: number, body: Buffer = Buffer.alloc(0), extra = '') =>
      holding ? void (order = order.then(() => replyNow(proto, status, body, extra))) : replyNow(proto, status, body, extra);
    const replyLate = (ms: number, proto: string, status: number, body?: Buffer) => {
      holding++;
      order = order.then(() => new Promise<void>((r) => setTimeout(r, ms))).then(() => {
        holding--;
        replyNow(proto, status, body);
      });
    };
    const sealWith = (secret: Buffer) => {
      // The box reads what the sender wrote with "Write", and writes with "Read" (pyatv's names are the sender's).
      sealing = { read: hkdf('Control-Salt', 'Control-Write-Encryption-Key', secret), write: hkdf('Control-Salt', 'Control-Read-Encryption-Key', secret), got: 0, sent: 0 };
    };
    let recorded = false;
    let sessionUUID = '';
    let queuePlaying = false;
    let playedHere = false;
    let queueInfo = 0;
    const handle = (method: string, path: string, proto: string, body: Buffer, head: string) => {
      this.asked.push(`${method} ${path.split('?')[0]}`);
      this.paths.push(`${method} ${path}`);
      const s = this.script;
      if (path === '/pair-pin-start') {
        // A real box shows the code only to a sender that asks for a pairing with one (HKP 3; pyatv's transient
        // pairing calls this too, with HKP 4).
        if (/\r\nx-apple-hkp:\s*3/i.test(head)) this.pinsShown++;
        return reply(proto, 200);
      }
      if (path === '/pair-setup') {
        const t = untlv(body);
        const state = t[6]?.[0];
        if (state === 1) {
          mem.transient = !!t[0x13] && (t[0x13][0] & 0x10) === 0x10;
          if (mem.transient && !s.transient) return reply(proto, 470);
          mem.salt = crypto.randomBytes(16);
          const x = num(sha(mem.salt, sha(Buffer.from(`Pair-Setup:${mem.transient ? '3939' : s.pin}`))));
          mem.v = pow(G, x);
          mem.b = num(crypto.randomBytes(32));
          mem.B = (num(sha(bytes(N), bytes(G, 384))) * mem.v + pow(G, mem.b)) % N;
          return reply(proto, 200, tlv([[6, Buffer.from([2])], [2, mem.salt], [3, bytes(mem.B, 384)]]));
        }
        if (state === 3) {
          const A = num(t[3]);
          const u = num(sha(bytes(A, 384), bytes(mem.B!, 384)));
          mem.K = sha(bytes(pow((A * pow(mem.v!, u)) % N, mem.b!)));
          const hn = sha(bytes(N));
          const hg = sha(bytes(G));
          const m1 = sha(Buffer.from(hn.map((x, i) => x ^ hg[i])), sha(Buffer.from('Pair-Setup')), mem.salt!, bytes(A), bytes(mem.B!), mem.K);
          if (!m1.equals(t[4])) return reply(proto, 200, tlv([[6, Buffer.from([4])], [7, Buffer.from([2])]]));
          reply(proto, 200, tlv([[6, Buffer.from([4])], [4, sha(bytes(A), m1, mem.K)]]));
          // Transient: no more steps; from now on everything is sealed with the SRP key.
          if (mem.transient) sealWith(mem.K);
          return;
        }
        if (state === 5) {
          const key = hkdf('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', mem.K!);
          const inner = untlv(unlock(key, named('PS-Msg05'), t[5]));
          const info = Buffer.concat([hkdf('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', mem.K!), inner[1], inner[3]]);
          if (!edCheck(inner[3], info, inner[10])) return reply(proto, 200, tlv([[6, Buffer.from([6])], [7, Buffer.from([2])]]));
          this.paired.set(inner[1].toString('utf8'), Buffer.from(inner[3]));
          const pub = edPub(this.seed);
          const sig = crypto.sign(null, Buffer.concat([hkdf('Pair-Setup-Accessory-Sign-Salt', 'Pair-Setup-Accessory-Sign-Info', mem.K!), this.id, pub]), edKey(this.seed));
          return reply(proto, 200, tlv([[6, Buffer.from([6])], [5, lock(key, named('PS-Msg06'), tlv([[1, this.id], [3, pub], [10, sig]]))]]));
        }
      }
      if (path === '/pair-verify') {
        const t = untlv(body);
        if (t[6]?.[0] === 1) {
          const pair = crypto.generateKeyPairSync('x25519');
          mem.mine = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
          mem.theirs = Buffer.from(t[3]);
          mem.shared = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey: crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), mem.theirs]), format: 'der', type: 'spki' }) });
          mem.vkey = hkdf('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', mem.shared);
          const sig = crypto.sign(null, Buffer.concat([mem.mine, this.id, mem.theirs]), edKey(this.seed));
          return reply(proto, 200, tlv([[6, Buffer.from([2])], [3, mem.mine], [5, lock(mem.vkey, named('PV-Msg02'), tlv([[1, this.id], [10, sig]]))]]));
        }
        const inner = untlv(unlock(mem.vkey!, named('PV-Msg03'), t[5]));
        const known = this.paired.get(inner[1].toString('utf8'));
        if (!known || !edCheck(known, Buffer.concat([mem.theirs!, inner[1], mem.mine!]), inner[10])) return reply(proto, 470);
        reply(proto, 200, tlv([[6, Buffer.from([4])]]));
        sealWith(mem.shared!);
        return;
      }
      // Everything after this needs a sealed connection.
      if (!sealing) return reply(proto, 470);
      // AirPlay 1's /play (pyatv's AirPlayV1 shape): right after pair-verify, no SETUP or RECORD. A box paired by HomeKit
      // seals the connection after pair-verify, so it comes sealed.
      if (path === '/play' && this.script.takes === 'v1') {
        if (path === '/play') {
          const p = plistRead(body) as Record<string, Plist>;
          this.playHeads.push(head);
          const ok = /\r\nUser-Agent: MediaControl\/1\.0/i.test(head) && typeof p['X-Apple-Session-ID'] === 'string' && typeof p['Start-Position'] === 'number';
          this.played.push({ url: String(p['Content-Location']), start: Number(p['Start-Position']) });
          playedHere = true;
          this.playBodies.push(p);
          this.lastIgnored = !ok;
          if (!ok) this.ignored++;
          else if (this.script.fetch) this.fetch(String(p['Content-Location']));
          return reply(proto, this.script.playStatus);
        }
      }

      if (method === 'SETUP' && Array.isArray((plistRead(body) as Record<string, Plist>).streams)) {
        // The queue way's remote control stream (type 130): numbered by the box.
        const st = ((plistRead(body) as Record<string, Plist>).streams as Record<string, Plist>[])[0];
        if (st?.type !== 130 || st.controlType !== 1) return reply(proto, 400);
        this.rcStreams++;
        return reply(proto, 200, plistWrite({ streams: [{ streamID: 6, type: 130 }] }), 'Content-Type: application/x-apple-binary-plist\r\n');
      }
      if (method === 'GET' && path === '/info') return reply(proto, 200, plistWrite({ features: 0 }), 'Content-Type: application/x-apple-binary-plist\r\n');
      if (path === '/command') {
        const outer = plistRead(body) as Record<string, Plist>;
        const data = (outer.params as Record<string, Plist> | undefined)?.data;
        const c = Buffer.isBuffer(data) ? (plistRead(data) as Record<string, Plist>) : {};
        this.commands.push(String(c.type));
        if (c.type === 'setRate') this.rates.push(`queue ${Number(c.rate)}`);
        this.commandHeads.push(head);
        const cm = (v: Plist | undefined) => (v && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v) ? Number((v as Record<string, Plist>).value) / Number((v as Record<string, Plist>).timescale) : NaN);
        if (c.type === 'setRate' && s.live && queuePlaying) {
          this.clock = { ...this.clock, pos: this.here(), rate: Number(c.rate) ? 1 : 0, at: Date.now() };
          setTimeout(() => this.eventSend?.({ type: 'playbackState', name: this.clock.rate ? 'playing' : 'paused', params: { position: this.here(), duration: 7200 } }), 5).unref();
        }
        if (c.type === 'seek') {
          const sec = cm(c.time);
          this.seeks.push({ uuid: String((c.item as Record<string, Plist> | undefined)?.uuid), sec, kind: String(c.kind) });
          if (s.queueSeekStatus && s.queueSeekStatus >= 400) return reply(proto, s.queueSeekStatus);
          const mine = String((c.item as Record<string, Plist> | undefined)?.uuid) === String(this.queued.at(-1)?.item.uuid);
          if (s.live && queuePlaying && mine && Number.isFinite(sec)) {
            this.clock = { ...this.clock, pos: sec, at: Date.now() };
            setTimeout(() => this.eventSend?.({ type: 'playbackState', name: this.clock.rate ? 'playing' : 'paused', params: { position: this.here(), duration: 7200 } }), 5).unref();
          }
          return reply(proto, 200);
        }
        if (c.type === 'playbackInfo' && s.answersInfo && queuePlaying)
          setTimeout(() => this.eventSend?.({ type: 'playbackInfo', kind: 'response', messageID: Number(c.messageID), params: s.live ? { position: this.here(), duration: 7200, rate: this.clock.rate } : { position: ++queueInfo, duration: 7200, rate: 1 } }), 5).unref();
        if (c.type === 'insertPlayQueueItem') {
          const item = c.item as Record<string, Plist>;
          this.queued.push({ url: String(item['Content-Location']), item });
          // As pyatv 2846 sends it to an Apple TV: after RECORD and the stream's SETUP, on that stream, in the session.
          const ok = s.takes === 'queue' && recorded && this.rcStreams > 0 && /\r\nX-Apple-StreamID: 6\r?$/im.test(`${head}\r`) && new RegExp(`\\r\\nX-Apple-Session-ID: ${sessionUUID}\\r?$`, 'im').test(`${head}\r`);
          if (ok) {
            queuePlaying = true;
            // Its live player starts at the item's own start (a CMTime), paused until the queue's setRate 1.
            if (s.live) this.clock = { pos: Number.isFinite(cm(item['Start-Position'])) ? cm(item['Start-Position']) : 0, rate: 0, at: Date.now(), on: true };
            if (s.fetch) this.fetch(String(item['Content-Location']));
            setTimeout(() => this.eventSend?.({ type: 'playbackState', name: 'playing', params: s.live ? { position: this.here(), duration: 7200 } : { position: 0, duration: 10 } }), s.playDelayMs ?? 5).unref();
          }
        }
        return reply(proto, 200);
      }
      if (method === 'SETUP') {
        const p = plistRead(body) as Record<string, Plist>;
        this.setups.push(p);
        sessionUUID = String(p.sessionUUID);
        if (typeof p.timingPort === 'number') this.askTime(p.timingPort as number);
        void this.eventPort(mem.transient ? mem.K! : mem.shared!).then((eventPort) => reply(proto, 200, plistWrite({ eventPort, timingPort: 0 }), 'Content-Type: application/x-apple-binary-plist\r\n'));
        return;
      }
      if (method === 'RECORD') {
        recorded = true;
        return reply(proto, 200);
      }
      if (path === '/play') {
        const p = plistRead(body) as Record<string, Plist>;
        this.played.push({ url: String(p['Content-Location']), start: Number(p['Start-Position-Seconds']) });
        playedHere = true;
        this.playBodies.push(p);
        this.playHeads.push(head);
        // pyatv's AirPlay 2 shape: after RECORD, its session header, a lower-case uuid in the body.
        const ok = s.takes === 'v2' && recorded && /\r\nX-Apple-Session-ID: [0-9a-f-]{36}\r?$/im.test(`${head}\r`) && typeof p.uuid === 'string' && /^[0-9a-f-]{36}$/.test(p.uuid) && typeof p['Start-Position-Seconds'] === 'number';
        this.lastIgnored = !ok;
        if (ok) this.clock = { pos: Number(p['Start-Position-Seconds']), rate: 1, at: Date.now(), on: true };
        if (!ok) this.ignored++;
        else if (s.fetch) this.fetch(String(p['Content-Location']));
        return reply(proto, s.playStatus);
      }
      if (path.startsWith('/setProperty')) return reply(proto, 200);
      if (path === '/feedback') {
        this.feedbacks++;
        return reply(proto, 200);
      }
      if (path.startsWith('/rate')) {
        this.rates.push(path.split('=')[1]);
        if (this.clock.on && !(path.startsWith('/rate?value=0') && s.pauseStatus && s.pauseStatus >= 400)) this.clock = { ...this.clock, pos: this.here(), rate: path.startsWith('/rate?value=0') ? 0 : 1, at: Date.now() };
        return reply(proto, path.startsWith('/rate?value=0') ? (s.pauseStatus ?? 200) : 200);
      }
      if (path === '/playback-info') {
        this.infoAsked++;
        if (queuePlaying && ++queueInfo === s.playsFor) this.eventSend?.({ type: 'playbackState', name: 'stopped' });
        if (s.infoStatus) return reply(proto, s.infoStatus);
        if (s.infoError) return reply(proto, 200, plistWrite({ error: { code: -11828, domain: 'AVFoundationErrorDomain' } }));
        if (s.live) return reply(proto, 200, plistWrite(this.clock.on ? { duration: 7200.5, position: this.here(), rate: this.clock.rate, readyToPlay: true } : {}));
        // Only what this connection was sent plays (a /play here, or the queue's own report on its event channel).
        const info: Record<string, Plist> = playedHere && !this.lastIgnored && playing < s.playsFor ? { duration: s.duration ?? 7200.5, position: (this.played.at(-1)?.start ?? 0) + 3 * playing++, rate: 1, readyToPlay: true } : {};
        if (s.infoDelayMs) return replyLate(s.infoDelayMs, proto, 200, plistWrite(info));
        return reply(proto, 200, plistWrite(info));
      }
      if (path.startsWith('/scrub')) {
        const to = Number(new URLSearchParams(path.split('?')[1] ?? '').get('position'));
        this.scrubs.push(to);
        if (this.clock.on && !queuePlaying && Number.isFinite(to) && !(s.scrubStatus && s.scrubStatus >= 400)) this.clock = { ...this.clock, pos: to, at: Date.now() };
        if (s.scrubDelayMs) return replyLate(s.scrubDelayMs, proto, s.scrubStatus ?? 200);
        return reply(proto, s.scrubStatus ?? 200);
      }
      if (path === '/stop') {
        this.stops++;
        this.clock = { ...this.clock, on: false };
        return reply(proto, 200);
      }
      return reply(proto, 404);
    };
    socket.on('data', (d) => {
      if (!sealing) plain = Buffer.concat([plain, d]);
      else {
        raw = Buffer.concat([raw, d]);
        while (raw.length >= 2 && raw.length >= 2 + raw.readUInt16LE(0) + 16) {
          const len = raw.readUInt16LE(0);
          const s: Sealing = sealing;
          plain = Buffer.concat([plain, unlock(s.read, counted(s.got++), raw.subarray(2, 2 + len + 16), raw.subarray(0, 2))]);
          raw = raw.subarray(2 + len + 16);
        }
      }
      for (;;) {
        const head = plain.indexOf('\r\n\r\n');
        if (head < 0) return;
        const lines = plain.toString('latin1', 0, head).split('\r\n');
        const len = Number(/\r\ncontent-length:\s*(\d+)/i.exec(`\r\n${lines.slice(1).join('\r\n')}`)?.[1] ?? '0');
        if (plain.length < head + 4 + len) return;
        const body = Buffer.from(plain.subarray(head + 4, head + 4 + len));
        plain = plain.subarray(head + 4 + len);
        const [method, path, proto] = lines[0].split(' ');
        handle(method, path, proto, body, `\r\n${lines.slice(1).join('\r\n')}`);
      }
    });
  }

  /** Its event port: sealed with the events keys; it sends one message and counts the 200 that comes back. */
  private async eventPort(secret: Buffer): Promise<number> {
    this.events?.close();
    const read = hkdf('Events-Salt', 'Events-Read-Encryption-Key', secret);
    const write = hkdf('Events-Salt', 'Events-Write-Encryption-Key', secret);
    this.events = net.createServer((s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
      s.on('error', () => {});
      let got = 0;
      let raw = Buffer.alloc(0);
      s.on('data', (d) => {
        raw = Buffer.concat([raw, d]);
        while (raw.length >= 2 && raw.length >= 2 + raw.readUInt16LE(0) + 16) {
          const len = raw.readUInt16LE(0);
          const text = unlock(read, counted(got++), raw.subarray(2, 2 + len + 16), raw.subarray(0, 2)).toString('latin1');
          if (/^RTSP\/1\.0 200/.test(text)) this.eventAnswered++;
          raw = raw.subarray(2 + len + 16);
        }
      });
      let sent = 0;
      let cseq = 7;
      const send = (msg: Buffer) => {
        const len = Buffer.alloc(2);
        len.writeUInt16LE(msg.length, 0);
        s.write(Buffer.concat([len, lock(write, counted(sent++), msg, len)]));
      };
      if (this.script.event) send(Buffer.from('POST /command RTSP/1.0\r\nCSeq: 7\r\nContent-Length: 0\r\n\r\n', 'latin1'));
      // A command as the box says it: a binary plist inside `params.data`.
      this.eventSend = (command) => {
        const b = plistWrite({ params: { data: plistWrite(command) } });
        this.eventsSent.push(`${command.type} ${command.name}`);
        send(Buffer.concat([Buffer.from(`POST /command RTSP/1.0\r\nCSeq: ${++cseq}\r\nContent-Type: application/x-apple-binary-plist\r\nContent-Length: ${b.length}\r\n\r\n`, 'latin1'), b]));
      };
    });
    await new Promise<void>((r) => this.events!.listen(0, LOOPBACK, r));
    return (this.events.address() as net.AddressInfo).port;
  }

  /** It asks the timing port once (an NTP-shaped packet) and counts an answer. */
  private askTime(port: number): void {
    const u = dgram.createSocket('udp4');
    u.on('message', (m) => {
      if (m.length >= 32 && (m[1] & 0x7f) === 0x53) this.timingAnswered++;
      u.close();
    });
    u.on('error', () => u.close());
    const q = Buffer.alloc(32);
    q[0] = 0x80;
    q[1] = 0xd2;
    u.send(q, port, LOOPBACK);
    setTimeout(() => {
      try {
        u.close();
      } catch {
        /* closed */
      }
    }, 1000).unref();
  }

  /** It fetches the film's first 100 bytes, as a box does, and notes what came back. */
  private fetch(url: string): void {
    const req = http.get(url, { headers: { Range: 'bytes=0-99' } }, (res) => {
      let n = 0;
      res.on('data', (c: Buffer) => (n += c.length));
      res.on('end', () => this.fetched.push({ status: res.statusCode ?? 0, length: n, range: res.headers['content-range'] as string | undefined }));
    });
    req.on('error', () => this.fetched.push({ status: 0, length: 0, range: undefined }));
  }
}
