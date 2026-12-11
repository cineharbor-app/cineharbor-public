import { test } from 'node:test';
import assert from 'node:assert/strict';
import { otherTracks, quietEnd, readingBlock, readingCard, translationErrorShown } from '../../web/src/subocr.ts';
import { busyLine, homeLine, rowWord } from '../../web/src/translatewindow.ts';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import type { OcrStatus } from '../../web/src/api.ts';

const st = (o: Partial<OcrStatus>): OcrStatus => ({ available: true, pictures: true, state: 'none', percent: null, held: null, reason: null, words: null, handed: null, lines: null, file: false, ...o });
const keys = (b: ReturnType<typeof readingBlock>) => (b ? [...b.parts, ...(b.more ?? [])].map((p) => p.key) : null);

test('the window offers to read the built-in English subtitles only when they are known to be pictures and Hebrew is missing', () => {
  assert.equal(readingBlock(st({}), { hebrewMissing: true })?.button, 'start');
  assert.equal(readingBlock(st({ pictures: false }), { hebrewMissing: true }), null);
  assert.equal(readingBlock(st({}), { hebrewMissing: false }), null);
  assert.equal(readingBlock(st({ available: false }), { hebrewMissing: true }), null);
});

test('while it reads, the window says how far, and that the translation starts by itself; while it waits, why', () => {
  const b = readingBlock(st({ state: 'ocr', percent: 40 }), { hebrewMissing: true })!;
  assert.deepEqual(b.parts, [{ key: 'subs.ocr.reading', values: { p: 40 } }]);
  assert.deepEqual(b.more, [{ key: 'subs.ocr.then' }]);
  assert.equal(b.button, undefined);
  assert.deepEqual(keys(readingBlock(st({ state: 'waiting', held: 'watching' }), { hebrewMissing: true })), ['subs.ocr.held.watching', 'subs.ocr.then']);
  assert.equal(readingBlock(st({ state: 'waiting', held: 'disk' }), { hebrewMissing: true })!.tone, 'amber');
  assert.deepEqual(keys(readingBlock(st({ state: 'extract', percent: 2 }), { hebrewMissing: true })), ['subs.ocr.starting', 'subs.ocr.then']);
});

test('at its end the window says what came of it, offers the English file, and a failure says what to do next', () => {
  const done = readingBlock(st({ state: 'handed', handed: 'asked', lines: 1200, file: true }), { hebrewMissing: true })!;
  assert.deepEqual(keys(done), ['subs.ocr.done', 'subs.ocr.doneAsked']);
  assert.equal(done.file, true);
  assert.equal(readingBlock(st({ state: 'handed', handed: 'no_key', file: true }), { hebrewMissing: true })!.settings, true);
  const failed = readingBlock(st({ state: 'failed', reason: 'step_failed', words: 'taking the track 0:3 out of the film (ffmpeg): exit code 1' }), { hebrewMissing: true })!;
  assert.deepEqual(keys(failed), ['subs.ocr.failed.step_failed']);
  assert.equal(failed.button, 'again');
  assert.match(failed.raw!, /exit code 1/);
  // Nothing to read: no "try again" that could only end the same way.
  assert.equal(readingBlock(st({ state: 'failed', reason: 'no_pictures' }), { hebrewMissing: true })!.button, undefined);
  assert.deepEqual(keys(readingBlock(st({ state: 'failed', reason: 'something_new' }), { hebrewMissing: true })), ['subs.ocr.failed.other']);
});

test('read, but a file of that name is already beside the film: the window says it was read and not written there, and offers the read file', () => {
  const b = readingBlock(st({ state: 'handed', handed: 'file_there', lines: 900, file: true }), { hebrewMissing: true })!;
  assert.deepEqual(keys(b), ['subs.ocr.doneNotBeside']);
  assert.equal(b.file, true);
  assert.equal(b.beside, false);
  // Read again is offered (Core says at the tap that the file there goes first).
  assert.equal(b.button, 'readAgain');
  assert.match(en.subs.ocr.doneNotBeside, /were read, but a file of that name is already beside the film, so it was not written there\. You can keep the read file\./);
  assert.ok(he.subs.ocr.doneNotBeside);
});

test('the offer says no picture leaves the Mac, never that nothing is sent; the wait is said as it really is', () => {
  for (const l of [en, he]) assert.doesNotMatch(l.subs.ocr.offer, /nothing is sent|שום דבר לא נשלח/);
  assert.match(en.subs.ocr.offer, /no picture leaves the Mac/);
  assert.match(he.subs.ocr.offer, /שום תמונה לא יוצאת מה-Mac/);
  assert.doesNotMatch(en.subs.ocr.then, /usually takes a few minutes/);
  assert.match(en.subs.ocr.then, /tens of minutes/);
  assert.match(he.subs.ocr.then, /עשרות דקות/);
});

test('the translation that waits for a reading says so in the window and on Home', () => {
  assert.deepEqual(busyLine({ held: null, silent: false, notShown: false, job: { status: 'starting', progress: 40, max: 100, message: 'reading' } }).parts, []);
  assert.deepEqual(homeLine([{ state: 'reading', title: 'Glass Isle', progress: 40, step: 'read' }])!.map((p) => p.key), ['subs.queue.reading', 'subs.queue.dot', 'subs.ocr.card.short.read', 'subs.queue.percent']);
});

test('every sentence of the reading is in both languages, and the failure codes Core sends each have one', () => {
  const codes = ['self_check', 'reader_broken', 'stopped', 'no_video', 'english_present', 'no_picture_track', 'no_pictures', 'step_failed', 'reader_unavailable', 'too_long', 'nothing_read', 'cut_too_often', 'waited_too_long', 'other'];
  for (const c of codes) {
    assert.ok((en.subs.ocr.failed as Record<string, string>)[c], `en ${c}`);
    assert.ok((he.subs.ocr.failed as Record<string, string>)[c], `he ${c}`);
  }
  assert.deepEqual(Object.keys(he.subs.ocr).sort(), Object.keys(en.subs.ocr).sort());
  assert.deepEqual(Object.keys(he.subs.ocr.held).sort(), Object.keys(en.subs.ocr.held).sort());
  assert.ok(he.subs.translateErrors.image_ocr_failed && en.subs.translateErrors.image_ocr_failed);
});

const fmt = { time: (ms: number) => `T${ms}`, dur: (ms: number) => `D${ms}` };
const cardKeys = (c: ReturnType<typeof readingCard>) => (c ? c.lines.map((l) => l.map((p) => p.key).join('+')) : null);

test('while a reading runs the window\'s card shows its step, a real percent for every phase, and a line that says why the bar stands', () => {
  const now = 1_000_000;
  const ex = readingCard(st({ state: 'extract', step: 'extract', stepPercent: 42, since: now - 600_000, etaMs: 830_000 }), now, fmt)!;
  assert.deepEqual([ex.n, ex.step, ex.percent, ex.canStop], [1, 'extract', 42, true]);
  assert.deepEqual(cardKeys(ex), ['subs.ocr.card.eta', 'subs.ocr.card.ran', 'subs.ocr.card.then']);
  assert.deepEqual(ex.lines[1][0].values, { start: `T${now - 600_000}`, ran: 'D600000' });
  // No progress yet: the bar at 0, and why.
  const early = readingCard(st({ state: 'extract', step: 'extract', stepPercent: null, since: now - 5_000 }), now, fmt)!;
  assert.equal(early.percent, 0);
  assert.equal(cardKeys(early)![0], 'subs.ocr.card.etaUnknown');
  const rd = readingCard(st({ state: 'ocr', step: 'read', stepPercent: 25, since: now - 60_000, etaMs: 120_000 }), now, fmt)!;
  assert.deepEqual([rd.n, rd.percent], [2, 25]);
  const cl = readingCard(st({ state: 'clean', step: 'clean', stepPercent: 50, since: now }), now, fmt)!;
  assert.deepEqual([cl.n, cl.percent, cardKeys(cl)![0]], [3, 50, 'subs.ocr.card.cleanNote']);
  const tr = readingCard(st({ state: 'handed', handed: 'asked', step: 'translate', stepPercent: 0, since: now - 30_000, translation: 'pending' }), now, fmt)!;
  assert.deepEqual([tr.n, tr.canStop, cardKeys(tr)![0]], [4, false, 'subs.ocr.card.engineWait']);
  // Waiting: why, and since when.
  const held = readingCard(st({ state: 'ocr', step: 'read', stepPercent: 25, held: 'watching', heldSince: now - 120_000 }), now, fmt)!;
  assert.deepEqual(cardKeys(held)!.slice(0, 2), ['subs.ocr.held.watching', 'subs.ocr.card.waitingSince']);
  assert.equal(held.tone, 'amber');
  // Nothing runs: no card.
  assert.equal(readingCard(st({ state: 'none' }), now, fmt), null);
  assert.equal(readingCard(st({ state: 'handed', handed: 'asked', step: null }), now, fmt), null);
  assert.equal(readingCard(st({ state: 'failed', reason: 'step_failed' }), now, fmt), null);
});

test('a reading stopped by the owner is said quietly with a way to begin again, and its translation\'s end is no red error', () => {
  const b = readingBlock(st({ state: 'failed', reason: 'stopped' }), { hebrewMissing: true })!;
  assert.deepEqual(keys(b), ['subs.ocr.failed.stopped']);
  assert.equal(b.tone, 'muted');
  assert.equal(b.button, 'start');
  assert.equal(quietEnd({ status: 'failed', message: 'ocr_stopped' }), true);
  assert.equal(quietEnd({ status: 'failed', message: 'source_is_image' }), false);
});

test('Home\'s row of a reading says its step and its percent, also while the track is taken out', () => {
  assert.deepEqual(rowWord({ state: 'reading', title: 'Glass Isle', progress: 42, step: 'extract' }), [{ key: 'subs.ocr.card.short.extract' }, { key: 'subs.queue.percent', values: { p: 42 } }]);
  assert.deepEqual(homeLine([{ state: 'reading', title: 'Glass Isle', progress: 42, step: 'extract' }])!.map((p) => p.key), ['subs.queue.reading', 'subs.queue.dot', 'subs.ocr.card.short.extract', 'subs.queue.percent']);
});

test('a translation\'s failure about the pictures never stacks with the reading\'s own lines: hidden while the reading is offered, runs, or has ended', () => {
  for (const code of ['image_no_english', 'source_is_image', 'image_ocr_failed', 'image_search_failed', 'ocr_stopped'])
    for (const s of [st({ state: 'none' }), st({ state: 'extract', step: 'extract' }), st({ state: 'failed', reason: 'reader_broken' }), st({ state: 'handed', handed: 'asked' })])
      assert.equal(translationErrorShown(code, s, false), false, `${code} with ${s.state}`);
  // Another failure of the translation is its own, and shown (not while the card stands for the translation).
  assert.equal(translationErrorShown('translation_failed', st({ state: 'handed', handed: 'asked' }), false), true);
  assert.equal(translationErrorShown('translation_failed', st({ state: 'handed', handed: 'asked' }), true), false);
  // No reading at all (an older Core, or no pictures known): every failure as before.
  assert.equal(translationErrorShown('source_is_image', st({ available: false }), false), true);
  assert.equal(translationErrorShown('source_is_image', st({ pictures: false }), false), true);
  assert.equal(translationErrorShown('source_is_image', null, false), true);
});

test('a reading made by an older reader is said, with "Read them again"; the film\'s other English tracks can be read instead, each with what tells it apart', () => {
  const tracks = [{ index: 3, title: null, deaf: false, frames: 2540 }, { index: 2, title: 'English SDH', deaf: true, frames: null }, { index: 5, title: null, deaf: true, frames: 2200 }];
  const old = readingBlock(st({ state: 'handed', handed: 'asked', older: true, file: true, tracks, track: 3 }), { hebrewMissing: false })!;
  assert.deepEqual(keys(old), ['subs.ocr.older']);
  assert.equal(old.button, 'readAgain');
  const others = otherTracks(st({ state: 'handed', handed: 'asked', tracks, track: 3 }));
  assert.deepEqual(others.map((o) => o.index), [2, 5]);
  assert.deepEqual(others[0].parts.map((p) => p.key), ['subs.ocr.readTrack', 'subs.ocr.trackTitle']);
  assert.deepEqual(others[1].parts.map((p) => [p.key, p.values]), [['subs.ocr.readTrack', { n: 3, of: 3 }], ['subs.ocr.trackDeaf', undefined], ['subs.ocr.trackFrames', { n: 1100 }]]);
  // One track, or a reading still running: nothing to choose.
  assert.deepEqual(otherTracks(st({ state: 'handed', tracks: [tracks[0]], track: 3 })), []);
  assert.deepEqual(otherTracks(st({ state: 'ocr', tracks, track: 3 })), []);
});

test('after a reading, "Read them again" is always offered, also once its English file was deleted (30 November 2026)', () => {
  for (const handed of ['asked', 'hebrew_present', 'hebrew_kept', 'in_line', 'file_there'] as const)
    assert.equal(readingBlock(st({ state: 'handed', handed, lines: 1600, file: true }), { hebrewMissing: false })!.button, 'readAgain', handed);
});

test('a Hebrew subtitle translated later from another English file is not said to come from the reading', () => {
  const b = readingBlock(st({ state: 'handed', handed: 'asked', lines: 1619, file: true, later: true }), { hebrewMissing: false })!;
  assert.deepEqual(keys(b), ['subs.ocr.doneEarlier']);
  assert.equal(b.tone, 'muted');
  assert.equal(b.button, 'readAgain');
  for (const lang of [en, he] as Record<string, unknown>[]) assert.equal(typeof ((lang.subs as Record<string, Record<string, unknown>>).ocr.doneEarlier), 'string');
  for (const lang of [en, he] as Record<string, unknown>[]) assert.equal(typeof ((lang.subs as Record<string, Record<string, unknown>>).ocr.englishFirst), 'string');
});

test('"the Hebrew file there was kept" is not said once that Hebrew file is gone (30 November 2026)', () => {
  for (const handed of ['hebrew_kept', 'hebrew_present'] as const) {
    const gone = readingBlock(st({ state: 'handed', handed, lines: 1619, file: true }), { hebrewMissing: true })!;
    assert.deepEqual(keys(gone), ['subs.ocr.done'], handed);
    assert.equal(gone.button, 'readAgain');
    // While it is still there, the sentence stays.
    const there = readingBlock(st({ state: 'handed', handed, lines: 1619, file: true }), { hebrewMissing: false })!;
    assert.equal(keys(there)!.length, 2, handed);
  }
});

test("a reading of the film's Hebrew pictures (for an offline copy) is said as Hebrew read from the pictures: no English words, no translation, and no button that would read the English", () => {
  const fmt = { time: () => '10:00', dur: () => '5 min' };
  const card = readingCard(st({ lang: 'he', state: 'ocr', step: 'read', stepPercent: 30, since: 1 }), 2, fmt)!;
  assert.equal(card.he, true);
  assert.ok(card.lines.flat().every((p) => !/card\.then$/.test(p.key)), 'never "the translation into Hebrew starts by itself"');
  assert.ok(card.lines.flat().some((p) => p.key === 'subs.ocr.card.thenHe'));
  const live = readingBlock(st({ lang: 'he', state: 'ocr', percent: 40 }), { hebrewMissing: true })!;
  assert.deepEqual(keys(live), ['subs.ocr.readingHe', 'subs.ocr.card.thenHe']);
  const done = readingBlock(st({ lang: 'he', state: 'handed', handed: 'hebrew_read', lines: 812, file: true }), { hebrewMissing: false })!;
  assert.deepEqual(keys(done), ['subs.ocr.doneHe']);
  assert.equal(done.button, undefined);
  assert.equal(done.file, undefined, 'no "Keep the English file"');
  const failed = readingBlock(st({ lang: 'he', state: 'failed', reason: 'no_picture_track' }), { hebrewMissing: true })!;
  assert.deepEqual(keys(failed), ['subs.ocr.failed.noHebrewPictures']);
  assert.equal(failed.button, undefined, 'a tap would read the English: the copy asks again by itself');
  assert.deepEqual(keys(readingBlock(st({ lang: 'he', state: 'failed', reason: 'hebrew_present' }), { hebrewMissing: false })), ['subs.ocr.failed.hebrew_present']);
  for (const dict of [en, he]) {
    const o = dict.subs.ocr;
    for (const k of [o.readingHe, o.doneHe, o.failed.noHebrewPictures, o.failed.hebrew_present, o.card.thenHe, o.card.titleHe, o.card.stepOfHe]) assert.ok(k.length > 5);
  }
  assert.doesNotMatch(en.subs.ocr.doneHe, /English/);
});
