import { test } from 'node:test';
import assert from 'node:assert/strict';

// "Stop everything" says when its wait ends (web/src/quietall.ts): a day and an hour, on the device's clock.
process.env.TZ = 'Asia/Jerusalem';
const { whenText } = await import('../../web/src/quietall.ts');
const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Record<string, unknown>;
const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Record<string, unknown>;

/** The page's own words for a key, with its values put in (as i18next does). */
const tOf = (dict: Record<string, unknown>) => (key: string, o: Record<string, unknown> = {}) => {
  const s = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], dict);
  if (typeof s !== 'string') throw new Error(`no words for ${key}`);
  return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(o[k]));
};
const say = (minutes: number, now: Date) => ({ he: whenText(minutes, now, tOf(he), 'he'), en: whenText(minutes, now, tOf(en), 'en') });
// Wednesday 11 November 2026, 10:07 in Israel.
const wed = new Date('2026-11-11T10:07:00+02:00');

test('a wait under an hour is said in minutes', () => {
  assert.deepEqual(say(40, wed), { he: 'עוד כ-40 דקות', en: 'in about 40 minutes' });
  assert.deepEqual(say(59, wed), { he: 'עוד כ-59 דקות', en: 'in about 59 minutes' });
});

test('one minute is said as one minute, never "1 minutes"; two and up as a number', () => {
  // Core counts what is left in whole minutes, at least 1 (privateseed.ts): the last minute is said as such.
  assert.deepEqual(say(1, wed), { he: 'עוד כדקה', en: 'in about a minute' });
  assert.deepEqual(say(0.4, wed), { he: 'עוד כדקה', en: 'in about a minute' });
  assert.deepEqual(say(1.5, wed), { he: 'עוד כ-2 דקות', en: 'in about 2 minutes' });
  assert.deepEqual(say(2, wed), { he: 'עוד כ-2 דקות', en: 'in about 2 minutes' });
});

test('a wait that ends today says the hour, on a 24-hour clock; to the minute up to three hours away, to the half hour beyond', () => {
  assert.deepEqual(say(95, wed), { he: 'היום בערך ב-11:42', en: 'today at about 11:42' });
  assert.deepEqual(say(180, wed), { he: 'היום בערך ב-13:07', en: 'today at about 13:07' });
  // 10:07 + 5 h 10 min = 15:17, to the half hour: 15:30. 10:07 + 4 h = 14:07 → 14:00.
  assert.deepEqual(say(310, wed), { he: 'היום בערך ב-15:30', en: 'today at about 15:30' });
  assert.deepEqual(say(240, wed), { he: 'היום בערך ב-14:00', en: 'today at about 14:00' });
});

test('a wait that ends after midnight is tomorrow, also when the half hour it is rounded to is', () => {
  const late = new Date('2026-11-11T22:30:00+02:00');
  assert.deepEqual(say(90, late), { he: 'מחר בערך ב-00:00', en: 'tomorrow at about 00:00' });
  // 20:50 + 3 h 5 min = 23:55, to the half hour: midnight, the next day.
  assert.deepEqual(say(185, new Date('2026-11-11T20:50:00+02:00')), { he: 'מחר בערך ב-00:00', en: 'tomorrow at about 00:00' });
  // A day from Wednesday 10:07 is Thursday 10:07, to the half hour: 10:00.
  assert.deepEqual(say(24 * 60, wed), { he: 'מחר בערך ב-10:00', en: 'tomorrow at about 10:00' });
});

test('a wait that ends within six days names the weekday and how many days', () => {
  assert.deepEqual(say(2940, wed), { he: 'ביום שישי בערך ב-11:00 (עוד כ-2 ימים)', en: 'on Friday at about 11:00 (about 2 days)' });
  // Across the turn of the week: Wednesday to Monday, and to Tuesday six days on.
  assert.deepEqual(say(5 * 1440, wed), { he: 'ביום שני בערך ב-10:00 (עוד כ-5 ימים)', en: 'on Monday at about 10:00 (about 5 days)' });
  assert.deepEqual(say(6 * 1440 + 600, wed), { he: 'ביום שלישי בערך ב-20:00 (עוד כ-6 ימים)', en: 'on Tuesday at about 20:00 (about 6 days)' });
});

test('a wait that ends a week or more away gives the date', () => {
  assert.deepEqual(say(7 * 1440, wed), { he: 'ב-18 בנובמבר בערך ב-10:00', en: 'on November 18 at about 10:00' });
  assert.deepEqual(say(30 * 1440, wed), { he: 'ב-11 בדצמבר בערך ב-10:00', en: 'on December 11 at about 10:00' });
});
