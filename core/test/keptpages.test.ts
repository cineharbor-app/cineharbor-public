import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Nov 18 (the hiccup): the engines' host was busy and every page sat grey for two to five seconds, although Core had
// answered the same questions a minute before. A page-loading route now answers within a second or so with the last
// good answer while one refresh runs in the background (engines/kept.ts).

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-keptpages-'));
process.env.DOCKER_HOST = 'unix:///nonexistent.sock';
const { libraryRoutes } = await import('../src/routes/library.ts');
const { stackRoutes } = await import('../src/routes/stack.ts');
const { SilentEngines } = await import('../src/engines/quick.ts');
const { KeptAnswers } = await import('../src/engines/kept.ts');
const { openDb } = await import('../src/db.ts');
const { keptChangedBy } = await import('../src/server.ts');

/** A call that never answers until the limit it was given passes (as `fetch` with its time limit does). */
const hang = (limitMs = 30_000) =>
  new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), limitMs));
/** An answer that comes after `ms`. */
const slow = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const refused = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

type Mode = 'ok' | 'hang' | 'slow' | 'ten' | 'refuse';

/**
 * The library's routes over made-up engines whose mood the test sets: `films` for the films' engine (its list, its
 * titles, its queue), `downloads` for the download program. The page's limits are the real ones (5 s, the list 8 s).
 */
async function pages(o: { kept?: InstanceType<typeof KeptAnswers>; films: { mode: Mode; list?: unknown[] }; downloads?: { mode: Mode } }) {
  const calls = { list: 0, queue: 0, title: 0 };
  const films = o.films;
  const downloads = o.downloads ?? { mode: 'ok' as Mode };
  const moodOf = <T>(mode: Mode, v: T, limitMs?: number): Promise<T> =>
    mode === 'ok' ? Promise.resolve(v) : mode === 'slow' ? slow(1_500, v) : mode === 'ten' ? slow(10_000, v) : mode === 'refuse' ? refused() : hang(limitMs);
  const radarr = {
    get: async (p: string, limitMs?: number) => {
      if (p.startsWith('/queue')) {
        calls.queue++;
        return moodOf(films.mode, { records: [] }, limitMs);
      }
      if (p === '/movie') {
        calls.list++;
        return moodOf(films.mode, films.list ?? [{ id: 7, title: 'A Made Up Film', year: 2020, hasFile: true, tmdbId: 70 }], limitMs);
      }
      calls.title++;
      return moodOf(films.mode, { id: 7, title: 'A Made Up Film', year: 2020, hasFile: false, tmdbId: 70 }, limitMs);
    },
  };
  const qbit = {
    transferInfo: (ms?: number) => moodOf(downloads.mode, { dl_info_speed: 10, up_info_speed: 5 }, ms),
    torrents: (ms?: number) => moodOf(downloads.mode, [], ms),
  };
  const stack = {
    engines: () => ({ radarr, sonarr: radarr, qbit }),
    bazarr: () => ({ get: async () => ({ data: [] }) }),
    holds: () => [],
    status: async () => ({ phase: 'ready', containers: [] }),
  };
  const app = Fastify();
  const db = openDb(':memory:');
  await app.register(libraryRoutes, {
    stack: stack as never,
    discovery: { tmdb: () => null } as never,
    db,
    priority: { request: () => {} } as never,
    settings: { get: () => ({ contentLanguage: 'en', libraryRoot: null }) } as never,
    silent: new SilentEngines(),
    kept: o.kept ?? new KeptAnswers(Date.now, { staleAfterMs: 0, quietGapMs: 0 }),
  });
  const timed = async (url: string) => {
    const t = Date.now();
    const res = await app.inject({ method: 'GET', url });
    return { res, ms: Date.now() - t };
  };
  return { app, calls, films, downloads, timed, close: async () => (await app.close(), db.close()) };
}

test('the Movies list with an engine that stopped answering comes within two seconds with the last good list, said as old', async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    const first = await p.timed('/api/library/movie');
    assert.equal(first.res.statusCode, 200);
    p.films.mode = 'hang';
    const second = await p.timed('/api/library/movie');
    assert.ok(second.ms < 2_000, `answered in ${second.ms} ms`);
    assert.equal(second.res.statusCode, 200);
    assert.deepEqual(second.res.json().map((i: { title: string }) => i.title), ['A Made Up Film']);
    assert.equal(second.res.headers['x-cineharbor-stale'], '1');
    assert.ok(Date.parse(String(second.res.headers['x-cineharbor-as-of'])) > 0);
  } finally {
    await p.close();
  }
});

test('the same with an engine that answers only after ten seconds', async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    await p.timed('/api/library/movie');
    p.films.mode = 'ten';
    const second = await p.timed('/api/library/movie');
    assert.ok(second.ms < 2_000, `answered in ${second.ms} ms`);
    assert.equal(second.res.json().length, 1);
  } finally {
    await p.close();
  }
});

test('the very first look with an engine that never answers still ends within the page limit', async () => {
  const p = await pages({ films: { mode: 'hang' } });
  try {
    const first = await p.timed('/api/movie/7');
    assert.ok(first.ms < 6_500, `answered in ${first.ms} ms`);
    assert.equal(first.res.statusCode, 503);
  } finally {
    await p.close();
  }
});

test('a refresh that failed keeps the old list, said as "could not update", never an empty list', async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    await p.timed('/api/library/movie');
    p.films.mode = 'hang';
    await p.timed('/api/library/movie');
    // The refresh runs out its eight seconds in the background (the list's own limit) and fails.
    await new Promise((r) => setTimeout(r, 8_800));
    const after = await p.timed('/api/library/movie');
    assert.ok(after.ms < 2_000, `answered in ${after.ms} ms`);
    assert.equal(after.res.statusCode, 200);
    assert.equal(after.res.json().length, 1, 'the old list, not an empty one');
    assert.equal(after.res.headers['x-cineharbor-update-failed'], '1');
  } finally {
    await p.close();
  }
});

test('an engine whose list comes back empty because it was silent does not empty the page', async () => {
  // The films' engine answers, the download program does not: the list with "downloads not known" is not whole.
  const p = await pages({ films: { mode: 'ok' } });
  try {
    await p.timed('/api/library/movie');
    p.downloads.mode = 'hang';
    const second = await p.timed('/api/library/movie');
    assert.ok(second.ms < 2_000, `answered in ${second.ms} ms`);
    assert.equal(second.res.json().length, 1);
    assert.equal(second.res.headers['x-cineharbor-stale'], '1');
  } finally {
    await p.close();
  }
});

test('two looks at once share one refresh', async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    await p.timed('/api/library/movie');
    p.films.mode = 'slow';
    const before = p.calls.list;
    const [a, b] = await Promise.all([p.timed('/api/library/movie'), p.timed('/api/library/movie')]);
    assert.ok(a.ms < 2_000 && b.ms < 2_000);
    assert.equal(p.calls.list - before, 1, 'one call to the engine for both looks');
    // The slow answer comes, and the next look has it without asking again for it.
    await new Promise((r) => setTimeout(r, 1_000));
    p.films.mode = 'ok';
    const next = await p.timed('/api/library/movie');
    assert.equal(next.res.headers['x-cineharbor-stale'], undefined);
  } finally {
    await p.close();
  }
});

test("Home's list with download engines that stopped answering comes at once with the downloads known before", async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    p.films.mode = 'ok';
    const first = await p.timed('/api/activity');
    assert.equal(first.res.json().engines, 'ok');
    p.films.mode = 'hang';
    p.downloads.mode = 'hang';
    const second = await p.timed('/api/activity');
    assert.ok(second.ms < 2_000, `answered in ${second.ms} ms`);
    const body = second.res.json();
    assert.equal(body.stale, true);
    assert.equal(typeof body.asOf, 'string');
    assert.deepEqual(body.sources, { movies: true, tv: true, torrents: true });
  } finally {
    await p.close();
  }
});

test("a title's page from memory offers nothing that starts a download", async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    const first = await p.timed('/api/movie/7');
    assert.equal(first.res.json().notKnown, undefined);
    p.films.mode = 'hang';
    const second = await p.timed('/api/movie/7');
    assert.ok(second.ms < 2_000, `answered in ${second.ms} ms`);
    assert.equal(second.res.json().stale, true);
    assert.deepEqual(second.res.json().notKnown, ['downloads']);
  } finally {
    await p.close();
  }
});

test('after the owner changed something, the next look waits for a fresh answer and does not bring back the old one', async () => {
  const kept = new KeptAnswers(Date.now, { staleAfterMs: 0, quietGapMs: 0 });
  const p = await pages({ kept, films: { mode: 'ok', list: [{ id: 7, title: 'A Made Up Film', hasFile: true }, { id: 8, title: 'Another Made Up Film', hasFile: true }] } });
  try {
    assert.equal((await p.timed('/api/library/movie')).res.json().length, 2);
    // The owner removed one; the engine answers its new list within three seconds.
    p.films.list = [{ id: 7, title: 'A Made Up Film', hasFile: true }];
    p.films.mode = 'slow';
    kept.changed();
    const after = await p.timed('/api/library/movie');
    assert.equal(after.res.json().length, 1, 'the removed film does not come back');
    assert.equal(after.res.headers['x-cineharbor-stale'], undefined);
  } finally {
    await p.close();
  }
});

test('an engine that refuses (stopped on purpose) is the answer: the old list is not shown over it', async () => {
  const p = await pages({ films: { mode: 'ok' } });
  try {
    await p.timed('/api/movie/7');
    p.films.mode = 'refuse';
    await p.timed('/api/movie/7');
    // The refusal came within the second: it is the answer, and nothing kept stands over it afterwards either.
    const again = await p.timed('/api/movie/7');
    assert.notEqual(again.res.statusCode, 200);
  } finally {
    await p.close();
  }
});

test("the VPN's line never shows an old \"connected\" unmarked: with Core's own limits, every answer while the look hangs is fresh or says it is not known", async () => {
  let vpn: Mode = 'ok';
  const stack = {
    vpnStatus: () => (vpn === 'ok' ? Promise.resolve({ enabled: true, connected: true, ip: '10.0.0.1', country: 'Nowhere' }) : hang(30_000)),
    holds: () => [],
  };
  const app = Fastify();
  // The memory as server.ts makes it, real limits (the quick path's 5 s is cut to 1 s to keep the test short).
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: {} as never, silent: new SilentEngines(Date.now, 1_000), kept: new KeptAnswers() });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/vpn/status' })).json().connected, true);
    await new Promise((r) => setTimeout(r, 2_200));
    // The VPN's container restarts: the look inside it hangs, and the tunnel may be down.
    vpn = 'hang';
    for (let i = 0; i < 3; i++) {
      const b = (await app.inject({ method: 'GET', url: '/api/vpn/status' })).json();
      assert.ok(b.notKnown === true, `look ${i}: an old "connected" was given unmarked: ${JSON.stringify(b)}`);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  } finally {
    await app.close();
  }
});

test('State now counts per route the answers shown as old and the refreshes that failed, and only those of the last hour', async () => {
  let now = 1_000_000;
  const kept = new KeptAnswers(() => now, { staleAfterMs: 0, fastMs: 50, quietGapMs: 0 });
  let answer: Mode = 'ok';
  const build = () => (answer === 'ok' ? Promise.resolve(['x']) : Promise.reject(Object.assign(new Error('late'), { name: 'TimeoutError' })));
  await kept.serve('GET /api/made-up', '', build);
  answer = 'hang';
  const s = await kept.serve('GET /api/made-up', '', build);
  assert.deepEqual(s.value, ['x']);
  assert.equal(s.stale?.failed, true);
  assert.deepEqual(kept.counts(), [{ route: 'GET /api/made-up', stale: 1, failed: 1 }]);
  now += 61 * 60_000;
  assert.deepEqual(kept.counts(), []);
});

test('a change is counted before its reply leaves: a look sent the moment the reply came never gets the answer from before', async () => {
  const { buildServer } = await import('../src/server.ts');
  const src = fs.readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  // (The hook that counts it runs on onSend, which ends before the reply is written; onResponse runs after.)
  assert.match(src, /app\.addHook\('onSend', async \(req, _reply, payload\) => \{\n\s+if \(keptChangedBy\(req\.method, req\.url\)\) kept\.changed\(\);/);
  assert.equal(typeof buildServer, 'function');
});

test('a request that changes something counts as a change; a read, a press of the player, or a request that changes nothing a page shows does not', () => {
  for (const [m, u] of [['POST', '/api/queue/remove'], ['PATCH', '/api/settings'], ['POST', '/api/library/remove'], ['POST', '/api/plex/history/hide'], ['POST', '/api/releases/grab'], ['POST', '/api/plex/pin'], ['POST', '/api/tmdb/key']]) {
    assert.equal(keptChangedBy(m, u), true, `${m} ${u}`);
  }
  assert.equal(keptChangedBy('GET', '/api/activity'), false);
  assert.equal(keptChangedBy('POST', '/api/tvs/control'), false);
  assert.equal(keptChangedBy('POST', '/api/appletvs/press'), false);
  // The Android app's log (at every page load and every ten minutes), the updates (Install now comes right before the
  // restart the kept answers are for), the reports, Telegram, remote access, the screen switchers, a backup and the
  // library's size: none changes what a kept page shows, and counted they wiped the answers kept on disk.
  for (const [m, u] of [
    ['POST', '/api/app/log'],
    ['POST', '/api/update/check'],
    ['POST', '/api/update/install'],
    ['PUT', '/api/update/settings'],
    ['POST', '/api/diagnostics/send'],
    ['POST', '/api/diagnostics/remote'],
    ['POST', '/api/telegram/test'],
    ['PUT', '/api/telegram/prefs'],
    ['POST', '/api/telegram/token'],
    ['POST', '/api/remote/setup'],
    ['POST', '/api/screen/switchers/3/press/2'],
    ['PUT', '/api/screen/path/tv1'],
    ['POST', '/api/backup/run'],
    ['POST', '/api/library-size/analyze'],
  ]) {
    assert.equal(keptChangedBy(m, u), false, `${m} ${u}`);
  }
});

test("the engines card with a host that stopped answering: the containers as seen at once, with Core's own live phase over them", async () => {
  let host: Mode = 'ok';
  let phase = 'ready';
  const seen = { dockerRunning: true, containers: [{ service: 'made-up-engine', state: 'running', health: '' }] };
  const stack = {
    status: () => (host === 'ok' ? Promise.resolve({ phase, ...seen }) : hang(5_000)),
    statusOver: (v: object) => ({ phase, ...v }),
    holds: () => [],
  };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: {} as never, silent: new SilentEngines(Date.now, 3_000), kept: new KeptAnswers(Date.now, { staleAfterMs: 0, quietGapMs: 0 }) });
  try {
    await app.inject({ method: 'GET', url: '/api/stack/status' });
    host = 'hang';
    phase = 'configuring';
    const t = Date.now();
    const res = (await app.inject({ method: 'GET', url: '/api/stack/status' })).json();
    assert.ok(Date.now() - t < 2_000);
    assert.equal(res.phase, 'configuring', "Core's own phase is live, never the one kept");
    assert.deepEqual(res.containers, seen.containers);
    assert.equal(res.stale, true);
  } finally {
    await app.close();
  }
});
