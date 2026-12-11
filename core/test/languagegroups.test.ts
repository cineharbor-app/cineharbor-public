import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANGUAGE_GROUPS, groupOn, toggleGroup, originalLanguageName } from '../../web/src/languages.ts';
import { LANGUAGE_CODE } from '../src/discovery/rules.ts';

// The chips of "Original languages not downloaded automatically" (web/src/languages.ts): no React, so it runs here.
const group = (en: string) => LANGUAGE_GROUPS.find((g) => g.en === en)!;
const chinese = group('Chinese');
const indian = group('Indian languages');

test('the language chips are the fifteen groups, in the decided order, Chinese and Indian first', () => {
  assert.deepEqual(LANGUAGE_GROUPS.map((g) => g.en), [
    'Chinese', 'Indian languages', 'Japanese', 'Korean', 'Russian', 'Arabic', 'Turkish', 'Spanish', 'French', 'German', 'Italian', 'Portuguese', 'Thai', 'Indonesian', 'Filipino',
  ]);
  assert.deepEqual(chinese.codes, ['zh', 'cn']);
  assert.deepEqual(indian.codes, ['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'or', 'as']);
  assert.equal(chinese.he, 'סינית');
  assert.equal(indian.he, 'שפות הודו');
});

test('a language chip is on only when all its codes are in the list', () => {
  assert.equal(groupOn(['zh', 'cn'], chinese), true);
  assert.equal(groupOn(['cn', 'ja', 'zh'], chinese), true);
  assert.equal(groupOn(['zh'], chinese), false, 'Mandarin alone is not all of Chinese');
  assert.equal(groupOn([], chinese), false);
  assert.equal(groupOn(['hi', 'ta'], indian), false);
});

test('a tap on a chip that is off puts all its codes in; a tap on one that is on takes them all out', () => {
  assert.deepEqual(toggleGroup([], chinese), ['zh', 'cn']);
  // In part: the tap completes it, without a code twice.
  assert.deepEqual(toggleGroup(['zh'], chinese), ['zh', 'cn']);
  assert.deepEqual(toggleGroup(['zh', 'cn'], chinese), []);
  assert.deepEqual(toggleGroup(['ja', 'zh', 'cn'], chinese), ['ja']);
});

test('codes that belong to no chip are kept through every tap', () => {
  const stored = ['sv', 'zh', 'yo'];
  const on = toggleGroup(stored, chinese);
  assert.deepEqual(on, ['sv', 'zh', 'yo', 'cn']);
  const off = toggleGroup(on, chinese);
  assert.deepEqual(off, ['sv', 'yo']);
  assert.deepEqual(toggleGroup(toggleGroup(off, indian), indian), ['sv', 'yo']);
});

test('no language code belongs to two chips, and every code is one Core accepts', () => {
  const all = LANGUAGE_GROUPS.flatMap((g) => g.codes);
  assert.equal(new Set(all).size, all.length);
  for (const c of all) assert.match(c, LANGUAGE_CODE);
  for (const g of LANGUAGE_GROUPS) assert.ok(g.he && g.en && g.codes.length, g.en);
});

test('the reason names the language in the language of the screen; TMDB\'s "cn" is Cantonese; an unknown code is shown in capitals', () => {
  assert.equal(originalLanguageName('zh', 'en'), 'Chinese');
  assert.equal(originalLanguageName('hi', 'en'), 'Hindi');
  assert.equal(originalLanguageName('cn', 'en'), 'Cantonese');
  assert.equal(originalLanguageName('zh', 'he'), 'סינית');
  assert.equal(originalLanguageName('qq', 'en'), 'QQ');
  // In a Hebrew line the English fallback is isolated, so its letters keep their own direction.
  assert.equal(originalLanguageName('qq', 'he'), '⁨QQ⁩');
});
