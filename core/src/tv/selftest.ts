/**
 * The self-test of the ways to watch (docs/STATE-MACHINES.md, "Self-test of the ways to watch"): on the owner's one tap,
 * for the one screen he chose (an LG TV with the players that reach it through "Connected to", or a player with no
 * path set), every way to watch on it is tried in turn with one short play of one test title, and each step is checked
 * from the device's own state and from Plex's sessions. The verdicts go to the page, State now and the report, so a
 * report tells whether each way works without the owner watching the screen.
 *
 *   idle → running (one way after the other: prepare → start → sound down → plays → Plex sees it → pause → resume →
 *          seek → subtitles → stop → Plex kept the place → not watched → restore) → putting back → done | cancelled |
 *          someone_watching | not_known → idle
 *
 * Saved before anything is sent (rule 1): the job (`selftest.job`: the screen, the title, Plex's watched state of the
 * title before the run, the ways, which one runs, the verdicts so far, what each screen was, the sound it turned off).
 * A restart in the middle never carries on: the way that ran and those after it are "not known". Then, in either case,
 * the run puts back what it changed (the film stopped where it still plays, the sound, each screen, Plex's place of
 * the film), every minute until each is confirmed, for a day at most; only then is the job cleared.
 * One run at a time (rule 4); every step has its own limit and each way a limit for the whole of it (rule 7); the route
 * answers at once (rule 8). Never while somebody watches; never by itself (only the owner's tap starts it).
 */
import crypto from 'node:crypto';

export type Way = 'lg_plex' | 'cast' | 'airplay' | 'atv_plex';
export type DeviceKind = 'lg_tv' | 'cast_tv' | 'apple_tv';
export type StepName = 'screen' | 'start' | 'sound' | 'plays' | 'plex_sees' | 'pause' | 'resume' | 'seek' | 'subtitles' | 'stop' | 'plex_kept' | 'not_watched' | 'restore' | 'late';
export type Verdict = 'ok' | 'failed' | 'not_known' | 'not_offered';
/** Why a step ended so, in fixed words (the page's, State now's and the report's vocabulary). */
export type Why =
  | 'known_way_failed'
  | 'box_not_ready'
  | 'box_busy'
  | 'was_on'
  | 'woken'
  | 'off_cannot_wake'
  | 'not_reached'
  | 'no_screen_known'
  | 'sent'
  | 'refused'
  | 'never_played'
  | 'device_said_playing'
  | 'muted'
  | 'not_muted'
  | 'position_moved'
  | 'position_still'
  | 'no_answer'
  | 'listed_moving'
  | 'listed_still'
  | 'not_listed'
  | 'paused'
  | 'not_paused'
  | 'playing_again'
  | 'not_playing_again'
  | 'moved_to_place'
  | 'not_moved'
  | 'track_on'
  | 'track_off'
  | 'no_hebrew_file'
  | 'ended'
  | 'still_playing'
  | 'still_listed'
  | 'kept_near'
  | 'kept_elsewhere'
  | 'count_same'
  | 'count_changed'
  | 'put_back'
  | 'not_put_back'
  | 'nothing_to_put_back'
  | 'out_of_time'
  | 'cancelled'
  | 'restarted'
  | 'someone_watching'
  | 'plex_no_answer'
  | 'by_plex_only'
  | 'nothing_late'
  | 'late_start_stopped'
  | 'late_start_not_stopped';

export interface Target {
  /** The device's own key: `lg-<tv id>`, `cast-<list key>`, `atv-<card id>`. Inside Core and the page only. */
  device: string;
  kind: DeviceKind;
  way: Way;
  /** The device's name (the page only; never the report). */
  name: string;
}
export interface Screen {
  /** `lg-<tv id>` for an LG TV, else the player's own key (a player with no path to a TV). */
  id: string;
  kind: DeviceKind;
  name: string;
  ways: Target[];
  /** A player with no "Connected to" set: shown under its own name, with a word to set it. */
  noPath?: boolean;
}

/** A device's state as it says it (or as Plex lists it, `source: 'plex'`). `at`: when it was heard (epoch ms). */
export interface Read {
  state: 'playing' | 'paused' | 'buffering' | 'idle' | 'none';
  positionSec: number | null;
  at: number;
  source: 'device' | 'plex';
}
/** A line of Plex's `/status/sessions`. */
export interface SessionLine {
  ratingKey: string;
  playerId?: string;
  product?: string;
  address?: string;
  state?: string;
  viewOffsetMs?: number;
  /** Plex's own id of this playing session (its `Session.id`): tells the test's play from another of the same film. */
  session?: string;
}
export interface PlexMark {
  viewOffsetMs: number;
  viewCount: number;
  durationMs: number;
}
export type ScreenBefore = 'was_on' | 'woken' | 'off_cannot_wake' | 'not_known';
/**
 * What the screen was before a way, saved in the job before anything is sent (rule 1), so that the end of the way, or
 * the run's putting back after a restart, puts it back: the LG's power as it said it (`unknown` when it did not answer:
 * then its power is left as it is) and the app in front; whether the Apple TV was asleep.
 */
export interface ScreenSaved {
  /** `woken_by_test`: it did not answer before, and the test's own play then woke it (positively off before). */
  tv?: { id: string; power: 'on' | 'screen_off' | 'unknown' | 'woken_by_test'; app: string | null; apps?: string[] };
  box?: { id: string; asleep: boolean };
}
/** The screen as read now (its power and the app in front), to tell whether it is still as the test left it. */
export interface ScreenNow {
  power: 'on' | 'screen_off';
  app: string | null;
}
/** One part of a way's sound (the TV's, the Cast device's own): read, and set, each with its own limit. */
export interface SoundPart {
  part: 'tv' | 'device';
  /** Muted now? null: not known (no answer). */
  read(): Promise<boolean | null>;
  /** Muted or not: whether the device took it. */
  set(muted: boolean): Promise<boolean>;
}

/** One way on one device, driven: the wiring (tv/selftestways.ts) makes it from each way's own machine. */
export interface WayDriver {
  /** The screen before the play, read without changing it: the step's word, and what to save to put it back. */
  prepare(): Promise<{ before: ScreenBefore; saved: ScreenSaved | null }>;
  /**
   * The play sent (from Plex's kept position, which the run set first). True when the device took it. `signal`: aborted
   * when the start's limit passed, so a play still on its way (waking the TV) sends nothing more.
   */
  start(ratingKey: string, signal: AbortSignal): Promise<boolean>;
  /** The device's own state now; null: no answer. */
  read(): Promise<Read | null>;
  pause(): Promise<boolean>;
  resume(): Promise<boolean>;
  /** A jump to this place; absent: the way has no jump. */
  seek?(toSec: number): Promise<boolean>;
  stop(): Promise<boolean>;
  /** The parts of the sound this way can turn off (none: the step is "not offered"). */
  sound?: SoundPart[];
  /** The Hebrew subtitles' track as the device says it; absent: not checked on this way. */
  subtitles?(): Promise<'on' | 'off' | 'no_file' | null>;
  /** Whether a Plex session is this device's play. */
  mine(s: SessionLine): boolean;
  /** The reason of a start that failed, when the way has its own (an AirPlay box played by its known way only). */
  failWhy?(): Why | null;
  /**
   * The screen put back as it was saved: turned off only when it was positively off before (its screen said off, or
   * the test's own play woke it) and only while it still shows Plex or the test's input and nobody else watches; its
   * app back when it was on. False: not taken (tried again).
   */
  finish(saved: ScreenSaved | null): Promise<boolean | null>;
  /** The screen now, read without changing it; null: no answer (nothing is done that minute). Absent: not readable. */
  look?(): Promise<ScreenNow | null>;
  /** Whether the test's own play woke the TV (asked right after the start). */
  woke?(): boolean;
}

export interface SelfTestDeps {
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  screens: () => Screen[];
  driver: (t: Target) => WayDriver | null;
  plex: {
    /** Plex's watched state of the title; null: no answer. */
    mark: (ratingKey: string) => Promise<PlexMark | null>;
    sessions: () => Promise<SessionLine[] | null>;
    /** Plex's kept position set (`/:/progress`). */
    setOffset: (ratingKey: string, ms: number) => Promise<boolean>;
    /** Unwatched, with no kept place (`/:/unscrobble`). Only ever used on a title that was unwatched before the run. */
    unwatched: (ratingKey: string) => Promise<boolean>;
    /**
     * The films to choose from: never watched, of at least ten minutes; those with no kept place first (`fresh`: the
     * run leaves them exactly as they were), shortest first.
     */
    films: () => Promise<Film[] | null>;
  };
  /** Somebody watches now (viewing mode). */
  watching: () => boolean;
  /**
   * What the chosen TV shows now, read without changing it: `free` (off, its screen off, Plex or its home screen),
   * `busy` (another app or an input), `not_known` (on, and it did not say what). Absent: not checked.
   */
  screenNow?: (screen: Screen) => Promise<'free' | 'busy' | 'not_known'>;
  /** A TV the test turned on, turned off on the owner's tap: only while it shows one of `apps` (the test's input, Plex). */
  turnOff?: (tv: string, apps: string[]) => Promise<'off' | 'showing_other' | 'no_answer'>;
  /** The test film hidden from Recently watched (only one the run found untouched). */
  hide?: (ratingKey: string) => void;
  log?: (line: string) => void;
}

export type Film = { key: string; title: string; minutes: number; fresh: boolean };
export interface StepResult {
  step: StepName;
  verdict: Verdict;
  why?: Why;
  /** The device's own word for its state (a fixed set). */
  said?: Read['state'];
}
export interface WayResult {
  device: string;
  kind: DeviceKind;
  way: Way;
  /** A short id of the device (a hash), the same at every run; never its name or address. */
  short: string;
  steps: StepResult[];
  ms: number;
}
type PlexBack = 'put_back' | 'not_put_back' | 'nothing_to_put_back' | 'not_known' | 'changed_after';
/** What the run puts back, by kind. */
type Item = 'sound' | 'screen' | 'plex' | 'plays';
interface Job {
  /** The run's own token: every try of its putting back checks it after each wait, and writes nothing once it changed. */
  id?: string;
  since: number;
  /** `running`: ways are played. `putting_back`: every way is over; what the run changed is being put back. */
  phase?: 'running' | 'putting_back';
  screen: string;
  screenKind: DeviceKind;
  ratingKey: string;
  before: PlexMark | null;
  targets: Target[];
  at: number;
  results: WayResult[];
  /**
   * The sound the run turned off and has not put back yet, by device, way and part (saved before the mute is sent,
   * rule 1): `was` whether it was off before the run (null: not known); `sent` whether the device confirmed the mute.
   */
  muted?: Record<string, { was: boolean | null; sent?: boolean }>;
  /** What each way's screen was before it (saved before the play), until it is put back. */
  screens?: Record<string, ScreenSaved>;
  /** A restart cut the run: the test's own play may still run, and is stopped first. */
  cut?: boolean;
  /** How the run ended, and since when it puts things back (its 3 minutes start there). */
  end?: RunEnd;
  backSince?: number;
  plexBack?: PlexBack;
  /**
   * What the test LEFT, read once right at the end of the ways (never later): Plex's place and count of the film, each
   * part of the sound still to put back (muted?), each screen still to put back. Null: not read; such an item is
   * never acted on, only listed for the owner.
   */
  left?: { plex?: { viewOffsetMs: number; viewCount: number } | null; sound?: Record<string, boolean | null>; screens?: Record<string, ScreenNow | null> };
  /** Plex confirmed put back (or found changed): never read or set again. */
  plexDone?: boolean;
  /** The test's own Plex session of each way (`Session.id`), so a restart stops only that play. */
  plays?: Record<string, string>;
  changedAfter?: Exclude<Item, 'plays'>[];
  /** The TVs the test turned on (the card offers to turn them off; never done by itself). */
  woke?: Woke[];
  /** The way a restart cut while it played: listed as maybe still playing unless its own play was stopped. */
  cutWay?: string;
}
/** A TV the test turned on: the card says it and offers "Turn it off" (done only on that tap, and only while it shows one of `apps`). */
export interface Woke {
  tv: string;
  device: string;
  apps: string[];
  /** The owner's tap, and how it went. */
  done?: 'off' | 'showing_other' | 'no_answer';
}
/** What was not put back, for the card to say in plain words (with the device's name) and the report by kind only. */
export type LeftItem = { item: 'plex'; atSec: number } | { item: 'sound' | 'screen' | 'plays'; device: string; way: Way };
export type RunEnd = 'done' | 'cancelled' | 'not_known' | 'someone_watching';
export interface Last {
  at: number;
  since: number;
  screen: string;
  screenKind: DeviceKind;
  end: RunEnd;
  results: WayResult[];
  /** Plex's watched state of the title put back at the end: yes, no, nothing to put back. */
  plexBack: PlexBack;
  /** What was not put back (within the 3 minutes, or without a reading of what the test left): to do by hand. */
  leftOver?: LeftItem[];
  /** The TVs the test turned on: the card offers to turn them off. */
  woke?: Woke[];
  /** The film (its key: the card names it; never in the report). */
  ratingKey?: string;
  /** The owner said he checked the sound this run may have left off ("I checked it"): a new run is no longer held. */
  soundChecked?: boolean;
  /** Items someone changed after the test (the owner, another app): left as they are, never undone. */
  changedAfter?: Exclude<Item, 'plays'>[];
  /** The owner's "Stop putting back" ended it. */
  stoppedBack?: boolean;
}

export const SELFTEST_LIMITS = {
  /** One way on one device, all of it (the Apple TV's Plex by search types the title: more). */
  wayMs: 240_000,
  atvWayMs: 330_000,
  /** The screen read before a way (an LG's first read takes up to ~19 s: its connection, pairing and question). */
  prepareMs: 25_000,
  startMs: 90_000,
  atvStartMs: 150_000,
  /** The play's position must move this much… */
  advanceSec: 4,
  /** …within this long (at least 5 s). */
  advanceMs: 6000,
  /**
   * How long a play may take to be seen moving on: by the device's own word (a Cast device after Play fills its buffer
   * first: the Nov 19 run said "did not play again" for a film that did), and by Plex's sessions (Plex for the Apple
   * TV tells Plex its place only every ten seconds or so: "the film does not move" on Nov 18 for a film that played).
   */
  moveMs: 20_000,
  plexMoveMs: 45_000,
  controlMs: 12_000,
  /** The device says it plays again after Play (it may buffer first), and is at the place after a jump (buffering). */
  resumeMs: 25_000,
  seekMs: 30_000,
  plexMs: 35_000,
  stopMs: 20_000,
  restoreMs: 15_000,
  /** The sound read (an LG: connection, registration, question: up to ~19 s), and set (a Cast device: two questions of 8 s and the mute). */
  soundReadMs: 25_000,
  soundSetMs: 40_000,
  pollMs: 1000,
  /** Plex's kept place after the stop: this near the last place heard. */
  keptNearSec: 90,
  /** A jump forward of this many seconds. */
  seekSec: 60,
  /** What the run could not put back at once is tried again this often, for 3 minutes after the end of the ways. */
  backEveryMs: 30_000,
  backForMs: 3 * 60_000,
  /** What the test left is read with short retries: this many questions, this far apart (about 10 s in all). */
  baseTries: 3,
  baseGapMs: 4000,
  /** After a restart, Plex is waited for this long (asked this often) before what the test left is read. */
  baseWaitMs: 120_000,
  baseWaitEveryMs: 5000,
  /**
   * A play Plex still lists right after it was stopped (the owner's, or the way before) is waited for this long to
   * clear before it counts as somebody watching (asked this often). Viewing mode (system/viewing.ts) ends two minutes
   * after its last playing reading, read every 30 s: a shorter wait said "Somebody is watching" for a play stopped a
   * moment ago, which is the false refusal this wait is for.
   */
  clearMs: 180_000,
  clearEveryMs: 5000,
  /** Two ways in a row on the same device: the device is left this long between them (the AirPlay player closing). */
  settleMs: 8000,
  /** After a way whose start or stop failed: Plex's sessions watched this long for a late start of the test film. */
  lateMs: 120_000,
  lateEveryMs: 5000,
};

const KEY_TITLE = 'selftest.title';
const KEY_JOB = 'selftest.job';
const KEY_LAST = 'selftest.last';
const KEY_LASTS = 'selftest.lasts';
/** How long after a run its "Turn it off" is offered (the card's `WOKE_OFFER_MS` is the same). */
export const TURN_OFF_OFFER_MS = 3_600_000;
const TEN_MIN = 600_000;

/** A short id of a device: the same at every run, and nothing a name or an address can be read from. */
export const shortId = (device: string) => crypto.createHash('sha256').update(`selftest:${device}`).digest('hex').slice(0, 6);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms).unref?.());
/** A promise within a limit; past it, `late`. */
async function within<T>(p: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.catch(() => late), new Promise<T>((r) => (timer = setTimeout(() => r(late), Math.max(0, ms))))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The step order of a way (the page draws them in this order). */
export const STEPS: StepName[] = ['screen', 'start', 'sound', 'plays', 'plex_sees', 'pause', 'resume', 'seek', 'subtitles', 'stop', 'plex_kept', 'not_watched', 'restore', 'late'];

/**
 * The test film while ways are played (viewing mode and Recently watched leave its plays out: a test is nobody
 * watching). Not while the run only puts things back; a job older than an hour is not a run any more.
 */
export function selfTestTitle(get: <T>(key: string) => T | null, now = Date.now()): string | null {
  const j = get<{ since?: unknown; ratingKey?: unknown; phase?: unknown }>(KEY_JOB);
  return j && typeof j.since === 'number' && j.phase !== 'putting_back' && now - j.since < 3_600_000 && typeof j.ratingKey === 'string' ? j.ratingKey : null;
}

/** A run's own token. */
const newId = () => crypto.randomBytes(8).toString('hex');
const soundKey = (t: Pick<Target, 'device' | 'way'>, part: string) => `${t.device}|${t.way}|${part}`;
const wayKey = (t: Pick<Target, 'device' | 'way'>) => `${t.device}|${t.way}`;

export class SelfTest {
  limits = { ...SELFTEST_LIMITS };
  now: () => number = Date.now;
  private running: { cancel: boolean; current: number; step: StepName | null } | null = null;
  private stopping = false;
  /** The putting back that runs (one at a time), and its next try. */
  private backing: Promise<boolean> | null = null;
  private backTimer: NodeJS.Timeout | null = null;

  /** After a restart: Plex waited for before what the test left is read (followed: State now). */
  private waitingBase = false;
  /** False until the first look after Core started (`recover`): a saved job before it is not one left behind. */
  private looked = false;
  constructor(private d: SelfTestDeps) {}

  private log(line: string): void {
    this.d.log?.(`Self-test of the ways to watch: ${line}`);
  }
  private job(): Job | null {
    const j = this.d.state.get<Job>(KEY_JOB);
    return j && typeof j === 'object' && typeof j.since === 'number' && Array.isArray(j.targets) ? j : null;
  }
  private saveJob(job: Job): void {
    try {
      this.d.state.set(KEY_JOB, job);
    } catch {
      /* said by the end, or by the next try */
    }
  }
  last(): Last | null {
    const l = this.d.state.get<Last>(KEY_LAST);
    return l && typeof l === 'object' && typeof l.at === 'number' ? l : null;
  }
  /** The last run of each screen (the page shows them grouped by screen). */
  lasts(): Record<string, Last> {
    const l = this.d.state.get<Record<string, Last>>(KEY_LASTS);
    return l && typeof l === 'object' ? l : {};
  }
  /** For State now: whether a run is followed now, whether its putting back is, and whether Core has looked yet. */
  summary(): { running: boolean; puttingBack: boolean; starting: boolean } {
    return { running: !!this.running, puttingBack: !!this.backing || !!this.backTimer || this.waitingBase, starting: !this.looked };
  }
  isRunning(): boolean {
    return !!this.running;
  }

  /** The test title: the owner's choice, else none (the page then offers the first of the list). */
  chosenTitle(): string | null {
    const t = this.d.state.get<string>(KEY_TITLE);
    return typeof t === 'string' && /^\d{1,12}$/.test(t) ? t : null;
  }
  /** The owner's choice of the test film: by the same rules as the list (never watched, ten minutes or more). */
  async chooseTitle(key: unknown): Promise<{ ok: boolean; error?: 'bad_item' | 'running' | 'store_failed' | 'title_watched' | 'title_short' | 'plex_no_answer' }> {
    if (key !== null && (typeof key !== 'string' || !/^\d{1,12}$/.test(key))) return { ok: false, error: 'bad_item' };
    if (this.running || this.job()) return { ok: false, error: 'running' };
    if (key !== null) {
      const m = await within(this.d.plex.mark(key), 10_000, null);
      if (!m) return { ok: false, error: 'plex_no_answer' };
      if (m.viewCount > 0) return { ok: false, error: 'title_watched' };
      if (m.durationMs < TEN_MIN) return { ok: false, error: 'title_short' };
    }
    try {
      this.d.state.set(KEY_TITLE, key);
      return { ok: true };
    } catch {
      return { ok: false, error: 'store_failed' };
    }
  }

  /**
   * After a restart: a saved run is never carried on. A run cut while it played: its open ways are "not known", and it
   * goes on to put back what it changed (the film stopped where it still plays, the sound, the screens, Plex's place),
   * tried every minute until each is done. A run that was already putting back goes on doing so.
   */
  async recover(): Promise<void> {
    let fresh = false;
    try {
      const j = this.job();
      if (!j || this.running) return;
      if (!j.id) j.id = newId();
      if (j.phase !== 'putting_back') {
        const cut = j.targets[j.results.length];
        if (cut) j.cutWay = wayKey(cut);
        for (const t of j.targets.slice(j.results.length)) j.results.push({ device: t.device, kind: t.kind, way: t.way, short: shortId(t.device), steps: [{ step: 'start', verdict: 'not_known', why: 'restarted' }], ms: 0 });
        // The restart is the end of its ways: what the test left is read now (once), and its 3 minutes start now.
        Object.assign(j, { phase: 'putting_back', end: 'not_known', cut: true, backSince: this.now() });
        this.saveJob(j);
        fresh = true;
        this.log('Core restarted during a run: what was not finished is not known; what it changed is put back for 3 minutes');
      } else if (this.now() - (j.backSince ?? j.since) >= this.limits.backForMs) {
        // Its 3 minutes passed while Core was down: ended now, with what was not put back said.
        this.saveJob(j);
        this.endRun(j);
        return;
      } else this.saveJob(j);
    } finally {
      this.looked = true;
    }
    const j = this.job();
    if (fresh && j) {
      // Plex may start after Core (a reboot): waited for, up to 2 minutes, before what the test left is read. A change
      // by the owner within that wait is unlikely, and accepted (as the change back to exactly what the test left).
      this.waitingBase = true;
      try {
        for (const until = this.now() + this.limits.baseWaitMs; this.now() < until && this.job()?.id === j.id && !this.stopping; ) {
          if (await within(this.d.plex.mark(j.ratingKey), 10_000, null)) break;
          await sleep(this.limits.baseWaitEveryMs);
        }
        if (this.job()?.id !== j.id || this.stopping) return;
        await this.takeBaselines(j);
        // Its 3 minutes start once what the test left is read.
        const now = this.job();
        if (now && now.id === j.id) {
          now.backSince = this.now();
          this.saveJob(now);
        }
      } finally {
        this.waitingBase = false;
      }
    }
    await this.putBackNow();
  }
  stop(): void {
    this.stopping = true;
    if (this.running) this.running.cancel = true;
    if (this.backTimer) clearTimeout(this.backTimer);
    this.backTimer = null;
  }

  view(): {
    running: { since: number; screen: string; at: number; total: number; way: Way | null; device: string | null; step: StepName | null; results: WayResult[]; phase: 'running' | 'putting_back' } | null;
    last: Last | null;
    lasts: Record<string, Last>;
    title: string | null;
  } {
    const j = this.job();
    const r = this.running;
    const back = j?.phase === 'putting_back';
    const cur = j && r && !back ? j.targets[r.current] : null;
    return {
      running: j && (r || back) ? { since: j.since, screen: j.screen, at: r?.current ?? j.targets.length, total: j.targets.length, way: cur?.way ?? null, device: cur?.device ?? null, step: back ? null : (r?.step ?? null), results: j.results, phase: back ? 'putting_back' : 'running' } : null,
      last: this.last(),
      lasts: this.lasts(),
      title: this.chosenTitle(),
    };
  }

  /**
   * The owner's tap: every way on this screen, one after the other, in the background. Answers at once. `anyway`: the
   * owner's "go on anyway" when the TV shows something else (or does not say what).
   */
  async start(
    screenId: unknown,
    anyway = false,
  ): Promise<{ ok: true; since: number } | { ok: false; error: 'busy' | 'no_screen' | 'no_ways' | 'no_title' | 'title_watched' | 'title_short' | 'someone_watching' | 'tv_busy' | 'sound_unchecked' | 'plex_no_answer' | 'store_failed' | 'stopping' | 'cancelled' }> {
    if (this.stopping) return { ok: false, error: 'stopping' };
    if (this.running || this.job()) return { ok: false, error: 'busy' };
    const screen = this.d.screens().find((s) => s.id === screenId);
    if (!screen) return { ok: false, error: 'no_screen' };
    if (!screen.ways.length) return { ok: false, error: 'no_ways' };
    // Hold the run before the first wait (rule 4): two taps start one run.
    const run = (this.running = { cancel: false, current: 0, step: null as StepName | null });
    const off = () => (this.stopping ? this.refuse('stopping') : run.cancel ? this.refuse('cancelled') : null);
    try {
      const ratingKey = this.chosenTitle() ?? (await within(this.d.plex.films(), 15_000, null))?.[0]?.key ?? null;
      if (!ratingKey) return this.refuse('no_title');
      const sessions = await within(this.d.plex.sessions(), 8000, null);
      if (!sessions) return this.refuse('plex_no_answer');
      // A play Plex still lists (or viewing mode still counts) right after its Stop is not somebody watching yet: the
      // run waits for it to clear, up to a minute, before anything is played (`clear`, before each way); the tap is
      // answered at once (Nov 19: a false "Somebody is watching" right after the owner stopped his own play).
      // The last run on this screen said its sound may still be off: held until the owner says he checked it, or the
      // device now says its sound is on (the note itself stays).
      const was = this.lasts()[screen.id];
      const unsure = !was?.soundChecked ? (was?.leftOver ?? []).filter((x): x is { item: 'sound'; device: string; way: Way } => x.item === 'sound') : [];
      if (unsure.length) {
        let on = true;
        for (const x of unsure) {
          const t = screen.ways.find((w) => w.device === x.device && w.way === x.way);
          const parts = t ? (this.d.driver(t)?.sound ?? []) : [];
          for (const p of parts) if ((await within(p.read(), this.limits.soundReadMs, null)) !== false) on = false;
          if (!parts.length) on = false;
        }
        if (!on) return off() ?? this.refuse('sound_unchecked');
        this.markSoundChecked(screen.id);
      }
      // The TV showing something else (another app, an input) is never taken over without the owner's word.
      if (!anyway && this.d.screenNow) {
        const now = await within(this.d.screenNow(screen), 15_000, 'not_known' as const);
        if (now !== 'free') return off() ?? this.refuse('tv_busy');
      }
      const before = await within(this.d.plex.mark(ratingKey), 10_000, null);
      if (!before) return this.refuse('plex_no_answer');
      // A watched film is never used: Plex cannot be told "no kept place" on it without counting a view more, so the
      // run could not put it back exactly. A film under ten minutes has no place far enough from its end.
      if (before.viewCount > 0) return this.refuse('title_watched');
      if (before.durationMs < TEN_MIN) return this.refuse('title_short');
      const cut = off();
      if (cut) return cut;
      const since = this.now();
      const job: Job = { id: newId(), since, phase: 'running', screen: screen.id, screenKind: screen.kind, ratingKey, before, targets: screen.ways, at: 0, results: []};
      try {
        this.d.state.set(KEY_JOB, job);
      } catch {
        return this.refuse('store_failed');
      }
      this.log(`a run began: ${screen.ways.length} way(s) on one ${screen.kind.replace('_', ' ')}`);
      this.runAll(job, run)
        .catch(() => {
          job.phase = 'putting_back';
          job.end = 'not_known';
          job.backSince = this.now();
          this.saveJob(job);
        })
        .finally(() => {
          if (this.running === run) this.running = null;
          if (!this.stopping) this.putBackNow().catch(() => {});
        });
      return { ok: true, since };
    } catch {
      return this.refuse('plex_no_answer');
    }
  }
  private refuse<E extends string>(error: E): { ok: false; error: E } {
    this.running = null;
    return { ok: false, error };
  }
  /** The owner's Stop: the way that runs stops its play and puts back what it changed; the rest are not tried. */
  cancel(): { ok: boolean } {
    if (!this.running) return { ok: false };
    this.running.cancel = true;
    return { ok: true };
  }

  private async runAll(job: Job, run: { cancel: boolean; current: number; step: StepName | null }): Promise<void> {
    let end: RunEnd = 'done';
    for (let i = 0; i < job.targets.length; i++) {
      run.current = i;
      const t = job.targets[i];
      // The same device as the way before (AirPlay, then Plex on that Apple TV): left a moment to close the last play.
      if (i > 0 && job.targets[i - 1].device === t.device && !run.cancel && !this.stopping) await sleep(this.limits.settleMs);
      // Somebody began watching meanwhile (another title in Plex's sessions): the run ends; nothing more is played. A
      // play still listed just after its Stop is waited for first (a minute at most): it is not somebody watching.
      const others = !(await this.clear(job, run, i === 0)) && !run.cancel && !this.stopping;
      if (run.cancel || this.stopping || others) {
        end = others ? 'someone_watching' : this.stopping ? 'not_known' : 'cancelled';
        for (const rest of job.targets.slice(i)) job.results.push({ device: rest.device, kind: rest.kind, way: rest.way, short: shortId(rest.device), steps: [{ step: 'start', verdict: 'not_known', why: others ? 'someone_watching' : this.stopping ? 'restarted' : 'cancelled' }], ms: 0 });
        break;
      }
      const result = await this.runWay(job, t, run);
      job.results.push(result);
      job.at = i + 1;
      this.saveJob(job);
    }
    if (this.stopping) return; // Core stops: the job stays saved and the next start says it as not known.
    // Every way is over: what the test LEFT in Plex is read (the putting back undoes only that), then what the run
    // changed is put back, and the job stays until each item is done.
    Object.assign(job, { phase: 'putting_back', end, backSince: this.now() });
    this.saveJob(job);
    await this.takeBaselines(job);
  }

  /**
   * Nobody watches: no other title in Plex's sessions (one said stopped does not count) and viewing mode off, asked
   * again every few seconds for up to `clearMs` (a play stopped a moment ago is still listed for a while). False: still
   * somebody after the wait (or Plex silent all along: not known, so nothing is played). `first`: nothing of this run
   * has played yet, so the test film itself, listed as playing or paused, is somebody watching it too (viewing mode
   * leaves the test film out while a run is saved, and may be off).
   */
  private async clear(job: Job, run: { cancel: boolean }, first = false): Promise<boolean> {
    const L = this.limits;
    const end = this.now() + L.clearMs;
    for (;;) {
      const s = await within(this.d.plex.sessions(), 8000, null);
      if (s && !s.some((x) => (first || x.ratingKey !== job.ratingKey) && x.state !== 'stopped') && !this.d.watching()) return true;
      if (this.now() >= end || run.cancel || this.stopping) return false;
      await sleep(L.clearEveryMs);
    }
  }

  /**
   * What the test LEFT, read once right at the end of the ways (or, for a run a restart cut, right at the restart):
   * the putting back acts only on an item with such a reading, never on a later answer.
   */
  private async takeBaselines(job: Job): Promise<boolean> {
    const id = job.id;
    const ours = () => this.job()?.id === id;
    const L = this.limits;
    const left: NonNullable<Job['left']> = { sound: {}, screens: {} };
    // Short retries (3 questions within about 10 s): a blink of Plex or of a TV is not taken as "could not read".
    const retry = async <T>(ask: () => Promise<T | null>, ms: number): Promise<T | null> => {
      for (let i = 0; i < L.baseTries; i++) {
        const r = await within(ask(), ms, null);
        if (r !== null && r !== undefined) return r;
        if (!ours()) return null;
        if (i < L.baseTries - 1) await sleep(L.baseGapMs);
      }
      return null;
    };
    const m = await retry(() => this.d.plex.mark(job.ratingKey), 10_000);
    if (!ours()) return false;
    left.plex = m ? { viewOffsetMs: m.viewOffsetMs, viewCount: m.viewCount } : null;
    for (const [k, mu] of Object.entries(job.muted ?? {})) {
      const [device, way, part] = k.split('|');
      const t = job.targets.find((x) => x.device === device && x.way === way);
      const sp = t ? this.d.driver(t)?.sound?.find((x) => x.part === part) : undefined;
      // Only a mute the device confirmed is ever undone by the putting back.
      left.sound![k] = mu.sent && sp ? await retry(() => sp.read(), L.soundReadMs) : null;
      if (!ours()) return false;
    }
    for (const k of Object.keys(job.screens ?? {})) {
      const [device, way] = k.split('|');
      const t = job.targets.find((x) => x.device === device && x.way === way);
      const drv = t ? this.d.driver(t) : null;
      left.screens![k] = drv?.look ? await within(drv.look(), L.prepareMs, null) : null;
      if (!ours()) return false;
    }
    job.left = left;
    this.saveJob(job);
    return true;
  }

  /** One try now, and the next every `backEveryMs` while the 3 minutes last. One at a time (rule 4). */
  private putBackNow(): Promise<boolean> {
    if (this.backing) return this.backing;
    if (this.backTimer) clearTimeout(this.backTimer);
    this.backTimer = null;
    const p = this.putBackOnce()
      .catch(() => false)
      .then((done) => {
        if (this.backing === p) this.backing = null;
        const j = this.job();
        if (!done && j?.phase === 'putting_back' && !this.stopping && !this.backTimer) {
          this.backTimer = setTimeout(() => {
            this.backTimer = null;
            this.putBackNow().catch(() => {});
          }, this.limits.backEveryMs);
          this.backTimer.unref?.();
        }
        return done;
      });
    this.backing = p;
    return p;
  }
  /**
   * One try. Rules: only what the test LEFT is undone (an item that differs now was changed by someone after the test,
   * and is dropped); an item with no reading of what the test left is never acted on; a read that fails does nothing
   * this time; after each wait the job must still be this run's (its token), or nothing more is written or sent.
   */
  private async putBackOnce(): Promise<boolean> {
    const job = this.job();
    if (!job || job.phase !== 'putting_back') return true;
    const id = job.id;
    const ours = () => this.job()?.id === id;
    const L = this.limits;
    let pending = false;
    const changed = (x: Exclude<Item, 'plays'>) => {
      job.changedAfter = [...new Set([...(job.changedAfter ?? []), x])];
      this.log(`${x === 'plex' ? "Plex's place of the test film" : x === 'sound' ? 'the sound' : 'a screen'} was changed by someone after the test: left as it is`);
    };
    const save = () => void (ours() && this.saveJob(job));
    const target = (device: string, way: string) => job.targets.find((t) => t.device === device && t.way === way) ?? null;
    // After a restart, the test's own play (by the Plex session saved when it began) is stopped; never another.
    if (job.cut) {
      const sessions = await within(this.d.plex.sessions(), 8000, null);
      if (!ours()) return true;
      if (!sessions) pending = true;
      else {
        let all = true;
        for (const t of job.targets) {
          const sid = job.plays?.[wayKey(t)];
          const drv = sid ? this.d.driver(t) : null;
          if (!drv || !sessions.some((x) => x.ratingKey === job.ratingKey && x.session === sid && x.state !== 'stopped')) continue;
          const stopped = await within(drv.stop(), L.controlMs, false);
          if (!ours()) return true;
          this.note(job, t, { step: 'late', verdict: stopped ? 'ok' : 'failed', why: stopped ? 'late_start_stopped' : 'late_start_not_stopped' });
          this.log(stopped ? "after a restart, the test's own play was stopped" : "after a restart, the test's own play could not be stopped");
          if (!stopped) all = false;
        }
        if (all) job.cut = false;
        else pending = true;
      }
      save();
    }
    // The sound: a part the test muted (confirmed) and read muted at the end of the ways; read again: still muted, put
    // back on; on, someone did it (dropped); not read, nothing this time.
    for (const [k, mu] of Object.entries(job.muted ?? {})) {
      // One item that cannot be read as expected is skipped (and listed at the end), never the whole try.
      try {
        if (mu.was === true || job.left?.sound?.[k] === false) {
          delete job.muted![k];
          save();
          continue;
        }
        if (job.left?.sound?.[k] !== true) continue; // no baseline: never acted on, listed at the end
        const [device, way, part] = k.split('|');
        const t = target(device, way);
        const sp = t ? this.d.driver(t)?.sound?.find((x) => x.part === part) : undefined;
        if (!t || !sp) continue;
        const now = await within(sp.read(), L.soundReadMs, null);
        if (!ours()) return true;
        if (now === null) pending = true;
        else if (now === false) {
          delete job.muted![k];
          changed('sound');
        } else {
          const on = await within(sp.set(false), L.soundSetMs, false);
          if (!ours()) return true;
          if (on) {
            delete job.muted![k];
            this.note(job, t, { step: 'restore', verdict: 'ok', why: 'put_back' });
          } else pending = true;
        }
        save();
      } catch {
        pending = true;
      }
    }
    // The screens: one read at the end of the ways; still the same: put back as it was saved; changed: dropped.
    for (const [k, saved] of Object.entries(job.screens ?? {})) {
      // One item that cannot be read as expected is skipped (and listed at the end), never the whole try.
      try {
        const was = job.left?.screens?.[k];
        if (!was) continue; // no baseline: never acted on, listed at the end
        const [device, way] = k.split('|');
        const t = target(device, way);
        const drv = t ? this.d.driver(t) : null;
        if (!drv?.look) continue;
        const now = await within(drv.look(), L.prepareMs, null);
        if (!ours()) return true;
        if (!now) {
          pending = true;
          continue;
        }
        if (now.power !== was.power || now.app !== was.app) {
          delete job.screens![k];
          changed('screen');
          save();
          continue;
        }
        const fin = await within(drv.finish(saved), L.restoreMs, false);
        if (!ours()) return true;
        if (fin !== false) delete job.screens![k];
        else pending = true;
        save();
      } catch {
        pending = true;
      }
    }
    // Plex's place and watched state of the film: only with a reading of what the test left; once done, never again.
    if (!job.plexDone && job.left?.plex && job.before) {
      const now = await within(this.d.plex.mark(job.ratingKey), 10_000, null);
      if (!ours()) return true;
      const same = (a: { viewOffsetMs: number; viewCount: number }, b: { viewOffsetMs: number; viewCount: number }) => Math.abs(a.viewOffsetMs - b.viewOffsetMs) < 5000 && a.viewCount === b.viewCount;
      if (!now) pending = true;
      else if (same(now, job.before)) Object.assign(job, { plexDone: true, plexBack: 'nothing_to_put_back' });
      else if (!same(now, job.left.plex)) {
        changed('plex');
        Object.assign(job, { plexDone: true, plexBack: 'changed_after' });
      } else {
        const r = await this.putPlexBack(job.ratingKey, job.before);
        if (!ours()) return true;
        if (r === 'put_back') Object.assign(job, { plexDone: true, plexBack: r });
        else pending = true;
      }
      save();
    }
    if (pending && this.now() - (job.backSince ?? job.since) < L.backForMs) return false;
    this.endRun(job);
    return true;
  }
  /**
   * The owner's "Stop putting back": the run ends now, saying what was not put back, and a new run may start. A try
   * still in flight sees the run's token gone and writes nothing more.
   */
  stopPuttingBack(): { ok: boolean } {
    const job = this.job();
    if (!job || job.phase !== 'putting_back' || this.running) return { ok: false };
    if (this.backTimer) clearTimeout(this.backTimer);
    this.backTimer = null;
    this.backing = null;
    this.endRun(job, true);
    this.log('the owner stopped the putting back: what was not put back is left as it is');
    return { ok: true };
  }
  /** The owner's "I checked it" for a sound the last run on this screen may have left off: a new run is no longer held. */
  async checkedSound(screen: unknown): Promise<{ ok: boolean }> {
    if (typeof screen !== 'string' || !this.lasts()[screen]) return { ok: false };
    return { ok: this.markSoundChecked(screen) };
  }
  private markSoundChecked(screen: string): boolean {
    try {
      const per = this.lasts()[screen];
      if (!per) return false;
      this.d.state.set(KEY_LASTS, { ...this.lasts(), [screen]: { ...per, soundChecked: true } });
      const last = this.last();
      if (last && last.at === per.at && last.screen === screen) this.d.state.set(KEY_LAST, { ...last, soundChecked: true });
      return true;
    } catch {
      return false;
    }
  }
  /** What was not put back, item by item (the card names the device; the report says the kind only). */
  private leftItems(job: Job): LeftItem[] {
    const out: LeftItem[] = [];
    const of = (k: string) => {
      const [device, way] = k.split('|');
      return { device, way: way as Way };
    };
    if (job.cut) for (const t of job.targets) if (job.plays?.[wayKey(t)]) out.push({ item: 'plays', device: t.device, way: t.way });
    // The way a restart cut before its own play was known to Plex: nothing could stop it, so it may still play.
    if (job.cutWay && !job.plays?.[job.cutWay]) out.push({ item: 'plays', ...of(job.cutWay) });
    for (const [k, mu] of Object.entries(job.muted ?? {})) if (mu.was !== true && job.left?.sound?.[k] !== false) out.push({ item: 'sound', ...of(k) });
    for (const k of Object.keys(job.screens ?? {})) out.push({ item: 'screen', ...of(k) });
    if (!job.plexDone && job.before) out.push({ item: 'plex', atSec: Math.round(job.before.viewOffsetMs / 1000) });
    // One line per device and kind.
    return out.filter((x, i) => out.findIndex((y) => JSON.stringify(y) === JSON.stringify(x)) === i);
  }
  /** A step added to a way's result after it ended (the putting back after a restart). */
  private note(job: Job, t: Target, step: StepResult): void {
    const r = [...job.results].reverse().find((x) => x.device === t.device && x.way === t.way);
    if (r) r.steps.push(step);
  }

  private endRun(job: Job, stopped = false): void {
    // Only this run's own job is ended (a try whose run was stopped, or replaced by a new one, writes nothing).
    const saved = this.job();
    if (saved && job.id !== undefined && saved.id !== job.id) return;
    const left = this.leftItems(job);
    const plexBack = job.plexBack ?? (job.plexDone ? 'put_back' : 'not_put_back');
    const last: Last = {
      at: this.now(),
      since: job.since,
      screen: job.screen,
      screenKind: job.screenKind,
      end: job.end ?? 'not_known',
      results: job.results,
      plexBack,
      ...(left.length ? { leftOver: left } : {}),
      ...(job.changedAfter?.length ? { changedAfter: job.changedAfter } : {}),
      ...(job.woke?.length ? { woke: job.woke } : {}),
      ...(stopped ? { stoppedBack: true } : {}),
      ratingKey: job.ratingKey,
    };
    try {
      this.d.state.set(KEY_LAST, last);
      this.d.state.set(KEY_LASTS, { ...this.lasts(), [job.screen]: last });
      this.d.state.set(KEY_JOB, null);
    } catch {
      /* the next start says it as not known */
    }
    // A film the run found untouched (no place, never watched) leaves Recently watched as it was: the test's plays hidden.
    if (job.before && !job.before.viewOffsetMs && !job.before.viewCount && job.plexDone) {
      try {
        this.d.hide?.(job.ratingKey);
      } catch {
        /* Recently watched only */
      }
    }
    const worked = job.results.filter((r) => wayWorked(r)).length;
    this.log(`the run ended (${last.end}): ${worked} of ${job.results.length} way(s) worked${left.length ? `; not put back: ${[...new Set(left.map((x) => x.item))].join(', ')}` : ''}`);
  }

  /**
   * The owner's "Turn it off" for a TV the test turned on: only that tap turns it off, and only while it shows the
   * test's input or Plex (as the Cast mini player checks). Said on the card. Each TV's own last run is the one that
   * counts (another TV tested since does not take its offer away), and only for an hour after that run: later the TV
   * has long been turned off or used since, and Plex on it may be somebody watching (Nov 26: offered days later).
   */
  async turnOff(tv: unknown): Promise<{ ok: boolean; done?: Woke['done']; error?: 'not_woken' | 'cannot' | 'too_late' }> {
    const last = Object.values(this.lasts())
      .filter((l) => l.woke?.some((x) => x.tv === tv))
      .sort((a, b) => b.at - a.at)[0];
    const w = last?.woke?.find((x) => x.tv === tv);
    if (!last || !w || !this.d.turnOff) return { ok: false, error: !this.d.turnOff ? 'cannot' : 'not_woken' };
    if (this.now() - last.at > TURN_OFF_OFFER_MS) return { ok: false, error: 'too_late' };
    const done = await within(this.d.turnOff(w.tv, w.apps), 20_000, 'no_answer' as const);
    const update = (l: Last) => ({ ...l, woke: (l.woke ?? []).map((x) => (x.tv === w.tv ? { ...x, done } : x)) });
    // Read again after the wait (rule 3): only the very run the tap was for is written, never a newer one.
    try {
      const now = this.last();
      if (now && now.at === last.at && now.screen === last.screen) this.d.state.set(KEY_LAST, update(now));
      const per = this.lasts()[last.screen];
      if (per && per.at === last.at) this.d.state.set(KEY_LASTS, { ...this.lasts(), [last.screen]: update(per) });
    } catch {
      /* said by the answer */
    }
    return { ok: true, done };
  }

  /** Plex's watched state of the title put back as it was before the run: its place; never "watched". */
  private async putPlexBack(ratingKey: string, before: PlexMark | null): Promise<PlexBack> {
    if (!before) return 'not_known';
    const now = await within(this.d.plex.mark(ratingKey), 10_000, null);
    if (!now) return 'not_known';
    const same = (a: PlexMark) => Math.abs(a.viewOffsetMs - before.viewOffsetMs) < 5000 && a.viewCount === before.viewCount;
    if (same(now)) return 'nothing_to_put_back';
    // Only an unwatched film is ever tested (`start`): cleared (no place, unwatched: what the test may have changed),
    // then its own kept place back if it had one. Never marked watched: Plex's count of views is never touched.
    if (before.viewCount !== 0) return 'not_put_back';
    const lim = this.limits.restoreMs;
    await within(this.d.plex.unwatched(ratingKey), lim, false);
    if (before.viewOffsetMs) await within(this.d.plex.setOffset(ratingKey, before.viewOffsetMs), lim, false);
    const after = await within(this.d.plex.mark(ratingKey), 10_000, null);
    return after ? (same(after) ? 'put_back' : 'not_put_back') : 'not_known';
  }

  /** One way on one device: each step within its limit, the whole within the way's; the play always stopped and put back. */
  private async runWay(job: Job, t: Target, run: { cancel: boolean; step: StepName | null }): Promise<WayResult> {
    const t0 = this.now();
    const L = this.limits;
    const until = t0 + (t.way === 'atv_plex' ? L.atvWayMs : L.wayMs);
    const left = () => until - this.now();
    const steps: StepResult[] = [];
    const put = (step: StepName, verdict: Verdict, why?: Why, said?: Read['state']) => {
      run.step = step;
      steps.push({ step, verdict, ...(why ? { why } : {}), ...(said ? { said } : {}) });
    };
    const out = (): WayResult => ({ device: t.device, kind: t.kind, way: t.way, short: shortId(t.device), steps, ms: this.now() - t0 });
    const drv = this.d.driver(t);
    if (!drv) {
      put('start', 'not_known', 'not_reached');
      return out();
    }
    const off = () => run.cancel || this.stopping || left() <= 0;
    const offWhy = (): Why => (this.stopping ? 'restarted' : run.cancel ? 'cancelled' : 'out_of_time');
    const rest = (from: StepName) => {
      for (const s of STEPS.slice(STEPS.indexOf(from))) if (s !== 'restore' && s !== 'late' && !steps.some((x) => x.step === s)) put(s, 'not_known', offWhy());
    };
    /**
     * Reads until `ok` holds for a read heard after `after`, within `ms`; the last read either way, and whether any
     * read was heard after `after` at all (none: the device told nothing, so the step is not known).
     */
    const until_ = async (ok: (r: Read) => boolean, ms: number, after = 0): Promise<{ hit: boolean; r: Read | null; heard: boolean }> => {
      const end = this.now() + Math.min(ms, Math.max(0, left()));
      let r: Read | null = null;
      let heard = false;
      for (;;) {
        const x = await within(drv.read(), Math.max(500, Math.min(8000, end - this.now())), null);
        if (x) r = x;
        if (x && x.at > after) heard = true;
        if (x && x.at > after && ok(x)) return { hit: true, r: x, heard };
        if (this.now() >= end || run.cancel || this.stopping) return { hit: false, r, heard };
        await sleep(L.pollMs);
      }
    };
    /** Two reads at least `advanceMs` apart: how far the position moved (null: not heard twice). */
    const moved = async (): Promise<{ by: number | null; r: Read | null }> => {
      const a = await within(drv.read(), 8000, null);
      if (!a || a.positionSec === null) return { by: null, r: a };
      await sleep(L.advanceMs);
      const b = await until_((x) => x.positionSec !== null, 8000, a.at);
      return { by: b.hit && b.r?.positionSec != null ? b.r.positionSec - a.positionSec : null, r: b.r ?? a };
    };
    /**
     * Whether the play moves on: a first reading with a place, then readings heard after it until one is `advanceSec`
     * further, within `moveMs` (Plex's sessions: `plexMoveMs`, as Plex hears a place only every few seconds). `by`:
     * how far it got (null: never heard again with a place: not known, never "does not move").
     */
    const movesOn = async (): Promise<{ by: number | null; r: Read | null }> => {
      const first = await until_((x) => x.positionSec !== null, 8000);
      const a = first.hit ? first.r! : null;
      if (!a) return { by: null, r: first.r };
      const b = await until_((x) => x.positionSec !== null && x.positionSec - a.positionSec! >= L.advanceSec, Math.max(L.advanceMs, a.source === 'plex' ? L.plexMoveMs : L.moveMs), a.at);
      const heard = b.heard && b.r?.positionSec != null && b.r.at > a.at;
      return { by: heard ? b.r!.positionSec! - a.positionSec! : null, r: b.r ?? a };
    };

    // The screen: its power read first; a TV that is off and that this way cannot wake is never tried. What it was is
    // saved before anything is sent, so a restart still puts it back.
    const prep = await within(drv.prepare(), L.prepareMs, { before: 'not_known' as ScreenBefore, saved: null });
    const before = prep.before;
    if (before === 'off_cannot_wake') {
      put('screen', 'failed', 'off_cannot_wake');
      return out();
    }
    if (prep.saved) {
      job.screens = { ...(job.screens ?? {}), [wayKey(t)]: prep.saved };
      this.saveJob(job);
    }
    put('screen', before === 'not_known' ? 'not_known' : 'ok', before === 'not_known' ? 'no_screen_known' : before);
    const parts = drv.sound ?? [];
    let lastPos: number | null = null;
    let started = false;
    try {
      // The start: from Plex's kept place, set first far from the film's end (a fifth in, two minutes at least, never
      // past half), so the stop can never mark it watched.
      const dur = (job.before?.durationMs ?? 0) / 1000;
      const startSec = Math.max(120, Math.min(dur * 0.2, dur * 0.5));
      await within(this.d.plex.setOffset(job.ratingKey, startSec * 1000), 10_000, false);
      if (off()) return (rest('start'), out());
      // Past its limit the start is told to give up (a TV still waking would otherwise get the film later); a start that
      // already went out is watched for below, after the way.
      const ac = new AbortController();
      started = true;
      const sent = await within(drv.start(job.ratingKey, ac.signal), Math.min(left(), t.way === 'atv_plex' ? L.atvStartMs : L.startMs), false);
      ac.abort();
      // A TV that did not answer before and that the test's own play woke was positively off: saved so, so that the
      // end (or the putting back after a restart) turns it off again.
      const sv = job.screens?.[wayKey(t)];
      if (sent && drv.woke?.() && sv?.tv && sv.tv.power === 'unknown') {
        sv.tv.power = 'woken_by_test';
        this.saveJob(job);
      }
      // The device not ready, or busy with something of the owner's: the way was not tried, so it is not known.
      const startFail = (why: Why, said?: Read['state']) => put('start', why === 'box_not_ready' || why === 'box_busy' || why === 'no_answer' ? 'not_known' : 'failed', why, said);
      if (!sent) {
        startFail(drv.failWhy?.() ?? 'refused');
        return out();
      }
      const playing = await until_((r) => r.state === 'playing' && r.positionSec !== null, Math.min(L.startMs, left()));
      if (!playing.hit) {
        startFail(drv.failWhy?.() ?? (playing.r ? 'never_played' : 'no_answer'), playing.r?.state);
        return out();
      }
      put('start', 'ok', playing.r!.source === 'plex' ? 'by_plex_only' : 'device_said_playing', 'playing');
      await this.keepSession(job, t, drv);
      lastPos = playing.r!.positionSec;

      // The sound off, each part: whether it was off is read and saved first; then the mute (saved as "maybe muted"
      // whatever its answer: a lost answer may still have muted it), put back at the end.
      if (!parts.length) put('sound', 'not_offered');
      else {
        let all = true;
        for (const p of parts) {
          const was = await within(p.read(), L.soundReadMs, null);
          job.muted = { ...(job.muted ?? {}), [soundKey(t, p.part)]: { was } };
          this.saveJob(job);
          const sent = await within(p.set(true), L.soundSetMs, false);
          if (!sent) all = false;
          // Whether the device confirmed the mute: only a confirmed mute is ever undone by the putting back.
          job.muted = { ...(job.muted ?? {}), [soundKey(t, p.part)]: { was, sent } };
          this.saveJob(job);
        }
        put('sound', all ? 'ok' : 'failed', all ? 'muted' : 'not_muted');
      }
      if (off()) return (rest('plays'), out());

      // Plays: the device's position moves.
      const m = await movesOn();
      if (m.r?.positionSec != null) lastPos = m.r.positionSec;
      put('plays', m.by === null ? 'not_known' : m.by >= L.advanceSec ? 'ok' : 'failed', m.by === null ? 'no_answer' : m.by >= L.advanceSec ? 'position_moved' : 'position_still', m.r?.state);
      // Plex lists it, and its place there moves.
      {
        const end = this.now() + Math.min(L.plexMs, left());
        let first: number | null = null;
        let seen = false;
        let moving = false;
        let answered = false;
        while (this.now() < end && !run.cancel && !this.stopping) {
          const s = (await within(this.d.plex.sessions(), 8000, null)) ?? null;
          if (s) answered = true;
          const mine = s?.find((x) => x.ratingKey === job.ratingKey && drv.mine(x));
          if (mine) {
            seen = true;
            if (mine.session && !job.plays?.[wayKey(t)]) {
              job.plays = { ...(job.plays ?? {}), [wayKey(t)]: mine.session };
              this.saveJob(job);
            }
            if (typeof mine.viewOffsetMs === 'number') {
              if (first === null) first = mine.viewOffsetMs;
              else if (mine.viewOffsetMs - first >= L.advanceSec * 1000) {
                moving = true;
                break;
              }
            }
          }
          await sleep(L.pollMs);
        }
        put('plex_sees', moving ? 'ok' : answered ? 'failed' : 'not_known', moving ? 'listed_moving' : seen ? 'listed_still' : answered ? 'not_listed' : 'plex_no_answer');
      }
      if (off()) return (rest('pause'), out());

      // Pause: the device says paused, and its place stays. Not heard after the Pause, or not heard twice: not known.
      {
        const sentAt = this.now();
        const ok = await within(drv.pause(), L.controlMs, false);
        const p = ok ? await until_((r) => r.state === 'paused', L.controlMs, sentAt) : { hit: false, r: null, heard: false };
        if (!ok) put('pause', 'failed', 'refused', p.r?.state);
        else if (!p.hit) put('pause', p.heard ? 'failed' : 'not_known', p.heard ? 'not_paused' : 'no_answer', p.r?.state);
        else {
          const m2 = await moved();
          if (m2.by === null) put('pause', 'not_known', 'no_answer', p.r?.state);
          else put('pause', Math.abs(m2.by) < 1.5 ? 'ok' : 'failed', Math.abs(m2.by) < 1.5 ? 'paused' : 'not_paused', p.r?.state);
        }
      }
      if (off()) return (rest('resume'), out());
      // Resume: playing again (a buffering first is allowed for `resumeMs`), and moving on within `moveMs`.
      {
        const sentAt = this.now();
        const ok = await within(drv.resume(), L.controlMs, false);
        const p = ok ? await until_((r) => r.state === 'playing', L.resumeMs, sentAt) : { hit: false, r: null, heard: false };
        const m2 = p.hit ? await movesOn() : { by: null, r: null };
        if (m2.r?.positionSec != null) lastPos = m2.r.positionSec;
        const said = (m2.r ?? p.r)?.state;
        if (!ok) put('resume', 'failed', 'refused', said);
        else if (!p.hit) put('resume', p.heard ? 'failed' : 'not_known', p.heard ? 'not_playing_again' : 'no_answer', said);
        else if (m2.by === null) put('resume', 'not_known', 'no_answer', said);
        else put('resume', m2.by >= L.advanceSec ? 'ok' : 'failed', m2.by >= L.advanceSec ? 'playing_again' : 'not_playing_again', said);
      }
      if (off()) return (rest('seek'), out());
      // Seek: a minute forward, and the device is there.
      if (!drv.seek) put('seek', 'not_offered');
      else {
        const here = await within(drv.read(), 8000, null);
        if (here?.positionSec == null) put('seek', 'not_known', 'no_answer');
        else {
          const to = here.positionSec + L.seekSec;
          const ok = await within(drv.seek(to), L.controlMs, false);
          const sentAt = this.now();
          // A jump is followed by buffering: the device's place is waited for `seekMs`. Never heard after the jump with a
          // place: not known.
          const p = ok ? await until_((r) => r.positionSec !== null && r.positionSec >= to - 10 && r.positionSec <= to + 30, L.seekMs, sentAt) : { hit: false, r: null, heard: false };
          if (p.r?.positionSec != null) lastPos = p.r.positionSec;
          if (!ok) put('seek', 'failed', 'refused', p.r?.state);
          else if (p.hit) put('seek', 'ok', 'moved_to_place', p.r?.state);
          else put('seek', p.heard ? 'failed' : 'not_known', p.heard ? 'not_moved' : 'no_answer', p.r?.state);
        }
      }
      // The Hebrew subtitles' track (Google Cast).
      if (!drv.subtitles) put('subtitles', 'not_offered');
      else {
        const s = await within(drv.subtitles(), 8000, null);
        put('subtitles', s === 'on' ? 'ok' : s === 'off' ? 'failed' : 'not_known', s === 'on' ? 'track_on' : s === 'off' ? 'track_off' : s === 'no_file' ? 'no_hebrew_file' : 'no_answer');
      }
      const lastHeard = await within(drv.read(), 8000, null);
      if (lastHeard?.positionSec != null) lastPos = lastHeard.positionSec;
    } finally {
      // The sound back first, while the play still holds its connection to the device (a Cast device is reached
      // through the play's own session): every part saved as muted or maybe muted, unless it was off before the run.
      // A part not put back stays in the job, and the run's putting back tries it again.
      let soundBack = true;
      for (const p of parts) {
        const k = soundKey(t, p.part);
        const m = job.muted?.[k];
        if (!m) continue;
        const back = m.was === true || (await within(p.set(false), L.soundSetMs, false));
        if (back) {
          const { [k]: _, ...others } = job.muted!;
          job.muted = others;
          this.saveJob(job);
        } else soundBack = false;
      }
      // The stop, always, also past the way's limit or on Cancel (a play left running is the one thing never allowed).
      if (started) await this.stopAndCheck(job, drv, put, steps, lastPos);
      if (left() <= 0 || run.cancel || this.stopping) rest('plays');
      // A start that did not show within its limit, or a stop the device did not take: Plex's sessions are watched a
      // while for this film on this device, and a play that shows up late is stopped (it would play on, muted).
      const startOk = steps.find((x) => x.step === 'start')?.verdict === 'ok';
      const stopOk = steps.find((x) => x.step === 'stop')?.verdict === 'ok';
      if (started && (!startOk || !stopOk) && !this.stopping) await this.lateWatch(job, drv, put);
      // The screen as it was saved; kept in the job (and tried again) when the TV did not take it.
      const fin = await within(drv.finish(job.screens?.[wayKey(t)] ?? prep.saved), L.restoreMs, false);
      if (fin !== false && job.screens?.[wayKey(t)]) {
        const { [wayKey(t)]: _, ...others } = job.screens;
        job.screens = others;
        this.saveJob(job);
      }
      // A TV the test turned on (its screen said off, or the test's own play woke it) is never turned off by itself:
      // the card says it and offers "Turn it off" (only while it shows the test's input or Plex).
      const sv = job.screens?.[wayKey(t)] ?? prep.saved;
      if (sv?.tv && (sv.tv.power === 'screen_off' || sv.tv.power === 'woken_by_test') && !(job.woke ?? []).some((w) => w.tv === sv.tv!.id)) {
        job.woke = [...(job.woke ?? []), { tv: sv.tv.id, device: t.device, apps: sv.tv.apps ?? [] }];
        this.saveJob(job);
      }
      const ok = soundBack && fin !== false;
      put('restore', ok ? 'ok' : 'failed', ok ? (fin === null && !parts.length ? 'nothing_to_put_back' : 'put_back') : 'not_put_back');
    }
    return out();
  }

  /** The test's own Plex session of this way (`Session.id`), saved as soon as Plex lists it. */
  private async keepSession(job: Job, t: Target, drv: WayDriver): Promise<void> {
    if (job.plays?.[wayKey(t)]) return;
    const s = await within(this.d.plex.sessions(), 8000, null);
    const mine = s?.find((x) => x.ratingKey === job.ratingKey && drv.mine(x) && !!x.session);
    if (mine?.session) {
      job.plays = { ...(job.plays ?? {}), [wayKey(t)]: mine.session };
      this.saveJob(job);
    }
  }

  /** Plex's sessions watched for a late start of the test film on this device; one seen is stopped, and said. */
  private async lateWatch(job: Job, drv: WayDriver, put: (s: StepName, v: Verdict, w?: Why) => void): Promise<void> {
    const L = this.limits;
    for (const end = this.now() + L.lateMs; this.now() < end && !this.stopping; ) {
      const s = await within(this.d.plex.sessions(), 8000, null);
      const late = s?.find((x) => x.ratingKey === job.ratingKey && drv.mine(x) && x.state !== 'stopped');
      if (late) {
        const stopped = await within(drv.stop(), L.controlMs, false);
        // Looked at again: the stop is taken only when Plex no longer lists the play.
        let gone = false;
        for (const e2 = this.now() + L.stopMs; stopped && this.now() < e2 && !gone; ) {
          const again = await within(this.d.plex.sessions(), 8000, null);
          gone = !!again && !again.some((x) => x.ratingKey === job.ratingKey && drv.mine(x) && x.state !== 'stopped');
          if (!gone) await sleep(L.pollMs);
        }
        put('late', 'failed', gone ? 'late_start_stopped' : 'late_start_not_stopped');
        this.log(gone ? 'a late start was stopped' : 'a late start could not be stopped');
        return;
      }
      await sleep(L.lateEveryMs);
    }
    put('late', 'ok', 'nothing_late');
  }

  private async stopAndCheck(job: Job, drv: WayDriver, put: (s: StepName, v: Verdict, w?: Why, said?: Read['state']) => void, steps: StepResult[], lastPos: number | null): Promise<void> {
    const L = this.limits;
    const sentAt = this.now();
    // A Stop the device did not take is sent once more (Nov 18: the Apple TV's Back was refused once, and taken by the
    // late watch's Stop a moment after).
    let ok = await within(drv.stop(), L.controlMs, false);
    if (!ok && !this.stopping) {
      await sleep(L.pollMs);
      ok = await within(drv.stop(), L.controlMs, false);
    }
    // Ended on the device: it says idle or nothing (or no longer answers for this play).
    let ended = false;
    let said: Read['state'] | undefined;
    // Whether the device was heard at all after the Stop: never heard, its end is not known (not "still playing").
    let heard = false;
    for (const end = this.now() + L.stopMs; this.now() < end; ) {
      const r = await within(drv.read(), 8000, null);
      if (r && r.at >= sentAt) (said = r.state), (heard = true);
      if (r && r.at >= sentAt && (r.state === 'idle' || r.state === 'none')) {
        ended = true;
        break;
      }
      await sleep(L.pollMs);
    }
    // And Plex no longer lists it (a line Plex itself says stopped is the end, not a play).
    let gone = false;
    for (const end = this.now() + L.stopMs; this.now() < end; ) {
      const s = await within(this.d.plex.sessions(), 8000, null);
      if (s && !s.some((x) => x.ratingKey === job.ratingKey && drv.mine(x) && x.state !== 'stopped')) {
        gone = true;
        break;
      }
      await sleep(L.pollMs);
    }
    if (!steps.some((s) => s.step === 'stop')) {
      if (ended && gone) put('stop', 'ok', 'ended', said);
      else if (!ok) put('stop', 'failed', 'refused', said);
      else if (!ended && !heard) put('stop', 'not_known', 'no_answer');
      else put('stop', 'failed', !ended ? 'still_playing' : 'still_listed', said);
    }
    // Plex kept the last real place, and did not mark it watched.
    const m = await within(this.d.plex.mark(job.ratingKey), 10_000, null);
    if (!m) {
      put('plex_kept', 'not_known', 'plex_no_answer');
      put('not_watched', 'not_known', 'plex_no_answer');
      return;
    }
    if (lastPos === null) put('plex_kept', 'not_known', 'no_answer');
    else {
      const near = Math.abs(m.viewOffsetMs / 1000 - lastPos) <= L.keptNearSec;
      put('plex_kept', near ? 'ok' : 'failed', near ? 'kept_near' : 'kept_elsewhere');
    }
    const same = m.viewCount === (job.before?.viewCount ?? 0);
    put('not_watched', same ? 'ok' : 'failed', same ? 'count_same' : 'count_changed');
  }
}

/** What makes a way work: it played, paused, played again and stopped. The other steps are extras, said apart. */
export const CORE_STEPS: StepName[] = ['start', 'plays', 'pause', 'resume', 'stop'];
/** Not a failure of the way: the screen of a player with no path, subtitles of a film with no Hebrew file. */
const benign = (s: StepResult) => s.verdict === 'ok' || s.verdict === 'not_offered' || (s.step === 'subtitles' && s.why === 'no_hebrew_file') || (s.step === 'screen' && s.verdict === 'not_known');
/**
 * A way's verdict (the owner's rules, Nov 19): it **works** when it played, paused, played again and stopped, even when
 * an extra (a minute forward, Plex seeing it, the subtitles…) failed: those are listed as `missing`. It **does not
 * work** only when one of those four (or its start) was seen to fail. A step that could not be checked is `not_known`,
 * never "does not work": a way with such a core step and no failed one is not known (`unsure` lists the extras).
 */
export function wayVerdict(r: Pick<WayResult, 'steps'>): { verdict: 'works' | 'does_not_work' | 'not_known'; missing: StepName[]; unsure: StepName[] } {
  const of = (n: StepName) => r.steps.find((s) => s.step === n);
  const core = CORE_STEPS.map(of);
  const extras = r.steps.filter((s) => !CORE_STEPS.includes(s.step));
  const missing = extras.filter((s) => s.verdict === 'failed' && s.step !== 'screen').map((s) => s.step);
  const unsure = extras.filter((s) => s.verdict === 'not_known' && !benign(s)).map((s) => s.step);
  // The screen of a TV that is off and cannot be woken: nothing was played, so nothing is known of the way.
  const verdict = core.some((s) => s?.verdict === 'failed') ? 'does_not_work' : core.every((s) => s && (s.verdict === 'ok' || s.verdict === 'not_offered')) ? 'works' : 'not_known';
  return { verdict, missing, unsure };
}
/** A way worked: it played, paused, played again and stopped (extras apart). */
export const wayWorked = (r: WayResult) => wayVerdict(r).verdict === 'works';

const KIND_WORDS: Record<DeviceKind, string> = { lg_tv: 'LG TV', cast_tv: 'Google Cast device', apple_tv: 'Apple TV' };
const WAY_WORDS: Record<Way, string> = { lg_plex: 'Plex on the LG (Watch on TV)', cast: 'Google Cast', airplay: 'AirPlay', atv_plex: 'Plex on the Apple TV by search' };
const WORD = /^[a-z_]{1,30}$/;

/** One way's line in fixed words: the device's kind and short id, the way, each step. Never a name, title or address. */
export function wayLine(r: WayResult): string {
  const steps = r.steps
    .filter((s) => STEPS.includes(s.step) && ['ok', 'failed', 'not_known', 'not_offered'].includes(s.verdict))
    .map((s) => `${s.step.replace(/_/g, ' ')} ${s.verdict.replace('_', ' ')}${s.why && WORD.test(s.why) ? ` (${s.why.replace(/_/g, ' ')}${s.said && WORD.test(s.said) ? `; the device said ${s.said}` : ''})` : ''}`);
  const v = wayVerdict(r);
  const extra = [...(v.missing.length ? [`without: ${v.missing.map((x) => x.replace(/_/g, ' ')).join(', ')}`] : []), ...(v.unsure.length ? [`not known: ${v.unsure.map((x) => x.replace(/_/g, ' ')).join(', ')}`] : [])];
  return `${KIND_WORDS[r.kind] ?? 'device'} ${/^[0-9a-f]{6}$/.test(r.short) ? r.short : '?'} · ${WAY_WORDS[r.way] ?? 'a way'}: ${v.verdict.replace(/_/g, ' ')}${extra.length ? ` (${extra.join('; ')})` : ''} — ${steps.join('; ')}; ${Math.round(r.ms / 1000)} s`;
}

/** The report's section: the run now, the last run of each screen, in fixed words. */
export function selfTestReport(t: Pick<SelfTest, 'view'> | null, now = Date.now()): string {
  if (!t) return '(not running)';
  const v = t.view();
  const out: string[] = [];
  out.push(
    v.running?.phase === 'putting_back'
      ? `putting back what the run changed (tried every minute, a day at most), ${Math.round((now - v.running.since) / 60_000)} min after the run began`
      : v.running
        ? `running now: way ${v.running.at + 1} of ${v.running.total}, step ${v.running.step?.replace(/_/g, ' ') ?? 'starting'}, for ${Math.round((now - v.running.since) / 1000)} s`
        : "no run now (started only by the owner's tap, never by itself)",
  );
  out.push(`the test title: ${v.title ? 'chosen by the owner' : 'not chosen (the shortest film of at least ten minutes)'}`);
  const lasts = Object.values(v.lasts).sort((a, b) => b.at - a.at).slice(0, 4);
  if (!lasts.length) out.push('no run yet');
  for (const l of lasts) {
    const worked = l.results.filter(wayWorked).length;
    out.push(`a run on one ${KIND_WORDS[l.screenKind] ?? 'screen'} ${shortId(l.screen)}, ${new Date(l.at).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${Math.round((l.at - l.since) / 1000)} s: ${l.end.replace(/_/g, ' ')}; ${worked} of ${l.results.length} way(s) work; Plex's watched state of the title: ${l.plexBack.replace(/_/g, ' ')}${(l.leftOver ?? []).length ? `; NOT put back (to do by hand): ${[...new Set((l.leftOver ?? []).map((x) => x.item).filter((x) => /^[a-z]+$/.test(x)))].join(', ')}` : ''}`);
    const changed = (l.changedAfter ?? []).filter((x) => /^[a-z]+$/.test(x));
    if (changed.length) out.push(`  changed by someone after the test, left as it is: ${changed.join(', ')}`);
    if (l.stoppedBack) out.push('  the owner stopped the putting back');
    if (l.woke?.length) out.push(`  the test turned on ${l.woke.length} TV(s): ${l.woke.map((w) => (w.done ? w.done.replace(/_/g, ' ') : 'not turned off yet (offered on the card)')).join(', ')}`);
    for (const r of l.results) out.push(`  ${wayLine(r)}`);
  }
  return out.join('\n');
}

export const selfTest: { instance: SelfTest | null } = { instance: null };

/** For the updater's busy check: a run playing its ways (not one only putting back) holds an automatic install. */
export const selfTestBusy = (): 'selftest_running' | null => (selfTest.instance?.isRunning() ? 'selftest_running' : null);
