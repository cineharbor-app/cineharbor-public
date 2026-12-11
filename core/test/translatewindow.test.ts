import { test } from 'node:test';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import { busyLine, homeLine, noProgressYet, queueNote, lookCounts, nextSlowClock, pausedAgain, pausedNote, percentOf, restartFailed, restartGoesOn, rowWord, SLOW_MS, stuckBlock } from '../../web/src/translatewindow.ts';

// The subtitles window's and Home's rules for a translation into Hebrew (web/src/translatewindow.ts, used by
// SubtitlesDialog and TranslationsLine): no React, so they run here, with the language files' own words.

type Words = Record<string, unknown>;
const tFor = (words: Words) => (key: string, values: Record<string, unknown> = {}) => {
  const found = key.split('.').reduce<unknown>((o, k) => (o as Words | undefined)?.[k], words);
  assert.equal(typeof found, 'string', `no words for ${key}`);
  return (found as string).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(values[k]));
};
const t = tFor(en as unknown as Words);
const say = (parts: { key: string; values?: Record<string, unknown> }[] | null, tr = t) => (parts ? parts.map((p) => tr(p.key, p.values)).join('') : null);
const job = (status: string, extra: Record<string, unknown> = {}) => ({ status, progress: 0, max: 0, message: '', stuck: false, ...extra });

test('the line under a busy Translate button says what Core says: waiting in the line with its place, not shown yet, not answering, stopped with an ending per reason', () => {
  const line = (s: Partial<Parameters<typeof busyLine>[0]>) => busyLine({ held: null, silent: false, notShown: false, job: null, ...s });
  // True whatever is ahead: a translation, a request on its way, a track being taken out of the video, one only waiting.
  assert.equal(say(line({ job: job('queued', { place: 1 }) }).parts), 'Waiting in line: another translation is ahead of it.');
  assert.equal(say(line({ job: job('queued', { place: 1 }) }).parts, tFor(he as unknown as Words)), 'ממתין בתור: תרגום אחר לפניו.');
  assert.equal(say(line({ job: job('queued', { place: 3 }) }).parts), 'Waiting in line (3 ahead).');
  assert.equal(say(line({ job: job('starting'), notShown: true }).parts), 'The subtitle engine has not shown this translation yet; checking again.');
  assert.equal(line({ job: job('starting'), notShown: true }).tone, 'muted', 'not said as a warning: the engine answers');
  // The engine silent: T6's line, also for a request still in the line or on its way.
  for (const st of ['queued', 'starting', 'running']) {
    const silent = line({ job: job(st, { place: 2 }), silent: true });
    assert.equal(say(silent.parts), en.subs.translateSilent, st);
    assert.equal(silent.tone, 'amber');
  }
  assert.equal(say(line({ job: job('starting', { message: 'extracting' }) }).parts), en.subs.translateExtracting);
  assert.equal(say(line({ job: job('running', { progress: 4, max: 10 }) }).parts), en.subs.translatingHint);
  // Waiting in the engine's own queue (behind a search): no sentence that says another title is being translated.
  assert.equal(say(line({ job: job('pending') }).parts), en.subs.translatingHint);
  // Subtitles stopped on purpose while it waits: the paused sentence, and an ending that fits the reason.
  // A running one too: what the engine loses with the stop goes back into the line and starts by itself.
  assert.equal(say(line({ held: 'subtitles_paused_held', job: job('queued') }).parts), `${en.subs.subtitles_paused_held} The translation starts by itself when the engines are back.`);
  assert.equal(say(line({ held: 'subtitles_paused_held', job: job('running') }).parts), `${en.subs.subtitles_paused_held} The translation starts by itself when the engines are back.`);
  assert.equal(say(line({ held: 'subtitles_paused_copy', job: job('running') }).parts), `${en.subs.subtitles_paused_copy} The translation starts by itself when the copy ends.`);
  assert.equal(say(line({ held: 'subtitles_paused_copy', job: job('running') }).parts, tFor(he as unknown as Words)), `${he.subs.subtitles_paused_copy} התרגום יתחיל לבד כשההעתקה תסתיים.`);
  assert.equal(say(line({ held: 'subtitles_paused_held', job: job('running') }).parts, tFor(he as unknown as Words)), `${he.subs.subtitles_paused_held} התרגום יתחיל לבד כשהמנועים יחזרו.`);
});

test('a request refused at once because subtitles are stopped asks for a new tap, with a beginning that fits its reason', () => {
  assert.equal(say(pausedAgain('subtitles_paused_held')), `${en.subs.subtitles_paused_held} When the engines are back, tap "Translate to Hebrew" again.`);
  assert.equal(say(pausedAgain('subtitles_paused_copy')), `${en.subs.subtitles_paused_copy} When the copy ends, tap "Translate to Hebrew" again.`);
  assert.equal(say(pausedAgain('subtitles_paused_copy'), tFor(he as unknown as Words)), `${he.subs.subtitles_paused_copy} כשההעתקה תסתיים, לחץ שוב על "תרגם לעברית".`);
  assert.equal(pausedAgain('bazarr_busy'), null);
});

test('the window’s twenty minutes count only looks in which the translation could move: not while it waits in a line, nor while the engine or subtitles are silent', () => {
  assert.equal(lookCounts({ held: null, tr: { hebrew: false, job: job('running') } }), true);
  assert.equal(lookCounts({ held: null, tr: { hebrew: false, job: job('queued') } }), false);
  assert.equal(lookCounts({ held: null, tr: { hebrew: false, job: job('pending') } }), false);
  assert.equal(lookCounts({ held: null, tr: { hebrew: false, job: job('running'), engineSilent: true } }), false);
  assert.equal(lookCounts({ held: 'subtitles_paused_copy', tr: null }), false);
  // Thirty minutes of a silent engine in the middle of a translation: only the time it was heard counts.
  let clock = { counted: 0, lastAt: 0 };
  const minute = 60_000;
  for (let m = 1; m <= 50; m++) clock = nextSlowClock(clock, m * minute, m < 10 || m > 40);
  assert.ok(clock.counted < SLOW_MS, `counted ${clock.counted / minute} minutes`);
  for (let m = 51; m <= 52; m++) clock = nextSlowClock(clock, m * minute, true);
  assert.ok(clock.counted >= SLOW_MS);
});

test('Home’s line says one title in its own state, and several titles in one sentence that does not depend on the number', () => {
  const row = (state: string, title = 'Paper Lantern', extra: Record<string, unknown> = {}) => ({ state, title, progress: null, ...extra });
  const line = (rows: ReturnType<typeof row>[], tr = t) => say(homeLine(rows as never), tr);
  assert.equal(line([]), null);
  assert.equal(line([row('done'), row('failed')]), null);
  assert.equal(line([row('running', 'Paper Lantern', { progress: 40 })]), 'Subtitles: translating ⁨Paper Lantern⁩ into Hebrew · 40%');
  assert.equal(line([row('starting')]), 'Subtitles: starting to translate ⁨Paper Lantern⁩ into Hebrew');
  assert.equal(line([row('waiting')]), 'Subtitles: the translation of ⁨Paper Lantern⁩ into Hebrew is waiting in line');
  assert.equal(line([row('paused')]), en.subs.queue.paused);
  for (const rows of [[row('running'), row('waiting'), row('waiting')], [row('starting'), row('starting')], [row('paused'), row('paused'), row('done')]]) {
    const n = rows.filter((r) => r.state !== 'done').length;
    assert.equal(line(rows), `Subtitles: translations into Hebrew in progress (${n})`);
    assert.doesNotMatch(line(rows) ?? '', /more in line/);
  }
  assert.equal(line([row('waiting'), row('running')], tFor(he as unknown as Words)), 'כתוביות: תרגומים לעברית בתהליך (2)');
  assert.equal(line([row('waiting')], tFor(he as unknown as Words)), 'כתוביות: תרגום לעברית של ⁨Paper Lantern⁩ ממתין בתור');
});

test('Home’s line stays while a single translation’s re-time is owed or running, with its sentence, and goes when it ended', () => {
  const done = (retime: unknown) => ({ state: 'done', title: 'Paper Lantern', progress: null, retime });
  const line = (rows: unknown[]) => say(homeLine(rows as never));
  assert.equal(line([done({ state: 'owed', end: null, ms: null, progress: null })]), 'Re-timing to the sound is waiting its turn.');
  assert.equal(line([done({ state: 'running', end: null, ms: null, progress: 40 })]), 'Re-timing to the sound…');
  assert.equal(line([done({ state: 'done', end: 'retimed', ms: -1100, progress: null })]), null);
  assert.equal(line([done(null)]), null);
  // A translation still in the line keeps today’s sentence.
  assert.equal(line([done({ state: 'owed', end: null, ms: null, progress: null }), { state: 'waiting', title: 'Paper Lantern', progress: null }]), 'Subtitles: the translation of ⁨Paper Lantern⁩ into Hebrew is waiting in line');
});

test('Home’s opened line says the translations are done one after the other only while a translation is in the line, not when only a re-time keeps the line', () => {
  const done = (retime: unknown) => ({ state: 'done', title: 'Paper Lantern', progress: null, retime });
  assert.equal(queueNote([done({ state: 'running', end: null, ms: null, progress: 40 })] as never), false);
  assert.equal(queueNote([done({ state: 'owed', end: null, ms: null, progress: null })] as never), false);
  for (const state of ['running', 'waiting', 'starting', 'paused']) assert.equal(queueNote([done(null), { state, title: 'Den', progress: null }] as never), true, state);
  assert.equal(queueNote([done(null), { state: 'failed', title: 'Den', progress: null }] as never), false);
});

test('every row of Home’s list says its own word, never only "…"', () => {
  const word = (state: string, progress: number | null = null) => say(rowWord({ state, progress } as never));
  assert.equal(word('running', 40), 'Translating · 40%');
  assert.equal(word('running'), en.subs.translating);
  assert.equal(word('waiting'), 'Waiting in line');
  assert.equal(word('starting'), 'Starting…');
  assert.equal(word('paused'), 'Waiting (subtitles are stopped)');
  assert.equal(word('done'), '✓ Done');
  assert.equal(word('failed'), 'Failed: ');
});

test('a look in which the engine has not shown the translation yet does not count toward the twenty minutes', () => {
  assert.equal(lookCounts({ held: null, tr: { hebrew: false, job: job('starting'), notShown: true } }), false);
  assert.equal(lookCounts({ held: null, tr: { hebrew: false, job: job('starting') } }), true);
});

test('a translation that does not move offers a restart: its own, or, for a title waiting behind it in the line, the subtitle engine’s with its own words', () => {
  assert.equal(stuckBlock(job('running')), null);
  assert.equal(stuckBlock(job('queued', { place: 1 })), null);
  const own = stuckBlock(job('running', { stuck: true }));
  assert.equal(t(own!.text), en.subs.translateStuck);
  assert.equal(t(own!.button), en.subs.translateRestart);
  assert.equal(own!.again, true, 'its own: asked again after the restart (answered "already running", and followed)');
  const ahead = stuckBlock(job('queued', { place: 2, stuck: true }));
  // True also when the one ahead is CineHarbor's own: it is sent again first, and the others follow it.
  assert.equal(t(ahead!.text), 'The translation ahead in line has not moved for over 10 minutes. This happens when a request to Gemini never comes back. You can restart the subtitle engine, which takes about half a minute: the translations in line then go on by themselves, one after the other.');
  assert.equal(t(ahead!.button), 'Restart the subtitle engine');
  assert.equal(ahead!.again, false, 'waiting behind it: nothing is asked again, the window follows its record');
  const th = tFor(he as unknown as Words);
  assert.equal(th(ahead!.text), 'התרגום שלפניו בתור לא מתקדם כבר יותר מ-10 דקות. זה קורה כשבקשה ל-Gemini לא חוזרת. אפשר להפעיל מחדש את מנוע הכתוביות, וזה לוקח כחצי דקה: התרגומים שבתור ימשיכו אז לבד, אחד אחרי השני.');
  assert.equal(th(ahead!.button), 'הפעל מחדש את מנוע הכתוביות');
});

test('Home’s note while subtitles are stopped says the stop’s own sentence and the ending of its own reason', () => {
  const row = (state: string, reason: string | null = null) => ({ state, title: 'Paper Lantern', progress: null, reason });
  assert.equal(pausedNote([row('running')] as never), null);
  assert.equal(say(pausedNote([row('done'), row('paused', 'subtitles_paused_copy')] as never)), `${en.subs.subtitles_paused_copy} The translation starts by itself when the copy ends.`);
  assert.equal(say(pausedNote([row('paused', 'subtitles_paused_held')] as never)), `${en.subs.subtitles_paused_held} The translation starts by itself when the engines are back.`);
  assert.equal(say(pausedNote([row('paused', 'subtitles_paused_copy')] as never), tFor(he as unknown as Words)), `${he.subs.subtitles_paused_copy} התרגום יתחיל לבד כשההעתקה תסתיים.`);
});

test('a translation the engine lost three times says so without naming a cause that may not be the one', () => {
  assert.equal(t('subs.translateErrors.cut'), 'The translation stopped in the middle three times, each time because the subtitle engine was stopped or restarted. The Hebrew file it left may be empty. Tap "Translate to Hebrew" again.');
  assert.equal(tFor(he as unknown as Words)('subs.translateErrors.cut'), 'התרגום נעצר באמצע שלוש פעמים, בכל פעם כי מנוע הכתוביות נעצר או הופעל מחדש. ייתכן שקובץ העברית נשאר ריק. לחץ שוב על "תרגם לעברית".');
});

test('the button shows a percent only for a job that runs with a size: none for one starting, waiting in the line or in the engine’s queue', () => {
  assert.deepEqual(percentOf(job('running', { progress: 40, max: 100 })), { value: 40, max: 100 });
  // What the record saw last while the engine lost the job (X2a's twenty seconds): said as it is.
  assert.deepEqual(percentOf(job('running', { progress: 40, max: 100 })), { value: 40, max: 100 });
  for (const st of ['starting', 'queued', 'pending']) assert.equal(percentOf(job(st, { progress: 40, max: 100 })), null, st);
  assert.equal(percentOf(job('running')), null, 'running with no size yet');
  assert.equal(percentOf(null), null);
});

test('a restart of the subtitle engine that did not answer says so in plain words, never the quota sentence; a refusal while subtitles are stopped keeps its paused sentence', () => {
  for (const code of ['Failed to fetch', 'HTTP 500', 'engines_unavailable', 'The operation was aborted due to timeout']) {
    const parts = restartFailed(code);
    assert.equal(say(parts), 'No answer about restarting the subtitle engine; it may still be coming up. Nothing is lost: this window keeps checking.', code);
    assert.equal(say(parts, tFor(he as unknown as Words)), 'לא התקבלה תשובה על ההפעלה מחדש של מנוע הכתוביות; ייתכן שהוא עדיין עולה. שום דבר לא אבד: החלון ממשיך לבדוק.', code);
    assert.ok(!say(parts)!.includes('quota'), code);
  }
  assert.equal(say(restartFailed('subtitles_paused_copy')), en.subs.subtitles_paused_copy);
  assert.equal(say(restartFailed('subtitles_paused_held')), en.subs.subtitles_paused_held);
});

test('the line about a restart that did not answer goes at the first look that shows the translation done or a job that moves', () => {
  const stuckJob = job('running', { progress: 40, max: 100, stuck: true });
  // The stuck job still listed as it was, or the record's last view: it stays.
  assert.equal(restartGoesOn(stuckJob, { hebrew: false, job: job('running', { progress: 40, max: 100 }) }), false);
  assert.equal(restartGoesOn(job('queued', { stuck: true }), { hebrew: false, job: job('queued', { place: 1 }) }), false);
  assert.equal(restartGoesOn(stuckJob, { hebrew: false, job: job('starting') }), false);
  assert.equal(restartGoesOn(stuckJob, null), false, 'a look that got no answer');
  // Done, a job that runs again after it waited or started, or one whose percent moved.
  assert.equal(restartGoesOn(stuckJob, { hebrew: true, job: null }), true);
  assert.equal(restartGoesOn(job('queued', { stuck: true }), { hebrew: false, job: job('running', { progress: 0, max: 100 }) }), true);
  assert.equal(restartGoesOn(job('starting'), { hebrew: false, job: job('running', { progress: 0, max: 100 }) }), true);
  assert.equal(restartGoesOn(stuckJob, { hebrew: false, job: job('running', { progress: 41, max: 100 }) }), true);
});

test('"the engine has the translation and has not said how far it is" shows only while a job is with the engine and has no percent: never for a request waiting in the line, waiting after a lost job, stopped on purpose, taking the track out, not shown yet or not answering', () => {
  const shows = (s: Partial<Parameters<typeof noProgressYet>[0]>) => noProgressYet({ held: null, silent: false, notShown: false, job: null, percent: null, ...s });
  assert.equal(shows({ job: job('running') }), true);
  assert.equal(shows({ job: job('pending') }), true);
  assert.equal(shows({ job: job('running', { progress: 300, max: 902 }), percent: { value: 300, max: 902 } }), false, 'a percent is shown instead');
  assert.equal(shows({ job: job('running'), percent: { value: 0, max: 902 } }), true, 'nothing done yet is no percent');
  assert.equal(shows({ job: job('queued', { place: 1 }) }), false);
  assert.equal(shows({ job: job('queued', { message: 'lost_waiting' }) }), false);
  assert.equal(shows({ job: job('starting') }), false);
  assert.equal(shows({ job: job('starting', { message: 'extracting' }) }), false);
  assert.equal(shows({ job: job('starting'), notShown: true }), false);
  assert.equal(shows({ job: job('running'), silent: true }), false);
  assert.equal(shows({ job: job('running'), held: 'subtitles_paused_copy' }), false);
  assert.equal(shows({ job: null }), false);
  // And no sentence of a state in which nothing was sent says that something was.
  for (const key of ['translateQueued', 'translateQueuedPlace', 'translateLostWaiting', 'translateExtracting', 'subtitles_paused_copy', 'subtitles_paused_held'] as const) {
    assert.doesNotMatch((en.subs as unknown as Record<string, string>)[key], /request was sent|has the translation/i, key);
    assert.doesNotMatch((he.subs as unknown as Record<string, string>)[key], /נשלחה|קיבל את התרגום/, key);
  }
});

test('a request that waits out its ten minutes after the engine dropped its job says so, in both languages, and not that another translation is ahead of it', () => {
  const line = busyLine({ held: null, silent: false, notShown: false, job: job('queued', { message: 'lost_waiting', place: 1 }) });
  assert.equal(say(line.parts), en.subs.translateLostWaiting);
  assert.match(say(line.parts)!, /ten minutes/);
  assert.match(say(line.parts, tFor(he as unknown as Words))!, /עשר דקות/);
  assert.equal(line.tone, 'muted');
});

test('a film whose English tracks inside the video are pictures says so: while the sites are searched for English, and, when none is found, the plain sentence with the search button’s name', async () => {
  const { translateFailText } = await import('../../web/src/translateText.ts');
  const line = (s: Partial<Parameters<typeof busyLine>[0]>) => busyLine({ held: null, silent: false, notShown: false, job: null, ...s });
  assert.equal(say(line({ job: job('starting', { message: 'searching_english' }) }).parts), en.subs.translateSearchingEnglish);
  const he_ = tFor(he as unknown as Words);
  const film = translateFailText(t as never, { message: 'image_no_english' }, 'movie');
  assert.equal(film.text, 'This film\'s built-in subtitles are pictures, not text, so they cannot be translated. No English text subtitle was found on the sites either. Try "Search all providers" for Hebrew, or try again tomorrow.');
  assert.equal(film.raw, null);
  assert.match(translateFailText(t as never, { message: 'image_no_english' }, 'episode').text, /^This episode's built-in subtitles/);
  assert.match(translateFailText(he_ as never, { message: 'image_no_english' }, 'tv').text, /של הפרק הזה/);
  assert.match(translateFailText(he_ as never, { message: 'image_no_english' }, 'movie').text, /"חפש בכל האתרים"/);
  assert.match(translateFailText(t as never, { message: 'image_sites_resting' }, 'movie').text, /daily limit/);
  // A search that did not work keeps CineHarbor's own words for "Details".
  assert.equal(translateFailText(t as never, { message: 'image_search_failed', words: 'the sites did not answer within 80 seconds' }, 'movie').raw, 'the sites did not answer within 80 seconds');
  // Never the old "stopped or restarted" sentence for any of them.
  for (const m of ['image_no_english', 'image_sites_resting', 'image_search_failed']) assert.doesNotMatch(translateFailText(t as never, { message: m }, 'movie').text, /stopped or restarted/);
});

test('a request ended because a downloaded English subtitle never showed says so, in both languages, with what to do next', async () => {
  const { translateFailText } = await import('../../web/src/translateText.ts');
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  const t = ((k: string, v?: Record<string, string>) => {
    const val = k.split('.').reduce((o: unknown, p) => (o as Record<string, unknown>)?.[p], en as unknown) as string;
    return String(val).replace(/\{\{(\w+)\}\}/g, (_x, n) => v?.[n] ?? '');
  }) as never;
  const said = translateFailText(t, { message: 'image_english_not_found' }, 'movie').text;
  assert.match(said, /did not show beside the film within two minutes/);
  assert.match(said, /^This film's built-in subtitles are pictures\./);
  assert.ok(he.subs.translateErrors.image_english_not_found.includes('{{whose}}'));
});
