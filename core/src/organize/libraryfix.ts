import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.ts';
import type { ArrClient } from '../engines/arr.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import { toHostPath } from '../notify/imports.ts';
import { makeDirOnDisk, volumeMounted } from '../system/disks.ts';
import { cleanName, isExtra, namedExtra, splitYear, titleCoverage } from './naming.ts';
import { SUBTITLE_EXT, VIDEO_EXT } from './scanner.ts';
import { freeName } from './freename.ts';

/**
 * Repairs bonus material that ended up in the library as if it were the movie/episode
 * (featurettes and promos imported by an older version of "Organize media"):
 *  - next to a real video → moved into a "Featurettes"/"Trailers" subfolder (Plex shows those as
 *    extras; Radarr/Sonarr ignore them), then the engine rescans and maps the real file;
 *  - alone in a movie folder and far shorter than the movie → moved back where it came from, and the
 *    movie (added unmonitored by Organize) is removed from Radarr again.
 * Nothing is deleted.
 */

interface Movie { id: number; title: string; tmdbId: number; path?: string; runtime?: number; hasFile?: boolean; monitored?: boolean; movieFile?: { size: number; mediaInfo?: { runTime?: string } } }
interface Series { id: number; title: string; tvdbId?: number; path?: string; runtime?: number }

const isVideo = (f: string) => VIDEO_EXT.has(path.extname(f).toLowerCase());
const trailerish = (f: string) => /(promo|trailer|teaser|sneak)/i.test(path.basename(f));

function videosIn(dir: string): { p: string; size: number }[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('._') && isVideo(e.name))
      .map((e) => {
        const p = path.join(dir, e.name);
        return { p, size: fs.statSync(p).size };
      });
  } catch {
    return [];
  }
}

/** Moves a video (and subtitles with the same base name) into dest, never overwriting. */
function moveWithSubs(file: string, dest: string) {
  makeDirOnDisk(dest);
  const base = path.basename(file, path.extname(file));
  const dir = path.dirname(file);
  const subs = fs.readdirSync(dir).filter((n) => SUBTITLE_EXT.has(path.extname(n).toLowerCase()) && n.startsWith(base));
  for (const f of [file, ...subs.map((n) => path.join(dir, n))]) {
    fs.renameSync(f, freeName(dest, path.basename(f), true));
  }
}

/** The disk a path is on: its own, or that of the nearest folder above it that exists. */
function deviceOf(p: string): number | null {
  for (let d = p; ; d = path.dirname(d)) {
    try {
      return fs.statSync(d).dev;
    } catch {
      if (d === path.dirname(d)) return null;
    }
  }
}

const minutes = (t?: string) => {
  const m = t?.match(/^(?:(\d+):)?(\d+):(\d+)/);
  return m ? Number(m[1] ?? 0) * 60 + Number(m[2]) + Number(m[3]) / 60 : null;
};

async function rescan(c: ArrClient, body: Record<string, unknown>) {
  await c.post('/command', body).catch(() => {});
}

export async function fixLibraryExtras(db: Db, stack: StackManager, settings: SettingsStore, log: (m: string) => void): Promise<string[]> {
  const root = settings.get().libraryRoot;
  if (!root || !fs.existsSync(root)) return [];
  const { radarr, sonarr } = stack.engines();
  const done: string[] = [];

  // ---- movies ----
  const movies = await radarr.get<Movie[]>('/movie');
  const GB = 1024 ** 3;
  const nameOf = (p: string) => splitYear(cleanName(path.basename(p, path.extname(p)))).title;
  const rowFor = (m: Movie, size: number) =>
    db.prepare(`SELECT id, path FROM organize_items WHERE status = 'done' AND kind = 'movie' AND tmdb_id = ? AND size = ?`).get(m.tmdbId, size) as { id: number; path: string } | undefined;
  /**
   * Puts a file Organize moved here back where it came from, to be identified again. Not when that folder
   * is on another disk or on a disk that is not connected (its path would be a folder on the Mac's own
   * disk): the file stays where it is. False: left in place.
   */
  const returnToOrigin = (v: { p: string }, row: { id: number; path: string }, reason: 'extra' | 'unidentified'): boolean => {
    if (!volumeMounted(row.path) || deviceOf(path.dirname(row.path)) !== deviceOf(v.p)) {
      log(`Library repair: ${path.basename(v.p)} left in place: its origin ${path.dirname(row.path)} is not on the same connected disk`);
      return false;
    }
    moveWithSubs(v.p, path.dirname(row.path));
    const back = path.join(path.dirname(row.path), path.basename(v.p));
    if (fs.existsSync(back) && back !== row.path && !fs.existsSync(row.path)) fs.renameSync(back, row.path);
    db.prepare(`UPDATE organize_items SET status = 'pending', reason = ?, action = 'keep', selected = 0, title = NULL, error = NULL WHERE id = ?`).run(reason, row.id);
    return true;
  };
  /** One title at a time: a title that fails (a disk away, a file that cannot be moved) is logged and the pass goes on. */
  const step = async (title: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      log(`Library repair: ${title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  for (const m of movies) await step(m.title, async () => {
    if (!m.path) return;
    const dir = toHostPath(m.path, root);
    let changed = false;

    // Undo 0.8.8: other full versions of the movie were moved into Featurettes/Trailers by size alone.
    for (const sub of ['Featurettes', 'Trailers']) {
      for (const v of videosIn(path.join(dir, sub))) {
        if (namedExtra(v.p) || v.size < 0.7 * GB) continue;
        if (titleCoverage(nameOf(v.p), m.title) >= 0.99) {
          moveWithSubs(v.p, dir);
          done.push(`${m.title}: ${path.basename(v.p)} is another version → back in the movie folder`);
          changed = true;
        } else {
          const row = rowFor(m, v.size);
          if (row && returnToOrigin(v, row, 'unidentified')) {
            done.push(`${m.title}: ${path.basename(row.path)} is a different movie → returned to ${path.dirname(row.path)}`);
          }
        }
      }
    }

    const vids = videosIn(dir);
    if (!vids.length) return;
    if (vids.length > 1) {
      const main = vids.reduce((a, b) => (b.size > a.size ? b : a));
      for (const v of vids) {
        if (v === main) continue;
        if (isExtra(v.p, '', v.size)) {
          moveWithSubs(v.p, path.join(dir, trailerish(v.p) ? 'Trailers' : 'Featurettes'));
          done.push(`${m.title}: ${path.basename(v.p)} → extras`);
          changed = true;
        } else if (titleCoverage(nameOf(v.p), m.title) >= 0.99 && (v.size >= 0.7 * GB || v.size >= main.size * 0.3)) {
          // Another version of the same movie (Plex lists them as versions): leave it.
        } else if (rowFor(m, v.size)) {
          const row = rowFor(m, v.size)!;
          if (!returnToOrigin(v, row, 'unidentified')) continue;
          done.push(`${m.title}: ${path.basename(row.path)} is a different movie → returned to ${path.dirname(row.path)}`);
          changed = true;
        } else if (v.size < main.size * 0.3 && v.size < 0.7 * GB) {
          moveWithSubs(v.p, path.join(dir, 'Featurettes'));
          done.push(`${m.title}: ${path.basename(v.p)} → extras`);
          changed = true;
        }
      }
    } else if (m.hasFile && m.runtime && m.runtime > 30 && !m.monitored) {
      // A lone file much shorter than the movie: a featurette that was matched to the wrong title.
      const run = minutes(m.movieFile?.mediaInfo?.runTime);
      const v = vids[0];
      const row = run != null && run > 0 && run < m.runtime * 0.4 && v.size < 3 * GB ? rowFor(m, v.size) : undefined;
      if (row && returnToOrigin(v, row, 'extra')) {
        if (!videosIn(dir).length) await radarr.delete(`/movie/${m.id}?deleteFiles=false&addImportExclusion=false`).catch(() => {});
        done.push(`${m.title}: ${path.basename(row.path)} was not this movie → returned to ${path.dirname(row.path)}`);
        return;
      }
    }
    if (changed) await rescan(radarr, { name: 'RescanMovie', movieId: m.id });
  });

  // ---- TV ----
  const series = await sonarr.get<Series[]>('/series');
  for (const s of series) await step(s.title, async () => {
    if (!s.path) return;
    const dir = toHostPath(s.path, root);
    let seasons: string[] = [];
    try {
      seasons = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^(season|specials)/i.test(e.name)).map((e) => path.join(dir, e.name));
    } catch {
      return;
    }
    // Episode files much shorter than the show's episodes (a promo renamed as the episode).
    const files = await sonarr.get<{ path?: string; mediaInfo?: { runTime?: string } }[]>(`/episodefile?seriesId=${s.id}`).catch(() => []);
    const shortFile = new Set(
      files
        .filter((f) => {
          const run = minutes(f.mediaInfo?.runTime);
          return !!f.path && !!s.runtime && s.runtime >= 15 && run != null && run > 0 && run < s.runtime * 0.3;
        })
        .map((f) => toHostPath(f.path!, root)),
    );
    // Only files Organize brought in (a done row of this show with the same size): the show's own episodes
    // are Sonarr's, and a short one is still an episode.
    const imported = (size: number) => !!db.prepare(`SELECT 1 FROM organize_items WHERE status = 'done' AND kind = 'tv' AND tvdb_id = ? AND size = ?`).get(s.tvdbId ?? -1, size);
    let changed = false;
    for (const sd of seasons) {
      const vids = videosIn(sd);
      const specials = /^specials/i.test(path.basename(sd));
      const groups = new Map<string, typeof vids>();
      for (const v of vids) {
        const k = path.basename(v.p).match(/s(\d{1,2})e(\d{1,3})/i);
        const key = k ? `${Number(k[1])}x${Number(k[2])}` : v.p;
        groups.set(key, [...(groups.get(key) ?? []), v]);
      }
      const sizes = vids.map((v) => v.size).sort((a, b) => a - b);
      const median = sizes[Math.floor(sizes.length / 2)] ?? 0;
      for (const g of groups.values()) {
        const main = g.reduce((a, b) => (b.size > a.size ? b : a));
        for (const v of g) {
          // A tiny second file for the same episode, or a small promo/featurette by name.
          const tinyDuplicate = v !== main && v.size < main.size * 0.3;
          const namedExtra = isExtra(v.p, '', v.size) && vids.length >= 3 && v.size < median * 0.5;
          // Specials are often short by nature.
          const tooShort = !specials && shortFile.has(v.p) && v.size < 700 * 1024 ** 2;
          if (!tinyDuplicate && !namedExtra && !tooShort) continue;
          if (!imported(v.size)) continue;
          moveWithSubs(v.p, path.join(dir, trailerish(v.p) ? 'Trailers' : 'Featurettes'));
          done.push(`${s.title}: ${path.basename(v.p)} → extras`);
          changed = true;
        }
      }
    }
    if (changed) await rescan(sonarr, { name: 'RescanSeries', seriesId: s.id });
  });

  if (done.length) log(`Library repair: ${done.length} bonus files fixed\n  ${done.join('\n  ')}`);
  return done;
}
