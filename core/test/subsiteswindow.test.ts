// The subtitles window's words about the sites that were not asked (web/src/subsites.ts): which sentence is shown when.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allRestingKey, clockOf, emptyResultKey, restingLines, type SubtitleSite } from '../../web/src/subsites.ts';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

const ZONE = 'Asia/Jerusalem';
// 18:00 in Jerusalem.
const NOW = Date.parse('2026-11-13T16:00:00Z');
const site = (name: string, why: SubtitleSite['why'], until?: string): SubtitleSite => ({ id: name.toLowerCase(), name, state: 'resting', why, ...(until ? { until } : {}) });
const keys = (lines: { key: string; values?: Record<string, string> }[][]) => lines.map((l) => l.map((p) => `${p.key}${p.values?.time ? `@${p.values.time}` : ''}`).join(' + '));

test('with no site resting the window says nothing new, and an empty result keeps its own sentence', () => {
  const ok: SubtitleSite[] = [{ id: 'wizdom', name: 'Wizdom', state: 'ok' }];
  assert.deepEqual(restingLines(ok, NOW, ZONE), []);
  assert.equal(emptyResultKey(ok), null);
  assert.equal(emptyResultKey(null), null, 'an old Core with no such route');
});

test('one resting site: its sentence, with its hour on the owner’s clock only when Core knows it exactly', () => {
  assert.deepEqual(keys(restingLines([site('OpenSubtitles', 'limit', '2026-11-13T18:15:00Z')], NOW, ZONE)), ['subs.sites.limit + subs.sites.backAt@20:15']);
  assert.deepEqual(keys(restingLines([site('OpenSubtitles', 'limit')], NOW, ZONE)), ['subs.sites.limit']);
  assert.equal(restingLines([site('OpenSubtitles', 'limit')], NOW, ZONE)[0][0].values!.site, '⁨OpenSubtitles⁩', 'the name is isolated inside a Hebrew sentence');
  assert.equal(emptyResultKey([site('OpenSubtitles', 'limit')]), 'subs.sites.noneOnAsked');
});

test('several resting sites, each with its own words; tomorrow is said; a sign-in or another trouble has no hour', () => {
  const lines = restingLines(
    [
      site('SubDL', 'limit', '2026-11-14T00:15:00Z'),
      site('Wizdom', 'site_error', '2026-11-13T16:10:00Z'),
      site('SubSource', 'busy', '2026-11-13T17:00:00Z'),
      site('Ktuvit', 'signin', '2026-11-13T17:00:00Z'),
      site('YIFY', 'other', '2026-11-13T17:00:00Z'),
    ],
    NOW,
    ZONE,
  );
  assert.deepEqual(keys(lines), ['subs.sites.limit + subs.sites.backTomorrow@02:15', 'subs.sites.siteError + subs.sites.nextTryAt@18:10', 'subs.sites.busy + subs.sites.backAt@19:00', 'subs.sites.signin', 'subs.sites.other']);
});

test('an hour already past or further than tomorrow is not said', () => {
  assert.equal(clockOf('2026-11-13T15:00:00Z', NOW, ZONE), null);
  assert.equal(clockOf('2026-11-15T10:00:00Z', NOW, ZONE), null);
  assert.equal(clockOf('not a time', NOW, ZONE), null);
  assert.deepEqual(clockOf('2026-11-13T22:30:00Z', NOW, ZONE), { time: '00:30', tomorrow: true });
});

test('every site resting: "try again after the earliest hour above" only when an hour is shown', () => {
  assert.equal(allRestingKey([site('OpenSubtitles', 'limit', '2026-11-13T18:15:00Z'), site('Wizdom', 'site_error')], NOW, ZONE), 'subs.sites.allResting');
  assert.equal(allRestingKey([site('OpenSubtitles', 'limit'), site('Wizdom', 'site_error')], NOW, ZONE), 'subs.sites.allRestingLater');
  assert.equal(allRestingKey(null, NOW, ZONE), 'subs.sites.allRestingLater');
});

test('the window’s sentences about the sites are in both languages, Hebrew and English with the same keys', () => {
  const s = (o: unknown) => (o as { subs: { sites: Record<string, string> } }).subs.sites;
  assert.deepEqual(Object.keys(s(he)).sort(), Object.keys(s(en)).sort());
  assert.equal(s(en).limit, '{{site}}: the daily limit is used up.');
  assert.equal(s(he).limit, '{{site}}: המכסה היומית נגמרה.');
  assert.equal(s(en).backTomorrow, 'Back tomorrow at {{time}}.');
  assert.equal(s(he).backTomorrow, 'חוזר מחר ב-{{time}}.');
});
