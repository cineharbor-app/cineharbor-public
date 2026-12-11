import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SecretsStore } from '../secrets.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import { PlexClient, plexId, type PlexItem } from '../plex/plex.ts';
import { toHostPath } from '../notify/imports.ts';
import { freeBytes } from '../system/space.ts';
import { volumeMounted } from '../system/disks.ts';
import { HttpError } from '../engines/http.ts';
import type { ArrClient } from '../engines/arr.ts';
import { titleRemoved } from '../plex/history.ts';
import { freeName } from './freename.ts';

const DAY = 86_400_000;
export const WATCHED_DAYS = 90;
export const UNWATCHED_DAYS = 365;

export interface CleanupSuggestion {
  kind: 'movie' | 'tv';
  id: number; // radarr movie id / sonarr series id
  title: string;
  year: number | null;
  poster: string | null;
  size: number;
  reason: 'watched_long_ago' | 'never_watched';
  lastViewed: string | null;
  added: string | null;
}

interface ArrMedia {
  id: number;
  title: string;
  year: number;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  path: string;
  added?: string;
  sizeOnDisk?: number;
  status?: string;
  statistics?: { sizeOnDisk?: number };
  images?: { coverType: string; remoteUrl?: string }[];
}

/**
 * Suggests what to remove when space runs low, based on Plex watch history — only for titles
 * CineHarbor manages, never automatically: watched more than 90 days ago, or never watched in a
 * year. Continuing shows are not suggested (new episodes keep coming).
 */
export async function cleanupSuggestions(stack: StackManager, secrets: SecretsStore, now = Date.now()): Promise<CleanupSuggestion[]> {
  const token = secrets.get().plexToken;
  if (!token) throw new Error('plex_not_connected');
  const plex = new PlexClient(token, secrets.get().plexClientId ?? 'cineharbor');
  const e = stack.engines();
  const [movies, series, sections] = await Promise.all([e.radarr.get<ArrMedia[]>('/movie'), e.sonarr.get<ArrMedia[]>('/series'), plex.sections()]);
  const plexMovies: PlexItem[] = [];
  const plexShows: PlexItem[] = [];
  for (const s of sections) {
    if (s.type === 'movie') plexMovies.push(...(await plex.items(s.key, 1).catch(() => [])));
    if (s.type === 'show') plexShows.push(...(await plex.items(s.key, 2).catch(() => [])));
  }
  const byTmdb = new Map(plexMovies.map((p) => [plexId(p, 'tmdb'), p]));
  const byTvdb = new Map(plexShows.map((p) => [plexId(p, 'tvdb'), p]));
  const poster = (m: ArrMedia) => m.images?.find((i) => i.coverType === 'poster')?.remoteUrl ?? null;
  const out: CleanupSuggestion[] = [];

  const judge = (watched: boolean, lastViewedAt: number | undefined, added: string | undefined) => {
    if (watched && lastViewedAt && now - lastViewedAt * 1000 > WATCHED_DAYS * DAY) return 'watched_long_ago' as const;
    if (!watched && added && now - Date.parse(added) > UNWATCHED_DAYS * DAY) return 'never_watched' as const;
    return null;
  };

  for (const m of movies) {
    const size = m.sizeOnDisk ?? 0;
    if (!size) continue;
    const p = byTmdb.get(String(m.tmdbId));
    if (!p) continue;
    const reason = judge((p.viewCount ?? 0) > 0, p.lastViewedAt, m.added);
    if (reason) out.push({ kind: 'movie', id: m.id, title: m.title, year: m.year, poster: poster(m), size, reason, lastViewed: p.lastViewedAt ? new Date(p.lastViewedAt * 1000).toISOString() : null, added: m.added ?? null });
  }
  for (const s of series) {
    const size = s.statistics?.sizeOnDisk ?? 0;
    if (!size || s.status === 'continuing') continue;
    const p = byTvdb.get(String(s.tvdbId));
    if (!p) continue;
    const allWatched = (p.leafCount ?? 0) > 0 && (p.viewedLeafCount ?? 0) >= (p.leafCount ?? 0);
    const noneWatched = (p.viewedLeafCount ?? 0) === 0;
    const reason = allWatched ? judge(true, p.lastViewedAt, s.added) : noneWatched ? judge(false, undefined, s.added) : null;
    if (reason) out.push({ kind: 'tv', id: s.id, title: s.title, year: s.year, poster: poster(s), size, reason, lastViewed: p.lastViewedAt ? new Date(p.lastViewedAt * 1000).toISOString() : null, added: s.added ?? null });
  }
  return out.sort((a, b) => b.size - a.size);
}

/**
 * A removal the owner said yes to, written down before the engine is asked and kept until its folder is in
 * the Trash. Without it, a Core restart (or an answer that never came) between the engine's delete and the
 * Trash step left the folder in the library for good, with nothing pointing at it.
 */
interface PendingRemoval {
  kind: 'movie' | 'tv';
  id: number;
  /** The title's own folder on the Mac. */
  dir: string;
  at: number;
  /** The title's ids, for Recently watched when the removal is finished later (the engine no longer has them then). */
  ids?: { tmdbId?: number; tvdbId?: number; imdbId?: string };
}
const PENDING = 'cleanup.pending';
/** The stored state (StateStore), or a Map in tests. */
type Stored = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
const sameTitle = (a: { kind: string; id: number }, b: { kind: string; id: number }) => a.kind === b.kind && a.id === b.id;
/** Read and written in one go (no await in between), so two removals running at once keep each other's notes. */
function notes(state: Stored | undefined, change: (list: PendingRemoval[]) => PendingRemoval[]) {
  if (state) state.set(PENDING, change(state.get<PendingRemoval[]>(PENDING) ?? []));
}

/** The library disk this folder is a title's own folder on (Movies/<title> or TV/<title>), never a disk's top folders. */
const titleFolderRoot = (roots: string[], dir: string) => roots.find((r) => dir.startsWith(`${r}/`) && path.relative(r, dir).split(path.sep).length >= 2);

/** Removes the chosen titles from the engines (no re-download) and moves their folders to the Trash. */
export async function applyCleanup(
  stack: StackManager,
  settings: SettingsStore,
  items: { kind: 'movie' | 'tv'; id: number }[],
  /** True while titles are being moved between library disks (LibraryDisks.movesRunning). */
  movesRunning: () => boolean = () => false,
  /** Where a removal is written down until it is finished (see finishCleanup). */
  state?: Stored,
) {
  const st = settings.get();
  const root = st.libraryRoot;
  if (!root) throw new Error('library_not_set');
  // Every library disk: the main one and the extra ones (a title can live on any of them).
  const roots = [root, ...(st.libraryDisks ?? []).map((d) => d.root)];
  const e = stack.engines();
  const results: { kind: 'movie' | 'tv'; id: number; ok: boolean; error?: string }[] = [];
  for (const it of items) {
    try {
      const c = it.kind === 'movie' ? e.radarr : e.sonarr;
      const media = await c.get<ArrMedia>(`/${it.kind === 'movie' ? 'movie' : 'series'}/${it.id}`);
      const dir = toHostPath(media.path, root);
      // A title's own folder only (Movies/<title> or TV/<title> on a library disk), never a disk's top folders.
      const diskRoot = titleFolderRoot(roots, dir);
      if (!diskRoot) throw new Error('outside_library');
      // A disk that is not connected leaves an empty folder in its place: nothing can be told about the files.
      if (!volumeMounted(diskRoot)) throw new Error('disk_not_connected');
      // During a move between disks the engine already points at the new place while the files are still
      // (partly) on the old one: removing the title then would free nothing and leave its files behind.
      if (movesRunning()) throw new Error('move_running');
      // The files are not where the engine says (a move half done, a stale entry): removing the title from
      // the engine would leave them behind for good, with nothing pointing at them.
      if (!fs.existsSync(dir)) throw new Error('folder_not_found');
      // The engine lets go of the title first, then its folder goes to the Trash. The other way round, a
      // delete that failed (or a restart in between) left the title wanted with its files in the Trash,
      // and it was downloaded again. This way the worst case is a folder left in the library.
      const one = `/${it.kind === 'movie' ? 'movie' : 'series'}/${it.id}`;
      // Written down before the engine is asked: whatever cuts this short from here on, finishCleanup
      // knows which folder was on its way to the Trash.
      const forget = () => notes(state, (l) => l.filter((p) => !sameTitle(p, it)));
      const ids = { tmdbId: media.tmdbId, tvdbId: media.tvdbId, imdbId: media.imdbId };
      notes(state, (l) => [...l.filter((p) => !sameTitle(p, it)), { kind: it.kind, id: it.id, dir, at: Date.now(), ids }]);
      try {
        if (it.kind === 'movie') await c.delete(`${one}?deleteFiles=false&addImportExclusion=true`);
        else await c.delete(`${one}?deleteFiles=false&addImportListExclusion=true`);
      } catch (err) {
        // A failed answer is not a "no": the engine may have let go anyway (it answered after the timeout,
        // or the same removal came from another device first). Then the folder must still go to the Trash,
        // or it stays in the library for good with nothing pointing at it.
        try {
          await confirmLetGo(c, one, !(err instanceof HttpError), err);
        } catch (still) {
          // The engine answered and still has the title: nothing was removed, nothing is left to finish.
          // A delete that got no answer may yet land: its note stays, and finishCleanup asks again later.
          if (!(still instanceof Error && still.message === 'delete_unconfirmed')) forget();
          throw still;
        }
      }
      let trashed = false;
      try {
        moveToTrash(dir);
        trashed = true;
      } catch {
        // Already gone while its disk is still there: the same removal sent twice moved it a moment ago (and told).
        // Otherwise the note stays: finishCleanup tries the Trash again (the disk may be back by then).
        if (fs.existsSync(dir) || !volumeMounted(diskRoot)) throw new Error('folder_not_moved');
      }
      // Its files left the library: Recently watched leaves it out at once, and Plex is asked to scan.
      if (trashed) titleRemoved(state, { kind: it.kind, ...ids, filesGone: true, folder: dir });
      forget();
      results.push({ kind: it.kind, id: it.id, ok: true });
    } catch (err) {
      results.push({ kind: it.kind, id: it.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { results, freeBytes: freeBytes(root) };
}

/** How long to keep asking an engine whether a delete it did not answer took effect (tests make it short). */
export const recheck = { tries: 3, delayMs: 5000, timeoutMs: 10_000 };

/**
 * Returns when the engine no longer has the title (it answers 404); throws otherwise. A delete the engine
 * refused (it answered with an error) is asked about once; a delete that got no answer may still be running
 * there, so it is asked a few times. Still there: the delete's own error. No answer: delete_unconfirmed.
 */
export async function confirmLetGo(c: Pick<ArrClient, 'get'>, one: string, noAnswer: boolean, deleteErr: unknown) {
  const tries = noAnswer ? recheck.tries : 1;
  let answered = false;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, recheck.delayMs));
    try {
      await c.get(one, recheck.timeoutMs);
      answered = true;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return;
      answered = false;
    }
  }
  // It still has the title after a delete that got no answer: the delete may yet land, so this is not a
  // plain "still wanted" either.
  if (noAnswer || !answered) throw new Error('delete_unconfirmed');
  throw deleteErr;
}

/** A note younger than this may belong to a removal that is still running (its delete and re-checks take up to two minutes). */
const NOTE_MIN_AGE = 3 * 60_000;
let finishing: Promise<number> | null = null;

/**
 * Finishes removals that were cut short after the engine let go of the title (Core restarted, the delete's
 * answer never came, or the disk dropped off before the Trash step): their folders go to the Trash. Only
 * on the engine's own "no such title", and only when no title of the engine lives in that folder now (the
 * owner may have added it back) - a title it still has, or an engine that does not answer, leaves the
 * folder where it is. A note older than a day is dropped: the owner's yes was for then.
 * One round at a time. Returns how many folders it moved.
 */
export function finishCleanup(stack: StackManager, settings: SettingsStore, state: Stored, movesRunning: () => boolean = () => false, now = Date.now()): Promise<number> {
  finishing ??= finishOnce(stack, settings, state, movesRunning, now).finally(() => {
    finishing = null;
  });
  return finishing;
}

async function finishOnce(stack: StackManager, settings: SettingsStore, state: Stored, movesRunning: () => boolean, now: number): Promise<number> {
  const list = state.get<PendingRemoval[]>(PENDING) ?? [];
  if (!list.length) return 0;
  const st = settings.get();
  const roots = st.libraryRoot ? [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)] : [];
  const e = stack.engines();
  const over: PendingRemoval[] = [];
  let moved = 0;
  for (const p of list) {
    if (now - p.at > DAY) {
      over.push(p);
      continue;
    }
    if (now - p.at < NOTE_MIN_AGE) continue;
    const diskRoot = titleFolderRoot(roots, p.dir);
    // Not a title's own folder on a library disk (the library was changed since): never touched.
    if (!diskRoot) {
      over.push(p);
      continue;
    }
    // A disk that is away leaves an empty folder in its place: nothing can be told until it is back.
    if (!volumeMounted(diskRoot)) continue;
    // Gone already (the removal itself got that far, or the owner deleted it by hand).
    if (!fs.existsSync(p.dir)) {
      over.push(p);
      continue;
    }
    if (movesRunning()) continue;
    const c = p.kind === 'movie' ? e.radarr : e.sonarr;
    try {
      await c.get(`/${p.kind === 'movie' ? 'movie' : 'series'}/${p.id}`, recheck.timeoutMs);
      // The engine still has the title: the delete never went through, and it shows in the suggestions again.
      over.push(p);
    } catch (err) {
      // An engine that did not answer has told us nothing: asked again next round.
      if (!(err instanceof HttpError && err.status === 404)) continue;
      // That title is gone - but its folder may belong to a title again: removed, then added back (the
      // engine gives it a new id and the same folder, and finds its files there). Only a folder that no
      // title of the engine lives in goes to the Trash; a list that did not come decides nothing.
      const all = await c.get<ArrMedia[]>(`/${p.kind === 'movie' ? 'movie' : 'series'}`, 60_000).catch(() => null);
      if (!all) continue;
      const lives = (m: ArrMedia) => {
        if (!m.path) return false;
        const d = toHostPath(m.path, st.libraryRoot!);
        return d === p.dir || d.startsWith(`${p.dir}/`) || p.dir.startsWith(`${d}/`);
      };
      if (all.some(lives)) {
        over.push(p);
        continue;
      }
      try {
        moveToTrash(p.dir);
        moved++;
        over.push(p);
        // A note from before the ids were written down with it: Plex is still asked to scan.
        titleRemoved(state, { kind: p.kind, ...p.ids, filesGone: true, folder: p.dir });
      } catch {
        // Tried again next round, until the note is a day old.
      }
    }
  }
  // Re-read: a removal that began meanwhile has added its own note.
  if (over.length) notes(state, (l) => l.filter((p) => !over.some((o) => sameTitle(o, p) && o.at === p.at)));
  return moved;
}

export function moveToTrash(p: string) {
  // Asked again right here: the disk may have dropped off while the engine was answering, and creating
  // the Trash folder then would leave a folder in the disk's place on the Mac's own disk (the real disk
  // would come back as "<name> 1").
  if (!volumeMounted(p)) throw new Error('disk_not_connected');
  const vol = p.startsWith('/Volumes/') ? p.split('/').slice(0, 3).join('/') : null;
  const trashDir = vol ? path.join(vol, '.Trashes', String(process.getuid?.() ?? 501)) : path.join(os.homedir(), '.Trash');
  fs.mkdirSync(trashDir, { recursive: true });
  // A free name, as the Finder gives one ("X (2001)", "X (2001) 2", …), never over what is there (freename.ts).
  fs.renameSync(p, freeName(trashDir, path.basename(p), false));
}
