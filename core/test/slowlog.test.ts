import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-slowlog-'));
process.env.DOCKER_HOST = 'unix:///nonexistent.sock';

/** The server with a log kept in memory, and `fetch` replaced for the test's time. */
async function withServer(fetchAs: typeof fetch, run: (app: import('fastify').FastifyInstance, lines: () => string[]) => Promise<void>) {
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchAs;
  const db = openDb(':memory:');
  const written: string[] = [];
  const { app } = await buildServer(db, { logger: { level: 'info', stream: { write: (l: string) => void written.push(l) } } as never });
  try {
    await app.ready();
    await run(app, () => written.map((l) => String((JSON.parse(l) as { msg?: string }).msg ?? '')));
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
    db.close();
  }
}

/** A fetch that takes the connection and never answers, until the caller's own limit ends it. */
const silentFetch = ((_url: unknown, init?: RequestInit) =>
  new Promise((_, reject) => {
    const signal = init?.signal;
    const stop = () => reject(signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
  })) as typeof fetch;

test('an engine that hangs up in the middle, or runs into its time limit, is the plain "engines unavailable" and never a raw server error', async () => {
  for (const failure of [
    () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }),
    () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }),
  ]) {
    await withServer((async () => Promise.reject(failure())) as typeof fetch, async (app) => {
      // One that uses the quick path and one that does not (a search of the sites: work on purpose, left as it is).
      for (const url of ['/api/show/1', '/api/releases?movieId=1']) {
        const res = await app.inject({ method: 'GET', url });
        assert.equal(res.statusCode, 503, `${url}: ${res.body.slice(0, 120)}`);
        assert.deepEqual(res.json(), { error: 'engines_unavailable' });
      }
    });
  }
});

test('an error a route threw on purpose keeps its own status', async () => {
  await withServer((async () => new Response('{"message":"NotFound"}', { status: 404 })) as typeof fetch, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/movie/1' });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: 'not_found' });
  });
});

test('a request that ended 5xx is logged once with its method, the route as a pattern and its time: never the address with its id or its query', async () => {
  const hungUp = (async () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }))) as typeof fetch;
  await withServer(hungUp, async (app, lines) => {
    await app.inject({ method: 'GET', url: '/api/show/4321?title=A+Private+Name' });
    const mine = lines().filter((l) => l.includes('/api/show'));
    assert.equal(mine.length, 1, mine.join(' | '));
    assert.match(mine[0], /^Request: GET \/api\/show\/:id answered 503 after \d+ ms \(TypeError\)$/);
    assert.ok(!lines().some((l) => /4321|Private/.test(l)), 'no id and no query in the log');
    // A quick, good answer is not logged.
    await app.inject({ method: 'GET', url: '/api/version' });
    assert.ok(!lines().some((l) => l.includes('/api/version')));
  });
});

test('a request that took more than two seconds is logged once, also when it answered well', async () => {
  await withServer(silentFetch, async (app, lines) => {
    const res = await app.inject({ method: 'GET', url: '/api/activity?x=secret-word' });
    assert.equal(res.statusCode, 200);
    const mine = lines().filter((l) => l.startsWith('Request: '));
    assert.equal(mine.length, 1, mine.join(' | '));
    assert.match(mine[0], /^Request: GET \/api\/activity answered 200 after \d{4,5} ms$/);
    assert.ok(!lines().some((l) => l.includes('secret-word')));
  });
});

test("the log line of a failed request holds nothing of the engine's own answer or address: the method, the pattern, the status, the time and the error's name", async () => {
  const answer = (async () => new Response('{"message":"Could not find Made Up Title (2020) at /Volumes/A Disk/Movies"}', { status: 500 })) as typeof fetch;
  await withServer(answer, async (app, lines) => {
    const res = await app.inject({ method: 'GET', url: '/api/movie/7?note=Other%20Words' });
    assert.ok(res.statusCode >= 500);
    const mine = lines().filter((l) => l.startsWith('Request: '));
    assert.equal(mine.length, 1);
    assert.match(mine[0], /^Request: GET \/api\/movie\/:id answered 5\d\d after \d+ ms \([A-Za-z]+\)$/);
    assert.doesNotMatch(mine[0], /Made Up|A Disk|127\.0\.0\.1|Other/);
  });
});

test("an error a route threw on purpose keeps its own status also when it looks like an engine's time limit", async () => {
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  try {
    // A route of the test's own, added before the server is ready: it refuses on purpose, with an error that has the
    // shape of a time limit and of a broken connection.
    app.get('/api/test-own-refusal', async () => {
      throw Object.assign(new Error('own_reason'), { statusCode: 409, name: 'TimeoutError', cause: { code: 'ECONNRESET' } });
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/test-own-refusal' });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: 'own_reason' });
  } finally {
    await app.close();
    db.close();
  }
});
