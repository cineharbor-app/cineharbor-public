/**
 * Playing a film on an Apple TV by AirPlay (step A), as pyatv's `AirPlayV2.play_url` does it: one connection to the
 * AirPlay port, pair-verify (kept keys, or transient), the connection sealed, then RTSP SETUP (with our timing port),
 * the event channel (the box's own connection back to us is not used: we connect to the port it names, sealed, and
 * answer each of its messages with 200), RECORD, POST /play with the film's URL and where to start, a few
 * properties, and the rate 1. The box plays in its own player and fetches the URL itself.
 *
 * The connection must stay open while the film plays (the box stops when it closes). While it plays, GET
 * /playback-info says where it is; stopping is POST /stop and closing the connection.
 *
 * Never sent: anything of this Mac or the owner (the device id is a made-up fixed one, as pyatv's), the Plex token
 * (the URL is CineHarbor's own one-time handle). Every wait has a limit.
 */
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { seal, unseal } from '../appletv/hap.ts';
import { plistRead, plistWrite, PlistReal, PlistUid, type Plist, type PlistOut } from './bplist.ts';
import { AirPlayConn, AirPlayError, frameNonce } from './conn.ts';
import { controlKeys, eventKeys, pinVerify, transientVerify, type AirPlayCredentials, type Trace, type Verified } from './pair.ts';

const BPLIST = 'application/x-apple-binary-plist';
const AGENT = 'AirPlay/550.10';
/** What we say we are in SETUP and /play: fixed made-up values, as pyatv's (nothing of this Mac). */
const SENDER = { deviceID: 'AA:BB:CC:DD:EE:FF', model: 'iPhone14,3', name: 'CineHarbor', osName: 'iPhone OS', osVersion: '16.5', osBuildVersion: '20F66', sourceVersion: '690.7.1' };

/**
 * The two ways pyatv plays a URL (airplay-play2; pyatv/protocols/raop/protocols/airplayv1.py and airplayv2.py,
 * chosen in pyatv/protocols/airplay/__init__.py by the box's features: an Apple TV of today is AirPlay 2). The owner's
 * box took Core's /play (200) and never asked for the film: the shape is kept here as data, so a variant is one line.
 *
 *  - `v2`: pair-verify, the connection sealed, SETUP (timing, event channel), /feedback every 2 s, RECORD, then /play
 *    over HTTP with pyatv's headers (its own `X-Apple-Session-ID`, a lower-case uuid) and body, then the properties
 *    and the rate.
 *  - `v1`: pair-verify, then /play with `MediaControl/1.0`, `Content-Location`, `Start-Position` and `X-Apple-Session-ID`
 *    in the body. No SETUP, no RECORD. (pyatv's v1 does not encrypt after its verify: its v1 is for boxes of the old
 *    pairing. A box paired by HomeKit, as ours are, seals the connection after pair-verify, so Core seals it here too.)
 *  - `queue`: the way macOS (Safari) plays a video on a box of today, and the one that got an Apple TV on tvOS 27 to
 *    fetch the film where /play was taken (200) and nothing came (pyatv's issues 2906 and 2774, its pull requests 2846,
 *    tried on an Apple TV 4K with tvOS 27.0, and 2941, which writes the flow down from a capture of macOS): as `v2` up
 *    to RECORD, then a SETUP of a remote control stream (type 130) whose `streamID` the box gives, and the film put in
 *    the box's play queue by `POST /command` (a binary plist with the command, itself a binary plist, in
 *    `params.data`): `insertPlayQueueItem`, `actionAtItemEnd`, `setRate` 1. No /play. The box says what it plays as
 *    commands on the event channel (`playbackState`, `notification`), which Core reads; on tvOS 27 its
 *    `/playback-info` may answer 403.
 */
export type PlayWay = 'v2' | 'v1' | 'queue';
export const PLAY_WAY: PlayWay = 'v2';
export const PYATV_PLAY = {
  v2: {
    headers: (session: string) => ({ 'User-Agent': 'AirPlay/550.10', 'Content-Type': BPLIST, 'X-Apple-ProtocolVersion': '1', 'X-Apple-Session-ID': session, 'X-Apple-Stream-ID': '1' }),
    body: (url: string, startSec: number, uuid: string): Record<string, PlistOut> => ({
      'Content-Location': url,
      'Start-Position-Seconds': Math.floor(startSec),
      uuid,
      streamType: 1,
      mediaType: 'file',
      mightSupportStorePastisKeyRequests: true,
      playbackRestrictions: 0,
      secureConnectionMs: 22,
      // Reals, as pyatv's plistlib writes 1.0 (a whole JavaScript number would go as the whole number 1).
      volume: new PlistReal(1),
      infoMs: 122,
      connectMs: 18,
      authMs: 0,
      bonjourMs: 0,
      referenceRestrictions: 3,
      SenderMACAddress: 'AA:BB:CC:DD:EE:FF',
      model: 'iPhone14,3',
      postAuthMs: 0,
      clientBundleID: 'dev.pyatv.GPU',
      clientProcName: 'dev.pyatv.GPU',
      osBuildVersion: '20G1116',
      rate: new PlistReal(1),
    }),
  },
  v1: {
    headers: () => ({ 'User-Agent': 'MediaControl/1.0', 'Content-Type': BPLIST }),
    body: (url: string, startSec: number, session: string): Record<string, Plist> => ({ 'Content-Location': url, 'Start-Position': Math.floor(startSec), 'X-Apple-Session-ID': session }),
  },
};
/**
 * The `queue` way's requests, as data (pyatv pull requests 2846 and 2941; the item is the one macOS sends). A film by
 * HLS goes as "streaming" (a playlist queued as "file" stays loading on some boxes), a file as "file"; the start is a
 * CMTime in nanoseconds (tvOS 27 ignores `Start-Position-Seconds` here, a tester found, and takes `Start-Position`).
 */
export const QUEUE_PLAY = {
  /** pyatv 2846's agent for these requests (the one its tester's Apple TV played with). */
  agent: 'AirPlay/870.14.1',
  stream: (): Record<string, PlistOut> => ({
    streams: [{ type: 130, controlType: 1, channelID: `${SENDER.deviceID}-RCS-2`, clientUUID: crypto.randomUUID().toUpperCase(), clientTypeUUID: 'A6B27562-B43A-4F2D-B75F-82391E250194' }],
  }),
  item: (url: string, startSec: number): Record<string, PlistOut> => {
    const hls = /\.m3u8?$/i.test(url.split('?')[0]);
    const zero = { flags: 0, value: 0, epoch: 0, timescale: 0 };
    const start = { flags: 1, value: Math.max(0, Math.floor(startSec)) * 1_000_000_000, epoch: 0, timescale: 1_000_000_000 };
    return {
      uuid: crypto.randomUUID().toUpperCase(),
      'Content-Location': url,
      playbackRestrictions: 0,
      referenceRestrictions: 3,
      supportsIntegratedTimeline: false,
      allowedCommonMediaClientDataKeys: 0,
      snapTimeToPausePlayback: false,
      clientBundleID: 'dev.pyatv.GPU',
      ...(hls ? { mediaType: 'streaming', timeToPausePlayback: zero, timeToPauseBuffering: zero, ...(startSec > 0 ? { 'Start-Position': start } : {}) } : { mediaType: 'file', 'Start-Position': start }),
    };
  },
  /**
   * A jump of the queued item to a place (airplay-seek, the owner's Nov 19 test: `/scrub` on a queued film was taken
   * and the film did not move). Not in pyatv: the shape is the one an iPhone sends a receiver of today (LIVI's receiver
   * reads a `seek` with its `time` as a CMTime, a request with its own number) and the one found to move a queued item
   * on another maker's receiver (corrent: the item named by its `uuid`). Its answer comes on the event channel.
   */
  seek: (uuid: string, sec: number, messageID: number): Record<string, PlistOut> => ({
    type: 'seek',
    kind: 'request',
    messageID,
    item: { uuid },
    time: { flags: 1, value: Math.max(0, Math.round(sec * 1000)) * 1_000_000, epoch: 0, timescale: 1_000_000_000 },
  }),
  commands: (url: string, startSec: number): Record<string, PlistOut>[] => [
    { type: 'insertPlayQueueItem', item: QUEUE_PLAY.item(url, startSec) },
    // Pause at the item's end (not on to a next one), as iOS and macOS do.
    { type: 'setProperty', property: 'actionAtItemEnd', value: 1 },
    { type: 'setRate', rate: new PlistReal(1) },
  ],
  /** A command as the box takes it: a binary plist inside `params.data`. */
  wrap: (command: Record<string, PlistOut>): Buffer => plistWrite({ params: { data: plistWrite(command) } }),
};
const WAY_WORDS: Record<PlayWay, string> = {
  v2: "pyatv's AirPlay 2 (SETUP, RECORD, then /play)",
  v1: "pyatv's AirPlay 1 (pair-verify, then /play: no SETUP, no RECORD)",
  queue: "the play queue (SETUP, RECORD, a remote control stream, then the film queued by /command: no /play)",
};
/** A word the box said (a command's type or name), kept only when it is letters: anything else is "other". */
const boxWord = (v: Plist | undefined) => (typeof v === 'string' && /^[A-Za-z]{1,40}$/.test(v) ? v : 'other');
/** A length or a place that makes sense (0 to about 11 days), else null. */
const sane = (v: number | null) => (v !== null && Number.isFinite(v) && v >= 0 && v <= 1_000_000 ? v : null);
/** Seconds from a number or a CMTime (`value` / `timescale`). */
const seconds = (v: Plist | undefined): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v)) {
    const t = v as Record<string, Plist>;
    const value = typeof t.value === 'bigint' ? Number(t.value) : t.value;
    if (typeof value === 'number' && typeof t.timescale === 'number' && t.timescale > 0) return value / t.timescale;
  }
  return null;
};

/** The timing port the box may ask (NTP-shaped, as pyatv's `TimingServer`): it answers with this Mac's clock. */
async function timingServer(): Promise<{ port: number; close: () => void }> {
  const sock = dgram.createSocket('udp4');
  sock.on('error', () => {});
  sock.on('message', (m, from) => {
    if (m.length < 32) return;
    const now = BigInt(Date.now()) * 1000n;
    // NTP time: seconds since 1900, and the fraction of a second in 32 bits.
    const sec = Number(now / 1_000_000n + 2208988800n) >>> 0;
    const frac = Number(((now % 1_000_000n) * 4294967296n) / 1_000_000n) >>> 0;
    const r = Buffer.alloc(32);
    r[0] = m[0];
    r[1] = 0x53 | 0x80;
    r.writeUInt16BE(7, 2);
    m.copy(r, 8, 24, 32); // their send time as our "reference"
    for (const at of [16, 24]) {
      r.writeUInt32BE(sec, at);
      r.writeUInt32BE(frac, at + 4);
    }
    sock.send(r, from.port, from.address, () => {});
  });
  await new Promise<void>((resolve) => sock.bind(0, resolve));
  return { port: sock.address().port, close: () => sock.close() };
}

/** The event channel: sealed with the events keys; each message the box sends is answered with 200. */
function eventChannel(host: string, port: number, keys: { out: Buffer; in: Buffer }, limitMs: number, trace: Trace, heard: (body: Buffer) => void = () => {}): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const timer = setTimeout(() => (s.destroy(), reject(new AirPlayError('box_no_answer'))), limitMs);
    let raw = Buffer.alloc(0);
    let plain = Buffer.alloc(0);
    let read = 0;
    let sent = 0;
    let said = 0;
    s.on('error', () => {});
    s.once('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('error', () => (clearTimeout(timer), reject(new AirPlayError('box_no_answer'))));
    s.on('data', (d) => {
      raw = Buffer.concat([raw, d]);
      while (raw.length >= 2) {
        const len = raw.readUInt16LE(0);
        if (len > 1024 || raw.length < 2 + len + 16) break;
        try {
          plain = Buffer.concat([plain, unseal(keys.in, frameNonce(read++), raw.subarray(2, 2 + len + 16), raw.subarray(0, 2))]);
        } catch {
          s.destroy();
          return;
        }
        raw = raw.subarray(2 + len + 16);
      }
      // One whole request: answered with 200 and its CSeq (what it said is read for its state words, nothing else kept).
      for (;;) {
        const head = plain.indexOf('\r\n\r\n');
        if (head < 0) break;
        const text = plain.toString('latin1', 0, head);
        const len = Number(/\r\ncontent-length:\s*(\d+)/i.exec(text)?.[1] ?? '0');
        if (plain.length < head + 4 + len) break;
        const body = Buffer.from(plain.subarray(head + 4, head + 4 + len));
        plain = plain.subarray(head + 4 + len);
        try {
          if (body.length) heard(body);
        } catch {
          /* what the box says is read for the trace only */
        }
        const cseq = /\r\ncseq:\s*(\d+)/i.exec(text)?.[1];
        const answer = Buffer.from(`RTSP/1.0 200 OK\r\nContent-Length: 0\r\nAudio-Latency: 0\r\n${cseq ? `CSeq: ${cseq}\r\n` : ''}\r\n`, 'latin1');
        const lenB = Buffer.alloc(2);
        lenB.writeUInt16LE(answer.length, 0);
        s.write(Buffer.concat([lenB, seal(keys.out, frameNonce(sent++), answer, lenB)]));
        if (++said <= 3) trace('the box sent a message on the event channel: answered');
      }
    });
  });
}

/** What the box says while it plays (`/playback-info`), in plain words. */
export interface PlaybackInfo {
  /**
   * none: nothing plays (not yet, or not any more: only the one who asks knows which, by having seen it play);
   * playing / paused by its rate; failed: it said an error.
   */
  state: 'none' | 'playing' | 'paused' | 'failed';
  positionSec: number | null;
  durationSec: number | null;
  /** An error's code as the box said it (a number), never its text. */
  errorCode?: number;
  /** The box said its buffer is empty (or that it will not keep up) while it plays: a stall. */
  stalled?: boolean;
  /** The box's `readyToPlay`, when it said it. */
  ready?: boolean;
  /** `/playback-info`'s status when it was not 200 (tvOS 27 may answer 403 to a play it took by the queue). */
  status?: number;
  /** The state came from what the box said on the event channel (`/playback-info` said nothing plays, or failed). */
  heard?: boolean;
  /** The queue way: the place the box itself last said (seconds), and how long ago it said it. */
  said?: { positionSec: number; ageMs: number };
  /** What the box said is older than its trusted time (`heardMs`), and how old it is. */
  stale?: boolean;
  heardAgeMs?: number;
}
const num = (v: Plist | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class AirPlaySession {
  private cseq = 0;
  private readonly sessionId = crypto.randomInt(0, 2 ** 31);
  private readonly dacp = crypto.randomBytes(8).toString('hex').toUpperCase();
  private readonly remote = crypto.randomInt(0, 2 ** 31);
  /** The SETUP's session id: the queue's commands carry it as `X-Apple-Session-ID` (pyatv 2846). */
  private readonly sessionUUID = crypto.randomUUID().toUpperCase();
  /** The queue's remote control stream, as the box numbered it. */
  private streamId: number | null = null;
  /** The queued item's own id (`insertPlayQueueItem`'s `uuid`): the queue's jump names it. */
  private itemUUID: string | null = null;
  /** What the box last said on the event channel about what it plays (the queue way's own report). */
  /**
   * `at`: when the box last said anything of it (or the film was queued); `ended`: it said the item played to its end
   * (kept: a box told `actionAtItemEnd` 1 then says "paused" at the end).
   */
  private heard: { state: string | null; positionSec: number | null; durationSec: number | null; failed: boolean; ended: boolean; at: number; told: number; posAt?: number } = { state: null, positionSec: null, durationSec: null, failed: false, ended: false, at: 0, told: 0 };
  /** How long what the box said is trusted without news (queue way, `/playback-info` refused). */
  private heardMs = 30_000;
  private messageId = 1;
  /** The `playbackInfo` questions Core asked and the box has not answered yet: only their answers are read. */
  private askedIds = new Set<number>();
  /** The box's answer to the film: /play's status, or the queue's `insertPlayQueueItem`. */
  playStatus: number | null = null;
  private constructor(
    private conn: AirPlayConn,
    private extras: { close: () => void }[],
    private trace: Trace,
    readonly way: PlayWay = PLAY_WAY,
  ) {}

  /**
   * Connects, proves who we are, and starts the film at `url` from `startSec`. On any failure everything opened is
   * closed and an `AirPlayError` is thrown.
   */
  static async start(o: {
    host: string;
    port: number;
    credentials: AirPlayCredentials | null;
    url: (localAddress: string) => string;
    /** Run right before /play, with the address the box was reached from (Core's check of its own film address). */
    check?: (localAddress: string) => Promise<void>;
    startSec: number;
    stepMs: number;
    /** How often the keep-alive (POST /feedback) goes while the session lives; pyatv's is 2 s. */
    feedbackMs?: number;
    /** True once the one who asked has given up (its limit, a stop): nothing more is sent, and the start ends. */
    gone?: () => boolean;
    /** Which of pyatv's two ways (default `PLAY_WAY`). */
    way?: PlayWay;
    /** The queue way: how long what the box said on its event channel is trusted without news. */
    heardMs?: number;
    trace: Trace;
  }): Promise<AirPlaySession> {
    const way = o.way ?? PLAY_WAY;
    const conn = await AirPlayConn.connect(o.host, o.port, o.stepMs);
    const extras: { close: () => void }[] = [];
    const s = new AirPlaySession(conn, extras, o.trace, way);
    if (typeof o.heardMs === 'number') s.heardMs = o.heardMs;
    // Asked before each step: a start whose asker gave up sends nothing more (above all, no /play).
    const alive = () => {
      if (o.gone?.()) throw new AirPlayError('closed');
    };
    try {
      alive();
      const v: Verified = o.credentials ? await pinVerify(conn, o.credentials, o.stepMs, o.trace) : await transientVerify(conn, o.stepMs, o.trace);
      o.trace(`the way: ${WAY_WORDS[way]}`);
      if (way === 'v1') {
        // pyatv's AirPlay 1: no session set up: the /play right after the verify (sealed, as the HomeKit pairing needs).
        const k = controlKeys(v);
        conn.seal(k.out, k.in);
        alive();
        const url = o.url(conn.localAddress);
        if (o.check) await o.check(conn.localAddress).catch(() => {});
        alive();
        const play = await conn.request('POST', '/play', { headers: PYATV_PLAY.v1.headers(), body: plistWrite(PYATV_PLAY.v1.body(url, o.startSec, crypto.randomUUID())), limitMs: o.stepMs });
        o.trace(`/play: ${play.status}`);
        s.playStatus = play.status;
        if (play.status !== 200) throw new AirPlayError('said_no', play.status);
        return s;
      }
      const keys = controlKeys(v);
      conn.seal(keys.out, keys.in);
      o.trace(`verified (${v.how === 'pin' ? 'with the kept keys' : 'without a code'}): the connection is sealed`);
      alive();
      const timing = await timingServer();
      extras.push(timing);
      const setup = await s.rtsp('SETUP', s.uri(conn), { deviceID: SENDER.deviceID, sessionUUID: s.sessionUUID, timingPort: timing.port, timingProtocol: 'NTP', isMultiSelectAirPlay: true, groupContainsGroupLeader: false, macAddress: SENDER.deviceID, model: SENDER.model, name: SENDER.name, osBuildVersion: SENDER.osBuildVersion, osName: SENDER.osName, osVersion: SENDER.osVersion, senderSupportsRelay: false, sourceVersion: SENDER.sourceVersion, statsCollectionEnabled: false }, o.stepMs);
      alive();
      const said = s.plist(setup.body);
      const eventPort = num((said as Record<string, Plist> | null)?.eventPort);
      if (eventPort) {
        // The box opens the port a moment after its answer: a few tries (pyatv: 5).
        let ch: net.Socket | null = null;
        for (let n = 0; n < 5 && !ch; n++) {
          ch = await eventChannel(o.host, eventPort, eventKeys(v), o.stepMs, o.trace, (body) => s.hear(body)).catch(() => null);
          if (!ch) await new Promise((r) => setTimeout(r, 300));
        }
        if (ch) extras.push({ close: () => ch!.destroy() });
        o.trace(ch ? 'the event channel is open' : 'the event channel could not be opened: going on without it');
      }
      // The keep-alive pyatv sends on an AirPlay 2 session from before RECORD until it ends (best effort).
      alive();
      s.keepAlive(o.feedbackMs ?? 2000, o.stepMs, o.gone);
      if (way === 'queue') {
        // pyatv 2846 asks the box's /info first (its answer is not needed: best effort).
        await s.rtsp('GET', '/info', null, o.stepMs).catch(() => null);
        alive();
      }
      await s.rtsp('RECORD', s.uri(conn), null, o.stepMs);
      alive();
      if (way === 'queue') {
        const rc = await s.rtsp('SETUP', s.uri(conn), QUEUE_PLAY.stream(), o.stepMs);
        const streams = (s.plist(rc.body) as Record<string, Plist> | null)?.streams;
        s.streamId = Array.isArray(streams) ? num((streams[0] as Record<string, Plist> | undefined)?.streamID) : null;
        o.trace(s.streamId !== null ? 'the box gave a remote control stream' : 'the box gave no remote control stream');
        if (s.streamId === null) throw new AirPlayError('said_no', rc.status);
        alive();
        const url = o.url(conn.localAddress);
        if (o.check) await o.check(conn.localAddress).catch(() => {});
        for (const c of QUEUE_PLAY.commands(url, o.startSec)) {
          alive();
          const a = await s.command(c, o.stepMs);
          o.trace(`/command ${boxWord(c.type as Plist)}: ${a.status}`);
          if (c.type === 'insertPlayQueueItem') {
            const uuid = (c.item as Record<string, PlistOut> | undefined)?.uuid;
            s.itemUUID = typeof uuid === 'string' ? uuid : null;
            s.playStatus = a.status;
            s.heard.at = Date.now();
          }
          if (a.status >= 400) throw new AirPlayError('said_no', a.status);
        }
        return s;
      }
      const url = o.url(conn.localAddress);
      if (o.check) await o.check(conn.localAddress).catch(() => {});
      alive();
      // The keys of pyatv's AirPlay 2 /play (most are not needed, pyatv keeps them "for reference"; so do we): a box
      // that misses one it expects shows a spinner and asks for nothing.
      // pyatv's AirPlay 2 /play: its headers (with its own session id) and body, as data (`PYATV_PLAY.v2`).
      const play = await conn.request('POST', '/play', { headers: PYATV_PLAY.v2.headers(crypto.randomUUID()), body: plistWrite(PYATV_PLAY.v2.body(url, o.startSec, crypto.randomUUID())), limitMs: o.stepMs });
      o.trace(`/play: ${play.status}`);
      s.playStatus = play.status;
      if (play.status !== 200) throw new AirPlayError('said_no', play.status);
      alive();
      for (const [path, body] of [
        ['/setProperty?isInterestedInDateRange', { value: true }],
        ['/setProperty?actionAtItemEnd', { value: 0 }],
      ] as const)
        await s.rtsp('PUT', path, body, o.stepMs).catch(() => null);
      const rate = await s.rtsp('POST', '/rate?value=1.000000', null, o.stepMs);
      o.trace(`/rate 1: ${rate.status}`);
      // As pyatv does after the rate: no end time set either way.
      for (const path of ['/setProperty?forwardEndTime', '/setProperty?reverseEndTime']) await s.rtsp('PUT', path, { value: { flags: 0, value: 0, epoch: 0, timescale: 0 } }, o.stepMs).catch(() => null);
      return s;
    } catch (err) {
      s.close();
      throw err instanceof AirPlayError ? err : new AirPlayError('garbage');
    }
  }

  /** One command of the queue way, on its remote control stream (HTTP, as pyatv 2846 sends it to an Apple TV). */
  private command(c: Record<string, PlistOut>, limitMs: number, soft = false) {
    return this.conn.request('POST', '/command', {
      headers: { 'User-Agent': QUEUE_PLAY.agent, 'Content-Type': BPLIST, 'X-Apple-ProtocolVersion': '1', 'X-Apple-Session-ID': this.sessionUUID, 'X-Apple-StreamID': this.streamId ?? 1, CSeq: this.cseq++ },
      body: QUEUE_PLAY.wrap(c),
      limitMs,
      soft,
    });
  }
  /**
   * A message the box sent on the event channel: a command in `params.data` (`playbackState` with its name, and its
   * position and length when said; `notification` `itemPlayedToEnd` / `itemFailedToPlayToEnd`). Its words only, and
   * only letters, go to the trace (the first few).
   */
  private hear(body: Buffer): void {
    const outer = this.plist(body) as Record<string, Plist> | null;
    const data = outer && typeof outer === 'object' ? (outer.params as Record<string, Plist> | undefined)?.data : undefined;
    const c = Buffer.isBuffer(data) ? (this.plist(data) as Record<string, Plist> | null) : null;
    if (!c || typeof c !== 'object') return;
    const type = boxWord(c.type);
    const response = c.kind === 'response';
    const name = response ? 'response' : boxWord(c.name);
    if (this.heard.told++ < 6) this.trace(`the box said on the event channel: ${type} ${name}`);
    const h = this.heard;
    if (response) {
      // Only the answer to a `playbackInfo` question Core asked (by its id), as `/playback-info` would say it, and
      // only when it can be read (the re-check of airplay-probe, CK-H, CK-K): any other answer changes nothing, not
      // even the time of the last news.
      const id = num(c.messageID);
      if (type !== 'playbackInfo' || id === null || !this.askedIds.delete(id)) return;
      const p = c.params;
      if (!p || typeof p !== 'object' || Buffer.isBuffer(p) || Array.isArray(p) || p instanceof PlistUid) return;
      const d = p as Record<string, Plist>;
      // No length at all: nothing plays (pyatv: "duration is only available if something is playing").
      if (!('duration' in d) && !('error' in d)) {
        h.state = 'stopped';
        h.at = Date.now();
        return;
      }
      const dur = sane(seconds(d.duration));
      const pos = 'position' in d ? sane(seconds(d.position)) : null;
      if (dur === null || dur <= 0 || ('position' in d && pos === null) || (pos !== null && pos > dur + 5)) return;
      let state: string;
      if ('rate' in d) {
        const rate = num(d.rate);
        if (rate === null) return;
        state = rate === 0 ? 'paused' : 'playing';
      } else state = h.state === 'paused' ? 'paused' : 'playing';
      h.durationSec = dur;
      if (pos !== null) (h.positionSec = pos), (h.posAt = Date.now());
      h.state = state;
      h.at = Date.now();
    } else if (type === 'playbackState') {
      // Its numbers only when they make sense (no negative or absurd length or place).
      const p = (c.params && typeof c.params === 'object' && !Buffer.isBuffer(c.params) && !Array.isArray(c.params) ? c.params : {}) as Record<string, Plist>;
      const pos = sane(seconds(p.position) ?? seconds(p.currentTime) ?? seconds(p.elapsedTime));
      const dur = sane(seconds(p.duration));
      if (dur !== null && dur > 0) h.durationSec = dur;
      if (pos !== null && (h.durationSec === null || pos <= h.durationSec + 5)) (h.positionSec = pos), (h.posAt = Date.now());
      h.state = name;
      h.at = Date.now();
    } else if (type === 'notification' && name === 'itemFailedToPlayToEnd') {
      h.failed = true;
      h.at = Date.now();
    } else if (type === 'notification' && name === 'itemPlayedToEnd') {
      h.ended = true;
      h.at = Date.now();
    }
  }
  /**
   * What the box last said it plays on its event channel, fresh (within the trusted time) or null: "Test AirPlay"
   * asks it to know whether a queued test film played, whatever `/playback-info` says.
   */
  heardNow(): 'playing' | 'paused' | 'failed' | 'ended' | null {
    const h = this.heard;
    if (!h.at || Date.now() - h.at > this.heardMs) return null;
    return h.failed ? 'failed' : h.ended ? 'ended' : h.state === 'playing' || h.state === 'paused' ? h.state : null;
  }

  private feedback: ReturnType<typeof setInterval> | null = null;
  /** POST /feedback every `everyMs` while the connection lives; a missed one is nothing (pyatv: best effort). */
  private keepAlive(everyMs: number, limitMs: number, gone?: () => boolean): void {
    let out = false;
    this.feedback = setInterval(() => {
      if (this.conn.isEnded || gone?.()) return this.stopKeepAlive();
      if (out) return;
      out = true;
      this.rtsp('POST', '/feedback', null, limitMs, false)
        .catch(() => null)
        .finally(() => (out = false));
    }, everyMs);
    this.feedback.unref?.();
  }
  private stopKeepAlive(): void {
    if (this.feedback) clearInterval(this.feedback);
    this.feedback = null;
  }

  private uri(conn: AirPlayConn): string {
    return `rtsp://${conn.localAddress || [127, 0, 0, 1].join('.')}/${this.sessionId}`;
  }
  private plist(body: Buffer): Plist | null {
    if (!body.length) return null;
    try {
      return plistRead(body);
    } catch {
      return null;
    }
  }
  private async rtsp(method: string, uri: string, body: PlistOut | null, limitMs: number, traced = true) {
    const a = await this.conn.request(method, uri, {
      protocol: 'RTSP/1.0',
      headers: { CSeq: this.cseq++, 'DACP-ID': this.dacp, 'Active-Remote': this.remote, 'Client-Instance': this.dacp, 'User-Agent': AGENT, ...(body ? { 'Content-Type': BPLIST } : {}) },
      ...(body ? { body: plistWrite(body) } : {}),
      limitMs,
    });
    if (traced) this.trace(`${method} ${uri.startsWith('rtsp:') ? '(the session)' : uri.split('?')[0]}: ${a.status}`);
    if (a.status >= 400) throw new AirPlayError('said_no', a.status);
    return a;
  }

  /**
   * Where the box is: its own answer to /playback-info, read in plain words (an empty answer: nothing plays, whatever
   * the event channel said before: the check of airplay-probe, CK-A). Only a film queued by the play queue, whose box
   * refuses /playback-info (tvOS 27: 403), is read from what the box says on its event channel: the queue is asked
   * where it is at each look (`playbackInfo`, answered there); an item played to its end, or paused within 2 s of its
   * end, is over; and what it said is trusted `heardMs` without news, past which the look counts as unanswered
   * (CK-B, CK-F).
   */
  async info(limitMs: number): Promise<PlaybackInfo> {
    const a = await this.conn.request('GET', '/playback-info', { headers: { 'User-Agent': AGENT }, limitMs });
    const r = this.read(a.status === 200 ? a.body : Buffer.alloc(0));
    if (a.status === 200 || this.way !== 'queue' || this.streamId === null) {
      if (a.status !== 200) r.status = a.status;
      return r;
    }
    r.status = a.status;
    const id = this.messageId++;
    this.askedIds.add(id);
    if (this.askedIds.size > 50) this.askedIds.delete(this.askedIds.values().next().value!);
    await this.command({ type: 'playbackInfo', kind: 'request', messageID: id }, limitMs).catch(() => null);
    const h = this.heard;
    // Old news is still said, marked `stale`: whether the film is still followed is the play's choice (the relay).
    const age = h.at ? Date.now() - h.at : Infinity;
    const stale = age > this.heardMs ? { stale: true, heardAgeMs: Number.isFinite(age) ? age : 0 } : {};
    const atEnd = h.durationSec !== null && h.positionSec !== null && h.positionSec >= h.durationSec - 2;
    if (h.failed) return { ...r, state: 'failed', positionSec: null, durationSec: null, heard: true };
    if (h.ended || (h.state === 'paused' && atEnd)) return { ...r, state: 'none', positionSec: null, durationSec: null, heard: true };
    // The place as the box itself last said it, and how long ago (the self-test judges a jump or a play by the box's own
    // words, never by Core's guess of where it should be by now).
    const said = h.positionSec !== null && h.posAt ? { said: { positionSec: h.positionSec, ageMs: Math.max(0, Date.now() - h.posAt) } } : {};
    // While it plays, its place moves with the time since it was said (never past the length).
    if (h.state === 'playing') return { ...r, state: 'playing', positionSec: h.positionSec === null ? null : Math.min(h.durationSec ?? Infinity, h.positionSec + (Number.isFinite(age) ? age / 1000 : 0)), durationSec: h.durationSec, heard: true, ...said, ...stale };
    if (h.state === 'paused') return { ...r, state: 'paused', positionSec: h.positionSec, durationSec: h.durationSec, heard: true, ...said, ...stale };
    return { ...r, heard: true, ...stale };
  }
  private read(body: Buffer): PlaybackInfo {
    const p = (this.plist(body) ?? {}) as Record<string, Plist>;
    const ready = typeof p.readyToPlay === 'boolean' ? { ready: p.readyToPlay } : {};
    const err = p.error as Record<string, Plist> | undefined;
    if (err && typeof err === 'object') return { state: 'failed', positionSec: null, durationSec: null, ...ready, ...(num(err.code) !== null ? { errorCode: num(err.code)! } : {}) };
    const duration = num(p.duration);
    const position = num(p.position);
    const rate = num(p.rate);
    // pyatv: "duration is only available if something is playing".
    if (duration === null) return { state: 'none', positionSec: null, durationSec: null, ...ready };
    // The box's own words for a stall: its buffer is empty, or it does not expect to keep up.
    const stalled = p.playbackBufferEmpty === true || p.playbackLikelyToKeepUp === false;
    return { state: rate === 0 ? 'paused' : 'playing', positionSec: position, durationSec: duration, ...ready, ...(stalled ? { stalled: true } : {}) };
  }
  /**
   * A jump to a place of the film (seconds), as pyatv's `set_position` (POST /scrub). A film queued by the queue way
   * jumps by the queue's own `seek` command (`QUEUE_PLAY.seek`): its box took `/scrub` and did not move (the owner's
   * test of Nov 19). Only a box that refuses that command (4xx or 5xx) is asked by `/scrub` after it.
   */
  async scrub(sec: number, limitMs: number, soft = false): Promise<number> {
    if (this.way === 'queue' && this.streamId !== null && this.itemUUID) {
      const a = await this.command(QUEUE_PLAY.seek(this.itemUUID, sec, this.messageId++), limitMs, soft);
      this.trace(`a jump by the queue's own command: ${a.status}`);
      if (a.status < 400) return a.status;
    }
    return (await this.conn.request('POST', `/scrub?position=${Math.round(sec)}`, { headers: { 'User-Agent': AGENT }, limitMs, soft })).status;
  }
  /** Pause (0) or play (1); the box's status (a refusal is 4xx or 5xx). */
  async rate(value: 0 | 1, limitMs: number, soft = false): Promise<number> {
    // A film queued by the queue way is paused and played by its command (as macOS does).
    if (this.way === 'queue' && this.streamId !== null) return (await this.command({ type: 'setRate', rate: new PlistReal(value) }, limitMs, soft)).status;
    return (await this.conn.request('POST', `/rate?value=${value}.000000`, { headers: { 'User-Agent': AGENT }, limitMs, soft })).status;
  }
  /**
   * Stops the film (POST /stop) and closes everything; never throws. A queued film too: neither pyatv pull request
   * defines a command that stops or removes a queued item (2846's tester: "stop only pauses; the TV stays on the AirPlay
   * player until the client disconnects"), and closing the connection ends the play (2941). A jump on a queued film is
   * the queue's own `seek` (see `scrub`).
   */
  async stop(limitMs: number): Promise<void> {
    await this.conn.request('POST', '/stop', { headers: { 'User-Agent': AGENT }, limitMs }).catch(() => null);
    this.close();
  }
  get ended(): boolean {
    return this.conn.isEnded;
  }
  close(): void {
    this.stopKeepAlive();
    this.conn.close();
    for (const e of this.extras) {
      try {
        e.close();
      } catch {
        /* already closed */
      }
    }
  }
}
