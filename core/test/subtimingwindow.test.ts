import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import { READ_AGAIN_MS, canGoBack, codeOf, endLine, hasTiming, keepsLine, readFailLine, readsAgain, refusalLine, seconds, stateLine, stepTotal, translatedRetimeLine, withinLimit, type FileTiming } from '../../web/src/subtiming.ts';

// The subtitles window's rules for the timing of a subtitle file (web/src/subtiming.ts, used by SubtitleTiming and
// TranslationsLine): no React, so they run here, with the language files' own words.

type Words = Record<string, unknown>;
const say = (words: Words) => (p: { key: string; values?: Record<string, unknown> } | null) => {
  if (!p) return null;
  const found = p.key.split('.').reduce<unknown>((o, k) => (o as Words | undefined)?.[k], words);
  assert.equal(typeof found, 'string', `${p.key} is a sentence`);
  return (found as string).replace(/\{\{(\w+)\}\}/g, (_m, k) => String(p.values?.[k]));
};
const sayEn = say(en as never);
const sayHe = say(he as never);
const file = (over: Partial<FileTiming> = {}): FileTiming => ({ path: '/m/Cove.he.srt', total: 0, known: true, why: null, origin: 1, act: null, progress: null, by: null, last: null, ...over });

test('the seconds a sentence names have one digit after the point and are never negative', () => {
  assert.equal(seconds(-500), '0.5');
  assert.equal(seconds(1000), '1.0');
  assert.equal(seconds(-12_500), '12.5');
  assert.equal(seconds(-1234), '1.2');
  assert.equal(sayEn(stateLine(file({ total: -1500 }))), 'This file now shows 1.5 s earlier than it first did.');
  assert.equal(sayEn(stateLine(file({ total: 2000 }))), 'This file now shows 2.0 s later than it first did.');
  assert.equal(sayHe(stateLine(file({ total: -500 }))), 'הקובץ מוצג עכשיו 0.5 שנ׳ מוקדם יותר ממה שהיה בהתחלה.');
});

test('a step asks for the total Core holds plus or minus half a second, never what the window added up', () => {
  assert.equal(stepTotal(file({ total: -1234 }), -1), -1734);
  assert.equal(stepTotal(file({ total: -1234 }), 1), -734);
});

test('"back to the original timing" is offered only while the total is known, not zero, and nothing is out', () => {
  assert.equal(canGoBack(file({ total: -500 })), true);
  assert.equal(canGoBack(file({ total: 0 })), false);
  assert.equal(canGoBack(file({ total: -500, known: false })), false);
  assert.equal(canGoBack(file({ total: -500, act: 'retime' })), false);
});

test('a total not known says why: a restart in the middle of a move, or a re-time whose distance is not known', () => {
  assert.match(sayEn(stateLine(file({ known: false, why: 'restart' })))!, /restarted in the middle/);
  assert.match(sayEn(stateLine(file({ known: false, why: 'retime' })))!, /How far it moved is not known/);
  assert.deepEqual(stateLine(file({ act: 'retime', progress: 40 })), { key: 'subs.timing.retiming', percent: 40 });
  assert.equal(sayEn(stateLine(file())), 'This file is at its original timing.');
});

test('each end of a re-time has its own sentence; under a tenth of a second is "already in time"', () => {
  assert.equal(sayEn(endLine(file({ last: { what: 'retimed', ms: -1234, at: 1 } }))), 'Re-timed to the sound: moved 1.2 s earlier.');
  assert.equal(sayEn(endLine(file({ last: { what: 'retimed', ms: 800, at: 1 } }))), 'Re-timed to the sound: moved 0.8 s later.');
  assert.equal(sayEn(endLine(file({ last: { what: 'same', ms: 40, at: 1 } }))), 'Re-timed to the sound: it was already in time.');
  assert.equal(sayEn(endLine(file({ last: { what: 'noResult', ms: null, at: 1 } }))), 'The re-timing gave no result, and the file was not changed.');
  assert.match(sayEn(endLine(file({ last: { what: 'moved', ms: null, at: 1 } })))!, /only after playback is started again/);
  assert.equal(endLine(file({ last: { what: 'moved', ms: null, at: 1 }, act: 'step' })), null);
});

test('every refusal has its own sentence; a lost answer says tapping again is safe; a count begun again says so', () => {
  for (const [code, key] of [
    ['watching', 'subs.timing.errWatching'],
    ['translating', 'subs.timing.errTranslating'],
    ['busy', 'subs.timing.errBusy'],
    ['retime_busy', 'subs.timing.errRetimeBusy'],
    ['gone', 'subs.timing.errGone'],
    ['refused', 'subs.timing.errRefused'],
    ['subtitles_paused_held', 'subs.subtitles_paused_held'],
    ['subtitles_paused_copy', 'subs.subtitles_paused_copy'],
  ] as const) {
    assert.equal(refusalLine(code)?.key, key, code);
    assert.ok(sayEn(refusalLine(code)) && sayHe(refusalLine(code)), code);
  }
  assert.equal(refusalLine(null)?.key, 'subs.timing.errNoAnswer');
  assert.equal(refusalLine('engines_unavailable')?.key, 'subs.unavailable');
  // Nothing was moved: the timing changed meanwhile (U13).
  assert.equal(sayEn(refusalLine('changed')), 'The timing of this file changed meanwhile. Look at the line above and tap again.');
  assert.equal(sayHe(refusalLine('changed')), 'התזמון של הקובץ הזה השתנה בינתיים. הסתכל בשורה שלמעלה ולחץ שוב.');
  // Core got no answer from the engine: the state line says it (totalUnknownNoAnswer).
  assert.equal(refusalLine('no_answer'), null);
});

test('only a file ending in .srt in small letters has the Timing button, as the engine moves only those', () => {
  assert.equal(hasTiming('/m/Cove.he.srt'), true);
  assert.equal(hasTiming('/m/Cove.HE.SRT'), false);
  assert.equal(hasTiming('/m/Cove.he.Srt'), false);
  assert.equal(hasTiming('/m/.srt'), false);
  assert.equal(hasTiming('/m/Cove.he.ass'), false);
  assert.equal(hasTiming(null), false);
});

test('under "Translated": the re-time owed, running, and each of its ends', () => {
  assert.equal(sayEn(translatedRetimeLine({ state: 'owed', end: null, ms: null })), 'Re-timing to the sound is waiting its turn.');
  assert.equal(sayEn(translatedRetimeLine({ state: 'running', end: null, ms: null })), 'Re-timing to the sound…');
  assert.equal(sayHe(translatedRetimeLine({ state: 'done', end: 'retimed', ms: -1100 })), 'יושר לפי הקול: הוקדם ב-1.1 שנ׳.');
  assert.equal(sayEn(translatedRetimeLine({ state: 'done', end: 'unknown', ms: null })), 'Re-timed to the sound. How far it moved is not known, so going back to the original timing is not offered.');
  assert.equal(translatedRetimeLine({ state: 'done', end: 'refused', ms: null }), null);
  assert.equal(translatedRetimeLine(null), null);
});

test('a total under a tenth of a second, either way, is "at its original timing" and offers no "Back"', () => {
  for (const total of [40, 80, -80]) {
    assert.equal(sayEn(stateLine(file({ total }))), 'This file is at its original timing.', String(total));
    assert.equal(canGoBack(file({ total })), false, String(total));
  }
  assert.equal(sayEn(stateLine(file({ total: 100 }))), 'This file now shows 0.1 s later than it first did.');
  assert.equal(canGoBack(file({ total: 100 })), true);
  assert.equal(sayHe(stateLine(file({ total: -100 }))), 'הקובץ מוצג עכשיו 0.1 שנ׳ מוקדם יותר ממה שהיה בהתחלה.');
});

test('a total not known says its own cause: a restart, no answer from the engine, the file changed during a re-time, a re-time given up', () => {
  const cases = [
    ['restart', 'CineHarbor restarted in the middle of the last move, so it is not known whether it was applied. Check on the TV, and move again if needed.', 'CineHarbor הופעל מחדש באמצע ההזזה האחרונה, ולכן לא ידוע אם היא בוצעה. בדוק בטלוויזיה, והזז שוב אם צריך.'],
    // Also when the engine's connection was reset (it restarted under a step): no "in time" (W3).
    ['no_answer', 'The subtitle engine did not answer, so it is not known whether the last move was applied. Check on the TV, and move again if needed.', 'מנוע הכתוביות לא ענה, ולכן לא ידוע אם ההזזה האחרונה בוצעה. בדוק בטלוויזיה, והזז שוב אם צריך.'],
    ['gone', 'The file changed in the middle of the last re-timing, so how far it stands from its original timing is not known.', 'הקובץ השתנה באמצע היישור האחרון, ולכן לא ידוע כמה הוא רחוק מהתזמון המקורי שלו.'],
    ['gaveup', 'The re-timing was not seen to end, so it is not known whether the file moved.', 'לא ראיתי שהיישור הסתיים, ולכן לא ידוע אם הקובץ זז.'],
  ] as const;
  for (const [why, en1, he1] of cases) {
    assert.equal(sayEn(stateLine(file({ known: false, why }))), en1, why);
    assert.equal(sayHe(stateLine(file({ known: false, why }))), he1, why);
    assert.equal(canGoBack(file({ known: false, why, total: -500 })), false);
  }
  // A re-time that ended with a result that cannot be counted keeps its sentence.
  assert.match(sayEn(stateLine(file({ known: false, why: 'retime' })))!, /^Re-timed to the sound\. How far it moved is not known/);
  // Ends said by the state line are not said twice.
  assert.equal(endLine(file({ known: false, why: 'gaveup', last: { what: 'gaveUp', ms: null, at: 1 } })), null);
  assert.equal(endLine(file({ known: false, why: 'gone', last: { what: 'gone', ms: null, at: 1 } })), null);
});

test('a re-time given up, or whose file changed, is never said as done under "Translated" (Home and the window)', () => {
  assert.equal(sayEn(translatedRetimeLine({ state: 'done', end: 'gaveUp', ms: null })), 'The re-timing was not seen to end, so it is not known whether the file moved.');
  assert.equal(sayHe(translatedRetimeLine({ state: 'done', end: 'gaveUp', ms: null })), 'לא ראיתי שהיישור הסתיים, ולכן לא ידוע אם הקובץ זז.');
  assert.equal(sayEn(translatedRetimeLine({ state: 'done', end: 'gone', ms: null })), 'The file changed in the middle of the last re-timing, so how far it stands from its original timing is not known.');
});

test('an answer that is not Core’s own (a tunnel’s bare 5xx, a network failure, no JSON) is "no answer from home"', () => {
  const api = (status: number, code: string) => Object.assign(new Error(code), { status, code, info: {} });
  assert.equal(codeOf(new TypeError('Failed to fetch')), null);
  assert.equal(codeOf(api(524, '524')), null);
  assert.equal(codeOf(api(502, '502')), null);
  assert.equal(codeOf(api(404, '404')), null);
  assert.equal(codeOf(api(409, 'busy')), 'busy');
  assert.equal(codeOf(api(504, 'no_answer')), 'no_answer');
  assert.equal(codeOf(api(503, 'subtitles_paused_held')), 'subtitles_paused_held');
  assert.equal(refusalLine(codeOf(api(524, '524')))?.key, 'subs.timing.errNoAnswer');
});

test('on opening the control, a Core from before (not_found) and codes the window does not know say "not available", never "the engine did not move the file"', () => {
  for (const code of ['not_found', 'Not Found', 'something_new', 'refused']) assert.equal(readFailLine(code)?.key, 'subs.unavailable', code);
  assert.equal(readFailLine('engines_unavailable')?.key, 'subs.unavailable');
  assert.equal(readFailLine('subtitles_paused_copy')?.key, 'subs.subtitles_paused_copy');
});

test('opening the control with no answer of Core’s own says the subtitles could not be read right now, never "you can tap again": no tap was made', () => {
  assert.equal(readFailLine(null)?.key, 'subs.unavailable');
  assert.doesNotMatch(sayEn(readFailLine(null))!, /tap again/);
  assert.doesNotMatch(sayHe(readFailLine(null))!, /ללחוץ שוב/);
});

test('the control reads the file again every 5 seconds while any act is out, a step as well as a re-time, and stops when none is', () => {
  assert.equal(READ_AGAIN_MS, 5_000);
  assert.equal(readsAgain(file({ act: 'step' })), true);
  assert.equal(readsAgain(file({ act: 'retime', progress: 10 })), true);
  assert.equal(readsAgain(file()), false);
  assert.equal(readsAgain(null), false);
});

test('"no answer from home… you can tap again" stays only over the total the cut tap was computed from; a refusal stays; a line a read made goes at the next read that found the file', () => {
  // The line of a cut tap remembers the total and the count the tap was computed from (here: 0, count 1).
  const noAnswer = { ...refusalLine(null)!, from: { total: 0, origin: 1 } };
  // A read that shows the act still out: no tap is possible meanwhile, the state line says what is true.
  assert.equal(keepsLine(noAnswer, file({ act: 'retime', progress: 10 })), false);
  assert.equal(keepsLine(noAnswer, file({ act: 'step' })), false);
  // A read that shows the file where it was: the tap never reached home; tapping again sends the same total.
  assert.equal(keepsLine(noAnswer, file()), true);
  // A read that shows the move applied meanwhile: "the same move is never applied twice" would now be untrue — a tap
  // from here is a new move, another half second. The line goes; the state line says where the file stands.
  assert.equal(keepsLine(noAnswer, file({ total: 500 })), false);
  // A count that began again elsewhere, a total that is not known, a line that remembers nothing: it goes.
  assert.equal(keepsLine(noAnswer, file({ origin: 2 })), false);
  assert.equal(keepsLine(noAnswer, file({ known: false, why: 'no_answer' })), false);
  assert.equal(keepsLine(refusalLine(null)!, file()), false);
  // "Another change is in progress, try again in a moment": the buttons come back by the reads (W1), the line stays.
  assert.equal(keepsLine(refusalLine('busy'), file({ act: 'step' })), true);
  assert.equal(keepsLine(refusalLine('watching'), file()), true);
  // Opening with no answer, then a read that answered: the line of the failed read goes.
  assert.equal(keepsLine({ ...readFailLine(null), byRead: true }, file()), false);
  assert.equal(keepsLine(null, file()), false);
});

test('“another change of this file is still in progress” stays only while a read shows a change out; a read that shows none takes it away', () => {
  const busy = refusalLine('busy')!;
  assert.equal(busy.key, 'subs.timing.errBusy');
  assert.equal(keepsLine(busy, file({ act: 'step' })), true);
  assert.equal(keepsLine(busy, file({ act: 'retime', progress: 40 })), true);
  // The other device's step ended: the line would be untrue now, and the state line says where the file stands.
  assert.equal(keepsLine(busy, file({ total: -500, last: { what: 'moved', ms: null, at: 1 } })), false);
  assert.equal(keepsLine(busy, file({ known: false, why: 'no_answer' })), false);
  // Other refusals are kept as before.
  assert.equal(keepsLine(refusalLine('watching'), file()), true);
});

test('the window’s own limit: a request with no answer within it is "no answer from home"; one that answers in time is its answer', async () => {
  const never = new Promise<never>(() => {});
  const late = await withinLimit(never, 20).catch((e) => e);
  assert.equal(codeOf(late), null);
  assert.equal(await withinLimit(Promise.resolve(7), 20), 7);
  const refused = await withinLimit(Promise.reject(Object.assign(new Error('busy'), { status: 409, code: 'busy' })), 20).catch((e) => e);
  assert.equal(codeOf(refused), 'busy');
});

test('a refusal because the file is being re-timed has its own sentence, for a download, a delete and a translation', () => {
  assert.equal(sayEn(refusalLine('retiming')), 'This subtitle is being re-timed to the sound now. Try again when it is done.');
  assert.equal(sayHe(refusalLine('retiming')), 'הכתובית הזאת מיושרת עכשיו לפי הקול. נסה שוב כשזה יסתיים.');
});

test('the open control names its file the way its row does', () => {
  assert.equal(sayEn({ key: 'subs.timing.of', values: { name: 'Hebrew' } }), 'Timing of the subtitle: Hebrew');
  assert.equal(sayHe({ key: 'subs.timing.of', values: { name: 'עברית' } }), 'תזמון הכתובית: עברית');
});

test('the control shows the helpers’ own line: a total of 80 thousandths renders "at its original timing" with no Back, 100 renders 0.1 s with Back', async () => {
  // The control's look (TimingBody: no state, no hook), rendered as the page renders it, with the web's own settings.
  const { tsImport } = await import('tsx/esm/api');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const tsconfig = fileURLToPath(new URL('../../web/tsconfig.json', import.meta.url));
  // Typed by hand: Core's own settings know no JSX, so the component's own type cannot be read here.
  const { TimingBody } = (await tsImport('../../web/src/components/SubtitleTiming.tsx', { parentURL: import.meta.url, tsconfig })) as { TimingBody: import('react').FunctionComponent<Record<string, unknown>> };
  const t = (key: string, values?: Record<string, unknown>) => sayEn({ key, values })!;
  const render = (f: FileTiming) => {
    const html = renderToStaticMarkup(createElement(TimingBody, { t, path: f.path, name: 'Hebrew', file: f, busy: false, sayEnd: false, error: null, words: null, onMove: () => {}, onRetime: () => {} }));
    const line = /<p[^>]*data-timing-state[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '';
    return { line: line.replace(/<[^>]+>/g, '').trim(), back: html.includes(en.subs.timing.back) };
  };
  for (const total of [80, -80, 40, 0]) {
    const f = file({ total });
    assert.deepEqual(render(f), { line: sayEn(stateLine(f)), back: false }, String(total));
  }
  for (const total of [100, -1500]) {
    const f = file({ total });
    assert.deepEqual(render(f), { line: `${sayEn(stateLine(f))} ${en.subs.timing.back}`, back: true }, String(total));
  }
  const running = file({ act: 'retime', progress: 40 });
  assert.equal(render(running).line, `${sayEn(stateLine(running))} 40%`);
});

test('a read that does not hold the open file: with the folder not read the file shown stays and the line says the disk did not answer; else the file is gone', async () => {
  const { missingFile, keepBeside } = await import('../../web/src/subtiming.ts');
  const disk = missingFile(false);
  assert.equal(disk.keep, true);
  assert.equal(sayEn(disk.line), 'The disk this file is on did not answer just now, so nothing was changed. Try again in a moment.');
  assert.equal(sayHe(disk.line), 'הדיסק שהקובץ הזה נמצא עליו לא ענה כרגע, ולכן שום דבר לא השתנה. נסה שוב בעוד רגע.');
  for (const read of [undefined, true]) assert.deepEqual(missingFile(read), { keep: false, line: { key: 'subs.timing.errGone' } });
  // An act refused because the folder was not read says the same, never "the engine did not move the file".
  assert.equal(refusalLine('no_folder')?.key, 'subs.timing.errDisk');
  // The window's chips: a status whose folder was not read keeps the chips of the one before; one that was read is taken as it is.
  type Status = { beside?: { code2: string; path: string }[]; besideRead?: false; phonePlays?: string[] };
  const before: Status = { beside: [{ code2: 'he', path: '/m/Cove.Hebrew.srt' }], phonePlays: ['/m/Cove.Hebrew.srt'] };
  const notRead: Status = { beside: [], besideRead: false };
  const read: Status = { beside: [] };
  assert.deepEqual(keepBeside(notRead, before), { beside: before.beside, besideRead: false, phonePlays: before.phonePlays });
  assert.deepEqual(keepBeside(read, before), { beside: [] });
  assert.deepEqual(keepBeside(notRead, null), { beside: [], besideRead: false });
});

test('two files of one language are told apart: the one the engine does not list shows its name’s ending, and the one a copy for the phone takes is marked; a single file has no mark for the phone', async () => {
  const { chipMarks } = await import('../../web/src/subtiming.ts');
  const HE = '/m/Cove.he.srt';
  const LONG = '/m/Cove.Hebrew.srt';
  const EN = '/m/Cove.en.srt';
  const marks = chipMarks([{ code2: 'he', path: HE }, { code2: 'en', path: EN }, { code2: 'fr', path: null }], [{ code2: 'he', path: LONG }], [EN, LONG]);
  assert.deepEqual(marks.get(LONG), { ending: '.Hebrew.srt', phone: true });
  assert.deepEqual(marks.get(HE), { ending: null, phone: false });
  assert.deepEqual(marks.get(EN), { ending: null, phone: false }, 'the only English file: nothing to tell apart');
  // The other way round, and an older Core that does not say which.
  assert.equal(chipMarks([{ code2: 'he', path: HE }], [{ code2: 'he', path: LONG }], [HE]).get(HE)!.phone, true);
  assert.equal(chipMarks([{ code2: 'he', path: HE }], [{ code2: 'he', path: LONG }], undefined).get(LONG)!.phone, false);
  assert.equal(chipMarks([], [{ code2: 'en', path: '/m/Cove.en.sdh.srt' }], []).get('/m/Cove.en.sdh.srt')!.ending, '.en.sdh.srt');
  assert.equal((en as never as { subs: { forPhone: string } }).subs.forPhone, 'for the phone');
  assert.equal((he as never as { subs: { forPhone: string } }).subs.forPhone, 'לטלפון');
});
