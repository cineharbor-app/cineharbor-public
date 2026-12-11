import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { ImportEvent } from '../src/notify/imports.ts';

/**
 * Minimal fake Plex Media Server: one movie library, a switch for "not answering" (Plex restarting
 * for its own update, or left quit) and one for "busy scanning that library"; records partial scans.
 */
function fakePlex() {
  // `also4k`: a second movie library ("Films4K") over the same folder, busy while `scanning4k`.
  // `onScan`: called as Plex receives a scan (to look at what was written down by then).
  const plex = { up: true, scanning: false, also4k: false, scanning4k: false, scans: [] as string[], onScan: null as (() => void) | null };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'application/json');
    if (!plex.up) {
      res.statusCode = 503;
      return res.end('{}');
    }
    if (u.pathname === '/library/sections') {
      const movies = { key: '1', title: 'Movies', type: 'movie', Location: [{ path: '/Volumes/Lib/movies' }] };
      const films4k = { key: '2', title: 'Films4K', type: 'movie', Location: [{ path: '/Volumes/Lib/movies' }] };
      return res.end(JSON.stringify({ MediaContainer: { Directory: plex.also4k ? [movies, films4k] : [movies] } }));
    }
    if (u.pathname === '/activities') {
      const busy = [plex.scanning && 'Movies', plex.scanning4k && 'Films4K'].filter(Boolean);
      return res.end(JSON.stringify({ MediaContainer: { Activity: busy.map((t) => ({ type: 'library.update.section', title: `Scanning ${t}` })) } }));
    }
    if (/^\/library\/sections\/\d+\/refresh$/.test(u.pathname)) plex.onScan?.();
    if (u.pathname === '/library/sections/1/refresh') plex.scans.push(u.searchParams.get('path')!);
    if (u.pathname === '/library/sections/2/refresh') plex.scans.push(`4k:${u.searchParams.get('path')}`);
    res.end('{}');
  });
  return { server, plex };
}

const fake = fakePlex();
await new Promise<void>((r) => fake.server.listen(0, r));
after(() => {
  fake.server.closeAllConnections();
  fake.server.close();
});
// Read once when plex.ts loads: set before the first import of the code under test.
process.env.CINEHARBOR_PLEX_URL = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;
const { plexRefreshListener, recentScans, retryPendingScans, scanAfterRemoval } = await import('../src/plex/refresher.ts');

// A second, empty copy of the module (as after a Core restart); a variable keeps tsc from resolving it.
const fresh = (tag: string) => `../src/plex/refresher.ts?${tag}`;

const memoryState = () => {
  const mem = new Map<string, unknown>();
  // `failWrites`: the database cannot be written for a moment (disk full, locked).
  const s = {
    failWrites: false,
    get: <T>(k: string) => (mem.get(k) as T) ?? null,
    set: (k: string, v: unknown) => {
      if (s.failWrites) throw new Error('SQLITE_FULL: database or disk is full');
      mem.set(k, v);
    },
  };
  return s;
};
const secrets = { get: () => ({ plexToken: 't', plexClientId: 'c' }) };
const movie = (folder: string): ImportEvent => ({ kind: 'movie', folder, title: 'Film', year: 2024, episode: null, quality: null, imdbId: null, tmdbId: null, tvdbId: null, poster: null, libraryId: null });

test('an import whose Plex scan failed (Plex not answering) is scanned with the next import, exactly once', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, scans: [] });
  const state = memoryState();
  const listen = plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true);
  fake.plex.up = false;
  await listen([movie('/Volumes/Lib/movies/Film (2024)')]).catch(() => {}); // the import watcher swallows this
  fake.plex.up = true;
  await listen([movie('/Volumes/Lib/movies/Other (2023)')]);
  await listen([movie('/Volumes/Lib/movies/Third (2022)')]);
  assert.deepEqual(fake.plex.scans.sort(), ['/Volumes/Lib/movies/Film (2024)', '/Volumes/Lib/movies/Other (2023)', '/Volumes/Lib/movies/Third (2022)']);
});

test('a failed scan is sent by the retry once Plex answers, even with no new import', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, scans: [] });
  const state = memoryState();
  const listen = plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true);
  fake.plex.up = false;
  await listen([movie('/Volumes/Lib/movies/Quiet (2021)')]).catch(() => {});
  await retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true).catch(() => {}); // still down: kept
  fake.plex.up = true;
  await retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true);
  await retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true);
  assert.deepEqual(fake.plex.scans, ['/Volumes/Lib/movies/Quiet (2021)']);
  assert.deepEqual(state.get('plex.pendingScans'), []);
});

test('a folder waiting for a busy Plex library is still scanned after a Core restart', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, scans: [] });
  const state = memoryState();
  const listen = plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true);
  fake.plex.scanning = true;
  await listen([movie('/Volumes/Lib/movies/Busy (2020)')]); // waits in memory for Plex's own scan to end
  // Core restarts: the in-memory list is gone, only the StateStore is left.
  const restarted = '../src/plex/refresher.ts?restart'; // a second, empty copy of the module
  const fresh = (await import(restarted)) as typeof import('../src/plex/refresher.ts');
  fake.plex.scanning = false;
  await fresh.retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true);
  assert.deepEqual(fake.plex.scans, ['/Volumes/Lib/movies/Busy (2020)']);
  await fresh.retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true);
  assert.equal(fake.plex.scans.length, 1, 'sent once, then forgotten');
});

test('a folder scanned fine is not kept for a retry', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, scans: [] });
  const state = memoryState();
  const listen = plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true);
  await listen([movie('/Volumes/Lib/movies/Fine (2019)')]);
  assert.deepEqual(state.get('plex.pendingScans'), []);
});

test('the once-a-minute flush of waiting folders never fails, even when the state store cannot be written', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, also4k: false, scanning4k: false, scans: [] });
  // A fresh copy of the module, so no folder left waiting by another test takes part.
  const mod = (await import(fresh('flush'))) as typeof import('../src/plex/refresher.ts');
  const state = memoryState();
  fake.plex.scanning = true;
  await mod.plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true)([movie('/Volumes/Lib/movies/Full (2018)')]);
  fake.plex.scanning = false;
  state.failWrites = true;
  // The timer calls it without a catch: a rejection here would stop Core.
  await assert.doesNotReject(mod.flushWaiting());
  assert.deepEqual(fake.plex.scans, ['/Volumes/Lib/movies/Full (2018)']);
  state.failWrites = false;
  assert.equal((state.get<{ folder: string }[]>('plex.pendingScans') ?? []).length, 1, 'still owed: the retry sends it again (a harmless second scan)');
});

test('a folder waiting for two busy libraries stays owed until the second one has it too, across a Core restart', async (t) => {
  Object.assign(fake.plex, { up: true, scanning: true, also4k: true, scanning4k: true, scans: [] });
  t.after(() => void (fake.plex.also4k = false));
  const mod = (await import(fresh('two-a'))) as typeof import('../src/plex/refresher.ts');
  const state = memoryState();
  await mod.plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true)([movie('/Volumes/Lib/movies/Both (2017)')]);
  fake.plex.scanning = false; // the Movies scan ends, Films4K still scans
  await mod.flushWaiting();
  assert.deepEqual(fake.plex.scans, ['/Volumes/Lib/movies/Both (2017)']);
  // Core restarts while Films4K still scans: only the store is left.
  const restarted = (await import(fresh('two-b'))) as typeof import('../src/plex/refresher.ts');
  fake.plex.scanning4k = false;
  await restarted.retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true);
  assert.ok(fake.plex.scans.includes('4k:/Volumes/Lib/movies/Both (2017)'), `Films4K never got the folder: ${fake.plex.scans.join(', ')}`);
});

test('a folder whose disk is away is not sent to Plex (it would scan nothing and call it done); it is sent once the disk is back', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, also4k: false, scanning4k: false, scans: [] });
  const state = memoryState();
  let diskThere = false;
  const listen = plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => diskThere);
  await listen([movie('/Volumes/Lib/movies/Away (2019)')]);
  await retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => diskThere);
  assert.deepEqual(fake.plex.scans, [], 'nothing asked of Plex while the disk is away');
  assert.equal((state.get('plex.pendingScans') as { folder: string }[]).length, 1, 'still owed');
  diskThere = true;
  await retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => diskThere);
  assert.deepEqual(fake.plex.scans, ['/Volumes/Lib/movies/Away (2019)']);
  assert.deepEqual(state.get('plex.pendingScans'), []);
});

// ---- A title removed with its files: Plex is asked to forget it through the same owed list ----

test('after a removal Plex is asked to scan the title\'s folder, written down first, with "(removed)" in the line the report shows', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, also4k: false, scanning4k: false, scans: [] });
  const state = memoryState();
  const folder = '/Volumes/Lib/movies/Gone Willow (2021)';
  let owedWhenAsked: unknown = null;
  fake.plex.onScan = () => void (owedWhenAsked = state.get('plex.pendingScans'));
  try {
    const scan = scanAfterRemoval(secrets as never, plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true));
    await scan('movie', folder);
  } finally {
    fake.plex.onScan = null;
  }
  assert.deepEqual(fake.plex.scans, [folder]);
  assert.deepEqual((owedWhenAsked as { folder: string }[] | null)?.map((p) => p.folder), [folder], 'not written down before Plex was asked');
  assert.match(recentScans[0], /\(removed\) section 1 "Movies" ← \/Volumes\/Lib\/movies\/Gone Willow \(2021\): ok$/);
  assert.deepEqual(state.get('plex.pendingScans'), [], 'taken by Plex: no longer owed');
});

test('a removal\'s scan that Plex fails stays owed and is sent by the retry', async () => {
  Object.assign(fake.plex, { up: false, scanning: false, also4k: false, scanning4k: false, scans: [] });
  const state = memoryState();
  const folder = '/Volumes/Lib/movies/Ashen Ferry (2016)';
  const scan = scanAfterRemoval(secrets as never, plexRefreshListener(secrets as never, () => {}, () => '/Volumes/Lib', state as never, () => true));
  await scan('movie', folder).catch(() => {}); // the removal does not wait for it, nor see its failure
  assert.deepEqual((state.get('plex.pendingScans') as { folder: string }[]).map((p) => p.folder), [folder]);
  fake.plex.up = true;
  await retryPendingScans(secrets as never, state as never, () => {}, () => '/Volumes/Lib', () => true);
  assert.deepEqual(fake.plex.scans, [folder]);
});

test('with no Plex token a removal asks nothing and writes nothing down', async () => {
  Object.assign(fake.plex, { up: true, scanning: false, also4k: false, scanning4k: false, scans: [] });
  const state = memoryState();
  const none = { get: () => ({ plexClientId: 'c' }) };
  const scan = scanAfterRemoval(none as never, plexRefreshListener(none as never, () => {}, () => '/Volumes/Lib', state as never, () => true));
  await scan('movie', '/Volumes/Lib/movies/No Token (2015)');
  assert.deepEqual(fake.plex.scans, []);
  assert.equal(state.get('plex.pendingScans'), null);
});
