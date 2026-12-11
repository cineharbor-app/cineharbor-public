// A stand-in Google Cast device on the loopback, for tests: TLS with a self-signed certificate (as real devices have),
// CastV2 frames, and the four namespaces a sender uses with the Default Media Receiver (connection, heartbeat,
// receiver, media). Written apart from Core's code, from the public description of CastV2 (Chromium's cast_channel,
// Google's Cast media messages): its own protobuf reading and writing. It can fetch the film's address it is given,
// as a real device does, to show what Core's relay answers.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export interface CastScript {
  /** The answer to LAUNCH: the app started, an error, or nothing at all. */
  launch: 'ok' | 'fail' | 'silent';
  /** The answer to LOAD: taken, or LOAD_FAILED. */
  load: 'ok' | 'fail';
  /** What it does after it took the film: plays for `playsFor` status questions then finishes; never plays; says an error. */
  after: 'play' | 'never' | 'error';
  playsFor: number;
  /** The film's length it says (seconds). */
  duration: number;
  /** Statuses of an older media session it sends just before its answer to LOAD, and right after it (a TV whose player
   * already ran another film). */
  beforeLoad?: Record<string, unknown>[];
  afterLoadNow?: Record<string, unknown>[];
  /** Messages of its player it sends on its own after the film was taken (a MEDIA_STATUS, an ERROR…), in order. */
  say?: Record<string, unknown>[];
  /** It stops answering anything after the film was taken (its heartbeat too). */
  silentAfterLoad: boolean;
  /** It closes the connection after the film was taken. */
  dropAfterLoad: boolean;
  /** It fetches the film's address (and the subtitles' track), as a device does. */
  fetch: boolean;
}

export interface Loaded {
  contentId: string;
  contentType: string;
  streamType: string;
  currentTime: number;
  tracks: { trackContentId?: string; trackContentType?: string; language?: string; type?: string; subtype?: string }[];
  activeTrackIds: number[];
  /** Whether it was to start playing at once (false: loaded paused). */
  autoplay: boolean;
  hlsSegmentFormat?: string;
  hlsVideoSegmentFormat?: string;
}

// --- its own protobuf -------------------------------------------------------------------------------------------
function vint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}
function write(m: { source: string; destination: string; namespace: string; payload: string }): Buffer {
  const parts: number[] = [0x08, 0x00];
  for (const [field, s] of [
    [2, m.source],
    [3, m.destination],
    [4, m.namespace],
  ] as const) {
    const b = Buffer.from(s);
    parts.push((field << 3) | 2, ...vint(b.length), ...b);
  }
  parts.push(0x28, 0x00);
  const p = Buffer.from(m.payload);
  parts.push(0x32, ...vint(p.length), ...p);
  const body = Buffer.from(parts);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}
function read(b: Buffer): { source: string; destination: string; namespace: string; payload: string } {
  const f: Record<number, string> = {};
  let i = 0;
  const v = () => {
    let n = 0;
    let mul = 1;
    for (;;) {
      const x = b[i++];
      n += (x & 0x7f) * mul;
      mul *= 128;
      if (!(x & 0x80)) return n;
    }
  };
  while (i < b.length) {
    const tag = v();
    if ((tag & 7) === 0) v();
    else {
      const len = v();
      f[tag >> 3] = b.subarray(i, i + len).toString();
      i += len;
    }
  }
  return { source: f[2], destination: f[3], namespace: f[4], payload: f[6] };
}

/** A self-signed certificate for this run (as a real device's: no one vouches for it), made by openssl. */
function certificate(): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-standin-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=made-up-cast-device'], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: fs.readFileSync(path.join(dir, 'c.pem'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
let made: { key: string; cert: string } | null = null;

const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};

export class StandInCast {
  script: CastScript;
  port = 0;
  loads: Loaded[] = [];
  /** Tracks turned on by EDIT_TRACKS_INFO, and volumes set (SET_VOLUME), in order. */
  edits: number[][] = [];
  volumes: { level?: number; muted?: boolean }[] = [];
  /** It turns the tracks asked on but never answers EDIT_TRACKS_INFO (a TV that is slow or silent). */
  silentEdits = false;
  /** The tracks it shows now, as its statuses say them. */
  activeTracks: number[] = [];
  /** Its volume as it says it, and the number of its current film (each LOAD makes a new one). */
  volume: { level: number; muted: boolean; controlType?: string } = { level: 0.5, muted: false };
  mediaId = 6;
  /** Paused by its own remote: it says PAUSED, its position still. */
  paused = false;
  /**
   * Its player left in the background by its remote's Home (the owner's Streamer, Nov 19): it says BUFFERING to every
   * question, its position moving on (the sound goes on), and fetches nothing.
   */
  background = false;
  /** What it answers to the receiver's GET_STATUS beside our application (isActiveInput, isStandBy…). */
  receiver: Record<string, unknown> = {};
  receiverAsked = 0;
  /** The film's controls it was sent (PAUSE, PLAY, SEEK with its place). */
  controls: { type: string; currentTime?: number }[] = [];
  stops = 0;
  pings = 0;
  launches = 0;
  connects: string[] = [];
  /** What its fetches of the film's address (and track) got: status and the CORS header. */
  fetched: { url: string; status: number; cors: string | null; body?: string }[] = [];
  private server: tls.Server | null = null;
  private sockets = new Set<tls.TLSSocket>();
  constructor(script: Partial<CastScript> = {}) {
    this.script = { launch: 'ok', load: 'ok', after: 'play', playsFor: 3, duration: 7200, silentAfterLoad: false, dropAfterLoad: false, fetch: false, ...script };
  }
  async start(): Promise<void> {
    made ??= certificate();
    this.server = tls.createServer({ key: made.key, cert: made.cert }, (s) => this.serve(s));
    await new Promise<void>((r) => this.server!.listen(0, [127, 0, 0, 1].join('.'), r));
    this.port = (this.server.address() as { port: number }).port;
  }
  /** Something the TV says on its own, to every sender connected (its remote's Back or Home, another film…). */
  push(ns: 'receiver' | 'media' | 'connection', payload: Record<string, unknown>): void {
    const source = ns === 'receiver' ? 'receiver-0' : 'web-5';
    for (const s of this.sockets) if (!s.destroyed) s.write(write({ source, destination: '*', namespace: NS[ns], payload: JSON.stringify({ requestId: 0, ...payload }) }));
  }
  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private serve(s: tls.TLSSocket): void {
    this.sockets.add(s);
    s.on('close', () => this.sockets.delete(s));
    s.on('error', () => {});
    let buf = Buffer.alloc(0);
    let silent = false;
    let media: { state: string; idleReason?: string; time: number; polls: number; loaded: Loaded } | null = null;
    const send = (ns: string, source: string, destination: string, o: unknown) => !s.destroyed && s.write(write({ source, destination, namespace: ns, payload: JSON.stringify(o) }));
    const status = (requestId: number) => ({
      type: 'MEDIA_STATUS',
      requestId,
      status: media ? [{ mediaSessionId: this.mediaId, playerState: media.state, ...(media.idleReason ? { idleReason: media.idleReason } : {}), currentTime: media.time, media: { duration: this.script.duration }, activeTrackIds: this.activeTracks }] : [],
    });
    s.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const m = read(buf.subarray(4, 4 + buf.readUInt32BE(0)));
        buf = buf.subarray(4 + buf.readUInt32BE(0));
        if (silent) continue;
        const p = JSON.parse(m.payload) as Record<string, unknown> & { type: string; requestId?: number };
        if (m.namespace === NS.connection) this.connects.push(`${p.type} ${m.destination}`);
        else if (m.namespace === NS.heartbeat && p.type === 'PING') {
          this.pings++;
          send(NS.heartbeat, m.destination, m.source, { type: 'PONG' });
        } else if (m.namespace === NS.receiver && p.type === 'LAUNCH') {
          this.launches++;
          if (this.script.launch === 'silent') continue;
          if (this.script.launch === 'fail') send(NS.receiver, 'receiver-0', m.source, { type: 'LAUNCH_ERROR', requestId: p.requestId, reason: 'NOT_FOUND' });
          else send(NS.receiver, 'receiver-0', m.source, { type: 'RECEIVER_STATUS', requestId: p.requestId, status: { applications: [{ appId: p.appId, displayName: 'Default Media Receiver', sessionId: 'made-up-session', transportId: 'web-5' }], volume: this.volume } });
        } else if (m.namespace === NS.media && p.type === 'LOAD') {
          const md = p.media as { contentId: string; contentType: string; streamType: string; tracks?: Loaded['tracks']; hlsSegmentFormat?: string; hlsVideoSegmentFormat?: string };
          const loaded: Loaded = { contentId: md.contentId, contentType: md.contentType, streamType: md.streamType, currentTime: Number(p.currentTime ?? 0), tracks: md.tracks ?? [], activeTrackIds: (p.activeTrackIds as number[]) ?? [], autoplay: p.autoplay !== false, ...(md.hlsSegmentFormat ? { hlsSegmentFormat: md.hlsSegmentFormat } : {}), ...(md.hlsVideoSegmentFormat ? { hlsVideoSegmentFormat: md.hlsVideoSegmentFormat } : {}) };
          this.loads.push(loaded);
          if (this.script.load === 'fail') {
            send(NS.media, 'web-5', m.source, { type: 'LOAD_FAILED', requestId: p.requestId });
            continue;
          }
          this.mediaId++;
          this.activeTracks = loaded.activeTrackIds;
          if (this.script.fetch) void this.fetchAll(loaded);
          media = { state: this.script.after === 'play' ? 'BUFFERING' : 'IDLE', time: loaded.currentTime, polls: 0, loaded };
          if (this.script.after === 'error') Object.assign(media, { state: 'IDLE', idleReason: 'ERROR' });
          if (this.script.after === 'never') media = null;
          for (const x of this.script.beforeLoad ?? []) send(NS.media, 'web-5', '*', { requestId: 0, ...x });
          send(NS.media, 'web-5', m.source, status(Number(p.requestId)));
          for (const x of this.script.afterLoadNow ?? []) send(NS.media, 'web-5', '*', { requestId: 0, ...x });
          for (const [i, x] of (this.script.say ?? []).entries()) setTimeout(() => send(NS.media, 'web-5', '*', { requestId: 0, ...x }), 20 * (i + 1));
          if (this.script.dropAfterLoad) setTimeout(() => s.destroy(), 30);
          if (this.script.silentAfterLoad) silent = true;
        } else if (m.namespace === NS.media && p.type === 'EDIT_TRACKS_INFO') {
          this.edits.push((p.activeTrackIds as number[]) ?? []);
          this.activeTracks = (p.activeTrackIds as number[]) ?? [];
          if (!this.silentEdits) send(NS.media, 'web-5', m.source, status(Number(p.requestId)));
        } else if (m.namespace === NS.receiver && p.type === 'SET_VOLUME') {
          const v = p.volume as { level?: number; muted?: boolean };
          this.volumes.push(v);
          Object.assign(this.volume, v);
          send(NS.receiver, 'receiver-0', m.source, { type: 'RECEIVER_STATUS', requestId: p.requestId, status: { applications: [{ appId: 'CC1AD845', transportId: 'web-5' }], volume: this.volume } });
        } else if (m.namespace === NS.receiver && p.type === 'GET_STATUS') {
          this.receiverAsked++;
          send(NS.receiver, 'receiver-0', m.source, { type: 'RECEIVER_STATUS', requestId: p.requestId, status: { applications: [{ appId: 'CC1AD845', transportId: 'web-5' }], volume: this.volume, ...this.receiver } });
        } else if (m.namespace === NS.media && p.type === 'GET_STATUS') {
          if (media && media.state !== 'IDLE' && this.paused) media.state = 'PAUSED';
          else if (media && media.state !== 'IDLE' && this.background) {
            media.state = 'BUFFERING';
            media.time += 2;
          } else if (media && media.state !== 'IDLE') {
            media.polls++;
            media.state = media.polls > this.script.playsFor ? 'IDLE' : 'PLAYING';
            if (media.state === 'IDLE') media.idleReason = 'FINISHED';
            else media.time += 2;
          }
          send(NS.media, 'web-5', m.source, status(Number(p.requestId)));
        } else if (m.namespace === NS.media && (p.type === 'PAUSE' || p.type === 'PLAY' || p.type === 'SEEK')) {
          this.controls.push({ type: p.type, ...(p.type === 'SEEK' ? { currentTime: Number(p.currentTime) } : {}) });
          if (media && p.type === 'SEEK') media.time = Number(p.currentTime);
          // Paused by a PAUSE it was sent, it stays where it is (as a device does) until PLAY.
          if (media && media.state !== 'IDLE' && p.type === 'PAUSE') {
            media.state = 'PAUSED';
            this.paused = true;
          }
          if (media && media.state !== 'IDLE' && p.type === 'PLAY') {
            media.state = 'PLAYING';
            this.paused = false;
          }
          send(NS.media, 'web-5', m.source, status(Number(p.requestId)));
        } else if (m.namespace === NS.media && p.type === 'STOP') {
          this.stops++;
          if (media) Object.assign(media, { state: 'IDLE', idleReason: 'CANCELLED' });
          send(NS.media, 'web-5', m.source, status(Number(p.requestId)));
        }
      }
    });
  }

  private async fetchAll(l: Loaded): Promise<void> {
    for (const url of [l.contentId, ...l.tracks.map((t) => t.trackContentId).filter((x): x is string => !!x)]) {
      await new Promise<void>((done) => {
        const req = http.get(url, { headers: { Origin: 'https://www.gstatic.com', Range: 'bytes=0-' } }, (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c) => parts.push(c));
          res.on('end', () => {
            this.fetched.push({ url, status: res.statusCode ?? 0, cors: (res.headers['access-control-allow-origin'] as string) ?? null, body: Buffer.concat(parts).toString('utf8').slice(0, 2000) });
            done();
          });
        });
        req.on('error', () => (this.fetched.push({ url, status: 0, cors: null }), done()));
      });
    }
  }
}
