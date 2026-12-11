import { test } from 'node:test';
import assert from 'node:assert/strict';

// The Telegram side of a short break: the stop message with its time, the reminders, and when they can go out.
// The Mac's clock: Israel.
process.env.TZ = 'Asia/Jerusalem';
const { Notifier, byWords, notStartedWhy } = await import('../src/notify/notifier.ts');
const he = (await import('../../web/src/i18n/he.ts')).default as unknown as { quiet: { short: { why: Record<string, string> } } };
const en = (await import('../../web/src/i18n/en.ts')).default as unknown as { quiet: { short: { why: Record<string, string> } } };

const H = 3_600_000;
// Thursday 12 November 2026, 10:07 in Israel.
const now = new Date('2026-11-12T10:07:00+02:00').getTime();

/** A notifier with a linked Telegram whose sends are recorded (`fail`: the send does not go through). */
function notifier(o: { lang?: 'he' | 'en'; prefs?: Record<string, boolean>; linked?: boolean } = {}) {
  const mem = new Map<string, unknown>(o.prefs ? [['notify.prefs', o.prefs]] : []);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const secrets = { get: () => (o.linked === false ? {} : { telegramToken: '1:x', telegramChatId: '42' }) };
  const settings = { get: () => ({ language: o.lang ?? 'he' }) };
  const n = new Notifier({} as never, secrets as never, settings as never, state as never, {} as never);
  const sent: string[] = [];
  const bot = { fail: false, sendMessage: async (_chat: number, text: string) => (bot.fail ? Promise.reject(new Error('timeout')) : void sent.push(text)) };
  (n as unknown as { bot: unknown }).bot = bot;
  return { n, sent, bot };
}

test("the time to start again is said in the Mac's time as Core gives it: the hour and minute, nothing rounded", () => {
  assert.equal(byWords(now + 2 * H + 13 * 60_000, now, 'he'), 'היום 12:20');
  assert.equal(byWords(now + 4 * H + 13 * 60_000, now, 'he'), 'היום 14:20', 'Core gives the time on the half hour already: nothing is moved here');
  assert.equal(byWords(now + 4 * H + 13 * 60_000 + 59_000, now, 'en'), '14:20 today', 'never rounded up');
  assert.equal(byWords(now + 4 * H + 23 * 60_000, now, 'en'), '14:30 today');
  assert.equal(byWords(now + 20 * H, now, 'he'), 'מחר 06:07');
  assert.equal(byWords(now + 20 * H, now, 'en'), '06:07 tomorrow');
  assert.equal(byWords(now + 3 * 24 * H, now, 'he'), 'יום ראשון 10:07');
  assert.equal(byWords(now + 3 * 24 * H, now, 'en'), 'Sunday 10:07');
  assert.equal(byWords(now - 20 * 60_000, now, 'he'), 'היום 09:47', 'a time already past');
});

test('the stop message of a short break says by when to start everything again; the ordinary one is as before', async () => {
  const by = now + 20 * H;
  const he = notifier();
  await he.n.onOperation('quiet_stopped', { by }, now);
  await he.n.onOperation('quiet_stopped', {}, now);
  await he.n.onOperation('quiet_stopped', { disks: 'Made Up Disk', by }, now);
  assert.deepEqual(he.sent, [
    '🔌 הפסקה קצרה: הכל עצור והדיסקים הוצאו, אפשר לנתק אותם. צריך להפעיל הכל מחדש עד מחר 06:07 לכל המאוחר: הגדרות ← הדממת הכל ← "הפעל הכל מחדש". (בעוד כ-20 שעות)',
    '🔌 הכל עצור ודיסקי הספרייה הוצאו: אפשר לנתק אותם. אחרי שמחברים חזרה: הגדרות ← הדממת הכל ← "הפעל הכל מחדש".',
    '🔌 הכל עצור, אבל ה-Mac לא הוציא את: Made Up Disk. לפני שמנתקים אותם צריך להוציא אותם ב-Finder. אחרי שמחברים חזרה: הגדרות ← הדממת הכל ← "הפעל הכל מחדש". צריך להפעיל הכל מחדש עד מחר 06:07 לכל המאוחר. (בעוד כ-20 שעות)',
  ]);
  const en = notifier({ lang: 'en' });
  await en.n.onOperation('quiet_stopped', { by }, now);
  await en.n.onOperation('quiet_stopped', { none: true, by }, now);
  assert.deepEqual(en.sent, [
    '🔌 Short break: everything is stopped and the disks are ejected; they can be unplugged. Start everything again by 06:07 tomorrow at the latest: Settings → Stop everything → "Start everything again". (in about 20 hours)',
    '🔌 Everything is stopped, but no disk was ejected. Eject a disk in Finder before unplugging it. Once the disks are plugged back in: Settings → Stop everything → "Start everything again". Start everything again by 06:07 tomorrow at the latest. (in about 20 hours)',
  ]);
});

test('Telegram says how long is left, by the Mac\'s clock at the moment of sending, in whole hours: never more than ten minutes over what is left', async () => {
  // A break of 20 hours and 47 minutes.
  const a = notifier({ lang: 'en' });
  await a.n.onOperation('quiet_stopped', { by: now + 20 * H + 47 * 60_000 }, now);
  assert.match(a.sent[0], / \(in about 20 hours\)$/);
  // r3 says the hours really left when it goes out (it may go out late; a minute late is still "about 3 hours").
  const r = notifier({ lang: 'en' });
  await r.n.onQuietReminder('r3', { by: now + 3 * H }, now);
  await r.n.onQuietReminder('r3', { by: now + 3 * H - 60_000 }, now);
  await r.n.onQuietReminder('r1', { by: now + H }, now);
  await r.n.onQuietReminder('r1', { by: now + 89 * 60_000 }, now);
  await r.n.onQuietReminder('r1', { by: now + 119 * 60_000 }, now);
  await r.n.onQuietReminder('r1', { by: now + 44 * 60_000 }, now);
  assert.deepEqual(r.sent.map((x) => x.replace(/^.*\(/, '(')), ['(in about 3 hours)', '(in about 3 hours)', '(in about an hour)', '(in about an hour)', '(in about 2 hours)', '(in less than an hour)']);
  const h = notifier();
  await h.n.onQuietReminder('r3', { by: now + 3 * H + 59 * 60_000 }, now);
  await h.n.onQuietReminder('r1', { by: now + 50 * 60_000 }, now);
  await h.n.onQuietReminder('r1', { by: now + 10 * 60_000 }, now);
  assert.deepEqual(h.sent.map((x) => x.replace(/^.*\(/, '(')), ['(בעוד כ-4 שעות)', '(בעוד כשעה)', '(בעוד פחות משעה)']);
  // Past the time: the late messages are as they were.
  const l = notifier({ lang: 'en' });
  await l.n.onQuietReminder('late', { by: now - 60_000 }, now);
  assert.doesNotMatch(l.sent[0], /in about|in less/);
});

test('a short break that did not start is said on Telegram once, with the very reason the card gives, as an operation message', async () => {
  const he1 = notifier();
  assert.equal(await he1.n.onShortNotStarted({ code: 'unreadable' }, now), 'sent');
  assert.equal(await he1.n.onShortNotStarted({ code: 'settling', name: 'Made.Up.Recheck.S01E06', fromWait: true }, now), 'sent');
  assert.deepEqual(he1.sent, [
    '↩️ ההפסקה הקצרה לא התחילה: לא הצלחתי לקרוא את רשימת הטורנטים במשך 10 דקות. שום דבר לא נעצר, וההורדות ממשיכות.',
    // The name is isolated left to right in a Hebrew line (as a disk's name is), or the period jumps.
    '↩️ ההפסקה הקצרה לא התחילה: תוכנת ההורדות עדיין בודקת את הקבצים של \u2068Made.Up.Recheck.S01E06\u2069. ההדממה ממשיכה לחכות כרגיל.',
  ]);
  const en1 = notifier({ lang: 'en' });
  await en1.n.onShortNotStarted({ code: 'time_changed', by: now + 5 * H }, now);
  await en1.n.onShortNotStarted({ code: 'tight', fromWait: true }, now);
  assert.deepEqual(en1.sent, [
    '↩️ The short break did not start: The time changed: now it is by 15:07 today. You can press again. Nothing was stopped, and downloads carry on.',
    '↩️ The short break did not start: Less than two hours were left before everything must start again. The stop goes on waiting as before.',
  ]);
  // Operation messages off, or Telegram not linked: nothing goes out, and that is no failure. A send that fails says so.
  assert.equal(await notifier({ prefs: { operations: false } }).n.onShortNotStarted({ code: 'busy' }, now), 'off');
  assert.equal(await notifier({ linked: false }).n.onShortNotStarted({ code: 'busy' }, now), 'off');
  const down = notifier();
  down.bot.fail = true;
  assert.equal(await down.n.onShortNotStarted({ code: 'busy' }, now), 'failed');
});

test('a short break that did not start while the owner had paused the downloads before says they stay paused, on Telegram as on the card', async () => {
  const h = notifier();
  await h.n.onShortNotStarted({ code: 'unreadable', wasPaused: true }, now);
  const e = notifier({ lang: 'en' });
  await e.n.onShortNotStarted({ code: 'busy', wasPaused: true }, now);
  assert.deepEqual(h.sent, ['↩️ ההפסקה הקצרה לא התחילה: לא הצלחתי לקרוא את רשימת הטורנטים במשך 10 דקות. שום דבר לא נעצר, וההורדות נשארות מושהות, כמו שהיו.']);
  assert.deepEqual(e.sent, ['↩️ The short break did not start: A move or Organize began meanwhile and did not end in time. Nothing was stopped, and downloads stay paused, as they were.']);
});

test("Core's copy of why a short break did not start is the card's, word for word, in Hebrew and English", () => {
  for (const code of ['time_changed', 'tight', 'unreadable', 'busy', 'unknown', 'site', 'settling', 'mending', 'other']) {
    assert.equal(notStartedWhy.he[code], he.quiet.short.why[code], `he ${code}`);
    assert.equal(notStartedWhy.en[code], en.quiet.short.why[code], `en ${code}`);
  }
  assert.deepEqual(Object.keys(notStartedWhy.he).sort(), Object.keys(he.quiet.short.why).sort());
});

test('the time left says the next whole hour within ten minutes below it (2 h 50 to 2 h 59 is "about 3 hours"), otherwise rounds down: never more than ten minutes over what is left', async () => {
  const { leftWords } = await import('../src/notify/notifier.ts');
  const say = (min: number) => leftWords(now + min * 60_000, now, 'en');
  assert.equal(say(170), '(in about 3 hours)');
  assert.equal(say(179), '(in about 3 hours)');
  assert.equal(say(169), '(in about 2 hours)');
  assert.equal(say(110), '(in about 2 hours)');
  assert.equal(say(109), '(in about an hour)');
  assert.equal(say(45), '(in about an hour)');
  assert.equal(say(44), '(in less than an hour)');
  assert.equal(leftWords(now + 179 * 60_000, now, 'he'), '(בעוד כ-3 שעות)');
  // Every minute up to 30 hours: the hours said are never more than ten minutes over what is left, nor an hour under it.
  for (let min = 120; min <= 30 * 60; min++) {
    const n = Number(/about (\d+) hours/.exec(say(min))?.[1]);
    assert.ok(n * 60 - min <= 10 && min - n * 60 < 60, `${min} minutes said as ${n} hours`);
  }
});

test("a torrent's name is put into a Telegram sentence as it is, also with $' and $& in it", async () => {
  const a = notifier({ lang: 'en' });
  await a.n.onShortNotStarted({ code: 'unknown', name: "Made.Up.Ca$h.$'.$&.S01E01" }, now);
  assert.equal(a.sent[0], "↩️ The short break did not start: There is no telling how long Made.Up.Ca$h.$'.$&amp;.S01E01 can wait. Nothing was stopped, and downloads carry on.");
});
