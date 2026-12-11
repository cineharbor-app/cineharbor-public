/**
 * The film's address for an Apple TV playing by AirPlay (step A). The box fetches the film itself, from a URL it is
 * given; that URL is never Plex's own (Plex wants its token in the URL or a header, and the token never leaves Core):
 * it is a one-time handle on Core, `/api/airplay/stream/<handle>/…`, that Core relays to Plex on this Mac with the
 * token in a header.
 *
 *  - The file as it is ("direct"), when the box plays it as is: MP4 / MOV / M4V with H.264 or HEVC and AAC, AC3 or
 *    E-AC3 sound. The box reads it in pieces (Range), passed through.
 *  - Otherwise Plex's HLS, with the picture copied as it is when it can be and the sound converted when it must be
 *    ("direct stream"): the handle's own start playlist (its question made by Core), and the playlists and pieces
 *    of its own conversion only, `/video/:/transcode/universal/session/<the handle's session>/…`. Never another
 *    conversion: CineHarbor's session names can be guessed (a TV's, another box's), and the handle travels in plain
 *    HTTP at home. No question of the box reaches Plex: Plex's session pieces need none (the token is in the header).
 *
 * A handle is 128 random bits, belongs to one box (a new one for the box ends its older one), and ends when the
 * play ends or after its time; it carries a few connections at a time at most. A relayed connection that carries
 * nothing for a while is closed (the box asks again when it wants more). A request that came through the tunnel
 * (from away) is refused: the box is at home.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { VERSION } from '../../config.ts';

export type StreamHow = 'direct' | 'hls';
export interface PlexMeta {
  ratingKey?: string | number;
  type?: string;
  duration?: number;
  viewOffset?: number;
  Media?: { container?: string; videoCodec?: string; audioCodec?: string; Part?: { id?: number; key?: string; container?: string; Stream?: { id?: number; streamType?: number; codec?: string; languageCode?: string; key?: string; displayTitle?: string; title?: string; selected?: boolean; profile?: string; level?: number | string; bitDepth?: number; width?: number; height?: number; frameRate?: number | string }[] }[] }[];
}
export interface StreamChoice {
  how: StreamHow;
  /** The path on Plex the handle opens (the file, or the HLS playlist with its question). */
  path: string;
  durationSec: number | null;
  /** In plain fixed words, for the trace: what was seen (container and codecs), never a file name. */
  why: string;
  /** HLS: Plex's conversion session the handle may reach, and where Plex starts it (seconds of the film). */
  session?: string;
  offsetSec?: number;
}

const DIRECT_CONTAINERS = new Set(['mp4', 'mov', 'm4v']);
const DIRECT_VIDEO = new Set(['h264', 'hevc', 'h265']);
const DIRECT_AUDIO = new Set(['aac', 'ac3', 'eac3']);
const word = (v: unknown) => (typeof v === 'string' && /^[\w.-]{1,20}$/.test(v) ? v.toLowerCase() : 'unknown');

/**
 * What a device takes by HLS, said to Plex as an explicit transcode target (`X-Plex-Client-Profile-Extra`): MPEG-TS
 * pieces with H.264 pictures (HEVC in HLS needs fMP4 pieces, which neither Apple nor Google promises in MPEG-TS and
 * Plex does not make), and the sound each one plays: an Apple TV AAC, AC-3 or E-AC-3; a Cast device AAC only (Google
 * promises AC-3 only passed through to a receiver).
 */
export type HlsTarget = 'appletv' | 'cast';
const TARGET_AUDIO: Record<HlsTarget, string> = { appletv: 'aac,ac3,eac3', cast: 'aac' };

/**
 * Plex's HLS of a film from `startSec`, the picture copied when it can be and the sound converted when it must be
 * ("direct stream"), in its own conversion session. Asked the way a browser's Plex Web asks (python-plexapi's
 * `getStreamURL` too): the platform "Chrome", the client named (by the session: stable per device), and the target the
 * device takes said explicitly. Not `copyts` (python-plexapi's default): with it the pieces' clocks begin at the film's
 * position, while the device starts at its own 0 (AP-2), and a Google receiver that sees pieces far from its 0 waits
 * for ever (the owner's Google TV Streamer, 0.9.279: two pieces fetched, then nothing). The owner's Plex refused the question as it was before (a "tvOS" or "Chromecast" client
 * with no target: "no direct play video profile exists for http/mkv/hevc/dca", "Neither direct play nor conversion is
 * available", the start playlist answered 400). Capped at 1080p and 20 Mbit/s: the Mac converts while the film plays.
 */
export function hlsPath(ratingKey: string, startSec: number, session: string, target: HlsTarget, pick: { subtitle?: number; audio?: number; convertVideo?: boolean } = {}): string {
  const q = new URLSearchParams({
    path: `/library/metadata/${ratingKey}`,
    mediaIndex: '0',
    partIndex: '0',
    protocol: 'hls',
    fastSeek: '1',
    directPlay: '0',
    // The picture copied as it is when it can be; `convertVideo`: Plex makes it anew (a Cast device that refused a
    // copied picture, or one it is not promised to take: tv/cast/stream.ts).
    directStream: pick.convertVideo ? '0' : '1',
    directStreamAudio: '0',
    // A chosen subtitle is burned into the picture by Plex's conversion (airplay-subs: an Apple TV plays the film in its
    // own player, which takes no track of Core's); its stream and a chosen sound are said to Plex by id.
    subtitles: pick.subtitle ? 'burn' : 'none',
    ...(pick.subtitle ? { subtitleStreamID: String(pick.subtitle) } : {}),
    ...(pick.audio ? { audioStreamID: String(pick.audio) } : {}),
    offset: String(Math.max(0, Math.floor(startSec))),
    session,
    videoResolution: '1920x1080',
    maxVideoBitrate: '20000',
    mediaBufferSize: '102400',
    'X-Plex-Product': 'CineHarbor',
    'X-Plex-Version': VERSION,
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Platform-Version': '120.0',
    'X-Plex-Device': target === 'appletv' ? 'Apple TV' : 'Chromecast',
    'X-Plex-Client-Identifier': session,
    'X-Plex-Client-Profile-Extra': `add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=${TARGET_AUDIO[target]}&replace=true)`,
  });
  return `/video/:/transcode/universal/start.m3u8?${q}`;
}

/** One of Plex's decision codes with its words (letters, digits and plain punctuation only). */
export interface DecisionPart {
  code: number;
  text: string;
}
/** Plex's answer to `/video/:/transcode/universal/decision`: its status, and its general, direct play and conversion decisions. */
export interface Decision {
  status: number;
  general?: DecisionPart;
  directPlay?: DecisionPart;
  transcode?: DecisionPart;
}
/**
 * Plex's words, kept plain: cut where anything like a path begins (a slash at the start of a word, "~/", "C:\\"), so a
 * file's folder or title can never reach the report; a slash inside a word ("http/mkv/hevc") stays.
 */
const words = (v: unknown) =>
  typeof v === 'string'
    ? v
        .split(/(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)/)[0]
        .replace(/[^\w\s.,;:()'/-]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120)
    : '';

/**
 * Asks Plex, before the device is given anything, whether it can prepare the film: the decision for the very question
 * the start playlist will ask (its path, `start.m3u8` turned into `decision`), as the same client. Null: no answer (it
 * tells nothing, rule 6). Plex's words are kept as letters, digits and plain punctuation only.
 */
export function askDecision(plex: { base: string; token: string }, startPath: string, client: string, limitMs: number): Promise<Decision | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (d: Decision | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(d);
    };
    // The whole answer within the limit, not only no silence longer than it (a body that trickles ends here too).
    const deadline = setTimeout(() => {
      req.destroy();
      done(null);
    }, limitMs);
    const url = new URL(startPath.replace('/video/:/transcode/universal/start.m3u8', '/video/:/transcode/universal/decision'), plex.base);
    const req = http.get(url, { headers: { 'X-Plex-Token': plex.token, 'X-Plex-Client-Identifier': client, 'X-Plex-Product': 'CineHarbor', Accept: 'application/json' }, timeout: limitMs }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= 512 * 1024) parts.push(c);
      });
      res.on('end', () => {
        const d: Decision = { status: res.statusCode ?? 0 };
        try {
          const mc = (JSON.parse(Buffer.concat(parts).toString('utf8')) as { MediaContainer?: Record<string, unknown> }).MediaContainer ?? {};
          const part = (name: string): DecisionPart | undefined => (typeof mc[`${name}DecisionCode`] === 'number' ? { code: mc[`${name}DecisionCode`] as number, text: words(mc[`${name}DecisionText`]) } : undefined);
          const g = part('general');
          const p = part('directPlay');
          const t = part('transcode');
          if (g) d.general = g;
          if (p) d.directPlay = p;
          if (t) d.transcode = t;
        } catch {
          /* no body Core can read: the status says it */
        }
        done(d);
      });
      res.on('error', () => done(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
  });
}
/** Plex said it cannot prepare the film: an error status, or a general decision of 2000 and over. */
export const plexRefused = (d: Decision) => d.status >= 400 || (d.general !== undefined && d.general.code >= 2000);
/** The decision in fixed words for the trace: one line per decision Plex said (a report's line is 200 letters at most). */
export function decisionLines(d: Decision | null): string[] {
  if (!d) return ["Plex's decision: not known (no answer); going on"];
  // Plex's words go through `words` again here, whoever made the decision: no path ever reaches a trace.
  const part = (name: string, x?: DecisionPart) => {
    const said = x ? words(x.text).replace(/[.;]+$/, '') : '';
    return x ? `${name} ${x.code}${said ? `, ${said}` : ''}` : null;
  };
  const said = [part('general', d.general), part('direct play', d.directPlay), part('conversion', d.transcode)].filter((x): x is string => !!x);
  if (!said.length) return [`Plex's decision (${d.status}): no codes said`];
  return said.map((x, i) => (i === 0 ? `Plex's decision (${d.status}): ${x}` : `Plex's decision, ${x}`));
}

/** The first version's file part, when Plex gives one of its own shape (`/library/parts/<id>/<number>/<name>`). */
export function partOf(meta: PlexMeta): { container: string; video: string; audio: string; key: string | null } | null {
  const media = meta.Media?.[0];
  if (!media) return null;
  const part = media.Part?.[0];
  return { container: word(part?.container ?? media.container), video: word(media.videoCodec), audio: word(media.audioCodec), key: typeof part?.key === 'string' && /^\/library\/parts\/\d+\/\d+\/[^?#]+$/.test(part.key) ? part.key : null };
}

/**
 * Direct when the first version's file is one the box plays as is and no subtitle is to be burned in; else Plex's HLS
 * from `startSec`, with the chosen subtitle burned in and the chosen sound (`pick`, Plex's stream ids).
 */
export function chooseStream(meta: PlexMeta, ratingKey: string, startSec: number, session: string, pick: { subtitle?: number; audio?: number } = {}): StreamChoice | null {
  const media = meta.Media?.[0];
  const part = media?.Part?.[0];
  const durationSec = typeof meta.duration === 'number' && meta.duration > 0 ? meta.duration / 1000 : null;
  if (!media) return null;
  const container = word(part?.container ?? media.container);
  const video = word(media.videoCodec);
  const audio = word(media.audioCodec);
  const why = `${container}, ${video}, ${audio}`;
  // Only a part key of Plex's own shape: /library/parts/<id>/<number>/<file name>.
  if (!pick.subtitle && DIRECT_CONTAINERS.has(container) && DIRECT_VIDEO.has(video) && DIRECT_AUDIO.has(audio) && typeof part?.key === 'string' && /^\/library\/parts\/\d+\/\d+\/[^?#]+$/.test(part.key))
    return { how: 'direct', path: part.key, durationSec, why };
  // From the film's 0 always: the box is told where to start (`startSec` is not Plex's offset any more, 0.9.280).
  void startSec;
  return { how: 'hls', path: hlsPath(ratingKey, 0, session, 'appletv', pick), durationSec, why: pick.subtitle ? `${why}, subtitles burned in` : why, session, offsetSec: 0 };
}

interface Handle {
  /** The device the handle belongs to (an Apple TV's mark, `cast:<device>`): a new handle for it ends the older. */
  box: string;
  how: StreamHow;
  path: string;
  session: string | null;
  until: number;
  open: number;
  /** Addresses asked under it that it does not reach (for the play's trace: a playlist that points elsewhere). */
  refused: number;
  /** A text Core made for this play (the Hebrew subtitles as WebVTT), at its one path. */
  /** Texts Core made for this play (subtitle tracks as WebVTT), each at its own path. */
  texts: Record<string, string>;
}
/**
 * What a request under a handle asked for, in fixed words for the trace: the film or its pieces as the handle allows
 * them, Core's own self-check (`ping`), an address the handle does not reach, one from away, a handle that ended
 * (counted for its device), or one Core never made (nobody's).
 */
export type HitKind = 'start playlist' | 'playlist' | 'piece' | 'file' | 'subtitles' | 'ping' | 'refused' | 'from away' | 'ended' | 'unknown';
export interface Hit {
  at: number;
  kind: HitKind;
  /** Core's answer to the device. */
  status: number;
  /** Plex's answer, when the request was relayed to it. */
  plex: number | null;
  /** The type Plex gave it (plain letters only), when relayed. */
  type?: string | null;
  /** The bytes passed on to the device, once the answer ended. */
  bytes?: number;
  /** A media playlist's first piece, by its number. */
  first?: number;
  /** From the device's request to Plex's first byte, and to the answer's end (ms). */
  firstMs?: number;
  lastMs?: number;
}
/** What `seen` found of a request: whose it is (null: nobody's) and what it asked for. */
export interface Seen {
  owner: string | null;
  kind: HitKind;
}
/** Requests kept per device (one play), and requests under a handle that is nobody's. */
const KEPT_HITS = 300;
/** An ended handle is still known as its device's this long: a device that asks under it is counted for it. */
const ENDED_MS = 10 * 60_000;

/** A session name as Core makes them: letters, digits and dashes. */
const SESSION = /^[\w-]{1,80}$/;

export class StreamHandles {
  private handles = new Map<string, Handle>();
  private ended = new Map<string, { box: string; until: number }>();
  private hits = new Map<string, Hit[]>();
  private stray: Hit[] = [];
  private watchers = new Map<string, (h: Hit, ended: boolean) => void>();
  constructor(
    private now: () => number = Date.now,
    /** Connections one handle carries at once (a box reads a film with a few at most). */
    private maxOpen = 6,
  ) {}
  /** A new handle for the box (its older one ends). */
  open(box: string, choice: StreamChoice, forMs: number): string {
    this.close(box);
    // A new play: its requests are counted afresh.
    this.hits.set(box, []);
    const id = crypto.randomBytes(16).toString('hex');
    const session = choice.how === 'hls' && choice.session && SESSION.test(choice.session) ? choice.session : null;
    this.handles.set(id, { box, how: choice.how, path: choice.path, session, until: this.now() + forMs, open: 0, refused: 0, texts: {} });
    return id;
  }
  /** A text for the device's handle, at `path` under it (the subtitles' track): served by Core itself, never by Plex. */
  attachText(box: string, path: string, body: string): void {
    for (const h of this.handles.values()) if (h.box === box) h.texts[path] = body;
  }
  /** The text at this address under a live handle, or null. */
  textOf(handle: string, rest: string): string | null {
    this.sweep();
    const h = /^[0-9a-f]{32}$/.test(handle) ? this.handles.get(handle) : undefined;
    const path = `/${rest.split('?')[0].replace(/^\/+/, '')}`;
    return h && Object.prototype.hasOwnProperty.call(h.texts, path) ? h.texts[path] : null;
  }
  /** The Plex client a request under this handle speaks as: its own session for HLS (as asked), else null (Core's own). */
  clientOf(handle: string): string | null {
    const h = /^[0-9a-f]{32}$/.test(handle) ? this.handles.get(handle) : undefined;
    return h?.session ?? null;
  }
  /** The box's handle stays good a while longer (while it plays). */
  extend(box: string, forMs: number): void {
    for (const h of this.handles.values()) if (h.box === box) h.until = Math.max(h.until, this.now() + forMs);
  }
  close(box: string): void {
    for (const [id, h] of this.handles) if (h.box === box) this.end(id, h);
  }
  private end(id: string, h: Handle): void {
    this.handles.delete(id);
    this.ended.set(id, { box: h.box, until: this.now() + ENDED_MS });
  }

  /** Whose a request is and what it asks for (a ping only under a live handle). Nothing is counted yet. */
  seen(handle: string, rest: string): Seen {
    this.sweep();
    const ok = /^[0-9a-f]{32}$/.test(handle);
    const h = ok ? this.handles.get(handle) : undefined;
    if (!h) {
      const e = ok ? this.ended.get(handle) : undefined;
      return e ? { owner: e.box, kind: 'ended' } : { owner: null, kind: 'unknown' };
    }
    const path = `/${rest.split('?')[0].replace(/^\/+/, '')}`;
    if (path === '/ping') return { owner: h.box, kind: 'ping' };
    if (Object.prototype.hasOwnProperty.call(h.texts, path)) return { owner: h.box, kind: 'subtitles' };
    const own = h.path.split('?')[0];
    if (path === own) return { owner: h.box, kind: h.how === 'direct' ? 'file' : 'start playlist' };
    if (h.how === 'hls' && h.session && path.startsWith(`/video/:/transcode/universal/session/${h.session}/`)) return { owner: h.box, kind: /\.m3u8$/.test(path) ? 'playlist' : 'piece' };
    return { owner: h.box, kind: 'refused' };
  }
  /** A request answered: counted for its device (and told to the play that watches it), or as nobody's. */
  hit(seen: Seen, status: number, plex: number | null = null, type: string | null = null): Hit {
    // Plex's type in plain letters only ("video/mp2t"), never more of what it said.
    const plain = typeof type === 'string' ? (/^[\w.+/-]{1,60}/.exec(type)?.[0].toLowerCase() ?? null) : null;
    const x: Hit = { at: this.now(), kind: seen.kind, status, plex, ...(plex !== null ? { type: plain } : {}) };
    if (!seen.owner) {
      this.stray.push(x);
      if (this.stray.length > KEPT_HITS) this.stray.shift();
      return x;
    }
    const list = this.hits.get(seen.owner) ?? [];
    list.push(x);
    if (list.length > KEPT_HITS) list.shift();
    this.hits.set(seen.owner, list);
    try {
      this.watchers.get(seen.owner)?.(x, false);
    } catch {
      /* a trace that failed never fails the film */
    }
    return x;
  }
  /** A relayed answer ended: the bytes it passed on (told to the play that watches its device). */
  finish(seen: Seen, x: Hit, bytes: number, first?: number, lastMs?: number): void {
    x.bytes = bytes;
    if (typeof lastMs === 'number') x.lastMs = lastMs;
    if (typeof first === 'number') x.first = first;
    if (!seen.owner) return;
    try {
      this.watchers.get(seen.owner)?.(x, true);
    } catch {
      /* the trace only */
    }
  }
  /** The device's requests since its last handle opened. */
  hitsFor(box: string): Hit[] {
    return [...(this.hits.get(box) ?? [])];
  }
  /** Requests under a handle that is nobody's, since `since`. */
  strays(since: number): number {
    return this.stray.filter((x) => x.at >= since).length;
  }
  /** The play of a device hears each of its requests as it comes (one watcher per device; null ends it). */
  watch(box: string, fn: ((h: Hit, ended: boolean) => void) | null): void {
    if (fn) this.watchers.set(box, fn);
    else this.watchers.delete(box);
  }
  /** One more connection under the handle: its release (counted once), or null when it carries enough already. */
  enter(handle: string): (() => void) | null {
    const h = this.handles.get(handle);
    if (!h || h.open >= this.maxOpen) return null;
    h.open++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      h.open = Math.max(0, h.open - 1);
    };
  }
  /**
   * The device still reads its film: a relayed connection under its live handle is open (the relay closes one that
   * carries nothing for a minute), or one of its requests began or ended within `ms`.
   */
  activeWithin(box: string, ms: number): boolean {
    for (const h of this.handles.values()) if (h.box === box && h.open > 0) return true;
    const since = this.now() - ms;
    return (this.hits.get(box) ?? []).some((x) => x.kind !== 'ping' && Math.max(x.at, x.at + (x.lastMs ?? 0)) >= since);
  }
  /** How many asked addresses the box's handle did not reach (for the trace). */
  refusedFor(box: string): number {
    let n = 0;
    for (const h of this.handles.values()) if (h.box === box) n += h.refused;
    return n;
  }
  /** The devices with a live handle (the phone's sound closes its own when its record ends). */
  boxes(): string[] {
    this.sweep();
    return [...new Set([...this.handles.values()].map((h) => h.box))];
  }
  get count(): number {
    this.sweep();
    return this.handles.size;
  }
  private sweep(): void {
    for (const [id, h] of this.handles) if (h.until <= this.now()) this.end(id, h);
    for (const [id, e] of this.ended) if (e.until <= this.now()) this.ended.delete(id);
  }
  /**
   * The path on Plex a request under a handle may reach, or null. `rest` is what follows the handle in the address,
   * with its question.
   */
  resolve(handle: string, rest: string): string | null {
    this.sweep();
    const h = /^[0-9a-f]{32}$/.test(handle) ? this.handles.get(handle) : undefined;
    if (!h) return null;
    // The box's question is never passed on: Core makes every question Plex gets.
    const p = rest.split('?')[0];
    const path = `/${p.replace(/^\/+/, '')}`;
    const refuse = () => (h.refused++, null);
    // No way out of the path: no "..", no encoded slash or dot, nothing but plain characters.
    if (/\.\.|%2f|%2e|%5c|\\/i.test(path) || !/^[\w\-./:%]+$/.test(path)) return refuse();
    const own = h.path.split('?')[0];
    if (h.how === 'direct') return path === own ? h.path : refuse();
    // HLS: the handle's own start playlist (its question kept in the handle), or a playlist or piece of its own
    // conversion: nothing of any other session.
    if (path === own) return h.path;
    // After the session's name, plain characters only: no "%" at all (a doubly encoded "..", "%252e", stays out).
    const prefix = `/video/:/transcode/universal/session/${h.session}/`;
    if (h.session && path.startsWith(prefix) && /^[\w\-./]+$/.test(path.slice(prefix.length))) return path;
    return refuse();
  }
}

/** The headers a Cast device's player needs to read what Core relays (its pieces, playlists, track). */
export const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Range, Content-Type',
  'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
};

/** The number of a media playlist's first piece (`…/00426.ts` → 426); undefined for a master playlist or none. */
export function firstPieceOf(text: string): number | undefined {
  const line = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
  const m = line ? /(\d{1,9})\.(?:ts|m4s|aac|mp4)(?:\?|$)/.exec(line.trim().split('/').pop() ?? '') : null;
  return m ? Number(m[1]) : undefined;
}

/** A playlist's text with every `X-Plex-Token=…` taken out of its addresses. */
export function withoutToken(text: string): string {
  return text.replace(/([?&])X-Plex-Token=[^&\s#]*(&?)/gi, (_, sep: string, more: string) => (more ? sep : '')).replace(/\?(\s)/g, '$1').replace(/\?$/gm, '');
}

/**
 * Relays one request of the box to Plex: the path `resolve` gave, the token in a header, the box's Range passed
 * through, and Plex's answer (status, length, type, range) passed back. The limit is on Plex's first answer only (a
 * film's bytes then flow as long as the box reads them).
 */
export function relayToPlex(o: { base: string; path: string; token: string; clientId: string; range?: string; method: 'GET' | 'HEAD'; limitMs: number; idleMs?: number; cors?: boolean; onDone?: (bytes: number, firstPiece?: number) => void }, res: http.ServerResponse): Promise<number> {
  // The bytes passed on to the device, told once when its answer ends (for the play's trace).
  let passed = 0;
  // A media playlist's first piece, by its number (digits only): what the device was told to ask first.
  let firstPiece: number | undefined;
  let told = false;
  const tell = () => {
    if (told) return;
    told = true;
    o.onDone?.(passed, firstPiece);
  };
  res.once('close', tell);
  res.once('finish', tell);
  // A Cast device's player reads the film, its playlists and the subtitles' track from another origin (Google's):
  // every answer to it carries the CORS headers it needs (`cors`). Nothing of the token is in them.
  if (o.cors) for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  return new Promise((resolve) => {
    const url = new URL(o.path, o.base);
    const req = http.request(url, { method: o.method, headers: { 'X-Plex-Token': o.token, 'X-Plex-Client-Identifier': o.clientId, 'X-Plex-Product': 'CineHarbor', ...(o.range ? { Range: o.range } : {}) } }, (up) => {
      clearTimeout(timer);
      // Nothing carried either way for a while (Plex silent, or the box no longer reading): both ends are closed.
      // The relay's own timer, not the socket's: the connection to Plex is kept alive and reused by the next piece,
      // and a listener left on it per piece would pile up.
      let idle: ReturnType<typeof setTimeout> | null = null;
      const stopIdle = () => {
        if (idle) clearTimeout(idle);
        idle = null;
      };
      const arm = () => {
        stopIdle();
        idle = setTimeout(() => {
          up.destroy();
          res.destroy();
        }, o.idleMs ?? 60_000);
      };
      arm();
      up.on('data', arm);
      up.once('end', stopIdle);
      up.once('close', stopIdle);
      up.once('error', stopIdle);
      res.once('close', stopIdle);
      // Plex's error: its status only; its own words stay here.
      if ((up.statusCode ?? 502) >= 400) {
        up.resume();
        res.writeHead(up.statusCode ?? 502, { 'content-length': '0' }).end();
        resolve(up.statusCode ?? 502);
        return;
      }
      const pass: Record<string, string> = {};
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
        const v = up.headers[k];
        if (typeof v === 'string') pass[k] = v;
      }
      // A playlist is read whole (it is small) and any token Plex may have written into it is taken out, so that
      // nothing the box is given carries it.
      if (/mpegurl/i.test(pass['content-type'] ?? '') || /\.m3u8(\?|$)/.test(o.path)) {
        const parts: Buffer[] = [];
        let size = 0;
        up.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 1_000_000) {
            // Too long for a playlist: the box is answered at once, never left waiting.
            if (!res.headersSent) res.writeHead(502, { 'content-length': '0' }).end();
            return void up.destroy();
          }
          parts.push(c);
        });
        up.on('end', () => {
          if (res.headersSent) return;
          const body = Buffer.from(withoutToken(Buffer.concat(parts).toString('utf8')), 'utf8');
          passed = body.length;
          firstPiece = firstPieceOf(body.toString('utf8'));
          delete pass['content-length'];
          res.writeHead(up.statusCode ?? 502, { ...pass, 'content-length': String(body.length) });
          res.end(body);
        });
        up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502, { 'content-length': '0' }).end()));
        up.on('close', () => !res.headersSent && res.writeHead(502, { 'content-length': '0' }).end());
        resolve(up.statusCode ?? 502);
        return;
      }
      res.writeHead(up.statusCode ?? 502, pass);
      up.on('data', (c: Buffer) => (passed += c.length));
      up.pipe(res);
      up.on('error', () => res.destroy());
      res.on('close', () => up.destroy());
      resolve(up.statusCode ?? 502);
    });
    const timer = setTimeout(() => req.destroy(new Error('took too long')), o.limitMs);
    req.on('error', () => {
      clearTimeout(timer);
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
      resolve(502);
    });
    req.end();
  });
}

/**
 * The test film's address for "Test AirPlay" (manager.ts `probe`): `/api/airplay/probe/<token>/test.mp4`, served by
 * Core itself from its own bytes (never Plex), with `Range`. One test in the house at a time: one token, 128 random
 * bits, alive while the test runs. Every request under a live token is counted (what it asked, whether with a range,
 * Core's answer), so a test can say whether the box reached Core at all; `ping` is Core's own self-check, not counted.
 */
export type ProbeKind = 'test film' | 'another address' | 'from away' | 'ping';
export interface ProbeHit {
  at: number;
  kind: ProbeKind;
  method: string;
  range: boolean;
  status: number;
}
export class ProbeFilm {
  private live: { token: string; hits: ProbeHit[] } | null = null;
  constructor(private now: () => number = Date.now) {}
  /** A new token (the older one ends). */
  open(): string {
    const token = crypto.randomBytes(16).toString('hex');
    this.live = { token, hits: [] };
    return token;
  }
  close(): void {
    this.live = null;
  }
  /** Whose a request is: null when its token is not the live one (nothing is counted, it is answered 404). */
  seen(token: string, rest: string, fromAway: boolean): ProbeKind | null {
    if (!this.live || !/^[0-9a-f]{32}$/.test(token) || token !== this.live.token) return null;
    if (fromAway) return 'from away';
    const path = rest.split('?')[0].replace(/^\/+/, '');
    return path === 'ping' ? 'ping' : path === 'test.mp4' ? 'test film' : 'another address';
  }
  /** A request under the live token, answered. */
  hit(kind: ProbeKind, method: string, range: boolean, status: number): void {
    if (!this.live || kind === 'ping') return;
    this.live.hits.push({ at: this.now(), kind, method, range, status });
    if (this.live.hits.length > 300) this.live.hits.shift();
  }
  /** The requests since `since` (the box's, not Core's self-check). */
  hitsSince(since: number): ProbeHit[] {
    return (this.live?.hits ?? []).filter((h) => h.at >= since);
  }
}

/** Bytes answered with `Range` as a film server does (206 with its range; 416 for a range past the end). */
export function serveBytes(body: Buffer, range: string | undefined, method: 'GET' | 'HEAD', res: http.ServerResponse, type = 'video/mp4'): number {
  const head: Record<string, string> = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  let from = 0;
  let to = body.length - 1;
  let status = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      from = Number(m[1]);
      if (m[2]) to = Math.min(Number(m[2]), body.length - 1);
    } else from = Math.max(0, body.length - Number(m[2]));
    if (from > to || from >= body.length) {
      res.writeHead(416, { ...head, 'content-range': `bytes */${body.length}`, 'content-length': '0' }).end();
      return 416;
    }
    status = 206;
    head['content-range'] = `bytes ${from}-${to}/${body.length}`;
  }
  head['content-length'] = String(to - from + 1);
  res.writeHead(status, head);
  res.end(method === 'HEAD' ? undefined : body.subarray(from, to + 1));
  return status;
}

/** A subtitle track of the title as the mini player offers it (Plex's stream id, its own words), Hebrew files first. */
export interface SubtitleChoice {
  id: number;
  label: string;
  language: string;
}
const lang2 = (code: string | undefined) => {
  const c = (code ?? '').toLowerCase();
  return c === 'heb' || c === 'iw' || c === 'he' ? 'he' : c === 'eng' || c === 'en' ? 'en' : /^[a-z]{2,3}$/.test(c) ? c.slice(0, 2) : 'und';
};
const trackLabel = (x: { displayTitle?: string; title?: string; languageCode?: string }) => (x.displayTitle || x.title || x.languageCode || '?').replace(/[\u0000-\u001f]/g, '').slice(0, 60);
/**
 * Every subtitle Plex has for the title (burned in by its conversion, any kind: a file beside it, a text or a picture
 * subtitle inside it), the Hebrew ones first (as Google Cast's), then in Plex's order: the mini player's choice. Ids only Plex's own numbers.
 */
export function subtitleChoices(meta: PlexMeta): SubtitleChoice[] {
  const streams = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  const all = streams.filter((x) => x.streamType === 3 && typeof x.id === 'number' && x.id > 0).map((x) => ({ id: x.id!, label: trackLabel(x), language: lang2(x.languageCode) }));
  return [...all.filter((x) => x.language === 'he'), ...all.filter((x) => x.language !== 'he')].slice(0, 20);
}
/**
 * The subtitle burned in by default: the Hebrew one as a text file Plex lists for the title (`.srt` beside it, Plex's
 * own key), the same choice as Google Cast's; none when there is no such file.
 */
export function hebrewFile(meta: PlexMeta): number | undefined {
  const streams = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  return streams.find((x) => x.streamType === 3 && /^(srt|subrip)$/i.test(x.codec ?? '') && typeof x.key === 'string' && /^\/library\/streams\/\d+$/.test(x.key) && typeof x.id === 'number' && lang2(x.languageCode) === 'he')?.id;
}
/** The sound tracks of the title (Plex's list), with the one Plex has chosen. */
export function soundChoices(meta: PlexMeta): { id: number; label: string; selected: boolean }[] {
  const streams = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  return streams.filter((x) => x.streamType === 2 && typeof x.id === 'number').slice(0, 20).map((x) => ({ id: x.id!, label: trackLabel(x), selected: x.selected === true }));
}
