/**
 * While the library is copied to another disk, seeding reads small pieces from all over the old (spinning)
 * disk and its head keeps jumping between them and the copy: 2.4 MB/s of uploads cut a 60 MB/s copy to
 * 6 MB/s. The upload rate is capped for the length of the copy (seeding time still counts on the private site, so
 * no hit-and-run), and qBittorrent's previous limit comes back afterwards (remembered across restarts).
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { QbitClient } from '../engines/qbittorrent.ts';

const KEY = 'migrate.uploadCap';
export const MOVE_UPLOAD_CAP = 500 * 1024;

type Qbit = Pick<QbitClient, 'preferences' | 'setPreferences'>;

export async function syncUploadCap(q: Qbit, state: StateStore, busy: boolean, log: (m: string) => void): Promise<'capped' | 'restored' | null> {
  const saved = state.get<{ prev: number }>(KEY);
  if (busy) {
    const prefs = await q.preferences();
    const now = Number(prefs.up_limit ?? 0);
    if (saved && now === MOVE_UPLOAD_CAP) return null;
    if (!saved) state.set(KEY, { prev: now });
    await q.setPreferences({ up_limit: MOVE_UPLOAD_CAP });
    if (!saved) log(`Library copy: uploads capped at ${MOVE_UPLOAD_CAP / 1024} KB/s until it ends (seeding keeps the old disk too busy)`);
    return 'capped';
  }
  if (!saved) return null;
  await q.setPreferences({ up_limit: saved.prev });
  state.set(KEY, null);
  log('Library copy over: upload limit back to what it was');
  return 'restored';
}

/**
 * Downloads, while the copy runs: torrents write to the library disk the copy reads from (Nov 24, 07-09 UTC: the copy
 * fell from about 260 GB an hour to 7-36 while downloads came in, and the disk's read wait went from 1.3 ms to 27).
 * The download rate is capped for the length of the copy too, never looser than the owner's own limit, and his limit
 * comes back afterwards. Only qBittorrent's normal download limit is written (the upload cap above owns the upload
 * one, viewing mode the slow ones), and the owner's value is saved before the first write, so a restart in between
 * still puts it back. An answer with no download limit in it tells nothing: nothing is saved or written.
 */
const DOWN_KEY = 'migrate.downloadCap';
export const MOVE_DOWNLOAD_CAP = 4 * 1024 * 1024;
export type DownloadCapRecord = { prev: number; at: number };

/** 0 is "no limit" for qBittorrent: the lower of two limits, either of which may be none. */
export const lowerLimit = (a: number, b: number) => (a === 0 ? b : b === 0 ? a : Math.min(a, b));

export async function syncDownloadCap(q: Qbit, state: Pick<StateStore, 'get' | 'set'>, busy: boolean, log: (m: string) => void): Promise<'capped' | 'restored' | null> {
  const saved = state.get<DownloadCapRecord>(DOWN_KEY);
  if (busy) {
    const prefs = await q.preferences();
    const now = prefs?.dl_limit;
    if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) throw new Error('preferences: no number for dl_limit');
    // Saved before the write, and never again while it is saved: a cap in force is not the owner's value.
    const prev = saved?.prev ?? now;
    if (!saved) state.set(DOWN_KEY, { prev, at: Date.now() } satisfies DownloadCapRecord);
    const want = lowerLimit(prev, MOVE_DOWNLOAD_CAP);
    if (now === want) return null;
    await q.setPreferences({ dl_limit: want });
    if (!saved) log(`Library copy: downloads capped at ${Math.round(want / 1048576)} MB/s until it ends (they write to the disk the copy reads)`);
    return 'capped';
  }
  if (!saved) return null;
  await q.setPreferences({ dl_limit: saved.prev });
  // Re-read after the wait (rule 3): a copy that began again meanwhile keeps the record, and the owner's value in it.
  if (state.get<DownloadCapRecord>(DOWN_KEY)?.at !== saved.at) return null;
  state.set(DOWN_KEY, null);
  log('Library copy over: download limit back to what it was');
  return 'restored';
}

/**
 * What the copy holds downloads and uploads to now, for the copy card: from the two saved records (the caps' own), so
 * the card shows a limit only once its round saved it. 0 is "no limit". Null when neither is on.
 */
export function copyLimits(state: Pick<StateStore, 'get'>): { down: number; up: number } | null {
  const down = state.get<DownloadCapRecord>(DOWN_KEY);
  const up = state.get<{ prev: number }>(KEY);
  if (!down && !up) return null;
  return { down: down ? lowerLimit(typeof down.prev === 'number' ? down.prev : 0, MOVE_DOWNLOAD_CAP) : 0, up: up ? MOVE_UPLOAD_CAP : 0 };
}

/**
 * Bazarr, while the copy runs: looking for subtitles it extracts the ones inside the videos with ffmpeg,
 * which reads whole files (a 4K movie: tens of GB) — four at a time took the old disk to 200 MB/s and the
 * copy to almost nothing. Its engine is stopped for the length of the copy and started again after
 * (an engine restart in between starts it; the next round stops it again).
 */
const BAZARR = 'cineharbor-bazarr';
export async function syncBazarrPause(
  docker: (args: string[]) => Promise<string>,
  state: StateStore,
  busy: boolean,
  log: (m: string) => void,
): Promise<'stopped' | 'started' | null> {
  const paused = state.get<boolean>('migrate.bazarrStopped');
  // No copy and nothing stopped by one: nothing to do, so Docker is not asked (every two minutes, for ever).
  if (!busy && !paused) return null;
  const running = (await docker(['inspect', '-f', '{{.State.Running}}', BAZARR]).catch(() => '')).trim() === 'true';
  if (busy) {
    if (!running) return null;
    await docker(['stop', BAZARR]);
    if (!paused) log('Library copy: subtitles (Bazarr) paused until it ends — it reads whole video files to find the subtitles inside them');
    state.set('migrate.bazarrStopped', true);
    return 'stopped';
  }
  if (!paused) return null;
  // A start that failed (Docker still waking up) keeps the mark: the next round tries again, and the
  // log does not say subtitles are back when they are not.
  if (!running && !(await docker(['start', BAZARR]).then(() => true, () => false))) return null;
  state.set('migrate.bazarrStopped', null);
  log('Library copy over: subtitles (Bazarr) running again');
  return 'started';
}
