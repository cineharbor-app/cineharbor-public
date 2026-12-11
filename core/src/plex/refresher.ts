import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { ImportEvent } from '../notify/imports.ts';
import { covers, kindOfFolder, PlexClient } from './plex.ts';
import { volumeMounted } from '../system/disks.ts';

export { toHostPath } from '../notify/imports.ts';

/**
 * Tells Plex to scan exactly the folder of every newly imported (or upgraded) file. Runs inside
 * CineHarbor on the Mac and talks to Plex on 127.0.0.1, independent of the engine containers.
 */
/** The last scan requests sent to Plex and how Plex answered (shown in the system log). */
export const recentScans: string[] = [];

const note = (line: string) => {
  recentScans.unshift(`${new Date().toISOString()} ${line}`);
  recentScans.length = Math.min(recentScans.length, 15);
};

/**
 * Plex ignores a partial scan of a library that is already being scanned (it answers OK and drops it),
 * so while a library is busy the folder waits here and is sent once that scan ends.
 */
const waiting = new Map<string, { plex: PlexClient; key: string; title: string; folder: string; store?: StateStore }>();
let flusher: NodeJS.Timeout | null = null;

/**
 * Told of every folder Plex took a scan of (now, or after a busy library's scan): the sound's pass looks at the new
 * files there three minutes later (plex/sound.ts). A listener that throws changes nothing here.
 */
const scannedListeners: ((folder: string) => void)[] = [];
export function onFolderScanned(fn: (folder: string) => void) {
  scannedListeners.push(fn);
}
const tellScanned = (folder: string) => {
  for (const fn of scannedListeners)
    try {
      fn(folder);
    } catch {}
};

const busyWith = async (plex: PlexClient, title: string) => (await plex.scanning().catch(() => [])).some((a) => a.title.includes(title));

export async function requestScan(plex: PlexClient, s: { key: string; title: string }, folder: string, source = '', store?: StateStore): Promise<string> {
  const tag = source ? `(${source}) ` : '';
  if (await busyWith(plex, s.title)) {
    const fresh = !waiting.has(`${s.key}|${folder}`);
    waiting.set(`${s.key}|${folder}`, { plex, key: s.key, title: s.title, folder, store });
    if (fresh) note(`${tag}section ${s.key} "${s.title}" ← ${folder}: waiting (Plex is scanning this library)`);
    // Nothing awaits this timer: a rejection from it would stop Core.
    flusher ??= setInterval(() => void flushWaiting().catch(() => {}), 60_000).unref();
    return 'waiting';
  }
  const r = await plex.refreshSection(s.key, folder).then(() => 'ok').catch((err) => `failed: ${err instanceof Error ? err.message : err}`);
  note(`${tag}section ${s.key} "${s.title}" ← ${folder}: ${r}`);
  if (r === 'ok') tellScanned(folder);
  return r;
}

export async function flushWaiting(): Promise<void> {
  for (const [id, w] of waiting) {
    if (await busyWith(w.plex, w.title)) continue;
    waiting.delete(id);
    const r = await w.plex.refreshSection(w.key, w.folder).then(() => 'ok').catch((err) => `failed: ${err instanceof Error ? err.message : err}`);
    note(`(after Plex scan) section ${w.key} "${w.title}" ← ${w.folder}: ${r}`);
    if (r === 'ok') tellScanned(w.folder);
    // A folder still waiting for another busy library stays owed, so a restart before that one is sent does not lose it.
    const stillWaiting = [...waiting.values()].some((o) => o.folder === w.folder);
    if (r === 'ok' && w.store && !stillWaiting) {
      // A database that cannot be written (disk full, locked) only leaves the folder owed: the retry
      // sends it once more, which is harmless.
      try {
        forget(w.store, w.folder);
      } catch {}
    }
  }
  if (!waiting.size && flusher) {
    clearInterval(flusher);
    flusher = null;
  }
}

export const waitingScans = () => [...waiting.values()].map((w) => w.folder);

/**
 * Folders of new imports that Plex has not scanned yet, kept in the StateStore: the import watcher has
 * already moved past them, so a scan lost to Plex not answering (restarting for its own update, left
 * quit) or to a Core restart while it waited in memory would leave the title missing in Plex for good.
 */
const PENDING = 'plex.pendingScans';
const PENDING_DAYS = 7;
type Pending = { folder: string; at: string };

function pending(store: StateStore): Pending[] {
  const all = store.get<Pending[]>(PENDING) ?? [];
  // A folder Plex has not taken in a week (deleted, a library no longer there) is given up.
  const fresh = all.filter((p) => Date.now() - Date.parse(p.at) < PENDING_DAYS * 86_400_000);
  if (fresh.length !== all.length) store.set(PENDING, fresh);
  return fresh;
}
function remember(store: StateStore, folders: string[]) {
  const list = pending(store);
  const at = new Date().toISOString();
  for (const folder of folders) if (!list.some((p) => p.folder === folder)) list.push({ folder, at });
  store.set(PENDING, list);
}
/**
 * A scan written down with nothing asked of Plex yet: for a caller that is about to change a file of the folder and
 * asks Plex right after (a restart in between, and the next retry sends it).
 */
export function oweScan(store: StateStore, folder: string) {
  remember(store, [folder]);
}
function forget(store: StateStore, folder: string) {
  store.set(PENDING, pending(store).filter((p) => p.folder !== folder));
}

/**
 * After a title left the library with its files (removed through CineHarbor): Plex is asked to scan the folder
 * they were in, so it forgets the title now (its "Continue Watching", the TVs' lists) and not at its own next
 * scan. The same owed list as an import: written down before Plex is asked, kept until Plex takes it. Its line
 * in the report says "(removed)". No Plex token: nothing is asked and nothing written down (an import's folder
 * waits for a Plex connected later; a removed title has nothing to show there).
 */
export function scanAfterRemoval(secrets: SecretsStore, listener: ReturnType<typeof plexRefreshListener>) {
  return async (kind: 'movie' | 'tv', folder: string): Promise<string[]> => {
    if (!secrets.get().plexToken) return [];
    return listener([{ kind, folder, title: '', year: null, episode: null, quality: null, imdbId: null, tmdbId: null, tvdbId: null, poster: null, libraryId: null }], 'removed');
  };
}

/**
 * Plex asked to scan ONE folder now, with nothing written down in the owed list: for a caller that keeps its own line
 * of folders and hands them over one at a time (the pass over every Hebrew subtitle file, routes/submarks.ts). `ok`:
 * every library that covers the folder took the scan. `busy`: one of them is being scanned now (Plex drops a scan
 * asked then), ask again later. `failed`: Plex did not answer, or the folder's disk is away. `none`: no Plex is
 * connected, or no library of it covers the folder.
 */
export async function scanFolderNow(
  secrets: SecretsStore,
  kind: 'movie' | 'tv',
  folder: string,
  mounted: (folder: string) => boolean = volumeMounted,
  /** Replaced by tests: a test never asks a real Plex. */
  client: (token: string, clientId: string) => Pick<PlexClient, 'sections' | 'scanning' | 'refreshSection'> = (token, clientId) => new PlexClient(token, clientId),
): Promise<'ok' | 'busy' | 'failed' | 'none'> {
  const token = secrets.get().plexToken;
  if (!token) return 'none';
  if (!mounted(folder)) return 'failed';
  const plex = client(token, secrets.get().plexClientId ?? 'cineharbor');
  try {
    const covering = (await plex.sections()).filter((x) => x.type === (kind === 'movie' ? 'movie' : 'show') && x.locations.some((l) => covers(l, folder)));
    if (!covering.length) return 'none';
    for (const s of covering) if (await busyWith(plex as PlexClient, s.title)) return 'busy';
    for (const s of covering) await plex.refreshSection(s.key, folder);
    note(`(subtitle marks) ${covering.length} section(s) ← one folder: ok`);
    tellScanned(folder);
    return 'ok';
  } catch {
    return 'failed';
  }
}

let retrying = false;
/** Sends the folders still owed to Plex (the server runs this every 2 minutes); one run at a time. */
export async function retryPendingScans(
  secrets: SecretsStore,
  store: StateStore,
  log: (m: string) => void = () => {},
  libraryRoot: () => string | null = () => null,
  mounted: (folder: string) => boolean = volumeMounted,
): Promise<void> {
  if (retrying) return;
  retrying = true;
  try {
    await plexRefreshListener(secrets, log, libraryRoot, store, mounted)([]);
  } finally {
    retrying = false;
  }
}

export function plexRefreshListener(
  secrets: SecretsStore,
  log: (m: string) => void = () => {},
  libraryRoot: () => string | null = () => null,
  store?: StateStore,
  /** Whether the folder's disk is connected (replaced in tests, whose folders are on no disk). */
  mounted: (folder: string) => boolean = volumeMounted,
) {
  /** `source`: a tag for the report's lines of these folders (not of older owed ones sent along). */
  return async (events: ImportEvent[], source = ''): Promise<string[]> => {
    const folders = new Set(events.map((e) => e.folder));
    const asked = new Set(folders);
    if (store) {
      // Saved before Plex is asked, so nothing is lost if it does not answer or Core restarts meanwhile.
      remember(store, [...folders]);
      // Folders still owed from before go along, except those already waiting here for a busy library.
      const inMemory = new Set(waitingScans());
      for (const p of pending(store)) if (!inMemory.has(p.folder)) folders.add(p.folder);
    }
    if (!folders.size) return [];
    const token = secrets.get().plexToken;
    if (!token) return [];
    const plex = new PlexClient(token, secrets.get().plexClientId ?? 'cineharbor');
    const sections = await plex.sections();
    const done: string[] = [];
    for (const folder of folders) {
      // A folder whose disk is away right now (a USB drop) stays owed: Plex would scan a path that is
      // not there, answer "ok", and the title would never be looked at again.
      if (store && !mounted(folder)) continue;
      const root = libraryRoot();
      const kind = root ? kindOfFolder(folder, root) : null;
      // Only libraries of the right kind (a TV episode must not be scanned into a movie library).
      const covering = sections.filter((x) => (!kind || x.type === kind) && x.locations.some((l) => covers(l, folder)));
      if (!covering.length) {
        recentScans.unshift(`${new Date().toISOString()} ${asked.has(folder) && source ? `(${source}) ` : ''}no Plex library covers ${folder} — not scanned`);
        recentScans.length = Math.min(recentScans.length, 15);
      }
      let sent = true;
      for (const s of covering) {
        if ((await requestScan(plex, s, folder, asked.has(folder) ? source : '', store)) !== 'ok') sent = false;
        done.push(folder);
      }
      // Kept when Plex failed it (tried again later) or it waits for a busy library (sent after that scan).
      if (store && sent) forget(store, folder);
    }
    if (done.length) log(`Plex: scanned ${done.length} new folder(s)`);
    return done;
  };
}
