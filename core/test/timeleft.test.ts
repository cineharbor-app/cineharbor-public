import { test } from 'node:test';
import assert from 'node:assert/strict';

// Time left on a download, from qBittorrent's seconds (Core) to the words on a card (web): whole days are never dropped.
// Dec 10: a 92 GB pack at 75 KB/s, weeks away, read "00:39:01 left".
const { etaSpan } = await import('../src/engines/timeleft.ts');
const { timeLeftWords } = await import('../../web/src/timeleft.ts');
const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Record<string, unknown>;
const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Record<string, unknown>;
const tOf = (dict: Record<string, unknown>) => (key: string, o: Record<string, unknown> = {}) => {
  const s = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], dict);
  if (typeof s !== 'string') throw new Error(`no words for ${key}`);
  return s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(o[k]));
};

test('qBittorrent\'s seconds are written as the engines write a time left: days before the clock, none past 100 days', () => {
  assert.equal(etaSpan(2341), '00:39:01');
  assert.equal(etaSpan(86_399), '23:59:59');
  assert.equal(etaSpan(86_400), '1.00:00:00');
  assert.equal(etaSpan(20 * 86_400 + 54 * 60 + 13), '20.00:54:13');
  assert.equal(etaSpan(8_639_999), '99.23:59:59');
  assert.equal(etaSpan(8_640_000), null, "qBittorrent's \"never\"");
  assert.equal(etaSpan(0), null);
  assert.equal(etaSpan(undefined), null);
  assert.equal(etaSpan(-5), null);
});

test('a time left of more than a day says its days in words, in both languages; under a day the clock as before', () => {
  const e = tOf(en);
  const h = tOf(he);
  assert.equal(timeLeftWords('00:39:01', e), '00:39:01');
  assert.equal(timeLeftWords('20.00:54:13', e), '20 days');
  assert.equal(timeLeftWords('3.04:10:00', e), '3 days 4 h');
  assert.equal(timeLeftWords('1.00:00:00', e), '1 day');
  assert.equal(timeLeftWords('1.05:00:00', e), '1 day 5 h');
  assert.equal(timeLeftWords('20.00:54:13', h), '20 ימים');
  assert.equal(timeLeftWords('3.04:10:00', h), '3 ימים ו-4 שע׳');
  assert.equal(timeLeftWords('1.00:00:00', h), 'יום אחד');
  assert.equal(timeLeftWords('1.05:00:00', h), 'יום ו-5 שע׳');
  // The engines' own (a .NET time span, also with fractions of a second); anything else is shown as it came.
  assert.equal(timeLeftWords('2.01:00:00.5000000', e), '2 days 1 h');
  assert.equal(timeLeftWords('soon', e), 'soon');
  // Inside "{{time}} left": the whole line reads plainly.
  assert.equal(e('home.left', { time: timeLeftWords('20.00:54:13', e) }), '20 days left');
  assert.equal(h('home.left', { time: timeLeftWords('3.04:10:00', h) }), 'נותרו 3 ימים ו-4 שע׳');
});
