import { test } from 'node:test';
import assert from 'node:assert/strict';

// The line under the year on a title's page (web/src/facts.ts): no React, so it runs here, with the real words of
// both language files. Every company and network is made up.
type Detail = Record<string, string>;
const words = {
  he: ((await import('../../web/src/i18n/he.ts')).default as unknown as { detail: Detail }).detail,
  en: ((await import('../../web/src/i18n/en.ts')).default as unknown as { detail: Detail }).detail,
};
/** i18next's `t` for the three sentences: "detail.<key>" with {{…}} filled in. */
const tFor = (lang: 'he' | 'en') => (key: string, vars: Record<string, string>) => {
  const k = key.replace(/^detail\./, '');
  const s = words[lang][k];
  assert.ok(s, `no words for ${key} in ${lang}`);
  return s.replace(/\{\{(\w+)\}\}/g, (_, v: string) => vars[v] ?? '');
};
const { factParts, madeBy, networkInFirstLine, namesInFirstLine } = await import('../../web/src/facts.ts');
const parts = (facts: unknown, kind: 'movie' | 'tv', lang: 'he' | 'en') => factParts(facts as never, kind, lang, tFor(lang));
const iso = (s: string) => `⁨${s}⁩`;

const film = { countries: ['FR', 'BE'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures', 'Northfold Films', 'Small Harbour Studio'], networks: [] };

test('the three sentences are in both language files, with the same keys', () => {
  for (const k of ['originalLanguage', 'producedBy', 'network']) {
    assert.ok(words.en[k], `en ${k}`);
    assert.ok(words.he[k], `he ${k}`);
  }
  assert.equal(words.he.originalLanguage, 'שפת המקור: {{language}}');
  assert.equal(words.en.originalLanguage, 'Original language: {{language}}');
  assert.equal(words.he.producedBy, 'הפקה: {{names}}');
  assert.equal(words.en.producedBy, 'Produced by: {{names}}');
  assert.equal(words.he.network, 'רשת: {{names}}');
  assert.equal(words.en.network, 'Network: {{names}}');
});

test("a film's line names its countries, its original language and its companies, in the language of the screen; in Hebrew each company name is isolated", () => {
  assert.deepEqual(parts(film, 'movie', 'en'), ['France, Belgium', 'Original language: French', 'Produced by: Lantern Bay Pictures, Northfold Films, Small Harbour Studio']);
  assert.deepEqual(parts(film, 'movie', 'he'), ['צרפת, בלגיה', 'שפת המקור: צרפתית', `הפקה: ${iso('Lantern Bay Pictures')}, ${iso('Northfold Films')}, ${iso('Small Harbour Studio')}`]);
});

test("a show's line names its network; a show with no network known names its companies with the film's words", () => {
  const onNetwork = { countries: ['KR'], originalLanguage: 'ko', companies: ['Blue Kite Studio'], networks: ['Streamwave+'] };
  assert.deepEqual(parts(onNetwork, 'tv', 'en'), ['South Korea', 'Original language: Korean', 'Network: Streamwave+']);
  assert.deepEqual(parts(onNetwork, 'tv', 'he'), ['קוריאה הדרומית', 'שפת המקור: קוריאנית', `רשת: ${iso('Streamwave+')}`]);
  const noNetwork = { ...onNetwork, networks: [] };
  assert.deepEqual(parts(noNetwork, 'tv', 'en')[2], 'Produced by: Blue Kite Studio');
  assert.deepEqual(parts(noNetwork, 'tv', 'he')[2], `הפקה: ${iso('Blue Kite Studio')}`);
  // A film never says "Network", whatever an answer carries.
  assert.deepEqual(parts({ ...film, networks: ['Streamwave+'] }, 'movie', 'en')[2], 'Produced by: Lantern Bay Pictures, Northfold Films, Small Harbour Studio');
  // What the line names, so the page does not say the same names twice.
  assert.equal(madeBy(onNetwork as never, 'tv'), 'network');
  assert.equal(madeBy(noNetwork as never, 'tv'), 'companies');
  assert.equal(madeBy({ ...noNetwork, companies: [] } as never, 'tv'), null);
  assert.equal(madeBy(film as never, 'movie'), 'companies');
});

test('a part that is not known is left out, and with nothing known there is no line, also for an answer from an older Core with no facts', () => {
  for (const lang of ['he', 'en'] as const) {
    assert.deepEqual(parts(undefined, 'movie', lang), []);
    assert.deepEqual(parts(null, 'tv', lang), []);
    assert.deepEqual(parts({}, 'movie', lang), []);
    assert.deepEqual(parts({ countries: [], originalLanguage: null, companies: [], networks: [] }, 'tv', lang), []);
    assert.deepEqual(parts({ countries: ['', ' '], originalLanguage: '', companies: [''], networks: ['  '] }, 'tv', lang), []);
    assert.equal(madeBy(undefined, 'movie'), null);
  }
  assert.deepEqual(parts({ countries: ['FR'], originalLanguage: null, companies: [], networks: [] }, 'movie', 'en'), ['France']);
  assert.deepEqual(parts({ countries: [], originalLanguage: 'fr', companies: [], networks: [] }, 'movie', 'en'), ['Original language: French']);
  assert.deepEqual(parts({ countries: [], originalLanguage: null, companies: ['Northfold Films'], networks: [] }, 'movie', 'en'), ['Produced by: Northfold Films']);
});

test('three of each at most, even when an answer carries more', () => {
  const many = { countries: ['FR', 'BE', 'LU', 'DE', 'NL'], originalLanguage: 'fr', companies: ['A Films', 'B Films', 'C Films', 'D Films'], networks: ['N One', 'N Two', 'N Three', 'N Four'] };
  assert.deepEqual(parts(many, 'movie', 'en'), ['France, Belgium, Luxembourg', 'Original language: French', 'Produced by: A Films, B Films, C Films']);
  assert.deepEqual(parts(many, 'tv', 'en')[2], 'Network: N One, N Two, N Three');
});

test('a code that is not a country is shown as the code (isolated in Hebrew), and a lower-case code is still named', () => {
  assert.deepEqual(parts({ countries: ['XX', 'fr', 'ABC'], originalLanguage: null, companies: [], networks: [] }, 'movie', 'en'), ['XX, France, ABC']);
  assert.deepEqual(parts({ countries: ['XX', 'fr'], originalLanguage: null, companies: [], networks: [] }, 'movie', 'he'), [`${iso('XX')}, צרפת`]);
});

test("when only the engine knew the language, its own name is shown as it is (isolated in Hebrew)", () => {
  const engine = { countries: [], originalLanguage: null, originalLanguageName: 'French', companies: ['Lantern Bay Pictures'], networks: [] };
  assert.deepEqual(parts(engine, 'movie', 'en'), ['Original language: French', 'Produced by: Lantern Bay Pictures']);
  assert.deepEqual(parts(engine, 'movie', 'he'), [`שפת המקור: ${iso('French')}`, `הפקה: ${iso('Lantern Bay Pictures')}`]);
  // TMDB's code wins over the engine's name when both are there.
  assert.deepEqual(parts({ ...engine, originalLanguage: 'de' }, 'movie', 'en')[0], 'Original language: German');
});

test("a show's network is said once: the first line keeps the engine's network only when the line under it names no network", () => {
  // The line under names the show's networks: the first line leaves the engine's own network out.
  assert.equal(networkInFirstLine({ networks: ['Streamwave'], companies: ['Blue Kite Studio'] }, 'Streamwave'), null);
  // It names only the companies: the network is said nowhere else, so it stays.
  assert.equal(networkInFirstLine({ networks: [], companies: ['Blue Kite Studio'] }, 'Harbour Nine'), 'Harbour Nine');
  // Nothing known, and an answer from an older Core with no facts: as before.
  assert.equal(networkInFirstLine({ networks: [], companies: [] }, 'Harbour Nine'), 'Harbour Nine');
  assert.equal(networkInFirstLine(undefined, 'Harbour Nine'), 'Harbour Nine');
  assert.equal(networkInFirstLine(undefined, undefined), null);
});

test("the preview says who made a title once: its first line keeps its names only when the line under it names nobody", () => {
  const names = ['Lantern Bay Pictures', 'Northfold Films'];
  assert.deepEqual(namesInFirstLine({ companies: names }, 'movie', names), []);
  assert.deepEqual(namesInFirstLine({ networks: ['Streamwave'] }, 'tv', ['Streamwave']), []);
  assert.deepEqual(namesInFirstLine({ networks: [], companies: ['Blue Kite Studio'] }, 'tv', ['Blue Kite Studio']), []);
  // Nobody named under it, and an answer from an older Core with no facts: the first line says them, as before.
  assert.deepEqual(namesInFirstLine({ companies: [], networks: [] }, 'movie', names), names);
  assert.deepEqual(namesInFirstLine(undefined, 'tv', names), names);
});
