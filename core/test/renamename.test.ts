// The rules for a library disk's new name, checked by Core at the tap (the screen checks the same ones for its button).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameRefusal, rulesRefusal } from '../src/system/renamename.ts';

const ok = (n: string) => nameRefusal(n, { present: 'Main', taken: ['Main', 'Second', 'Backup'], known: ['Main old'] });

test('a name with "/", ":", a quote, points, a leading dot, a number at the end, over 40 characters, or taken by any listed disk is refused; a plain Hebrew name is accepted', () => {
  assert.equal(ok('Alder'), null);
  assert.equal(ok('ספרייה'), null);
  assert.equal(ok('Alder (2024) - films_A.B'), null);
  assert.equal(ok('a/b'), 'name_chars');
  assert.equal(ok('a:b'), 'name_chars');
  assert.equal(ok('a"b'), 'name_chars');
  assert.equal(ok("a'b"), 'name_chars');
  assert.equal(ok('a\tb'), 'name_chars');
  assert.equal(ok('.hidden'), 'name_chars');
  assert.equal(ok(' Alder'), 'name_chars');
  assert.equal(ok('Alder '), 'name_chars');
  assert.equal(ok('Café'), 'name_marks');
  assert.equal(ok('Café'), 'name_marks');
  assert.equal(ok('סִפְרִיָּה'), 'name_marks');
  assert.equal(ok('Alder 2'), 'name_numbered');
  assert.equal(ok('Alder2'), null);
  assert.equal(ok('x'.repeat(41)), 'name_long');
  assert.equal(ok('x'.repeat(40)), null);
  assert.equal(ok(''), 'name_empty');
  assert.equal(ok('main'), 'name_same');
  assert.equal(ok('BACKUP'), 'name_taken');
  assert.equal(ok('Main old'), 'name_taken');
});

test('no list of the Mac\'s disks: no rename (name_unknown)', () => {
  assert.equal(nameRefusal('Alder', { present: 'Main', taken: null }), 'name_unknown');
  // The name's own rules are still said first.
  assert.equal(nameRefusal('a/b', { present: 'Main', taken: null }), 'name_chars');
  assert.equal(rulesRefusal('Alder'), null);
});
