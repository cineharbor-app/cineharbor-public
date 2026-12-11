/**
 * Viewing mode, part 2: while somebody watches, Plex's own background work that reads the library is
 * stopped, so the film being watched gets the disk to itself. That is the heavy media work (preview
 * thumbnails, intro and credits detection, analysis), and in Plex's nightly hours its nightly library tasks.
 *
 * Nothing is saved and nothing is put back: no Plex setting is written (that belongs to the library copy,
 * plex/quiet.ts, which this never reads or writes). Work stopped here is done again by Plex in its nightly
 * window. Scans are never stopped: CineHarbor's, Sonarr's, Plex's and the owner's all look the same in Plex,
 * and a scan is what makes a new episode appear. Plex's database backup and housekeeping are never touched.
 */
import type { PlexClient } from '../plex/plex.ts';
import { inNightHours, NIGHT_TASKS } from '../plex/quiet.ts';

type Plex = Pick<PlexClient, 'activities' | 'cancelActivity' | 'stopButlerTask' | 'prefs'>;

/** Memory only: lost at a restart, which only means the next pass comes at once. */
export type PlexWorkMemory = {
  /** The viewing these times are for (its `since`): a new viewing looks at once. */
  viewing: number | null;
  lastCancel: number;
  lastNight: number;
  saidFail: boolean;
  /**
   * The nightly tasks already said in this viewing: Plex should answer 404 for a task that is not running,
   * but one that answers 200 every time must not fill the log every two minutes.
   */
  saidTasks: Set<string>;
  /** Plex's nightly hours, read once per Core start; null = not known (every hour counts). */
  hours?: { start: number | null; end: number | null };
  /** For the system log: what was stopped during viewings since CineHarbor started. */
  stopped: { jobs: number; tasks: number };
};

export const newPlexWorkMemory = (): PlexWorkMemory => ({ viewing: null, lastCancel: 0, lastNight: 0, saidFail: false, saidTasks: new Set(), stopped: { jobs: 0, tasks: 0 } });

const CANCEL_EVERY = 60_000;
const NIGHT_EVERY = 2 * 60_000;
/** Plex's kinds of heavy media work. Not the copy's wider pattern: that also matches the butler run and analysis of new files' basics. */
const MEDIA_WORK = 'media.generate.';

const hourOf = (v: string | undefined) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isInteger(n) ? n : null;
};

/**
 * One pass, while viewing mode is on. `viewingSince` is the viewing's start; `hour` the Mac's local hour.
 * A failed answer from Plex stops nothing and is never read as "nothing running".
 */
export async function stopPlexWork(plex: Plex, now: number, mem: PlexWorkMemory, log: (m: string) => void, viewingSince: number, hour = new Date(now).getHours()): Promise<{ jobs: string[]; tasks: string[] }> {
  if (mem.viewing !== viewingSince) {
    mem.viewing = viewingSince;
    mem.lastCancel = 0;
    mem.lastNight = 0;
    mem.saidFail = false;
    mem.saidTasks.clear();
  }
  const jobs: string[] = [];
  const tasks: string[] = [];
  if (now - mem.lastCancel >= CANCEL_EVERY) {
    mem.lastCancel = now;
    const acts = await plex.activities().catch(() => null);
    if (!acts) {
      if (!mem.saidFail) log('Viewing: Plex did not answer; its background work could not be checked');
      mem.saidFail = true;
    } else {
      for (const a of acts.filter((x) => x.cancellable && x.type.startsWith(MEDIA_WORK))) {
        // Gone already (404) or not cancellable after all (400): nothing to do.
        if (await plex.cancelActivity(a.uuid).then(() => true, () => false)) jobs.push(a.type);
      }
    }
  }
  if (!mem.hours) {
    const prefs = await plex.prefs().catch(() => null);
    if (prefs) mem.hours = { start: hourOf(prefs.ButlerStartHour), end: hourOf(prefs.ButlerEndHour) };
  }
  if (inNightHours(hour, mem.hours?.start, mem.hours?.end) && now - mem.lastNight >= NIGHT_EVERY) {
    mem.lastNight = now;
    // By name only: never every task at once (that would also cut off Plex's database backup). A 404 means it was not running.
    const done = await Promise.all(NIGHT_TASKS.map((t) => plex.stopButlerTask(t).then(() => t, () => null)));
    tasks.push(...done.filter((t): t is string => !!t));
  }
  const newTasks = tasks.filter((t) => !mem.saidTasks.has(t));
  for (const t of newTasks) mem.saidTasks.add(t);
  mem.stopped.jobs += jobs.length;
  mem.stopped.tasks += newTasks.length;
  if (jobs.length || newTasks.length) log(`Viewing: stopped Plex's background work — ${[...jobs, ...newTasks].join(', ')}`);
  return { jobs, tasks };
}
