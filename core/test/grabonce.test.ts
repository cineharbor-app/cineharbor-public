import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { libraryRoutes } from '../src/routes/library.ts';
import { HttpError } from '../src/engines/http.ts';

// A version picked by hand: Sonarr/Radarr fetch its .torrent (through Prowlarr, seconds, sometimes more than
// a minute). A second tap, or a retry after a timeout, must not grab it again (for the private site: the same .torrent
// taken twice, a second quota slot).

async function setup(post: (p: string) => Promise<unknown>) {
  const posts: string[] = [];
  const engine = { post: async (p: string, b: { guid: string }) => (posts.push(b.guid), post(p)) };
  const stack = { engines: () => ({ sonarr: engine, radarr: engine }), status: async () => ({ phase: 'ready' }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never });
  const grab = (guid: string) => app.inject({ method: 'POST', url: '/api/releases/grab', payload: { kind: 'movie', guid, indexerId: 1, movieId: 42 } });
  return { app, posts, grab };
}

test('two taps on the same version while the first is still on its way grab it once, and both answer ok', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const { app, posts, grab } = await setup(() => gate);
  const first = grab('g1');
  await new Promise((r) => setTimeout(r, 20));
  const second = grab('g1');
  await new Promise((r) => setTimeout(r, 20));
  open();
  const [a, b] = await Promise.all([first, second]);
  await app.close();
  assert.deepEqual(posts, ['g1']);
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
});

test('a grab that timed out answers "on its way", and a retry does not send it again; a grab that failed outright can be tried again', async () => {
  let fail: 'timeout' | 'refused' | null = 'timeout';
  const { app, posts, grab } = await setup(async () => {
    if (fail === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    if (fail === 'refused') throw new Error('HTTP 400 /release: release not found');
  });
  const late = await grab('g2');
  assert.equal(late.statusCode, 202);
  assert.deepEqual(late.json(), { ok: true, pending: true, paused: false });
  fail = null;
  assert.equal((await grab('g2')).statusCode, 202, 'still on its way: not sent again');
  fail = 'refused';
  assert.equal((await grab('g3')).statusCode, 500);
  fail = null;
  assert.equal((await grab('g3')).statusCode, 200);
  await app.close();
  assert.deepEqual(posts, ['g2', 'g3', 'g3']);
});

test('an engine error whose text says "timed out" is a failure, not "on its way", and a retry is sent', async () => {
  let fail = true;
  const { app, posts, grab } = await setup(async () => {
    if (fail) throw new HttpError(500, 'Unable to connect to the download client: The operation has timed out.', 'http://sonarr/api/v3/release');
  });
  assert.equal((await grab('g4')).statusCode, 500);
  fail = false;
  assert.equal((await grab('g4')).statusCode, 200);
  await app.close();
  assert.deepEqual(posts, ['g4', 'g4']);
});

test('a version grabbed, cancelled and picked again within minutes is sent again', async () => {
  const { app, posts, grab } = await setup(async () => {});
  assert.equal((await grab('g5')).statusCode, 200);
  assert.equal((await grab('g5')).statusCode, 200);
  await app.close();
  assert.deepEqual(posts, ['g5', 'g5']);
});
