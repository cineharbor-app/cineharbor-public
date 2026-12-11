import type { Db } from '../db.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { StackManager } from '../stack/manager.ts';
import { cleanName, movieCandidates, splitYear, titleMatch, tvFromPath } from './naming.ts';
import { freeName } from './freename.ts';

/**
 * Files "Organize media" imported whose name hardly resembles what they were matched to (a Star Trek
 * episode filed as "19-2"), worth a look. Names in Hebrew only can't be compared and are skipped.
 */

export interface Suspicious {
  id: number;
  kind: 'movie' | 'tv';
  path: string;
  title: string;
  year: number | null;
  episode: string | null;
  score: number;
  libraryId: number | null;
}

const latin = (s: string) => /[a-z]{3}/i.test(s);

/** How well the file's own name fits the title it was given (0..1). */
export function matchScore(path: string, kind: 'movie' | 'tv', title: string): number | null {
  const names: string[] = [];
  if (kind === 'tv') {
    const t = tvFromPath(path);
    if (t) names.push(t.show);
    const file = path.split('/').at(-1) ?? '';
    names.push(splitYear(cleanName(file.replace(/\.[^.]+$/, '').split(/\bS\d{1,2}E\d{1,3}\b/i)[0])).title);
  } else names.push(...movieCandidates(path).map((c) => c.title));
  const usable = names.filter((n) => n && latin(n));
  // A Hebrew-only title can't be compared with a Latin file name (a title of digits, like "19-2", can).
  if (!usable.length || (/[\u0590-\u05FF]/.test(title) && !latin(title))) return null;
  return Math.max(...usable.map((n) => titleMatch(n, title)));
}

/**
 * "It is right": remembered by the row's file, not its id: SQLite gives the id of a row that was deleted
 * (a removed wrong match, wiped by a later scan) to a new row, which would then be hidden unseen.
 */
export function markOk(db: Db, state: StateStore, id: number) {
  const row = db.prepare(`SELECT path FROM organize_items WHERE id = ?`).get(id) as { path: string } | undefined;
  if (row) state.set('organize.okMatches', [...new Set([...(state.get<(number | string)[]>('organize.okMatches') ?? []), row.path])]);
}

export async function findSuspicious(db: Db, stack: StackManager, state: StateStore): Promise<Suspicious[]> {
  const saved = state.get<(number | string)[]>('organize.okMatches') ?? [];
  // Older versions saved row ids: kept as the files of rows that are still done, the others dropped.
  const pathOf = (id: number) => (db.prepare(`SELECT path FROM organize_items WHERE id = ? AND status = 'done'`).get(id) as { path: string } | undefined)?.path;
  const ok = new Set(saved.map((x) => (typeof x === 'number' ? pathOf(x) : x)).filter((x): x is string => !!x));
  if (saved.some((x) => typeof x === 'number')) state.set('organize.okMatches', [...ok]);
  const rows = db
    .prepare(`SELECT id, kind, path, size, title, year, episode, tmdb_id, tvdb_id FROM organize_items WHERE status = 'done' AND action = 'import' AND kind IN ('movie', 'tv') AND title IS NOT NULL`)
    .all() as { id: number; kind: 'movie' | 'tv'; path: string; size: number; title: string; year: number | null; episode: string | null; tmdb_id: number | null; tvdb_id: number | null }[];
  const flagged = rows
    .filter((r) => !ok.has(r.path))
    .map((r) => ({ r, score: matchScore(r.path, r.kind, r.title) }))
    .filter((x): x is { r: (typeof rows)[number]; score: number } => x.score != null && x.score < 0.5);
  if (!flagged.length) return [];
  const e = stack.engines();
  const [movies, series] = await Promise.all([
    e.radarr.get<{ id: number; tmdbId?: number; monitored?: boolean; movieFile?: { size?: number } }[]>('/movie').catch(() => []),
    e.sonarr.get<{ id: number; tvdbId?: number }[]>('/series').catch(() => []),
  ]);
  // A followed movie, or one whose file is no longer the one Organize imported (the real one came since):
  // nothing of Organize's left to check, and "wrong match" would refuse it.
  const byTmdb = new Map(movies.filter((m) => !m.monitored).map((m) => [m.tmdbId, m]));
  const movieOk = (r: (typeof rows)[number]) => {
    const m = byTmdb.get(r.tmdb_id ?? -1);
    return m && (!m.movieFile || m.movieFile.size === r.size) ? m.id : null;
  };
  const byTvdb = new Map(series.map((s) => [s.tvdbId, s.id]));
  return flagged
    .map((x) => ({ ...x, libraryId: (x.r.kind === 'movie' ? movieOk(x.r) : byTvdb.get(x.r.tvdb_id ?? -1)) ?? null }))
    // Already removed from the library (e.g. "Remove from library… → wrong match"): nothing to check.
    .filter((x) => x.libraryId != null)
    .sort((a, b) => a.score - b.score)
    .slice(0, 200)
    .map(({ r, score }) => ({
      id: r.id,
      kind: r.kind,
      path: r.path,
      title: r.title,
      year: r.year,
      episode: r.episode,
      score: Math.round(score * 100) / 100,
      libraryId: (r.kind === 'movie' ? movieOk(r) : byTvdb.get(r.tvdb_id ?? -1)) ?? null,
    }));
}

/**
 * "Wrong match" straight from the list: the file goes back to the Organize folder (to be identified
 * again) and leaves the library. Only this file — the rest of a show stays. A movie or a show that
 * has nothing left (and is not followed) is removed from Radarr/Sonarr.
 */
export async function wrongMatch(
  db: Db,
  stack: StackManager,
  libraryRoot: string,
  id: number,
  action: 'unsorted' | 'delete' = 'unsorted',
  state?: Pick<StateStore, 'get' | 'set'>,
  playing?: { now(): Promise<{ player: string; name: string; page: { kind: 'movie' | 'tv'; id: number } | null }[] | null> },
): Promise<{ moved: string | null }> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { toHostPath } = await import('../notify/imports.ts');
  const { makeDirOnDisk } = await import('../system/disks.ts');
  const { askRemovalScan, titleRemoved } = await import('../plex/history.ts');
  const row = db.prepare(`SELECT id, kind, path, size, episode, tmdb_id, tvdb_id, status FROM organize_items WHERE id = ?`).get(id) as
    | { id: number; kind: 'movie' | 'tv'; path: string; size: number; episode: string | null; tmdb_id: number | null; tvdb_id: number | null; status: string }
    | undefined;
  if (!row) throw new Error('not_found');
  // Done once already (a retry after a lost answer, or the list open on another device): the library has
  // moved on since, and a second pass would read what is left as this row's title.
  if (row.status !== 'done') throw new Error('already_done');
  const roots = (db.prepare(`SELECT value FROM state WHERE key = 'organize.roots'`).get() as { value: string } | undefined)?.value;
  const unsorted = (roots ? (JSON.parse(roots) as string[])[0] : null) ?? path.join(path.dirname(libraryRoot), 'unsorted');
  // Keep the file's original folder name too ("Star Trek TOS/…"): it helps identify it again.
  const parent = path.basename(path.dirname(row.path));
  const dest = path.join(unsorted, 'wrong matches', parent && parent !== path.basename(unsorted) && parent !== 'wrong matches' ? parent : '');
  const e = stack.engines();
  const moveOut = (file: string): string => {
    if (action === 'delete') {
      // Delete for good: the video and its subtitles.
      const base = path.basename(file, path.extname(file));
      const dir = path.dirname(file);
      for (const n of fs.readdirSync(dir)) if (n.startsWith(base) && /\.(srt|ass|ssa|sub|idx)$/i.test(n)) fs.rmSync(path.join(dir, n), { force: true });
      fs.rmSync(file, { force: true });
      return `(deleted) ${file}`;
    }
    makeDirOnDisk(dest);
    const base = path.basename(file, path.extname(file));
    const dir = path.dirname(file);
    const target = freeName(dest, path.basename(row.path), true); // its original name where free, so it can be identified again
    fs.renameSync(file, target);
    for (const n of fs.readdirSync(dir)) if (n.startsWith(base) && /\.(srt|ass|ssa|sub|idx)$/i.test(n)) fs.renameSync(path.join(dir, n), freeName(dest, n, true));
    return target;
  };
  // The file is taken from under a player that plays its title (the TV ends with Plex's "Playback Error"): refused,
  // as the plain removal refuses it (`playing`, with the TV's name), and nothing is changed. A film by its own id, an
  // episode by its show's. What plays cannot be told: as the plain removal, it goes on (this protects a viewing).
  const notPlaying = async (kind: 'movie' | 'tv', libraryId: number) => {
    const now = playing ? await playing.now().catch(() => null) : null;
    const on = now?.find((x) => !!x.page && x.page.kind === kind && x.page.id === libraryId);
    if (on) throw Object.assign(new Error('playing'), { tv: on.name, player: on.player });
  };
  let moved: string | null = null;
  if (row.kind === 'movie') {
    const m = (await e.radarr.get<{ id: number; tmdbId?: number; imdbId?: string; monitored?: boolean; movieFile?: { path?: string; size?: number } }[]>('/movie')).find((x) => x.tmdbId === row.tmdb_id);
    if (!m) throw new Error('not_in_library');
    // Only the file Organize imported, and only a movie nobody follows or downloads: the owner may have
    // fetched the real movie since, and that copy must not be moved out or deleted with the wrong one.
    if (m.monitored) throw new Error('followed');
    if (m.movieFile && m.movieFile.size !== row.size) throw new Error('file_replaced');
    const queue = await e.radarr.get<{ records: { movieId?: number }[] }>('/queue?pageSize=2000', 60_000);
    if (queue.records.some((r) => r.movieId === m.id)) throw new Error('in_queue');
    const file = m.movieFile?.path ? toHostPath(m.movieFile.path, libraryRoot) : null;
    if (file && fs.existsSync(file)) {
      await notPlaying('movie', m.id);
      moved = moveOut(file);
    }
    await e.radarr.delete(`/movie/${m.id}?deleteFiles=false&addImportExclusion=false`);
    // The movie left the library; with its file out, Recently watched leaves it out at once and Plex is asked
    // to scan the folder the file was in. No file found: nothing of it left the library's folders.
    titleRemoved(state, { kind: 'movie', tmdbId: m.tmdbId, imdbId: m.imdbId, filesGone: !!moved, folder: moved && file ? path.dirname(file) : null });
  } else {
    const s = (await e.sonarr.get<{ id: number; tvdbId?: number; tmdbId?: number; imdbId?: string; monitored?: boolean }[]>('/series')).find((x) => x.tvdbId === row.tvdb_id);
    if (!s) throw new Error('not_in_library');
    const files = await e.sonarr.get<{ id: number; path?: string; size: number; seasonNumber: number; relativePath?: string }[]>(`/episodefile?seriesId=${s.id}`);
    const se = row.episode?.match(/S(\d+)E(\d+)/i);
    const isEpisode = (x: { seasonNumber: number; relativePath?: string }) => !se || (x.seasonNumber === Number(se[1]) && new RegExp(`E0*${Number(se[2])}\\b`, 'i').test(x.relativePath ?? ''));
    // Only the file Organize imported: it is moved in unchanged, so its size is the row's, whatever Sonarr
    // renamed it to. The episode's file by its number alone may be the real episode that came since (the
    // show was followed, or the owner picked a release): that one must never be deleted or moved out.
    const f = files.find((x) => x.size === row.size && isEpisode(x));
    if (!f && se && files.some(isEpisode)) throw new Error('file_replaced');
    const file = f?.path ? toHostPath(f.path, libraryRoot) : null;
    if (file && fs.existsSync(file)) {
      await notPlaying('tv', s.id);
      moved = moveOut(file);
    }
    // The show leaves Sonarr only when this row's file was its last one (and nobody follows it); when this
    // row's file was not found, the show is left as it is.
    const folder = moved && file ? path.dirname(file) : null;
    if (f && !files.some((x) => x !== f) && !s.monitored) {
      await e.sonarr.delete(`/series/${s.id}?deleteFiles=false&addImportListExclusion=false`);
      titleRemoved(state, { kind: 'tv', tvdbId: s.tvdbId, tmdbId: s.tmdbId, imdbId: s.imdbId, filesGone: !!moved, folder });
    } else if (f) {
      await e.sonarr.post('/command', { name: 'RescanSeries', seriesId: s.id }).catch(() => {});
      // The show stays: no record (it would take every episode of the show out of the list). Plex is still
      // asked to scan the season's folder, so it forgets this episode now.
      if (folder) askRemovalScan('tv', folder);
    }
  }
  db.prepare(`UPDATE organize_items SET status = 'removed' WHERE id = ?`).run(id);
  return { moved };
}
