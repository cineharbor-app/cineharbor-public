import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { discoveryRoutes } from '../src/routes/discovery.ts';
import { openDb } from '../src/db.ts';
import { DEFAULT_RULES, SettingsStore, type Rules } from '../src/settings.ts';

async function setup() {
  const settings = new SettingsStore(openDb(':memory:'));
  const calls: string[] = [];
  const discovery = { reevaluate: () => calls.push('reevaluate'), addApproved: async () => void calls.push('addApproved') };
  const app = Fastify();
  await app.register(discoveryRoutes, { discovery: discovery as never, secrets: {} as never, settings, priority: {} as never });
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/rules', payload });
  return { app, settings, calls, put };
}
const copy = (r: Rules): Rules => JSON.parse(JSON.stringify(r));

test('rules saved from a page that loaded before discovery was switched off elsewhere are refused, and nothing is added', async () => {
  const { app, settings, calls, put } = await setup();
  const pageLoaded = settings.get().rules; // movies on
  // Another device switches movie discovery off.
  settings.update({ rules: { ...pageLoaded, movies: { ...pageLoaded.movies, enabled: false } } });
  // This page toggles one genre chip and saves its whole (old) draft.
  const draft = copy(pageLoaded);
  draft.tv.excludedGenres = [...draft.tv.excludedGenres, 16];
  const res = await put({ ...draft, expected: pageLoaded });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'rules_changed');
  assert.equal(settings.get().rules.movies.enabled, false);
  assert.deepEqual(calls, []);
  await app.close();
});

test('rules saved from an up-to-date page are stored and the skipped titles judged again', async () => {
  const { app, settings, calls, put } = await setup();
  const base = settings.get().rules;
  const draft = copy(base);
  draft.movies.minImdbRating = 7.5;
  const res = await put({ ...draft, expected: JSON.parse(JSON.stringify(base)) });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().rules.movies.minImdbRating, 7.5);
  assert.equal('expected' in (settings.get().rules as object), false);
  assert.deepEqual(calls, ['reevaluate', 'addApproved']);
  // A page without a base (an older one) is still taken as before.
  assert.equal((await put(copy(DEFAULT_RULES))).statusCode, 200);
  await app.close();
});

// A page loaded before the rule by original language knows nothing of `excludedLanguages`: its draft and its
// `expected` come without it.
const fromBefore = (r: Rules) => {
  const c = copy(r) as unknown as { movies: Record<string, unknown>; tv: Record<string, unknown> };
  delete c.movies.excludedLanguages;
  delete c.tv.excludedLanguages;
  return c as unknown as Rules;
};

test('a save from a page from before the language rule is not refused as changed elsewhere because of it', async () => {
  const { app, settings, calls, put } = await setup();
  const stored = copy(settings.get().rules);
  stored.movies.excludedLanguages = ['zh', 'cn'];
  stored.tv.excludedLanguages = ['hi'];
  settings.update({ rules: stored });
  const draft = fromBefore(stored);
  draft.movies.minImdbRating = 7;
  const res = await put({ ...draft, expected: fromBefore(stored) });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().rules.movies.minImdbRating, 7);
  assert.deepEqual(calls, ['reevaluate', 'addApproved']);
  await app.close();
});

test('a save from a page from before the language rule keeps the stored languages of each kind', async () => {
  const { app, settings, put } = await setup();
  const stored = copy(settings.get().rules);
  stored.movies.excludedLanguages = ['zh', 'cn'];
  stored.tv.excludedLanguages = ['hi'];
  settings.update({ rules: stored });
  // Without `expected` (older pages) and with it (from 0.9.234 on).
  for (const body of [fromBefore(stored), { ...fromBefore(stored), expected: fromBefore(stored) }]) {
    assert.equal((await put(body)).statusCode, 200);
    assert.deepEqual(settings.get().rules.movies.excludedLanguages, ['zh', 'cn']);
    assert.deepEqual(settings.get().rules.tv.excludedLanguages, ['hi']);
  }
  await app.close();
});

test('an install whose rules were stored before the language rule excludes no language', async () => {
  const { app, settings } = await setup();
  settings.update({ rules: fromBefore(DEFAULT_RULES) });
  assert.deepEqual(settings.get().rules.movies.excludedLanguages, []);
  assert.deepEqual(settings.get().rules.tv.excludedLanguages, []);
  await app.close();
});

test('a save that names no rules to compare with is stored, as before the language rule', async () => {
  const { app, settings, put } = await setup();
  const draft = copy(settings.get().rules);
  draft.movies.minImdbRating = 7.3;
  // The page sends the rules its draft began from, or leaves them out; a body with `expected: null` was always a
  // plain save, and stays one.
  const res = await put({ ...draft, expected: null });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().rules.movies.minImdbRating, 7.3);
  await app.close();
});

test('excluded languages are stored lower-cased and once each', async () => {
  const { app, settings, put } = await setup();
  const draft = copy(settings.get().rules);
  draft.movies.excludedLanguages = ['ZH', 'cn', 'zh'];
  const res = await put({ ...draft, expected: settings.get().rules });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(settings.get().rules.movies.excludedLanguages, ['zh', 'cn']);
  assert.deepEqual(res.json().movies.excludedLanguages, ['zh', 'cn']);
  await app.close();
});

test('a list of languages that is not a short list of codes is refused, and nothing is stored or judged again', async () => {
  const { app, settings, calls, put } = await setup();
  const before = copy(settings.get().rules);
  const bad: unknown[] = ['zh', ['Chinese'], ['z'], ['zhon'], ['z1'], [7], [null], Array.from({ length: 61 }, (_, i) => `a${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`)];
  for (const list of bad) {
    for (const kind of ['movies', 'tv'] as const) {
      const draft = copy(before) as unknown as Record<string, Record<string, unknown>>;
      draft[kind].excludedLanguages = list;
      const res = await put({ ...draft, expected: before });
      assert.equal(res.statusCode, 400, `${kind} ${JSON.stringify(list)}`);
      assert.equal(res.json().error, 'bad_request');
    }
  }
  // 60 codes are still taken.
  const draft = copy(before);
  draft.tv.excludedLanguages = Array.from({ length: 60 }, (_, i) => `a${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
  assert.deepEqual(settings.get().rules, before);
  assert.deepEqual(calls, []);
  assert.equal((await put({ ...draft, expected: before })).statusCode, 200);
  assert.equal(settings.get().rules.tv.excludedLanguages.length, 60);
  await app.close();
});

test('a save with the films or the shows part missing is refused: it is never read as "back to the defaults"', async () => {
  const { app, settings, calls, put } = await setup();
  const stored = copy(settings.get().rules);
  stored.movies.excludedLanguages = ['zh', 'cn'];
  stored.movies.minImdbRating = 7.3;
  stored.tv.excludedLanguages = ['hi'];
  assert.equal((await put({ ...stored, expected: settings.get().rules })).statusCode, 200);
  calls.length = 0;
  const before = copy(settings.get().rules);
  // No page sends any of these (a script, a broken client): each used to be stored, and the part that was
  // missing went back to its defaults, its list of languages with it.
  const { movies: _m, ...noMovies } = copy(before);
  const { tv: _t, ...noTv } = copy(before);
  const bad: unknown[] = [{ ...copy(before), movies: null }, { ...copy(before), tv: 5 }, { ...copy(before), tv: [] }, noMovies, noTv, {}];
  for (const body of bad) {
    const res = await put(body as object);
    assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(res.json().error, 'bad_request');
  }
  assert.deepEqual(settings.get().rules, before);
  assert.deepEqual(calls, []);
  await app.close();
});
