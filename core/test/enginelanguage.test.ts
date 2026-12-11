import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_LANGUAGES, engineLanguageCode } from '../src/discovery/enginelanguage.ts';

// The engines' language names (Radarr's and Sonarr's own lists) turned into TMDB's codes, the codes the rule by
// original language stores. Checked without the engines: Node's own English name of each code must be the
// engine's name, but for the names below, each with its reason.
const EXCEPTIONS: Record<string, string> = {
  // The engines' name for Flemish films; TMDB has no code for it: they count as Dutch.
  Flemish: 'TMDB writes Flemish films as Dutch',
  'Portuguese (Brazil)': 'TMDB has one code for every Portuguese',
  'Spanish (Latino)': 'TMDB has one code for every Spanish',
  // Node (ICU 74 and later) calls "bn" Bangla; the engines say Bengali.
  Bengali: 'Node names it Bangla',
  // Node calls "tl" Filipino; the engines say Tagalog, and TMDB writes Filipino films as "tl".
  Tagalog: 'Node names it Filipino',
};

test('every engine language name in the table is the English name of its code, but for the named exceptions', () => {
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const wrong: string[] = [];
  for (const [name, code] of Object.entries(ENGINE_LANGUAGES)) {
    assert.match(code, /^[a-z]{2}$/, `${name}: a two-letter code`);
    if (name in EXCEPTIONS) continue;
    if (names.of(code) !== name) wrong.push(`${name} -> ${code} (Node: ${names.of(code)})`);
  }
  assert.deepEqual(wrong, []);
  // An exception that is no longer in the table, or that Node now names the same, is not an exception.
  for (const name of Object.keys(EXCEPTIONS)) {
    assert.ok(name in ENGINE_LANGUAGES, `${name} is in the table`);
    assert.notEqual(names.of(ENGINE_LANGUAGES[name]), name, `${name} needs no exception`);
  }
});

test('the engines\' names that are not a language as TMDB writes it come out as the language the owner would call them', () => {
  assert.equal(engineLanguageCode('Chinese'), 'zh');
  assert.equal(engineLanguageCode('Portuguese (Brazil)'), 'pt');
  assert.equal(engineLanguageCode('Spanish (Latino)'), 'es');
  assert.equal(engineLanguageCode('Flemish'), 'nl');
  assert.equal(engineLanguageCode('Hindi'), 'hi');
  assert.equal(engineLanguageCode('Hebrew'), 'he');
});

test('an engine language name is matched whatever its letter case and outer spaces; no language, or a name the table does not know, is not known', () => {
  assert.equal(engineLanguageCode('  hindi '), 'hi');
  assert.equal(engineLanguageCode('KOREAN'), 'ko');
  for (const none of ['Unknown', 'Original', 'Any', 'Klingon', '', '  ', null, undefined, 7]) assert.equal(engineLanguageCode(none), null, String(none));
});
