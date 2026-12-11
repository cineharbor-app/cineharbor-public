// The decisions behind the page of "Erase and make ready for the library" (web/src/diskerase.ts): what a row of the
// Library disks card gets, when the red button is alive, what is sent, and the words of every state and refusal
// Core can send. Plain functions, tested here (Node reads the TypeScript files as they are). The last tests read
// Core's own sources: a code or a sentence Core can send must have its words in both languages.
// docs/STATE-MACHINES.md 13.8 and 13.22.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import {
  eraseOf, eraseRow, formatName, diskText, refusalText, readShow, readLook, nameOk, typedRight, kindAsked, kindChoices, formatLine, confirmReady, eraseBody,
  sheetTitle, yesWords, showLines, readJob, jobActive, jobView, readPlexRemove, plexRemoveView, sameDisk,
} from '../../web/src/diskerase.ts';
import { candidateLine, candidateView, rowActions, connectWords, adoptWords, scanRefusalKey } from '../../web/src/diskguards.ts';
import { restartWaits, updateBusy } from '../../web/src/updates.ts';

/** The app's `t` over one language file: the key's sentence with its values put in ('' or the default when there is none). */
const sayIn = (dict) => (key, vars = {}) => {
  const v = key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), dict);
  if (typeof v !== 'string') return 'defaultValue' in vars ? vars.defaultValue : key;
  return v.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));
};
const EN = sayIn(en);
const HE = sayIn(he);
const BOTH = [['en', EN], ['he', HE]];
const ISO = /[⁦-⁩]/g;
// Without the marks that set a name apart, and with plain spaces (a format's name is kept on one line).
const bare = (s) => s.replace(ISO, '').replaceAll('\u00a0', ' ');
const SSD_ID = 'CCCCCCCC-3333-4333-8333-CCCCCCCCCCCC';
const clock = () => '14:05';

// What Core shows for the empty SSD the Mac itself calls solid state (core/src/system/diskerase.ts `shown`).
const ssd = (o = {}) => ({
  name: 'Spare SSD', mount: '/Volumes/Spare SSD', size: 4e12, fsType: 'apfs', readOnly: false, kind: 'ssd', kindLikely: 'ssd',
  formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: null }, used: 2e8, almostEmpty: true, holdsCopy: false, libHolds: null, moreHere: false,
  moveEnded: null, sameAsOther: false, proposedName: 'Library 2', ...o,
});
// A disk the Mac does not call solid state: the owner is asked.
const asked = (o = {}) => ssd({ name: 'Old Disk', mount: '/Volumes/Old Disk', size: 24e12, fsType: 'exfat', kind: null, kindLikely: 'hdd', formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { format: 'Journaled HFS+', reason: 'hdd' } }, used: 9e12, almostEmpty: false, ...o });
const form = (o = {}) => ({ typed: 'Spare SSD', name: 'Library 2', kind: null, knows: false, ...o });
// The erase's record as the card gets it (`view`).
const job = (phase, o = {}) => ({
  id: 'a1b2c3', phase, mode: 'ready', disk: { name: 'Spare SSD', size: 4e12 }, newName: 'Library 2', format: 'APFS', startedAt: 1, actAt: null, lookAt: null, endedAt: null,
  until: 1_800_000_000_000, toolSeen: false, sentence: phase, code: null, data: null, repeated: false, said: null, result: null, missing: [], startMeanwhile: false, add: null, addWhy: null, ...o,
});

test('a row gets the erase button only with the id Core gave; why there is none is said only where the row cannot be added, and for an erase pending', () => {
  assert.deepEqual(eraseRow(EN, { reason: null, erase: { key: SSD_ID } }), { key: SSD_ID, words: null, noAdd: false });
  assert.deepEqual(eraseRow(EN, { reason: 'read_only', erase: { key: SSD_ID } }), { key: SSD_ID, words: null, noAdd: false });
  // An older Core, whose gate for a copy of a library was closed: its sentence and no button.
  assert.deepEqual(eraseRow(EN, { reason: 'disk_has_library', erase: { why: 'erase_copy_later' } }), { key: null, words: en.disks.err.erase_copy_later, noAdd: false });
  assert.deepEqual(eraseRow(HE, { reason: 'read_only', erase: { why: 'erase_part_of_set' } }), { key: null, words: he.disks.err.erase_part_of_set, noAdd: false });
  // A row with Add and no erase says nothing more…
  assert.deepEqual(eraseRow(EN, { reason: null, erase: { why: 'erase_not_external' } }), { key: null, words: null, noAdd: false });
  // A row that can be added, whose erase Core refuses because it could not find out what is on the disk, or because a
  // copy of a library is not erased yet: the sentence is said there too, and Add stays.
  for (const [lang, t, dict] of [['en', EN, en], ['he', HE, he]]) {
    assert.deepEqual(eraseRow(t, { reason: null, erase: { why: 'erase_copy_later' } }), { key: null, words: dict.disks.err.erase_copy_later, noAdd: false }, lang);
    // "Could not find out" on a row has the row's own words (nobody asked for an erase there), with or without Add.
    for (const reason of [null, 'disk_has_library', 'read_only']) assert.deepEqual(eraseRow(t, { reason, erase: { why: 'erase_unknown' } }), { key: null, words: dict.disks.erase.rowUnread, noAdd: false }, `${lang} ${reason}`);
  }
  assert.equal(en.disks.erase.rowUnread, 'I could not read what is on this disk, so I do not offer to erase it from here. Try again in a few minutes.');
  assert.equal(he.disks.erase.rowUnread, 'לא הצלחתי לקרוא מה יש על הדיסק הזה, ולכן אני לא מציע למחוק אותו מכאן. נסה שוב בעוד כמה דקות.');
  // The sheet keeps its own sentence for the same code.
  assert.equal(refusalText(EN, 'erase_unknown').text, en.disks.err.erase_unknown);
  // …except while an erase of it is pending: said, and no Add (Core refuses it).
  assert.deepEqual(eraseRow(EN, { reason: null, erase: { why: 'erase_pending' } }), { key: null, words: en.disks.err.erase_pending, noAdd: true });
  // A reason this page has no words for: no raw key in a sentence's place.
  assert.deepEqual(eraseRow(EN, { reason: 'disk_has_library', erase: { why: 'erase_something_new' } }), { key: null, words: null, noAdd: false });
});

test('an older Core, which sends no erase on a row, shows the row as before: no button, no sentence, no error', () => {
  for (const erase of [undefined, null, 'x', {}, { key: '' }, { key: 7 }, { why: '' }]) {
    assert.equal(eraseOf({ erase }), null);
    assert.deepEqual(eraseRow(EN, { reason: null, erase }), { key: null, words: null, noAdd: false });
  }
  const old = { name: 'Spare SSD', fsType: 'apfs', holdsLibrary: false };
  assert.deepEqual(rowActions(old), [{ kind: 'add' }]);
  assert.equal(candidateLine(old).words, null);
  // No erase route either: no card, and a look that is not one is no question.
  assert.equal(readJob(undefined), null);
  assert.equal(readJob({ error: 'no_mock' }), null);
  assert.equal(readLook(undefined), null);
});

test('a disk the Mac opened for reading only has no Add and says why, by its format', () => {
  assert.deepEqual(candidateView({ fsType: 'ntfs', reason: 'read_only' }), { add: false, reason: 'disks.erase.readOnlyWindows', exfatNote: false });
  assert.deepEqual(candidateView({ fsType: 'exfat', reason: 'read_only' }), { add: false, reason: 'disks.erase.readOnlyOther', exfatNote: false });
  assert.deepEqual(rowActions({ fsType: 'ntfs', reason: 'read_only' }), []);
});

test('the typed text must be the disk\'s present name exactly as shown: the case counts, spaces at the ends do not, one spelling of pointed letters', () => {
  assert.equal(typedRight('Spare SSD', 'Spare SSD'), true);
  assert.equal(typedRight('  Spare SSD ', 'Spare SSD'), true);
  for (const miss of ['spare ssd', 'Spare SSd', 'Spare SS', 'Spare SSDs', 'Spare  SSD', 'SpareSSD', '']) assert.equal(typedRight(miss, 'Spare SSD'), false, miss);
  // A name with two spaces in it is typed with both.
  assert.equal(typedRight('My  Disk', 'My  Disk'), true);
  assert.equal(typedRight('My Disk', 'My  Disk'), false);
  // "é" as one letter or as "e" and its accent: the same name.
  assert.equal(typedRight('Café', 'Café'), true);
  // A disk with no name: the word, in either language; the English word in any case.
  for (const word of ['erase', 'Erase', 'ERASE', ' erase ', 'מחק']) assert.equal(typedRight(word, null), true, word);
  for (const word of ['', 'delete', 'eras', 'מחקי']) assert.equal(typedRight(word, null), false, word);
  // A name of nothing but spaces is no name: typing nothing never confirms, the word does.
  for (const spaces of [' ', '   ', '\u00a0', '']) {
    assert.equal(typedRight('', spaces), false, JSON.stringify(spaces));
    assert.equal(typedRight(' ', spaces), false);
    assert.equal(typedRight('erase', spaces), true);
    const s = readShow(ssd({ name: spaces }));
    assert.equal(s.name, null);
    assert.equal(confirmReady(EN, s, form({ typed: '' })), false);
    assert.equal(confirmReady(EN, s, form({ typed: 'מחק' })), true);
    assert.equal(readJob(job('checking', { disk: { name: spaces, size: 4e12 } })).disk.name, null);
  }
});

test('the new name\'s letters, as Core rules them', () => {
  for (const ok of ['Library 2', 'A', 'a-b_c 9', 'x'.repeat(27)]) assert.equal(nameOk(ok), true, ok);
  for (const bad of ['', ' Library', 'Library ', 'Lib  2', '-x', 'x'.repeat(28), 'ספרייה', 'Lib/2', 'Lib.2']) assert.equal(nameOk(bad), false, bad);
});

test('the red button is dead until the name is typed exactly, the new name is in order, the kind is answered when asked and the box is ticked when asked', () => {
  const s = readShow(ssd());
  assert.equal(confirmReady(EN, s, form()), true);
  for (const typed of ['', 'Spare', 'spare ssd', 'Spare SSD x']) assert.equal(confirmReady(EN, s, form({ typed })), false, typed);
  for (const name of ['', 'Library  2', 'ספרייה']) assert.equal(confirmReady(EN, s, form({ name })), false, name);
  // The Mac did not say what kind of disk it is: not before the owner answers.
  const a = readShow(asked());
  assert.equal(kindAsked(a), true);
  assert.equal(kindAsked(s), false);
  assert.equal(confirmReady(EN, a, form({ typed: 'Old Disk' })), false);
  assert.equal(confirmReady(EN, a, form({ typed: 'Old Disk', kind: 'hdd' })), true);
  // A disk that holds a library's folders: not without the tick.
  const copy = readShow(ssd({ holdsCopy: true, libHolds: 9e12 }));
  assert.equal(confirmReady(EN, copy, form()), false);
  assert.equal(confirmReady(EN, copy, form({ knows: true })), true);
  // APFS that would have to become the hard disk's format: said as soon as he answers, and the button stays dead.
  const apfs = readShow(asked({ fsType: 'apfs', formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { why: 'erase_shape_apfs' } } }));
  assert.equal(confirmReady(EN, apfs, form({ typed: 'Old Disk', kind: 'hdd' })), false);
  assert.deepEqual(formatLine(EN, apfs, { kind: 'hdd' }), { ok: false, text: en.disks.err.erase_shape_apfs });
  assert.equal(confirmReady(EN, apfs, form({ typed: 'Old Disk', kind: 'ssd' })), true);
});

test('what is sent: the token, the typed text, the new name, the kind only when it was asked, the tick only when it was asked — never a mount or a device', () => {
  const s = readShow(ssd());
  assert.deepEqual(eraseBody('t'.repeat(32), s, form({ kind: 'hdd', knows: true })), { token: 't'.repeat(32), typed: 'Spare SSD', name: 'Library 2' });
  const a = readShow(asked({ holdsCopy: true }));
  assert.deepEqual(eraseBody('t'.repeat(32), a, form({ typed: ' Old Disk', kind: 'hdd', knows: true })), { token: 't'.repeat(32), typed: ' Old Disk', name: 'Library 2', kind: 'hdd', knowsCopy: true });
  for (const k of Object.keys(eraseBody('t', a, form({ kind: 'ssd', knows: true })))) assert.ok(['token', 'typed', 'name', 'kind', 'knowsCopy'].includes(k), k);
});

test('the format line says the format the disk will get and why; the likelier kind is offered first', () => {
  assert.deepEqual(formatLine(EN, readShow(ssd()), { kind: null }), { ok: true, text: en.disks.erase.formatSsd });
  const a = readShow(asked());
  assert.equal(formatLine(EN, a, { kind: null }), null);
  assert.deepEqual(formatLine(EN, a, { kind: 'hdd' }), { ok: true, text: en.disks.erase.formatHdd });
  assert.deepEqual(formatLine(EN, a, { kind: 'ssd' }), { ok: true, text: en.disks.erase.formatSsd });
  const oldMap = readShow(asked({ formats: { ssd: { format: 'Journaled HFS+', reason: 'oldMap' }, hdd: { format: 'Journaled HFS+', reason: 'hdd' } } }));
  assert.deepEqual(formatLine(EN, oldMap, { kind: 'ssd' }), { ok: true, text: en.disks.erase.formatOldMap });
  const missing = readShow(asked({ formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { why: 'erase_format_missing', data: { format: 'Journaled HFS+' } } } }));
  assert.match(bare(formatLine(EN, missing, { kind: 'hdd' }).text), /\(Mac OS Extended \(Journaled\)\)/);
  // Kept on one line inside its sentence: no plain space to break at.
  assert.match(formatLine(HE, missing, { kind: 'hdd' }).text, /\u2068Mac\u00a0OS\u00a0Extended\u00a0\(Journaled\)\u2069/);
  assert.deepEqual(kindChoices(a), ['hdd', 'ssd']);
  assert.deepEqual(kindChoices(readShow(asked({ kindLikely: 'ssd' }))), ['ssd', 'hdd']);
  assert.equal(formatName('Journaled HFS+'), 'Mac OS Extended (Journaled)');
  assert.equal(formatName('APFS'), 'APFS');
});

test('the sheet says which disk, what is on it as Core read it, and the copy\'s warning only for a disk that holds one', () => {
  const date = () => '3.11.2026';
  const plain = showLines(EN, readShow(ssd()), { kind: null }, date);
  assert.equal(bare(plain.what), '4.00 TB · SSD · apfs');
  assert.deepEqual(plain.facts, [en.disks.erase.almostEmpty]);
  assert.deepEqual(plain.warn, []);
  assert.equal(bare(sheetTitle(EN, readShow(ssd()))), 'Erase "Spare SSD"?');
  assert.equal(bare(yesWords(EN, readShow(ssd()))), 'Erase "Spare SSD"');
  // The kind is "disk" until the owner says which.
  const a = readShow(asked({ holdsCopy: true, libHolds: 7e12, moreHere: true, moveEnded: '2026-11-03T10:00:00.000Z', sameAsOther: true }));
  assert.equal(bare(showLines(EN, a, { kind: null }, date).what), '24.00 TB · disk · exfat');
  assert.equal(bare(showLines(EN, a, { kind: 'hdd' }, date).what), '24.00 TB · hard disk · exfat');
  const copy = showLines(EN, a, { kind: null }, date);
  assert.deepEqual(copy.warn.map(bare), ['Another disk that is plugged in has the same name and size. This one is at /Volumes/Old Disk and has 9.00 TB on it.', en.disks.erase.holdsCopy, en.disks.erase.moreHere]);
  assert.deepEqual(copy.facts.map(bare), ['On it now: 9.00 TB of 24.00 TB.', 'Your library\'s disks hold 7.00 TB now.', 'The last library move ended on 3.11.2026.']);
  // A disk with no name: its size in the question, and plain words on the button.
  const bareDisk = readShow(ssd({ name: null }));
  assert.equal(bare(sheetTitle(HE, bareDisk)), 'למחוק את הדיסק הזה (4.00 TB)?');
  assert.equal(yesWords(HE, bareDisk), he.disks.erase.yesNoName);
  // A read-only disk repeats its row's sentence.
  // The warning goes by the way the disk counts as a copy: its own words for files outside the library's folders and
  // for the old disk of a library move; an older Core, which names no way, gets the words there were.
  for (const [by, key] of [['library', 'holdsCopy'], ['folder', 'holdsCopyFolder'], ['move', 'holdsCopyMove'], [undefined, 'holdsCopy'], ['something new', 'holdsCopy']]) {
    for (const [lang, t, dict] of [['en', EN, en], ['he', HE, he]]) assert.ok(showLines(t, readShow(asked({ holdsCopy: true, copyBy: by })), { kind: null }, date).warn.includes(dict.disks.erase[key]), `${by} in ${lang}`);
  }
  // Each of them asks for the tick; no warning and no tick without a copy, whatever way is named.
  for (const by of ['library', 'folder', 'move']) assert.equal(confirmReady(EN, readShow(ssd({ holdsCopy: true, copyBy: by })), { typed: 'Spare SSD', name: 'Library 2', kind: null, knows: false }), false, by);
  assert.deepEqual(showLines(EN, readShow(ssd({ holdsCopy: false, copyBy: 'move' })), { kind: null }, date).warn, []);
  assert.ok(showLines(EN, readShow(ssd({ readOnly: true, fsType: 'ntfs' })), { kind: null }, date).facts.includes(en.disks.erase.readOnlyWindows));
  assert.ok(showLines(EN, readShow(ssd({ readOnly: true, fsType: 'exfat' })), { kind: null }, date).facts.includes(en.disks.erase.readOnlyOther));
});

test('a look is a question only with a token and what to show; without them it is a question that can no longer be answered', () => {
  assert.deepEqual(readLook({ id: 'x', state: 'reading' }), { state: 'reading' });
  const ready = readLook({ id: 'x', state: 'ready', token: 'a'.repeat(32), show: ssd() });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.token, 'a'.repeat(32));
  assert.deepEqual(readLook({ id: 'x', state: 'ready' }), { state: 'refused', code: 'erase_question_old', data: null, repeated: false });
  // Each alone is not enough: a used look has what to show and no token; a token with nothing to show asks nothing.
  assert.equal(readLook({ id: 'x', state: 'ready', show: ssd() }).state, 'refused');
  assert.equal(readLook({ id: 'x', state: 'ready', token: 'a'.repeat(32) }).state, 'refused');
  assert.equal(readLook({ id: 'x', state: 'ready', token: '', show: ssd() }).state, 'refused');
  assert.deepEqual(readLook({ id: 'x', state: 'refused', code: 'erase_mac_silent', repeated: true }), { state: 'refused', code: 'erase_mac_silent', data: undefined, repeated: true });
});

test('while it runs the card says what the Mac is doing, why it waits and until when', () => {
  const lines = (j) => jobView(EN, readJob(j), clock).lines.map(bare);
  assert.deepEqual(lines(job('checking')), ['Checking "Spare SSD" once more before it is erased… This takes up to 4 minutes. You can close this page.']);
  assert.deepEqual(lines(job('erasing')), ['The Mac is erasing "Spare SSD" and naming it "Library 2". I wait for the Mac up to 10 minutes. You can close this page. Do not unplug the disk.']);
  assert.deepEqual(lines(job('looking', { sentence: 'looking', toolSeen: true })), ['Checking that the disk came up under its new name. I look again every minute, until 14:05 at the latest. You can close this page. Do not unplug the disk.']);
  assert.deepEqual(lines(job('looking', { sentence: 'lookingUnseen' })), ['I did not see the Mac finish erasing "Spare SSD", so I keep looking, until 14:05 at the latest. Do not use the disk and do not unplug it.']);
  // "Start everything again" met the erase: both go on, and the card says so.
  assert.deepEqual(lines(job('erasing', { startMeanwhile: true })).slice(1), [en.disks.erase.startMeanwhile]);
  for (const phase of ['checking', 'erasing', 'looking']) {
    const v = jobView(EN, readJob(job(phase)), clock);
    assert.deepEqual([v.tone, v.buttons, v.add, jobActive(readJob(job(phase)))], ['wait', [], null, true], phase);
  }
  // A disk with no name is named by its size.
  assert.match(bare(jobView(HE, readJob(job('checking', { disk: { name: null, size: 4e12 } })), clock).lines[0]), /^בודק את הדיסק בלי שם \(4\.00 TB\) פעם נוספת/);
});

test('after success: one button, with the mount and the id Core gave — and none when the disk is not to be added now', () => {
  const add = { mount: '/Volumes/Library 2', uuid: 'DDDDDDDD-4444-4444-8444-DDDDDDDDDDDD' };
  const done = jobView(EN, readJob(job('done', { sentence: 'done', add, result: { mount: add.mount } })), clock);
  assert.deepEqual(done.lines.map(bare), ['The disk is erased. Its name is now "Library 2" (APFS). It is ready for the library.']);
  assert.deepEqual([done.add, done.buttons, done.tone], [add, ['add', 'notNow'], 'ok']);
  // An answer with the mount and no id (or the other way round) gives no button: the Add is never sent by the mount alone.
  for (const half of [{ mount: add.mount }, { uuid: add.uuid }, null]) assert.equal(jobView(EN, readJob(job('done', { sentence: 'done', add: half })), clock).add, null);
  const stopped = jobView(EN, readJob(job('done', { sentence: 'doneStopped', addWhy: 'stop_everything_on', format: 'Journaled HFS+' })), clock);
  assert.deepEqual(stopped.lines.map(bare), ['The disk is erased. Its name is now "Library 2" (Mac OS Extended (Journaled)). Add it to the library after you start everything again.']);
  assert.deepEqual([stopped.add, stopped.buttons], [null, ['close']]);
  // Locked by something other than Stop everything: "after you start everything again" would not be true.
  const moving = jobView(EN, readJob(job('done', { sentence: 'doneStopped', addWhy: 'library_move_running' })), clock);
  assert.deepEqual(moving.lines.map(bare), ['The disk is erased. Its name is now "Library 2" (APFS). It is ready for the library.', en.disks.err.library_move_running]);
  assert.equal(moving.add, null);
  const other = jobView(EN, readJob(job('done', { sentence: 'doneOtherMount', addWhy: 'other_mount', result: { mount: '/Volumes/Library 2 1' }, add })), clock);
  assert.match(bare(other.lines[0]), /the Mac opened it at "\/Volumes\/Library 2 1" because/);
  assert.deepEqual([other.add, other.buttons], [null, ['close']]);
});

test('an erase the Mac refused, and one whose end is not known, each say what happened and what to do next', () => {
  const said = 'Error: -69888: Couldn\'t unmount disk';
  const kinds = { failed: /What the Mac said is under Details\.$/, failedInUse: /Close any Finder window/, failedNotAllowed: /did not let CineHarbor do it/, failedGone: /Check its cable/ };
  for (const [sentence, words] of Object.entries(kinds)) {
    const v = jobView(EN, readJob(job('failed', { sentence, said })), clock);
    assert.match(bare(v.lines[0]), words, sentence);
    assert.match(bare(v.lines[0]), /^The Mac did not erase "Spare SSD"/);
    assert.deepEqual([v.lines.length, v.details, v.buttons, v.tone], [1, said, ['close'], 'bad']);
  }
  const unknown = jobView(EN, readJob(job('unknown', { sentence: 'unknown' })), clock);
  assert.match(bare(unknown.lines[0]), /^I do not know whether "Spare SSD" was erased/);
  assert.deepEqual([unknown.lines.length, unknown.buttons, unknown.tone], [1, ['close'], 'unknown']);
  assert.match(bare(jobView(EN, readJob(job('unknown', { sentence: 'unknownUnchanged' })), clock).lines[0]), /^"Spare SSD" looks unchanged now/);
  // Another disk is missing from the Mac's list after the act: that one sentence alone, with the names — it says the
  // restart words itself, so the first sentence is not said beside it (whatever sentence Core names).
  for (const sentence of ['unknownOthers', 'unknown', 'unknownUnchanged']) {
    const others = jobView(EN, readJob(job('unknown', { sentence, missing: ['Library Disk', 'Photos'] })), clock);
    assert.equal(others.lines.length, 1, sentence);
    assert.match(bare(others.lines[0]), /^After the erase the Mac no longer lists: Library Disk, Photos\./);
    assert.deepEqual([others.buttons, others.tone], [['close'], 'unknown']);
  }
  // That one sentence carries what the first one did, in its words, each once: not to use the disk, what the app will
  // not do until the Mac is restarted, and to restart the Mac and look at the row.
  for (const [dict, parts] of [
    [en, ['Do not use the disk you chose and do not put files on it.', 'Until the Mac is restarted, the app will not add, rename or erase this disk.', 'Restart the Mac, then look at the disk\'s row: it shows what the disk is now.']],
    [he, ['אל תשתמש בדיסק שבחרת ואל תשים עליו קבצים.', 'עד שה-Mac יופעל מחדש, האפליקציה לא תוסיף, לא תשנה שם ולא תמחק את הדיסק הזה.', 'הפעל מחדש את ה-Mac, ואז הסתכל בשורה של הדיסק: היא תראה מה הוא עכשיו.']],
  ]) {
    for (const part of parts) assert.equal(dict.disks.erase.unknownOthers.split(part).length, 2, part);
    // The last two are the very words of the first "not known" sentence.
    for (const part of parts.slice(1)) assert.ok(dict.disks.erase.unknown.includes(part), part);
  }
  // Each of the three says by itself that the disk is not offered again until the Mac is restarted, in the same words.
  for (const sentence of ['unknown', 'unknownUnchanged', 'unknownOthers']) {
    const lines = (t) => jobView(t, readJob(job('unknown', { sentence, missing: sentence === 'unknownOthers' ? ['Photos'] : [] })), clock).lines.map(bare);
    assert.match(lines(EN).at(-1), /Until the Mac is restarted, the app will not add, rename or erase (this disk|"Spare SSD")\./, sentence);
    assert.match(lines(HE).at(-1), /עד שה-Mac יופעל מחדש, האפליקציה לא תוסיף, לא תשנה שם ולא תמחק את (הדיסק הזה|"Spare SSD")\./, sentence);
  }
  // None of them offers to try again, and none says "erased" or "not erased" on a guess.
  for (const s of ['unknown', 'unknownUnchanged', 'unknownOthers']) assert.doesNotMatch(en.disks.erase[s], /try again|ask again|in a few minutes/, s);
});

const coreFile = (f) => fs.readFileSync(fileURLToPath(new URL(`../../core/src/${f}`, import.meta.url)), 'utf8');
const coreFiles = (dir = '') =>
  fs.readdirSync(fileURLToPath(new URL(`../../core/src/${dir}`, import.meta.url)), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? coreFiles(`${dir}${e.name}/`) : e.name.endsWith('.ts') ? [`${dir}${e.name}`] : []));
/** Every code Core can send for the erase: `erase_*` and `disk_erase_running` anywhere, and the "busy" codes of the Library disks. */
function coreCodes() {
  const codes = new Set();
  for (const f of coreFiles()) for (const m of coreFile(f).matchAll(/'(erase_[a-z_]+|disk_erase_running)'/g)) codes.add(m[1]);
  for (const m of coreFile('system/librarydisks.ts').matchAll(/'(busy_[a-z_]+)'/g)) codes.add(m[1]);
  return [...codes].sort();
}

test('every "what is true now" of a refusal for the mode, and every sentence of the erase\'s card that Core can send, has its words in both languages', () => {
  const src = coreFile('system/diskerase.ts');
  // `calm()`: each `not('…')`, and the two the check itself gives.
  const nows = new Set();
  for (const m of src.matchAll(/\bnot\(([^;]*)\);/g)) for (const w of m[1].matchAll(/'([A-Za-z]+)'/g)) nows.add(w[1]);
  for (const m of src.matchAll(/now: [^}]*\}/g)) for (const w of m[0].matchAll(/\? '([A-Za-z]+)' : '([A-Za-z]+)'/g)) (nows.add(w[1]), nows.add(w[2]));
  nows.delete('ready');
  for (const must of ['engines', 'enginesStarting', 'held', 'stopWaiting', 'stopping', 'starting', 'shortBreak', 'disconnected', 'move', 'itemMoves', 'update']) assert.ok(nows.has(must), `Core's sources no longer name "${must}"`);
  for (const now of nows) {
    for (const [lang, dict] of [['en', en], ['he', he]]) assert.equal(typeof dict.disks.erase.now[now], 'string', `no words for now "${now}" in ${lang}`);
    assert.ok(refusalText(EN, 'erase_not_calm', { now }).text.includes(en.disks.erase.now[now]));
  }
  // A value of a newer Core: plain words, not a blank.
  assert.ok(refusalText(HE, 'erase_not_calm', { now: 'somethingNew' }).text.includes(he.disks.erase.now.other));
  // The card's `sentence`: every word the view can choose, and the two phases it passes through as they are.
  const block = /const sentence =([\s\S]*?);\n/.exec(src)?.[1] ?? '';
  const sentences = new Set(['checking', 'erasing']);
  for (const m of block.matchAll(/[?:(] ?'([A-Za-z]+)'/g)) sentences.add(m[1]);
  for (const must of ['looking', 'lookingUnseen', 'done', 'doneStopped', 'doneOtherMount', 'failed', 'failedInUse', 'failedNotAllowed', 'failedGone', 'unknown', 'unknownUnchanged', 'unknownOthers']) assert.ok(sentences.has(must), `Core's sources no longer name "${must}"`);
  for (const s of sentences) for (const [lang, dict] of [['en', en], ['he', he]]) assert.equal(typeof dict.disks.erase[s], 'string', `no words for the sentence "${s}" in ${lang}`);
  // Each of them is whole with what the card knows.
  for (const s of sentences) {
    const phase = s.startsWith('looking') ? 'looking' : s.startsWith('done') ? 'done' : s.startsWith('failed') ? 'failed' : s.startsWith('unknown') ? 'unknown' : s;
    for (const [lang, t] of BOTH) for (const line of jobView(t, readJob(job(phase, { sentence: s, missing: s === 'unknownOthers' ? ['Photos'] : [], result: { mount: '/Volumes/Library 2 1' } })), clock).lines) assert.doesNotMatch(line, /\{\{/, `${s} in ${lang}`);
  }
});

test('what else is refused or waits while a disk is being erased says so in its own place', () => {
  // Connect, "This is the library disk now", a scan by Organize.
  assert.deepEqual(connectWords('disk_erase_running'), { key: 'disks.err.disk_erase_running' });
  assert.deepEqual(adoptWords('disk_erase_running'), { key: 'disks.err.disk_erase_running' });
  // "This is the library disk now" for a disk whose erase is pending.
  assert.deepEqual(adoptWords('erase_pending'), { key: 'disks.err.erase_pending' });
  for (const dict of [en, he]) assert.equal(typeof dict.disks.erase.seeCard, 'string');
  assert.equal(scanRefusalKey('disk_erase_running'), 'disks.err.disk_erase_running');
  // An update: its install is refused with a sentence, and its restart waits and says for what.
  assert.equal(updateBusy('disk_erase_running'), 'disk_erase_running');
  assert.equal(updateBusy('fetch failed'), null);
  assert.equal(restartWaits({ state: 'restarting', waitingFor: 'disk_erase_running' }), 'disk_erase_running');
  for (const dict of [en, he]) {
    for (const group of [dict.updates.busy, dict.updates.restartWaits, dict.move.err, dict.settings.rerunLocked, dict.setup.disk.locked, dict.disks.err]) assert.equal(typeof group.disk_erase_running, 'string');
    // A disk with an erase pending does not become a library disk by a move or by a choice in the setup either.
    for (const group of [dict.move.err, dict.setup.disk.locked, dict.disks.err]) assert.equal(typeof group.erase_pending, 'string');
  }
});

test('a disk in a sentence is its name in quotes, set apart, or "the disk with no name" and its size', () => {
  assert.equal(diskText(EN, { name: 'Spare SSD', size: 4e12 }), '"⁨Spare SSD⁩"');
  assert.equal(bare(diskText(EN, { name: null, size: 4e12 })), 'the disk with no name (4.00 TB)');
  assert.equal(bare(diskText(HE, { name: null, size: null })), 'הדיסק בלי שם (?)');
});

// "Remove it from Plex" works behind Core's saved phase now (core/src/system/diskerase.ts `PlexRemoveRecord`): the sheet
// follows it and says what is true. It never says "nothing was changed" when something may have been, and a library's
// only folder gets its own sentence and a way on (the 0.9.295 review: it was said as "Plex kept the folder").
const plexRun = (o = {}) => ({ id: 'p1', key: SSD_ID, folder: '/Volumes/Spare SSD/CineHarbor/TV', give: false, phase: 'ended', startedAt: 1, endedAt: 2, end: 'done', ...o });

test('the saved removal from Plex is read as Core sends it; anything else is no removal', () => {
  assert.deepEqual(readPlexRemove(plexRun({ phase: 'working', end: undefined, endedAt: undefined })), { id: 'p1', key: SSD_ID, folder: '/Volumes/Spare SSD/CineHarbor/TV', give: false, phase: 'working', end: null, why: null, library: null, canGive: null });
  assert.equal(readPlexRemove(plexRun({ end: 'left', why: 'only_folder', library: 'Old shows', canGive: '/Volumes/Main/CineHarbor/TV' })).canGive, '/Volumes/Main/CineHarbor/TV');
  for (const bad of [null, undefined, 'working', {}, plexRun({ id: '' }), plexRun({ phase: 'soon' }), plexRun({ folder: 7 })]) assert.equal(readPlexRemove(bad), null);
  // The row's id and the saved one name the same disk whatever the case of their letters.
  assert.equal(sameDisk(SSD_ID.toLowerCase(), SSD_ID), true);
  assert.equal(sameDisk(SSD_ID, 'DDDDDDDD-4444-4444-8444-DDDDDDDDDDDD'), false);
});

test('every end of the removal from Plex has its own true sentence and the one step that goes on from it', () => {
  const view = (o) => plexRemoveView(EN, readPlexRemove(plexRun(o)));
  assert.deepEqual([view({ phase: 'working', end: undefined }).tone, view({ phase: 'working', end: undefined }).next], ['wait', 'follow']);
  assert.match(view({ phase: 'working', end: undefined }).lines[0], /few minutes.*close this window/);
  assert.deepEqual([view({}).tone, view({}).next, view({}).lines], ['ok', 'look', [en.disks.erase.plexRemoved]]);
  // Plex did not answer: the folder may still be listed. Never "nothing was changed".
  const silent = view({ end: 'no_answer' });
  assert.deepEqual([silent.tone, silent.next], ['bad', 'again']);
  assert.match(silent.lines[0], /may still be listed/);
  for (const dict of [en, he]) assert.doesNotMatch(dict.disks.erase.plexNoAnswer, /nothing was changed|לא שיניתי כלום/);
  assert.deepEqual([view({ end: 'busy' }).next, view({ end: 'not_connected' }).next], ['again', null]);
  assert.deepEqual([view({ end: 'left', why: 'plex_kept' }).lines, view({ end: 'left', why: 'plex_kept' }).next], [[en.disks.erase.plexKept], 'again']);
  assert.deepEqual([view({ end: 'left', why: 'cut' }).lines, view({ end: 'left', why: 'cut' }).next], [[en.disks.erase.plexCut], 'again']);
  // The library's only folder: said as that, with the library's name; never as "Plex kept the folder".
  const give = view({ end: 'left', why: 'only_folder', library: 'Old shows', canGive: '/Volumes/Main/CineHarbor/TV' });
  assert.equal(give.next, 'give');
  assert.match(bare(give.lines[0]), /only folder of the Plex library "Old shows".*cannot have a library with no folder/);
  assert.match(bare(give.lines[1]), /\/Volumes\/Main\/CineHarbor\/TV/);
  assert.ok(give.lines[0].includes('⁨Old shows⁩') && give.lines[1].includes('⁨/Volumes/Main/CineHarbor/TV⁩'), 'the name and the folder are set apart from the sentence');
  const noGive = view({ end: 'left', why: 'only_folder', library: 'Old shows', canGive: null });
  assert.deepEqual([noGive.next, noGive.lines[1]], ['check', en.disks.erase.plexOnlyElse]);
  assert.ok(![...give.lines, ...noGive.lines].includes(en.disks.erase.plexKept));
  // Plex did not take the new folder: the library is as it was, and the way on is in Plex.
  assert.deepEqual([view({ end: 'left', why: 'not_given', give: true }).next, view({ end: 'left', why: 'not_given', give: true }).lines], ['check', [en.disks.erase.plexNotGiven, en.disks.erase.plexOnlyElse]]);
  // An end a newer Core may send: plain words and a way on, not a blank.
  assert.deepEqual([view({ end: 'something new' }).tone, view({ end: 'something new' }).next], ['bad', 'check']);
  // Every sentence is whole in both languages (no value left unfilled, no raw key).
  for (const [lang, t] of BOTH) {
    for (const o of [{ phase: 'working', end: undefined }, { phase: 'working', end: undefined, give: true }, {}, { end: 'no_answer' }, { end: 'busy' }, { end: 'not_connected' }, { end: 'left', why: 'plex_kept' }, { end: 'left', why: 'cut' }, { end: 'left', why: 'not_given' }, { end: 'left', why: 'only_folder', library: 'Old shows', canGive: '/Volumes/Main/CineHarbor/TV' }, { end: 'left', why: 'only_folder', library: 'Old shows' }]) {
      for (const line of plexRemoveView(t, readPlexRemove(plexRun(o))).lines) assert.doesNotMatch(line, /\{\{|disks\.erase\./, `${lang}: ${line}`);
    }
  }
  for (const dict of [en, he]) for (const k of ['plexGive', 'plexCheck', 'plexAgain']) assert.equal(typeof dict.disks.erase[k], 'string', k);
  for (const dict of [en, he]) assert.equal(typeof dict.disks.err.erase_plex_busy, 'string');
});
