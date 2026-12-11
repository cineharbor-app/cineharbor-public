import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { libraryRoutes } from '../src/routes/library.ts';
import { followedOnly } from '../src/engines/follow.ts';

// A season numbered by the shows engine with a two-part pilot as E01 and E02 has 16 episodes; the release and Plex
// count 15. Every file is in the library and Plex shows each one rightly, but E16 stays "Missing" for ever and is
// searched for at every round. The owner stops looking for it from the show's page. Titles are made up.

async function setup(put: (p: string, b: unknown) => Promise<unknown>) {
  const puts: { path: string; body: unknown }[] = [];
  const sonarr = { put: async (p: string, b: unknown) => (puts.push({ path: p, body: b }), put(p, b)) };
  const stack = { engines: () => ({ sonarr, radarr: sonarr }), status: async () => ({ phase: 'ready' }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never });
  const follow = (payload: unknown) => app.inject({ method: 'POST', url: '/api/episodes/follow', payload: payload as never });
  return { app, puts, follow };
}

test('"Stop looking for this episode" sets the episode not followed in the shows engine, and "Look for it again" follows it again', async () => {
  const { app, puts, follow } = await setup(async () => ({}));
  const off = await follow({ episodeIds: [916], followed: false });
  assert.equal(off.statusCode, 200);
  assert.deepEqual(off.json(), { ok: true, followed: false, episodeIds: [916] });
  const on = await follow({ episodeIds: [916], followed: true });
  assert.equal(on.statusCode, 200);
  await app.close();
  assert.deepEqual(puts, [
    { path: '/episode/monitor', body: { episodeIds: [916], monitored: false } },
    { path: '/episode/monitor', body: { episodeIds: [916], monitored: true } },
  ]);
});

test('two taps, or two devices, on "Stop looking" both answer ok and leave the episode not followed', async () => {
  const { app, puts, follow } = await setup(async () => ({}));
  const [a, b] = await Promise.all([follow({ episodeIds: [916], followed: false }), follow({ episodeIds: [916, 916], followed: false })]);
  await app.close();
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  assert.ok(puts.every((p) => JSON.stringify(p.body) === JSON.stringify({ episodeIds: [916], monitored: false })));
});

test('a shows engine that does not take the change is said so, and nothing is said as done', async () => {
  const { app, follow } = await setup(async () => {
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  });
  const r = await follow({ episodeIds: [916], followed: false });
  await app.close();
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.json(), { error: 'engine_silent' });
});

test('a request without episodes, or without a yes or no, is refused before the engine is asked', async () => {
  const { app, puts, follow } = await setup(async () => ({}));
  for (const p of [{ episodeIds: [], followed: false }, { episodeIds: [916] }, { episodeIds: ['x'], followed: true }, { episodeIds: [0], followed: true }]) assert.equal((await follow(p)).statusCode, 400);
  await app.close();
  assert.equal(puts.length, 0);
});

test("an episode the owner stopped looking for is left out of CineHarbor's own searches; one not read stays in", () => {
  const eps = [
    { id: 915, monitored: true },
    { id: 916, monitored: false },
  ];
  assert.deepEqual(followedOnly([915, 916, 917], eps), [915, 917]);
});
