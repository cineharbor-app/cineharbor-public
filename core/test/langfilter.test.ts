import { test } from 'node:test';
import assert from 'node:assert/strict';
import { languageOptions, languageMatches, ruleCodes, settleChoice, langValue, ALL, RULE, UNKNOWN } from '../../web/src/langfilter.ts';

// The filter by original language on the Movies and TV lists (web/src/langfilter.ts): which choices the select
// offers, with their counts and order, what each choice shows, and what becomes of a choice kept for the visit
// when the list or the rule moved on. No React, so it runs here. Made-up lists.
const items = (...codes: (string | null | undefined)[]) => codes.map((c) => (c === undefined ? {} : { originalLanguage: c }));
const rules = (movies: string[] | undefined, tv: string[] | undefined) =>
  ({
    movies: { enabled: true, minImdbRating: 6, minImdbVotes: 1000, excludedGenres: [], lookbackDays: 30, ...(movies ? { excludedLanguages: movies } : {}) },
    tv: { enabled: true, minImdbRating: 6, minImdbVotes: 1000, excludedGenres: [], networks: [], lookbackDays: 30, ...(tv ? { excludedLanguages: tv } : {}) },
  }) as never;
const shown = (opts: ReturnType<typeof languageOptions>) => opts?.map((o) => `${o.kind === 'lang' ? o.name : o.kind} ${o.n}`);

test('the language choices are "all", the languages the list holds with the most titles first and then by name, and "not known" last', () => {
  const list = items('en', 'fr', 'en', 'ko', 'fr', 'en', 'de', null, null);
  assert.deepEqual(shown(languageOptions(list, [], 'en')), ['all 9', 'English 3', 'French 2', 'German 1', 'Korean 1', 'unknown 2']);
  // In the language of the screen, and ordered by those names.
  assert.deepEqual(shown(languageOptions(items('ko', 'de'), [], 'he')), ['all 2', 'גרמנית 1', 'קוריאנית 1']);
  assert.equal(languageOptions(list, [], 'en')![1].value, langValue('en'));
});

test('the choice "languages not downloaded automatically" is offered only when this kind\'s rule excludes a language, and counts its titles', () => {
  const list = items('hi', 'ko', 'en', 'ta', 'ko');
  // The films' rule excludes the Indian languages, the shows' rule Korean: each list by its own rule.
  const r = rules(['hi', 'ta'], ['ko']);
  assert.deepEqual(ruleCodes(r, 'movie'), ['hi', 'ta']);
  assert.deepEqual(ruleCodes(r, 'tv'), ['ko']);
  assert.deepEqual(shown(languageOptions(list, ruleCodes(r, 'movie'), 'en')), ['all 5', 'rule 2', 'Korean 2', 'English 1', 'Hindi 1', 'Tamil 1']);
  assert.deepEqual(shown(languageOptions(list, ruleCodes(r, 'tv'), 'en')), ['all 5', 'rule 2', 'Korean 2', 'English 1', 'Hindi 1', 'Tamil 1']);
  assert.deepEqual(list.map((i) => languageMatches(RULE, i, ruleCodes(r, 'tv'))), [false, true, false, false, true]);
  assert.deepEqual(list.map((i) => languageMatches(RULE, i, ruleCodes(r, 'movie'))), [true, false, false, true, false]);
  // No language excluded for this kind, a Core from before the rule, or the settings not read: not offered.
  assert.equal(ruleCodes(rules(['hi'], []), 'tv')!.length, 0);
  assert.deepEqual(ruleCodes(rules(undefined, undefined), 'movie'), []);
  assert.equal(ruleCodes(null, 'movie'), null);
  for (const excluded of [[], null]) assert.ok(!languageOptions(list, excluded, 'en')!.some((o) => o.kind === 'rule'));
  // Offered with nothing left in those languages: that is the end of the clean-up.
  assert.deepEqual(shown(languageOptions(items('en'), ['hi'], 'en')), ['all 1', 'rule 0', 'English 1']);
});

test('Mandarin and Cantonese are two choices, each by its own name, and a rule that excludes both counts both', () => {
  const list = items('zh', 'cn', 'cn', 'en');
  assert.deepEqual(shown(languageOptions(list, ['zh', 'cn'], 'en')), ['all 4', 'rule 3', 'Cantonese 2', 'Chinese 1', 'English 1']);
  assert.deepEqual(list.map((i) => languageMatches(RULE, i, ['zh', 'cn'])), [true, true, true, false]);
  assert.deepEqual(list.map((i) => languageMatches(langValue('cn'), i, ['zh', 'cn'])), [false, true, true, false]);
});

test('each choice shows its titles: all, one language, the rule\'s languages, or the titles whose language is not known', () => {
  const list = items('hi', 'en', null, undefined);
  const pick = (choice: string) => list.map((i) => languageMatches(choice, i, ['hi']));
  assert.deepEqual(pick(ALL), [true, true, true, true]);
  assert.deepEqual(pick(langValue('en')), [false, true, false, false]);
  assert.deepEqual(pick(RULE), [true, false, false, false]);
  assert.deepEqual(pick(UNKNOWN), [false, false, true, true]);
  // The rule's choice while the rule is not known shows everything (it hides nothing on a guess).
  assert.deepEqual(list.map((i) => languageMatches(RULE, i, null)), [true, true, true, true]);
});

test('a list from a Core from before (no language on any title) offers no language choice, and a kept choice goes back to all', () => {
  const old = items(undefined, undefined);
  assert.equal(languageOptions(old, ['hi'], 'en'), null);
  assert.equal(languageOptions(items(null, null), ['hi'], 'en'), null, 'nothing known: no select');
  assert.deepEqual(settleChoice(langValue('hi'), old, ['hi']), { choice: ALL, clear: true });
  assert.deepEqual(settleChoice(RULE, old, ['hi']), { choice: ALL, clear: true });
});

test('a kept choice that fits nothing any more goes back to all and is cleared; the rule\'s choice with no title left stays', () => {
  const list = items('en', 'fr', null);
  // A language no title has (its last one was removed).
  assert.deepEqual(settleChoice(langValue('hi'), list, ['hi']), { choice: ALL, clear: true });
  assert.deepEqual(settleChoice(langValue('fr'), list, ['hi']), { choice: langValue('fr'), clear: false });
  // "Not known" with every language known.
  assert.deepEqual(settleChoice(UNKNOWN, items('en'), []), { choice: ALL, clear: true });
  assert.deepEqual(settleChoice(UNKNOWN, list, []), { choice: UNKNOWN, clear: false });
  // The rule changed elsewhere and excludes no language now.
  assert.deepEqual(settleChoice(RULE, list, []), { choice: ALL, clear: true });
  // The rule still excludes languages, but none of the library's titles is in them: it stays (the empty box says so).
  assert.deepEqual(settleChoice(RULE, list, ['hi']), { choice: RULE, clear: false });
  // Something that is no choice at all (an old or broken stored value).
  assert.deepEqual(settleChoice('lang:', list, []), { choice: ALL, clear: true });
  assert.deepEqual(settleChoice('everything', list, []), { choice: ALL, clear: true });
  assert.deepEqual(settleChoice(null, list, []), { choice: ALL, clear: false });
  assert.deepEqual(settleChoice(ALL, list, []), { choice: ALL, clear: false });
});

test('a kept choice is never judged against a list that has not arrived, nor the rule\'s choice against a rule not read', () => {
  assert.deepEqual(settleChoice(langValue('hi'), null, ['hi']), { choice: langValue('hi'), clear: false });
  assert.deepEqual(settleChoice(RULE, null, null), { choice: RULE, clear: false });
  // The list is there, the settings are not: nothing hidden meanwhile, nothing cleared.
  assert.deepEqual(settleChoice(RULE, items('hi'), null), { choice: ALL, clear: false });
});

test('a language the browser cannot name is offered by its code, and a choice of it shows its titles', () => {
  const list = items('qq', 'qq', 'en');
  assert.deepEqual(shown(languageOptions(list, [], 'en')), ['all 3', 'QQ 2', 'English 1']);
  assert.deepEqual(shown(languageOptions(list, [], 'he'))?.[1], '⁨QQ⁩ 2');
  assert.deepEqual(list.map((i) => languageMatches(langValue('qq'), i, [])), [true, true, false]);
});
