import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

const WEB = path.join(import.meta.dirname, '../../web/src');
const files = (dir: string): string[] =>
  fs.readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return fs.statSync(p).isDirectory() ? (f === 'i18n' ? [] : files(p)) : /\.tsx?$/.test(f) ? [p] : [];
  });
/** A key is there as a string, or as a plural (`<key>_one` beside it). */
const has = (words: unknown, key: string) => {
  let at: unknown = words;
  const parts = key.split('.');
  for (const [i, p] of parts.entries()) {
    const o = at as Record<string, unknown> | null;
    if (!o || typeof o !== 'object') return false;
    if (!(p in o)) return i === parts.length - 1 && `${p}_one` in o;
    at = o[p];
  }
  return typeof at === 'string';
};

// Nov 26: the Apple TV card's remote button said "atv.remoteOpen": its words were dropped from both files in an edit
// of the keys around them, and `t` takes any string, so the type check could not see it.
test('every word a screen asks for by its fixed name is there in English and in Hebrew (no raw key on a button)', () => {
  const missing: string[] = [];
  for (const f of files(WEB)) {
    const src = fs.readFileSync(f, 'utf8');
    // `t('a.b')` and `t('a.b', { ... })`; one with its own `defaultValue` says something else when the key is missing.
    for (const m of src.matchAll(/\bt\(\s*'([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)'(\s*,\s*\{[^}]*defaultValue)?/g)) {
      if (m[2]) continue;
      for (const [lang, words] of [['en', en], ['he', he]] as const) if (!has(words, m[1])) missing.push(`${path.relative(WEB, f)}: ${m[1]} (${lang})`);
    }
  }
  assert.deepEqual(missing, []);
});
