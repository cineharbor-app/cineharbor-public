// Plex's answer to GET /library/metadata/{key}?includePreferences=1, read for a show's episode ordering (Nov 29). The
// shapes are Plex's own: the setting's allowed values are ONE string "value:Label|…" (python-plexapi
// `Setting._getEnumValues` splits on '|', then ':'), the item's `Preferences` is an object or a list in JSON, and its
// `Setting` a list or one object. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseShowOrdering } = await import('../src/plex/plex.ts');
const { engineOrderFor } = await import('../src/engines/showorder.ts');

const ENUM = ':Library default|tmdbAiring:The Movie Database (Aired)|tvdbAiring:TheTVDB (Aired)|tvdbDvd:TheTVDB (DVD)|tvdbAbsolute:TheTVDB (Absolute)';
const ORDERING = { id: 'showOrdering', label: 'Episode ordering', summary: '', type: 'text', default: '', value: '', hidden: false, advanced: false, group: '', enumValues: ENUM };
const OTHER = { id: 'episodeSort', type: 'int', default: '-1', value: '-1', enumValues: '-1:Library default|0:Oldest first|1:Newest first' };
const show = (extra: Record<string, unknown>) => ({ size: 1, Metadata: [{ ratingKey: '77', key: '/library/metadata/77/children', guid: 'plex://show/5d9c0000ffd9ef001e99a000', type: 'show', title: 'Made Up Harbor', year: 1993, ...extra }] });

test("Plex's current agent: the values are read from the one enumValues string, the library default among them", () => {
  const o = parseShowOrdering(show({ Preferences: { Setting: [OTHER, ORDERING] } }));
  assert.deepEqual(o.options, ['', 'tmdbAiring', 'tvdbAiring', 'tvdbDvd', 'tvdbAbsolute']);
  assert.equal(o.value, '');
  assert.equal(o.agent, 'new');
  assert.deepEqual(o.raw, { id: 'showOrdering', value: '', default: '', enumValues: ENUM });
  assert.equal(engineOrderFor(o), 'tvdbAiring');
});

test('every JSON shape of the setting is read: Preferences as a list, Setting as one object, Setting straight under the item', () => {
  for (const extra of [{ Preferences: [{ Setting: [OTHER, ORDERING] }] }, { Preferences: { Setting: ORDERING } }, { Setting: [OTHER, ORDERING] }]) {
    assert.deepEqual(parseShowOrdering(show(extra)).options, ['', 'tmdbAiring', 'tvdbAiring', 'tvdbDvd', 'tvdbAbsolute'], JSON.stringify(extra));
  }
  // An answer under Directory (as the XML's <Directory>) is read the same way.
  assert.equal(parseShowOrdering({ Directory: [{ guid: 'plex://show/x', Preferences: { Setting: [ORDERING] } }] }).options.length, 5);
});

test("the show's own value wins; the older values ('aired') are read too; 'values' stands in for 'enumValues'; a label with ':' keeps its value", () => {
  const o = parseShowOrdering(show({ showOrdering: 'tmdbAiring', Preferences: { Setting: [{ id: 'showOrdering', value: 'tmdbAiring', default: '', values: 'tmdbAiring:TMDB: Aired|aired:TheTVDB (Aired)|dvd:TheTVDB (DVD)' }] } }));
  assert.equal(o.value, 'tmdbAiring');
  assert.deepEqual(o.options, ['tmdbAiring', 'aired', 'dvd']);
  assert.equal(engineOrderFor(o), 'aired');
});

test("a show on Plex's older agent has no ordering setting: told by its guid, and never read as 'not offered'", () => {
  const o = parseShowOrdering(show({ guid: 'com.plexapp.agents.thetvdb://71470?lang=en', Preferences: { Setting: [OTHER] } }));
  assert.deepEqual(o.options, []);
  assert.equal(o.raw, null);
  assert.equal(o.agent, 'legacy');
  assert.equal(engineOrderFor(o), 'old_agent');
  // Values listed without TheTVDB's aired order: not offered.
  assert.equal(engineOrderFor({ value: '', options: ['', 'tmdbAiring'] }), 'not_offered');
  assert.throws(() => parseShowOrdering({ size: 0 }));
});
