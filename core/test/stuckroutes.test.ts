import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { RULE, STUCK_KEY, readStuck as readRecord, type Stuck } from '../src/engines/stuck.ts';
import { readStuck } from '../../web/src/homereads.ts';
import { slowBecauseOfSources } from '../../web/src/homecard.ts';
import { autoIn, searchQuestion } from '../../web/src/stuckwords.ts';
import en from '../../web/src/i18n/en.ts';

// Home's "downloads with no source" through the real server (core/src/server.ts: GET /api/downloads/stuck, POST
// /api/downloads/stuck/search), its real store (SQLite) and the page's own reader and words: what the card says, what
// the question says and what the button does are one count, end to end.
const H = 3_600_000;
const hashOf = (n: number) => n.toString(16).padStart(2, '0').repeat(20);
const t = (key: string, o: Record<string, unknown> = {}) =>
  Object.entries(o).reduce((s, [k, v]) => s.replaceAll(`{{${k}}}`, String(v)), key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)[k], en) as string);

test('the real routes give the card, the question and the button one count, and the button saves exactly the searches the question named', async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  const state = new StateStore(db);
  const now = Date.now();
  const clock = (cat: string, o: Partial<Stuck['watch'][string]> = {}) => ({ p: 0.4, at: now - 5 * H, still: 5 * H, seen: now, none: true, act: true, cat, ...o });
  // Sixteen wait: fifteen the engines follow (one of them a day and a half into its two days), and a whole-show pack.
  const watch = Object.fromEntries([...Array(15).keys()].map((n) => [hashOf(n), clock(n % 2 ? 'tv' : 'movies')]));
  watch[hashOf(0)] = clock('movies', { still: 36 * H, lim: RULE.limitMs, item: 'movie:7' });
  watch[hashOf(99)] = clock('cineharbor-packs');
  state.set(STUCK_KEY, { watch, jobs: [], done: [], tried: {}, ours: [], lastAuto: now, lastPass: { at: now, by: 'auto', looked: 15, queued: 0 }, slow: { at: now, on: true } } satisfies Stuck);

  // The page's own reader (its shape check with it) against the real route.
  const get = async (url: string) => {
    const r = await app.inject({ method: 'GET', url });
    return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
  };
  const view = await readStuck(get);
  assert.equal(view.count, 16);
  assert.equal(view.searchable, 15);
  assert.deepEqual(view.left, { pack: 1 });
  assert.match(searchQuestion(view, t), /^Look for another version of 15 of the 16 downloads[^\n]*\n1 cannot be searched for: a whole-show pack/);
  // The speed line: Core's limit with its fresh verdict; the page says the words beside a slow speed only.
  assert.equal(view.slowUnder, RULE.slowBytes);
  assert.equal(slowBecauseOfSources(0.2 * 1024 ** 2, view.slowUnder), true);
  assert.equal(slowBecauseOfSources(78.2 * 1024 ** 2, view.slowUnder), false);
  // The look that saved no search: the first automatic search is due when the film's two days are up (12 hours).
  assert.equal(autoIn(view.autoInMs, t), 'Automatic search in about 12 hours');
  assert.equal(autoIn(view.rows.find((r) => r.hash === hashOf(0))?.autoInMs, t), 'Automatic search in about 12 hours', "the film's own row says it too");

  const res = await app.inject({ method: 'POST', url: '/api/downloads/stuck/search' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().queued, view.searchable, 'the button saved as many searches as the question said');
  assert.equal(readRecord(state).jobs.length, 15);
  // Read again: all fifteen are in a search, and the count still adds up.
  const after = await readStuck(get);
  assert.deepEqual([after.count, after.searchable, after.left], [16, 0, { pack: 1, job: 15 }]);

  // Paused: the button is refused with nothing saved, the speed is slow because of the pause, and no time is promised.
  state.set('downloads.paused', { at: new Date(now).toISOString() });
  const refused = await app.inject({ method: 'POST', url: '/api/downloads/stuck/search' });
  assert.deepEqual([refused.statusCode, refused.json().error], [409, 'downloads_paused']);
  const paused = await readStuck(get);
  assert.deepEqual([paused.slowUnder, paused.autoInMs], [null, null]);

  await app.close();
  db.close();
});

test('the real route looks for another version of one download when asked by its hash, once, and refuses one it cannot search for with a plain code', async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  const state = new StateStore(db);
  const now = Date.now();
  const clock = (cat: string) => ({ p: 0.4, at: now - 5 * H, still: 5 * H, seen: now, none: true, act: true, cat });
  state.set(STUCK_KEY, { watch: { [hashOf(1)]: clock('tv'), [hashOf(2)]: clock('movies'), [hashOf(3)]: clock('cineharbor-packs') }, jobs: [], done: [], tried: {}, ours: [] } satisfies Stuck);
  const post = (body: unknown) => app.inject({ method: 'POST', url: '/api/downloads/stuck/search', payload: body as object });

  const one = await post({ hashes: [hashOf(1)] });
  assert.equal(one.statusCode, 200);
  assert.deepEqual([one.json().queued, one.json().already], [1, 0]);
  assert.deepEqual(readRecord(state).jobs.map((j) => j.olds), [[hashOf(1)]], 'only the one asked for');
  // The same tap again: nothing more is saved, and it is said as already under way.
  const again = await post({ hashes: [hashOf(1)] });
  assert.deepEqual([again.statusCode, again.json().queued, again.json().already], [200, 0, 1]);
  assert.equal(readRecord(state).jobs.length, 1);

  const pack = await post({ hashes: [hashOf(3)] });
  assert.deepEqual([pack.statusCode, pack.json().error, pack.json().left], [409, 'not_searchable', 'pack']);
  const gone = await post({ hashes: [hashOf(9)] });
  assert.deepEqual([gone.statusCode, gone.json().error], [409, 'not_stuck']);
  const bad = await post({ hashes: 'all' });
  assert.deepEqual([bad.statusCode, bad.json().error], [400, 'hashes']);
  assert.equal(readRecord(state).jobs.length, 1, 'nothing saved by a refused tap');

  // The button for all, with no body, still takes the rest.
  const rest = await app.inject({ method: 'POST', url: '/api/downloads/stuck/search' });
  assert.deepEqual([rest.statusCode, rest.json().queued], [200, 1]);

  state.set('downloads.paused', { at: new Date(now).toISOString() });
  const paused = await post({ hashes: [hashOf(2)] });
  assert.deepEqual([paused.statusCode, paused.json().error], [409, 'downloads_paused']);

  await app.close();
  db.close();
});
