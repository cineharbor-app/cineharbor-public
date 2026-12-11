import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankByTitle, titleScore } from '../src/discovery/rank.ts';

test('search: the title typed comes first', () => {
  const r = rankByTitle(['The Arcade', 'Arcade Pit', 'Star Trek: Starfleet Academy', 'Star Trek', 'Police Academy'], 'Star Trek Academy', (x) => [x]);
  assert.equal(r[0], 'Star Trek: Starfleet Academy');
  assert.deepEqual(r.slice(-2), ['The Arcade', 'Arcade Pit']);
});

test('search: an exact title beats a longer one', () => {
  assert.ok(titleScore('Dexter', 'Dexter') > titleScore('Dexter', 'Dexter: New Blood'));
  assert.equal(rankByTitle(['Dexter: Original Sin', 'Dexter'], 'dexter', (x) => [x])[0], 'Dexter');
});

test('search: keeps engine order on ties', () => {
  assert.deepEqual(rankByTitle(['B', 'A'], 'zzz', (x) => [x]), ['B', 'A']);
});
