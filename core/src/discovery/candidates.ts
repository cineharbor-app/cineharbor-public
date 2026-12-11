import type { Db } from '../db.ts';
import { LANGUAGE_CODE, type Reason } from './rules.ts';
import { engineLanguageCode } from './enginelanguage.ts';

export interface Candidate {
  id: number;
  kind: 'movie' | 'tv';
  tmdbId: number;
  imdbId: string | null;
  tvdbId: number | null;
  title: string;
  titleHe: string | null;
  year: number | null;
  overview: string | null;
  overviewHe: string | null;
  posterPath: string | null;
  backdropPath: string | null;
  genres: { id: number; name: string }[];
  networks: { id: number; name: string }[];
  originalLanguage: string | null;
  releaseDate: string | null;
  popularity: number | null;
  imdbRating: number | null;
  imdbVotes: number | null;
  decision: 'download' | 'skip';
  reasons: Reason[];
  status: 'new' | 'added' | 'dismissed' | 'failed';
  addedBy: 'auto' | 'manual' | null;
  error: string | null;
  firstSeen: string;
  updatedAt: string;
}

export type CandidateInput = Omit<Candidate, 'id' | 'status' | 'addedBy' | 'error' | 'firstSeen' | 'updatedAt'>;

type Row = Record<string, unknown>;

const fromRow = (r: Row): Candidate => ({
  id: r.id as number,
  kind: r.kind as Candidate['kind'],
  tmdbId: r.tmdb_id as number,
  imdbId: r.imdb_id as string | null,
  tvdbId: r.tvdb_id as number | null,
  title: r.title as string,
  titleHe: r.title_he as string | null,
  year: r.year as number | null,
  overview: r.overview as string | null,
  overviewHe: r.overview_he as string | null,
  posterPath: r.poster_path as string | null,
  backdropPath: r.backdrop_path as string | null,
  genres: JSON.parse(r.genres as string),
  networks: JSON.parse(r.networks as string),
  originalLanguage: r.original_language as string | null,
  releaseDate: r.release_date as string | null,
  popularity: r.popularity as number | null,
  imdbRating: r.imdb_rating as number | null,
  imdbVotes: r.imdb_votes as number | null,
  decision: r.decision as Candidate['decision'],
  reasons: JSON.parse(r.reasons as string),
  status: r.status as Candidate['status'],
  addedBy: r.added_by as Candidate['addedBy'],
  error: r.error as string | null,
  firstSeen: r.first_seen as string,
  updatedAt: r.updated_at as string,
});

export class CandidateStore {
  constructor(private db: Db) {}

  /** Inserts or refreshes metadata + decision. Never touches status (added/dismissed stay as they are). */
  upsert(c: CandidateInput): Candidate {
    this.db
      .prepare(
        `INSERT INTO candidates (kind, tmdb_id, imdb_id, tvdb_id, title, title_he, year, overview, overview_he, poster_path, backdrop_path,
           genres, networks, original_language, release_date, popularity, imdb_rating, imdb_votes, decision, reasons)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (kind, tmdb_id) DO UPDATE SET
           imdb_id = excluded.imdb_id, tvdb_id = excluded.tvdb_id, title = excluded.title, title_he = excluded.title_he,
           year = excluded.year, overview = excluded.overview, overview_he = excluded.overview_he,
           poster_path = excluded.poster_path, backdrop_path = excluded.backdrop_path, genres = excluded.genres,
           networks = excluded.networks, original_language = excluded.original_language, release_date = excluded.release_date,
           popularity = excluded.popularity, imdb_rating = excluded.imdb_rating, imdb_votes = excluded.imdb_votes,
           decision = excluded.decision, reasons = excluded.reasons, updated_at = datetime('now')`,
      )
      .run(
        c.kind, c.tmdbId, c.imdbId, c.tvdbId, c.title, c.titleHe, c.year, c.overview, c.overviewHe, c.posterPath, c.backdropPath,
        JSON.stringify(c.genres), JSON.stringify(c.networks), c.originalLanguage, c.releaseDate, c.popularity, c.imdbRating, c.imdbVotes,
        c.decision, JSON.stringify(c.reasons),
      );
    return this.byTmdb(c.kind, c.tmdbId)!;
  }

  byTmdb(kind: Candidate['kind'], tmdbId: number): Candidate | null {
    const r = this.db.prepare('SELECT * FROM candidates WHERE kind = ? AND tmdb_id = ?').get(kind, tmdbId) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  get(id: number): Candidate | null {
    const r = this.db.prepare('SELECT * FROM candidates WHERE id = ?').get(id) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  setStatus(id: number, status: Candidate['status'], addedBy: Candidate['addedBy'] = null, error: string | null = null) {
    this.db.prepare(`UPDATE candidates SET status = ?, added_by = COALESCE(?, added_by), error = ?, updated_at = datetime('now') WHERE id = ?`).run(status, addedBy, error, id);
  }

  /** Items to auto-add: approved and not yet added (or a previous attempt failed). */
  pendingDownloads(): Candidate[] {
    return (this.db.prepare(`SELECT * FROM candidates WHERE decision = 'download' AND status IN ('new', 'failed')`).all() as Row[]).map(fromRow);
  }

  /** The "Not downloaded" screen (the 500 newest). `all` is for judging them again after a rules change. */
  skipped(kind?: Candidate['kind'], { all = false } = {}): Candidate[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM candidates WHERE decision = 'skip' AND status IN ('new', 'failed') ${kind ? 'AND kind = ?' : ''}
         ORDER BY COALESCE(release_date, first_seen) DESC, popularity DESC ${all ? '' : 'LIMIT 500'}`,
      )
      .all(...(kind ? [kind] : [])) as Row[];
    return rows.map(fromRow);
  }

  counts() {
    return this.db.prepare(`SELECT kind, decision, status, COUNT(*) AS n FROM candidates GROUP BY kind, decision, status`).all() as {
      kind: string;
      decision: string;
      status: string;
      n: number;
    }[];
  }
}

/** TMDB's code as stored, or null for none, "xx" (TMDB's "no language") or anything that is not a code. */
const languageCode = (v: unknown): string | null => {
  const c = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return LANGUAGE_CODE.test(c) && c !== 'xx' ? c : null;
};

/**
 * Each library title's original language, for the Movies and TV lists: discovery's own record of the title first
 * (by TMDB id; a show also by its TVDB id), which is exactly what the rule by original language judges by; else the
 * engine's own language name (`originalLanguage.name` of Radarr's movie and Sonarr's series) turned into a code;
 * else null. Discovery's records are read once for the whole list, never once per title.
 */
export function libraryLanguages(db: Db, kind: Candidate['kind'], log: (m: string) => void = () => {}) {
  type Row = { tmdb_id: number; tvdb_id: number | null; original_language: string };
  let rows: Row[] = [];
  try {
    rows = db.prepare(`SELECT tmdb_id, tvdb_id, original_language FROM candidates WHERE kind = ? AND original_language IS NOT NULL`).all(kind) as Row[];
  } catch (err) {
    // A table that cannot be read (damaged, locked) must not fail the whole list: the engines' own names still tell.
    log(`Library list: discovery's languages could not be read (${err instanceof Error ? err.message : err}); the list goes on with the engines' language names`);
  }
  const byTmdb = new Map<number, string>();
  const byTvdb = new Map<number, string>();
  for (const r of rows) {
    const code = languageCode(r.original_language);
    if (!code) continue;
    byTmdb.set(r.tmdb_id, code);
    if (kind === 'tv' && r.tvdb_id) byTvdb.set(r.tvdb_id, code);
  }
  return (i: { tmdbId?: number; tvdbId?: number; originalLanguage?: unknown }): string | null =>
    (i.tmdbId ? byTmdb.get(i.tmdbId) : undefined) ??
    (i.tvdbId ? byTvdb.get(i.tvdbId) : undefined) ??
    languageCode(engineLanguageCode((i.originalLanguage as { name?: unknown } | undefined)?.name));
}

export class StateStore {
  constructor(private db: Db) {}
  get<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value FROM state WHERE key = ?').get(key) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as T) : null;
  }
  set(key: string, value: unknown) {
    this.db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }
}
