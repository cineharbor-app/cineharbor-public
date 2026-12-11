import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import zlib from 'node:zlib';
import { openDb } from '../src/db.ts';
import { importImdbRatings, importRatingLines, imdbRating } from '../src/discovery/imdb.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { downloadsPaused } from '../src/engines/pause.ts';

// The ratings import shares the one database connection with every other part of Core. While it waits
// for the network, other parts keep saving their state; none of that may be undone or blocked by it.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imdb-'));

test('a pause of the downloads saved while the ratings download waits survives a failed download', async () => {
  const db = openDb(':memory:');
  const state = new StateStore(db);
  async function* lines() {
    yield 'tconst\taverageRating\tnumVotes';
    yield 'tt0000001\t5.7\t2100';
    await sleep(50); // the body is still arriving
    throw new Error('unexpected end of file'); // what gunzip throws on a cut body
  }
  const run = importRatingLines(db, lines());
  await sleep(5);
  // What pauseDownloads() and quietSearches() save after they already stopped the torrents.
  state.set('downloads.paused', { at: new Date().toISOString(), hashes: ['abc'] });
  state.set('downloads.pausedProfiles', { '1': { enableRss: true, enableAutomaticSearch: true } });
  await assert.rejects(run, /unexpected end of file/);
  assert.equal(downloadsPaused(state), true);
  assert.notEqual(state.get('downloads.pausedProfiles'), null);
  assert.equal(imdbRating(db, 'tt0000001'), null, 'a cut download writes no ratings');
  assert.equal(db.isTransaction, false);
});

test('state saved while the ratings download waits is on disk after Core stops', async () => {
  const file = path.join(tmp, 'stop.db');
  const db = openDb(file);
  const state = new StateStore(db);
  let release: () => void = () => {};
  async function* lines() {
    yield 'tconst\taverageRating\tnumVotes';
    yield 'tt0000001\t5.7\t2100';
    await new Promise<void>((r) => (release = r));
  }
  const run = importRatingLines(db, lines());
  await sleep(5);
  state.set('libraryMove.phase-probe', { phase: 'switching' });
  db.close(); // what the stop handler in index.ts does
  release();
  await run.catch(() => {});
  const again = openDb(file);
  try {
    assert.deepEqual(new StateStore(again).get('libraryMove.phase-probe'), { phase: 'switching' });
  } finally {
    again.close();
  }
});

test('the weekly backup works while the ratings import waits for data', async () => {
  const db = openDb(':memory:');
  let release: () => void = () => {};
  async function* lines() {
    yield 'tconst\taverageRating\tnumVotes';
    yield 'tt0000001\t5.7\t2100';
    await new Promise<void>((r) => (release = r));
    yield 'tt0000002\t6.1\t300';
  }
  const run = importRatingLines(db, lines());
  await sleep(5);
  assert.equal(db.isTransaction, false, 'no transaction is open while the import waits');
  try {
    assert.doesNotThrow(() => db.exec(`VACUUM INTO '${path.join(tmp, 'backup.db')}'`));
  } finally {
    release();
  }
  assert.equal(await run, 2);
  assert.deepEqual({ ...imdbRating(db, 'tt0000002') }, { rating: 6.1, votes: 300 });
});

test('a connection cut in the middle of the ratings download fails the import and leaves Core running', () => {
  const child = fileURLToPath(new URL('./imdbreset.child.ts', import.meta.url));
  const r = spawnSync(process.execPath, ['--import', 'tsx', child], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, `Core must not stop: ${r.stderr.split('\n').slice(0, 6).join(' | ')}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
  assert.equal(out.event, 'rejected', 'the import must fail, not hang');
  assert.equal(out.inTransaction, false);
  assert.equal(out.firstRow, null, 'a cut download writes no ratings');
});

test('a whole ratings download is imported', async () => {
  const gz = zlib.gzipSync('tconst\taverageRating\tnumVotes\ntt0000001\t5.7\t2100\ntt1234567\t7.4\t15000\n');
  const server = http.createServer((_req, res) => res.end(gz));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const db = openDb(':memory:');
  try {
    assert.equal(await importImdbRatings(db, `http://127.0.0.1:${(server.address() as { port: number }).port}/r.tsv.gz`), 2);
    assert.deepEqual({ ...imdbRating(db, 'tt1234567') }, { rating: 7.4, votes: 15000 });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
