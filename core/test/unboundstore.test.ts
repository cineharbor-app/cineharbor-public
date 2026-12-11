import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeStore } from './fakestore.ts';

// 0.9.408: the OK of "Put each file in its own episode" handed the store's `get` on by itself (`seasonPlaceOpen(store.get, …)`).
// The real store reads through `this`, so it threw; the owner was told "the engine refused the import", and the tests
// passed, since their store was two loose functions. A store's `get` or `set` is always called on its store, or wrapped
// (`(k) => store.get(k)`), never handed on as a value.

const root = path.resolve(import.meta.dirname, '..', '..');
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : files(path.join(dir, e.name))) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
/** `store.get` / `state.set` (any name ending so, also `opts.state`, `this.store`) not called right there. */
const HANDED_ON = /\b\w*(?:store|state|secrets|settings)\.(?:get|set)\b(?!\s*[(<])/i;

test("no store's `get` or `set` is handed on cut off from its store, anywhere in Core or the page", () => {
  const found: string[] = [];
  for (const f of [...files(path.join(root, 'core', 'src')), ...files(path.join(root, 'web', 'src'))]) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (HANDED_ON.test(line.replace(/\/\/.*$/, ''))) found.push(`${path.relative(root, f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(found, [], 'call it on its store, or wrap it: (k) => store.get(k)');
  // The rule sees the mistake it is for, and not its right forms.
  assert.ok(HANDED_ON.test('if (seasonPlaceOpen(store.get, p.seriesId)) return'));
  assert.ok(HANDED_ON.test('const { n } = f({ get: opts.state.get });'));
  assert.ok(!HANDED_ON.test('seasonPlaceOpen((k) => store.get(k), id); state.get<number>(k); this.store.set(k, v)'));
});

test("the tests' own store is of the real kind: its `get` and `set` cut off from it throw, and what it gives back is a copy", () => {
  const s = new FakeStore({ a: { n: 1 } });
  const { get, set } = s;
  assert.throws(() => get('a'), TypeError);
  assert.throws(() => set('a', 1), TypeError);
  const read = s.get<{ n: number }>('a')!;
  read.n = 2;
  assert.deepEqual(s.get('a'), { n: 1 });
  assert.equal(s.get('none'), null);
  s.set('a', null);
  assert.equal(s.get('a'), null);
});
