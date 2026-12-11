/**
 * Offline copies for a flight, step 0: one measure, once, of how Plex's own conversion makes a smaller copy on this
 * Mac (the owner, 1 December 2026: films and episodes taken on a flight are made smaller first; the Mac has no ffmpeg,
 * so the copy is Plex's conversion). Plex is asked, as a phone would ask, for one film in 1080p H.264 at 4 Mb/s with
 * two channels of sound, and its pieces are read one after the other, as fast as Plex makes them, for ten minutes of
 * the film or five minutes of clock at most. Nothing is kept: the pieces are counted and dropped. What is saved: how
 * fast against the film's own speed, how big, how busy Plex's converter was, whether the video chip did it.
 *
 * Runs only while nobody watches and nothing holds the Mac's heavy work (checked before, and between every piece:
 * a viewing that begins ends the measure at once). Never twice at a time; saved once (rule 1: the start is saved
 * before Plex is asked, so a restart in the middle is said, not run again in a loop).
 */

export const PROBE_KEY = 'offline.probe';
/** A new measure is made when this changes (another way of asking Plex). */
export const PROBE_VERSION = 1;
/** Ten minutes of the film, or five of clock, whichever first. */
export const PROBE_CONTENT_SEC = 600;
export const PROBE_WALL_MS = 5 * 60_000;
/** One piece may take this long to come (Plex makes it while we wait). */
export const PIECE_LIMIT_MS = 60_000;

export type ProbeEnd = 'done' | 'viewing' | 'refused' | 'slow_piece' | 'no_film' | 'cut_by_restart' | `failed: ${string}`;
export interface ProbeRecord {
  version: number;
  startedAt: number;
  endedAt?: number;
  end?: ProbeEnd;
  /** The film's own picture: resolution and codec (never its title). */
  source?: { resolution: string; codec: string; durationSec: number };
  /** Seconds of the film converted, and how long that took. */
  contentSec?: number;
  wallSec?: number;
  bytes?: number;
  /** Plex's converter: the average and highest share of one processor while it worked (samples every 10 s). */
  cpuAvg?: number | null;
  cpuMax?: number | null;
  /** Plex says the video chip did the whole conversion. */
  hwFull?: boolean | null;
}

export interface ProbeFilm {
  ratingKey: string;
  resolution: string;
  codec: string;
  durationSec: number;
}

export interface ProbeDeps {
  get: <T>(k: string) => T | null;
  set: (k: string, v: unknown) => void;
  /** Whether the Mac's heavy work may run now: nobody watches, no Stop everything, no library move. */
  free: () => boolean;
  /** A film to measure (the newest 4K one, else the newest), or null. */
  film: () => Promise<ProbeFilm | null>;
  /** A text answer of Plex (a playlist), as the given client; throws on an error status or no answer. */
  text: (path: string, client: string, limitMs: number) => Promise<string>;
  /** A piece's bytes, counted and dropped; throws on an error status or no answer. */
  bytes: (path: string, client: string, limitMs: number) => Promise<number>;
  /** Plex's converter's share of one processor now (null: not known). */
  cpu: () => Promise<number | null>;
  /** Plex's own word on the conversion: whether the video chip does all of it (null: not known). */
  hwFull: (session: string) => Promise<boolean | null>;
  /** End Plex's conversion (best effort). */
  stop: (session: string) => Promise<void>;
  log: (m: string) => void;
  now?: () => number;
}

/** The address of Plex's conversion of the film, as a phone asks it: 1080p H.264, 4 Mb/s, two channels, no subtitles. */
export function probePath(ratingKey: string, session: string, version: string): string {
  const q = new URLSearchParams({
    path: `/library/metadata/${ratingKey}`,
    mediaIndex: '0',
    partIndex: '0',
    protocol: 'hls',
    fastSeek: '1',
    directPlay: '0',
    directStream: '0',
    directStreamAudio: '0',
    subtitles: 'none',
    offset: '0',
    session,
    videoResolution: '1920x1080',
    maxVideoBitrate: '4000',
    audioChannelCount: '2',
    'X-Plex-Product': 'CineHarbor',
    'X-Plex-Version': version,
    'X-Plex-Platform': 'Android',
    'X-Plex-Device': 'Android',
    'X-Plex-Client-Identifier': session,
    'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac&replace=true)',
  });
  return `/video/:/transcode/universal/start.m3u8?${q}`;
}

/** The address of the first playlist named in a playlist, against the playlist's own address. */
export function firstPlaylist(text: string, at: string): string | null {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#') && /\.m3u8(\?|$)/.test(l));
  return line ? resolve(line, at) : null;
}

/** The pieces of a playlist: each one's address and length in seconds. */
export function pieces(text: string, at: string): { path: string; sec: number }[] {
  const out: { path: string; sec: number }[] = [];
  let sec: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    const m = /^#EXTINF:([\d.]+)/.exec(l);
    if (m) sec = Number(m[1]);
    else if (l && !l.startsWith('#') && sec !== null) {
      out.push({ path: resolve(l, at), sec });
      sec = null;
    }
  }
  return out;
}

/** A playlist's line against its own address: an absolute path as it is, a relative one beside the playlist. */
function resolve(line: string, at: string): string {
  if (line.startsWith('/')) return line;
  const base = at.split('?')[0];
  return `${base.slice(0, base.lastIndexOf('/') + 1)}${line}`;
}

export class OfflineProbe {
  private flight: Promise<ProbeEnd | null> | null = null;
  constructor(
    private d: ProbeDeps,
    private version: string,
  ) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** The saved measure, or null. A start with no end is a measure a restart cut. */
  record(): ProbeRecord | null {
    const r = this.d.get<ProbeRecord>(PROBE_KEY);
    return r && typeof r === 'object' ? r : null;
  }

  /** Is a measure owed: none saved for this version (one cut by a restart counts as made: never a loop). */
  owed(): boolean {
    const r = this.record();
    return !r || r.version !== PROBE_VERSION;
  }

  /** One measure when owed and the Mac is free; null when nothing was done. One at a time. */
  maybeRun(): Promise<ProbeEnd | null> {
    if (this.flight) return this.flight;
    // A start saved with no end: Core stopped in the middle. Said once as such, and not run again by itself.
    const r = this.record();
    if (r && r.version === PROBE_VERSION && r.end === undefined) {
      this.d.set(PROBE_KEY, { ...r, end: 'cut_by_restart', endedAt: this.now() });
      return Promise.resolve(null);
    }
    if (!this.owed() || !this.d.free()) return Promise.resolve(null);
    this.flight = this.run().finally(() => (this.flight = null));
    return this.flight;
  }

  private async run(): Promise<ProbeEnd> {
    const film = await this.d.film().catch(() => null);
    const startedAt = this.now();
    if (!film) {
      this.d.set(PROBE_KEY, { version: PROBE_VERSION, startedAt, endedAt: startedAt, end: 'no_film' } satisfies ProbeRecord);
      return 'no_film';
    }
    // Re-read after the wait (rule 3).
    if (!this.d.free()) return 'viewing';
    const rec: ProbeRecord = { version: PROBE_VERSION, startedAt, source: { resolution: film.resolution, codec: film.codec, durationSec: film.durationSec } };
    this.d.set(PROBE_KEY, rec);
    this.d.log('Offline copies: measuring Plex\'s conversion to a smaller copy (once, ten minutes of one film)');
    const session = `cineharbor-offline-probe-${startedAt.toString(36)}`;
    let contentSec = 0;
    let bytes = 0;
    const cpus: number[] = [];
    let hw: boolean | null = null;
    let end: ProbeEnd = 'done';
    let lastCpu = 0;
    try {
      const startPath = probePath(film.ratingKey, session, this.version);
      const master = await this.d.text(startPath, session, 30_000).catch(() => null);
      const variant = master === null ? null : firstPlaylist(master, startPath);
      const list = variant === null ? null : await this.d.text(variant, session, 30_000).catch(() => null);
      const all = list === null || variant === null ? [] : pieces(list, variant);
      if (!all.length) end = 'refused';
      for (const p of all) {
        if (contentSec >= PROBE_CONTENT_SEC || this.now() - startedAt >= PROBE_WALL_MS) break;
        if (!this.d.free()) {
          end = 'viewing';
          break;
        }
        const got = await this.d.bytes(p.path, session, PIECE_LIMIT_MS).catch(() => null);
        if (got === null) {
          end = 'slow_piece';
          break;
        }
        bytes += got;
        contentSec += p.sec;
        if (this.now() - lastCpu >= 10_000) {
          lastCpu = this.now();
          const c = await this.d.cpu().catch(() => null);
          if (c !== null) cpus.push(c);
          if (hw === null) hw = await this.d.hwFull(session).catch(() => null);
        }
      }
    } catch (err) {
      end = `failed: ${err instanceof Error ? err.message.slice(0, 120) : 'not known'}`;
    } finally {
      await this.d.stop(session).catch(() => {});
    }
    const endedAt = this.now();
    const out: ProbeRecord = {
      ...rec,
      endedAt,
      end,
      contentSec: Math.round(contentSec),
      wallSec: Math.round((endedAt - startedAt) / 1000),
      bytes,
      cpuAvg: cpus.length ? Math.round(cpus.reduce((a, b) => a + b, 0) / cpus.length) : null,
      cpuMax: cpus.length ? Math.round(Math.max(...cpus)) : null,
      hwFull: hw,
    };
    this.d.set(PROBE_KEY, out);
    this.d.log(`Offline copies: the measure ended (${end}): ${probeLine(out)}`);
    return end;
  }
}

/** The report's and the log's line: never a title. */
export function probeLine(r: ProbeRecord | null): string {
  if (!r) return 'not measured yet (it runs once, while nobody watches)';
  if (r.end === undefined) return `measuring since ${new Date(r.startedAt).toISOString()}`;
  const src = r.source ? `${r.source.resolution} ${r.source.codec}` : 'no film';
  const c = r.contentSec ?? 0;
  const w = r.wallSec ?? 0;
  const speed = c > 0 && w > 0 ? `${(c / w).toFixed(1)}x the film's own speed` : 'speed not known';
  const perHour = c > 0 && r.bytes ? `${((r.bytes / c) * 3600 / 1e9).toFixed(1)} GB per hour of film` : 'size not known';
  const cpu = r.cpuAvg == null ? 'the converter\'s load not known' : `the converter at ${r.cpuAvg}% of one processor on average, ${r.cpuMax}% at most`;
  const hw = r.hwFull == null ? 'the video chip: not said' : r.hwFull ? 'the video chip did all of it' : 'not all by the video chip';
  return `${r.end.replace(/_/g, ' ')} · from ${src} · ${c} s of film in ${w} s · ${speed} · ${perHour} · ${cpu} · ${hw} · ${new Date(r.endedAt ?? r.startedAt).toISOString()}`;
}
