import { test } from 'node:test';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import { COMPACT_OVER, kindKeys, splitPresent } from '../../web/src/subtracks.ts';
import { languageName } from '../../web/src/languages.ts';

// The subtitles window's "On disk" list (web/src/subtracks.ts, used by SubtitlesDialog): no React, so its rules
// run here, with the language files' own words. docs/STATE-MACHINES.md 12.13.

type Words = Record<string, unknown>;
const words = (all: Words, key: string) => key.split('.').reduce<unknown>((o, k) => (o as Words | undefined)?.[k], all);
const sub = (code2: string, extra: { path?: string; hi?: boolean; forced?: boolean } = {}) => ({ code2, name: code2, path: extra.path ?? null, forced: !!extra.forced, hi: !!extra.hi });

/** A film as the subtitle engine lists it: eight tracks inside the video, and one Hebrew file beside it. */
const FILM = [
  sub('en'),
  sub('en', { hi: true }),
  sub('ms'),
  sub('es'),
  sub('ea'),
  sub('en'),
  sub('id'),
  sub('id'),
  sub('he', { path: '/data/Movies/The Salt Road (2024)/The Salt Road (2024).he.srt' }),
];

test('every track inside the video is listed, whatever its language, after the files beside the video', () => {
  const { files, inside } = splitPresent(FILM);
  assert.deepEqual(files.map((s) => s.code2), ['he']);
  assert.deepEqual(inside.map((s) => s.code2), ['en', 'en', 'en', 'ms', 'es', 'ea', 'id', 'id']);
});

test('two tracks of one language both stay, in the order the file has them; Hebrew and English come first', () => {
  const { inside } = splitPresent([sub('id'), sub('en', { hi: true }), sub('he'), sub('id'), sub('en')]);
  assert.deepEqual(inside.map((s) => `${s.code2}${s.hi ? ':hi' : ''}`), ['he', 'en:hi', 'en', 'id', 'id']);
});

test('more than four tracks inside the video are shown in the short row; four or fewer keep their full chips', () => {
  assert.equal(COMPACT_OVER, 4);
  assert.equal(splitPresent(FILM).compact, true);
  assert.equal(splitPresent([sub('en'), sub('en'), sub('ms'), sub('es'), sub('he', { path: '/data/Movies/A (2020)/A.he.srt' })]).compact, false);
  // Files beside the video never count: five files and one track are not "many tracks".
  assert.equal(splitPresent([...['a', 'b', 'c', 'd', 'e'].map((n) => sub('he', { path: `/data/Movies/A (2020)/A.${n}.he.srt` })), sub('en')]).compact, false);
});

test('a track for the hard of hearing and one for foreign parts only say so, in both languages; a plain track says nothing more', () => {
  assert.deepEqual(kindKeys(sub('en')), []);
  assert.deepEqual(kindKeys(sub('en', { hi: true })), ['subs.hi']);
  assert.deepEqual(kindKeys(sub('en', { forced: true })), ['subs.forced']);
  assert.deepEqual(kindKeys(sub('en', { forced: true, hi: true })), ['subs.forced', 'subs.hi']);
  for (const all of [en, he] as unknown as Words[]) {
    for (const key of ['subs.hi', 'subs.forced', 'subs.inVideoMany']) assert.equal(typeof words(all, key), 'string', `no words for ${key}`);
    assert.match(words(all, 'subs.inVideoMany') as string, /\{\{n\}\}/);
  }
});

test('the subtitle engine’s own codes for Latin American Spanish, Brazilian Portuguese and traditional Chinese get a name, not a code', () => {
  for (const ui of ['en', 'he']) {
    for (const code of ['ea', 'pb', 'zt']) assert.notEqual(languageName(code, ui), code, `${code} in ${ui}`);
    assert.notEqual(languageName('ea', ui), languageName('es', ui));
  }
  assert.match(languageName('ea', 'en'), /Spanish/);
  assert.equal(languageName('ms', 'en'), 'Malay');
  assert.equal(languageName('id', 'en'), 'Indonesian');
  // A code nobody knows stays the code (the window shows it left to right).
  assert.equal(languageName('qq', 'en'), 'qq');
});
