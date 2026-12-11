import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Core restarts several times a day (every update). The pages' kept answers lived in memory only, so after each
// restart every page (Home, Movies, TV Shows, Recently watched) sat grey until the engines and Plex answered. They are
// now written to the data folder and brought back at the start (engines/keptdisk.ts).

const { KeptAnswers, marked } = await import('../src/engines/kept.ts');
const { KeptDisk } = await import('../src/engines/keptdisk.ts');
const { keptShapeNumbers } = await import('../src/engines/keptshape.ts');

const base = path.join(process.env.TMPDIR ?? os.tmpdir(), 'ch-keptdisk-');
const freshDir = () => path.join(fs.mkdtempSync(base), 'kept');
const slow = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const ROUTE = 'GET /api/library/:kind';

/** A Core: its memory over the folder, as `buildServer` makes it. */
function core(dir: string, o: { shapes?: Record<string, number>; maxBytes?: number; writeEveryMs?: number; now?: () => number } = {}) {
  const disk = new KeptDisk({ dir, shapes: o.shapes, maxBytes: o.maxBytes, writeEveryMs: o.writeEveryMs ?? 0, now: o.now });
  const kept = new KeptAnswers(o.now ?? Date.now, { staleAfterMs: 15_000, quietGapMs: 0 }, false, disk);
  return { disk, kept };
}

test('after a restart, a page is drawn within a second from the answer kept before it, said as from before the restart, and the fresh one follows', async () => {
  const dir = freshDir();
  const before = core(dir);
  await before.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  await before.disk.settled();

  // The restart: a new Core over the same folder; the engines now take five seconds.
  const after = core(dir);
  const t = Date.now();
  const s = await after.kept.serve(ROUTE, 'movie', () => slow(5_000, ['A Made Up Film', 'Another Film']));
  assert.ok(Date.now() - t < 1_800, `answered after ${Date.now() - t} ms`);
  assert.deepEqual(s.value, ['A Made Up Film']);
  assert.equal(s.stale?.restarted, true);
  assert.equal(s.stale?.failed, false);
  // Its marks for the page: a list keeps its shape, the marks are headers.
  const headers: Record<string, string> = {};
  marked({ header: (k: string, v: string) => (headers[k] = v) }, s);
  assert.equal(headers['x-cineharbor-stale'], '1');
  assert.equal(headers['x-cineharbor-restarted'], '1');
  assert.deepEqual(marked({ header: () => {} }, { value: { list: [] as string[] }, stale: s.stale }), { list: [], stale: true, asOf: headers['x-cineharbor-as-of'], restarted: true });

  // The refresh ends: the next look has the fresh answer, no longer said as from before.
  await slow(4_500, null);
  const next = await after.kept.serve(ROUTE, 'movie', () => slow(5_000, ['a later answer']));
  assert.ok(Array.isArray(next.value) && next.value.includes('Another Film'));
  assert.equal(next.stale?.restarted, undefined);
});

test('after an update, the answers whose shape did not change are brought back; a route whose shape number changed loses only its own files', async () => {
  const dir = freshDir();
  const before = core(dir);
  await before.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  await before.kept.serve('GET /api/plex/history', '', async () => ({ list: ['A film watched'], heard: true }));
  await before.disk.settled();
  assert.equal(fs.readdirSync(dir).length, 2);

  // The new version changed the shape of Recently watched only.
  const shapes = { ...keptShapeNumbers(), 'GET /api/plex/history': keptShapeNumbers()['GET /api/plex/history'] + 1 };
  const after = core(dir, { shapes });
  assert.equal(after.disk.stats.restored, 1);
  assert.equal(fs.readdirSync(dir).length, 1);
  const s = await after.kept.serve(ROUTE, 'movie', () => slow(5_000, ['fresh']));
  assert.deepEqual(s.value, ['A Made Up Film']);
  assert.equal(s.stale?.restarted, true);
  // Nothing to show at once for the other: the first look waits for Plex, as before.
  const h = await after.kept.serve('GET /api/plex/history', '', () => slow(1_500, { list: ['fresh'], heard: true }));
  assert.deepEqual(h.value, { list: ['fresh'], heard: true });
});

test('a file of the first form (a version tag, no shape number) is dropped', async () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const c0 = core(dir);
  await c0.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  await c0.disk.settled();
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const f = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ v: 1, version: '0.9.284', key: f.key, route: f.route, at: f.at, savedAt: f.savedAt, value: f.value }));
  assert.equal(core(dir).disk.stats.restored, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the answers on disk never pass the size cap: the least recently written go first, and one too big alone is not written', async () => {
  const dir = freshDir();
  const one = 'x'.repeat(400);
  const TITLE = 'GET /api/movie/:id';
  const c = core(dir, { maxBytes: 1_200 });
  for (const kind of ['a', 'b', 'c']) {
    await c.kept.serve(TITLE, kind, async () => one);
    await c.disk.settled();
    await slow(5, null);
  }
  // Each file is about 500 bytes: two fit, the first written went.
  assert.equal(fs.readdirSync(dir).length, 2);
  const after = core(dir, { maxBytes: 1_200 });
  const keys = [...['a', 'b', 'c']].filter((k) => (after.kept as unknown as { entries: Map<string, unknown> }).entries.has(`${TITLE} ${k}`));
  assert.deepEqual(keys, ['b', 'c']);
  await after.kept.serve(TITLE, 'big', async () => 'y'.repeat(5_000));
  await after.disk.settled();
  assert.equal(fs.readdirSync(dir).length, 2);

  // A folder that holds more than the cap (a cap made smaller) is brought down to it at the start, newest kept.
  const smaller = core(dir, { maxBytes: 700 });
  assert.equal(smaller.disk.stats.restored, 1);
  assert.equal(fs.readdirSync(dir).length, 1);
});

test('an answer is written at most once a minute per page: what came meanwhile is written at the end of that minute', async () => {
  const dir = freshDir();
  const c = core(dir, { writeEveryMs: 400 });
  for (let i = 1; i <= 5; i++) await c.kept.serve('GET /api/movie/:id', '7', async () => [`answer ${i}`]);
  await c.disk.settled();
  assert.equal(c.disk.stats.writes, 1);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).value, ['answer 1']);
  await slow(550, null);
  await c.disk.settled();
  assert.equal(c.disk.stats.writes, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).value, ['answer 5']);
  // No new answer: nothing more is written.
  await slow(500, null);
  assert.equal(c.disk.stats.writes, 2);
});

test('after the owner changed something, no answer from before it comes back after a restart', async () => {
  const dir = freshDir();
  const c = core(dir, { writeEveryMs: 60_000 });
  await c.kept.serve(ROUTE, 'movie', async () => ['A download just removed']);
  await c.disk.settled();
  assert.equal(fs.readdirSync(dir).length, 1);
  c.kept.changed();
  await c.disk.settled();
  assert.equal(fs.readdirSync(dir).length, 0);
  const after = core(dir);
  assert.equal(after.disk.stats.restored, 0);
});

test('a change while an answer is being written: that answer does not stay on disk', async () => {
  const dir = freshDir();
  const c = core(dir);
  await c.kept.serve(ROUTE, 'movie', async () => ['from before the change']);
  c.kept.changed();
  await c.disk.settled();
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0);
});

test("an engine's own answer (stopped on purpose) drops the kept one from disk too", async () => {
  const dir = freshDir();
  const c = core(dir);
  await c.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  await c.disk.settled();
  await assert.rejects(c.kept.serve(ROUTE, 'movie', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))));
  await c.disk.settled();
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('only the pages chosen are written to disk: the engines card is not', async () => {
  const dir = freshDir();
  const c = core(dir);
  await c.kept.serve('GET /api/stack/status', '', async () => ({ dockerRunning: true, containers: [] }));
  await c.kept.serve('GET /api/plex/history', '', async () => ({ list: [], heard: true }));
  await c.disk.settled();
  const routes = fs.readdirSync(dir).map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).route);
  assert.deepEqual(routes, ['GET /api/plex/history']);
});

test('an answer older than twelve hours, or a file that cannot be read, is not brought back', async () => {
  const dir = freshDir();
  let now = Date.parse('2026-11-18T08:00:00Z');
  const c = core(dir, { now: () => now });
  await c.kept.serve(ROUTE, 'movie', async () => ['old']);
  await c.disk.settled();
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'left.json.123.tmp'), '{}');
  now += 13 * 60 * 60_000;
  const after = core(dir, { now: () => now });
  assert.equal(after.disk.stats.restored, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a data folder that cannot be written to changes nothing for the pages', async () => {
  const parent = fs.mkdtempSync(base);
  const dir = path.join(parent, 'kept');
  fs.writeFileSync(dir, 'a file where the folder should be');
  const c = core(dir);
  const s = await c.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  await c.disk.settled();
  assert.deepEqual(s.value, ['A Made Up Film']);
  assert.equal(c.disk.stats.writes, 0);
});

test('an answer dropped while its file is being written does not come back when the write ends', async () => {
  const dir = freshDir();
  const c = core(dir);
  await c.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  // The write is on its way (it began when the answer was kept): the engine's own answer drops it now.
  c.disk.drop(`${ROUTE} movie`);
  await c.disk.settled();
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.json')), []);
  assert.equal(c.disk.size().files, 0);
  assert.equal(core(dir).disk.stats.restored, 0);
});

test('an answer that did not change is not written again, and the big lists are written at most every five minutes', async () => {
  const dir = freshDir();
  // The pages' minute here is 300 ms, the big lists' five minutes 1500 ms.
  const disk = new KeptDisk({ dir, writeEveryMs: 300, bigListEveryMs: 1_500 });
  const kept = new KeptAnswers(Date.now, { staleAfterMs: 15_000, quietGapMs: 0 }, false, disk);
  await kept.serve('GET /api/movie/:id', '7', async () => ({ title: 'A Made Up Film' }));
  await disk.settled();
  assert.equal(disk.stats.writes, 1);
  // The same answer again after its minute: nothing written.
  await slow(350, null);
  await kept.serve('GET /api/movie/:id', '7', async () => ({ title: 'A Made Up Film' }));
  await slow(350, null);
  await disk.settled();
  assert.equal(disk.stats.writes, 1);

  // A big list: written once, then a changed one only after its five minutes, not after the pages' one.
  await kept.serve(ROUTE, 'movie', async () => ({ list: ['one'], notKnown: [] }));
  await disk.settled();
  assert.equal(disk.stats.writes, 2);
  await kept.serve(ROUTE, 'movie', async () => ({ list: ['one', 'two'], notKnown: [] }));
  await slow(500, null);
  await disk.settled();
  assert.equal(disk.stats.writes, 2);
  await slow(1_200, null);
  await disk.settled();
  assert.equal(disk.stats.writes, 3);
});

test('only the known kinds of the library lists are written to disk', async () => {
  const dir = freshDir();
  const c = core(dir);
  await c.kept.serve(ROUTE, 'movie', async () => ['a film']);
  await c.kept.serve(ROUTE, 'tv', async () => ['a show']);
  await c.kept.serve(ROUTE, 'something-else', async () => ['?']);
  await c.disk.settled();
  const keys = fs.readdirSync(dir).map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).key).sort();
  assert.deepEqual(keys, [`${ROUTE} movie`, `${ROUTE} tv`]);
});

test('an answer from before the restart that no refresh replaced is not given once it is twelve hours old', async () => {
  const dir = freshDir();
  let now = Date.parse('2026-11-18T08:00:00Z');
  const c = core(dir, { now: () => now });
  await c.kept.serve(ROUTE, 'movie', async () => ['A Made Up Film']);
  await c.disk.settled();
  now += 11 * 60 * 60_000;
  const after = core(dir, { now: () => now });
  const silent = () => Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  // Eleven hours old: given, said as from before the restart (its refresh failed).
  const s = await after.kept.serve(ROUTE, 'movie', silent);
  assert.deepEqual(s.value, ['A Made Up Film']);
  assert.equal(s.stale?.restarted, true);
  // The engines stay silent for more than an hour more: no longer given, the page says the engine does not answer.
  now += 2 * 60 * 60_000;
  await assert.rejects(after.kept.serve(ROUTE, 'movie', silent), /timeout/);
});
