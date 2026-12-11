import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words } from './steps.mjs';

test('the words of a key are its text in that language', () => {
  assert.equal(typeof words('organize.errors', 'he'), 'string');
  assert.notEqual(words('organize.errors', 'he'), words('organize.errors', 'en'));
});

test('a {{value}} in the text is left out: the longest fixed piece is looked for', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const withValue = Object.entries(en.organize).find(([, v]) => typeof v === 'string' && /\{\{/.test(v));
  assert.ok(withValue, 'some organize text has a {{value}}');
  const got = words(`organize.${withValue[0]}`, 'en');
  assert.doesNotMatch(got, /\{\{/);
  assert.ok(withValue[1].includes(got) && got.length > 0);
});

test('a key with no text is an error that names it', () => {
  assert.throws(() => words('nope.nothing', 'en'), /no words for "nope.nothing" in en/);
});
