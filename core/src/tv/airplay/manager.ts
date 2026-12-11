/**
 * Video by AirPlay to an Apple TV (step A): one state machine per box (docs/STATE-MACHINES.md, "AirPlay video").
 *
 *   idle → pairing → idle                         (the owner's "Pair for AirPlay"; a code on the TV, or none needed)
 *   idle → sending → playing → ended | stopped | failed → idle
 *   idle → probing → idle                         (the owner's "Test AirPlay": a few short test plays, one by one)
 *
 * Saved before it is done (rule 1): the job of each box (`airplay.job`: its phase, since when, the item, where it
 * started, the last position heard). After a restart a saved job is never carried on: the connection that kept the
 * film playing died with Core, so whether the box still shows it is not known, and it is said so ("not known"), with
 * Plex told the last position heard. One play per box at a time, one pairing in the house at a time (rule 4); every
 * wait on the box, Plex or the wake has a limit (rule 7); the routes answer at once and the work runs behind (rule 8).
 *
 * Nothing secret is printed or kept outside the secrets store: the keys of a pairing with a code are in
 * `airplayPairings`; the code itself is used once and never kept. Traces are fixed words and numbers.
 */
import type { StreamChoice, StreamHandles, PlexMeta, ProbeFilm } from './stream.ts';
import { chooseStream, decisionLines, hebrewFile, plexRefused, soundChoices, subtitleChoices, type Decision, type SubtitleChoice } from './stream.ts';
import { AirPlayConn, AirPlayError, type AirPlayFail } from './conn.ts';
import { pinFinish, pinStart, transientVerify, type AirPlayCredentials } from './pair.ts';
import { AirPlaySession, PLAY_WAY, type PlayWay, type PlaybackInfo } from './session.ts';

/**
 * The ways a play tries when the box asks nothing (each once, in this order after the one kept for the box): pyatv's
 * AirPlay 2 and AirPlay 1, then the play queue (session.ts `QUEUE_PLAY`, the fix candidate for tvOS 26 and 27 boxes
 * that take /play and never fetch). Taking `queue` out of this list turns that way off for films.
 */
export const PLAY_WAYS: PlayWay[] = ['v2', 'v1', 'queue'];
import http from 'node:http';
import { minuteLine, relayByMinute, Stalls } from './hits.ts';
import { asked, HITS_TRACED, hitLine, hitsSummary, onlyErrors, PIECES_TRACED, pieceLine, firstLine } from './hits.ts';
import { describeFirewall, firewallWhy, FW_NOT_KNOWN, type FirewallWhy, type FwState } from '../../system/firewall.ts';

export type Phase = 'pairing' | 'sending' | 'playing' | 'probing';
/** How a play ended, in fixed words (the page's and the report's). */
export type PlayEnd =
  | 'ended' // the box stopped playing by itself (the film's end, or its own remote)
  | 'stopped' // the owner's stop
  | 'not_known' // Core restarted meanwhile
  | 'not_found' // the box was not found at home
  | 'not_paired'
  | 'pair_again' // the kept keys were refused
  | 'plex_no_answer'
  | 'plex_no_file'
  | 'plex_cannot_prepare' // Plex said it cannot convert this film for the box (its decision, before anything is sent)
  | 'box_refused' // the box said no to the film
  | 'never_started' // the box took the film, asked Core for it, and never played it
  | 'box_never_asked' // the box took the film but never asked Core for it (something keeps it out: the firewall?)
  | 'box_got_errors' // the box asked Core for the film and got only errors
  | 'box_error' // the box said an error while playing
  | 'box_no_answer'
  | 'connection_lost'
  | 'paused_too_long' // a queued film the box said it paused, with no news for `pausedMs`: ended, to go on from there
  | 'took_too_long';
 /**
 * "Test AirPlay" (`probe`): short test plays that each answer one question about a box that takes /play and never
 * asks Core for the film.
 *  - `apple`: Apple's own sample HLS over HTTPS (`APPLE_TEST_URL`; the box fetches it from Apple, Core fetches nothing):
 *    played, the box plays any URL it is sent, so the film's address or the network is the problem; not played, the
 *    way it is sent is.
 *  - `address`: a ten-second MP4 served by Core itself (`testfilm.ts`), at the address films are given by: does the box
 *    reach Core at all, and does a progressive MP4 play where HLS did not?
 *  - `name`: the same film by the Mac's `.local` name (never printed: the trace says "by name"): is an IP literal the
 *    problem?
 *  - `queue`: the same film by address, sent the queue way (session.ts `QUEUE_PLAY`): the fix candidate.
 */
export type ProbeTest = 'apple' | 'address' | 'name' | 'queue';
export type ProbeOutcome =
  | 'played' // the box said it plays (a length, a position, or "playing" on its event channel)
  | 'asked_not_played' // it asked Core for the test film but did not play it in time
  | 'asked_nothing' // it never asked Core for the test film
  | 'not_played' // Apple's sample: it did not play (whether it fetched it, only Apple knows)
  | 'box_error' // it said an error (its number kept)
  | 'box_refused' // it said no to the film (its status kept)
  | 'no_answer' // it could not be reached, or did not answer, in the test's time
  | 'skipped' // no `.local` name for this Mac
  | 'stopped'; // the owner's Stop, or Core stopping
export interface ProbeResult {
  test: ProbeTest;
  outcome: ProbeOutcome;
  /** The way the test film was sent (none said: the test's own, AirPlay 2 or the play queue). */
  way?: PlayWay;
  /** The box's answer to the film: /play's status, or the queue's `insertPlayQueueItem`. */
  play?: number;
  /** The box's requests to Core for the test film, and the first one's kind in fixed words. */
  asked: number;
  first?: string;
  durationSec?: number | null;
  positionSec?: number | null;
  ready?: boolean;
  errorCode?: number;
  /** `/playback-info`'s status when not 200; whether the state was heard on the event channel. */
  infoStatus?: number;
  heard?: boolean;
  /** How long the test took (seconds). */
  sec: number;
}
export type ProbeEnd = 'done' | 'stopped' | 'not_known' | 'not_found' | 'not_paired' | 'took_too_long';
interface LastProbe {
  at: number;
  end: ProbeEnd;
  /** By the box's known way only (and Apple's sample): not the full test. */
  known?: true;
  results: ProbeResult[];
  steps: string[];
}
/**
 * Apple's own sample HLS (the classic "bipbop" 4:3, MPEG-TS pieces with H.264 and AAC, as Plex's HLS for the box),
 * answered 200 on 18 November 2026. A constant, easy to change if Apple moves it.
 */
export const APPLE_TEST_URL = 'https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_4x3/bipbop_4x3_variant.m3u8';
export const PROBE_TESTS: ProbeTest[] = ['apple', 'address', 'name', 'queue'];
/** Who chose a box's first way and when: a film that played it, or a test (with the ways it saw fail, to skip). */
interface WayFrom {
  at: number;
  by: 'play' | 'test';
  skip?: PlayWay[];
}
const WAY_NAMES: Record<PlayWay, string> = { v2: 'AirPlay 2', v1: 'AirPlay 1', queue: 'the play queue' };
const TEST_WORDS: Record<ProbeTest, string> = {
  apple: "(a) Apple's sample over HTTPS, pyatv's AirPlay 2 way",
  address: "(b) Core's test film by address, pyatv's AirPlay 2 way",
  name: "(c) Core's test film by name, pyatv's AirPlay 2 way",
  queue: "(d) Core's test film by address, the play queue way",
};
const TEST_SHORT: Record<ProbeTest, string> = { apple: "(a) Apple's sample", address: '(b) test film by address', name: '(c) test film by name', queue: '(d) test film, play queue' };
const OUTCOME_WORDS: Record<ProbeOutcome, string> = {
  played: 'played',
  asked_not_played: 'asked Core, did not play',
  asked_nothing: 'never asked Core for the film',
  not_played: 'did not play',
  box_error: 'said an error',
  box_refused: 'said no to the film',
  no_answer: 'did not answer',
  skipped: 'skipped: this Mac has no name on the network',
  stopped: 'stopped',
};
/** One test's result in fixed words and numbers, two lines (a report's line is 200 letters at most). */
export function probeLines(r: ProbeResult): string[] {
  const n = (v: number | null | undefined) => (typeof v === 'number' ? `${Math.round(v)} s` : 'not said');
  const out = [`${TEST_SHORT[r.test]}: ${OUTCOME_WORDS[r.outcome]}${typeof r.play === 'number' ? `; film answered ${r.play}` : ''}; asked Core ${r.asked} time(s)${r.first ? `, first ${r.first}` : ''}; ${r.sec} s`];
  if (r.outcome !== 'skipped' && r.outcome !== 'no_answer')
    out.push(`  what it said: /playback-info ${typeof r.infoStatus === 'number' ? `answered ${r.infoStatus}` : '200'}; length ${n(r.durationSec)}, position ${n(r.positionSec)}, ready ${r.ready === undefined ? 'not said' : r.ready ? 'yes' : 'no'}${typeof r.errorCode === 'number' ? `, error ${r.errorCode}` : ''}${r.heard ? ' (heard on the event channel)' : ''}`);
  return out;
}

/** Why a box never asked: what the firewall said, or that the ways a test saw fail were in the tap (no firewall blamed). */
export type EndWhy = FirewallWhy | 'way_skipped';
export type PairEnd = 'paired' | 'paired_open' | 'cancelled' | 'bad_code' | 'not_found' | 'box_no_answer' | 'refused' | 'took_too_long' | 'store_failed' | 'garbage';

/** One box's saved job. */
interface Job {
  phase: Phase;
  since: number;
  ratingKey?: string;
  startSec?: number;
  how?: StreamChoice['how'];
  /** The last position heard from the box (seconds) and the film's length, for Plex after a restart. */
  posSec?: number;
  durSec?: number;
}
/** The non-secret record of a box paired for AirPlay: how (with a code, or open to anyone at home), and when. */
interface PairRecord {
  how: 'pin' | 'transient';
  at: number;
}
interface Last {
  at: number;
  end: PlayEnd;
  how?: StreamChoice['how'];
  /** The box's error number, when it said one; for `box_got_errors`, the status Core answered it. */
  code?: number;
  /** For `box_never_asked`: what the Mac's firewall says about it. */
  why?: EndWhy;
  /** How long the box played (seconds), when it did. */
  playedSec?: number;
  steps: string[];
}
interface LastPair {
  at: number;
  end: PairEnd | 'in progress';
  steps: string[];
}
export interface AirPlayView {
  /** The subtitles' step before the play (docs 8.20), while it plays: `fixing`, `done` or `off`. */
  subtitles?: 'fixing' | 'done' | 'off' | null;
  paired: 'pin' | 'transient' | null;
  phase: Phase | null;
  since: number | null;
  /** While pairing: a code is shown on the TV and awaited. */
  code: boolean;
  until: number | null;
  how: StreamChoice['how'] | null;
  positionSec: number | null;
  durationSec: number | null;
  paused: boolean;
  last: { at: number; end: PlayEnd; code?: number; why?: EndWhy } | null;
  lastPair: { at: number; end: PairEnd } | null;
  /**
   * A film was seen playing on this box and ended there (by itself or the owner's stop), at least once: playing
   * directly is known to work on it, so the page may offer it as a way out (atv-busy). Kept for good.
   */
  proven: boolean;
  /** The way a film starts with on this box (kept by a film or a test); null: the usual order. */
  way: PlayWay | null;
  /** The last "Test AirPlay" of this box: its end and each test's outcome. */
  probe: { at: number; end: ProbeEnd; known?: true; results: { test: ProbeTest; outcome: ProbeOutcome; play?: number; asked: number; errorCode?: number; infoStatus?: number }[] } | null;
}

export interface AirPlayDeps {
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  secrets: { get: () => { airplayPairings?: string }; set: (patch: { airplayPairings?: string }) => void };
  /** Where the box's AirPlay port is now (a fresh look); null: not found at home. Never printed. */
  target: (box: string) => Promise<{ host: string; port: number } | null>;
  /** Wakes the box first, through its Companion link when it is paired; how it went, in words for the trace. */
  wake: (box: string) => Promise<'awake' | 'not_paired' | 'not_known'>;
  /** Plex's item (its media and kept position); null when Plex did not answer. */
  /**
   * Plex's details of the title, read after its subtitle choice was mended (docs 8.20). `subtitles` is told when the
   * play waits for Plex to fix them (`fixing`, up to 30 s), and how that ended (`done`, or `off`: none for this play).
   */
  meta: (ratingKey: string, subtitles?: (s: 'fixing' | 'done' | 'off') => void) => Promise<PlexMeta | null>;
  /** Tells Plex the position (its "continue watching"). */
  timeline: (ratingKey: string, state: 'playing' | 'paused' | 'stopped', timeMs: number, durationMs: number, session: string) => Promise<void>;
  /** Plex's decision on the HLS question, asked as the session's client (null: no answer). */
  decide?: (path: string, client: string) => Promise<Decision | null>;
  /** Ends Plex's HLS conversion of a session. */
  stopConversion: (session: string) => Promise<void>;
  /** The path to the screen walked first (tv/screenpath.ts: the TV on, its input, the switcher); never stops the play. */
  path?: (box: string) => Promise<unknown>;
  /**
   * Another way's play on the same box ended first (item 1: a title in Plex for Apple TV, stopped with the box's own
   * Back): what was done, in fixed words for the trace, or null when nothing played there. Never stops this play.
   */
  endOther?: (box: string) => Promise<string | null>;
  handles: StreamHandles;
  /** The film's address on Core, for the box: `http://<address the box was reached from>:<port><path>`. */
  port: number;
  /** The Mac's firewall, read (never changed): asked when a box never asked Core for its film. */
  firewall?: () => Promise<FwState>;
  /** Whether a title is the self-test's film (tv/selftest.ts): its run puts Plex's place back itself. */
  isTest?: (ratingKey: string) => boolean;
  /** Keeps the chosen subtitle or sound in Plex for the title's file (its conversion reads it), as Google Cast's. */
  setStreams?: (partId: number, s: { subtitleStreamID?: number; audioStreamID?: number }) => Promise<void>;
  /**
   * The volume of the TV on the box's path to the screen (built apart, for Google Cast and AirPlay both): its level
   * (0 to 100) and mute when it says them, and the change ('volume': up, down or a level; 'mute': on or off). Without
   * them the mini player offers no volume for AirPlay.
   */
  volumeOf?: (box: string) => { level: number; muted: boolean } | null;
  setVolume?: (box: string, action: 'volume' | 'mute', value: unknown) => Promise<boolean>;
  /** "Turn off the TV": offered when the box has a path to the screen (an LG TV, 10.32); never an order to the box. */
  canTurnOff?: (box: string) => boolean;
  /** Turns off the TV of the box's path to the screen; true when the TV took it. */
  turnOff?: (box: string) => Promise<boolean>;
  /** What the screen of the box's path shows now (ScreenPaths.shows): its input, another, off, or could not tell. */
  pathShown?: (box: string) => Promise<'input' | 'other' | 'off' | 'unknown'>;
  /** The LG TV of the box's path, for the mini player's volume (tv/pathvolume.ts by box); none: no path. */
  lgVolume?: DirectLgVolume;
  /** "Test AirPlay"'s own film address (served by Core); without it there is no test. */
  probeFilm?: ProbeFilm;
  /** This Mac's name (`os.hostname()`), for the test by name; never printed or kept. */
  hostname?: () => string | null;
  log?: (line: string) => void;
}

// Room for the first steps and the counts at the end (requests, stalls, the relay by minute).
const KEPT_STEPS = 60;
/** A test's steps: four short plays, each with its own few lines. */
const KEPT_PROBE_STEPS = 160;
export const AIRPLAY_LIMITS = {
  stepMs: 8000,
  /** Sending a film, from the tap to the box playing it: wake, look, Plex, the box. */
  sendMs: 90_000,
  /** The box's own loading, once it took the film. */
  loadMs: 60_000,
  /** A box that took the film asks Core for it within this long, or it never will (something keeps it out). */
  askMs: 20_000,
  /** Core's check, before /play, that it answers on the film's address. */
  checkMs: 3000,
  pollMs: 3000,
  /** Plex is told the position this often while the box plays. */
  timelineMs: 10_000,
  /** The mini player's Pause, Play or jump: its page is answered within this. */
  controlMs: 8000,
  /** Questions the box left unanswered in a row before it is given up. */
  missesAllowed: 4,
  /** The code on the TV is awaited this long. */
  codeMs: 120_000,
  /** A handle lives this long past the last answer from the box. */
  handleMs: 120_000,
  /**
   * A film queued by the play queue, whose box answers /playback-info with an error: what it said on its event channel
   * is trusted this long without news (it is asked again meanwhile); past it, the question counts as unanswered.
   */
  heardMs: 30_000,
  /**
   * Past that, a queued film the box said it plays is still followed while the box fetched any of it from Core's relay
   * within this long (generous: a box with a deep HLS buffer may fetch nothing for more than 45 s, and ending a queued
   * play closes its connection, which stops the film), or keeps a relayed connection open.
   */
  relayAliveMs: 120_000,
  /**
   * A queued film the box said it paused, with no news since, is ended after this long ("paused too long"; Plex told the
   * place): a box left paused for good would be held busy for ever.
   */
  pausedMs: 3 * 3600_000,
  /** One test play of "Test AirPlay", from the connection to the stop. */
  probeMs: 25_000,
  /** The box is given this long between two test plays to leave its player. */
  probeGapMs: 2000,
  /** Ending a title in Plex for Apple TV on the box before this play (Plex's sessions, Back, Plex's sessions again). */
  otherMs: 25_000,
};

const sessionOf = (box: string) => `cineharbor-airplay-${box}`;

/** A title chosen while another plays on the box (item 1): saved first, started once the one playing has ended. */
interface Next {
  ratingKey: string;
  from: 'kept' | 'start';
  since: number;
}
interface Running {
  /** The subtitles' step before the play (docs 8.20): Plex fixing them, done, or none for this play. */
  subtitles?: 'fixing' | 'done' | 'off';
  box: string;
  /** Its end was said (an end is said once: a play stopped for another title must not end the next one's job). */
  ended?: boolean;
  /** The title it plays (Plex's key), and when `info` was heard. */
  ratingKey?: string;
  infoAt?: number;
  /** The place as the box itself last said it (epoch ms of its word): the self-test's reading, never a guess. */
  said?: { state: string; positionSec: number | null; at: number } | null;
  off: boolean;
  stop: boolean;
  session: AirPlaySession | null;
  info: PlaybackInfo | null;
  steps: string[];
  /** The film's handle was opened (its requests are summed up at the end). */
  handled?: boolean;
  /** When /play went out (right after Core's own check): the box's requests are timed from it. */
  playAt?: number | null;
  /** The box's stalls while it plays (counted at the end). */
  stalls?: Stalls;
  /** The owner's /stop on its way (awaited before the connection is closed). */
  stopping?: Promise<void>;
  /** A run of "Test AirPlay", not a film. */
  probe?: boolean;
  /**
   * The film's choices for the mini player (airplay-subs): Plex's item, the stream chosen (changed in place by a
   * change, so the play's end reads the new one), its file part, every subtitle Plex has and the one burned in (0:
   * none), its sounds and the one asked of Plex (none: Plex's own).
   */
  meta?: PlexMeta;
  choice?: StreamChoice;
  partId?: number | null;
  subs?: SubtitleChoice[];
  activeSub?: number;
  audio?: { id: number; label: string; selected: boolean }[];
  audioPick?: number;
  /** The film sent again from a place, by the way that plays, under a new handle; null when the box did not take it. */
  restart?: (fromSec: number) => Promise<AirPlaySession | null>;
  /** A subtitle or sound change is going on (one at a time), and its film is being sent again (the follow waits). */
  changing?: boolean;
  reloading?: boolean;
  /** The end of a play whose change lost the film (the box did not take it again). */
  lost?: PlayEnd;
  /** Where the last change sent the film again from (seconds): Plex is told "stopped" there if the box does not take it. */
  changedFrom?: number;
  /** Where the film starts on the box (seconds): a jump before the box said a place counts from it. */
  startSec?: number;
  /** The ways this tap tried last because the box's last test saw them fail (airplay-way). */
  skipped?: PlayWay[];
  /** A test by the box's known way only (airplay-known). */
  knownTest?: boolean;
  /** The self-test's play: by the box's known way only, when it has one and a test saw others fail (airplay-known). */
  knownOnly?: boolean;
}
interface Pairing {
  box: string;
  conn: AirPlayConn | null;
  asked: { salt: Buffer; B: Buffer } | null;
  since: number;
  until: number;
  steps: string[];
  timer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
}

// The mini player's item and controls, shared with Google Cast's plays (tv/directnow.ts).
import type { DirectAction, DirectLgVolume, DirectNow } from '../cast/manager.ts';
import type { LgVol, VolAct } from '../pathvolume.ts';
export type { DirectAction, DirectNow };

export class AirPlayVideo {
  limits = { ...AIRPLAY_LIMITS };
  private running = new Map<string, Running>();
  private pairing: Pairing | null = null;
  private stopped = false;
  now: () => number = Date.now;
  /** The session's start (tests replace it). */
  connect = AirPlaySession.start;
  /** The ways a play tries, in this order after the one kept for the box (a way taken out here is never tried). */
  playWays: PlayWay[] = [...PLAY_WAYS];
  /** Test (a)'s address (tests replace it: a test never reaches out). */
  appleUrl = APPLE_TEST_URL;
  /** One GET on an address of Core's own, with a limit: its status and how long it took (null: no answer). */
  reach = (url: string, limitMs: number): Promise<{ status: number | null; ms: number; why?: string }> =>
    new Promise((resolve) => {
      const t0 = Date.now();
      const req = http.get(url, { timeout: limitMs, agent: false }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? null, ms: Date.now() - t0 });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e: NodeJS.ErrnoException) => resolve({ status: null, ms: Date.now() - t0, why: e.message === 'timeout' ? `no answer within ${Math.round(limitMs / 1000)} s` : e.code === 'ECONNREFUSED' ? 'refused' : 'no answer' }));
    });

  constructor(private d: AirPlayDeps) {}

  // --- what is kept --------------------------------------------------------------------------------------------
  private jobs(): Record<string, Job> {
    const j = this.d.state.get<Record<string, Job>>('airplay.job');
    return j && typeof j === 'object' ? j : {};
  }
  private setJob(box: string, job: Job | null): void {
    const all = { ...this.jobs() };
    if (job) all[box] = job;
    else delete all[box];
    this.d.state.set('airplay.job', all);
  }
  /** The titles chosen while another played, by box (`airplay.next`): the next play's intent, saved before the stop. */
  private nexts(): Record<string, Next> {
    const n = this.d.state.get<Record<string, Next>>('airplay.next');
    return n && typeof n === 'object' ? n : {};
  }
  private setNext(box: string, next: Next | null): void {
    const all = { ...this.nexts() };
    if (next) all[box] = next;
    else delete all[box];
    this.d.state.set('airplay.next', all);
  }
  private records(): Record<string, PairRecord> {
    const r = this.d.state.get<Record<string, PairRecord>>('airplay.boxes');
    return r && typeof r === 'object' ? r : {};
  }
  private keys(): Record<string, AirPlayCredentials> {
    try {
      const all = JSON.parse(this.d.secrets.get().airplayPairings ?? '{}') as Record<string, AirPlayCredentials>;
      return all && typeof all === 'object' ? all : {};
    } catch {
      return {};
    }
  }
  /** Which boxes have AirPlay keys in the secrets store (their names inside Core, never a key): for State now. */
  keyIds(): string[] {
    return Object.keys(this.keys());
  }
  private paired(box: string): 'pin' | 'transient' | null {
    const r = this.records()[box];
    if (r?.how === 'transient') return 'transient';
    if (r?.how === 'pin' && this.keys()[box]) return 'pin';
    return null;
  }
  private lasts(): Record<string, Last> {
    const l = this.d.state.get<Record<string, Last>>('airplay.last');
    return l && typeof l === 'object' ? l : {};
  }
  private count(what: PlayEnd | 'plays'): void {
    try {
      const c = { ...(this.d.state.get<Record<string, number>>('airplay.counts') ?? {}) };
      c[what] = (c[what] ?? 0) + 1;
      this.d.state.set('airplay.counts', c);
    } catch {
      /* counts only */
    }
  }
  private log(line: string): void {
    this.d.log?.(`AirPlay: ${line}`);
  }

  /**
   * After a restart: a job left saved is a play (or a pairing) that Core's restart cut. Never carried on; said as
   * "not known", with Plex told the last position heard (the film's connection died with Core, so the box most
   * likely stopped, but nothing here can know).
   */
  recover(): void {
    // A title chosen while another played, cut by the restart before it started: not started by itself now.
    try {
      if (Object.keys(this.nexts()).length) this.d.state.set('airplay.next', {});
    } catch {
      /* the next start tries again */
    }
    for (const [box, job] of Object.entries(this.jobs())) {
      try {
        if (job.phase === 'probing') {
          this.endProbeRecord(box, { at: job.since, end: 'not_known', results: [], steps: ['Core restarted during the test: start it again'] });
          this.setJob(box, null);
          continue;
        }
        if (job.phase !== 'pairing') {
          this.endLast(box, { at: this.now(), end: 'not_known', ...(job.how ? { how: job.how } : {}), steps: ['Core restarted while this play was going on: whether the box still plays it is not known'] });
          this.count('not_known');
          // A self-test's play: its run puts Plex's place of the film back itself.
          if (job.ratingKey && !this.d.isTest?.(job.ratingKey) && typeof job.posSec === 'number' && typeof job.durSec === 'number')
            this.d.timeline(job.ratingKey, 'stopped', job.posSec * 1000, job.durSec * 1000, sessionOf(box)).catch(() => {});
          if (job.how === 'hls') this.d.stopConversion(sessionOf(box)).catch(() => {});
        } else this.d.state.set('airplay.lastPair', { at: job.since, end: 'took_too_long', steps: ['Core restarted while pairing: start again'] } satisfies LastPair);
        this.setJob(box, null);
      } catch {
        /* the next start tries again */
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const r of this.running.values()) {
      r.off = true;
      r.session?.close();
    }
    this.endPairing();
  }

  // --- the view ------------------------------------------------------------------------------------------------
  view(box: string): AirPlayView {
    const job = this.jobs()[box];
    const run = this.running.get(box);
    const last = this.lasts()[box];
    const lp = this.d.state.get<Record<string, LastPair>>('airplay.lastPairs')?.[box];
    const p = this.pairing?.box === box ? this.pairing : null;
    // Another title chosen: the page follows that one, sending, while the one playing is stopped for it.
    const next = job && !p ? this.nexts()[box] : undefined;
    return {
      paired: this.paired(box),
      phase: p ? 'pairing' : next ? 'sending' : (job?.phase ?? null),
      since: p ? p.since : next ? next.since : (job?.since ?? null),
      code: !!p?.asked,
      until: p ? p.until : null,
      how: job?.how ?? null,
      positionSec: next ? null : (run?.info?.positionSec ?? null),
      durationSec: next ? null : (run?.info?.durationSec ?? null),
      paused: !next && run?.info?.state === 'paused',
      subtitles: next ? null : (run?.subtitles ?? null),
      last: last ? { at: last.at, end: last.end, ...(typeof last.code === 'number' ? { code: last.code } : {}), ...(last.why ? { why: last.why } : {}) } : null,
      lastPair: lp && lp.end !== 'in progress' ? { at: lp.at, end: lp.end } : null,
      way: ((w) => (w === 'v1' || w === 'v2' || w === 'queue' ? w : null))((this.d.state.get<Record<string, PlayWay>>('airplay.ways') ?? {})[box]),
      proven: typeof this.d.state.get<Record<string, number>>('airplay.proven')?.[box] === 'number',
      probe: ((pr) =>
        pr
          ? {
              at: pr.at,
              end: pr.end,
              ...(pr.known ? { known: true as const } : {}),
              results: pr.results.map((r) => ({ test: r.test, outcome: r.outcome, asked: r.asked, ...(typeof r.play === 'number' ? { play: r.play } : {}), ...(typeof r.errorCode === 'number' ? { errorCode: r.errorCode } : {}), ...(typeof r.infoStatus === 'number' ? { infoStatus: r.infoStatus } : {}) })),
            }
          : null)(this.probes()[box]),
    };
  }
  private probes(): Record<string, LastProbe> {
    const p = this.d.state.get<Record<string, LastProbe>>('airplay.probes');
    return p && typeof p === 'object' ? p : {};
  }
  private endProbeRecord(box: string, rec: LastProbe): void {
    this.d.state.set('airplay.probes', { ...this.probes(), [box]: rec });
  }
  /** For State now and the report: counts, phases and the last ends, never a name, address or key. */
  summary(): { jobs: { box: string; phase: Phase; since: number }[]; running: number; pairing: { since: number; code: boolean } | null; paired: number; keys: number; handles: number; counts: Record<string, number>; lasts: { at: number; end: PlayEnd; how?: string; code?: number; why?: EndWhy; playedSec?: number; steps: string[] }[]; lastPair: LastPair | null; following: { steps: string[] }[]; probes: LastProbe[] } {
    return {
      // The plays followed now, with their steps so far: a report taken in the middle of a play shows what the box says.
      following: [...this.running.values()].map((r) => ({ steps: [...r.steps] })),
      jobs: Object.entries(this.jobs()).map(([box, j]) => ({ box, phase: j.phase, since: j.since })),
      running: this.running.size,
      pairing: this.pairing ? { since: this.pairing.since, code: !!this.pairing.asked } : null,
      paired: Object.keys(this.records()).length,
      keys: this.keyIds().length,
      handles: this.d.handles.count,
      counts: { ...(this.d.state.get<Record<string, number>>('airplay.counts') ?? {}) },
      lasts: Object.values(this.lasts()).sort((a, b) => b.at - a.at),
      lastPair: this.d.state.get<LastPair>('airplay.lastPair'),
      probes: Object.values(this.probes()).sort((a, b) => b.at - a.at),
    };
  }
  isRunning(box: string): boolean {
    return this.running.has(box);
  }
  /**
   * A film sent straight to this box goes on now (being sent or playing; not a test, not stopping): the box is known
   * for certain to be the one it plays on (item 13: its remote from the mini player).
   */
  playsOn(box: string): boolean {
    const r = this.running.get(box);
    return !!r && !r.stop && !r.probe;
  }
  /**
   * Item 1: another way is about to play on this box (a title in Plex): the film sent straight to it is stopped, as by
   * the owner's Stop, and its end waited for (`limitMs` at most, rule 7). Words for that way's trace; null: none played.
   */
  async endFor(box: string, limitMs = 10_000): Promise<string | null> {
    if (!this.playsOn(box)) return null;
    this.stopPlay(box);
    const until = Date.now() + limitMs;
    while (this.running.has(box) && Date.now() < until) await new Promise((r) => setTimeout(r, 100).unref?.());
    return this.running.has(box) ? 'the film playing straight on this box did not end in time: going on' : 'the film playing straight on this box was stopped first';
  }
  /**
   * Sound on the phone (tv/phonesound.ts): the title this box plays as Core follows it. Null: no play there (none, or
   * stopping; after a restart Core follows none). Undefined: starting, its title not set yet.
   */
  soundPlay(box: string): { ratingKey: string } | null | undefined {
    const r = this.running.get(box);
    if (!r || r.stop || r.off) return null;
    return r.ratingKey ? { ratingKey: r.ratingKey } : undefined;
  }
  /**
   * The box's last reading of where it is (ms of the film). The box is asked (`/playback-info`) every 3 s, every second
   * while the sound is on the phone; its place between readings is moved on by the phone.
   */
  soundPosition(box: string): { state: 'playing' | 'paused' | 'buffering'; positionMs: number; at: number } | null {
    const r = this.running.get(box);
    const i = r?.info;
    if (!r || !i || i.positionSec == null || !(i.state === 'playing' || i.state === 'paused')) return null;
    return { state: i.state, positionMs: i.positionSec * 1000, at: r.infoAt ?? this.now() };
  }
  /** While the sound is on the phone the box is asked where it is every second (set by the server). */
  quickFor: (box: string) => boolean = () => false;

  // --- pairing -------------------------------------------------------------------------------------------------
  /**
   * The owner's "Pair for AirPlay": first without a code (a box that lets anyone at home play needs none, and keeps
   * nothing); else the box shows a code on its TV, and the owner types it (`sendCode`). One pairing in the house at
   * a time; never while the box plays by AirPlay.
   */
  startPair(box: string): { ok: true } | { ok: false; error: 'busy_other' | 'playing' } {
    if (this.pairing && this.pairing.box !== box) return { ok: false, error: 'busy_other' };
    if (this.pairing) return { ok: true };
    if (this.running.has(box) || this.jobs()[box]) return { ok: false, error: 'playing' };
    const now = this.now();
    const p: Pairing = { box, conn: null, asked: null, since: now, until: now + this.limits.codeMs, steps: [], timer: null, busy: true };
    try {
      this.setJob(box, { phase: 'pairing', since: now });
    } catch {
      return { ok: false, error: 'busy_other' };
    }
    this.pairing = p;
    p.timer = setTimeout(() => this.endPair(p, 'took_too_long'), this.limits.codeMs);
    p.timer.unref?.();
    this.runPair(p).catch(() => this.endPair(p, 'garbage'));
    return { ok: true };
  }
  private trace(steps: string[]): (line: string) => void {
    return (line) => void (steps.length < 200 && steps.push(line));
  }
  private async runPair(p: Pairing): Promise<void> {
    const trace = this.trace(p.steps);
    const where = await this.d.target(p.box).catch(() => null);
    if (this.pairing !== p) return;
    if (!where) return this.endPair(p, 'not_found');
    // Without a code first: a box open to anyone at home is "paired" with nothing kept.
    try {
      const conn = await AirPlayConn.connect(where.host, where.port, this.limits.stepMs);
      try {
        await transientVerify(conn, this.limits.stepMs, trace);
        conn.close();
        trace('the box lets anyone at home play: no code needed');
        if (this.pairing !== p) return;
        this.keepRecord(p.box, 'transient');
        return this.endPair(p, 'paired_open');
      } finally {
        conn.close();
      }
    } catch (err) {
      if (this.pairing !== p) return;
      const code = err instanceof AirPlayError ? err.code : 'garbage';
      if (code !== 'needs_pin' && code !== 'refused' && code !== 'said_no') return this.endPair(p, code === 'box_no_answer' || code === 'closed' ? 'box_no_answer' : 'garbage');
      trace(`without a code: ${code}; asking the box for a code`);
    }
    try {
      const conn = await AirPlayConn.connect(where.host, where.port, this.limits.stepMs);
      if (this.pairing !== p) return void conn.close();
      p.conn = conn;
      p.asked = await pinStart(conn, this.limits.stepMs, trace);
      p.busy = false;
      if (this.pairing !== p) return void conn.close();
      trace('the TV shows a code: waiting for it');
    } catch (err) {
      this.endPair(p, this.pairFail(err));
    }
  }
  private pairFail(err: unknown): PairEnd {
    const code: AirPlayFail | 'garbage' = err instanceof AirPlayError ? err.code : 'garbage';
    return code === 'refused' ? 'bad_code' : code === 'box_no_answer' || code === 'closed' ? 'box_no_answer' : code === 'needs_pin' || code === 'said_no' || code === 'not_this_box' ? 'refused' : 'garbage';
  }
  /** The four digits the TV shows, typed by the owner. Answers at once; the page asks again for the end. */
  sendCode(box: string, code: unknown): { ok: true } | { ok: false; error: 'gone' | 'bad_code' | 'not_ready' } {
    const p = this.pairing;
    if (!p || p.box !== box) return { ok: false, error: 'gone' };
    if (typeof code !== 'string' || !/^\d{4}$/.test(code)) return { ok: false, error: 'bad_code' };
    if (!p.asked || !p.conn || p.busy) return { ok: false, error: 'not_ready' };
    p.busy = true;
    const { conn, asked } = p;
    pinFinish(conn, asked, code, this.limits.stepMs, this.trace(p.steps))
      .then((c) => {
        if (this.pairing !== p) return;
        try {
          const all = { ...this.keys(), [box]: c };
          this.d.secrets.set({ airplayPairings: JSON.stringify(all) });
          this.keepRecord(box, 'pin');
        } catch {
          return this.endPair(p, 'store_failed');
        }
        this.endPair(p, 'paired');
      })
      .catch((err) => this.endPair(p, this.pairFail(err)));
    return { ok: true };
  }
  private keepRecord(box: string, how: PairRecord['how']): void {
    this.d.state.set('airplay.boxes', { ...this.records(), [box]: { how, at: this.now() } });
  }
  cancelPair(box: string): { ok: boolean } {
    const p = this.pairing;
    if (!p || p.box !== box) return { ok: false };
    this.endPair(p, 'cancelled');
    return { ok: true };
  }
  private endPairing(): void {
    if (this.pairing) this.endPair(this.pairing, 'cancelled');
  }
  private endPair(p: Pairing, end: PairEnd): void {
    if (this.pairing !== p) return;
    this.pairing = null;
    if (p.timer) clearTimeout(p.timer);
    p.conn?.close();
    p.steps.push(`end: ${end}`);
    try {
      if (this.jobs()[p.box]?.phase === 'pairing') this.setJob(p.box, null);
      const rec: LastPair = { at: p.since, end, steps: p.steps.slice(-KEPT_STEPS) };
      this.d.state.set('airplay.lastPair', rec);
      this.d.state.set('airplay.lastPairs', { ...(this.d.state.get<Record<string, LastPair>>('airplay.lastPairs') ?? {}), [p.box]: rec });
    } catch {
      /* the log says it */
    }
    this.log(`pairing: ${end}`);
  }
  /** Forgets the box's AirPlay pairing (its keys and record); not while it plays. */
  forget(box: string): { ok: boolean; error?: 'playing' | 'store_failed' } {
    if (this.running.has(box)) return { ok: false, error: 'playing' };
    if (this.pairing?.box === box) this.endPair(this.pairing, 'cancelled');
    try {
      const keys = { ...this.keys() };
      if (keys[box]) {
        delete keys[box];
        this.d.secrets.set({ airplayPairings: JSON.stringify(keys) });
      }
      const r = { ...this.records() };
      delete r[box];
      this.d.state.set('airplay.boxes', r);
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    return { ok: true };
  }

  // --- playing -------------------------------------------------------------------------------------------------
  /**
   * The owner's "Play on <box> directly": from Plex's kept position, or from the start. Saved first; answers at
   * once; one play per box (rule 4). A title chosen while another plays or is being sent there (item 1: no "stop it
   * first"): saved as the next, the one playing stopped, and the next started once that one has ended. A later choice
   * takes the place of an earlier next. A test of AirPlay going on is still said busy (it ends by itself in minutes).
   */
  play(box: string, ratingKey: unknown, from: unknown, o: { knownOnly?: boolean } = {}): { ok: true; since: number } | { ok: false; error: 'not_paired' | 'busy' | 'already_playing' | 'pairing' | 'bad_item' | 'store_failed' | 'stopping' } {
    if (typeof ratingKey !== 'string' || !/^\d{1,12}$/.test(ratingKey) || (from !== 'kept' && from !== 'start')) return { ok: false, error: 'bad_item' };
    if (this.stopped) return { ok: false, error: 'stopping' };
    if (!this.paired(box)) return { ok: false, error: 'not_paired' };
    if (this.pairing?.box === box) return { ok: false, error: 'pairing' };
    const old = this.running.get(box);
    // The same title again (a second tap, the other device): it already plays or is being sent there, nothing restarts.
    if (old && !old.probe && !old.stop && old.ratingKey === ratingKey) return { ok: false, error: 'already_playing' };
    if (old && !old.probe && !o.knownOnly) {
      const since = this.now();
      try {
        this.setNext(box, { ratingKey, from, since });
      } catch {
        return { ok: false, error: 'store_failed' };
      }
      if (!old.stop) old.steps.push('another title was chosen for this box: this play is stopped for it');
      this.halt(old);
      this.log('a play: another title chosen; the one going on is stopped first');
      return { ok: true, since };
    }
    if (this.running.has(box) || this.jobs()[box]) return { ok: false, error: 'busy' };
    return this.start(box, ratingKey, from === 'kept', o);
  }
  private start(box: string, ratingKey: string, kept: boolean, o: { knownOnly?: boolean } = {}): { ok: true; since: number } | { ok: false; error: 'store_failed' } {
    const since = this.now();
    try {
      this.setJob(box, { phase: 'sending', since, ratingKey });
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    const run: Running = { box, off: false, stop: false, session: null, info: null, steps: [], ...(o.knownOnly ? { knownOnly: true } : {}) };
    this.running.set(box, run);
    this.count('plays');
    this.log('a play: sending');
    this.runPlay(run, ratingKey, kept).catch(() => this.endPlay(run, 'took_too_long', {}));
    return { ok: true, since };
  }
  /** The owner's stop: the box is told to stop, and the play ends as "stopped". */
  /** The plays that play now (the box took the film and was heard), for the mini player. */
  nowList(): DirectNow[] {
    const out: DirectNow[] = [];
    for (const r of this.running.values()) {
      const i = r.info;
      if (!r.session || r.stop || !i || !r.ratingKey || !(i.state === 'playing' || i.state === 'paused')) continue;
      // Every subtitle Plex has (burned in by its conversion), another sound only by Plex's conversion; the volume is the
      // LG TV's of the box's path when there is one (cast-lgvol); "Turn off the TV" when it can be.
      const lg = this.d.lgVolume?.has(r.box) ? this.d.lgVolume : null;
      lg?.refresh(r.box);
      out.push({
        device: r.box,
        ratingKey: r.ratingKey,
        state: i.state,
        positionSec: i.positionSec,
        durationSec: i.durationSec,
        at: r.infoAt ?? this.now(),
        subtitles: (r.subs ?? []).map((x) => ({ id: x.id, label: x.label, selected: x.id === r.activeSub })),
        audio: (r.audio ?? []).length > 1 && r.partId != null ? r.audio!.map((a) => ({ ...a })) : [],
        volume: lg ? lg.level(r.box) : null,
        canVolume: !!lg,
        canPower: this.d.canTurnOff?.(r.box) ?? false,
      });
    }
    return out;
  }
  /**
   * For the self-test of the ways to watch (tv/selftest.ts): what the box itself last said of the film (its state, its
   * place and when it said it), never the place Core guesses from the time since or from a jump it asked. Null: no
   * play, or the box said no place yet.
   */
  heardOf(box: string): { state: string; positionSec: number | null; at: number } | null {
    const r = this.running.get(box);
    if (!r?.session || r.stop || !r.said) return null;
    return { ...r.said };
  }
  /** The mini player's controls on a play straight on the box: /rate 0 or 1, the jump (`AirPlaySession.scrub`), Stop. */
  async command(box: string, action: DirectAction, value?: unknown, ratingKey?: string): Promise<{ ok: boolean; error?: 'not_playing' | 'bad_value' | 'box_no_answer' | 'box_refused' | 'other_title' | 'not_here' | 'tv_unreachable' | 'tv_shows_other' | 'tv_not_read' | 'tv_is_off' | 'busy' | 'plex_no_answer' | 'plex_cannot_prepare'; note?: 'already_off'; volume?: LgVol }> {
    const run = this.running.get(box);
    if (!run || run.stop) return { ok: false, error: 'not_playing' };
    // A page that shows another title (out of date, or another device's) acts on nothing: never on a newer play.
    if (ratingKey !== undefined && run.ratingKey !== ratingKey) return { ok: false, error: 'other_title' };
    if (action === 'stop') return this.stopPlay(box);
    if (action === 'subtitle' || action === 'audio') {
      const id = Number(value);
      if (!Number.isInteger(id) || id < 0) return { ok: false, error: 'bad_value' };
      return this.change(run, action, id);
    }
    if (action === 'power') {
      if (!this.d.canTurnOff?.(box) || !this.d.turnOff) return { ok: false, error: 'not_here' };
      // Only a TV that shows the box's input: on another input or app, or not readable, nothing is stopped or turned off.
      const shown = this.d.pathShown ? await this.d.pathShown(box).catch(() => 'unknown' as const) : 'unknown';
      if (shown === 'other') return { ok: false, error: 'tv_shows_other' };
      if (shown === 'unknown') return { ok: false, error: 'tv_not_read' };
      if (run.stop || this.running.get(box) !== run) return { ok: false, error: 'not_playing' };
      // Already off: the play is stopped (the viewing ended, as asked), nothing is sent to the TV.
      if (shown === 'off') {
        this.stopPlay(box);
        return { ok: true, note: 'already_off' };
      }
      // The play stopped first (its /stop out, Plex told "stopped" at the last place), then the screen off.
      this.stopPlay(box);
      await run.stopping;
      for (let i = 0; i < 50 && this.running.get(box) === run; i++) await new Promise((r) => setTimeout(r, 100).unref?.());
      return (await this.d.turnOff(box).catch(() => false)) ? { ok: true } : { ok: false, error: 'tv_unreachable' };
    }
    if ((action === 'volume' || action === 'mute') && this.d.lgVolume?.has(box)) {
      const act: VolAct | null = action === 'mute' ? { mute: value === true } : value === 'up' || value === 'down' ? value : null;
      if (!act) return { ok: false, error: 'bad_value' };
      const r = await this.d.lgVolume.act(box, act);
      return r.ok ? { ok: true, volume: r.volume } : { ok: false, error: r.error };
    }
    // No volume without an LG TV on the box's path (the box's own volume is not offered).
    if (action === 'volume' || action === 'mute') return { ok: false, error: 'not_here' };
    if (action !== 'play' && action !== 'pause' && action !== 'seek' && action !== 'skip') return { ok: false, error: 'not_here' };
    const session = run.session;
    if (!session) return { ok: false, error: 'not_playing' };
    let to: number | null = null;
    let ask: Promise<number>;
    if (action === 'pause' || action === 'play') ask = session.rate(action === 'pause' ? 0 : 1, this.limits.controlMs, true);
    else {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: 'bad_value' };
      const i = run.info;
      // Before the box said a place (it is still loading), a jump counts from where the film was sent to start.
      const here = i?.positionSec != null ? i.positionSec + (i.state === 'playing' ? Math.max(0, this.now() - (run.infoAt ?? this.now())) / 1000 : 0) : (run.startSec ?? 0);
      // Never past the film's length or before its start.
      to = Math.min(i?.durationSec ?? Infinity, Math.max(0, action === 'seek' ? n / 1000 : here + n));
      ask = session.scrub(to, this.limits.controlMs, true);
    }
    // The page is answered within the control's own limit; past it the question is given up on softly (its late answer
    // dropped, the connection kept), so a slow box neither loses the play for a jump nor holds its next questions or
    // a Stop behind it for long.
    const said = await Promise.race([ask.catch(() => -1), new Promise<number>((r) => setTimeout(() => r(0), this.limits.controlMs).unref?.())]);
    if (said === 0) return { ok: false, error: 'box_no_answer' };
    if (said < 0) return { ok: false, error: 'box_no_answer' };
    if (said >= 400) return { ok: false, error: 'box_refused' };
    // Taken: the place is the one asked until the box is heard again (a second jump counts from there).
    if (to !== null && run.info) {
      run.info = { ...run.info, positionSec: to };
      run.infoAt = this.now();
    }
    return { ok: true };
  }
  /**
   * Another subtitle (Plex's stream id; 0: none) or sound from the mini player (airplay-subs): kept in Plex first (its
   * conversion reads it), the conversion ended, and the film sent again from where it is, by the way that plays, under
   * a new handle, with the subtitle burned in: the same play (no "stopped", nothing told Plex of an end). One change at
   * a time (rule 4); after each wait the play is looked at again (rule 3): a Stop, Core stopping, or the box's own end
   * during the change ends the change, and the play ends as that. A film paused before is paused again after.
   */
  private async change(run: Running, what: 'subtitle' | 'audio', id: number): Promise<{ ok: boolean; error?: 'bad_value' | 'not_here' | 'busy' | 'not_playing' | 'plex_no_answer' | 'box_no_answer' | 'plex_cannot_prepare' }> {
    if (!run.meta || !run.choice || !run.restart || !run.ratingKey) return { ok: false, error: 'not_here' };
    if (what === 'subtitle' && id !== 0 && !(run.subs ?? []).some((x) => x.id === id)) return { ok: false, error: 'bad_value' };
    if (what === 'audio') {
      if ((run.audio ?? []).length < 2 || run.partId == null) return { ok: false, error: 'not_here' };
      if (!run.audio!.some((a) => a.id === id)) return { ok: false, error: 'bad_value' };
    }
    if (run.changing) return { ok: false, error: 'busy' };
    run.changing = true;
    const gone = () => run.stop || run.off || this.running.get(run.box) !== run;
    const over = () => gone() || !run.session || run.session.ended;
    const trace = this.trace(run.steps);
    try {
      if (run.partId != null && this.d.setStreams) {
        const kept = await Promise.race([this.d.setStreams(run.partId, what === 'subtitle' ? { subtitleStreamID: id } : { audioStreamID: id }).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), this.limits.stepMs).unref?.())]);
        if (over()) return { ok: false, error: 'not_playing' };
        if (!kept) return { ok: false, error: 'plex_no_answer' };
      } else if (over()) return { ok: false, error: 'not_playing' };
      const next = chooseStream(run.meta, run.ratingKey, 0, sessionOf(run.box), { ...((what === 'subtitle' ? id : run.activeSub) ? { subtitle: what === 'subtitle' ? id : run.activeSub } : {}), ...((what === 'audio' ? id : run.audioPick) ? { audio: what === 'audio' ? id : run.audioPick } : {}) });
      if (!next) return { ok: false, error: 'not_here' };
      // Plex is asked first, with the very question the box will ask, whether it can prepare the film that way: a refusal
      // (a subtitle it cannot burn in) changes nothing on the box, and Plex keeps what it had.
      if (next.how === 'hls' && next.session && this.d.decide) {
        const said = await Promise.race([this.d.decide(next.path, next.session).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), this.limits.stepMs).unref?.())]);
        if (over()) return { ok: false, error: 'not_playing' };
        if (said && plexRefused(said)) {
          for (const l of decisionLines(said)) trace(l);
          if (run.partId != null && this.d.setStreams) {
            const back = what === 'subtitle' ? { subtitleStreamID: run.activeSub ?? 0 } : { audioStreamID: run.audioPick ?? run.audio!.find((a) => a.selected)?.id ?? id };
            this.d.setStreams(run.partId, back).catch(() => {});
          }
          return { ok: false, error: 'plex_cannot_prepare' };
        }
      }
      if (what === 'subtitle') run.activeSub = id;
      else {
        run.audioPick = id;
        for (const a of run.audio!) a.selected = a.id === id;
      }
      const i = run.info;
      const paused = i?.state === 'paused';
      const from = Math.max(0, Math.floor((i?.positionSec ?? 0) + (i?.state === 'playing' ? Math.max(0, this.now() - (run.infoAt ?? this.now())) / 1000 : 0)));
      run.reloading = true;
      if (run.choice.how === 'hls') await this.d.stopConversion(sessionOf(run.box)).catch(() => {});
      if (over()) return { ok: false, error: 'not_playing' };
      Object.assign(run.choice, next);
      // The film the box shows now ends with its connection; the new one goes from the same place.
      run.changedFrom = from;
      const old = run.session!;
      run.session = null;
      old.close();
      const fresh = await run.restart(from);
      if (!fresh) {
        if (gone()) return { ok: false, error: 'not_playing' };
        run.lost = 'box_no_answer';
        trace(`the ${what === 'subtitle' ? 'subtitles' : 'sound'} changed in Plex, but the box did not take the film again`);
        return { ok: false, error: 'box_no_answer' };
      }
      if (gone()) {
        await fresh.stop(this.limits.stepMs);
        return { ok: false, error: 'not_playing' };
      }
      run.session = fresh;
      if (paused) await fresh.rate(0, this.limits.stepMs).catch(() => 0);
      trace(`${what === 'subtitle' ? (id ? 'the subtitles changed' : 'the subtitles turned off') : 'the sound changed'} from the mini player: sent again from ${from} s${paused ? ', paused' : ''}`);
      return { ok: true };
    } finally {
      run.reloading = false;
      run.changing = false;
    }
  }
  /** The owner's Stop: the play is stopped, and a title chosen meanwhile is not started (he stopped the box). */
  stopPlay(box: string): { ok: boolean; error?: 'not_playing' } {
    const run = this.running.get(box);
    if (!run) return { ok: false, error: 'not_playing' };
    try {
      if (this.nexts()[box]) this.setNext(box, null);
    } catch {
      /* the play is stopped all the same */
    }
    this.halt(run);
    return { ok: true };
  }
  private halt(run: Running): void {
    if (run.stop) return;
    run.stop = true;
    if (run.session) {
      const s = run.session;
      // The box stops and the play's loop sees it at its next look; the loop waits for this /stop (queued behind a
      // question still out, at most a control's limit) before it closes the connection, so it always goes out.
      run.stopping = s.stop(this.limits.stepMs).catch(() => {});
    }
  }

  // --- "Test AirPlay" -------------------------------------------------------------------------------------------
  /**
   * The owner's "Test AirPlay" on a paired box: the test plays of `PROBE_TESTS` one after another, each at most
   * `probeMs` from its connection and stopped after, traced in fixed words. Saved first (rule 1: a restart in the middle
   * is said as "not known"); answers at once; one test in the house at a time (one test film address), never while the
   * box plays or is set up (rule 4). Stop is the play's Stop.
   */
  probe(box: string, o: { all?: boolean } = {}): { ok: true; since: number } | { ok: false; error: 'not_paired' | 'busy' | 'testing_other' | 'pairing' | 'store_failed' | 'stopping' | 'no_test' } {
    if (!this.d.probeFilm) return { ok: false, error: 'no_test' };
    if (this.stopped) return { ok: false, error: 'stopping' };
    if (!this.paired(box)) return { ok: false, error: 'not_paired' };
    if (this.pairing?.box === box) return { ok: false, error: 'pairing' };
    if (this.running.has(box) || this.jobs()[box]) return { ok: false, error: 'busy' };
    if ([...this.running.values()].some((r) => r.probe)) return { ok: false, error: 'testing_other' };
    const since = this.now();
    try {
      this.setJob(box, { phase: 'probing', since });
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    const run: Running = { box, off: false, stop: false, session: null, info: null, steps: [], probe: true };
    this.running.set(box, run);
    this.log('a test: started');
    const results: ProbeResult[] = [];
    // A box whose way a film or a test proved is tested by that way only, with Apple's sample (airplay-known: the owner
    // saw the full test try ways known to fail); "Test every way again" (`all`) runs the full test.
    const known = o.all ? null : this.knownWay(box);
    run.knownTest = !!known;
    this.runProbe(run, results, known).catch(() => this.endProbe(run, since, 'took_too_long', results));
    return { ok: true, since };
  }

  /** This Mac's `.local` name for the test by name, or null; never printed. */
  private macName(): string | null {
    let h: string | null = null;
    try {
      h = this.d.hostname?.() ?? null;
    } catch {
      h = null;
    }
    const label = typeof h === 'string' ? h.trim().replace(/\.$/, '').replace(/\.local$/i, '') : '';
    return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label) ? `${label}.local` : null;
  }

  /** The way a film or a test proved for this box, when it is one films may use now; else null (the usual order). */
  knownWay(box: string): PlayWay | null {
    const kept = (this.d.state.get<Record<string, PlayWay>>('airplay.ways') ?? {})[box];
    return kept && this.playWays.includes(kept) && this.wayFrom()[box] ? kept : null;
  }
  /** Whether a self-test play of this box goes by its known way only: a way kept, and a skip list from a test. */
  knownOnly(box: string): boolean {
    return !!this.knownWay(box) && !!this.wayFrom()[box]?.skip?.length;
  }

  private async runProbe(run: Running, results: ProbeResult[], known: PlayWay | null = null): Promise<void> {
    const since = this.now();
    const trace = this.trace(run.steps);
    const box = run.box;
    const cut = () => run.off || run.stop || !this.paired(box);
    const end = (e: ProbeEnd) => this.endProbe(run, since, run.off ? 'not_known' : run.stop ? 'stopped' : e, results);
    const where = await Promise.race([this.d.target(box).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), this.limits.probeMs).unref?.())]);
    if (cut()) return end(this.paired(box) ? 'stopped' : 'not_paired');
    if (!where) return end('not_found');
    const film = this.d.probeFilm!;
    const token = film.open();
    const plan: [ProbeTest, PlayWay][] = known ? [['apple', known], [known === 'queue' ? 'queue' : 'address', known]] : PROBE_TESTS.map((t) => [t, t === 'queue' ? 'queue' : 'v2']);
    if (known) trace(`only the way that worked before, and Apple's sample: ${WAY_NAMES[known]}`);
    try {
      for (let i = 0; i < plan.length; i++) {
        if (cut()) return end(this.paired(box) ? 'stopped' : 'not_paired');
        if (i > 0) await new Promise((r) => setTimeout(r, this.limits.probeGapMs).unref?.());
        if (cut()) return end(this.paired(box) ? 'stopped' : 'not_paired');
        const r = await this.probeOne(run, where, plan[i][0], token, trace, plan[i][1]);
        results.push(r);
        for (const l of probeLines(r)) trace(l);
      }
      try {
        this.keepTestedWay(box, since, results, trace, !!known);
      } catch {
        /* the next film starts with the way it would have anyway */
      }
      return end('done');
    } finally {
      film.close();
    }
  }

  private async probeOne(run: Running, where: { host: string; port: number }, test: ProbeTest, token: string, trace: (l: string) => void, way: PlayWay = test === 'queue' ? 'queue' : 'v2'): Promise<ProbeResult> {
    const t0 = this.now();
    const sec = () => Math.round((this.now() - t0) / 1000);
    const film = this.d.probeFilm!;
    const name = test === 'name' ? this.macName() : null;
    trace(way === (test === 'queue' ? 'queue' : 'v2') ? `test ${TEST_WORDS[test]}` : `test ${TEST_SHORT[test]}, ${WAY_NAMES[way]} way`);
    if (test === 'name' && !name) return { test, outcome: 'skipped', way, asked: 0, sec: 0 };
    const asked = () => film.hitsSince(t0);
    const deadline = t0 + this.limits.probeMs;
    const left = () => Math.max(1, deadline - this.now());
    const cut = () => run.off || run.stop || !this.paired(run.box);
    const at = (here: string) => (name ? name : here.includes(':') ? `[${here}]` : here);
    const base = (here: string) => `http://${at(here)}:${this.d.port}/api/airplay/probe/${token}`;
    const credentials = this.paired(run.box) === 'pin' ? (this.keys()[run.box] ?? null) : null;
    const counted = (outcome: ProbeOutcome, more: Partial<ProbeResult> = {}): ProbeResult => {
      const hits = asked();
      const h = hits[0];
      return { test, outcome, way, asked: hits.length, ...(h ? { first: `${h.kind}${h.range ? ' with a range' : ''} (${h.method}), answered ${h.status}` } : {}), ...more, sec: sec() };
    };
    let over = false;
    const starting = this.connect({
      host: where.host,
      port: where.port,
      credentials,
      url: (here) => (test === 'apple' ? this.appleUrl : `${base(here)}/test.mp4`),
      // Core asks itself on the very address (or name) it gives the box: Apple's sample is not asked (Core fetches
      // nothing outside).
      ...(test === 'apple'
        ? {}
        : {
            check: async (here: string) => {
              const r = await this.reach(`${base(here)}/ping`, Math.min(this.limits.checkMs, left()));
              trace(`self-check ${name ? 'by name' : 'by address'}: ${r.status === 200 ? `Core answers (200, ${r.ms} ms)` : `Core did not answer (${r.status ?? r.why ?? 'no answer'})`}`);
            },
          }),
      startSec: 0,
      stepMs: Math.min(this.limits.stepMs, left()),
      gone: () => over || cut(),
      way,
      heardMs: this.limits.heardMs,
      trace,
    });
    let session: AirPlaySession;
    try {
      session = await Promise.race([starting, new Promise<never>((_, reject) => setTimeout(() => reject(new AirPlayError('box_no_answer')), left()).unref?.())]);
    } catch (err) {
      over = true;
      starting.then((s) => s.close(), () => {});
      const code = err instanceof AirPlayError ? err.code : 'garbage';
      const status = err instanceof AirPlayError && typeof err.status === 'number' ? { play: err.status } : {};
      trace(`sending: ${code}`);
      return counted(cut() ? 'stopped' : code === 'said_no' || code === 'refused' ? 'box_refused' : 'no_answer', status);
    }
    run.session = session;
    let last: PlaybackInfo | null = null;
    let outcome: ProbeOutcome | null = null;
    while (this.now() < deadline) {
      if (cut()) {
        outcome = 'stopped';
        break;
      }
      // A look gets a whole step, even one begun a moment before the test's time is up: the time decides only whether
      // another look begins. A look cut by what little was left ended the connection (a request past its limit cannot
      // go on), and the /stop after it was never sent: a test play left on the box.
      const info = await session.info(this.limits.stepMs).catch(() => null);
      // A test only asks whether the box played: what it said on its event channel counts too (any way).
      const heard = session.heardNow();
      if (info) {
        last = info;
        if (info.state === 'playing' || info.state === 'paused' || heard === 'playing' || heard === 'paused' || heard === 'ended') outcome = 'played';
        else if (info.state === 'failed' || heard === 'failed') outcome = 'box_error';
        if (outcome) {
          if (heard && info.state === 'none') last = { ...info, heard: true };
          break;
        }
      } else if (session.ended) {
        trace('the connection to the box closed');
        break;
      }
      await new Promise((r) => setTimeout(r, Math.min(this.limits.pollMs, left())).unref?.());
    }
    // Stopped after, whatever it did: the owner's /stop when it was tapped, else Core's own (bounded).
    if (run.stopping) await run.stopping;
    else await session.stop(this.limits.stepMs);
    run.session = null;
    if (!outcome) outcome = cut() ? 'stopped' : test === 'apple' ? 'not_played' : asked().length ? 'asked_not_played' : 'asked_nothing';
    return counted(outcome, {
      ...(typeof session.playStatus === 'number' ? { play: session.playStatus } : {}),
      ...(last
        ? {
            durationSec: last.durationSec,
            positionSec: last.positionSec,
            ...(last.ready !== undefined ? { ready: last.ready } : {}),
            ...(typeof last.errorCode === 'number' ? { errorCode: last.errorCode } : {}),
            ...(typeof last.status === 'number' ? { infoStatus: last.status } : {}),
            ...(last.heard ? { heard: true } : {}),
          }
        : {}),
    });
  }

  /** Who last chose each box's first way, and when (`airplay.wayFrom`). */
  private wayFrom(): Record<string, WayFrom> {
    const w = this.d.state.get<Record<string, WayFrom>>('airplay.wayFrom');
    return w && typeof w === 'object' ? w : {};
  }
  /**
   * A test whose film of Core played (by address or by name: pyatv's AirPlay 2; or the play queue) makes that way the
   * box's first way for films, the record a film keeps (`airplay.ways`), so the next film does not first spend about
   * 40 s on ways that do not play (airplay-way: the owner's box played only the queue). The ways the test saw fail are
   * kept to be skipped. Never over a way a real film proved after the test began. Apple's sample tells nothing of a way
   * for Core's films; a test where nothing of Core played changes nothing.
   */
  keepTestedWay(box: string, since: number, results: ProbeResult[], trace: (l: string) => void = () => {}, keepSkip = false): void {
    const wayOf = (r: ProbeResult): PlayWay => r.way ?? (r.test === 'queue' ? 'queue' : 'v2');
    // Films go to the box by address: the test by name proves (or fails) nothing of the way films really use.
    const core = results.filter((r) => r.test === 'address' || r.test === 'queue');
    const played = new Set(core.filter((r) => r.outcome === 'played').map((r) => wayOf(r)));
    const way = this.playWays.find((w) => played.has(w));
    if (!way) return;
    const from = this.wayFrom()[box];
    if (from?.by === 'play' && from.at >= since) {
      trace(`${WAY_NAMES[way]} played, but a film proved its own way since the test began: kept`);
      return;
    }
    const failedOutcomes: ProbeOutcome[] = ['asked_nothing', 'asked_not_played', 'box_error', 'box_refused'];
    // A test by the known way only tried that one: what the full test saw fail stays known (airplay-known).
    const skip = (keepSkip ? (from?.skip ?? []) : [...new Set(core.filter((r) => failedOutcomes.includes(r.outcome)).map((r) => wayOf(r)))]).filter((w) => !played.has(w));
    this.d.state.set('airplay.ways', { ...(this.d.state.get<Record<string, PlayWay>>('airplay.ways') ?? {}), [box]: way });
    this.d.state.set('airplay.wayFrom', { ...this.wayFrom(), [box]: { at: this.now(), by: 'test', ...(skip.length ? { skip } : {}) } satisfies WayFrom });
    trace(`${WAY_NAMES[way]} played: films start that way on this box${skip.length ? `; ${skip.map((w) => WAY_NAMES[w]).join(', ')} skipped` : ''}`);
  }

  private endProbe(run: Running, since: number, end: ProbeEnd, results: ProbeResult[]): void {
    if (this.running.get(run.box) === run) this.running.delete(run.box);
    run.session?.close();
    this.d.probeFilm?.close();
    run.steps.push(`end of the test: ${end}`);
    // Core stopping: the job stays saved, and the next start says it as "not known".
    if (run.off && end === 'not_known') return;
    try {
      this.setJob(run.box, null);
      this.endProbeRecord(run.box, { at: since, end, ...(run.knownTest ? { known: true as const } : {}), results, steps: run.steps.slice(-KEPT_PROBE_STEPS) });
    } catch {
      /* the log says it */
    }
    this.log(`a test: ${end}`);
  }

  private async runPlay(run: Running, ratingKey: string, kept: boolean): Promise<void> {
    const trace = this.trace(run.steps);
    run.ratingKey = ratingKey;
    const box = run.box;
    // Item 1: a title in Plex for Apple TV on this box is ended first (its own Back), within a limit; never stops this play.
    if (this.d.endOther) {
      const said = await Promise.race([this.d.endOther(box).catch(() => 'Plex for Apple TV could not be asked: going on'), new Promise<string>((r) => setTimeout(() => r('ending what played in Plex took too long: going on'), this.limits.otherMs).unref?.())]);
      if (said) trace(said);
      if (run.off || run.stop) return this.endPlay(run, run.off ? 'not_known' : 'stopped', {});
    }
    // The path to the screen first (screen-path-1), within its own limits; the send's time starts after it.
    if (this.d.path) {
      const walked = await Promise.race([this.d.path(box).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), 50_000).unref?.())]);
      trace(walked ? 'the path to the screen was walked' : 'the path to the screen could not be walked: going on');
    }
    // The send's time; a second way (below) gets its own, so the whole tap stays bounded by two of them.
    let deadline = this.now() + this.limits.sendMs;
    const left = () => Math.max(1, deadline - this.now());
    const within = <T>(p: Promise<T>, fallback: T) => Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), left()).unref?.())]);
    // Rule 3: after each wait, a stop, a forget or Core stopping is looked at before anything more is sent.
    const cut = () => run.off || run.stop || !this.paired(box);
    const woke = await within(this.d.wake(box), 'not_known' as const);
    trace(`wake first: ${woke === 'awake' ? 'the box is awake' : woke === 'not_paired' ? 'no remote link to wake it with; going on' : 'not known; going on'}`);
    if (cut()) return this.endPlay(run, run.stop ? 'stopped' : 'not_paired', {});
    const where = await within(this.d.target(box), null);
    if (cut()) return this.endPlay(run, run.stop ? 'stopped' : 'not_paired', {});
    if (!where) return this.endPlay(run, 'not_found', {});
    const meta = await within(
      this.d.meta(ratingKey, (x) => {
        run.subtitles = x;
        trace(x === 'fixing' ? "Plex is fixing the title's subtitles first (a chosen file is gone): 30 s at most" : x === 'off' ? 'Plex had not fixed the subtitles in time: this play goes with none' : "Plex fixed the title's subtitles");
      }),
      null,
    );
    if (cut()) return this.endPlay(run, run.stop ? 'stopped' : 'not_paired', {});
    if (!meta) return this.endPlay(run, 'plex_no_answer', {});
    // Plex's kept position, unless it is at the very end (the credits): then from the start, as Plex itself does.
    const durMs = typeof meta.duration === 'number' ? meta.duration : 0;
    const keptMs = typeof meta.viewOffset === 'number' && (!durMs || meta.viewOffset < durMs * 0.95) ? meta.viewOffset : 0;
    const startSec = kept ? Math.floor(keptMs / 1000) : 0;
    // The Hebrew subtitles, burned in by Plex's conversion when the title has them as a file (airplay-subs); kept in
    // Plex first, as its conversion reads the chosen one (best effort: the question names it too).
    const subtitle = hebrewFile(meta);
    const partId = typeof meta.Media?.[0]?.Part?.[0]?.id === 'number' ? meta.Media[0].Part[0].id : null;
    if (subtitle && partId != null && this.d.setStreams) {
      const keptHe = await within(this.d.setStreams(partId, { subtitleStreamID: subtitle }).then(() => true), false);
      if (!keptHe) trace('Plex did not keep the Hebrew subtitles chosen (no answer): asked by the question alone');
      if (cut()) return this.endPlay(run, run.stop ? 'stopped' : 'not_paired', {});
    }
    const choice = chooseStream(meta, ratingKey, startSec, sessionOf(box), subtitle ? { subtitle } : {});
    if (!choice) return this.endPlay(run, 'plex_no_file', {});
    Object.assign(run, { meta, choice, partId, subs: subtitleChoices(meta), activeSub: subtitle ?? 0, audio: soundChoices(meta), startSec });
    trace(subtitle ? "the Hebrew subtitles are burned in by Plex's conversion" : 'no Hebrew subtitles file: the film goes without');
    trace(`the film: ${choice.how === 'direct' ? 'the file as it is' : "Plex's HLS"} (${choice.why}), from ${startSec ? `${Math.round(startSec / 60)} min` : 'the start'}`);
    // By HLS, Plex is asked first whether it can prepare the film, with the very question the box's address will ask:
    // a refusal ends the play here, in its own words and with Plex's reason, and the box is given nothing.
    if (choice.how === 'hls' && choice.session && this.d.decide) {
      const said = await within(this.d.decide(choice.path, choice.session), null);
      for (const l of decisionLines(said)) trace(l);
      if (cut()) return this.endPlay(run, run.stop ? 'stopped' : 'not_paired', { how: choice.how });
      if (said && plexRefused(said)) return this.endPlay(run, 'plex_cannot_prepare', { how: choice.how });
    }
    // The start is said once, to the box: Plex's HLS runs from the film's 0 (Plex numbers a conversion's pieces from
    // its offset, so a box told 0 of a conversion from 426 s asked for pieces Plex never made: 0.9.280), and the file
    // as it is starts at 0 of the film too. The box's positions are then the film's as they are.
    const boxStart = startSec;
    const shift = 0;
    trace(choice.how === 'hls' ? `start: Plex's conversion from the film's 0, the box from ${startSec} s` : `start: the box from ${startSec} s`);
    const handle = this.d.handles.open(box, choice, this.limits.sendMs + this.limits.handleMs);
    run.handled = true;
    run.playAt = null;
    // Every request of the box under its handle: the first few traced as they come, all of them counted at the end.
    let heard = 0;
    let pieces = 0;
    let firstTold = false;
    this.d.handles.watch(box, (h, ended) => {
      if (ended) {
        if (h.kind === 'playlist' && typeof h.first === 'number' && !firstTold) {
          firstTold = true;
          trace(firstLine('box', h.first));
        }
        if (h.kind === 'piece' && ++pieces <= PIECES_TRACED) trace(pieceLine('box', h));
        return;
      }
      if (h.kind === 'ping' || ++heard > HITS_TRACED) return;
      trace(hitLine('box', h, run.playAt ?? null, '/play'));
      if (heard === HITS_TRACED) trace('more requests of the box are counted at the end, not each one');
    });
    try {
      this.setJob(box, { ...(this.jobs()[box] ?? { phase: 'sending', since: this.now() }), phase: 'sending', ratingKey, startSec, how: choice.how });
    } catch {
      /* the play goes on; a restart says it as not known either way */
    }
    const credentials = this.paired(box) === 'pin' ? (this.keys()[box] ?? null) : null;
    const path = choice.path.split('?')[0];
    const base = (here: string) => `http://${here.includes(':') ? `[${here}]` : here}:${this.d.port}/api/airplay/stream/${handle}`;
    // The way pyatv takes first (AirPlay 2), or the one that last got this box to ask Core for a film; the other is
    // tried once more in the same tap when the box asks nothing (airplay-play2: the owner's box took /play and never
    // asked).
    const kept_ = (this.d.state.get<Record<string, PlayWay>>('airplay.ways') ?? {})[box];
    const firstWay: PlayWay = kept_ && this.playWays.includes(kept_) ? kept_ : (this.playWays[0] ?? PLAY_WAY);
    // The ways the box's last test saw fail go last (airplay-way), the rest keep their order: never left out, so a test
    // can never make a box unplayable (the check of airplay-subs, S5).
    const skip = (this.wayFrom()[box]?.skip ?? []).filter((w) => w !== firstWay && this.playWays.includes(w));
    // The self-test's play goes by the known way only: no fallback to the ways a test saw fail (airplay-known).
    const onlyKnown = !!run.knownOnly && this.knownOnly(box);
    run.knownOnly = onlyKnown;
    if (onlyKnown) trace(`only the way that worked before: ${WAY_NAMES[firstWay]}`);
    else if (skip.length) trace(`tried last, as the last test saw it fail: ${skip.map((w) => WAY_NAMES[w]).join(', ')}`);
    run.skipped = onlyKnown ? [] : skip;
    const ways: PlayWay[] = onlyKnown ? [firstWay] : [firstWay, ...this.playWays.filter((w) => w !== firstWay && !skip.includes(w)), ...skip];
    for (let n = 0; n < ways.length; n++) {
      const way = ways[n];
      if (n > 0) {
        trace(`${n === 1 ? 'second' : 'third'} way: ${way === 'v1' ? 'AirPlay 1' : way === 'v2' ? 'AirPlay 2' : 'the play queue'} (the box asked nothing the way before)${skip.includes(way) ? ', the one the last test saw fail' : ''}`);
        deadline = this.now() + this.limits.sendMs;
        run.playAt = null;
      }
      let session: AirPlaySession;
      // The start is kept: when the send's limit (or a stop) wins the race, a start still going on is told it is over
      // (`gone`, asked before each of its steps) and the session it may still bring is closed: never a /play for a closed
      // address, never a keep-alive left running against the box.
      let over = false;
      const starting = this.connect({
        host: where.host,
        port: where.port,
        credentials,
        url: (here) => `${base(here)}${path}`,
        // Before /play: Core asks itself on the very address it gives the box (answered by the relay, never Plex).
        // An answer says Core listens there; it cannot say whether the Mac's firewall lets the box in.
        check: async (here) => {
          const r = await this.reach(`${base(here)}/ping`, Math.min(this.limits.checkMs, left()));
          trace(r.status === 200 ? `self-check: Core answers on the film's address (200, ${r.ms} ms)` : `self-check: Core did not answer on the film's address (${r.status ?? r.why ?? 'no answer'})`);
          run.playAt = this.now();
        },
        startSec: boxStart,
        stepMs: Math.min(this.limits.stepMs, left()),
        gone: () => over || cut(),
        way,
        heardMs: this.limits.heardMs,
        trace,
      });
      try {
        session = await Promise.race([starting, new Promise<never>((_, reject) => setTimeout(() => reject(new AirPlayError('box_no_answer')), left()).unref?.())]);
      } catch (err) {
        over = true;
        starting.then((s) => s.close(), () => {});
        const code = err instanceof AirPlayError ? err.code : 'garbage';
        trace(`sending: ${code}`);
        const end: PlayEnd = code === 'not_this_box' || code === 'needs_pin' ? 'pair_again' : code === 'said_no' || code === 'refused' ? 'box_refused' : code === 'box_no_answer' || code === 'closed' ? 'box_no_answer' : 'box_refused';
        if (!run.stop && !run.knownOnly) this.dropSkip(box, trace);
        return this.endPlay(run, run.stop ? 'stopped' : end, { how: choice.how });
      }
      run.session = session;
      if (cut()) {
        await session.stop(this.limits.stepMs);
        return this.endPlay(run, run.stop ? 'stopped' : 'not_paired', { how: choice.how });
      }
      // A subtitle or sound changed from the mini player: the film sent again from a place, by this way that plays,
      // under a new handle (its requests traced and counted as the first), within a send's limit.
      run.restart = async (fromSec) => {
        const h = this.d.handles.open(box, run.choice!, this.limits.sendMs + this.limits.handleMs);
        const p = run.choice!.path.split('?')[0];
        const at = (here: string) => `http://${here.includes(':') ? `[${here}]` : here}:${this.d.port}/api/airplay/stream/${h}`;
        let late = false;
        const again = this.connect({ host: where.host, port: where.port, credentials, url: (here) => `${at(here)}${p}`, check: async () => void (run.playAt = this.now()), startSec: fromSec, stepMs: this.limits.stepMs, gone: () => late || run.stop || run.off, way, heardMs: this.limits.heardMs, trace });
        try {
          return await Promise.race([again, new Promise<never>((_, reject) => setTimeout(() => reject(new AirPlayError('box_no_answer')), this.limits.sendMs).unref?.())]);
        } catch {
          late = true;
          again.then((x) => x.close(), () => {});
          return null;
        }
      };
      try {
        this.setJob(box, { ...(this.jobs()[box] ?? { since: this.now() }), phase: 'playing', ratingKey, startSec, how: choice.how });
      } catch {
        /* as above */
      }
      this.log('a play: the box took the film');
      const r = await this.follow(run, session, ratingKey, choice, startSec, shift, trace, way, n + 1 < ways.length);
      if (r !== 'try_again') return;
    }
  }

  /** While the box plays: its position every few seconds, Plex told it, and the end said in plain words. */
  private async follow(run: Running, session: AirPlaySession, ratingKey: string, choice: StreamChoice, startSec: number, shift: number, trace: (l: string) => void, way: PlayWay = PLAY_WAY, another = false): Promise<void | 'try_again'> {
    // Every stall the box says while it plays (its buffer empty), as its playback is asked every few seconds.
    const stalls = (run.stalls ??= new Stalls());
    const ref = () => run.playAt ?? this.now();
    const stall = (state: string, positionSec: number | null) => stalls.note(state, positionSec, this.now(), ref(), trace, () => minuteLine(this.d.handles.hitsFor(run.box), ref(), this.now()));
    // The way that gets the box to ask Core for its film is kept for its next tap (memory of what worked).
    let wayKept = false;
    const keepWay = () => {
      if (wayKept) return;
      wayKept = true;
      try {
        this.d.state.set('airplay.ways', { ...(this.d.state.get<Record<string, PlayWay>>('airplay.ways') ?? {}), [run.box]: way });
        // Proved by a film: newer than any test, and nothing skipped any more (airplay-way).
        this.d.state.set('airplay.wayFrom', { ...this.wayFrom(), [run.box]: { at: this.now(), by: 'play' } satisfies WayFrom });
      } catch {
        /* the next tap starts with pyatv's first way */
      }
    };
    const box = run.box;
    let tookAt = this.now();
    let seen = false;
    let seenAt = 0;
    let misses = 0;
    let lastTold = 0;
    let pos = startSec;
    let dur = choice.durationSec ?? 0;
    let relayTold = false;
    let silentTold = false;
    // The film was sent again by a change: Plex is told "stopped" at the end even before the box is seen again.
    let resumed = false;
    const tell = (state: 'playing' | 'paused' | 'stopped') => {
      if (!dur) return;
      // The last place the box said while it played, and Plex's own length (the box's length of a converted film is
      // what Plex had converted so far: told as the length, Plex would mark the film watched).
      if (state === 'stopped') trace(`Plex was told "stopped" at ${Math.round(pos)} s of ${Math.round(dur)} s`);
      this.d.timeline(ratingKey, state, pos * 1000, dur * 1000, sessionOf(box)).catch(() => trace('Plex was not told the position (no answer)'));
    };
    for (;;) {
      if (run.off) return this.endPlay(run, 'not_known', { how: choice.how, playedSec: seen ? Math.round((this.now() - seenAt) / 1000) : undefined });
      // A subtitle or sound change sends the film again: the play waits for it (it owns the session meanwhile).
      if (run.reloading) {
        await new Promise((r) => setTimeout(r, this.limits.pollMs).unref?.());
        continue;
      }
      if (run.session !== session) {
        if (!run.session) {
          // The change ended with no film on the box: a Stop meanwhile, or the box did not take it again.
          if (run.stop && run.stopping) await run.stopping;
          if (run.changedFrom !== undefined) pos = run.changedFrom;
          if (seen || resumed || run.changedFrom !== undefined) tell('stopped');
          return this.endPlay(run, run.stop ? 'stopped' : (run.lost ?? 'connection_lost'), { how: choice.how, playedSec: seen ? Math.round((this.now() - seenAt) / 1000) : undefined });
        }
        // The film sent again: followed from its new start, as the first was (the same play).
        session = run.session;
        seen = false;
        resumed = true;
        if (run.changedFrom !== undefined) pos = run.changedFrom;
        tookAt = this.now();
        misses = 0;
      }
      if (run.stop || session.ended) {
        if (!run.stop) trace('the connection to the box closed');
        // The owner's /stop first: closing the connection before it went out would cancel it.
        if (run.stop && run.stopping) await run.stopping;
        if (seen || resumed) tell('stopped');
        if (!run.stop) session.close();
        return this.endPlay(run, run.stop ? 'stopped' : 'connection_lost', { how: choice.how, playedSec: seen ? Math.round((this.now() - seenAt) / 1000) : undefined });
      }
      let info = await session.info(this.limits.stepMs).catch(() => null);
      if (run.off || run.stop) continue;
      // A queued film whose box's words are old (it refuses /playback-info and said nothing new): a film it said it
      // paused stays so (the box still answers); else it is followed only while it still fetches the film from Core's
      // relay, and counts as unanswered once it neither speaks nor fetches (the re-check of airplay-probe).
      // Paused, and nothing said since for a long time: ended, Plex told the place (the third check, CK-L).
      if (info?.stale && info.state === 'paused' && (info.heardAgeMs ?? 0) >= this.limits.pausedMs) {
        if (info.positionSec !== null) pos = info.positionSec;
        if (info.durationSec) dur = info.durationSec;
        trace(`the box said it paused and nothing more for ${Math.round((info.heardAgeMs ?? 0) / 60_000)} min: ended there`);
        if (seen || resumed) tell('stopped');
        await session.stop(this.limits.stepMs);
        return this.endPlay(run, 'paused_too_long', { how: choice.how, playedSec: seen ? Math.round((this.now() - seenAt) / 1000) : undefined });
      }
      if (info?.stale && info.state !== 'paused') {
        if (this.d.handles.activeWithin(box, this.limits.relayAliveMs)) {
          if (!relayTold) trace('the box says nothing of the film but still fetches it from Core: followed by that');
          relayTold = true;
        } else {
          if (!silentTold) trace(`the box said nothing of the film and fetched none of it for ${Math.round(this.limits.relayAliveMs / 1000)} s`);
          silentTold = true;
          info = null;
        }
      }
      if (!info) {
        if (++misses >= this.limits.missesAllowed) {
          trace(`the box did not answer ${misses} times in a row`);
          if (seen || resumed) tell('stopped');
          session.close();
          return this.endPlay(run, 'box_no_answer', { how: choice.how });
        }
      } else {
        misses = 0;
        // The box asked Core for its film this way: the way is kept for its next tap.
        if (asked(this.d.handles.hitsFor(box)).length || info.state === 'playing' || info.state === 'paused') keepWay();
        // The film's position: the box's own, plus where Plex's conversion began (HLS). Shown and told as that.
        if (info.positionSec !== null) info.positionSec += shift;
        run.info = info;
        run.infoAt = this.now();
        // The box's own word on its place: from /playback-info, now; from the queue's event channel, when it said it.
        run.said = info.heard ? (info.said ? { state: info.state, positionSec: info.said.positionSec + shift, at: this.now() - info.said.ageMs } : null) : { state: info.state, positionSec: info.positionSec, at: this.now() };
        stall(info.stalled && info.state === 'playing' ? 'buffering' : info.state, info.positionSec);
        this.d.handles.extend(box, this.limits.handleMs);
        if (info.state === 'failed') {
          trace(`the box said an error${typeof info.errorCode === 'number' ? ` (${info.errorCode})` : ''}`);
          if (seen || resumed) tell('stopped');
          await session.stop(this.limits.stepMs);
          return this.endPlay(run, 'box_error', { how: choice.how, ...(typeof info.errorCode === 'number' ? { code: info.errorCode } : {}) });
        }
        if (info.state === 'none') {
          if (seen) {
            trace('the box plays nothing any more');
            tell('stopped');
            session.close();
            return this.endPlay(run, 'ended', { how: choice.how, playedSec: Math.round((this.now() - seenAt) / 1000) });
          }
          // Nothing asked of Core since /play, past the asking limit (or the loading one): the box never reached Core.
          const since = run.playAt ?? tookAt;
          if (!asked(this.d.handles.hitsFor(box)).length && (this.now() - since >= this.limits.askMs || this.now() - tookAt > this.limits.loadMs)) {
            trace(`the box asked Core nothing within ${Math.round((this.now() - since) / 1000)} s of /play`);
            const fw = await this.readFirewall();
            trace(describeFirewall(fw));
            // A stop or Core stopping while the firewall was read (rule 3): that end, not "never asked".
            if (run.off || run.stop) continue;
            // After a change, the box did not take the film again: no other way is tried (it played this one), the
            // play ends as unanswered, Plex told "stopped" at the place of the change (the check of airplay-subs, S1).
            if (resumed) return this.lostAfterChange(run, session, tell, trace, choice.how);
            await session.stop(this.limits.stepMs);
            // Once more in the same tap, the other way (its own limit): the box took /play and asked nothing.
            if (another && !run.off && !run.stop) {
              run.session = null;
              return 'try_again';
            }
            // Every way of the tap failed: the test's skip list is dropped, and with it involved the firewall is not blamed.
            const skipped = !!run.skipped?.length;
            // A play by the known way only tried one way: the skip list stays.
            if (!run.knownOnly) this.dropSkip(box, trace);
            return this.endPlay(run, 'box_never_asked', { how: choice.how, why: skipped ? 'way_skipped' : firewallWhy(fw) });
          }
          if (this.now() - tookAt > this.limits.loadMs) {
            if (resumed) return this.lostAfterChange(run, session, tell, trace, choice.how);
            const bad = onlyErrors(this.d.handles.hitsFor(box));
            if (bad !== null) {
              trace(`the box asked Core for the film and got only errors (mostly ${bad})`);
              await session.stop(this.limits.stepMs);
              return this.endPlay(run, 'box_got_errors', { how: choice.how, code: bad });
            }
            trace(`the box did not start playing within ${Math.round(this.limits.loadMs / 1000)} s`);
            await session.stop(this.limits.stepMs);
            return this.endPlay(run, 'never_started', { how: choice.how });
          }
        } else {
          if (!seen) {
            seen = true;
            seenAt = this.now();
            trace(`the box plays (after ${Math.round((seenAt - tookAt) / 1000)} s)`);
            if (info.positionSec !== null) trace(`the first position the box said: ${Math.round(info.positionSec - shift)} s`);
            const refused = this.d.handles.refusedFor(box);
            if (refused) trace(`the box asked ${refused} address(es) its film's address does not reach (refused)`);
          }
          if (info.positionSec !== null) pos = info.positionSec;
          // Plex's own length when it knows it (a converted film's length on the box grows as Plex converts).
          if (info.durationSec && !choice.durationSec) dur = info.durationSec;
          if (this.now() - lastTold >= this.limits.timelineMs) {
            lastTold = this.now();
            tell(info.state === 'paused' ? 'paused' : 'playing');
            try {
              const j = this.jobs()[box];
              if (j) this.setJob(box, { ...j, posSec: pos, durSec: dur });
            } catch {
              /* told to Plex all the same */
            }
          }
        }
      }
      await new Promise((r) => setTimeout(r, this.quickFor(box) ? Math.min(1000, this.limits.pollMs) : this.limits.pollMs).unref?.());
    }
  }

  /** A film sent again by a change that the box did not take: unanswered, Plex told "stopped" at the change's place. */
  private async lostAfterChange(run: Running, session: AirPlaySession, tell: (s: 'stopped') => void, trace: (l: string) => void, how: StreamChoice['how']): Promise<void> {
    trace('the box did not take the film again after the change');
    tell('stopped');
    await session.stop(this.limits.stepMs);
    return this.endPlay(run, 'box_no_answer', { how });
  }
  /** The skip list of the box's last test, dropped when a tap tried every way and none played. */
  private dropSkip(box: string, trace: (l: string) => void): void {
    const from = this.wayFrom()[box];
    if (!from?.skip?.length) return;
    try {
      const { skip: _gone, ...rest } = from;
      void _gone;
      this.d.state.set('airplay.wayFrom', { ...this.wayFrom(), [box]: rest });
      trace('no way played in this tap: what the last test saw fail is tried in its order again next time');
    } catch {
      /* tried last again next time, never left out */
    }
  }

  private endPlay(run: Running, end: PlayEnd, more: { how?: StreamChoice['how']; code?: number; playedSec?: number; why?: EndWhy }): void {
    if (run.ended) return;
    run.ended = true;
    if (this.running.get(run.box) === run) this.running.delete(run.box);
    run.session?.close();
    if (run.handled) {
      this.d.handles.watch(run.box, null);
      try {
        const hits = this.d.handles.hitsFor(run.box);
        for (const l of hitsSummary('box', hits, run.playAt ? this.d.handles.strays(run.playAt) : 0)) run.steps.push(l);
        const stalled = run.stalls?.summary(this.now());
        if (stalled) run.steps.push(stalled);
        if (run.playAt) for (const l of relayByMinute(hits, run.playAt)) run.steps.push(l);
      } catch {
        /* the count only */
      }
    }
    this.d.handles.close(run.box);
    if (more.how === 'hls') this.d.stopConversion(sessionOf(run.box)).catch(() => {});
    run.steps.push(`end: ${end}`);
    // Core stopping: the job stays saved, and the next start says it as "not known" (with the last position).
    if (run.off && end === 'not_known') return;
    try {
      this.setJob(run.box, null);
      this.endLast(run.box, { at: this.now(), end, ...(more.how ? { how: more.how } : {}), ...(typeof more.code === 'number' ? { code: more.code } : {}), ...(more.why ? { why: more.why } : {}), ...(typeof more.playedSec === 'number' ? { playedSec: more.playedSec } : {}), steps: run.steps.slice(-KEPT_STEPS) });
      this.count(end);
      // Seen playing, then ended on the box or by the owner's stop: the way works on this box (kept for good).
      if (typeof more.playedSec === 'number' && (end === 'ended' || end === 'stopped')) this.d.state.set('airplay.proven', { ...(this.d.state.get<Record<string, number>>('airplay.proven') ?? {}), [run.box]: this.now() });
    } catch {
      /* the log says it */
    }
    this.log(`a play: ${end}`);
    this.startNext(run.box);
  }
  /** The title chosen while this one played (item 1), once it has ended: started now, its intent let go first. */
  private startNext(box: string): void {
    let next: Next | undefined;
    try {
      next = this.nexts()[box];
      if (!next) return;
      this.setNext(box, null);
    } catch {
      return;
    }
    if (this.stopped || this.running.has(box) || !this.paired(box) || this.pairing?.box === box) return;
    const r = this.start(box, next.ratingKey, next.from === 'kept');
    if (!r.ok) this.log('a play: the title chosen next could not be started (it could not be saved)');
  }
  /** The firewall, within the step's limit; not known when it cannot be read. */
  private async readFirewall(): Promise<FwState> {
    if (!this.d.firewall) return FW_NOT_KNOWN;
    return Promise.race([this.d.firewall().catch(() => FW_NOT_KNOWN), new Promise<FwState>((r) => setTimeout(() => r(FW_NOT_KNOWN), this.limits.stepMs).unref?.())]);
  }
  private endLast(box: string, last: Last): void {
    this.d.state.set('airplay.last', { ...this.lasts(), [box]: last });
  }
}

/** The one instance, for State now and the report. */
export const airplayVideo: { instance: AirPlayVideo | null } = { instance: null };
