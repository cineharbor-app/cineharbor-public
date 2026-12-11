import path from 'node:path';
import { downloadsDir } from '../stack/layout.ts';
import { diskOfContainerPath } from '../notify/imports.ts';

// What the seeding guard's neighbours ask that names no private site's rule: whether
// a seeding torrent may be started now, whether a torrent has nothing left to download, qBittorrent's "no limit", and when
// a finished download may be removed. They were part of a private site's seeding guard and of its removal of seeded
// downloads nobody needs (whose old paths still pass them on); moved here word for word.

/** qBittorrent's "no limit" for a torrent's own share limit (-2 would be "use the global one"). */
export const NO_LIMIT = -1;

/** qBittorrent's states of a torrent with nothing left to download (not one being checked). */
const UP = /^(uploading|stalledUP|forcedUP|queuedUP|stoppedUP|pausedUP)$/;

/**
 * Nothing left to download: complete, or every file switched off ("do not download": a private site's pack with nothing to take,
 * seriespacks.ts). qBittorrent lists the latter with nothing wanted (`size` 0) and a progress of 0, in an upload state:
 * read by its progress alone it would never be done, and the guard would seed it for ever. Its sizes known (a torrent
 * still fetching its file list shows 0 for both).
 */
export const downloadDone = (t: { progress: number; state: string; size?: number; total_size?: number }) =>
  t.progress >= 1 || (Number(t.size) === 0 && Number(t.total_size) > 0 && UP.test(t.state));

/**
 * Why no seeding torrent may be started now, or null: what stops the engines themselves - Stop everything once its
 * stop has begun, the library switch, a disk that is away (an engines hold is asked of the stack beside it). A pause
 * of downloads holds no seeding start: seeding goes on through a pause (the library copy pauses downloads for days),
 * and a complete torrent started downloads nothing. Nor does Stop everything while it still waits: it counts a start
 * owed among what is owed, and waits for it to be made.
 */
export function seedStartHeld(state: { get<T>(key: string): T | null }): string | null {
  const quiet = state.get<{ phase?: string }>('quiet.all')?.phase ?? 'idle';
  if (quiet === 'stopping' || quiet === 'stopped') return 'stop_everything';
  const mig = state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
  if (mig?.phase === 'switching' || mig?.engineHold || mig?.plexStopped) return 'switch';
  if (state.get('disks.disconnected')) return 'disconnected';
  return null;
}

/**
 * Its files lie inside its disk's downloads folder (Main's `/data/.downloads`, another disk's `.disk-downloads`), never
 * the folder itself and never a library folder: only then may the engine delete them. A path not given: not known.
 */
export function inDownloadsFolder(t: { content_path?: string; save_path?: string }): boolean {
  const c = t.content_path;
  if (typeof c !== 'string' || !c.startsWith('/') || c.split('/').includes('..')) return false;
  const disk = diskOfContainerPath(c);
  if (!disk) return false;
  const dir = downloadsDir(disk);
  const n = path.posix.normalize(c).replace(/\/+$/, '');
  if (!n.startsWith(`${dir}/`)) return false;
  const s = t.save_path ? path.posix.normalize(t.save_path).replace(/\/+$/, '') : dir;
  return s === dir || s.startsWith(`${dir}/`);
}

/**
 * Why nothing may be removed now, or null: downloads paused, the engines held, Stop everything on, a library move or a
 * move of titles between disks running, a disk disconnected on purpose. During a move the engines' word on which files
 * they have is in flux; while a disk is away it may be stale.
 */
export function removalQuiet(state: { get<T>(key: string): T | null }, holds: string[], paused: boolean): string | null {
  if (paused || state.get<{ at?: string }>('downloads.paused')?.at) return 'downloads are paused';
  if (holds.length) return 'the engines are held';
  const quiet = state.get<{ phase?: string }>('quiet.all')?.phase;
  if (quiet && quiet !== 'idle') return 'Stop everything is on';
  const mig = state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
  if (['copying', 'copied', 'switching'].includes(mig?.phase ?? '') || mig?.engineHold || mig?.plexStopped) return 'a library move runs';
  if ((state.get<{ finishedAt?: number }[]>('disks.moves') ?? []).some((m) => !m.finishedAt)) return 'a move runs';
  const all = state.get<{ stage?: string; endedAt?: number }>('disks.moveAll');
  if (all && all.stage !== 'done' && !all.endedAt) return 'a move runs';
  if (state.get('disks.disconnected')) return 'a disk is disconnected';
  return null;
}

export const shortHash = (h: string) => h.slice(0, 8).toLowerCase();

/**
 * The stored removals of seeded downloads nobody needs (a private site's, removed by the stalled cleaner through its
 * site's duty, `duty().notNeeded`): saved before the engine is asked, and the last 50 ends. Moved here word for word from
 * the site's file (step 13 of the split), which passes them on. Its record's `why` is the cleaner's fixed word; the one
 * for "not the site's" is the installed site's own (`names().notNeededWhy`).
 */
export const NOT_NEEDED_KEY = 'seed.notNeeded';
/** A removal saved and not seen done for this long is given up (rule 7); State now marks one an hour older. */
export const NOT_NEEDED_GIVE_UP_MS = 24 * 3_600_000;
