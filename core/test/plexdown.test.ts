import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { plexRoutes } from '../src/routes/plex.ts';

const secrets = { get: () => ({ plexToken: 't', plexClientId: 'c' }), set: () => {} };
const state = { get: () => null, set: () => {} };

/** Plex that does not answer at all (the process gone): every request to it fails to connect. */
function plexSilent() {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  return () => void (globalThis.fetch = real);
}

async function linkWith(plex: { running: boolean; look: string } | null, url = '/api/plex/link?kind=movie&key=4711') {
  const restore = plexSilent();
  const app = Fastify();
  const asked: string[] = [];
  try {
    await plexRoutes(app as never, {
      secrets: secrets as never,
      settings: { get: () => ({}) } as never,
      stack: {} as never,
      state: state as never,
      ...(plex ? { plex: { running: async () => plex.running, look: async () => (asked.push('look'), plex.look as never) } } : {}),
    });
    const r = await app.inject({ method: 'GET', url });
    return { status: r.statusCode, body: r.json() as Record<string, unknown>, asked };
  } finally {
    restore();
    await app.close();
  }
}

test('"Watch in Plex" with Plex not running on the Mac says so, and has the keeper start it', async () => {
  const r = await linkWith({ running: false, look: 'started' });
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { error: 'plex_not_running', starting: true, held: false });
  assert.deepEqual(r.asked, ['look']);
});

test('Plex quit on purpose is said as not running, not being started', async () => {
  const r = await linkWith({ running: false, look: 'held' });
  assert.deepEqual(r.body, { error: 'plex_not_running', starting: false, held: true });
});

test('Plex running but not answering stays "unreachable", and nothing is started', async () => {
  const r = await linkWith({ running: true, look: 'started' });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'plex_unreachable');
  assert.deepEqual(r.asked, []);
});

test('a title looked up by its ids while Plex does not answer is not "not in Plex yet"', async () => {
  const r = await linkWith({ running: false, look: 'waiting' }, '/api/plex/link?kind=movie&tmdb=603&title=X&year=1999');
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { error: 'plex_not_running', starting: true, held: false });
});
