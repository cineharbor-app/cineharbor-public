/**
 * "Stop everything" — to unplug the disks safely (e.g. to change their cables). Downloads are paused at
 * once; private site torrents that finished downloading keep seeding until each has met the site's minimum
 * (seeding time or ratio, as qBittorrent's share limits say), so stopping never makes a hit-and-run. Then
 * the engines are held (nothing starts them, not even a restart of CineHarbor), Plex quits and the
 * library disks are ejected. "Start everything again" undoes it all once the disks are back.
 *
 *   idle → waiting (a private site's minimums) → stopping → stopped (disks ejected) → starting → idle
 *
 * The phase is saved before its work begins and every step can be done again, so a restart of CineHarbor
 * (an update) in the middle carries on where it was. A request to stop, a request to start again and the
 * minute tick run one after another, never at the same time; the long work (stopping and starting the
 * engines takes minutes) runs in the background, so a request is answered at once.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { SettingsStore } from '../settings.ts';
import { pauseDownloads, resumeDownloads, downloadsPaused, settling, mending, PAUSE_LIMITS, trackersWithin } from '../engines/pause.ts';
import { dropFrom, duty, sitesLabel, siteTracker } from '../sites/index.ts';
import { NO_STOP, type SeedDuty, type SeedMemory, type ShortTime, type StopDuty, type StopFileRow, type StopLook, type StopRow } from '../sites/site.ts';
import { plexRunning, quitPlex, startPlex } from './plexapp.ts';
import { diskInfo, listDisks, volumeMounted } from './disks.ts';

const run = promisify(execFile);
const KEY = 'quiet.all';
export const HOLD = 'stop_everything';
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const mountOf = (root: string) => root.split('/').slice(0, 3).join('/');

/**
 * The work, or an error after `ms`: a docker or disk command that never returns must not hold every later
 * request and tick up for ever. (The work itself is left to end on its own.)
 */
function limit<R>(work: Promise<R>, ms: number, what: string): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not finish in ${ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${ms} ms`}`)), ms);
    timer.unref?.();
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

export interface QuietState {
  phase: 'idle' | 'waiting' | 'stopping' | 'stopped' | 'starting';
  at?: number;
  /** Downloads were already paused before (left paused afterwards). */
  wasPaused?: boolean;
  /** The pause is being made: saved before it, so that a restart in between does not leave it with no owner. */
  pausing?: boolean;
  /** The pause made here (the time in "downloads.paused"): only that one is resumed at the end. */
  pausedAt?: string;
  /** Plex was running and was quit here (so it is started again at the end). */
  plexWasRunning?: boolean;
  /** Plex was started again already (the engines may still be starting). */
  plexStarted?: boolean;
  /** Disks ejected (mount points) and those the Mac refused to eject. */
  ejected?: string[];
  notEjected?: string[];
  /** Why the last try to stop the engines failed (tried again every minute). */
  error?: string;
  /** Which disk the library is on (its volume id), noted before it was ejected: the same one must come back. */
  libraryUuid?: string;
  /** "starting" after a cancel: nothing was stopped, only the downloads are waiting to be resumed. */
  cancelled?: boolean;
  /** The wait holds the stop until the seeding guard's first round since CineHarbor started. */
  guardFirst?: boolean;
  /** When the phase began (`at` stays the press): State now counts a phase's age from it. */
  phaseAt?: number;
  /**
   * A short break: stops without waiting for the private site, and names a time by which everything must run again.
   * `shownBy`: the time the question showed; `at`: when it was chosen; `by`: the time kept, saved with `stopping` and
   * never worked out again (null: nothing was owed); `name`: the torrent that set it; `fromWait`: chosen during an
   * ordinary wait, to which it goes back if it cannot begin.
   */
  short?: { shownBy: number; at: number; by?: number | null; name?: string; fromWait?: true };
  /** The reminders already sent (r3, r1, late, late1…), each marked only after it went out. */
  reminded?: string[];
  /** Since when a due reminder could not be sent (ms). */
  remindDueSince?: number;
  /**
   * Why a short break did not begin (kept 30 minutes on idle for the card; gone with the next start). `wasPaused`: turned back
   * to running while the owner had paused the downloads before the press, so they stay paused (said so, here and on Telegram).
   */
  turnedBack?: { code: TurnBackCode; by?: number; name?: string; at: number; fromWait?: true; wasPaused?: true; told?: true };
  /**
   * The ordinary wait is held by a private site's torrent qBittorrent is checking (`settling`) or one mending itself (`mending`):
   * since when, which one, and whether it is completing a missing part (`settlingMending`) rather than being checked.
   * Saved once when first seen (and again only when the torrent or what it does changes, its time kept), cleared when none
   * is left; State now marks one that lasts.
   */
  settlingSince?: number;
  settlingName?: string;
  settlingMending?: true;
  /**
   * The ordinary wait is held by an empty list while the seeding guard listed a torrent lately: since when (saved once when
   * the first empty look is held back, cleared once the list is not empty or the wait ends). Ten minutes of empty looks in a
   * row and the empty list is taken for what it says.
   */
  emptySince?: number;
}

export type TurnBackCode = 'time_changed' | 'tight' | 'unknown' | 'site' | 'unreadable' | 'busy' | 'settling' | 'mending';

export type QuietStatus = Omit<QuietState, 'short'> & {
  owing: { name: string; minutesLeft: number; untilRatio?: true }[];
  /** The engines are being stopped or started right now. */
  working: boolean;
  /** Why it is not moving on: move_running, organize_running, engines_not_ready, engines_error, disk_disconnected. */
  blocked?: string;
  /** While stopped: the external disks mounted right now (mount points). */
  connected?: string[];
  /**
   * While idle or in an ordinary wait: what a short break can promise now (`startAgainBy`). In a short break: the stored
   * break itself (`QuietState.short`).
   */
  short?: ShortTime | QuietState['short'];
  /** A reminder on Telegram can reach the owner (linked, and operation or problem messages on). */
  reminder?: boolean;
  /** A short break whose time has passed, by Core's clock. */
  late?: true;
  /**
   * An ordinary wait held by a private site's torrent qBittorrent is checking, or one mending itself: its name (the first such
   * row); `settlingMending` with it when that one is completing a missing part (a page from before reads it as a check).
   */
  settling?: string;
  /** Idle or an ordinary wait, and the torrent list tells nothing now (empty or still loading): the card says so. */
  listNotWhole?: true;
  /** The card's read of the download program's list got no answer in the card's time and none was read in the last minute: what is owed is not known (nothing is refused for it). */
  listNotKnown?: true;
};

/** A row of qBittorrent's list as Stop everything reads it. */
export type QuietRow = T;
type T = StopRow;
/** A file of a torrent as qBittorrent lists it (`name`: its path inside the torrent). */
type FileRow = StopFileRow;

/** Stopped or broken: such a torrent is not seeding, whatever is done here, so there is nothing to wait for. */
const NOT_SEEDING = /^(pausedUP|stoppedUP|error|missingFiles)$/;
/** Stopped and complete: what the seeding guard can start again. */
const STARTABLE = /^(pausedUP|stoppedUP)$/;

/**
 * A row whose progress says nothing (checked, loaded, moved, allocated, a state qBittorrent does not name), and a private site's
 * torrent mending itself (whole once, running, missing less than a tenth): one definition each, with the pause
 * (core/src/engines/pause.ts), so that what the pause leaves alone is what the wait waits for.
 */
export { settling, mending };

/** How long after the seeding guard last listed a torrent an empty list is not taken for "nothing there" (rule 6). */
const SEEN_LATELY_MS = 10 * 60_000;
/** The guard's own record notes when it was listed only to the hour (`GuardRecord.seen`): an hour more for it. */
const GUARD_SEEN_STEP_MS = 60 * 60_000;
/** An empty list seen this long in a row is what it says (the owner removed his torrents): nothing waits an hour for them. */
export const EMPTY_SETTLES_MS = 10 * 60_000;

/**
 * The list is not whole yet, so it tells nothing (rule 6): qBittorrent is still loading its torrents (a row, the private site or
 * not, in `checkingResumeData`; a private site's one may not be listed at all yet), or it is empty while the seeding guard
 * listed a torrent lately (measured on 5.3.0 with 200 torrents: right after a restart the list came whole at once, with
 * one row loading for a second and a half; an empty answer was never seen, but one would tell nothing). An empty list
 * that has stayed empty since `emptySince` for ten minutes is taken for what it says. A sighting later than now (the Mac's
 * clock went back) is no sighting: the guard would never renew it, and the wait would have no end.
 */
export function listTellsNothing(list: { state?: string }[], memory: SeedMemory | null | undefined, now: number, emptySince?: number): boolean {
  if (list.some((t) => t.state === 'checkingResumeData')) return true;
  if (list.length) return false;
  if (emptySince !== undefined && now - emptySince >= EMPTY_SETTLES_MS) return false;
  const lately = (seen: unknown, step: number) => typeof seen === 'number' && seen <= now && now - seen < SEEN_LATELY_MS + step;
  return Object.values(memory?.partial ?? {}).some((r) => lately(r?.seen, 0)) || Object.values(memory?.guard ?? {}).some((r) => lately(r?.seen, GUARD_SEEN_STEP_MS));
}

/** A private site's torrent by its row (its tracker, or one of the categories its guard keeps). No site: none. */
export const siteRow = (t: T) => duty().row?.(t) === true;

/** A private site's torrent the ordinary wait holds for: being checked, loaded, moved or allocated, or mending itself. */
const holdsAsCheck = (t: T) => stop().holdsAsCheck(t);
/**
 * The torrent that holds the ordinary wait as a check or a mend: the one already noted for as long as it still holds, else
 * the first in the list that does. With two holding at once the list's order must not decide: the six hours counted for
 * State now are the noted one's, and would start again at every change of the order.
 */
const holder = (list: T[], noted: string | undefined): T | undefined => list.find((t) => t.name === noted && holdsAsCheck(t)) ?? list.find(holdsAsCheck);

/**
 * The rows of private sites' torrents still owing seeding (see `owing`): one list for the ordinary wait and the short
 * break, so the two always count the same torrents. No site: none.
 */
export function owedRows<R extends T>(list: R[], memory?: SeedMemory | null, now = Date.now()): R[] {
  return stop().owedRows(list, memory, now);
}

/**
 * private site torrents still owing seeding: finished, seeding (or stopped with a start owed: the seeding guard is about
 * to start it, `start` in its record; or stopped while the guard could only guess whole or in part, its file list not
 * readable, `guess` in its record, for the hour before State now marks it: the start is decided by the round that reads
 * the list), and neither the ratio nor the seeding time of the site's own rule is met yet. The site's rule decides (that is what a hit-and-run is measured by), not a
 * longer time a site may keep some torrents seeding for reasons of its own. One
 * downloaded in part owes seeding until ratio 1:1 (`untilRatio`): the site counts no hours for it. One made
 * whole again (`memory`, the seeding guard's, also its verdict on pad files) counts its hours from when it became whole.
 */
export function owing(list: T[], memory?: SeedMemory | null, now = Date.now()): { name: string; minutesLeft: number; untilRatio?: true }[] {
  return stop().owing(list, memory, now);
}

/**
 * The short break's margins, in hours. The time to start again is kept this far before the site's window ends: it
 * stands in for hours qBittorrent counted while the site could not be reached, the engines' start, the VPN and the
 * first announce (on top of the 8 or 12 hours the app's own hours add to the site's).
 */
export const SHORT_MARGIN_H = 12;
/** A break called short is never longer than this, whatever the arithmetic allows (it rests on qBittorrent's count). */
export const SHORT_MAX_H = 24;
/** Offered only with at least this long to go; begun (at the tick) only with at least `SHORT_BEGIN_MIN_H` left. */
export const SHORT_OFFER_MIN_H = 3;
export const SHORT_BEGIN_MIN_H = 2;
/** Downloaded here less than this share of its size: its data came from elsewhere (added again), so its added time is not the site's. */
export const READDED_SHARE = 0.5;
const HOUR_MS = 3_600_000;

/**
 * What the stop hands a site's rules (`duty().stop`): its own definitions and the pause's, the very objects, so that each
 * stays defined once (a site's rules import no shared module). Put together at the first ask,
 * not at load: the pause's module may still be loading then (the two import each other's neighbours).
 */
let look: StopLook | undefined;
export const stopLook = (): StopLook => (look ??= { settling, mending, NOT_SEEDING, STARTABLE, SHORT_MARGIN_H, SHORT_MAX_H, SHORT_OFFER_MIN_H, READDED_SHARE, HOUR_MS });
/** The installed sites' rules at the stop, built once per duty; no site: nothing owed (`NO_STOP`). */
const stops = new WeakMap<SeedDuty, StopDuty>();
function stop(): StopDuty {
  const d = duty();
  let s = stops.get(d);
  if (!s) stops.set(d, (s = d.stop?.(stopLook()) ?? NO_STOP));
  return s;
}
/** How long a turned-back short break's reason stays on the card. */
const TURNED_BACK_KEPT_MS = 30 * 60_000;
/** A short break whose list cannot be read is turned back after this long (counted from when it was chosen). */
const UNREADABLE_MS = 10 * 60_000;
/** A time kept that is earlier than the one shown by more than this turns the break back. */
const SHOWN_TOLERANCE_MS = 10 * 60_000;
/** How long the list the card last read stands for a look whose own read did not end in time. */
const CARD_KEPT_MS = 60_000;

export type { ShortTime };

/** A pack name not sure by its category or size: its file list decides (read by the caller). No site: none. */
export const packByNameOnly = (t: T) => stop().packByNameOnly(t);

/**
 * By when everything must run again if everything stops now, so that no private site's torrent misses its site's window
 * (pure): asked of the installed sites' rules (`duty().stop`; see `ShortTime`). `files`: the file lists of pack names
 * (lower-case hash; null: could not be read). `minH`: the least time asked for (-Infinity: none, any time is given). No
 * site: nothing is owed (`by: null`).
 */
export function startAgainBy(list: T[], memory: SeedMemory | null | undefined, now: number, files: Record<string, FileRow[] | null | undefined> = {}, minH = SHORT_OFFER_MIN_H): ShortTime {
  return stop().startAgainBy(list, memory, now, files, minH);
}

/**
 * The newest reminder of a short break due now: `r3` three hours before its time (only for a break of four hours or
 * more from when it was chosen), `r1` an hour before, `late` at the time, then `late1`, `late2`… every three hours.
 */
export function dueReminder(by: number, chosenAt: number, now: number): string | null {
  if (now >= by) {
    const n = Math.floor((now - by) / (3 * HOUR_MS));
    return n === 0 ? 'late' : `late${n}`;
  }
  if (now >= by - HOUR_MS) return 'r1';
  if (now >= by - 3 * HOUR_MS && by - chosenAt >= 4 * HOUR_MS) return 'r3';
  return null;
}

export class QuietAll {
  /** A request to stop, a request to start again and the tick run one after another. */
  private chain: Promise<unknown> = Promise.resolve();
  /** A tick waiting for its turn (ticks asked for meanwhile join it). */
  private queuedTick: Promise<void> | null = null;
  /** What is being done right now (it takes minutes); requests are answered at once meanwhile. */
  private working: 'stopping' | 'starting' | null = null;
  // The Mac's side (replaced in tests).
  private plexRunning = plexRunning;
  private quitPlex = quitPlex;
  private startPlex = startPlex;
  private mounted = volumeMounted;
  private disks = listDisks;
  private ejectDisk = (mount: string): Promise<unknown> => run('diskutil', ['eject', mount], { timeout: 120_000 });
  private uuidAt = async (mount: string): Promise<string | null> => (await diskInfo(mount)).uuid;
  /**
   * Gives a library disk back as "<name> 1" its name back; answers those still under another name. Waits 3
   * seconds after each rename, not the engines' 10: with two disks the answer would come too late.
   */
  private restoreDiskNames = async (): Promise<{ root: string; name: string }[]> => this.stack.restoreDiskNames(3);
  /** Only looks which library disks are seen under another name right now (renames nothing). */
  private lookForDisks = async (): Promise<{ root: string; name: string }[]> => this.stack.seenUnderOtherName();
  /**
   * How long "Start everything again" waits for that: the route answers "on its way" after 20 seconds, and a
   * refusal that comes later is never seen. A rename still going on finishes in the background.
   */
  private renameLimit = 12_000;
  /** How long the look after it may take (the two together stay inside the route's 20 seconds). */
  private lookLimit = 3_000;
  /** How long the slow steps may take before they are given up for this round. */
  private limits = { hold: 10 * 60_000, disks: 2 * 60_000, release: 45 * 60_000 };
  /** A cancel is waiting for its turn: a tick that is still checking does not begin the stop. */
  private cancelAsked = false;
  /** Told when it is safe to unplug and when everything runs again (set by the server: a Telegram message). */
  notify: (event: 'quiet_stopped' | 'quiet_started', params?: { disks?: string; none?: boolean; by?: number }) => void = () => {};
  /**
   * A short break's reminder (set by the server: Telegram). Says whether it went out: `off` when it cannot (Telegram not
   * linked, or its messages off), `failed` when the send did not go through.
   */
  remind: (key: string, params: { by: number; starting?: boolean }) => Promise<'sent' | 'off' | 'failed'> = async () => 'off';
  /** Whether a reminder can reach the owner (for the question before a short break). */
  canRemind: () => boolean = () => false;
  /**
   * Says on Telegram that a short break did not start (set by the server; the owner may have walked to the Mac). Says
   * whether it went out, as a reminder does: marked on `turnedBack` only then.
   */
  tellNotStarted: (p: { code: TurnBackCode; by?: number; name?: string; fromWait?: boolean; wasPaused?: boolean }) => Promise<'sent' | 'off' | 'failed'> = async () => 'off';
  /** That message is being sent (outside the chain, one at a time). */
  private telling = false;
  /** A reminder is being sent (outside the chain: a slow Telegram never holds a request behind it). */
  private reminding = false;
  /** File lists of pack names, by lower-case hash (only lists read in full are kept). */
  private fileLists = new Map<string, FileRow[]>();
  /**
   * Whether the seeding guard has made a round since CineHarbor started (set by the server: `seedGuardRan`). Until then
   * a torrent a too-short limit stopped carries no start mark, and `owing` would not count it.
   */
  seedGuardRan: () => boolean = () => true;

  constructor(
    private stack: StackManager,
    private settings: SettingsStore,
    private state: StateStore,
    private log: (m: string) => void,
    /** Work that unplugging the disks would break (a library copy, a move between disks, organizing): its reason, or null. */
    private busy: () => string | null = () => null,
  ) {}

  get(): QuietState {
    return this.state.get<QuietState>(KEY) ?? { phase: 'idle' };
  }

  private save(s: QuietState): QuietState {
    this.state.set(KEY, s);
    return s;
  }

  private serial<R>(fn: () => Promise<R>): Promise<R> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  private held = () => this.stack.holds().includes(HOLD);
  private ready = async () => (await this.stack.status().catch(() => null))?.phase === 'ready';
  /**
   * The same for the card's look only: a view of docker from the last minute, at once (`statusSoon`; on Nov 19 the card
   * waited its five seconds on docker at every look). The stop, its tick and its start read `ready` itself.
   */
  private readyForCard = async () => (await ((this.stack as Partial<StackManager>).statusSoon ? this.stack.statusSoon() : this.stack.status()).catch(() => null))?.phase === 'ready';

  /** A torrent's tracker, asked for once when the list did not name it ('' = not a private site's). */
  private trackerOf = new Map<string, string>();

  /**
   * qBittorrent's list; null when it cannot be read now (the engines are not up). The list names a
   * torrent's tracker only while that tracker answers: with the VPN down, or the site away, the field is
   * empty and a private site's torrent would pass for a public one. For finished torrents with no tracker named,
   * the torrent's own tracker addresses are asked for (once each), each question with the pause's five seconds: the card's
   * status is a request (away from home one over 100 seconds is cut), and the tick holds the stop's turn. The first question
   * with no answer in time makes the list one that cannot be read now (the wait holds), and nothing more is asked in that read.
   */
  private async torrents(forCard = false): Promise<T[] | null> {
    if (!(await (forCard ? this.readyForCard() : this.ready()))) return null;
    const q = this.stack.engines().qbit;
    const list = (await q.torrents().catch(() => null)) as unknown as T[] | null;
    if (!list) return null;
    // Before a looked-up tracker fills the field: a short break must know which rows named one themselves.
    for (const t of list) t.trackerShown = !!t.tracker;
    for (const t of list) {
      // A row being checked says nothing of its progress: a rechecked the private site torrent at 5% must not pass for a public one.
      // Nor may one that was whole once, whatever its progress now (a check cut short, a restart in the middle of one).
      if (t.tracker || (t.progress < 1 && !settling(t) && !(Number(t.completion_on) > 0))) continue;
      if (!this.trackerOf.has(t.hash)) {
        const urls = await trackersWithin(q, t.hash, PAUSE_LIMITS.askMs).catch(() => null);
        if (!urls) return null; // what it is cannot be found out now: wait rather than guess
        this.trackerOf.set(t.hash, urls.find((u) => siteTracker(u)) ?? '');
      }
      t.tracker = this.trackerOf.get(t.hash);
    }
    return list;
  }

  /**
   * The short break also counts a private site's downloads that have begun (past the point from which dropping one
   * counts on the site, `dropFrom`: the stop holds them): one whose row names no tracker has its tracker list asked for,
   * once, with the same five seconds as above. False: one could not be told. No site: none is asked.
   */
  private async downloadsKnown(list: T[]): Promise<boolean> {
    const q = this.stack.engines().qbit;
    for (const t of list) {
      if (t.tracker || t.progress >= 1 || t.progress < dropFrom()) continue;
      if (!this.trackerOf.has(t.hash)) {
        const urls = await trackersWithin(q, t.hash, PAUSE_LIMITS.askMs).catch(() => null);
        if (!urls) return false;
        this.trackerOf.set(t.hash, urls.find((u) => siteTracker(u)) ?? '');
      }
      t.tracker = this.trackerOf.get(t.hash);
    }
    return true;
  }

  /** The file lists of owed torrents that are packs by their name only (one that cannot be read: none). */
  private async packFiles(list: T[], memory: SeedMemory): Promise<Record<string, FileRow[] | null>> {
    const q = this.stack.engines().qbit;
    const out: Record<string, FileRow[] | null> = {};
    for (const t of owedRows(list, memory)) {
      const h = t.hash.toLowerCase();
      if (!packByNameOnly(t)) continue;
      if (!this.fileLists.has(h)) {
        const files = (await Promise.resolve()
          .then(() => q.files(t.hash))
          .catch(() => null)) as FileRow[] | null;
        if (files?.length && files.every((f) => Number(f.size) >= 0)) this.fileLists.set(h, files);
      }
      out[h] = this.fileLists.get(h) ?? null;
    }
    return out;
  }

  /** What a short break can promise now (for the card). */
  private async offer(list: T[]): Promise<ShortTime> {
    const memory = duty().memory(this.state);
    // Before the guard's first round, or while qBittorrent is still loading its list: what is owed is being found out.
    if (!this.seedGuardRan() || listTellsNothing(list, memory, Date.now())) return { not: 'checking' };
    // A download that has begun whose tracker cannot be told now: it may be a private site's one.
    if (!(await this.downloadsKnown(list))) return { not: 'site' };
    return startAgainBy(list, memory, Date.now(), await this.packFiles(list, memory));
  }

  /** The list the card last read, with what a short break could promise then (see `status`). Memory only. */
  private cardKept: { at: number; list: T[]; short?: ShortTime } | null = null;
  /** How long the card's look waits for the engines (see `status`). */
  private cardWaitMs = 5_000;
  /** The card's read of the list that is out now: looks that come meanwhile share it, none starts another beside it. */
  private cardRead: Promise<T[] | null> | null = null;
  private cardList(): Promise<T[] | null> {
    if (this.cardRead) return this.cardRead;
    const p = this.torrents(true)
      .catch(() => {
        // Counted once per read (the looks that share it do not count it again).
        this.noteKept?.('failed');
        return null;
      })
      .finally(() => {
        if (this.cardRead === p) this.cardRead = null;
      });
    this.cardRead = p;
    return p;
  }
  /**
   * How long the card's look waits when a read of the last minute is kept: then it has something to show, and Home
   * must not wait five seconds on a slow download program for it (Nov 18: 5.0 s at each look). The read goes on.
   */
  private cardFastMs = 1_000;
  /** Told when the card was answered from its kept read, or its read failed (State now's counts, engines/kept.ts). */
  noteKept?: (what: 'stale' | 'failed') => void;
  /** `work`, or null when it did not end within the card's wait (the work goes on and ends by its own limits). */
  private forCard<V>(work: () => Promise<V>, ms = this.cardWaitMs): Promise<V | null> {
    return new Promise<V | null>((resolve) => {
      const t = setTimeout(() => resolve(null), ms);
      work()
        .then((v) => resolve(v), () => resolve(null))
        .finally(() => clearTimeout(t));
    });
  }

  /** What the screen shows: the phase, what is still waited for, and why it is not moving on. */
  async status(): Promise<QuietStatus> {
    const s = this.get();
    const base: QuietStatus = { ...s, owing: [], working: !!this.working, reminder: this.canRemind() };
    // A short break that did not begin: said on the card for half an hour (back on idle, or back in the ordinary wait).
    if (s.turnedBack && Date.now() - s.turnedBack.at > TURNED_BACK_KEPT_MS) delete base.turnedBack;
    if (s.phase !== 'idle' && s.phase !== 'waiting' && typeof s.short?.by === 'number' && Date.now() >= s.short.by) base.late = true;
    if (s.phase === 'idle' || s.phase === 'waiting') {
      // Also before the button is pressed: what would hold the stop back, and how long the private site would keep it waiting.
      // The card asks every few seconds and must not wait on engines that are silent (on Nov 16 each look waited 30 to 40
      // seconds): what it needs from them gets `cardWaitMs` in all. A read that did not end in that time is answered
      // from the last read, for a minute (a download program that takes six seconds must not leave the card with
      // nothing, look after look); with no read in the last minute the card says the list is not known
      // (`listNotKnown`) and leaves out what needs it. It does NOT say the engines are not ready, which would switch
      // the button off: the stop reads for itself and refuses for its own reasons. "Not ready" is said only when a
      // read ended and said so.
      const mayOffer = !s.short && !this.held();
      const hasKept = !!this.cardKept && Date.now() - this.cardKept.at < CARD_KEPT_MS;
      const fresh = await this.forCard(async () => {
        const got = await this.cardList();
        // While idle or in an ordinary wait (not a half stop an older version left held): what a short break would promise.
        const short = got && mayOffer ? await this.offer(got) : undefined;
        if (got) this.cardKept = { at: Date.now(), list: got, short };
        return { list: got, short };
      }, hasKept ? this.cardFastMs : this.cardWaitMs);
      // Read again after the wait (rule 3): a read may have ended meanwhile.
      const kept = !fresh && this.cardKept && Date.now() - this.cardKept.at < CARD_KEPT_MS ? this.cardKept : null;
      if (kept) this.noteKept?.('stale');
      const read = fresh ?? (kept ? { list: kept.list, short: mayOffer ? kept.short : undefined } : null);
      if (!read) return { ...base, owing: [], listNotKnown: true, ...(this.busy() ? { blocked: this.busy()! } : {}) };
      const list = read.list;
      const blocked = this.busy() ?? (list ? null : 'engines_not_ready');
      const out: QuietStatus = { ...base, owing: list ? owing(list, duty().memory(this.state)) : [], ...(blocked ? { blocked } : {}) };
      if (read.short) out.short = read.short;
      // An ordinary wait held by a private site's torrent qBittorrent is checking, or one mending itself: the card says which, and which of the two.
      const checking = s.phase === 'waiting' && !s.short && list ? holder(list, s.settlingName) : undefined;
      delete out.settlingMending;
      if (checking) out.settling = checking.name;
      if (checking && mending(checking)) out.settlingMending = true;
      // A list that tells nothing (empty or still loading): the card says why it waits, or why nothing can be told yet.
      if (list && !s.short && listTellsNothing(list, duty().memory(this.state), Date.now(), s.phase === 'waiting' ? s.emptySince : undefined)) out.listNotWhole = true;
      return out;
    }
    if (s.phase === 'stopped') {
      // Whatever is still mounted must be ejected by hand before it is unplugged; later, the disks that are back.
      const connected = (await this.disks().catch(() => [])).filter((d) => d.external).map((d) => d.mountPoint);
      return { ...base, connected };
    }
    if (s.phase === 'starting' && !this.working) {
      // Our hold is gone, yet the engines are not up: another hold (a disk disconnected on purpose), or their start failed.
      const blocked = this.stack.holds().some((h) => h.startsWith('disk_disconnected:')) ? 'disk_disconnected' : (await this.forCard(() => this.stack.status()))?.phase === 'error' ? 'engines_error' : null;
      if (blocked) return { ...base, blocked };
    }
    return base;
  }

  /**
   * Pauses the downloads and begins the wait for the private site; the stop itself follows in the background. `short`: a short
   * break, which does not wait for the private site; `shownBy` is the time the question showed. The request reads no torrent
   * list (it answers at once): the time is worked out by the tick, after the pause.
   */
  async start(o: { short?: boolean; shownBy?: unknown } = {}): Promise<void> {
    const short = o.short === true;
    const shownBy = o.shownBy;
    if (short && !(typeof shownBy === 'number' && Number.isFinite(shownBy))) throw new Error('short_no_time');
    if (this.working) throw new Error(`busy_${this.working}`);
    await this.serial(async () => {
      const cur = this.get();
      if (cur.phase !== 'idle') {
        // A short break chosen while the ordinary stop waits (not a half stop an older version left held): one save; the
        // pause made for the wait is the break's. Anything else: a second tap changes nothing.
        if (short && cur.phase === 'waiting' && !cur.short && !this.held()) {
          const { turnedBack: _old, ...rest } = cur;
          this.save({ ...rest, short: { shownBy: shownBy as number, at: Date.now(), fromWait: true } });
          this.log(`Stop everything: a short break chosen instead of waiting for ${sitesLabel()}`);
        }
        return;
      }
      const busy = this.busy();
      if (busy) throw new Error(busy);
      // A disk disconnected on purpose holds the engines: said as such, not as engines that are down.
      if (short && this.stack.holds().some((h) => h.startsWith('disk_disconnected:'))) throw new Error('disk_disconnected');
      // With the engines down nothing can be paused, and what the private site is owed cannot be read.
      if (!(await this.ready())) throw new Error('engines_not_ready');
      const wasPaused = downloadsPaused(this.state);
      const now = Date.now();
      // Saved before the pause is made: a restart in between must not leave the downloads paused with
      // nothing that will ever resume them.
      const s = this.save({ phase: 'waiting', at: now, phaseAt: now, wasPaused, ...(wasPaused ? {} : { pausing: true }), ...(short ? { short: { shownBy: shownBy as number, at: now } } : {}) });
      try {
        await this.pauseOurs(s);
      } catch (err) {
        this.save({ phase: 'idle' }); // nothing was stopped
        throw err;
      }
      this.log(short ? 'Stop everything: downloads paused for a short break; its time is worked out next' : `Stop everything: downloads paused; waiting for ${sitesLabel()} torrents to finish their minimum seeding`);
    });
    void this.tick().catch(() => {});
  }

  /** Makes the pause that is due, and notes which pause it is. */
  private async pauseOurs(s: QuietState): Promise<QuietState> {
    if (!s.pausing) return s;
    if (!downloadsPaused(this.state)) await pauseDownloads(this.stack, this.state);
    const pausedAt = this.state.get<{ at?: string }>('downloads.paused')?.at;
    const next: QuietState = { ...s, ...(pausedAt ? { pausedAt } : {}) };
    delete next.pausing;
    return this.save(next);
  }

  /** Every minute, and right after a request: carries the current phase on. */
  tick(): Promise<void> {
    return (this.queuedTick ??= this.serial(async () => {
      this.queuedTick = null;
      await this.step();
    }));
  }

  private async step(): Promise<void> {
    let s = this.get();
    // A short break that did not start and was not said yet (a send that failed, or a restart meanwhile).
    this.tellIfTurnedBack(s);
    if (s.phase === 'stopped') {
      this.remindIfDue(s, false); // a short break's reminder; nothing else until "Start everything again" is pressed
      return;
    }
    const held = this.held();
    if (s.phase === 'idle') {
      if (!held) return;
      // Left behind by a cancel that was cut off: nothing else would ever let the engines start.
      this.working = 'starting';
      try {
        this.log('Stop everything: the engines were still held although nothing is stopped — starting them');
        await this.letGo();
      } finally {
        this.working = null;
      }
      return;
    }
    if (s.phase === 'waiting') {
      if (held) {
        // A stop cut off right after the engines were held: older versions saved the phase only at the very
        // end, and had quit Plex by then. Carried on.
        if (s.plexWasRunning === undefined) s = { ...s, plexWasRunning: true };
      } else {
        if (s.pausing) {
          // A restart came while the pause was being made: finished now. A short break does not wait for it for ever: its
          // pause was never confirmed, so it is turned back like any other (the start resumes what is ours once the
          // engines are up).
          if (s.short && Date.now() - s.short.at > UNREADABLE_MS) return this.afterTurnBack(this.turnBack(s, { code: 'unreadable' }));
          if (!(await this.ready())) return;
          try {
            s = await this.pauseOurs(s);
          } catch {
            return;
          }
        }
        // The first-minute note ends with the guard's round, whatever else holds the wait: a move begun inside that
        // minute returns below every tick, and the card would say "up to a minute" for hours.
        if (s.guardFirst && this.seedGuardRan()) {
          const { guardFirst: _done, ...rest } = s;
          s = this.save(rest);
        }
        if (this.busy()) {
          // A copy, a move or organizing began meanwhile: after it. A short break does not wait past its time for it.
          if (s.short && s.short.shownBy - Date.now() < SHORT_BEGIN_MIN_H * HOUR_MS) await this.afterTurnBack(this.turnBack(s, { code: 'busy' }));
          return;
        }
        // The seeding guard's first round since CineHarbor started marks the torrents a too-short limit stopped (it comes
        // a minute after the start, this tick after five seconds): until it, such a torrent would not be counted below.
        // Its round needs the engines, which the wait below needs anyway.
        if (!this.seedGuardRan()) {
          if (!s.guardFirst) {
            s = this.save({ ...s, guardFirst: true });
            this.log(`Stop everything: waiting for the seeding guard's first round since CineHarbor started (it marks the ${sitesLabel()} torrents a too-short limit stopped) before the stop can begin`);
          }
          // Nothing waits for ever: the guard's round needs the engines, as the list does.
          if (s.short && Date.now() - s.short.at > UNREADABLE_MS) await this.afterTurnBack(this.turnBack(s, { code: 'unreadable' }));
          return;
        }
        const list = await this.torrents();
        if (s.short) {
          // Reading takes a while: something may have begun meanwhile, or a cancel may be waiting for its turn.
          if (this.busy() || this.cancelAsked) return;
          const next = await this.decideShort(s, list);
          if (!next) return;
          if (next.phase !== 'stopping') return this.afterTurnBack(next);
          s = next;
        } else {
          if (!list) return;
          const memory = duty().memory(this.state);
          // A private site's torrent qBittorrent is checking, or one mending itself, tells nothing of what it owes: the wait goes on
          // (noted once, for State now).
          const checking = holder(list, s.settlingName);
          s = this.noteSettling(s, checking);
          const tellsNothing = listTellsNothing(list, memory, Date.now(), s.emptySince);
          s = this.noteEmpty(s, !list.length && tellsNothing, !!list.length);
          // Reading takes a while: something may have begun meanwhile, or a cancel may be waiting for its turn.
          if (checking || tellsNothing || owing(list, memory).length || this.busy() || this.cancelAsked) return;
        }
      }
      if (s.phase === 'waiting') s = this.save({ ...this.withoutTurnedBack(s), phase: 'stopping', phaseAt: Date.now() });
    }
    if (s.phase === 'stopping') {
      this.remindIfDue(s, false);
      if (this.cancelAsked) return; // a cancel between two tries is waiting for its turn: no further try
      await this.stopAll(s);
    } else if (s.phase === 'starting') {
      // A short break's time may pass while the engines do not come up (a disk away, another hold): reminded too.
      if (typeof s.short?.by === 'number' && !(await this.ready())) this.remindIfDue(s, true);
      await this.startAll(s);
    }
  }

  /** What the stop keeps of the wait: not why a short break did not begin, nor a check it waited for. */
  private withoutTurnedBack(s: QuietState): QuietState {
    const { turnedBack: _gone, settlingSince: _since, settlingName: _name, settlingMending: _mends, emptySince: _empty, ...rest } = s;
    return rest;
  }

  /** Notes, once, since when an empty list holds the ordinary wait, and clears it once the list is not empty (one save each). */
  private noteEmpty(s: QuietState, heldByEmpty: boolean, notEmpty: boolean): QuietState {
    if (heldByEmpty && s.emptySince === undefined) {
      this.log('Stop everything: the torrent list is empty while the seeding guard listed torrents lately — waiting up to 10 minutes before it is taken for empty');
      return this.save({ ...s, emptySince: Date.now() });
    }
    if (notEmpty && s.emptySince !== undefined) {
      const { emptySince: _empty, ...rest } = s;
      return this.save(rest);
    }
    return s;
  }

  /**
   * Notes, once, since when a check or a mend holds the ordinary wait, which torrent and which of the two, and clears it once
   * none is left (one save per change: a check that ends in a mend of the same torrent changes the words, not the time). The
   * time is that torrent's: another one that begins to hold the wait starts it again, or State now's six-hour mark would
   * count the first one's hours against it.
   */
  private noteSettling(s: QuietState, row: T | undefined): QuietState {
    if (row) {
      const mends = mending(row);
      if (s.settlingSince !== undefined && s.settlingName === row.name && !!s.settlingMending === mends) return s;
      const same = s.settlingSince !== undefined && s.settlingName === row.name;
      const { settlingMending: _old, ...rest } = s;
      return this.save({ ...rest, settlingSince: same ? s.settlingSince : Date.now(), settlingName: row.name, ...(mends ? { settlingMending: true as const } : {}) });
    }
    if (s.settlingSince !== undefined) {
      const { settlingSince: _since, settlingName: _name, settlingMending: _mends, ...rest } = s;
      return this.save(rest);
    }
    return s;
  }

  /**
   * The short break's decision, made once, from a list read after the pause and after the seeding guard's first round:
   * the stop at once with the time saved before the hold, or the break turned back. A list that cannot be read waits,
   * for ten minutes since the break was chosen. Returns the new state (null: still waiting).
   */
  private async decideShort(s: QuietState, list: T[] | null): Promise<QuietState | null> {
    const short = s.short!;
    const memory = duty().memory(this.state);
    // A list not whole yet (qBittorrent still loading it, or empty while the guard listed a torrent lately) tells nothing.
    if (!list || listTellsNothing(list, memory, Date.now()) || !(await this.downloadsKnown(list))) {
      return Date.now() - short.at > UNREADABLE_MS ? this.turnBack(s, { code: 'unreadable' }) : null;
    }
    const files = await this.packFiles(list, memory);
    // The file lists take a while too.
    if (this.busy() || this.cancelAsked) return null;
    const now = Date.now();
    // Any time at all here: the checks below say what is too close, and in which words.
    const b = startAgainBy(list, memory, now, files, -Infinity);
    // A private site's torrent being checked: waited for, as for a list that cannot be read, then turned back as such.
    if ('not' in b && b.not === 'settling') return now - short.at > UNREADABLE_MS ? this.turnBack(s, { code: 'settling', ...(b.name ? { name: b.name } : {}) }) : null;
    if ('not' in b) return this.turnBack(s, { code: b.not === 'tight' || b.not === 'checking' ? 'tight' : b.not, ...('name' in b && b.name ? { name: b.name } : {}) });
    if (b.by === null) return this.save({ ...this.withoutTurnedBack(s), phase: 'stopping', phaseAt: now, short: { ...short, by: null } });
    // The time kept is never later than the one the owner agreed to. Too close to begin: too close, whatever the time
    // shown. One much earlier is his to agree to again, but only when a new press could still take it (three hours).
    const by = Math.min(b.by, short.shownBy);
    if (by - now < SHORT_BEGIN_MIN_H * HOUR_MS) return this.turnBack(s, { code: 'tight', ...(by === b.by && b.name ? { name: b.name } : {}) });
    if (b.by < short.shownBy - SHOWN_TOLERANCE_MS) {
      if (b.by - now < SHORT_OFFER_MIN_H * HOUR_MS) return this.turnBack(s, { code: 'tight', ...(b.name ? { name: b.name } : {}) });
      return this.turnBack(s, { code: 'time_changed', by: b.by, ...(b.name ? { name: b.name } : {}) });
    }
    // Saved before the hold, and never worked out again.
    const next = this.save({ ...this.withoutTurnedBack(s), phase: 'stopping', phaseAt: now, short: { ...short, by, ...(by === b.by && b.name ? { name: b.name } : {}) } });
    this.log(`Stop everything: a short break — everything stops now; start everything again by ${new Date(by).toISOString()}${next.short?.name ? ` (set by ${next.short.name})` : ''}`);
    return next;
  }

  /**
   * A short break that cannot begin: back to the ordinary wait it was chosen from, or (saved first) back to running, its
   * own pause resumed. It never falls into the ordinary wait by itself.
   */
  private turnBack(s: QuietState, why: { code: TurnBackCode; by?: number; name?: string }): QuietState {
    const now = Date.now();
    const fromWait = !!s.short?.fromWait;
    const turnedBack = { ...why, at: now, ...(fromWait ? { fromWait: true as const } : s.wasPaused ? { wasPaused: true as const } : {}) };
    const { short: _short, ...rest } = s;
    this.log(`Stop everything: the short break did not begin (${why.code}${why.name ? `: ${why.name}` : ''})${fromWait ? ` — back to waiting for ${sitesLabel()}` : s.wasPaused ? ' — the downloads stay paused, as they were' : ' — the downloads resume'}`);
    if (fromWait) return this.told(this.save({ ...rest, turnedBack }));
    delete rest.guardFirst;
    return this.told(this.save({ ...rest, phase: 'starting', phaseAt: now, cancelled: true, turnedBack }));
  }

  /** Says the turn-back on Telegram at once (in the background); returns the state as saved. */
  private told(s: QuietState): QuietState {
    this.tellIfTurnedBack(s);
    return s;
  }

  /**
   * A turned-back short break, said once on Telegram while its reason is kept: outside the chain (one at a time), marked
   * `told` in turn only once it went out. A send that failed is tried again at the next tick; Telegram off saves nothing.
   */
  private tellIfTurnedBack(s: QuietState): void {
    const tb = s.turnedBack;
    if (!tb || tb.told || this.telling || Date.now() - tb.at > TURNED_BACK_KEPT_MS) return;
    this.telling = true;
    void Promise.resolve()
      .then(() => this.tellNotStarted({ code: tb.code, ...(tb.by !== undefined ? { by: tb.by } : {}), ...(tb.name ? { name: tb.name } : {}), ...(tb.fromWait ? { fromWait: true } : {}), ...(tb.wasPaused ? { wasPaused: true } : {}) }))
      .catch(() => 'failed' as const)
      .then((r) =>
        r !== 'sent'
          ? undefined
          : this.serial(async () => {
              const cur = this.get();
              // The same turn-back, still kept (a start meanwhile dropped it: nothing to mark).
              if (cur.turnedBack?.at !== tb.at || cur.turnedBack.told) return;
              this.save({ ...cur, turnedBack: { ...cur.turnedBack, told: true } });
            }),
      )
      .catch(() => {})
      .finally(() => (this.telling = false));
  }

  /** After a turn-back to running: our pause is resumed at once (the next tick tries again when it cannot be yet). */
  private async afterTurnBack(s: QuietState): Promise<void> {
    if (s.phase === 'starting') await this.startAll(s);
  }

  /**
   * The newest due reminder of a short break, sent unless it was already: outside the chain (a background promise, one
   * at a time), and marked in turn only once it went out — a restart in between sends it twice, never loses it. A send
   * that failed is noted (`remindDueSince`) and tried again the next minute. A reminder starts, holds or lets go of nothing.
   */
  private remindIfDue(s: QuietState, starting: boolean): void {
    const short = s.short;
    if (typeof short?.by !== 'number' || this.reminding) return;
    const key = dueReminder(short.by, short.at, Date.now());
    if (!key || s.reminded?.includes(key)) return;
    this.reminding = true;
    const breakAt = short.at;
    void Promise.resolve()
      .then(() => this.remind(key, { by: short.by as number, ...(starting ? { starting: true } : {}) }))
      .catch(() => 'failed' as const)
      .then((r) =>
        this.serial(async () => {
          const cur = this.get();
          // The same break, still stopped (a start that finished meanwhile has nothing left to remind of).
          if (cur.short?.at !== breakAt || cur.phase === 'idle' || cur.phase === 'waiting') return;
          if (r === 'sent') {
            const next: QuietState = { ...cur, reminded: [...(cur.reminded ?? []), key] };
            delete next.remindDueSince;
            this.save(next);
            this.log(`Stop everything: the owner was reminded of the short break's time (${key})`);
          } else if (r === 'failed' && cur.remindDueSince === undefined) this.save({ ...cur, remindDueSince: Date.now() });
        }),
      )
      .catch(() => {})
      .finally(() => (this.reminding = false));
  }

  /** Engines held, Plex quit, library disks ejected. */
  private async stopAll(s: QuietState): Promise<void> {
    this.working = 'stopping';
    try {
      await limit(this.stack.hold(HOLD), this.limits.hold, 'stopping the engines');
      if (await this.plexRunning()) {
        s = this.save({ ...s, plexWasRunning: true }); // saved before it quits: a restart in the middle must still know
        await this.quitPlex();
      }
      const st = this.settings.get();
      // Which disk the library is on, asked while it is still mounted: "Start everything again" must find
      // that same disk at the library's path, not another one that came up under its name.
      if (st.libraryRoot && !s.libraryUuid && this.mounted(st.libraryRoot)) {
        const uuid = await this.uuidAt(mountOf(st.libraryRoot)).catch(() => null);
        if (uuid) s = this.save({ ...s, libraryUuid: uuid });
      }
      // The library disks (main, extra ones, a copy's target) are ejected: safe to unplug.
      const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root), this.state.get<{ target?: string }>('migrate')?.target].filter((x): x is string => !!x);
      const disks = (await limit(this.disks(), this.limits.disks, 'listing the disks').catch(() => [])).filter((d) => d.external && roots.some((r) => r === d.mountPoint || r.startsWith(`${d.mountPoint}/`)));
      const ejected: string[] = [];
      const notEjected: string[] = [];
      for (const d of disks) {
        await this.ejectDisk(d.mountPoint).then(
          () => ejected.push(d.mountPoint),
          () => notEjected.push(d.mountPoint),
        );
      }
      // A library disk that is still mounted was not ejected, whatever the reason (the disks could not be
      // listed, say): it is reported, never passed over as "safe to unplug".
      for (const r of roots) {
        const m = mountOf(r);
        if (r.startsWith('/Volumes/') && this.mounted(r) && !ejected.includes(m) && !notEjected.includes(m)) notEjected.push(m);
      }
      const done: QuietState = { ...s, phase: 'stopped', phaseAt: Date.now(), plexWasRunning: !!s.plexWasRunning, ejected, notEjected };
      delete done.error;
      this.save(done);
      const by = typeof s.short?.by === 'number' ? { by: s.short.by } : {};
      this.notify('quiet_stopped', { ...(notEjected.length ? { disks: notEjected.map((m) => m.replace('/Volumes/', '')).join(', ') } : ejected.length ? {} : { none: true }), ...by });
      this.log(`Stop everything: engines and Plex stopped; ${ejected.length ? `ejected ${ejected.join(', ')}` : 'no disk ejected'}${notEjected.length ? `; the Mac did not eject ${notEjected.join(', ')}` : ''} — safe to unplug${notEjected.length ? ' the ejected ones' : ''}`);
    } catch (err) {
      // Stopping the engines failed; Plex and the disks were not touched. Tried again at the next tick.
      this.save({ ...s, error: msg(err) });
      this.log(`Stop everything: the engines did not stop (${msg(err)}) — trying again in a minute`);
    } finally {
      this.working = null;
    }
  }

  /** Plex back, the hold let go (the engines start), then the downloads paused here resume. */
  private async startAll(s: QuietState): Promise<void> {
    this.working = 'starting';
    try {
      if (s.plexWasRunning && !s.plexStarted) {
        await this.startPlex();
        s = this.save({ ...s, plexStarted: true });
      }
      await limit(this.letGo(), this.limits.release, 'starting the engines').catch((err) => this.log(`Stop everything: ${msg(err)}`));
      // Not "running again" before the engines really answer: another hold, or a start that failed, keeps it
      // here (the card says which) and the next tick looks again.
      if (!(await this.ready())) return;
      if (!(await this.resumeOurPause(s))) return;
      // A short break that did not begin keeps its reason for the card a while (read again: its Telegram mark may have been
      // saved meanwhile); nothing else of a break stays.
      const turnedBack = this.get().turnedBack ?? s.turnedBack;
      this.save({ phase: 'idle', ...(turnedBack ? { turnedBack } : {}) });
      this.log('Stop everything: everything is running again');
      if (s.ejected) this.notify('quiet_started'); // after a real stop, not after a cancel
    } finally {
      this.working = null;
    }
  }

  /** Lets our hold go: with no other hold left the engines start (awaited; minutes). Not held: nothing. */
  private async letGo(): Promise<void> {
    if (!this.held()) return;
    await this.stack.release(HOLD).catch((err) => this.log(`Stop everything: the engines did not start (${msg(err)})`));
  }

  /** Resumes the downloads paused here. False: not possible yet (the engines do not answer). */
  private async resumeOurPause(s: QuietState): Promise<boolean> {
    const at = this.state.get<{ at?: string }>('downloads.paused')?.at;
    // Paused before "Stop everything", resumed meanwhile, or paused again by hand since: not ours to resume.
    if (s.wasPaused || !at || (s.pausedAt !== undefined && s.pausedAt !== at)) return true;
    if (!(await this.ready())) return false;
    return resumeDownloads(this.stack, this.state).then(
      () => true,
      () => false,
    );
  }

  /** The library disks (main and others) not mounted at their path right now. */
  private away(): string[] {
    const st = this.settings.get();
    return [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)].filter((r): r is string => !!r && !this.mounted(r));
  }

  /**
   * Library disks back as "<name> 1" are given their names back; answers those still seen under another
   * name. When the rename-back outlasts its limit, it does not guess: it looks once more what is mounted,
   * renaming nothing (a disk under another name is connected; "not connected, plug it in" would be untrue).
   * A look that does not answer in time sees nothing.
   */
  private async namesBack(): Promise<{ root: string; name: string }[]> {
    try {
      return await limit(this.restoreDiskNames(), this.renameLimit, 'giving the library disks their names back');
    } catch {
      return limit(this.lookForDisks(), this.lookLimit, 'looking for the library disks').catch(() => []);
    }
  }

  /** Cancel (while waiting, or between two tries to stop), or start everything again once the disks are back. */
  async resume(): Promise<void> {
    if (this.working === 'stopping') throw new Error('busy_stopping');
    if (this.working === 'starting') return;
    const was = this.get().phase;
    // A cancel overtakes a tick that is still checking, or that is about to try the stop again (see step):
    // it is not made to wait for a whole stop, and does not end up behind one.
    if (was === 'waiting' || was === 'stopping') this.cancelAsked = true;
    try {
      // Back from a cable swap as "<name> 1": the library disks are given their names back first (the engines'
      // own start, which would do it, does not run while they are held). This is done before the request takes
      // its turn: a second device's tap then shares the one try (StackManager runs one at a time) instead of
      // waiting behind the first tap for a try of its own, past the 20 seconds after which its answer is never
      // seen. Nothing is decided on it here: the checks below read the phase and the mounts again in turn.
      const willStart = was === 'stopped' || was === 'stopping' || (was === 'waiting' && this.held());
      const elsewhere = willStart && this.away().length ? await this.namesBack() : [];
      await this.serial(async () => {
        const s = this.get();
        if (s.phase === 'idle' || s.phase === 'starting') return;
        // Asked to cancel the wait, but the stop began first: that is no longer a cancel.
        if (was === 'waiting' && s.phase !== 'waiting') throw new Error('busy_stopping');
        if (s.phase === 'waiting' && !this.held()) {
          // Nothing was stopped yet; only the downloads are to be resumed. The new phase is saved first: a
          // restart right now must not find "waiting" again and stop everything after all. A short break turned back
          // to this wait goes with it: the cancel is the last word ("the stop goes on waiting" would be untrue).
          const { turnedBack, ...rest } = s;
          this.save({ ...rest, ...(turnedBack && !turnedBack.fromWait ? { turnedBack } : {}), phase: 'starting', phaseAt: Date.now(), cancelled: true });
          this.log('Stop everything: cancelled');
          return;
        }
        // Stopped, or a stop that did not finish: everything starts again, once the library disk is there —
        // the same disk, not another one that came up under its name (two disks named alike).
        // Every library disk: with one still away the engines would refuse to start anyway. Read now, after
        // the rename-back: a disk renamed meanwhile is at its path.
        const still = this.away();
        const gone = still.filter((r) => !elsewhere.some((e) => e.root === r));
        if (gone.length) throw new Error(`disk_not_connected: ${gone.map((r) => r.split('/')[2] ?? r).join(', ')}`);
        if (still.length) throw new Error(`disk_other_name: ${elsewhere.filter((e) => still.includes(e.root)).map((e) => e.name).join(', ')}`);
        const root = this.settings.get().libraryRoot;
        if (root && s.libraryUuid) {
          const now = await this.uuidAt(mountOf(root)).catch(() => null);
          if (now && now !== s.libraryUuid) throw new Error('wrong_disk');
        }
        // (A stop cut off by an older version had quit Plex without noting it.)
        const next: QuietState = { ...s, phase: 'starting', phaseAt: Date.now(), ...(s.phase === 'waiting' && s.plexWasRunning === undefined ? { plexWasRunning: true } : {}) };
        delete next.error;
        this.save(next);
        this.log(s.phase === 'stopped' ? 'Stop everything: disks back — starting everything again' : 'Stop everything: cancelled — starting everything again');
      });
    } finally {
      this.cancelAsked = false;
    }
    void this.tick().catch(() => {});
  }
}
