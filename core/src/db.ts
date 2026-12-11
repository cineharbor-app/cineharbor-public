import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './config.ts';
import { DISK_WATCH_DDL } from './system/diskwatchseam.ts';

const PLAY_STARTS_DDL = `
CREATE TABLE IF NOT EXISTS play_starts (     -- one row per play start seen (docs 6.23); never a title, a player or a person
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,          -- the last look that did not list the play: it began after this
  seen_at INTEGER NOT NULL,     -- the first look that listed it
  wait_ms INTEGER,              -- from at to the first move of its position (an upper bound); null: it never moved
  disk TEXT,                    -- 'main', a library disk's slug, 'other'; null: Plex did not say which file
  kind TEXT NOT NULL,           -- movie | episode | clip
  buffering INTEGER NOT NULL,   -- buffering seen before the picture
  stalls INTEGER NOT NULL,      -- buffering readings after the picture (within the 90 s)
  outcome TEXT NOT NULL,        -- started | ended (gone before the picture) | not-started (no picture in 90 s)
  excluded TEXT                 -- left out of a baseline: library-copy | organize | move; null: it counts
);
CREATE INDEX IF NOT EXISTS play_starts_at ON play_starts (at);
`;

const IMPORT_LINKS_DDL = `
CREATE TABLE IF NOT EXISTS import_links (    -- one row per engine import, read by stat (docs 6.24); never a title
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,          -- when it was read (within a minute of the import)
  kind TEXT NOT NULL,           -- movie | tv
  lib_disk TEXT,                -- the library file's disk: 'main', a library disk's slug, 'other'
  src_disk TEXT,                -- the download's disk, the same words; null: no download path
  result TEXT NOT NULL,         -- linked | copied | unknown
  bytes INTEGER,                -- a copy's size
  cause TEXT,                   -- a copy's cause by name, or 'unnamed'
  viewing INTEGER NOT NULL,     -- somebody watched when it was read
  why TEXT                      -- unknown: why
);
CREATE INDEX IF NOT EXISTS import_links_at ON import_links (at);
`;

const MIGRATIONS: string[] = [
  `CREATE TABLE settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  `CREATE TABLE secrets (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  `CREATE TABLE imdb_ratings (
     tconst TEXT PRIMARY KEY,
     rating REAL NOT NULL,
     votes INTEGER NOT NULL
   ) WITHOUT ROWID;
   CREATE TABLE candidates (
     id INTEGER PRIMARY KEY,
     kind TEXT NOT NULL CHECK (kind IN ('movie', 'tv')),
     tmdb_id INTEGER NOT NULL,
     imdb_id TEXT,
     tvdb_id INTEGER,
     title TEXT NOT NULL,
     title_he TEXT,
     year INTEGER,
     overview TEXT,
     overview_he TEXT,
     poster_path TEXT,
     backdrop_path TEXT,
     genres TEXT NOT NULL DEFAULT '[]',
     networks TEXT NOT NULL DEFAULT '[]',
     original_language TEXT,
     release_date TEXT,
     popularity REAL,
     imdb_rating REAL,
     imdb_votes INTEGER,
     decision TEXT NOT NULL CHECK (decision IN ('download', 'skip')),
     reasons TEXT NOT NULL DEFAULT '[]',
     status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'added', 'dismissed', 'failed')),
     added_by TEXT CHECK (added_by IN ('auto', 'manual')),
     error TEXT,
     first_seen TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (kind, tmdb_id)
   );
   CREATE INDEX candidates_decision ON candidates (kind, decision, status);
   CREATE TABLE state (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  `CREATE TABLE organize_items (
     id INTEGER PRIMARY KEY,
     kind TEXT NOT NULL,             -- movie | tv | junk | unknown
     path TEXT NOT NULL UNIQUE,      -- file on the Mac
     size INTEGER NOT NULL,
     subtitles TEXT NOT NULL DEFAULT '[]',
     title TEXT, year INTEGER, episode TEXT,
     quality TEXT,
     tmdb_id INTEGER, tvdb_id INTEGER, imdb_id TEXT,
     poster TEXT,
     imdb_rating REAL, imdb_votes INTEGER,
     action TEXT NOT NULL,           -- import | delete | keep
     reason TEXT,                    -- why this action was suggested
     selected INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'pending', -- pending | done | error
     error TEXT
   );`,
  `CREATE TABLE translations (
     kind TEXT NOT NULL,             -- movie | tv
     tmdb_id INTEGER NOT NULL,
     title_he TEXT,
     overview_he TEXT,
     fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (kind, tmdb_id)
   ) WITHOUT ROWID;`,
  DISK_WATCH_DDL,
  // Disk placement, measuring first (system/playstarts.ts).
  PLAY_STARTS_DDL,
  // Imports read as linked or copied (notify/importlinks.ts).
  IMPORT_LINKS_DDL,
];

export type Db = DatabaseSync;

export function openDb(file = path.join(DATA_DIR, 'cineharbor.db')): Db {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

/**
 * Runs `fn` inside one transaction: everything it writes to the stores on this database (the settings, the keys, the
 * state) is kept together or not at all, also when Core stops half way. `fn` must not wait for anything (another
 * request's writes would land inside this transaction) and nothing it calls may begin a transaction of its own.
 */
export function inTransaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const out = fn();
    if (out instanceof Promise) throw new Error('a transaction cannot wait');
    db.exec('COMMIT');
    return out;
  } catch (err) {
    // SQLite may have rolled back by itself already (a full disk): the first error is the one that counts.
    try {
      db.exec('ROLLBACK');
    } catch {
      /* nothing left to roll back */
    }
    throw err;
  }
}

function migrate(db: Db): void {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
