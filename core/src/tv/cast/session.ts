/**
 * Google Cast, one session with a device (CastV2; docs/STATE-MACHINES.md "Google Cast video"): TLS to its Cast port
 * (8009), the virtual connection, the heartbeat, the Default Media Receiver launched (app CC1AD845, Google's own
 * player on every Cast device), the film loaded with its address on Core, and its status read, stopped, closed.
 *
 * The device's certificate is its own, signed by no one Core knows (every Cast device's is); it is taken for this LAN
 * socket only (`rejectUnauthorized: false` here and nowhere else). Nothing secret travels on it: the film's address is
 * a one-time handle on Core, never Plex's token. Every question has its limit; a device silent past `quietMs` (its
 * PONGs included) ends the session. Traces are fixed words and numbers, never an address.
 */
import tls from 'node:tls';
import { decodeCastMessage, encodeCastMessage, FrameReader, frame } from './proto.ts';

export const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};
/** Google's Default Media Receiver. */
export const DEFAULT_RECEIVER = 'CC1AD845';
const SENDER = 'sender-0';
const RECEIVER = 'receiver-0';

export type CastFail = 'device_no_answer' | 'closed' | 'launch_failed' | 'load_failed' | 'garbage';
export class CastError extends Error {
  code: CastFail;
  constructor(code: CastFail) {
    super(code);
    this.code = code;
  }
}

export interface CastLoad {
  url: string;
  contentType: string;
  /** Where the device starts (seconds of what it is given). */
  startSec: number;
  durationSec?: number | null;
  /** Plex's HLS (its pieces are MPEG-TS). */
  hls?: boolean;
  /** The Hebrew subtitles' WebVTT address, turned on with the film (one track; `tracks` says more). */
  track?: string;
  /** The film's subtitle tracks (WebVTT addresses), numbered from 1 in this order, and those turned on. */
  tracks?: { url: string; language: string; name: string }[];
  active?: number[];
  /** False: loaded paused (a paused film whose sound changes stays paused). */
  autoplay?: boolean;
}

/** The LOAD's media and its tracks turned on, for a first load and a load again (another sound). */
function loadMessage(load: CastLoad): { media: Record<string, unknown>; active: number[] } {
  const tracks = load.tracks ?? (load.track ? [{ url: load.track, language: 'he', name: 'עברית' }] : []);
  const active = load.tracks ? (load.active ?? []) : load.track ? [1] : [];
  const media: Record<string, unknown> = {
    contentId: load.url,
    contentUrl: load.url,
    contentType: load.contentType,
    streamType: 'BUFFERED',
    ...(load.hls ? { hlsSegmentFormat: 'ts', hlsVideoSegmentFormat: 'mpeg2_ts' } : {}),
    ...(load.durationSec ? { duration: load.durationSec } : {}),
    ...(tracks.length ? { tracks: tracks.map((t, i) => ({ trackId: i + 1, type: 'TEXT', subtype: 'SUBTITLES', trackContentId: t.url, trackContentType: 'text/vtt', language: t.language, name: t.name })) } : {}),
  };
  return { media, active };
}
/** The names of a message's fields besides its type, its number and those already said (plain names only; at most 12). */
function fieldNames(o: object, said: string[] = []): string {
  return Object.keys(o)
    .filter((k) => !['type', 'requestId', ...said].includes(k) && /^[A-Za-z]{1,30}$/.test(k))
    .slice(0, 12)
    .join(', ');
}
/** A detailed error code, said at the top of the message or inside its custom data. */
function errorCode(m: object): number | null {
  const o = m as { detailedErrorCode?: unknown; customData?: unknown };
  const c = o.detailedErrorCode ?? (o.customData && typeof o.customData === 'object' ? (o.customData as { detailedErrorCode?: unknown }).detailedErrorCode : undefined);
  return typeof c === 'number' && Number.isInteger(c) ? c : null;
}
export interface CastInfo {
  state: 'playing' | 'paused' | 'buffering' | 'idle' | 'none';
  /** `idle` only: FINISHED, CANCELLED, INTERRUPTED or ERROR, as the device said it. */
  idleReason?: string;
  positionSec: number | null;
  durationSec: number | null;
}

type Payload = Record<string, unknown> & { type?: string; requestId?: number };
interface Waiter {
  match: (ns: string, p: Payload) => boolean;
  done: (p: Payload) => void;
}

export class CastSession {
  ended = false;
  private reader = new FrameReader(64 * 1024);
  private waiters = new Set<Waiter>();
  private nextId = 1;
  private heard = Date.now();
  private beat: ReturnType<typeof setInterval> | null = null;
  private transport: string | null = null;
  private mediaSession: number | null = null;

  private sock: tls.TLSSocket;
  private o: { pingMs: number; quietMs: number };
  /** The play's trace: what the device's player says on its own goes there, in fixed words and numbers. */
  private say: (line: string) => void = () => {};
  private lastSaid = '';
  /**
   * Why the TV ended this play on its own, as soon as it said so (the owner's stop with the TV's remote went unseen for
   * minutes, 0.9.280): its player closed (the remote's Back or Home), the film stopped, ended or failed there, another
   * film took its player. The play that follows the session ends on it at once; null: nothing said.
   */
  endedBy: 'app_closed' | 'stopped_on_tv' | 'finished' | 'interrupted' | 'other_media' | 'error' | null = null;
  /** The TV's volume as it last said it (0 to 1), null until it said it. */
  volume: { level: number; muted: boolean; fixed?: boolean } | null = null;
  /** A load again is under way (another sound): the TV's word on the film it replaces ends nothing. */
  private reloading = false;
  /** The subtitle tracks the TV says it shows (numbers in the LOAD), each time a status of this film says them. */
  tracksOn: { seq: number; ids: number[] } = { seq: 0, ids: [] };
  /**
   * Where the TV says it is, each time it says it (`seq` counts the statuses that said any of it): on our input or
   * not, in standby or not, our player on its home screen or not. A word the TV does not send stays as it was (a
   * missing word is not "no"). The play decides what these readings mean (`CastVideo`'s rules for leaving the film).
   */
  screen: { seq: number; input: boolean | null; standby: boolean | null; idle: boolean | null } = { seq: 0, input: null, standby: null, idle: null };
  /** Told each state the device's player says (PLAYING, BUFFERING…) with its position, as it comes. */
  onStatus: ((state: string, positionSec: number | null) => void) | null = null;
  private said = 0;
  private lastScreen = '';
  private constructor(sock: tls.TLSSocket, o: { pingMs: number; quietMs: number }) {
    this.sock = sock;
    this.o = o;
    sock.on('data', (c: Buffer) => {
      let msgs: Buffer[];
      try {
        msgs = this.reader.push(c);
      } catch {
        return this.close();
      }
      for (const m of msgs) this.take(m);
    });
    const end = () => this.close();
    sock.on('close', end);
    sock.on('error', end);
    // Core's own PING every few seconds, and the device's silence past the limit ends it (rule 7).
    this.beat = setInterval(() => {
      if (Date.now() - this.heard > this.o.quietMs) return this.close();
      this.send(NS.heartbeat, RECEIVER, { type: 'PING' });
    }, this.o.pingMs);
    this.beat.unref?.();
  }

  /** Connects, launches the Default Media Receiver, and loads the film. Throws a `CastError`; leaves nothing open then. */
  /**
   * `load`: the film, or a function of the address this Mac was reached on by the device (the film's address on Core is
   * built from it). `step`: told when the session moves on (for the saved phase).
   */
  static async start(o: { host: string; port: number; load: CastLoad | ((here: string) => CastLoad); stepMs: number; trace: (line: string) => void; step?: (phase: 'launching' | 'loading') => void; pingMs?: number; quietMs?: number }): Promise<CastSession> {
    const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
      // The device's own certificate, signed by no one: taken for this socket at home only.
      const s = tls.connect({ host: o.host, port: o.port, rejectUnauthorized: false });
      const timer = setTimeout(() => (s.destroy(), reject(new CastError('device_no_answer'))), o.stepMs);
      s.once('secureConnect', () => (clearTimeout(timer), resolve(s)));
      s.once('error', () => (clearTimeout(timer), s.destroy(), reject(new CastError('device_no_answer'))));
    });
    const session = new CastSession(sock, { pingMs: o.pingMs ?? 5000, quietMs: o.quietMs ?? 20_000 });
    session.say = o.trace;
    try {
      o.trace('connected to the device');
      o.step?.('launching');
      session.send(NS.connection, RECEIVER, { type: 'CONNECT' });
      const status = await session.ask(NS.receiver, RECEIVER, { type: 'LAUNCH', appId: DEFAULT_RECEIVER }, o.stepMs, (ns, p) => ns === NS.receiver && (p.type === 'LAUNCH_ERROR' || (p.type === 'RECEIVER_STATUS' && !!appOf(p))));
      if (status.type === 'LAUNCH_ERROR') throw new CastError('launch_failed');
      const app = appOf(status)!;
      session.transport = app.transportId;
      o.trace("the device's media player launched");
      o.step?.('loading');
      const load = typeof o.load === 'function' ? o.load((sock.localAddress ?? '').replace(/^::ffff:/, '')) : o.load;
      session.send(NS.connection, app.transportId, { type: 'CONNECT' });
      const { media, active } = loadMessage(load);
      const loaded = await session.ask(NS.media, app.transportId, { type: 'LOAD', media, currentTime: load.startSec, autoplay: true, ...(active.length ? { activeTrackIds: active } : {}) }, o.stepMs, (ns, p) => ns === NS.media && ['MEDIA_STATUS', 'LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST'].includes(p.type ?? ''), true);
      if (loaded.type !== 'MEDIA_STATUS') throw new CastError('load_failed');
      session.mediaSession = mediaSessionOf(loaded);
      o.trace(`the device took the film${active.length && (load.tracks ?? [{ language: 'he' }])[active[0] - 1]?.language === 'he' ? ', with the Hebrew subtitles on' : active.length ? ', with subtitles on' : ''}`);
      return session;
    } catch (err) {
      session.close();
      throw err instanceof CastError ? err : new CastError('garbage');
    }
  }

  /**
   * The device's own sound set with no film and no app (the self-test, after a restart cut its run while the sound was
   * off): a connection of its own to the receiver, SET_VOLUME, closed. Whether the device took it.
   */
  static async volumeOnce(o: { host: string; port: number; muted: boolean; stepMs: number }): Promise<boolean> {
    const sock = await new Promise<tls.TLSSocket | null>((resolve) => {
      // The device's own certificate, signed by no one: taken for this socket at home only (as `start`).
      const s = tls.connect({ host: o.host, port: o.port, rejectUnauthorized: false });
      const timer = setTimeout(() => (s.destroy(), resolve(null)), o.stepMs);
      s.once('secureConnect', () => (clearTimeout(timer), resolve(s)));
      s.once('error', () => (clearTimeout(timer), s.destroy(), resolve(null)));
    });
    if (!sock) return false;
    const session = new CastSession(sock, { pingMs: 5000, quietMs: 20_000 });
    try {
      session.send(NS.connection, RECEIVER, { type: 'CONNECT' });
      const v = await session.volumeAsk(o.muted, o.stepMs);
      return !!v && v.muted === o.muted;
    } finally {
      session.close();
    }
  }

  /**
   * The device's status of the film; null when it did not answer within the limit. Only its answer to this very
   * question (its own number): a status the TV broadcasts meanwhile is heard by `hear`, by the same rules for an end.
   */
  async info(stepMs: number): Promise<CastInfo | null> {
    if (this.ended || !this.transport) return null;
    const p = await this.ask(NS.media, this.transport, { type: 'GET_STATUS', ...(this.mediaSession !== null ? { mediaSessionId: this.mediaSession } : {}) }, stepMs, (ns, x) => ns === NS.media && x.type === 'MEDIA_STATUS' && !this.older(x), true).catch(() => null);
    if (!p) return null;
    const st = (Array.isArray(p.status) ? p.status : [])[0] as { mediaSessionId?: number; playerState?: string; idleReason?: string; currentTime?: number; media?: { duration?: number } } | undefined;
    if (!st) return { state: 'none', positionSec: null, durationSec: null };
    if (typeof st.mediaSessionId === 'number' && (this.mediaSession === null || st.mediaSessionId > this.mediaSession)) this.mediaSession = st.mediaSessionId;
    const state = ({ PLAYING: 'playing', PAUSED: 'paused', BUFFERING: 'buffering', IDLE: 'idle' } as const)[st.playerState ?? ''] ?? 'none';
    const pos = typeof st.currentTime === 'number' && Number.isFinite(st.currentTime) ? st.currentTime : null;
    const dur = typeof st.media?.duration === 'number' && st.media.duration > 0 ? st.media.duration : null;
    return { state, ...(state === 'idle' && typeof st.idleReason === 'string' && /^[A-Z_]{1,20}$/.test(st.idleReason) ? { idleReason: st.idleReason } : {}), positionSec: pos, durationSec: dur };
  }

  /** Turns these subtitle tracks on (by their numbers in the LOAD; none: off), as the receiver's EDIT_TRACKS_INFO. */
  async editTracks(active: number[], stepMs: number): Promise<boolean> {
    if (this.ended || !this.transport || this.mediaSession === null) return false;
    const p = await this.ask(NS.media, this.transport, { type: 'EDIT_TRACKS_INFO', mediaSessionId: this.mediaSession, activeTrackIds: active }, stepMs, (ns, x) => ns === NS.media && x.type === 'MEDIA_STATUS', true).catch(() => null);
    return !!p;
  }
  /**
   * Loads the film again on the same player (another sound: Plex's conversion begun again), from `load.startSec`. The
   * film it replaces ends nothing meanwhile; the new film's own session is this play's from its answer on.
   */
  async reload(load: CastLoad, stepMs: number): Promise<boolean> {
    // An end the TV said before the LOAD goes out is this play's end: nothing is loaded over it.
    if (this.ended || !this.transport || this.endedBy) return false;
    this.reloading = true;
    try {
      const { media, active } = loadMessage(load);
      const p = await this.ask(NS.media, this.transport, { type: 'LOAD', media, currentTime: load.startSec, autoplay: load.autoplay !== false, ...(active.length ? { activeTrackIds: active } : {}) }, stepMs, (ns, x) => ns === NS.media && ['MEDIA_STATUS', 'LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST'].includes(x.type ?? ''), true).catch(() => null);
      if (!p || p.type !== 'MEDIA_STATUS') return false;
      const id = mediaSessionOf(p);
      if (id !== null) this.mediaSession = id;
      return true;
    } finally {
      this.reloading = false;
    }
  }
  /** The TV's volume (0 to 1) or its mute, as the receiver's SET_VOLUME. */
  async setVolume(v: { level?: number; muted?: boolean }, stepMs: number): Promise<boolean> {
    if (this.ended) return false;
    const p = await this.ask(NS.receiver, RECEIVER, { type: 'SET_VOLUME', volume: v }, stepMs, (ns, x) => ns === NS.receiver && x.type === 'RECEIVER_STATUS', true).catch(() => null);
    return !!p;
  }
  /** Asks the TV where it is (the receiver's status: our player, its input, standby); what it says is read by `take`. */
  async askReceiver(stepMs: number): Promise<boolean> {
    if (this.ended) return false;
    const p = await this.ask(NS.receiver, RECEIVER, { type: 'GET_STATUS' }, stepMs, (ns, x) => ns === NS.receiver && x.type === 'RECEIVER_STATUS', true).catch(() => null);
    return !!p;
  }

  /** The film's own controls (the Default Media Receiver's): the same question, one word each. */
  async control(what: 'PAUSE' | 'PLAY' | 'STOP' | 'SEEK', stepMs: number, seekSec?: number): Promise<boolean> {
    if (this.ended || !this.transport || this.mediaSession === null) return false;
    const p = await this.ask(NS.media, this.transport, { type: what, mediaSessionId: this.mediaSession, ...(what === 'SEEK' ? { currentTime: Math.max(0, seekSec ?? 0) } : {}) }, stepMs, (ns, x) => ns === NS.media && x.type === 'MEDIA_STATUS').catch(() => null);
    return !!p;
  }
  /**
   * The device's own sound (the receiver's volume, not the film's): read (`muted` null), or muted / unmuted (the
   * self-test turns it off for its short play and back after). Null: no answer.
   */
  async volumeAsk(muted: boolean | null, stepMs: number): Promise<{ level: number; muted: boolean } | null> {
    if (this.ended) return null;
    const p = await this.ask(NS.receiver, RECEIVER, muted === null ? { type: 'GET_STATUS' } : { type: 'SET_VOLUME', volume: { muted } }, stepMs, (ns, x) => ns === NS.receiver && x.type === 'RECEIVER_STATUS').catch(() => null);
    const v = (p?.status as { volume?: { level?: unknown; muted?: unknown } } | undefined)?.volume;
    return v && typeof v.level === 'number' ? { level: v.level, muted: v.muted === true } : null;
  }
  stop(stepMs: number): Promise<boolean> {
    return this.control('STOP', stepMs);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.beat) clearInterval(this.beat);
    try {
      if (this.transport) this.send(NS.connection, this.transport, { type: 'CLOSE' });
    } catch {
      /* closing anyway */
    }
    this.sock.destroy();
    for (const w of this.waiters) w.done({ type: '__closed' });
    this.waiters.clear();
  }

  private send(ns: string, destination: string, payload: Payload): void {
    if (this.ended || this.sock.destroyed) return;
    this.sock.write(frame(encodeCastMessage({ source: SENDER, destination, namespace: ns, payload: JSON.stringify(payload) })));
  }
  /** A question with its own number, and the first answer that fits it (with that number when the device gives one). */
  /** `strict`: only an answer with this question's own number (the LOAD: a TV whose player ran another film broadcasts
   * that one's statuses meanwhile, number 0, which must never be taken for the new film's answer). */
  private ask(ns: string, destination: string, payload: Payload, limitMs: number, fits: (ns: string, p: Payload) => boolean, strict = false): Promise<Payload> {
    if (this.ended) return Promise.reject(new CastError('closed'));
    const requestId = this.nextId++;
    return new Promise<Payload>((resolve, reject) => {
      const w: Waiter = {
        match: (n, p) => fits(n, p) && (strict ? p.requestId === requestId : typeof p.requestId !== 'number' || p.requestId === 0 || p.requestId === requestId),
        done: (p) => {
          clearTimeout(timer);
          this.waiters.delete(w);
          if (p.type === '__closed') reject(new CastError('closed'));
          else resolve(p);
        },
      };
      const timer = setTimeout(() => (this.waiters.delete(w), reject(new CastError('device_no_answer'))), limitMs);
      this.waiters.add(w);
      this.send(ns, destination, { ...payload, requestId });
    });
  }
  /**
   * What the device's player says, for the trace (the receiver's own reason when a film does not play): its state each
   * time it changes ("BUFFERING (LOADING)", "IDLE (ERROR)"), and an error with its detailed code and reason. Fixed
   * words and numbers only (never an address or other data it sends); at most 30 lines.
   */
  private older(p: Payload): boolean {
    return olderThan(p, this.mediaSession);
  }
  private hear(p: Payload): void {
    // The TV's own end of the play, whoever asked (a status it sends by itself, or the answer to a question).
    // Only once this film's own media session is known, and only for it: a TV whose player ran another film says that
    // one's end (a lower session number) around the LOAD, which must not end this one. A higher number: another film.
    if (p.type === 'MEDIA_STATUS' && !this.endedBy && !this.reloading && this.mediaSession !== null) {
      const st = (Array.isArray(p.status) ? p.status : [])[0] as { mediaSessionId?: unknown; playerState?: unknown; idleReason?: unknown } | undefined;
      if (st && typeof st.mediaSessionId === 'number' && st.mediaSessionId > this.mediaSession) this.endedBy = 'other_media';
      else if (st && st.mediaSessionId === this.mediaSession && st.playerState === 'IDLE') {
        const why = ({ CANCELLED: 'stopped_on_tv', FINISHED: 'finished', INTERRUPTED: 'interrupted', ERROR: 'error' } as const)[String(st.idleReason) as 'CANCELLED'];
        if (why) this.endedBy = why;
      }
    }
    // The subtitle tracks this film shows, as the TV says them (no word: none on).
    if (p.type === 'MEDIA_STATUS' && this.mediaSession !== null) {
      const st = (Array.isArray(p.status) ? p.status : [])[0] as { mediaSessionId?: unknown; activeTrackIds?: unknown } | undefined;
      if (st && st.mediaSessionId === this.mediaSession) {
        const ids = Array.isArray(st.activeTrackIds) ? st.activeTrackIds.filter((n): n is number => Number.isInteger(n)) : [];
        this.tracksOn = { seq: this.tracksOn.seq + 1, ids };
      }
    }
    // Every state the device's player says on its own, to the play that follows it (its stalls, as they happen).
    if (p.type === 'MEDIA_STATUS' && this.onStatus && !this.older(p)) {
      const st = (Array.isArray(p.status) ? p.status : [])[0] as { playerState?: unknown; currentTime?: unknown } | undefined;
      const state = WORD(st?.playerState);
      if (state) {
        try {
          this.onStatus(state, typeof st?.currentTime === 'number' && Number.isFinite(st.currentTime) ? st.currentTime : null);
        } catch {
          /* the trace only */
        }
      }
    }
    if (this.said >= 30) return;
    let line: string | null = null;
    if (p.type === 'MEDIA_STATUS') {
      const st = (Array.isArray(p.status) ? p.status : [])[0] as { playerState?: unknown; idleReason?: unknown; extendedStatus?: { playerState?: unknown } } | undefined;
      const state = WORD(st?.playerState);
      if (!state) return;
      const more = WORD(st?.idleReason) ?? WORD(st?.extendedStatus?.playerState);
      // An error status: the names of what it carried (names only), and its detailed code when it says one there.
      const rest = more === 'ERROR' && st ? fieldNames(st, ['mediaSessionId', 'playerState', 'idleReason']) : '';
      const err = more === 'ERROR' && st ? `${errorCode(st) !== null ? `: detailed error ${errorCode(st)}` : ''}${rest ? ` (its fields: ${rest})` : ''}` : '';
      line = `the device's player: ${state}${more ? ` (${more})` : ''}${err}`;
    } else if (p.type === 'ERROR' || p.type === 'LOAD_FAILED' || p.type === 'LOAD_CANCELLED' || p.type === 'INVALID_REQUEST') {
      const code = errorCode(p);
      const reason = WORD(p.reason);
      // The names of the fields it sent besides its type (names only, never their values): what to read next time
      // when it says no code (the Pixel Tablet's LOAD_FAILED, backlog item 9).
      const names = fieldNames(p, ['detailedErrorCode', 'reason']);
      line = `the device said ${p.type}${code !== null || reason ? ':' : ''}${code !== null ? ` detailed error ${code}` : ''}${code !== null && reason ? ',' : ''}${reason ? ` reason ${reason}` : ''}${names ? ` (its fields: ${names})` : ''}`;
    }
    if (!line || line === this.lastSaid) return;
    this.lastSaid = line;
    this.said++;
    this.say(line);
  }
  private take(m: Buffer): void {
    const msg = decodeCastMessage(m);
    if (!msg) return;
    let p: Payload;
    try {
      const v = JSON.parse(msg.payload) as unknown;
      if (!v || typeof v !== 'object') return;
      p = v as Payload;
    } catch {
      return;
    }
    this.heard = Date.now();
    if (msg.namespace === NS.heartbeat && p.type === 'PING') return this.send(NS.heartbeat, msg.source, { type: 'PONG' });
    // The device closed our connection to its player (the film ended on its own remote, another sender took it).
    if (msg.namespace === NS.connection && p.type === 'CLOSE') return this.close();
    if (msg.namespace === NS.media) this.hear(p);
    // The TV's volume, whenever it says it (its answer to the launch, to a volume asked, or on its own).
    if (msg.namespace === NS.receiver && p.type === 'RECEIVER_STATUS') {
      const v = (p.status as { volume?: { level?: unknown; muted?: unknown; controlType?: unknown } } | undefined)?.volume;
      // "fixed": the device's volume cannot be changed from outside (a Google TV Streamer: "Use a remote to adjust
      // the volume", the owner on 0.9.287); a word not sent stays as it was.
      const fixed = v?.controlType === 'fixed' ? true : v?.controlType === undefined ? this.volume?.fixed : false;
      if (v && typeof v.level === 'number' && Number.isFinite(v.level)) this.volume = { level: Math.min(1, Math.max(0, v.level)), muted: v.muted === true, ...(fixed ? { fixed: true } : {}) };
    }
    // Where the TV is, when it says it: on our input or not, in standby or not, our player on its home screen or not.
    if (msg.namespace === NS.receiver && p.type === 'RECEIVER_STATUS' && this.transport) {
      const st = (p.status ?? {}) as { isActiveInput?: unknown; isStandBy?: unknown; applications?: { transportId?: string; isIdleScreen?: unknown }[] };
      const app = Array.isArray(st.applications) ? st.applications.find((a) => a.transportId === this.transport) : undefined;
      const sc = this.screen;
      const said = typeof st.isStandBy === 'boolean' || typeof st.isActiveInput === 'boolean' || typeof app?.isIdleScreen === 'boolean';
      if (typeof st.isActiveInput === 'boolean') sc.input = st.isActiveInput;
      if (typeof st.isStandBy === 'boolean') sc.standby = st.isStandBy;
      if (typeof app?.isIdleScreen === 'boolean') sc.idle = app.isIdleScreen;
      if (said) sc.seq++;
      // Said in the trace each time it changes (item 2: the reports of Nov 19 held no word of where the TV was when its
      // player went on in the background). Yes, no or not said; nothing else of the status (its texts name apps).
      if (said) {
        const w = (v: boolean | null) => (v === null ? 'not said' : v ? 'yes' : 'no');
        const line = `the TV says: on our input ${w(sc.input)}, standby ${w(sc.standby)}, our player on its home screen ${w(sc.idle)}`;
        if (line !== this.lastScreen && this.said < 30) {
          this.lastScreen = line;
          this.said++;
          this.say(line);
        }
      }
    }
    // The TV's applications without our player: it was closed on the TV (its remote's Back or Home).
    if (msg.namespace === NS.receiver && p.type === 'RECEIVER_STATUS' && this.transport && !this.endedBy) {
      const apps = (p.status as { applications?: { transportId?: string }[] } | undefined)?.applications;
      // No applications at all (the key missing too), or none of them ours.
      if (!Array.isArray(apps) || !apps.some((a) => a.transportId === this.transport)) this.endedBy = 'app_closed';
    }
    for (const w of [...this.waiters])
      if (w.match(msg.namespace, p)) {
        w.done(p);
        return;
      }
  }
}

/** A word of the device's own (a state, a reason): capital letters and underscores only, else not said. */
const WORD = (v: unknown) => (typeof v === 'string' && /^[A-Z_]{1,30}$/.test(v) ? v : null);

/** A status of an older media session than this film's (a TV whose player ran another film before). */
function olderThan(p: Payload, mine: number | null): boolean {
  const st = (Array.isArray(p.status) ? p.status : [])[0] as { mediaSessionId?: unknown } | undefined;
  return mine !== null && typeof st?.mediaSessionId === 'number' && st.mediaSessionId < mine;
}

function appOf(p: Payload): { transportId: string } | null {
  const apps = ((p.status as { applications?: { appId?: string; transportId?: string }[] } | undefined)?.applications ?? []).filter((a) => a.appId === DEFAULT_RECEIVER);
  const a = apps[0];
  return a && typeof a.transportId === 'string' && /^[\w.-]{1,64}$/.test(a.transportId) ? { transportId: a.transportId } : null;
}
function mediaSessionOf(p: Payload): number | null {
  const st = (Array.isArray(p.status) ? p.status : [])[0] as { mediaSessionId?: number } | undefined;
  return typeof st?.mediaSessionId === 'number' ? st.mediaSessionId : null;
}
