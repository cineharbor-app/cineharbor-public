/**
 * Video by Google Cast to a TV (step A, the owner's order after AirPlay): one state machine per device
 * (docs/STATE-MACHINES.md, "Google Cast video").
 *
 *   idle → connecting → launching → loading → playing → ended | stopped | failed → idle
 *
 * No pairing: a Cast device at home takes a film from anyone at home. The device plays it in Google's Default Media
 * Receiver, fetched from Core: a one-time handle relayed to Plex (tv/airplay/stream.ts, the AirPlay relay, bound to
 * this device and its own Plex session), with the Hebrew subtitles as a WebVTT track Core serves itself.
 *
 * Saved before it is done (rule 1): the job of each device (`cast.job`: its phase, since when, the item, where it
 * started, how, the last position heard). After a restart a saved job is never carried on: the connection that kept
 * the session died with Core, so whether the TV still shows the film is not known, and it is said so ("not known"),
 * with Plex told the last position heard. One play per device (rule 4); every wait has a limit (rule 7); the routes
 * answer at once and the work runs behind (rule 8). Traces are fixed words and numbers, never an address or a name.
 */
import type { LgVol, VolAct, VolError } from '../pathvolume.ts';
import { CastError, CastSession, type CastInfo, type CastLoad } from './session.ts';
import { audioTracks, chooseCastStream, partIdOf, pictureOf, pictureWords, textTracks, type TextTrack } from './stream.ts';
import { castForm, type CastForm } from '../devices.ts';
import { srtToVtt } from './subtitles.ts';
import type { Decision, PlexMeta, StreamChoice, StreamHandles } from '../airplay/stream.ts';
import { decisionLines, plexRefused } from '../airplay/stream.ts';
import { minuteLine, relayByMinute, Stalls } from '../airplay/hits.ts';
import { asked, HITS_TRACED, hitLine, hitsSummary, onlyErrors, PIECES_TRACED, pieceLine, firstLine } from '../airplay/hits.ts';
import { describeFirewall, firewallWhy, FW_NOT_KNOWN, type FirewallWhy, type FwState } from '../../system/firewall.ts';

export type Phase = 'connecting' | 'launching' | 'loading' | 'playing';
/** How a play ended, in fixed words (the page's, State now's and the report's). */
export type PlayEnd =
  | 'ended' // the device stopped playing by itself (the film's end, or its own remote)
  | 'stopped' // the owner's stop
  | 'interrupted' // another phone or app took the TV
  | 'stopped_on_device' // stopped on the TV itself (its remote's Stop, Back or Home)
  | 'paused_too_long' // a converted film paused on the TV past the limit: ended there, to go on from where it stopped
  | 'not_known' // Core restarted meanwhile
  | 'not_found' // the device was not found at home
  | 'plex_no_answer'
  | 'plex_no_file'
  | 'plex_cannot_prepare' // Plex said it cannot convert this film for the device (its decision, before anything is sent)
  | 'launch_failed' // the device did not start its player
  | 'device_refused' // the device said no to the film
  | 'never_started' // it took the film, asked Core for it, and never played it
  | 'device_never_asked' // it took the film but never asked Core for it (something keeps it out: the firewall?)
  | 'device_got_errors' // it asked Core for the film and got only errors
  | 'device_error' // it said an error while playing
  | 'device_no_answer'
  | 'connection_lost'
  | 'took_too_long';

interface Job {
  phase: Phase;
  since: number;
  ratingKey?: string;
  startSec?: number;
  how?: StreamChoice['how'];
  posSec?: number;
  durSec?: number;
}
interface Last {
  at: number;
  end: PlayEnd;
  how?: StreamChoice['how'];
  subtitles?: boolean;
  playedSec?: number;
  /** For `device_got_errors`: the status Core answered it. */
  code?: number;
  /** For `device_never_asked`: what the Mac's firewall says about it; `copy_refused`: a copied picture it did not play. */
  why?: CastWhy;
  steps: string[];
}
export interface CastView {
  /** The subtitles' step before the play (docs 8.20), while it plays: `fixing`, `done` or `off`. */
  subtitles?: 'fixing' | 'done' | 'off' | null;
  phase: Phase | null;
  since: number | null;
  how: StreamChoice['how'] | null;
  positionSec: number | null;
  durationSec: number | null;
  paused: boolean;
  last: { at: number; end: PlayEnd; code?: number; why?: CastWhy } | null;
}
/** Why a play ended, beyond its end: the firewall's word, or `copy_refused` (its next film gets Plex's picture). */
export type CastWhy = FirewallWhy | 'copy_refused';
/**
 * A device that did not play a copied picture twice, on two plays within `COPY_REFUSED_MS`, is given Plex's picture
 * for that long (then copied again). Only a device of an unknown model (`tv`): Google's own players are promised the
 * copied picture, and a device that is its own screen already gets Plex's (review of the backlog: one failed play made
 * the Streamer convert every film, HEVC included, for 30 days).
 */
const COPY_REFUSED_MS = 7 * 24 * 3600_000;
/** `cast.copyRefused`, per device: when its copied plays failed (within the window), and until when it is marked. */
interface CopyMark {
  fails: number[];
  until: number | null;
}
/** Google's own models, printed in a trace only when a device says one of them exactly (a model can carry a name). */
const PRINTED_MODELS = new Set(['Chromecast', 'Chromecast Ultra', 'Chromecast with Google TV', 'Google TV Streamer', 'Google Nest Hub', 'Google Nest Hub Max', 'Pixel Tablet', 'Google Pixel Tablet']);
const FORM_TRACE: Record<string, string> = { player: 'a player plugged into a TV', tablet: 'a tablet (its own screen)', display: 'a hub (its own screen)', phone: 'a phone (its own screen)', tv: 'a TV with Google Cast, or a model not known' };

export interface CastDeps {
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  /** Where the device's Cast port is now (a fresh look) and its model as it says it; null: not found at home. Never printed. */
  target: (device: string) => Promise<{ host: string; port: number; model: string | null; caps?: number | null } | null>;
  /** Plex's item (its media, kept position and subtitle files); null when Plex did not answer. */
  /**
   * Plex's details of the title, read after its subtitle choice was mended (docs 8.20). `subtitles` is told when the
   * play waits for Plex to fix them (`fixing`, up to 30 s), and how that ended (`done`, or `off`: none for this play).
   */
  meta: (ratingKey: string, subtitles?: (s: 'fixing' | 'done' | 'off') => void) => Promise<PlexMeta | null>;
  /** The text of a subtitles file on Plex (`/library/streams/<id>`); null when it could not be read. */
  subtitles: (path: string) => Promise<string | null>;
  timeline: (ratingKey: string, state: 'playing' | 'paused' | 'stopped', timeMs: number, durationMs: number, session: string) => Promise<void>;
  /** Plex's decision on the HLS question, asked as the session's client (null: no answer). */
  decide?: (path: string, client: string) => Promise<Decision | null>;
  stopConversion: (session: string) => Promise<void>;
  /** The path to the screen walked first (tv/screenpath.ts: the TV on, its input, the switcher); never stops the play. */
  path?: (device: string) => Promise<unknown>;
  handles: StreamHandles;
  /** Core's port: the film's address is `http://<address the device was reached from>:<port>/api/cast/stream/…`. */
  port: number;
  /** The Mac's firewall, read (never changed): asked when a device never asked Core for its film. */
  firewall?: () => Promise<FwState>;
  /** Whether a title is the self-test's film (tv/selftest.ts): its run puts Plex's place back itself. */
  isTest?: (ratingKey: string) => boolean;
  /** Keeps the chosen subtitle or sound track in Plex for the title's file (as the LG way does). */
  setStreams?: (partId: number, s: { subtitleStreamID?: number; audioStreamID?: number }) => Promise<void>;
  /** "Turn off the TV": offered only when the device has a path to the screen (an LG TV, section 10.32). */
  canTurnOff?: (device: string) => boolean;
  /** Turns off the TV of the device's path to the screen; true when the TV took it. */
  turnOff?: (device: string) => Promise<boolean>;
  /** What the screen of the device's path shows now (ScreenPaths.shows): its input, another, off, or could not tell. */
  pathShown?: (device: string) => Promise<'input' | 'other' | 'off' | 'unknown'>;
  /** The LG TV of the device's path, for the mini player's volume (tv/pathvolume.ts by device); none: no path. */
  lgVolume?: DirectLgVolume;
  log?: (line: string) => void;
}
/** The LG volume as the plays use it (a PathVolume by the player's path key). */
export interface DirectLgVolume {
  has: (device: string) => boolean;
  level: (device: string) => LgVol | null;
  refresh: (device: string) => void;
  act: (device: string, act: VolAct) => Promise<{ ok: true; volume: LgVol } | { ok: false; error: VolError }>;
}

// Room for the first steps and the counts at the end (requests, stalls, the relay by minute).
const KEPT_STEPS = 60;
/** The walk of the path to the screen, at most (its own steps have their limits: TV 35 s, input 8 s, switcher 3 s). */
const PATH_MS = 50_000;
export const CAST_LIMITS = {
  stepMs: 8000,
  /** From the tap to the device playing: the look, Plex, the subtitles, the device's launch and load. */
  sendMs: 90_000,
  /** The device's own loading, once it took the film. */
  loadMs: 60_000,
  /** Paused on the TV this long, its position still: Plex is told "stopped" (viewing mode ends); the play is still followed. */
  pausedMs: 20 * 60_000,
  /** Two readings that the TV left the film count only this far apart: one short flicker is one reading. */
  awayApartMs: 5000,
  /**
   * Buffering this long while it asks Core for nothing (item 2, the owner on Nov 19: after Home on the Streamer its
   * player went on in the background, said BUFFERING for minutes and asked for no piece): it left the film.
   */
  backgroundMs: 60_000,
  /** A device that took the film asks Core for it within this long, or it never will (something keeps it out). */
  askMs: 20_000,
  pollMs: 3000,
  timelineMs: 10_000,
  missesAllowed: 4,
  handleMs: 120_000,
};

/** Plex's session (its conversion, its "continue watching") for this device's plays. */
export const sessionOf = (device: string) => `cineharbor-cast-${device}`;
/** The handle's owner in the relay: a Cast device, never mixed with an Apple TV's. */
const owner = (device: string) => `cast:${device}`;
const TRACK = '/subtitles.vtt';

/** A title chosen while another plays on the device (item 1): saved first, started once the one playing has ended. */
interface Next {
  ratingKey: string;
  from: 'kept' | 'start';
  since: number;
}
interface Running {
  /** The subtitles' step before the play (docs 8.20): Plex fixing them, done, or none for this play. */
  subtitles?: 'fixing' | 'done' | 'off';
  device: string;
  /** Its end was said (an end is said once: a play stopped for another title must not end the next one's job). */
  ended?: boolean;
  /** Its subtitle tracks (in the LOAD's order), the one on (Plex's stream id), its sound tracks, its file's part. */
  tracks?: (TextTrack & { path: string })[];
  activeSub?: number | null;
  audio?: { streamId: number; label: string; selected: boolean }[];
  partId?: number | null;
  /** The LOAD as made (another sound loads it again from where it is). */
  loadAt0?: ((startSec: number) => CastLoad) | null;
  /** A load again is under way: the loop waits, its answers are of neither film. */
  reloading?: boolean;
  /** A sound change is under way (one at a time). */
  changing?: boolean;
  /** A subtitle change the TV did not answer: its next status of the tracks (after this count) says what it shows. */
  subCheck?: number | null;
  /** The volume level asked last, while requests are out (the next tap counts from it), and how many are out. */
  volAsked?: number | null;
  volOut?: number;
  stopping?: Promise<unknown>;
  /** The title it plays (Plex's key), and when `info` was heard. */
  ratingKey?: string;
  infoAt?: number;
  off: boolean;
  stop: boolean;
  session: CastSession | null;
  info: CastInfo | null;
  steps: string[];
  handled?: boolean;
  /** When the load went out: the device's requests are timed from it. */
  loadAt?: number | null;
  /** The device's stalls while it plays (counted at the end). */
  stalls?: Stalls;
  /** The film's picture went as it is (the file, or copied in Plex's HLS): a device that never plays it is noted. */
  copied?: boolean;
  /** What the device is (tv/devices.ts castForm), from its model at this play's look. */
  form?: CastForm;
}

/** A play the mini player lists (tv/directnow.ts): read from Core's own state, never asked of the device by a page. */
export interface DirectNow {
  device: string;
  ratingKey: string;
  state: 'playing' | 'paused' | 'buffering';
  /** The film's position (seconds) when last heard, at `at` (epoch ms); its length when said. */
  positionSec: number | null;
  durationSec: number | null;
  at: number;
  /** The mini player's choices for this play, as for an LG TV's: subtitle tracks, sound tracks (id: Plex's stream). */
  subtitles?: { id: number; label: string; selected: boolean }[];
  audio?: { id: number; label: string; selected: boolean }[];
  /** The device's volume (0 to 100) when it says it; whether volume and "Turn off the TV" are offered. */
  volume?: { level: number; muted: boolean } | null;
  canVolume?: boolean;
  /** The device's own volume is fixed and there is no LG to change it on: the mini player says it is set on the TV. */
  volumeFixed?: boolean;
  canPower?: boolean;
}
export type DirectAction = 'play' | 'pause' | 'seek' | 'skip' | 'stop' | 'subtitle' | 'audio' | 'volume' | 'mute' | 'power';

export class CastVideo {
  limits = { ...CAST_LIMITS };
  private running = new Map<string, Running>();
  private stopped = false;
  now: () => number = Date.now;
  /** The session's start (tests may replace it). */
  connect = CastSession.start;

  constructor(private d: CastDeps) {}

  private jobs(): Record<string, Job> {
    const j = this.d.state.get<Record<string, Job>>('cast.job');
    return j && typeof j === 'object' ? j : {};
  }
  private setJob(device: string, job: Job | null): void {
    const all = { ...this.jobs() };
    if (job) all[device] = job;
    else delete all[device];
    this.d.state.set('cast.job', all);
  }
  /** The titles chosen while another played, by device (`cast.next`): the next play's intent, saved before the stop. */
  private nexts(): Record<string, Next> {
    const n = this.d.state.get<Record<string, Next>>('cast.next');
    return n && typeof n === 'object' ? n : {};
  }
  private setNext(device: string, next: Next | null): void {
    const all = { ...this.nexts() };
    if (next) all[device] = next;
    else delete all[device];
    this.d.state.set('cast.next', all);
  }
  private lasts(): Record<string, Last> {
    const l = this.d.state.get<Record<string, Last>>('cast.last');
    return l && typeof l === 'object' ? l : {};
  }
  private count(what: PlayEnd | 'plays'): void {
    try {
      const c = { ...(this.d.state.get<Record<string, number>>('cast.counts') ?? {}) };
      c[what] = (c[what] ?? 0) + 1;
      this.d.state.set('cast.counts', c);
    } catch {
      /* counts only */
    }
  }
  private log(line: string): void {
    this.d.log?.(`Google Cast: ${line}`);
  }

  /** After a restart: a saved play is never carried on; said as "not known", with Plex told the last position heard. */
  recover(): void {
    // A title chosen while another played, cut by the restart before it started: not started by itself now (the owner
    // chose it minutes ago, maybe from a page that is gone); the end of the one it replaced says the restart.
    try {
      if (Object.keys(this.nexts()).length) this.d.state.set('cast.next', {});
    } catch {
      /* the next start tries again */
    }
    for (const [device, job] of Object.entries(this.jobs())) {
      try {
        this.endLast(device, { at: this.now(), end: 'not_known', ...(job.how ? { how: job.how } : {}), steps: ['Core restarted while this play was going on: whether the TV still plays it is not known'] });
        this.count('not_known');
        // A self-test's play: its run puts Plex's place of the film back; telling Plex the test's last place would undo it.
        if (job.ratingKey && !this.d.isTest?.(job.ratingKey) && typeof job.posSec === 'number' && typeof job.durSec === 'number') this.d.timeline(job.ratingKey, 'stopped', job.posSec * 1000, job.durSec * 1000, sessionOf(device)).catch(() => {});
        if (job.how === 'hls') this.d.stopConversion(sessionOf(device)).catch(() => {});
        this.setJob(device, null);
      } catch {
        /* the next start tries again */
      }
    }
  }
  /** Core stopping: every session closed; the saved jobs stay, and the next start says them as "not known". */
  stop(): void {
    this.stopped = true;
    for (const r of this.running.values()) {
      r.off = true;
      r.session?.close();
    }
  }

  view(device: string): CastView {
    const job = this.jobs()[device];
    const run = this.running.get(device);
    const last = this.lasts()[device];
    // Another title chosen: the page follows that one, sending, while the one playing is stopped for it.
    const next = this.nexts()[device];
    if (next && job) return { phase: 'connecting', since: next.since, how: null, positionSec: null, durationSec: null, paused: false, last: last ? { at: last.at, end: last.end, ...(typeof last.code === 'number' ? { code: last.code } : {}), ...(last.why ? { why: last.why } : {}) } : null };
    return {
      phase: job?.phase ?? null,
      since: job?.since ?? null,
      how: job?.how ?? null,
      positionSec: run?.info?.positionSec ?? null,
      durationSec: run?.info?.durationSec ?? null,
      paused: run?.info?.state === 'paused',
      subtitles: run?.subtitles ?? null,
      last: last ? { at: last.at, end: last.end, ...(typeof last.code === 'number' ? { code: last.code } : {}), ...(last.why ? { why: last.why } : {}) } : null,
    };
  }
  summary(): { jobs: { device: string; phase: Phase; since: number }[]; running: number; handles: number; counts: Record<string, number>; copyRefused?: number; copyRefusedUntil?: number; lasts: Last[]; following: { steps: string[] }[] } {
    return {
      // The plays followed now, with their steps so far: a report taken in the middle of a play shows what the TV says.
      following: [...this.running.values()].map((r) => ({ steps: [...r.steps] })),
      jobs: Object.entries(this.jobs()).map(([device, j]) => ({ device, phase: j.phase, since: j.since })),
      running: this.running.size,
      handles: this.d.handles.count,
      counts: { ...(this.d.state.get<Record<string, number>>('cast.counts') ?? {}) },
      // Devices given Plex's picture now, after a copied one they did not play (backlog item 9).
      copyRefused: Object.keys(this.marks()).filter((dev) => this.copyRefused(dev)).length,
      ...((u) => (u.length ? { copyRefusedUntil: Math.max(...u) } : {}))(Object.entries(this.marks()).filter(([dev]) => this.copyRefused(dev)).map(([, m]) => m.until!)),
      lasts: Object.values(this.lasts()).sort((a, b) => b.at - a.at),
    };
  }
  isRunning(device: string): boolean {
    return this.running.has(device);
  }
  /**
   * Sound on the phone (tv/phonesound.ts): the title this device plays as Core follows it. Null: no play there (Core
   * follows none, or it is stopping; after a restart Core follows none, which is the truth: its controls are gone too).
   * Undefined: the play is starting and its title is not set yet.
   */
  soundPlay(device: string): { ratingKey: string } | null | undefined {
    const r = this.running.get(device);
    if (!r || r.stop || r.off) return null;
    return r.ratingKey ? { ratingKey: r.ratingKey } : undefined;
  }
  /** The device's last reading of where it is (ms of the film), when it is on the film. */
  soundPosition(device: string): { state: 'playing' | 'paused' | 'buffering'; positionMs: number; at: number } | null {
    const r = this.running.get(device);
    const i = r?.info;
    if (!r || !i || i.positionSec === null || !(i.state === 'playing' || i.state === 'paused' || i.state === 'buffering')) return null;
    return { state: i.state, positionMs: i.positionSec * 1000, at: r.infoAt ?? this.now() };
  }
  /** While the sound is on the phone the device is asked where it is every second, not every three (set by the server). */
  quickFor: (device: string) => boolean = () => false;

  /**
   * The owner's "Play on <TV> (Google Cast)": from Plex's kept position, or from the start. Saved first; answers at once.
   * A title chosen while another plays or is being sent there (item 1: no "stop it first"): it is saved as the next, the
   * one playing is stopped, and the next starts once that one has ended (its own steps all have their limits). A later
   * choice takes the place of an earlier next. One play per device all the same (rule 4).
   */
  play(device: string, ratingKey: unknown, from: unknown): { ok: true; since: number } | { ok: false; error: 'busy' | 'already_playing' | 'bad_item' | 'store_failed' | 'stopping' } {
    if (typeof ratingKey !== 'string' || !/^\d{1,12}$/.test(ratingKey) || (from !== 'kept' && from !== 'start')) return { ok: false, error: 'bad_item' };
    if (this.stopped) return { ok: false, error: 'stopping' };
    const old = this.running.get(device);
    // The same title again (a second tap, the other device): it already plays or is being sent there, nothing restarts.
    if (old && !old.stop && old.ratingKey === ratingKey) return { ok: false, error: 'already_playing' };
    if (old) {
      const since = this.now();
      try {
        this.setNext(device, { ratingKey, from, since });
      } catch {
        return { ok: false, error: 'store_failed' };
      }
      if (!old.stop) old.steps.push('another title was chosen for this TV: this play is stopped for it');
      this.halt(old);
      this.log('a play: another title chosen; the one going on is stopped first');
      return { ok: true, since };
    }
    // A job saved with no play going on (a restart not yet recovered): nothing is known of the device yet.
    if (this.jobs()[device]) return { ok: false, error: 'busy' };
    return this.start(device, ratingKey, from === 'kept');
  }
  private start(device: string, ratingKey: string, kept: boolean): { ok: true; since: number } | { ok: false; error: 'store_failed' } {
    const since = this.now();
    try {
      this.setJob(device, { phase: 'connecting', since, ratingKey });
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    const run: Running = { device, off: false, stop: false, session: null, info: null, steps: [] };
    this.running.set(device, run);
    this.count('plays');
    this.log('a play: connecting');
    this.runPlay(run, ratingKey, kept).catch(() => this.endPlay(run, 'took_too_long', {}));
    return { ok: true, since };
  }
  /** The plays that play now (the device took the film and was heard), for the mini player. */
  nowList(): DirectNow[] {
    const out: DirectNow[] = [];
    for (const r of this.running.values()) {
      const i = r.info;
      if (!r.session || r.stop || !i || !r.ratingKey || !(i.state === 'playing' || i.state === 'paused' || i.state === 'buffering')) continue;
      const vol = r.session.volume;
      this.settleSubtitles(r);
      out.push({
        device: r.device,
        ratingKey: r.ratingKey,
        state: i.state,
        positionSec: i.positionSec,
        durationSec: i.durationSec,
        at: r.infoAt ?? this.now(),
        subtitles: (r.tracks ?? []).map((t) => ({ id: t.streamId, label: t.label, selected: t.streamId === r.activeSub })),
        // Another sound only by Plex's conversion (it is converted again from where the film is); not for the file as it is.
        audio: (r.audio ?? []).length > 1 ? r.audio!.map((a) => ({ id: a.streamId, label: a.label, selected: a.selected })) : [],
        ...this.volumeOf(r.device, vol),
        canPower: this.d.canTurnOff?.(r.device) ?? false,
      });
    }
    return out;
  }
  /**
   * The mini player's controls on a play by Google Cast: Pause, Play, a jump to a place (`seek`, ms) or by seconds
   * (`skip`, from where the device was last heard, moved on by the time since while it plays), and Stop.
   */
  async command(device: string, action: DirectAction, value?: unknown, ratingKey?: string): Promise<{ ok: boolean; note?: 'already_off'; volume?: LgVol; error?: 'not_playing' | 'bad_value' | 'device_no_answer' | 'other_title' | 'not_here' | 'plex_no_answer' | 'tv_unreachable' | 'busy' | 'tv_shows_other' | 'tv_not_read' | 'tv_is_off' }> {
    const run = this.running.get(device);
    if (!run || run.stop) return { ok: false, error: 'not_playing' };
    // A page that shows another title (out of date, or another device's) acts on nothing: never on a newer play.
    if (ratingKey !== undefined && run.ratingKey !== ratingKey) return { ok: false, error: 'other_title' };
    if (action === 'stop') return this.stopPlay(device);
    if (action === 'power') return this.turnOff(device);
    if (!run.session) return { ok: false, error: 'not_playing' };
    if (action === 'subtitle') return this.subtitle(run, Number(value));
    if (action === 'audio') return this.sound(run, Number(value));
    if ((action === 'volume' || action === 'mute') && this.d.lgVolume?.has(device)) return this.lgVolume(run, action, value);
    if (action === 'volume' || action === 'mute') {
      const v = run.session.volume;
      if (!v || v.fixed) return { ok: false, error: 'not_here' };
      // Taps quicker than the TV's answers count from the level asked last, not the one heard (each would say the same).
      const from = run.volOut && run.volAsked != null ? run.volAsked : v.level;
      const want = action === 'mute' ? { muted: value === true } : { level: Math.round(Math.min(1, Math.max(0, value === 'up' ? from + 0.05 : value === 'down' ? from - 0.05 : Number(value) / 100)) * 100) / 100 };
      if (action === 'volume' && !Number.isFinite(want.level)) return { ok: false, error: 'bad_value' };
      if (want.level !== undefined) run.volAsked = want.level;
      run.volOut = (run.volOut ?? 0) + 1;
      let ok: boolean;
      try {
        ok = await run.session.setVolume(want, this.limits.stepMs);
      } finally {
        run.volOut--;
        if (!run.volOut) run.volAsked = null;
      }
      return ok ? { ok: true } : { ok: false, error: 'device_no_answer' };
    }
    let ok: boolean;
    if (action === 'pause' || action === 'play') ok = await run.session.control(action === 'pause' ? 'PAUSE' : 'PLAY', this.limits.stepMs);
    else {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: 'bad_value' };
      const i = run.info;
      const here = (i?.positionSec ?? 0) + (i?.state === 'playing' ? Math.max(0, this.now() - (run.infoAt ?? this.now())) / 1000 : 0);
      // Never past the film's length or before its start.
      const len = i?.durationSec ?? null;
      const to = Math.min(len ?? Infinity, Math.max(0, action === 'seek' ? n / 1000 : here + n));
      ok = await run.session.control('SEEK', this.limits.stepMs, to);
      // Taken: the place is the one asked until the device is heard again (a second jump counts from there).
      if (ok && run.info) {
        run.info = { ...run.info, positionSec: to };
        run.infoAt = this.now();
      }
    }
    return ok ? { ok: true } : { ok: false, error: 'device_no_answer' };
  }
  /**
   * For the self-test of the ways to watch (tv/selftest.ts): whether the Hebrew track went with the film and whether the
   * device has it on now, as it last said; null: no play.
   */
  subtitlesNow(device: string): 'on' | 'off' | 'no_file' | null {
    const run = this.running.get(device);
    if (!run?.session || run.stop) return null;
    // The Hebrew track among those sent (numbered from 1 in the LOAD, as the TV numbers them), and what the TV says it
    // shows: its own last word (a status of this film), never Core's choice.
    const he = (run.tracks ?? []).findIndex((t) => t.language === 'he');
    if (he < 0) return 'no_file';
    const on = run.session.tracksOn.seq ? run.session.tracksOn.ids : undefined;
    return on === undefined ? null : on.includes(he + 1) ? 'on' : 'off';
  }
  /** The self-test's sound (tv/selftest.ts): the device's own, muted now? Null: no play, or no answer. */
  async readMuted(device: string): Promise<boolean | null> {
    const run = this.running.get(device);
    if (!run?.session || run.stop) return null;
    return (await run.session.volumeAsk(null, this.limits.stepMs))?.muted ?? null;
  }
  /**
   * The self-test's sound muted or not: through the play's session while it plays, else (after it, or after a restart)
   * on a connection of its own to the receiver (a fresh look for it). Whether the device took it.
   */
  async setMuted(device: string, muted: boolean): Promise<boolean> {
    const run = this.running.get(device);
    if (run?.session && !run.stop && !run.session.ended) {
      const v = await run.session.volumeAsk(muted, this.limits.stepMs);
      return !!v && v.muted === muted;
    }
    const where = await this.d.target(device).catch(() => null);
    if (!where) return false;
    return CastSession.volumeOnce({ host: where.host, port: where.port, muted, stepMs: this.limits.stepMs });
  }
  /**
   * The mini player's volume of a play: the LG TV's of the device's path when there is one (its own number, 0 to 100);
   * else the device's own (0 to 1 shown as 0 to 100), unless it is fixed: then none, and a line says so.
   */
  private volumeOf(device: string, vol: CastSession['volume']): Pick<DirectNow, 'volume' | 'canVolume' | 'volumeFixed'> {
    const lg = this.d.lgVolume;
    if (lg?.has(device)) {
      lg.refresh(device);
      return { volume: lg.level(device), canVolume: true };
    }
    if (vol?.fixed) return { volume: null, canVolume: false, volumeFixed: true };
    return { volume: vol ? { level: Math.round(vol.level * 100), muted: vol.muted } : null, canVolume: !!vol };
  }
  /** A volume tap on the LG TV of the device's path: one step, or the mute; the TV's own level back. */
  private async lgVolume(run: Running, action: 'volume' | 'mute', value: unknown): Promise<{ ok: boolean; volume?: LgVol; error?: VolError | 'bad_value' | 'not_playing' }> {
    const act: VolAct | null = action === 'mute' ? { mute: value === true } : value === 'up' || value === 'down' ? value : null;
    if (!act) return { ok: false, error: 'bad_value' };
    const r = await this.d.lgVolume!.act(run.device, act);
    // Rule 3: the play may have ended while the TV was asked; the TV's volume changed all the same, and is said.
    if (!r.ok) return r;
    return { ok: true, volume: r.volume };
  }
  /** The owner's Stop: the play is stopped, and a title chosen meanwhile is not started (he stopped the TV). */
  stopPlay(device: string): { ok: boolean; error?: 'not_playing' } {
    const run = this.running.get(device);
    if (!run) return { ok: false, error: 'not_playing' };
    try {
      if (this.nexts()[device]) this.setNext(device, null);
    } catch {
      /* the play is stopped all the same */
    }
    this.halt(run);
    return { ok: true };
  }
  private halt(run: Running): void {
    if (run.stop) return;
    run.stop = true;
    run.stopping = run.session?.stop(this.limits.stepMs).catch(() => false);
  }

  /** A subtitle track on (Plex's stream id; 0: off): switched on the TV among the film's tracks, kept in Plex. */
  private async subtitle(run: Running, id: number): Promise<{ ok: boolean; error?: 'bad_value' | 'device_no_answer' }> {
    const tracks = run.tracks ?? [];
    const at = id === 0 ? -1 : tracks.findIndex((t) => t.streamId === id);
    if (!Number.isInteger(id) || (id !== 0 && at < 0)) return { ok: false, error: 'bad_value' };
    const session = run.session!;
    const seq = session.tracksOn.seq;
    const ok = await session.editTracks(at < 0 ? [] : [at + 1], this.limits.stepMs);
    if (!ok) {
      // The TV may have switched all the same: what it shows is read from its next status (settleSubtitles).
      run.subCheck = Math.max(seq, session.tracksOn.seq);
      return { ok: false, error: 'device_no_answer' };
    }
    run.subCheck = null;
    run.activeSub = at < 0 ? null : id;
    run.steps.push(at < 0 ? 'the subtitles turned off from the mini player' : `the subtitles changed from the mini player (${tracks[at].language})`);
    if (run.partId != null) this.d.setStreams?.(run.partId, { subtitleStreamID: id }).catch(() => run.steps.push('Plex did not keep the subtitles chosen (no answer)'));
    return { ok: true };
  }

  /**
   * Another sound track (Plex's stream id): only by Plex's conversion. Kept in Plex first (the conversion reads it),
   * the conversion ended, and the film loaded again on the same player from where it is: the same play goes on.
   */
  private async sound(run: Running, id: number): Promise<{ ok: boolean; error?: 'bad_value' | 'not_here' | 'plex_no_answer' | 'device_no_answer' | 'not_playing' | 'busy' }> {
    const audio = run.audio ?? [];
    if (audio.length < 2 || !run.loadAt0 || run.partId == null || !this.d.setStreams) return { ok: false, error: 'not_here' };
    if (!audio.some((a) => a.streamId === id)) return { ok: false, error: 'bad_value' };
    // One change at a time: a second would stop the conversion the first has just begun again.
    if (run.changing) return { ok: false, error: 'busy' };
    run.changing = true;
    // Rule 3: after each wait, the play may be over (a Stop, Core stopping, a newer play, the TV's own end).
    const over = () => run.stop || run.off || this.running.get(run.device) !== run || !run.session || run.session.ended || !!run.session.endedBy;
    try {
      const ok = await this.d.setStreams(run.partId, { audioStreamID: id }).then(() => true, () => false);
      if (over()) return { ok: false, error: 'not_playing' };
      if (!ok) return { ok: false, error: 'plex_no_answer' };
      // Plex keeps it now, whatever the TV does next: the mini player shows what Plex holds.
      for (const a of audio) a.selected = a.streamId === id;
      const i = run.info;
      const paused = i?.state === 'paused';
      const from = Math.max(0, Math.floor((i?.positionSec ?? 0) + (i?.state === 'playing' ? Math.max(0, this.now() - (run.infoAt ?? this.now())) / 1000 : 0)));
      run.reloading = true;
      await this.d.stopConversion(sessionOf(run.device)).catch(() => {});
      if (over()) return { ok: false, error: 'not_playing' };
      // The old film's end said during the LOAD is the change's own doing and ends nothing (the session ignores it);
      // an end said before the LOAD goes out stops the change (above), and the play ends as that end.
      const loaded = await run.session!.reload({ ...run.loadAt0(from), autoplay: !paused }, this.limits.stepMs);
      if (!loaded) {
        if (over()) return { ok: false, error: 'not_playing' };
        run.steps.push('Plex keeps the new sound, but the TV did not take the film again');
        return { ok: false, error: 'device_no_answer' };
      }
      run.steps.push(`the sound changed: loaded again from ${from} s${paused ? ', paused' : ''}`);
      return { ok: true };
    } finally {
      run.reloading = false;
      run.changing = false;
    }
  }

  /** After a subtitle change the TV did not answer: what its next status says it shows is what the mini player shows. */
  private settleSubtitles(r: Running): void {
    if (r.subCheck == null || !r.session || r.session.tracksOn.seq <= r.subCheck) return;
    const on = r.session.tracksOn.ids.map((n) => r.tracks?.[n - 1]?.streamId).find((x) => x !== undefined);
    r.activeSub = on ?? null;
    r.subCheck = null;
  }

  /** "Turn off the TV": the play stopped first (Plex told "stopped"), then the TV of the device's path to the screen. */
  private async turnOff(device: string): Promise<{ ok: boolean; note?: 'already_off'; error?: 'not_here' | 'not_playing' | 'tv_unreachable' | 'tv_shows_other' | 'tv_not_read' }> {
    if (!this.d.canTurnOff?.(device) || !this.d.turnOff) return { ok: false, error: 'not_here' };
    const run = this.running.get(device);
    // Only a screen that shows this device: on another input or app, or the switcher on another port (someone
    // watches something else), or not readable, neither the play is stopped nor the TV turned off.
    const shown = this.d.pathShown ? await this.d.pathShown(device).catch(() => 'unknown' as const) : 'unknown';
    if (shown === 'other') return { ok: false, error: 'tv_shows_other' };
    if (shown === 'unknown') return { ok: false, error: 'tv_not_read' };
    if (!run || run.stop || this.running.get(device) !== run) return { ok: false, error: 'not_playing' };
    // Already off: what the owner asked for is the viewing ended; the play is stopped, nothing is sent to the TV.
    if (shown === 'off') {
      this.stopPlay(device);
      return { ok: true, note: 'already_off' };
    }
    const stopped = this.stopPlay(device);
    if (!stopped.ok) return stopped;
    await run?.stopping;
    // The play's own end (Plex told "stopped" at the last place) before the TV goes dark.
    for (let i = 0; i < 50 && this.running.get(device) === run; i++) await new Promise((r) => setTimeout(r, 100).unref?.());
    const off = await this.d.turnOff(device).catch(() => false);
    return off ? { ok: true } : { ok: false, error: 'tv_unreachable' };
  }

  private phase(device: string, phase: Phase, more: Partial<Job> = {}): void {
    try {
      const j = this.jobs()[device];
      if (j) this.setJob(device, { ...j, ...more, phase });
    } catch {
      /* a restart says it as not known either way */
    }
  }
  private trace(steps: string[]): (line: string) => void {
    return (line) => void (steps.length < 200 && steps.push(line));
  }

  private async runPlay(run: Running, ratingKey: string, kept: boolean): Promise<void> {
    const trace = this.trace(run.steps);
    const device = run.device;
    run.ratingKey = ratingKey;
    // The path to the screen first (screen-path-1), within its own limits; the send's time starts after it.
    if (this.d.path) {
      const walked = await Promise.race([this.d.path(device).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), PATH_MS).unref?.())]);
      trace(walked ? 'the path to the screen was walked' : 'the path to the screen could not be walked: going on');
    }
    const deadline = this.now() + this.limits.sendMs;
    const left = () => Math.max(1, deadline - this.now());
    const within = <T>(p: Promise<T>, fallback: T) => Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), left()).unref?.())]);
    // Rule 3: after each wait, a stop or Core stopping is looked at before anything more is sent.
    const cut = () => run.off || run.stop;
    const where = await within(this.d.target(device), null);
    if (cut()) return this.endPlay(run, run.off ? 'not_known' : 'stopped', {});
    if (!where) return this.endPlay(run, 'not_found', {});
    const meta = await within(
      this.d.meta(ratingKey, (x) => {
        run.subtitles = x;
        trace(x === 'fixing' ? "Plex is fixing the title's subtitles first (a chosen file is gone): 30 s at most" : x === 'off' ? 'Plex had not fixed the subtitles in time: this play goes with none' : "Plex fixed the title's subtitles");
      }),
      null,
    );
    if (cut()) return this.endPlay(run, run.off ? 'not_known' : 'stopped', {});
    if (!meta) return this.endPlay(run, 'plex_no_answer', {});
    // Plex's kept position, unless it is at the very end (the credits): then from the start, as Plex itself does.
    const durMs = typeof meta.duration === 'number' ? meta.duration : 0;
    const keptMs = typeof meta.viewOffset === 'number' && (!durMs || meta.viewOffset < durMs * 0.95) ? meta.viewOffset : 0;
    const startSec = kept ? Math.floor(keptMs / 1000) : 0;
    // What the device is (its model, its capability bits) and how the picture goes (backlog item 9), in fixed words.
    trace(`the device: ${FORM_TRACE[castForm(where.model)]}; model ${where.model && PRINTED_MODELS.has(where.model) ? where.model : where.model ? 'not printed' : 'not said'}; capabilities ${typeof where.caps === 'number' ? where.caps : 'not said'}`);
    const convert = this.copyRefused(device);
    const choice = chooseCastStream(meta, ratingKey, startSec, sessionOf(device), where.model, { convert });
    if (!choice) return this.endPlay(run, 'plex_no_file', {});
    trace(`the film: ${choice.how === 'direct' ? 'the file as it is' : "Plex's HLS"} (${choice.why}), from ${startSec ? `${Math.round(startSec / 60)} min` : 'the start'}`);
    trace(`the picture: ${pictureWords(pictureOf(meta)) || 'not said by Plex'}; ${choice.picture === 'copied' ? 'copied as it is' : 'made anew by Plex'} (${choice.pictureWhy})`);
    run.copied = choice.picture === 'copied';
    run.form = castForm(where.model);
    // By HLS, Plex is asked first whether it can prepare the film (as for AirPlay): a refusal ends the play here, with
    // Plex's reason, and the device is given nothing.
    if (choice.how === 'hls' && choice.session && this.d.decide) {
      const said = await within(this.d.decide(choice.path, choice.session), null);
      for (const l of decisionLines(said)) trace(l);
      if (cut()) return this.endPlay(run, run.off ? 'not_known' : 'stopped', { how: choice.how });
      if (said && plexRefused(said)) return this.endPlay(run, 'plex_cannot_prepare', { how: choice.how });
    }
    // The start is said once, to the device (as for AirPlay): Plex's HLS runs from the film's 0 (Plex numbers a
    // conversion's pieces from its offset: a device told 0 of a conversion from 426 s got pieces of 188 bytes and
    // failed, 0.9.280), and the file as it is starts at 0 of the film too. Positions and the track's times are the film's.
    const deviceStart = startSec;
    const shift = 0;
    trace(choice.how === 'hls' ? `start: Plex's conversion from the film's 0, the device from ${startSec} s` : `start: the device from ${startSec} s`);
    const handleId = this.d.handles.open(owner(device), choice, this.limits.sendMs + this.limits.handleMs);
    run.handled = true;
    run.loadAt = null;
    // Every request of the device under its handle: the first few traced as they come, all of them counted at the end.
    let heard = 0;
    let pieces = 0;
    let firstTold = false;
    this.d.handles.watch(owner(device), (h, ended) => {
      if (ended) {
        if (h.kind === 'playlist' && typeof h.first === 'number' && !firstTold) {
          firstTold = true;
          trace(firstLine('device', h.first));
        }
        if (h.kind === 'piece' && ++pieces <= PIECES_TRACED) trace(pieceLine('device', h));
        return;
      }
      if (++heard > HITS_TRACED) return;
      trace(hitLine('device', h, run.loadAt ?? null, 'the load'));
      if (heard === HITS_TRACED) trace('more requests of the device are counted at the end, not each one');
    });
    // The title's text subtitles (each `.srt` Plex has for it), each Core's own WebVTT track under the same handle, the
    // Hebrew one on (else the one Plex has chosen), the others there to choose from the mini player. Not readable: left
    // out, and the trace says so.
    run.partId = partIdOf(meta);
    run.audio = choice.how === 'hls' ? audioTracks(meta) : [];
    const ready: (TextTrack & { path: string })[] = [];
    for (const t of textTracks(meta)) {
      const srt = await within(this.d.subtitles(t.path), null);
      if (cut()) return this.endPlay(run, run.off ? 'not_known' : 'stopped', { how: choice.how });
      const vtt = srt ? srtToVtt(srt, shift) : null;
      if (!vtt) {
        trace(t.language === 'he' ? 'the Hebrew subtitles could not be read: the film goes without them' : 'a subtitles file could not be read: left out');
        continue;
      }
      const path = ready.length ? `/subtitles-${ready.length + 1}.vtt` : TRACK;
      this.d.handles.attachText(owner(device), path, vtt);
      ready.push({ ...t, path });
    }
    run.tracks = ready;
    const chosen = textTracks(meta).length ? (meta.Media?.[0]?.Part?.[0]?.Stream ?? []).find((x) => x.streamType === 3 && x.selected)?.id : undefined;
    run.activeSub = ready.find((t) => t.language === 'he')?.streamId ?? ready.find((t) => t.streamId === chosen)?.streamId ?? null;
    const track = ready.some((t) => t.language === 'he');
    if (track) trace('the Hebrew subtitles go with it (a WebVTT track)');
    else if (!ready.length && !textTracks(meta).some((t) => t.language === 'he')) trace('no Hebrew subtitles file: the film goes without');
    if (ready.length > 1) trace(`${ready.length} subtitle tracks go with it, to choose from the mini player`);
    this.phase(device, 'connecting', { ratingKey, startSec, how: choice.how });
    const base = (here: string) => `http://${here.includes(':') ? `[${here}]` : here}:${this.d.port}/api/cast/stream/${handleId}`;
    let session: CastSession;
    // The start is kept: when the send's limit wins the race, a start still going on loads nothing (the load is made
    // only if the play is still on) and the session it may still bring is closed: no heartbeat left running.
    let over = false;
    const starting = this.connect({
      host: where.host,
      port: where.port,
      load: (here) => {
        if (over || cut()) throw new CastError('closed');
        run.loadAt = this.now();
        // Kept for a load again (another sound): the same address, the same tracks, the one on then, from where it is.
        run.loadAt0 = (from: number) => ({
          url: `${base(here)}${choice.path.split('?')[0]}`,
          contentType: choice.how === 'hls' ? 'application/x-mpegurl' : 'video/mp4',
          startSec: from,
          durationSec: choice.durationSec,
          hls: choice.how === 'hls',
          tracks: ready.map((t) => ({ url: `${base(here)}${t.path}`, language: t.language, name: t.label })),
          active: run.activeSub != null ? [ready.findIndex((t) => t.streamId === run.activeSub) + 1] : [],
        });
        return run.loadAt0(deviceStart);
      },
      stepMs: Math.min(this.limits.stepMs, left()),
      trace,
      step: (p) => this.phase(device, p),
    });
    try {
      session = await Promise.race([starting, new Promise<never>((_, reject) => setTimeout(() => reject(new CastError('device_no_answer')), left()).unref?.())]);
    } catch (err) {
      over = true;
      starting.then((x) => x.close(), () => {});
      const code = err instanceof CastError ? err.code : 'garbage';
      trace(`sending: ${code}`);
      const end: PlayEnd = code === 'launch_failed' ? 'launch_failed' : code === 'load_failed' ? 'device_refused' : code === 'device_no_answer' || code === 'closed' ? 'device_no_answer' : 'device_refused';
      return this.endPlay(run, run.off ? 'not_known' : run.stop ? 'stopped' : end, { how: choice.how, subtitles: track });
    }
    run.session = session;
    if (cut()) {
      if (!run.off) await session.stop(this.limits.stepMs);
      return this.endPlay(run, run.off ? 'not_known' : 'stopped', { how: choice.how, subtitles: track });
    }
    this.phase(device, 'playing', { ratingKey, startSec, how: choice.how });
    this.log('a play: the device took the film');
    await this.follow(run, session, ratingKey, choice, startSec, shift, track, trace);
  }
  /** While the device plays: its position every few seconds, Plex told it, and the end said in plain words. */
  private async follow(run: Running, session: CastSession, ratingKey: string, choice: StreamChoice, startSec: number, shift: number, subtitles: boolean, trace: (l: string) => void): Promise<void> {
    const device = run.device;
    const tookAt = this.now();
    let seen = false;
    let seenAt = 0;
    let misses = 0;
    let lastTold = 0;
    let pos = startSec;
    let dur = choice.durationSec ?? 0;
    // Every stall, as the device says it on its own (at once) and as its status is asked (every few seconds).
    const stalls = (run.stalls = new Stalls());
    const ref = () => run.loadAt ?? tookAt;
    const stall = (state: string, positionSec: number | null) => stalls.note(state, positionSec, this.now(), ref(), trace, () => minuteLine(this.d.handles.hitsFor(owner(device)), ref(), this.now()));
    session.onStatus = stall;
    const more = () => ({ how: choice.how, subtitles, ...(seen ? { playedSec: Math.round((this.now() - seenAt) / 1000) } : {}) });
    const tell = (state: 'playing' | 'paused' | 'stopped') => {
      if (!dur) return;
      // The place told is only ever the last one the TV said while it played or paused, and the length Plex's own:
      // a converted film's length as the TV says it is what Plex had converted so far, and "watched" would follow.
      if (state === 'stopped') trace(`Plex was told "stopped" at ${Math.round(pos)} s of ${Math.round(dur)} s`);
      this.d.timeline(ratingKey, state, pos * 1000, dur * 1000, sessionOf(device)).catch(() => trace('Plex was not told the position (no answer)'));
    };
    // The TV ended the play on its own (a status it sent, its player closed): said in fixed words, Plex told "stopped"
    // and nothing more, the conversion ended (by endPlay), at once.
    const endedOnTv = (by: NonNullable<CastSession['endedBy']>) => {
      const [end, words] = (
        {
          app_closed: ['stopped_on_device', "the TV closed its player (its remote's Back or Home)"],
          stopped_on_tv: ['stopped_on_device', 'the TV said the film was stopped there'],
          finished: ['ended', 'the TV said the film ended'],
          interrupted: ['interrupted', 'another phone or app took the TV'],
          other_media: ['interrupted', 'another film plays on the TV'],
          error: ['device_error', 'the device said an error'],
        } as const
      )[by];
      // "Ended" only near the film's real end: a player dropped in the background says FINISHED too (0.9.284).
      if (by === 'finished' && !nearEnd()) {
        trace(`the TV said the film ended, but it was at ${Math.round(pos)} s of ${Math.round(dur)} s: taken as stopped there`);
        if (seen) tell('stopped');
        session.close();
        return this.endPlay(run, 'stopped_on_device', more());
      }
      trace(words);
      if (seen) tell('stopped');
      session.close();
      return this.endPlay(run, end, more());
    };
    /** Within three minutes of the film's end (Plex's length), or its length not known. */
    const nearEnd = () => !dur || pos >= dur - 180;
    let nones = 0;
    let looks = 0;
    let onFilm = false;
    let screenSeq = 0;
    let awayReads = 0;
    let awayFirstAt = 0;
    /** The TV's readings of where it is, each new one once: away twice in a row, at least a few seconds apart, after
     *  it was seen on the film. A status the TV pushes and the answer to Core's own question a moment later are two
     *  readings of one moment: a soundbar or receiver waking can claim the input for a few hundred ms (re-check of
     *  71f65727). */
    const away = (): 'another input' | 'standby' | 'its home screen' | null => {
      const sc = session.screen;
      if (sc.seq === screenSeq) return null;
      screenSeq = sc.seq;
      if (!seen) return null;
      if (sc.input === true && sc.standby === false && sc.idle !== true) {
        onFilm = true;
        awayReads = 0;
        awayFirstAt = 0;
        return null;
      }
      const why = sc.standby === true ? 'standby' : sc.input === false ? 'another input' : sc.idle === true ? 'its home screen' : null;
      if (!why || !onFilm) {
        awayReads = 0;
        return null;
      }
      if (awayReads === 0) {
        awayReads = 1;
        awayFirstAt = this.now();
        return null;
      }
      if (this.now() - awayFirstAt < this.limits.awayApartMs) return null;
      return ++awayReads >= 2 ? why : null;
    };
    let pausedAt: number | null = null;
    let pausedPos: number | null = null;
    let released = false;
    /** Since when the device says BUFFERING without a break (null: it does not now). */
    let bufferingSince: number | null = null;
    for (;;) {
      if (run.off) return this.endPlay(run, 'not_known', more());
      // Another sound is being loaded on the TV: neither film's word is this play's end; wait for it.
      if (run.reloading) {
        bufferingSince = null;
        await new Promise((r) => setTimeout(r, this.limits.pollMs).unref?.());
        continue;
      }
      if (!run.stop && session.endedBy) return endedOnTv(session.endedBy);
      // The TV left the film without closing its player (another input, standby, its home screen): only once it was
      // seen on the film in this play and then said away in two readings in a row (check of 7320c681: a Streamer
      // behind a switcher, or with no CEC, says "not our input" all along; a TV waking says "standby" a moment).
      const left = !run.stop ? away() : null;
      if (left) {
        trace(`the TV left the film (${left})`);
        tell('stopped');
        session.close();
        return this.endPlay(run, 'stopped_on_device', more());
      }
      if (run.stop || session.ended) {
        if (!run.stop) trace('the connection to the device closed');
        if (seen) tell('stopped');
        session.close();
        return this.endPlay(run, run.stop ? 'stopped' : 'connection_lost', more());
      }
      // Where the TV is (its input, standby, its home screen): asked every third look, as it may not say it unasked.
      if (++looks % 3 === 0) await session.askReceiver(this.limits.stepMs).catch(() => false);
      if (run.off || run.stop || session.endedBy) continue;
      const info = await session.info(this.limits.stepMs).catch(() => null);
      if (run.off || run.stop || session.endedBy) continue;
      if (!info) {
        if (session.ended) continue;
        if (++misses >= this.limits.missesAllowed) {
          trace(`the device did not answer ${misses} times in a row`);
          if (seen) tell('stopped');
          session.close();
          return this.endPlay(run, 'device_no_answer', more());
        }
      } else {
        misses = 0;
        // The film's position: the device's own, plus where Plex's conversion began (HLS).
        if (info.positionSec !== null) info.positionSec += shift;
        run.info = info;
        run.infoAt = this.now();
        stall(info.state, info.positionSec);
        this.d.handles.extend(owner(device), this.limits.handleMs);
        if (info.state === 'idle' && info.idleReason === 'ERROR') {
          trace('the device said an error');
          if (seen) tell('stopped');
          await session.stop(this.limits.stepMs);
          session.close();
          return this.endPlay(run, 'device_error', more());
        }
        // Nothing playing in two answers in a row (a backstop for an end said no other way): the play is over.
        nones = info.state === 'none' ? nones + 1 : 0;
        if (info.state !== 'buffering') bufferingSince = null;
        if (info.state === 'idle' || info.state === 'none') {
          if ((seen && (info.state === 'idle' || nones >= 2)) || (info.state === 'idle' && info.idleReason)) {
            const why = info.idleReason === 'INTERRUPTED' ? 'interrupted' : nearEnd() || info.idleReason === 'CANCELLED' ? 'ended' : 'stopped_on_device';
            trace(why === 'interrupted' ? 'another phone or app took the TV' : why === 'stopped_on_device' ? `the device plays nothing any more, at ${Math.round(pos)} s of ${Math.round(dur)} s: taken as stopped there` : `the device plays nothing any more${info.idleReason ? ` (${info.idleReason.toLowerCase()})` : ''}`);
            if (seen) tell('stopped');
            session.close();
            return this.endPlay(run, why, more());
          }
          // Nothing asked of Core since the load, past the asking limit (or the loading one): it never reached Core.
          const since = run.loadAt ?? tookAt;
          if (!asked(this.d.handles.hitsFor(owner(device))).length && (this.now() - since >= this.limits.askMs || this.now() - tookAt > this.limits.loadMs)) {
            trace(`the device asked Core nothing within ${Math.round((this.now() - since) / 1000)} s of the load`);
            const fw = await this.readFirewall();
            trace(describeFirewall(fw));
            // A stop, Core stopping or the TV's own end while the firewall was read (rule 3): that end, not "never asked".
            if (run.off || run.stop || session.endedBy) continue;
            await session.stop(this.limits.stepMs);
            session.close();
            return this.endPlay(run, 'device_never_asked', { ...more(), why: firewallWhy(fw) });
          }
          if (this.now() - tookAt > this.limits.loadMs) {
            const bad = onlyErrors(this.d.handles.hitsFor(owner(device)));
            if (bad !== null) {
              trace(`the device asked Core for the film and got only errors (mostly ${bad})`);
              await session.stop(this.limits.stepMs);
              session.close();
              return this.endPlay(run, 'device_got_errors', { ...more(), code: bad });
            }
            trace(`the device did not start playing within ${Math.round(this.limits.loadMs / 1000)} s`);
            await session.stop(this.limits.stepMs);
            session.close();
            return this.endPlay(run, 'never_started', more());
          }
        } else if (info.state === 'buffering') {
          // Play was pressed and the TV is filling its buffer: a pause after it is a new pause, its time counted from
          // then (re-check of 71f65727: 19 minutes paused, play, paused again at the same place ended the play at once).
          pausedAt = null;
          pausedPos = null;
          bufferingSince ??= this.now();
          // Item 2 (the owner's reports of Nov 19, 03:09–03:11 UTC): after Home on the Streamer its player went on in
          // the background (the sound went on), said BUFFERING for over two minutes and asked Core for no piece at all.
          // A player that really fills its buffer asks for pieces (or holds one open while Plex prepares it): so
          // buffering this long with nothing asked of Core in that time is a player left in the background. The play
          // is ended there, and the device told to stop (its sound would go on).
          const long = this.now() - bufferingSince >= this.limits.backgroundMs;
          if (seen && long && !this.d.handles.activeWithin(owner(device), this.limits.backgroundMs)) {
            trace(`the device said BUFFERING for ${Math.round((this.now() - bufferingSince) / 1000)} s and asked Core for nothing in that time: its player was left in the background (its remote's Home): taken as stopped there`);
            tell('stopped');
            await session.stop(this.limits.stepMs);
            session.close();
            return this.endPlay(run, 'stopped_on_device', more());
          }
        } else if (info.state === 'playing' || info.state === 'paused') {
          bufferingSince = null;
          if (!seen) {
            seen = true;
            seenAt = this.now();
            trace(`the device plays (after ${Math.round((seenAt - tookAt) / 1000)} s)`);
            if (info.positionSec !== null) trace(`the first position the device said: ${Math.round(info.positionSec - shift)} s`);
            const refused = this.d.handles.refusedFor(owner(device));
            if (refused) trace(`the device asked ${refused} address(es) its film's address does not reach (refused)`);
          }
          if (info.positionSec !== null) pos = info.positionSec;
          // Plex's own length when it knows it (a converted film's length on the TV grows as Plex converts).
          if (info.durationSec && !choice.durationSec) dur = info.durationSec + shift;
          // Paused long on the TV, its position still (Google TV's Home pauses it in the background): Plex is told
          // "stopped" once, so viewing mode ends and nothing waits for this viewing; the play is still followed and,
          // played again, Plex hears it plays.
          if (info.state === 'paused' && info.positionSec === pausedPos) {
            if (pausedAt === null) pausedAt = this.now();
          } else {
            // Moved while paused after Plex was told "stopped": Plex is told the new place (still "stopped").
            if (released && info.state === 'paused') tell('stopped');
            pausedAt = info.state === 'paused' ? this.now() : null;
            pausedPos = info.positionSec;
            if (info.state !== 'paused') released = false;
          }
          if (!released && pausedAt !== null && this.now() - pausedAt >= this.limits.pausedMs) {
            // A converted film cannot wait: Plex's conversion is tied to this play's client, and "stopped" ends it.
            // The play is ended there properly, to go on with "Continue from…" (check of 7320c681).
            if (choice.how === 'hls') {
              trace(`paused on the TV for ${Math.round((this.now() - pausedAt) / 60_000)} min: ended, to go on from where it stopped`);
              tell('stopped');
              await session.stop(this.limits.stepMs);
              session.close();
              return this.endPlay(run, 'paused_too_long', more());
            }
            released = true;
            trace(`paused on the TV for ${Math.round((this.now() - pausedAt) / 60_000)} min: Plex told stopped; still followed`);
            tell('stopped');
          }
          if (!released && this.now() - lastTold >= this.limits.timelineMs) {
            lastTold = this.now();
            tell(info.state === 'paused' ? 'paused' : 'playing');
            this.phase(device, 'playing', { posSec: pos, durSec: dur });
          }
        }
      }
      await new Promise((r) => setTimeout(r, this.quickFor(device) ? Math.min(1000, this.limits.pollMs) : this.limits.pollMs).unref?.());
    }
  }

  private endPlay(run: Running, end: PlayEnd, more: { how?: StreamChoice['how']; subtitles?: boolean; playedSec?: number; code?: number; why?: CastWhy }): void {
    if (run.ended) return;
    run.ended = true;
    if (this.running.get(run.device) === run) this.running.delete(run.device);
    // A copied picture the device took and never played (its error, its refusal, or no start within a minute): its
    // next films go with a picture Plex makes (backlog item 9), and the page says to try again.
    // Only a device of an unknown model, and only at its second such play within 7 days (see COPY_REFUSED_MS).
    if (run.copied && run.form === 'tv' && typeof more.playedSec !== 'number' && (end === 'device_error' || end === 'never_started' || end === 'device_refused')) {
      try {
        const now = this.now();
        const fails = [...(this.marks()[run.device]?.fails ?? []).filter((t) => now - t < COPY_REFUSED_MS), now].slice(-5);
        const marked = fails.length >= 2;
        this.d.state.set('cast.copyRefused', { ...this.marks(), [run.device]: { fails, until: marked ? now + COPY_REFUSED_MS : null } satisfies CopyMark });
        if (marked) {
          run.steps.push('the device did not play a copied picture twice in 7 days: its films for 7 days go with a picture Plex makes');
          more = { ...more, why: 'copy_refused' };
        } else run.steps.push('the device did not play the copied picture (once: its next film is copied again)');
      } catch {
        /* the next play copies it again */
      }
    }
    run.session?.close();
    if (run.handled) {
      this.d.handles.watch(owner(run.device), null);
      try {
        const hits = this.d.handles.hitsFor(owner(run.device));
        for (const l of hitsSummary('device', hits, run.loadAt ? this.d.handles.strays(run.loadAt) : 0)) run.steps.push(l);
        const stalled = run.stalls?.summary(this.now());
        if (stalled) run.steps.push(stalled);
        if (run.loadAt) for (const l of relayByMinute(hits, run.loadAt)) run.steps.push(l);
      } catch {
        /* the count only */
      }
    }
    this.d.handles.close(owner(run.device));
    if (more.how === 'hls') this.d.stopConversion(sessionOf(run.device)).catch(() => {});
    run.steps.push(`end: ${end}`);
    // Core stopping: the job stays saved, and the next start says it as "not known" (with the last position).
    if (run.off && end === 'not_known') return;
    try {
      this.setJob(run.device, null);
      this.endLast(run.device, { at: this.now(), end, ...(more.how ? { how: more.how } : {}), ...(more.subtitles ? { subtitles: true } : {}), ...(typeof more.playedSec === 'number' ? { playedSec: more.playedSec } : {}), ...(typeof more.code === 'number' ? { code: more.code } : {}), ...(more.why ? { why: more.why } : {}), steps: run.steps.slice(-KEPT_STEPS) });
      this.count(end);
    } catch {
      /* the log says it */
    }
    this.log(`a play: ${end}`);
    this.startNext(run.device);
  }
  /** The title chosen while this one played (item 1), once it has ended: started now, its intent let go first. */
  private startNext(device: string): void {
    let next: Next | undefined;
    try {
      next = this.nexts()[device];
      if (!next) return;
      this.setNext(device, null);
    } catch {
      return;
    }
    if (this.stopped || this.running.has(device)) return;
    const r = this.start(device, next.ratingKey, next.from === 'kept');
    if (!r.ok) this.log('a play: the title chosen next could not be started (it could not be saved)');
  }
  /** Whether this device is marked now (two copied pictures not played in 7 days): its films go with Plex's picture. */
  copyRefused(device: string): boolean {
    const u = this.marks()[device]?.until;
    return typeof u === 'number' && this.now() < u;
  }
  /** The marks as kept; a bare time from the version before (30 days, any device) is no mark. */
  private marks(): Record<string, CopyMark> {
    const all = this.d.state.get<Record<string, unknown>>('cast.copyRefused') ?? {};
    const out: Record<string, CopyMark> = {};
    for (const [k, v] of Object.entries(all)) {
      const m = v as Partial<CopyMark> | null;
      if (m && typeof m === 'object' && Array.isArray(m.fails)) out[k] = { fails: m.fails.filter((t) => typeof t === 'number'), until: typeof m.until === 'number' ? m.until : null };
    }
    return out;
  }
  /** The firewall, within the step's limit; not known when it cannot be read. */
  private async readFirewall(): Promise<FwState> {
    if (!this.d.firewall) return FW_NOT_KNOWN;
    return Promise.race([this.d.firewall().catch(() => FW_NOT_KNOWN), new Promise<FwState>((r) => setTimeout(() => r(FW_NOT_KNOWN), this.limits.stepMs).unref?.())]);
  }
  private endLast(device: string, last: Last): void {
    this.d.state.set('cast.last', { ...this.lasts(), [device]: last });
  }
}

/** The one instance, for State now and the report. */
export const castVideo: { instance: CastVideo | null } = { instance: null };
