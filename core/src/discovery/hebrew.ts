import type { Db } from '../db.ts';
import type { TmdbClient } from './tmdb.ts';
import { hebrew } from './tmdb.ts';

export interface HebrewText {
  titleHe: string | null;
  overviewHe: string | null;
}

/**
 * Hebrew titles and summaries from TMDB for movie/show cards (Sonarr/Radarr only have English).
 * Cached in SQLite; at most `maxFetch` new lookups per call so a big library fills in over a few
 * page loads instead of blocking one.
 */
export async function hebrewFor(db: Db, tmdb: TmdbClient | null, kind: 'movie' | 'tv', ids: (number | undefined)[], maxFetch = 40): Promise<Map<number, HebrewText>> {
  const wanted = [...new Set(ids.filter((x): x is number => !!x))];
  const out = new Map<number, HebrewText>();
  if (!wanted.length) return out;
  // "No Hebrew yet" is asked again after a week: TMDB often gets the translation after the title is new.
  const get = db.prepare(
    `SELECT title_he, overview_he, title_he IS NULL AND overview_he IS NULL AND fetched_at < datetime('now', '-7 days') AS stale
     FROM translations WHERE kind = ? AND tmdb_id = ?`,
  );
  const never: number[] = [];
  const stale: number[] = [];
  for (const id of wanted) {
    const r = get.get(kind, id) as { title_he: string | null; overview_he: string | null; stale: number } | undefined;
    if (r) out.set(id, { titleHe: r.title_he, overviewHe: r.overview_he });
    if (!r) never.push(id);
    else if (r.stale) stale.push(id);
  }
  // Titles never asked about first: the old empty answers of a big library must not use up every load's lookups.
  const missing = [...never, ...stale];
  if (!tmdb || !missing.length) return out;
  const put = db.prepare('INSERT OR REPLACE INTO translations (kind, tmdb_id, title_he, overview_he) VALUES (?, ?, ?, ?)');
  const batch = missing.slice(0, maxFetch);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, batch.length) }, async () => {
      while (i < batch.length) {
        const id = batch[i++];
        try {
          const he = hebrew(await tmdb.translations(kind, id));
          put.run(kind, id, he.title, he.overview);
          out.set(id, { titleHe: he.title, overviewHe: he.overview });
        } catch {
          /* try again on a later load */
        }
      }
    }),
  );
  return out;
}
