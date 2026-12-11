import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-routes-'));
// "Nothing reachable" includes Docker. Where a real Docker runs (the machines that run these tests for a
// release), the status routes asked it, and when it was slow to wake they took longer than this test allows:
// the test then failed for the machine's reason, not for the app's. Docker is pointed at a place nothing
// listens on, before anything is imported.
process.env.DOCKER_HOST = 'unix:///nonexistent.sock';
// The docker program itself is a stand-in that fails at once (nodocker.ts). With the machine's own, the first
// route that asks about Docker waited for that program to start, and on a busy build machine that once took more
// than five seconds, with nothing to connect to: the release of 0.9.236 failed on it, for the machine's reason again.

test('with nothing reachable (engines stopped, no network) every page-loading route still answers plainly: never a raw server error, never a long wait', async () => {
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  // Nothing answers: the engines are stopped and there is no way out to the internet.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  try {
    await app.ready();
    // Every GET route under /api, from the server's own route table (a tree: rebuilt into paths).
    const routes: string[] = [];
    const stack: string[] = [];
    for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
      const m = /^([│ ]*)(?:├── |└── )(\S*)(?: \(([A-Z, ]+)\))?/.exec(line);
      if (!m) continue;
      const depth = m[1].length / 4;
      stack.length = depth;
      stack[depth] = m[2];
      if (m[3]?.split(', ').includes('GET')) routes.push(stack.join(''));
    }
    const api = routes.filter((r) => r.startsWith('/api/'));
    assert.ok(api.length > 50, `the route table was read (${api.length} routes)`);
    const bad: string[] = [];
    // The report download listens two seconds for Plex players on the home network (its "TVs" section), by
    // design: it is a file the owner asks for, not a page. Held to a page's three seconds it failed whenever
    // the machine was busy. It keeps the other demands: an answer in time (15 s for it: its sections each wait up
    // to their own limits, and under a full test run's load it came near 5 s), and never a raw error.
    const notAPage = new Set(['/api/diagnostics']);
    for (const r of api) {
      const url = r.replace(/:\w+/g, '1').replace(/\*$/, 'x');
      const started = Date.now();
      const limit = notAPage.has(url) ? 15_000 : 5000;
      const res = await Promise.race([app.inject({ method: 'GET', url }), new Promise<null>((x) => setTimeout(() => x(null), limit).unref())]);
      if (!res) bad.push(`${url}: no answer in ${limit / 1000} s`);
      // 503 is the plain "the engines are not answering"; anything else from 500 up is an error nobody handled.
      else if (res.statusCode >= 500 && res.statusCode !== 503) bad.push(`${url}: ${res.statusCode} ${res.body.slice(0, 100)}`);
      else if (!notAPage.has(url) && Date.now() - started > 3000) bad.push(`${url}: ${Date.now() - started} ms`);
    }
    assert.deepEqual(bad, []);
    // …and the plain answer is the one the screens know how to read.
    const show = await app.inject({ method: 'GET', url: '/api/show/1' });
    assert.equal(show.statusCode, 503);
    assert.deepEqual(show.json(), { error: 'engines_unavailable' });
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
    db.close();
  }
});

test('while the engines are stopped because a library disk is not connected, a page\'s answer says so with the disk\'s name, not only "the engines are not answering"', async () => {
  // Nov 26: through the whole outage the page routes answered the bare 503 ("GET /api/indexers answered 503 … (TypeError)"
  // every minute), and the pages said the engines were not running. The cause was known: the library disk was away.
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const db = openDb(':memory:');
  const { app, stack } = await buildServer(db, { logger: false });
  try {
    // The start waits for the disk (as `apply` leaves it: phase error, library_disk_missing with the disk's name).
    Object.assign(stack as unknown as { phase: string; error: string }, { phase: 'error', error: 'library_disk_missing: Alder Media' });
    for (const url of ['/api/indexers', '/api/show/1']) {
      const r = await app.inject({ method: 'GET', url });
      assert.equal(r.statusCode, 503, url);
      assert.deepEqual(r.json(), { error: 'engines_unavailable', disk: 'library_disk_missing', name: 'Alder Media' }, url);
    }
    // Another cause is the plain answer, as before.
    Object.assign(stack as unknown as { phase: string; error: string }, { phase: 'error', error: 'vpn_connect_failed' });
    const r = await app.inject({ method: 'GET', url: '/api/indexers' });
    assert.deepEqual(r.json(), { error: 'engines_unavailable' });
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
    db.close();
  }
});

test('POST /api/quiet-all/start with short begins a short break only with the time the question showed; without short, the ordinary stop', async () => {
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  try {
    const start = (payload?: object) => app.inject({ method: 'POST', url: '/api/quiet-all/start', ...(payload ? { payload } : {}) });
    for (const payload of [{ short: true }, { short: true, shownBy: 'tomorrow' }, { short: true, shownBy: null }]) {
      const r = await start(payload);
      assert.equal(r.statusCode, 409);
      assert.deepEqual(r.json(), { error: 'short_no_time' }, JSON.stringify(payload));
    }
    // The ordinary stop (no body, or anything but `short: true`) answers as before: here the engines are down.
    for (const payload of [undefined, {}, { short: 'yes', shownBy: 1 }]) {
      const r = await start(payload);
      assert.deepEqual(r.json(), { error: 'engines_not_ready' }, JSON.stringify(payload));
    }
    assert.deepEqual((await start({ short: true, shownBy: Date.now() + 5 * 3_600_000 })).json(), { error: 'engines_not_ready' });
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
    db.close();
  }
});
