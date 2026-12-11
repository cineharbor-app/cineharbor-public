import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// "The download program is silent" (Nov 15): the page-loading routes answer within their limit with what is
// known, ask the silent engine once and not with every request, and the routes that ACT keep their own calls.

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-silentpages-'));
process.env.DOCKER_HOST = 'unix:///nonexistent.sock';
const { libraryRoutes } = await import('../src/routes/library.ts');
const { SilentEngines, SILENT_MS } = await import('../src/engines/quick.ts');
const { openDb } = await import('../src/db.ts');

/** A call that never answers until the limit it was given passes (as `fetch` with its time limit does). */
const hang = (limitMs = 30_000) =>
  new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), limitMs));

/** The library's routes over made-up engines: the films' engine answers, the download program takes `qbit`. */
async function pages(o: { qbit: (limitMs?: number) => Promise<unknown>; radarr?: (path: string, limitMs?: number) => Promise<unknown>; clock?: () => number }) {
  const calls = { qbit: 0, radarr: [] as string[], deletes: [] as string[] };
  const film = { id: 7, title: 'A Film', year: 2020, hasFile: false, tmdbId: 70 };
  const radarr = {
    get: async (p: string, limitMs?: number) => {
      calls.radarr.push(p);
      if (o.radarr) return o.radarr(p, limitMs);
      if (p.startsWith('/queue')) return { records: [{ id: 1, movieId: 7, title: 'A.Film.2020', size: 100, sizeleft: 40, status: 'downloading' }] };
      return p === '/movie' ? [film] : film;
    },
    delete: async (p: string) => void calls.deletes.push(p),
  };
  const qbit = { transferInfo: (ms?: number) => (calls.qbit++, o.qbit(ms)), torrents: (ms?: number) => (calls.qbit++, o.qbit(ms)) };
  const stack = { engines: () => ({ radarr, sonarr: radarr, qbit }), bazarr: () => ({ get: async () => ({ data: [] }) }), holds: () => [], status: async () => ({ phase: 'ready', containers: [] }) };
  const app = Fastify();
  const db = openDb(':memory:');
  await app.register(libraryRoutes, {
    stack: stack as never,
    discovery: { tmdb: () => null } as never,
    db,
    priority: { request: () => {} } as never,
    settings: { get: () => ({ contentLanguage: 'en', libraryRoot: null }) } as never,
    silent: new SilentEngines(o.clock ?? Date.now, 300),
  });
  return { app, calls, close: async () => (await app.close(), db.close()) };
}

test('the Movies list with a download program that never answers: the library within the limit, the downloads said to be not known, and the next request does not call the download program at all', async () => {
  let now = 1_000;
  const { app, calls, close } = await pages({ qbit: (ms) => hang(ms), clock: () => now });
  try {
    const started = Date.now();
    const first = await app.inject({ method: 'GET', url: '/api/library/movie' });
    assert.ok(Date.now() - started < 2000, `answered in ${Date.now() - started} ms`);
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers['x-cineharbor-not-known'], 'downloads');
    // What the films' engine knows is shown as it is.
    assert.deepEqual(first.json().map((i: { title: string; status: string }) => [i.title, i.status]), [['A Film', 'downloading']]);
    assert.equal(calls.qbit, 1);
    now += SILENT_MS - 1000;
    const again = Date.now();
    const second = await app.inject({ method: 'GET', url: '/api/library/movie' });
    assert.ok(Date.now() - again < 200, `the second answered in ${Date.now() - again} ms`);
    assert.equal(second.headers['x-cineharbor-not-known'], 'downloads');
    assert.equal(calls.qbit, 1, 'the silent download program was not asked again');
    // A title's page says the same, at once.
    const page = await app.inject({ method: 'GET', url: '/api/movie/7' });
    assert.deepEqual(page.json().notKnown, ['downloads']);
    assert.equal(calls.qbit, 1);
    // After twenty seconds the next request is the probe.
    now += 2000;
    await app.inject({ method: 'GET', url: '/api/library/movie' });
    assert.equal(calls.qbit, 2, 'one probe after twenty seconds');
  } finally {
    await close();
  }
});

test('when the download program answers again the line goes away by itself', async () => {
  let now = 0;
  let silent = true;
  const { app, close } = await pages({ qbit: (ms) => (silent ? hang(ms) : Promise.resolve({ dl_info_speed: 1 })), clock: () => now });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/library/movie' })).headers['x-cineharbor-not-known'], 'downloads');
    silent = false;
    now += SILENT_MS + 1;
    const res = await app.inject({ method: 'GET', url: '/api/library/movie' });
    assert.equal(res.headers['x-cineharbor-not-known'], undefined);
  } finally {
    await close();
  }
});

test("a films' engine that goes silent after it gave its list: the last list is shown and said to be from before; with no list yet, the plain 503", async () => {
  let silent = false;
  const { app, close } = await pages({
    qbit: async () => ({}),
    radarr: (p, ms) => (silent ? hang(ms) : Promise.resolve(p.startsWith('/queue') ? { records: [] } : [{ id: 7, title: 'A Film', year: 2020, hasFile: true }])),
  });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/library/movie' })).headers['x-cineharbor-not-known'], undefined);
    silent = true;
    const res = await app.inject({ method: 'GET', url: '/api/library/movie' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-cineharbor-not-known'], 'library,downloads');
    assert.deepEqual(res.json().map((i: { title: string }) => i.title), ['A Film']);
  } finally {
    await close();
  }
  const fresh = await pages({ qbit: async () => ({}), radarr: (_p, ms) => hang(ms) });
  try {
    const res = await fresh.app.inject({ method: 'GET', url: '/api/library/movie' });
    // (The routes alone, without the server's own error handler: the status and the code are what count.)
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /engines_unavailable/);
  } finally {
    await fresh.close();
  }
});

test('a route that acts does not take "not answering" for an answer: a removal still asks the engine itself, waits for it and refuses when its queue cannot be read', async () => {
  let now = 0;
  const asked: (number | undefined)[] = [];
  const { app, calls, close } = await pages({
    qbit: async () => ({}),
    radarr: (p, ms) => (asked.push(ms), p.startsWith('/queue') ? hang(Math.min(ms ?? 30_000, 400)) : hang(ms)),
    clock: () => now,
  });
  try {
    // The page marks the films' engine as silent…
    assert.equal((await app.inject({ method: 'GET', url: '/api/library/movie' })).statusCode, 503);
    const before = calls.radarr.length;
    asked.length = 0;
    // …and the removal, inside the twenty seconds, still goes to the engine with its own limit (a minute).
    const res = await app.inject({ method: 'POST', url: '/api/library/remove', payload: { kind: 'movie', id: 7, files: 'keep' } });
    assert.equal(calls.radarr.length, before + 1, 'the removal asked the engine itself');
    assert.deepEqual(asked, [60_000]);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json(), { error: 'queue_unavailable' });
    assert.deepEqual(calls.deletes, [], 'nothing removed on a guess');
  } finally {
    await close();
  }
});

test("Home's list with a silent download program: the queues are shown, the speeds and the torrents' part are not known, and the second look does not ask it", async () => {
  const { app, calls, close } = await pages({ qbit: (ms) => hang(ms) });
  try {
    const first = (await app.inject({ method: 'GET', url: '/api/activity' })).json();
    assert.deepEqual(first.sources, { movies: true, tv: true, torrents: false });
    assert.equal(first.downloadSpeed, null);
    assert.ok(first.items.length > 0, 'the queue is shown');
    const n = calls.qbit;
    const started = Date.now();
    const second = (await app.inject({ method: 'GET', url: '/api/activity' })).json();
    assert.ok(Date.now() - started < 200);
    assert.equal(calls.qbit, n);
    assert.deepEqual(second.sources, { movies: true, tv: true, torrents: false });
  } finally {
    await close();
  }
});

/** A fetch that takes the connection and never answers, until the caller's own limit ends it. */
const silentFetch = ((_url: unknown, init?: RequestInit) =>
  new Promise((_, reject) => {
    const signal = init?.signal;
    const stop = () => reject(signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
  })) as typeof fetch;

/** The GET routes a screen reads to draw itself (the table in docs/STATE-MACHINES.md, "An engine that is silent"). */
const PAGE_ROUTES = ['/api/activity', '/api/library/movie', '/api/library/tv', '/api/movie/1', '/api/show/1', '/api/stack/status', '/api/vpn/status', '/api/health/summary', '/api/downloads/paused', '/api/tvs/now', '/api/state', '/api/quiet-all', '/api/viewing', '/api/downloads/new-only'];

test('the whole server with engines that take the connection and never answer: every page-loading route answers within ten seconds, never a raw error, and a second round answers at once', async () => {
  const { buildServer } = await import('../src/server.ts');
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = ((url: unknown, init?: RequestInit) => (fetches++, silentFetch(url as string, init))) as typeof fetch;
  const db = openDb(':memory:');
  const { app, settings } = await buildServer(db, { logger: false });
  // (A timer that keeps the test alive while every question hangs, as Core's own timers do.)
  const alive = setInterval(() => {}, 1000);
  try {
    await app.ready();
    settings.update({ setupComplete: true } as never);
    const round = async (limitMs: number) => {
      const bad: string[] = [];
      await Promise.all(
        PAGE_ROUTES.map(async (url) => {
          const started = Date.now();
          const res = await Promise.race([app.inject({ method: 'GET', url }), new Promise<null>((r) => setTimeout(() => r(null), limitMs).unref())]);
          if (!res) bad.push(`${url}: no answer in ${limitMs} ms`);
          else if (res.statusCode >= 500 && res.statusCode !== 503) bad.push(`${url}: ${res.statusCode} ${res.body.slice(0, 100)}`);
          else if (res.statusCode === 503 && res.json().error !== 'engines_unavailable') bad.push(`${url}: 503 ${res.body.slice(0, 100)}`);
          else if (Date.now() - started > limitMs) bad.push(`${url}: ${Date.now() - started} ms`);
        }),
      );
      return bad;
    };
    assert.deepEqual(await round(10_000), []);
    const asked = fetches;
    assert.deepEqual(await round(1_000), []);
    assert.equal(fetches, asked, 'no engine was asked again inside the twenty seconds');
  } finally {
    clearInterval(alive);
    globalThis.fetch = realFetch;
    await app.close();
    db.close();
  }
});

// ---------- The second look: what the independent check found ----------

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The library's routes over one made-up engine for films and shows (`arr`); the download program answers. */
async function over(o: { arr: (path: string, limitMs?: number) => Promise<unknown>; clock?: () => number; limit?: number; listMs?: number }) {
  const arr = { get: (p: string, limitMs?: number) => o.arr(p, limitMs) };
  const qbit = { transferInfo: async () => ({}), torrents: async () => [] };
  const stack = { engines: () => ({ radarr: arr, sonarr: arr, qbit }), bazarr: () => ({ get: async () => ({ data: [] }) }), holds: () => [], status: async () => ({ phase: 'ready', containers: [] }) };
  const app = Fastify();
  const db = openDb(':memory:');
  await app.register(libraryRoutes, {
    stack: stack as never,
    discovery: { tmdb: () => null } as never,
    db,
    priority: { request: () => {} } as never,
    settings: { get: () => ({ contentLanguage: 'en', libraryRoot: null }) } as never,
    silent: new SilentEngines(o.clock ?? Date.now, o.limit ?? 300),
    listMs: o.listMs ?? 300,
  });
  return { app, close: async () => (await app.close(), db.close()) };
}
const aFilm = { id: 7, title: 'A Film', year: 2020, hasFile: false, monitored: true, tmdbId: 70 };
const itDownloads = { records: [{ id: 1, movieId: 7, seriesId: 7, title: 'A.Film.2020', size: 100, sizeleft: 40, status: 'downloading' }] };

test('a healthy engine whose whole list takes longer than a small question: the list has its own, longer limit and simply comes', async () => {
  // A small question's limit is 100 ms, the whole list's 600 ms; the list takes 300 ms.
  const { app, close } = await over({ limit: 100, listMs: 600, arr: async (p) => (p.startsWith('/queue') ? { records: [] } : (await wait(300), [aFilm])) });
  try {
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/library/movie' });
      assert.equal(res.statusCode, 200, `look ${i}`);
      assert.equal(res.headers['x-cineharbor-not-known'], undefined, `look ${i}: not said to be from before`);
    }
  } finally {
    await close();
  }
});

test('a whole list that comes after its request gave up is the next answer, as the list it is and not as an old one', async () => {
  // The list takes 500 ms against a limit of 200 ms.
  const { app, close } = await over({ limit: 200, listMs: 200, arr: async (p) => (p.startsWith('/queue') ? { records: [] } : (await wait(500), [aFilm])) });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/library/movie' })).statusCode, 503, 'the first look: no list yet');
    await wait(450); // the list arrived meanwhile
    const next = await app.inject({ method: 'GET', url: '/api/library/movie' });
    assert.equal(next.statusCode, 200);
    assert.deepEqual(next.json().map((i: { title: string }) => i.title), ['A Film']);
    assert.equal(next.headers['x-cineharbor-not-known'], undefined, 'the list that just arrived is said to be from before');
  } finally {
    await close();
  }
});

test('engines stopped on purpose, or answering an error of their own, after a list was seen: their own answer as before, never the old list with "it updates by itself"', async () => {
  const { HttpError } = await import('../src/engines/http.ts');
  for (const failure of [() => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), () => new HttpError(401, 'Unauthorized', 'http://engine/x')]) {
    let broken = false;
    const { app, close } = await over({ arr: (p) => (broken ? Promise.reject(failure()) : Promise.resolve(p.startsWith('/queue') ? { records: [] } : [aFilm])) });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/api/library/movie' })).statusCode, 200);
      broken = true;
      const res = await app.inject({ method: 'GET', url: '/api/library/movie' });
      assert.notEqual(res.statusCode, 200, 'the old list was served');
      assert.equal(res.headers['x-cineharbor-not-known'], undefined);
    } finally {
      await close();
    }
  }
});

test("the first look at a show's page after its engine is back gets the page: the request that holds the probe is not refused its other questions", async () => {
  let now = 0;
  let silent = true;
  let asked = 0;
  const { app, close } = await over({
    clock: () => now,
    arr: (p, ms) => {
      asked++;
      if (silent) return hang(ms);
      if (p.startsWith('/queue')) return Promise.resolve({ records: [] });
      if (p.startsWith('/series/')) return Promise.resolve({ ...aFilm, seasons: [] });
      return Promise.resolve([]);
    },
  });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/show/7' })).statusCode, 503);
    await wait(100);
    silent = false;
    now += SILENT_MS + 1;
    asked = 0;
    const back = await app.inject({ method: 'GET', url: '/api/show/7' });
    assert.equal(back.statusCode, 200, back.body.slice(0, 200));
    assert.ok(asked >= 4, `all its questions went out (${asked})`);
    assert.equal(back.json().notKnown, undefined);
  } finally {
    await close();
  }
});

test("the first look at a film's page, and at the list, after the engine is back shows a film that is downloading as downloading: the queue was asked too", async () => {
  for (const url of ['/api/movie/7', '/api/library/movie']) {
    let now = 0;
    let silent = true;
    const { app, close } = await over({ clock: () => now, arr: (p, ms) => (silent ? hang(ms) : Promise.resolve(p.startsWith('/queue') ? itDownloads : p === '/movie' ? [aFilm] : aFilm)) });
    try {
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 503);
      await wait(100);
      silent = false;
      now += SILENT_MS + 1;
      const res = await app.inject({ method: 'GET', url });
      const item = url.includes('library') ? res.json()[0] : res.json();
      assert.equal(item.status, 'downloading', url);
      assert.equal(item.notKnown, undefined);
      assert.equal(res.headers['x-cineharbor-not-known'], undefined);
    } finally {
      await close();
    }
  }
});
