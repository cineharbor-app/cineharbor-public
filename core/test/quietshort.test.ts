import { test } from 'node:test';
import assert from 'node:assert/strict';

// The short break as the page says it (web/src/quietall.ts): its time, what the card offers for each answer of Core's
// `short`, the lines while it stops and after, why one did not begin, and the card's colour. On the device's clock.
process.env.TZ = 'Asia/Jerusalem';
const q = await import('../../web/src/quietall.ts');
const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Record<string, unknown>;
const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Record<string, unknown>;

/** The page's own words for a key, with its values put in (as i18next does). */
const tOf = (dict: Record<string, unknown>) => (key: string, o: Record<string, unknown> = {}) => {
  const s = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], dict);
  if (typeof s !== 'string') throw new Error(`no words for ${key}`);
  return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(o[k]));
};
const T = { he: tOf(he), en: tOf(en) };
type Lang = 'he' | 'en';
const both = <R>(f: (t: (key: string, o?: Record<string, unknown>) => string, lang: Lang) => R) => ({ he: f(T.he, 'he'), en: f(T.en, 'en') });
/** A sentence of the card as read: the torrent's name put where the card isolates it. */
const read = (x: { text: string; name?: string } | null | undefined) => (x ? q.plain(x) : null);

// Thursday 12 November 2026, 10:07 in Israel.
const now = new Date('2026-11-12T10:07:00+02:00');
const at = (iso: string) => new Date(`${iso}+02:00`).getTime();
const by = (iso: string) => both((t, lang) => q.byText(at(iso), now, t, lang));

const NAME = 'Made.Up.Harbor.S02E05.1080p.WEB-DL-GROUP';
const owing = [{ name: NAME, minutesLeft: 600 }];
const idle = (short: unknown, o: Record<string, unknown> = {}) => ({ phase: 'idle', owing, working: false, short, ...o }) as never;

test('the time is said as Core gives it (on the half hour already): the hour and minute, nothing rounded, never "about"', () => {
  assert.deepEqual(by('2026-11-12T12:20:59'), { he: 'היום ב-12:20', en: '12:20 today' });
  assert.deepEqual(by('2026-11-12T14:20:00'), { he: 'היום ב-14:20', en: '14:20 today' });
  assert.deepEqual(by('2026-11-12T14:30:00'), { he: 'היום ב-14:30', en: '14:30 today' });
  assert.deepEqual(by('2026-11-13T09:45:00'), { he: 'מחר ב-09:45', en: '09:45 tomorrow' });
  for (const s of [...Object.values(by('2026-11-12T14:20:00')), ...Object.values(by('2026-11-13T09:45:00'))]) assert.doesNotMatch(s, /about|בערך|כ-/);
});

test('the day of the time is said by the calendar: today, tomorrow, yesterday, a weekday within six days, else a date', () => {
  assert.deepEqual(by('2026-11-11T22:10:00'), { he: 'אתמול ב-22:10', en: '22:10 yesterday' });
  assert.deepEqual(by('2026-11-15T08:30:00'), { he: 'יום ראשון ב-08:30', en: 'Sunday at 08:30' });
  assert.deepEqual(by('2026-11-20T14:00:00'), { he: '20 בנובמבר ב-14:00', en: 'November 20 at 14:00' });
});

test('an ordinary wait offers the short break instead of waiting; a short break already chosen is not offered again', () => {
  const waiting = { phase: 'waiting', owing, working: false, short: { by: at('2026-11-13T09:30:00'), name: NAME } } as never;
  const o = q.shortOffer(waiting, now, T.en, 'en');
  assert.ok(o && 'line' in o);
  // In a short break Core sends the stored break (with the time the question showed), not an offer.
  const chosen = { phase: 'waiting', owing, working: false, short: { shownBy: at('2026-11-13T09:30:00'), at: now.getTime() - 60_000 } } as never;
  assert.equal(q.shortOffer(chosen, now, T.en, 'en'), null);
});

test('the card is red in the last hour of a short break and past its time, also where it would be green; otherwise as before', () => {
  const stopped = { phase: 'stopped', owing: [], working: false, ejected: ['/Volumes/Library Disk'], notEjected: [] };
  const brk = { shownBy: 0, at: 0 };
  assert.equal(q.toneOf(stopped as never, now), 'green');
  assert.equal(q.toneOf({ ...stopped, short: { ...brk, by: now.getTime() + 5 * 3600e3 } } as never, now), 'green');
  assert.equal(q.toneOf({ ...stopped, short: { ...brk, by: now.getTime() + 59 * 60e3 } } as never, now), 'red');
  assert.equal(q.toneOf({ ...stopped, short: { ...brk, by: now.getTime() + 5 * 3600e3 }, late: true } as never, now), 'red');
  assert.equal(q.toneOf({ ...stopped, short: { ...brk, by: null } } as never, now), 'green');
  assert.equal(q.toneOf({ phase: 'stopping', owing: [], short: { ...brk, by: now.getTime() + 30 * 60e3 } } as never, now), 'red');
  assert.equal(q.toneOf({ phase: 'starting', owing: [], short: { ...brk, by: now.getTime() - 60e3 } } as never, now), 'red');
  assert.equal(q.toneOf({ phase: 'starting', owing: [], short: { ...brk, by: now.getTime() + 5 * 3600e3 } } as never, now), 'amber');
  // "Start everything again" pressed in time, in the last hour: amber, not red.
  assert.equal(q.toneOf({ phase: 'starting', owing: [], short: { ...brk, by: now.getTime() + 40 * 60e3 } } as never, now), 'amber');
  // As before.
  assert.equal(q.toneOf({ phase: 'stopping', owing: [], error: 'x' } as never, now), 'red');
  assert.equal(q.toneOf({ phase: 'starting', owing: [], blocked: 'engines_error' } as never, now), 'red');
  assert.equal(q.toneOf({ phase: 'waiting', owing } as never, now), 'amber');
  assert.equal(q.toneOf({ ...stopped, notEjected: ['/Volumes/Fast SSD'] } as never, now), 'amber');
});

test('a turned-back short break that is cancelling says "nothing was stopped" once: only its own line', () => {
  const s = { phase: 'starting', cancelled: true, owing: [], working: false, turnedBack: { code: 'busy', at: now.getTime() - 60_000 } };
  assert.equal(q.cancellingLine(s as never, now), false);
  assert.equal(q.cancellingLine({ ...s, turnedBack: undefined } as never, now), true, 'a plain cancel says it is cancelling');
  assert.equal(q.cancellingLine({ ...s, turnedBack: { code: 'busy', at: now.getTime() - 31 * 60_000 } } as never, now), true, 'its reason is no longer kept');
});

test('a break turned back to the ordinary wait, then cancelled: the cancelling line shows, and idle shows no turned-back line', () => {
  const tb = { code: 'tight', fromWait: true, at: now.getTime() - 60_000 };
  const cancelling = { phase: 'starting', cancelled: true, owing: [], working: false, turnedBack: tb };
  assert.equal(q.cancellingLine(cancelling as never, now), true, 'the cancel says it is cancelling');
  assert.equal(read(q.turnedBackLine(cancelling as never, now, T.en, 'en')), null, 'never "the stop goes on waiting"');
  assert.equal(read(q.turnedBackLine({ phase: 'idle', owing: [], working: false, turnedBack: tb } as never, now, T.en, 'en')), null);
});

test('"Try again later" is said nowhere on the card: the words are gone from both language files', () => {
  for (const dict of [he, en]) assert.equal(((dict as { quiet: { short: Record<string, unknown> } }).quiet.short).tryLater, undefined);
});
