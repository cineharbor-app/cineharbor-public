// The Home card under the health card: the library's room, the whole and each disk (web/src/libraryspace.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { librarySpace, spaceSize } from '../../web/src/libraryspace.ts';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

const TB = 1e12;
const disk = (slug: string, name: string, sizeTb: number, freeTb: number, o: { main?: boolean; mounted?: boolean } = {}) => ({ slug, name, main: !!o.main, mounted: o.mounted ?? true, sizeBytes: sizeTb * TB, freeBytes: freeTb * TB });

test('the whole library is the sum of the connected disks, with the main disk first and the rest by name', () => {
  const s = librarySpace([disk('b', 'Birch', 24, 23.4), disk('main', 'Oak', 24, 6.5, { main: true }), disk('a', 'Ash', 4, 4)])!;
  assert.deepEqual(s.rows.map((r) => r.name), ['Oak', 'Ash', 'Birch']);
  assert.equal(s.total.sizeBytes, 52 * TB);
  assert.equal(Math.round(s.total.usedBytes / 1e9), 18_100);
  assert.equal(spaceSize(s.total.freeBytes), '33.9 TB');
  assert.equal(s.rows[0].level, 'ok');
});

test('a disk that is not connected is said so and left out of the whole; a nearly full disk is tight, then full', () => {
  const s = librarySpace([disk('main', 'Oak', 10, 1.2, { main: true }), disk('b', 'Birch', 10, 0.3), disk('c', 'Cedar', 10, 10, { mounted: false })])!;
  const cedar = s.rows.find((r) => r.name === 'Cedar')!;
  assert.equal(cedar.connected, false);
  assert.equal(s.total.sizeBytes, 20 * TB, 'only the connected ones');
  assert.equal(s.rows[0].level, 'tight');
  assert.equal(s.rows.find((r) => r.name === 'Birch')!.level, 'full');
  assert.equal(librarySpace([]), null);
  assert.equal(librarySpace(undefined), null);
});

test("the card's words, in English and in Hebrew", () => {
  for (const k of ['title', 'whole', 'main', 'used', 'free', 'notConnected', 'summary'] as const) {
    assert.ok(en.space[k] && he.space[k], k);
  }
  assert.match(he.space.used, /\{\{used\}\}.*\{\{size\}\}/);
});
