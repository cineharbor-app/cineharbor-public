/**
 * Viewing mode, part 1: while somebody watches, qBittorrent's downloads and seeding are slowed — all
 * together, never one torrent stopped or paused, so the private site's seeding time keeps counting (no hit and run).
 *
 * It uses qBittorrent's alternative ("slow") speed limits: viewing mode writes only those two values and the
 * switch between the normal and the slow ones. The normal upload and download limits belong to the library copy's caps
 * (system/movecap.ts), which write only those values: neither can undo the other. While the slow ones are in
 * force the normal limit is ignored, so the slow values are never looser than the normal ones, nor than the
 * copy's cap while it copies: the copy's protection still holds.
 *
 * `viewing.slow` is written before the first change to qBittorrent and removed only after qBittorrent was
 * read back in its normal mode: a restart at any moment leaves a record that says "may be slow", and the
 * next round puts it right.
 */
import { sites } from '../sites/index.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { QbitClient } from '../engines/qbittorrent.ts';
import type { ViewingSettings } from '../settings.ts';
import { MOVE_DOWNLOAD_CAP, MOVE_UPLOAD_CAP } from './movecap.ts';
import type { ViewingState } from './viewing.ts';

const KEY = 'viewing.slow';
/** A version is judged by the updater at 90 s and may be rolled back: one that switched the slow mode on would leave it on with no code that knows it. */
export const NO_SLOW_BEFORE_S = 100;

/** `viewing.slow` — present while qBittorrent may be in its slow mode because of CineHarbor. */
export type SlowRecord = {
  at: number;
  /** The slow values before CineHarbor first wrote them (put back at the end); null = not known (a slow mode taken back, below). */
  prevUp: number | null;
  prevDl: number | null;
  /** What was last written (for the screen and State now only). */
  wroteUp?: number;
  wroteDl?: number;
};

type Qbit = Pick<QbitClient, 'preferences' | 'setPreferences' | 'speedLimitsMode' | 'setSpeedLimitsMode'>;
type Store = Pick<StateStore, 'get' | 'set'>;

export type SlowDeps = {
  state: Store;
  /** Read again after every wait: a change in Settings during a slow call counts. */
  settings: () => ViewingSettings;
  engines: () => Promise<{ phase: string; enginesUp?: boolean }>;
  uptimeS: number;
  now: number;
  log: (m: string) => void;
  /** What was already said since Core started (warnings that would repeat every 30 s). */
  said: Set<string>;
};

export type SlowResult = 'normal' | 'standing_aside' | 'waiting_engines' | 'slowed' | 'restored' | 'failed';

/** The four limits every decision here is made from. */
const LIMITS = ['up_limit', 'dl_limit', 'alt_up_limit', 'alt_dl_limit'] as const;

/** 0 = no limit, for qBittorrent and in Settings ("don't slow"). */
const both = (a: number, b: number) => (a === 0 ? b : b === 0 ? a : Math.min(a, b));
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
export const speedText = (n: number) => (n === 0 ? 'no limit' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} KB/s`);

/** Slow mode wanted now: someone watches, the mode is switched on, "Stop everything" is not under way, and there is something to slow. Asks nothing. */
export function slowWanted(state: Pick<StateStore, 'get'>, s: ViewingSettings): boolean {
  const quiet = state.get<{ phase?: string }>('quiet.all')?.phase;
  // While Stop everything waits for the private site torrents to meet their minimum, seeding is not slowed: the
  // owner asked to finish and stop. With both speeds at "don't slow" there is nothing to do.
  return !!state.get<ViewingState>('viewing.state')?.on && s.enabled && (!quiet || quiet === 'idle') && (s.up > 0 || s.down > 0);
}

/** How long download speeds take to recover after the slow mode ends (qBittorrent's speeds are smoothed, and slowed torrents let more start). */
export const SLOW_SETTLES_MS = 5 * 60_000;

/**
 * Downloads are, or may be, slowed for a viewing, or were until a few minutes ago: their speeds say nothing
 * about whether they are stuck. True while `viewing.slow` exists, while a viewing is on, and for 5 minutes
 * after it ended. An end "in the future" (the clock set back) counts only within the same 5 minutes.
 */
export function slowedLately(state: Pick<StateStore, 'get'>, now = Date.now()): boolean {
  if (state.get(KEY)) return true;
  const v = state.get<Pick<ViewingState, 'on' | 'endedAt'>>('viewing.state');
  if (v?.on) return true;
  return typeof v?.endedAt === 'number' && Math.abs(now - v.endedAt) < SLOW_SETTLES_MS;
}

/**
 * The slow values: the Settings speeds, never looser than the normal limits in force, nor than the copy's cap
 * while it copies. While an installed private site protects its account (the site's ratio guard), seeding is not
 * slowed (upload is what keeps the account's download rights); downloads still are.
 */
function slowValues(state: Pick<StateStore, 'get'>, s: ViewingSettings, prefs: Record<string, unknown>) {
  const copying = state.get<{ phase?: string }>('migrate')?.phase === 'copying';
  const copyCap = copying ? MOVE_UPLOAD_CAP : 0;
  // The copy's download cap too (movecap.ts): the slow download value is never looser than it while it copies.
  const copyDown = copying ? MOVE_DOWNLOAD_CAP : 0;
  const up = sites().some((site) => site.protectingUpload?.(state)) ? 0 : s.up;
  return { up: both(both(up, num(prefs.up_limit)), copyCap), dl: both(both(s.down, num(prefs.dl_limit)), copyDown) };
}

function sayOnce(d: SlowDeps, key: string, message: string) {
  if (d.said.has(key)) return;
  d.said.add(key);
  d.log(message);
}

/** One round of the slow step. Never throws: a failed or odd answer from qBittorrent changes nothing, and the next round tries again. */
export async function syncSlowMode(q: Qbit, d: SlowDeps): Promise<SlowResult> {
  const record = () => d.state.get<SlowRecord>(KEY);
  const want = () => slowWanted(d.state, d.settings());
  // Nothing to do and nothing to put back: qBittorrent (and Docker) are not asked at all.
  if (!record() && !want()) return 'normal';
  if (!record() && d.uptimeS < NO_SLOW_BEFORE_S) return 'standing_aside';
  const at = record()?.at;
  try {
    // Like the copy's cap: only with the engines up (also after a start that failed with qBittorrent running).
    const st = await d.engines();
    if (st.phase !== 'ready' && !st.enginesUp) return 'waiting_engines';
    const prefs = await q.preferences();
    // An answer without the four limits tells nothing (rule 6): a missing one would read as 0, "no limit".
    const odd = LIMITS.find((k) => typeof prefs?.[k] !== 'number' || !Number.isFinite(prefs[k]));
    if (odd) throw new Error(`preferences: no number for ${odd}`);
    // Already slow: the slow values are written before the mode is read. They are harmless in either mode,
    // and so the copy's cap holds whenever the call the copy's own round needs gets through, even when the
    // mode read does not answer.
    let written = prefs;
    if (record() && want() && prefs.scheduler_enabled !== true) written = await writeSlowValues(q, d, slowValues(d.state, d.settings(), prefs), prefs);
    const mode = await q.speedLimitsMode();
    // Read again after the waits (rule 3): the viewing may have ended, Settings changed, a copy started.
    const rec = record();
    const wanted = want();
    if (!rec) {
      if (!wanted || d.uptimeS < NO_SLOW_BEFORE_S) return 'normal';
      // A speed scheduler owns the mode; a slow mode that is not CineHarbor's is never taken over.
      if (prefs.scheduler_enabled === true) {
        sayOnce(d, 'scheduler', "Viewing: qBittorrent's speed scheduler is on — speeds left to it");
        return 'standing_aside';
      }
      const v = slowValues(d.state, d.settings(), prefs);
      if (mode === 1) {
        if (num(prefs.alt_up_limit) !== v.up || num(prefs.alt_dl_limit) !== v.dl) {
          sayOnce(d, 'foreign', "Viewing: qBittorrent's slow mode was already on and not CineHarbor's — left alone");
          return 'standing_aside';
        }
        // CineHarbor's own values, with no record (a database restored from a backup): taken back, and at
        // the end switched off; the values from before it are not known, so they are left as they are.
        d.state.set(KEY, { at: d.now, prevUp: null, prevDl: null, wroteUp: v.up, wroteDl: v.dl } satisfies SlowRecord);
        return 'slowed';
      }
      // Saved before the first write, from a reading with the normal mode in force: the owner's values.
      d.state.set(KEY, { at: d.now, prevUp: num(prefs.alt_up_limit), prevDl: num(prefs.alt_dl_limit) } satisfies SlowRecord);
      return await slowDown(q, d, v, prefs, 0);
    }
    if (prefs.scheduler_enabled === true) return await handToScheduler(q, d, rec);
    if (wanted) return await slowDown(q, d, slowValues(d.state, d.settings(), prefs), written, mode);
    return await putBack(q, d, rec, prefs);
  } catch (err) {
    // Said once per viewing (the put-back by the record's time, the slow-down by the viewing's start, also
    // before a record exists): every 30 s would fill the log.
    const why = err instanceof Error ? err.message : String(err);
    const viewing = d.state.get<ViewingState>('viewing.state')?.since ?? at ?? 'new';
    if (at !== undefined && !want()) sayOnce(d, `restore:${at}`, `Viewing: could not put qBittorrent's speeds back (${why.slice(0, 160)}) — tried again every 30 s`);
    else sayOnce(d, `slow:${viewing}`, `Viewing: could not slow qBittorrent (${why.slice(0, 160)}) — tried again every 30 s`);
    return 'failed';
  }
}

/** Writes the two slow values when they differ from those read, and notes them in the record. Returns the preferences as they now are. */
async function writeSlowValues(q: Qbit, d: SlowDeps, v: { up: number; dl: number }, prefs: Record<string, unknown>) {
  if (num(prefs.alt_up_limit) === v.up && num(prefs.alt_dl_limit) === v.dl) return prefs;
  await q.setPreferences({ alt_up_limit: v.up, alt_dl_limit: v.dl });
  const rec = d.state.get<SlowRecord>(KEY);
  if (rec) d.state.set(KEY, { ...rec, wroteUp: v.up, wroteDl: v.dl } satisfies SlowRecord);
  return { ...prefs, alt_up_limit: v.up, alt_dl_limit: v.dl };
}

/** On the way in, the values before the mode: a fresh qBittorrent's slow values are 10 KiB/s. Every round re-asserts them. */
async function slowDown(q: Qbit, d: SlowDeps, v: { up: number; dl: number }, prefs: Record<string, unknown>, mode: 0 | 1): Promise<SlowResult> {
  await writeSlowValues(q, d, v, prefs);
  const rec = d.state.get<SlowRecord>(KEY);
  if (!rec) return 'failed';
  d.state.set(KEY, { ...rec, wroteUp: v.up, wroteDl: v.dl } satisfies SlowRecord);
  // The viewing may have ended during the write: the record stays, and the next round puts things back.
  if (mode === 0 && slowWanted(d.state, d.settings())) {
    await q.setSpeedLimitsMode(1);
    // Said by the round that switched it on, also when the first try failed.
    d.log(`Viewing: downloads slowed to ${speedText(v.dl)} and seeding to ${speedText(v.up)} (qBittorrent's alternative speed limits) until the viewing ends`);
  }
  return 'slowed';
}

/** On the way out, the mode first (the normal speeds are back at once even if the next write fails), read back, then the old values, then the record. */
async function putBack(q: Qbit, d: SlowDeps, rec: SlowRecord, prefs: Record<string, unknown>): Promise<SlowResult> {
  await q.setSpeedLimitsMode(0);
  if ((await q.speedLimitsMode()) !== 0) throw new Error('qBittorrent still in its slow mode');
  // Always a setPreferences, even with the old values unknown (a slow mode taken back): qBittorrent saves a
  // mode switch to its file only 5 s later, but saves everything at once on this call — a hard stop right
  // after must not bring the slow mode back with no record left to put it right.
  await restoreValues(q, rec, prefs);
  // A new viewing that began meanwhile keeps the record (and the owner's values in it).
  if (slowWanted(d.state, d.settings()) || d.state.get<SlowRecord>(KEY)?.at !== rec.at) return 'slowed';
  d.state.set(KEY, null);
  d.log("Viewing over: qBittorrent back to its normal speeds");
  return 'restored';
}

/** The scheduler was turned on meanwhile: the mode is its own now; only CineHarbor's values are put back. */
async function handToScheduler(q: Qbit, d: SlowDeps, rec: SlowRecord): Promise<SlowResult> {
  await restoreValues(q, rec);
  if (d.state.get<SlowRecord>(KEY)?.at !== rec.at) return 'standing_aside';
  d.state.set(KEY, null);
  d.log("Viewing: qBittorrent's speed scheduler was turned on — its slow values put back and the speeds left to it");
  return 'standing_aside';
}

/** The owner's slow values back; an unknown one is left as read in `known` (when given), or not written. */
async function restoreValues(q: Qbit, rec: SlowRecord, known?: Record<string, unknown>) {
  const back: Record<string, number> = {};
  if (rec.prevUp !== null) back.alt_up_limit = rec.prevUp;
  else if (known) back.alt_up_limit = num(known.alt_up_limit);
  if (rec.prevDl !== null) back.alt_dl_limit = rec.prevDl;
  else if (known) back.alt_dl_limit = num(known.alt_dl_limit);
  if (Object.keys(back).length) await q.setPreferences(back);
}
