/**
 * While the library is being copied to another disk, Plex's background media work (preview thumbnails,
 * intro/credits detection, chapter images, loudness analysis) reads every new file from the same disk and
 * slows the copy right down. It is switched off for the length of the move, the work already running is
 * stopped, and the previous settings are put back when the move is over (they are remembered, so an app
 * restart in between changes nothing).
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { PlexClient } from './plex.ts';

const KEY = 'plex.quiet';
export const QUIET_PREFS = ['GenerateBIFBehavior', 'GenerateIntroMarkerBehavior', 'GenerateCreditsMarkerBehavior', 'GenerateChapterThumbBehavior', 'LoudnessAnalysisBehavior', 'GenerateVADBehavior'];
const MEDIA_WORK = /generate|analy|thumb|bif|marker|intro|credit|loudness|chapter|fingerprint|butler/i;

/** `pending`: saved, but Plex has not confirmed the change yet (it is sent again next round). */
type Quiet = { at: number; prev: Record<string, string>; pending?: boolean };
type Plex = Pick<PlexClient, 'prefs' | 'setPrefs' | 'activities' | 'cancelActivity' | 'stopButlerTask'>;

/** One round: quiet while `busy`, back to the previous settings once not. Returns what it did. */
export async function syncPlexQuiet(plex: Plex, state: StateStore, busy: boolean, log: (m: string) => void): Promise<'quieted' | 'restored' | 'stopped_work' | null> {
  const q = state.get<Quiet>(KEY);
  if (busy) {
    if (!q || q.pending) {
      // The owner's values are saved before Plex is asked, and never read again once saved: a change Plex
      // made but answered too late would otherwise be read next round as the owner's ('never' everywhere),
      // and the end of the move would give nothing back.
      let prev = q?.prev;
      if (!prev) {
        const prefs = await plex.prefs();
        prev = Object.fromEntries(QUIET_PREFS.filter((k) => k in prefs && prefs[k] !== 'never').map((k) => [k, prefs[k]]));
        state.set(KEY, { at: Date.now(), prev, pending: true });
      }
      await plex.setPrefs(Object.fromEntries(Object.keys(prev).map((k) => [k, 'never'])));
      state.set(KEY, { at: q?.at ?? Date.now(), prev });
      // What may be running right now is stopped by name: only the tasks that read the library, never all of
      // Plex's scheduled tasks at once (that would also cut off its database backup).
      await Promise.all(NIGHT_TASKS.map((t) => plex.stopButlerTask(t).catch(() => {})));
      log(`Library move: Plex's background media work (thumbnails, intro/credits detection, analysis) paused until the move ends (${Object.keys(prev).join(', ') || 'already off'})`);
    }
    // Work already queued (e.g. from new imports) is stopped every round.
    const work = (await plex.activities().catch(() => [])).filter((a) => a.cancellable && MEDIA_WORK.test(`${a.type} ${a.title}`));
    for (const a of work) await plex.cancelActivity(a.uuid).catch(() => {});
    return q && !q.pending ? (work.length ? 'stopped_work' : null) : 'quieted';
  }
  if (!q) return null;
  // Marked first: Plex may make this change and answer too late, or CineHarbor may restart meanwhile. A
  // move that begins right then must set them to "never" again, not trust a record that says they are.
  state.set(KEY, { ...q, pending: true });
  await plex.setPrefs(q.prev);
  state.set(KEY, null);
  log(`Library move over: Plex's background media work is back to its settings`);
  return 'restored';
}

/**
 * Plex's nightly tasks. Every night, in the hours set in Plex (02:00 to 05:00 unless changed), Plex goes
 * over the library; its "extensive media analysis" reads whole files, at the disk's full speed. A library
 * copy running at that time was left with almost nothing, for hours, night after night (the settings
 * above do not cover these tasks). While a move is on, the nightly tasks that read the library are
 * switched off (remembered, put back after), and during those hours whichever of them runs is stopped.
 * Plex's own housekeeping (its database backup, its clean-ups) is not touched.
 */
const NIGHT_KEY = 'plex.quietNight';
/** The on/off switches of the nightly tasks that read the library disk. */
export const NIGHT_PREFS = ['ButlerTaskDeepMediaAnalysis', 'ButlerTaskUpgradeMediaAnalysis', 'ButlerTaskRefreshLibraries', 'ButlerTaskRefreshLocalMedia'];
/** Their names (Plex's own) for "stop it now", with the media work that the settings above already keep from starting. */
export const NIGHT_TASKS = [
  'DeepMediaAnalysis',
  'UpgradeMediaAnalysis',
  'RefreshLibraries',
  'RefreshLocalMedia',
  'LoudnessAnalysis',
  'GenerateChapterThumbs',
  'GenerateMediaIndexFiles',
  'ButlerTaskGenerateIntroMarkers',
  'ButlerTaskGenerateCreditsMarkers',
  'ButlerTaskGenerateVoiceActivity',
  'ButlerTaskGenerateAdMarkers',
  'MusicAnalysis',
];
/** A switch that is on, as Plex writes it, and how the same spelling says "off". */
const OFF_FOR: Record<string, string> = { true: 'false', '1': '0' };

/** A warning that would repeat every round is written once (until CineHarbor restarts). */
const said = new Set<string>();
function sayOnce(log: (m: string) => void, message: string) {
  if (said.has(message)) return;
  said.add(message);
  log(message);
}

/** `start`/`end`: Plex's nightly hours when the tasks were switched off; `pending`: saved, but Plex has not confirmed the last change (switching off, or back on). */
type Night = { at: number; prev: Record<string, string>; start?: number; end?: number; pending?: boolean };
type NightPlex = Pick<PlexClient, 'prefs' | 'setPrefs' | 'stopButlerTask'>;

/** Inside Plex's nightly hours, or up to two hours after them (a task that began late runs on). Not known: every hour counts. */
export function inNightHours(hour: number, start?: number | null, end?: number | null): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start === end) return true;
  const length = (((end as number) - (start as number) + 24) % 24) + 2;
  return (hour - (start as number) + 24) % 24 < length;
}

/** One round for the nightly tasks: off while `busy`, back as they were once not. Returns what it did. */
export async function syncPlexNight(plex: NightPlex, state: StateStore, busy: boolean, log: (m: string) => void, now = new Date()): Promise<'quieted' | 'restored' | 'stopped' | null> {
  const saved = state.get<Night>(NIGHT_KEY);
  if (!busy) {
    if (!saved) return null;
    // Marked first: Plex may apply this and answer too late, or CineHarbor may restart meanwhile. A move
    // that begins right then must switch the tasks off again, not trust a record that says they are off.
    state.set(NIGHT_KEY, { ...saved, pending: true });
    await plex.setPrefs(saved.prev);
    // Read back (only to check, never to learn the owner's values): a switch Plex left off would stay off
    // for good. The record is kept then, and the next round asks again.
    const back = await plex.prefs();
    const stillOff = Object.keys(saved.prev).filter((k) => k in back && !Object.hasOwn(OFF_FOR, back[k]));
    if (stillOff.length) {
      sayOnce(log, `Library move over, but Plex did not switch its nightly tasks back on (${stillOff.join(', ')}): asked again every round`);
      throw new Error('plex_nightly_tasks_not_back');
    }
    state.set(NIGHT_KEY, null);
    said.clear(); // a new problem after this one is said again
    log(`Library move over: Plex's nightly tasks are back to their settings`);
    return 'restored';
  }
  let did: 'quieted' | 'stopped' | null = null;
  let failed: unknown;
  if (!saved || saved.pending) {
    try {
      // The owner's values are saved before Plex is asked, and never read again once saved: a change that
      // Plex made but answered too late would be read next round as the owner's own ("off" everywhere),
      // and the end of the move would switch nothing back on.
      let n = saved;
      if (!n) {
        const prefs = await plex.prefs();
        const hour = (k: string) => (/^\d+$/.test(prefs[k] ?? '') ? Number(prefs[k]) : undefined);
        // Kept exactly as Plex wrote them, so that the end of the move sends back what was there.
        n = { at: Date.now(), prev: Object.fromEntries(NIGHT_PREFS.filter((k) => Object.hasOwn(OFF_FOR, prefs[k] ?? '')).map((k) => [k, prefs[k]])), start: hour('ButlerStartHour'), end: hour('ButlerEndHour'), pending: true };
        state.set(NIGHT_KEY, n);
      }
      await plex.setPrefs(Object.fromEntries(Object.entries(n.prev).map(([k, v]) => [k, OFF_FOR[v] ?? 'false'])));
      state.set(NIGHT_KEY, { ...n, pending: undefined });
      // Read back for the log only: did Plex take it? (What was saved above stays as it is.)
      const after = await plex.prefs().catch(() => null);
      const stillOn = after ? Object.keys(n.prev).filter((k) => Object.hasOwn(OFF_FOR, after[k] ?? '')) : [];
      if (stillOn.length) log(`Library move: Plex did not switch off ${stillOn.join(', ')}; during its nightly hours these tasks are stopped by name every round instead`);
      else log(`Library move: Plex's nightly tasks that read the library (media analysis, library refresh) are off until the move ends (${Object.keys(n.prev).join(', ') || 'already off'})`);
      did = 'quieted';
    } catch (err) {
      failed = err; // the task running now is still stopped below; the settings are tried again next round
    }
  }
  // A task that began before its switch went off, or one with no switch here, is stopped while it may run.
  const hours = state.get<Night>(NIGHT_KEY);
  if (inNightHours(now.getHours(), hours?.start, hours?.end)) {
    await Promise.all(NIGHT_TASKS.map((t) => plex.stopButlerTask(t).catch(() => {})));
    did ??= 'stopped';
  }
  if (failed) throw failed;
  return did;
}
