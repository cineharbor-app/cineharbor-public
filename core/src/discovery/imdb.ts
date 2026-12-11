import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Db } from '../db.ts';

/**
 * IMDb publishes daily ratings for every title (free for personal use):
 * https://developer.imdb.com/non-commercial-datasets/ — ~9 MB gzipped, ~1.6M rows.
 */
export const RATINGS_URL = 'https://datasets.imdbws.com/title.ratings.tsv.gz';

export async function importImdbRatings(db: Db, url = RATINGS_URL): Promise<number> {
  const res = await fetch(url, { signal: AbortSignal.timeout(5 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`IMDb ratings download failed: ${res.status}`);
  // pipeline, not .pipe(): a connection cut (or the time limit) in the middle of the file must fail this
  // import. With .pipe() the error was left unhandled, which stops Core, and gunzip would never end.
  const chunks: Buffer[] = [];
  await pipeline(Readable.fromWeb(res.body as never), createGunzip(), async (source: AsyncIterable<Buffer>) => {
    for await (const chunk of source) chunks.push(chunk);
  });
  return writeRatings(db, Buffer.concat(chunks).toString('utf8').split(/\r?\n/));
}

export async function importRatingLines(db: Db, lines: AsyncIterable<string>): Promise<number> {
  // Read everything before writing: the database connection is shared by all of Core, and a transaction
  // left open while the network is awaited would take in (and, on a failed download, undo) every other
  // part's saves, and block the weekly backup.
  const all: string[] = [];
  for await (const line of lines) all.push(line);
  return writeRatings(db, all);
}

const BATCH = 50_000;

/** Writes the rows in batches, each its own transaction, with no transaction open between them. */
async function writeRatings(db: Db, lines: string[]): Promise<number> {
  const insert = db.prepare('INSERT OR REPLACE INTO imdb_ratings (tconst, rating, votes) VALUES (?, ?, ?)');
  let count = 0;
  // Line 0 is the header.
  for (let start = 1; start < lines.length; start += BATCH) {
    db.exec('BEGIN');
    try {
      for (const line of lines.slice(start, start + BATCH)) {
        const [tconst, rating, votes] = line.split('\t');
        if (!tconst || !rating) continue;
        insert.run(tconst, Number(rating), Number(votes));
        count++;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    // ~1.6M rows in one go would hold up every request and timer for seconds; let them run in between.
    await new Promise((r) => setImmediate(r));
  }
  return count;
}

export function imdbRating(db: Db, imdbId: string | null | undefined): { rating: number; votes: number } | null {
  if (!imdbId) return null;
  return (db.prepare('SELECT rating, votes FROM imdb_ratings WHERE tconst = ?').get(imdbId) as { rating: number; votes: number } | undefined) ?? null;
}
