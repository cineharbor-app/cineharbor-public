// The decisions behind the screens of the library disk guards (web/src/diskguards.ts): the engines' card when
// another disk is at the library's path, the disks that hold a library already, and "Connect" for a disk that is
// plugged in and not mounted. Plain functions, tested here next to the screenshots that show them (Node reads the
// TypeScript file as it is, as viewing.test.mjs does). docs/STATE-MACHINES.md 13.4 and 13.8.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import enWords from '../../web/src/i18n/en.ts';
import heWords from '../../web/src/i18n/he.ts';
import { engineError, engineErrorWords, diskChangedOf, elsewhereOf, maybeElsewhereOf, lookFailedOf, enginesErrorWords, adoptOffer, otherDiskCard, rowActions, disconnectWords, candidateLine, refusalWords, readUnmounted, unmountedLabel, unmountedRows, connectWords, adoptWords, adoptQuestion, canAdd, candidateView, scanRefusalKey, engineHealthKey, diskMissingWords, diskMissingOf, placeTail, indexingSentences, indexingStopWords, isolate, spaceWords, diskHealthKey, downloadsWords, downloadsHereKey, heldKey } from '../../web/src/diskguards.ts';

// What Core sends while its start refuses another disk at the library's path (core/src/stack/manager.ts status()).
const changed = { root: '/Volumes/Library Disk/CineHarbor', name: 'Library Disk', uuid: 'AAAA-BBBB', sizeBytes: 24e12, usedBytes: 0.2e12, holdsLibrary: false };
const refusing = { phase: 'error', error: 'library_disk_changed: Library Disk', diskChanged: changed };

test("the engines' error is read as its code and the disk names after it, so a known code gets its own words", () => {
  assert.deepEqual(engineError('library_disk_changed: Library Disk'), { code: 'library_disk_changed', names: 'Library Disk' });
  assert.deepEqual(engineError('library_disk_missing: Library Disk, Fast SSD'), { code: 'library_disk_missing', names: 'Library Disk, Fast SSD' });
  assert.deepEqual(engineError('docker_start_timeout'), { code: 'docker_start_timeout', names: '' });
  // An engine's own words with a colon in them stay as they are (no code of Core's has a space in it).
  assert.deepEqual(engineError('compose up failed: exit 1'), { code: 'compose up failed: exit 1', names: '' });
  assert.equal(engineError(null), null);
  assert.equal(engineError(''), null);
});

test("what is at the library's path is shown only while the start refuses it, and only as Core sends it", () => {
  assert.deepEqual(diskChangedOf(refusing), changed);
  // The Mac did not say which disk it is: shown, with no id to send back.
  assert.deepEqual(diskChangedOf({ ...refusing, diskChanged: { ...changed, uuid: null } }), { ...changed, uuid: null });
  // Any other state of the engines, an older Core with no such field, or a broken answer: nothing.
  assert.equal(diskChangedOf({ ...refusing, phase: 'ready' }), null);
  assert.equal(diskChangedOf({ ...refusing, error: 'library_disk_missing: Library Disk' }), null);
  assert.equal(diskChangedOf({ phase: 'error', error: 'library_disk_changed: Library Disk' }), null);
  assert.equal(diskChangedOf({ ...refusing, diskChanged: { ...changed, root: 7 } }), null);
  assert.equal(diskChangedOf({ ...refusing, diskChanged: 'x' }), null);
  assert.equal(diskChangedOf(null), null);
  // Sizes Core could not read (null), or numbers that are not numbers, are unknown (null), never 0; a missing flag
  // is "no library folders".
  assert.deepEqual(diskChangedOf({ ...refusing, diskChanged: { root: changed.root, name: 'Library Disk', uuid: 'AAAA-BBBB' } }), { ...changed, sizeBytes: null, usedBytes: null });
  assert.deepEqual(diskChangedOf({ ...refusing, diskChanged: { ...changed, sizeBytes: null, usedBytes: null } }), { ...changed, sizeBytes: null, usedBytes: null });
});

test('the list of disks to connect keeps only rows the page can show and send back by their id', () => {
  const ok = { device: 'disk8s2', name: 'Spare Disk', uuid: 'CCCC-DDDD', sizeBytes: 24e12, fsType: 'exfat' };
  const noName = { device: 'disk9s1', name: null, uuid: 'EEEE-FFFF', sizeBytes: 4e12, fsType: 'apfs' };
  assert.deepEqual(readUnmounted([ok, noName]), [ok, noName]);
  assert.deepEqual(readUnmounted([ok, { ...ok, uuid: '' }, { ...ok, uuid: 5 }, { ...ok, device: undefined }, 'junk', null]), [ok]);
  assert.deepEqual(readUnmounted([{ ...ok, name: '' }]), [{ ...ok, name: null }], 'an empty name is no name');
  // An answer that is not a list (an older Core's 404 page, a tunnel's text): nothing to show.
  assert.deepEqual(readUnmounted({ error: 'no_mock' }), []);
  assert.deepEqual(readUnmounted(null), []);
});

test('a disk to connect is shown by its name, and by its size and format when it has none', () => {
  assert.deepEqual(unmountedLabel({ device: 'disk8s2', name: 'Spare Disk', uuid: 'C', sizeBytes: 24e12, fsType: 'exfat' }), { name: 'Spare Disk', what: '24.00 TB · exfat' });
  assert.deepEqual(unmountedLabel({ device: 'disk9s1', name: null, uuid: 'E', sizeBytes: 500e9, fsType: 'apfs' }), { name: null, what: '500 GB · apfs' });
});

test('a disk that holds a library already has no Add: its reason stands in its place', () => {
  assert.equal(canAdd({ name: 'Spare SSD', mount: '/Volumes/Spare SSD', holdsLibrary: false }), true);
  assert.equal(canAdd({ name: 'Library Disk old', mount: '/Volumes/Library Disk old', holdsLibrary: true }), false);
  // An older Core says nothing of it: Add as before (Core refuses such a disk by itself).
  assert.equal(canAdd({ name: 'Spare SSD', mount: '/Volumes/Spare SSD' }), true);
});

test("a refusal of Connect is said in plain words; the Mac's own failure names the disk, and a disk no longer waiting says so", () => {
  assert.deepEqual(connectWords(undefined), { key: 'disks.connected' });
  assert.deepEqual(connectWords('mount_failed'), { key: 'disks.connectFailed' });
  assert.deepEqual(connectWords('disk_not_found'), { key: 'disks.connectGone' });
  // The Mac still checks the disk after the mount's minute: its own words, not "check the cable".
  assert.deepEqual(connectWords('mount_checking'), { key: 'disks.mountChecking' });
  for (const code of ['busy_connecting', 'stop_everything_on', 'library_move_running', 'not_answered', 'failed'])
    assert.deepEqual(connectWords(code), { key: `disks.err.${code}` }, code);
  // A code the page does not know: the plain sentence, with Core's words under it.
  assert.deepEqual(connectWords('weird_thing'), { key: 'disks.err.otherPlain', detail: 'weird_thing' });
});

test('a library disk mounted by Connect says what comes next: "Connected, start everything", or the engines by themselves', () => {
  assert.deepEqual(connectWords(undefined, 'reconnect'), { key: 'disks.connectedReconnect' });
  assert.deepEqual(connectWords(undefined, 'engines'), { key: 'disks.connectedEngines' });
  assert.deepEqual(connectWords(undefined, 'something new'), { key: 'disks.connected' });
});

test('a library disk mounted while another disk holds the library\'s path says it is connected, and then that the engines are still stopped', () => {
  assert.deepEqual(connectWords(undefined, undefined, true), { key: 'disks.connected', more: 'disks.connectedEnginesStopped' });
  // Never with a promise, and never after a refusal.
  assert.deepEqual(connectWords(undefined, 'engines', true), { key: 'disks.connectedEngines' });
  assert.deepEqual(connectWords('mount_failed', undefined, true), { key: 'disks.connectFailed' });
  assert.deepEqual(connectWords(undefined, undefined, 'yes'), { key: 'disks.connected' }, 'only Core\'s own true');
});

test('a disk named like one of the library\'s disks gets its reason, with that name, in place of Add', () => {
  assert.deepEqual(candidateView({ fsType: 'apfs', sameNameAs: 'Library Disk' }), { add: false, reason: 'disks.err.disk_same_name', name: 'Library Disk', exfatNote: false });
  // A copy of a library says that first (erasing it gives it another name too).
  assert.deepEqual(candidateView({ fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk' }), { add: false, reason: 'disks.err.disk_has_library', exfatNote: false });
  // An older Core sends no such field: Add as before.
  assert.equal(candidateView({ fsType: 'apfs' }).add, true);
  assert.equal(candidateView({ fsType: 'apfs', sameNameAs: null }).add, true);
});

test('the library disk under another name, and a disk whose id the Mac did not say, get their own reason in place of Add, never the advice to erase or rename', () => {
  // What Core sends (system/librarydisks.ts list()): its own reason, the same one Add gives.
  const lib = { fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_is_library' };
  assert.deepEqual(candidateView(lib), { add: false, reason: 'disks.err.disk_is_library', exfatNote: false });
  const unknown = { fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_unknown' };
  assert.deepEqual(candidateView(unknown), { add: false, reason: 'disks.err.disk_unknown', exfatNote: false });
  // Core's reason decides, also against the facts it sends beside it.
  assert.deepEqual(candidateView({ fsType: 'exfat', holdsLibrary: true, reason: 'disk_has_library' }), { add: false, reason: 'disks.err.disk_has_library', exfatNote: false });
  assert.deepEqual(candidateView({ fsType: 'apfs', sameNameAs: 'Library Disk', reason: 'disk_same_name' }), { add: false, reason: 'disks.err.disk_same_name', name: 'Library Disk', exfatNote: false });
  assert.deepEqual(candidateView({ fsType: 'exfat', holdsLibrary: false, reason: null }), { add: true, reason: null, exfatNote: true });
  // A reason the page has no words for: no Add (Core refuses it anyway), its general words.
  assert.deepEqual(candidateView({ fsType: 'apfs', reason: 'something_new' }), { add: false, reason: 'disks.err.failed', exfatNote: false });
});

test('a row that cannot be added shows its reason\'s words with the name of the library disk it is named like, set apart; only a row with no reason has Add', () => {
  const iso = (x) => `\u2068${x}\u2069`;
  assert.deepEqual(candidateLine({ fsType: 'apfs', sameNameAs: 'Library Disk', reason: 'disk_same_name' }), { add: false, words: { key: 'disks.err.disk_same_name', vars: { name: iso('Library Disk') } }, exfatNote: false, rename: null });
  // Core's reason decides what the row says: never Add for a disk that cannot be told, never the erase advice for the
  // library's own disk, whatever its folders hold.
  assert.deepEqual(candidateLine({ fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_unknown' }), { add: false, words: { key: 'disks.err.disk_unknown', vars: { name: iso('') } }, exfatNote: false, rename: null });
  assert.equal(candidateLine({ fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_is_library' }).words.key, 'disks.err.disk_is_library');
  // The Mac silent about a disk for ten minutes on end: words of its own (not "checks again by itself"), and still no button.
  const long = { fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_unknown_long', renameTo: null };
  assert.deepEqual(candidateLine(long), { add: false, words: { key: 'disks.err.disk_unknown_long', vars: { name: iso('') } }, exfatNote: false, rename: null });
  assert.deepEqual(rowActions({ ...long, renameTo: 'Library old' }), []);
  assert.deepEqual(candidateLine({ fsType: 'exfat', holdsLibrary: false, reason: null }), { add: true, words: null, exfatNote: true, rename: null });
});

test('a refused Add or Remove says its own words, with the disk\'s name set apart where the sentence has one, and Core\'s raw words only for a code with none', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const known = (k) => typeof at(en, k) === 'string';
  const iso = (x) => `\u2068${x}\u2069`;
  assert.deepEqual(refusalWords('disk_same_name: Library Disk', known), { key: 'disks.err.disk_same_name', vars: { name: iso('Library Disk') } });
  assert.deepEqual(refusalWords('disk_other_name: /Volumes/Library Disk 1', known), { key: 'disks.err.disk_other_name', names: iso('Library Disk 1') });
  assert.deepEqual(refusalWords('disk_is_library', known), { key: 'disks.err.disk_is_library' });
  assert.deepEqual(refusalWords('disk_unknown', known), { key: 'disks.err.disk_unknown' });
  assert.deepEqual(refusalWords(undefined, known), { key: 'disks.err.failed' });
  assert.deepEqual(refusalWords('compose: exit 1', known), { key: 'disks.err.otherPlain', detail: 'compose: exit 1' });
});

test('Connect is disabled on every row while a connect (or any other action of the panel) runs', () => {
  const list = [{ device: 'disk8s2', name: 'Spare Disk', uuid: 'C', sizeBytes: 24e12, fsType: 'exfat' }, { device: 'disk9s1', name: null, uuid: 'E', sizeBytes: 4e12, fsType: 'apfs' }];
  assert.deepEqual(unmountedRows(list, true).map((r) => r.disabled), [true, true]);
  assert.deepEqual(unmountedRows(list, false).map((r) => r.disabled), [false, false]);
  assert.deepEqual(unmountedRows(list, false).map((r) => [r.disk.uuid, r.name, r.what]), [['C', 'Spare Disk', '24.00 TB · exfat'], ['E', null, '4.00 TB · apfs']]);
});

test("the disk's name reaches the engines' error sentence, set apart from the Hebrew around it", () => {
  const w = engineErrorWords('library_disk_changed: Library Disk');
  assert.equal(w.key, 'setup.engines.errors.library_disk_changed');
  assert.equal(w.vars.name, '\u2068Library Disk\u2069');
  assert.equal(engineErrorWords('library_disk_unknown: Library Disk').vars.name, '\u2068Library Disk\u2069');
  // An engine's own words with no code: shown as they came.
  assert.deepEqual(engineErrorWords('compose up failed: exit 1'), { key: 'setup.engines.errors.compose up failed: exit 1', vars: { name: '\u2068\u2069', defaultValue: 'compose up failed: exit 1' } });
  assert.equal(engineErrorWords(null), null);
});

test('a disk that holds a library gets its reason in place of Add, and no exFAT note under it', () => {
  assert.deepEqual(candidateView({ fsType: 'exfat', holdsLibrary: true }), { add: false, reason: 'disks.err.disk_has_library', exfatNote: false });
  assert.deepEqual(candidateView({ fsType: 'exfat', holdsLibrary: false }), { add: true, reason: null, exfatNote: true });
  assert.deepEqual(candidateView({ fsType: 'apfs' }), { add: true, reason: null, exfatNote: false });
});

test('a refused scan of a copy of a library says its own words, not the general "did not work"', () => {
  assert.equal(scanRefusalKey('library_copy'), 'organize.failed.library_copy');
  assert.equal(scanRefusalKey('library_folder'), 'organize.failed.library_folder');
  assert.equal(scanRefusalKey('engines_held'), 'organize.error.engines_held');
  assert.equal(scanRefusalKey('something else'), null);
});

test("the question before \"This is the library disk now\" names the amounts, and leaves them out when Core could not read them", () => {
  assert.deepEqual(adoptQuestion(changed), { key: 'setup.engines.diskChanged.confirmAdopt', amounts: { used: '\u2068200 GB\u2069', total: '\u206824.00 TB\u2069' } });
  assert.deepEqual(adoptQuestion({ ...changed, sizeBytes: null, usedBytes: null }), { key: 'setup.engines.diskChanged.confirmAdoptNoAmounts', amounts: null });
});

test('a library disk that is not connected is said by its name, isolated, on Home and on every page whose answer says so', () => {
  const I = (s) => `\u2068${s}\u2069`;
  assert.deepEqual(diskMissingWords('Alder Media'), { key: 'health.engines.diskMissing', name: I('Alder Media') });
  assert.deepEqual(diskMissingWords('Alder Media, Birch Extra'), { key: 'health.engines.diskMissingMany', name: `${I('Alder Media')}", "${I('Birch Extra')}` });
  assert.equal(diskMissingWords(undefined), null);
  assert.equal(diskMissingWords(''), null);
  // A page's failed answer (Core's 503 engines_unavailable with the cause), as api.ts's ApiError carries it.
  assert.deepEqual(diskMissingOf({ code: 'engines_unavailable', info: { error: 'engines_unavailable', disk: 'library_disk_missing', name: 'Alder Media' } }), { key: 'health.engines.diskMissing', name: I('Alder Media') });
  assert.equal(diskMissingOf({ code: 'engines_unavailable', info: { error: 'engines_unavailable' } }), null);
  assert.equal(diskMissingOf(new TypeError('Failed to fetch')), null);
  assert.equal(diskMissingOf(null), null);
});

test("Home's engines line points to the card when the start waits for a library disk", () => {
  assert.equal(engineHealthKey({ id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_changed' } }), 'health.engines.diskChanged');
  assert.equal(engineHealthKey({ id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_unknown' } }), 'health.engines.diskAway');
  assert.equal(engineHealthKey({ id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_missing' } }), 'health.engines.diskAway');
  assert.equal(engineHealthKey({ id: 'engines', level: 'error', params: { phase: 'error' } }), null);
  assert.equal(engineHealthKey({ id: 'vpn', level: 'error', params: { disk: 'library_disk_missing' } }), null);
});

// What Core sends while its start refuses the library disk's place and the library disk is connected under another
// name (core/src/stack/manager.ts status() `diskElsewhere`).
const awayStatus = (code, other, renamesBack) => ({
  phase: 'error',
  error: `${code}: Library Disk`,
  diskChanged: code === 'library_disk_changed' ? changed : null,
  diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other, renamesBack },
});

test('while the library disk is connected under another name, the card says so in place of its usual sentence, and what brings it back', () => {
  const iso = (x) => `\u2068${x}\u2069`;
  // Another disk holds its place: that one is disconnected from the Library disks card, and the rename-back does the rest.
  for (const code of ['library_disk_changed', 'library_disk_unknown']) {
    const s = awayStatus(code, 'Library Disk', true);
    assert.deepEqual(elsewhereOf(s), { root: '/Volumes/Library Disk/CineHarbor', mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true });
    assert.deepEqual(enginesErrorWords(s), [
      { key: 'setup.engines.diskElsewhere.connected', vars: { mount: iso('Library Disk 1'), other: iso('Library Disk'), name: iso('Library Disk') } },
      { key: 'setup.engines.diskElsewhere.otherDisk', vars: { mount: iso('Library Disk 1'), other: iso('Library Disk'), name: iso('Library Disk') } },
    ]);
  }
  // Only a folder left in its place: CineHarbor gives it its name back (when its rename-back would), else the owner does.
  assert.deepEqual(enginesErrorWords(awayStatus('library_disk_missing', null, true)).map((w) => w.key), ['setup.engines.diskElsewhere.connected', 'setup.engines.diskElsewhere.leftover']);
  // (Sixth pass: with no rename-back, a disk under its own name is plugged in again, never renamed to the name it has.)
  assert.deepEqual(enginesErrorWords(awayStatus('library_disk_missing', null, false)).map((w) => w.key), ['setup.engines.diskElsewhere.connected', 'setup.engines.diskElsewhere.leftoverReplug']);
  // Nothing said by Core (the Mac silent about the ids, an older Core), or the engines not refusing: the usual sentence.
  const plain = { ...refusing, diskElsewhere: null };
  assert.equal(elsewhereOf(plain), null);
  assert.deepEqual(enginesErrorWords(plain), [engineErrorWords(refusing.error)]);
  assert.deepEqual(enginesErrorWords(refusing), [engineErrorWords(refusing.error)]);
  assert.equal(elsewhereOf({ ...awayStatus('library_disk_changed', 'Library Disk', false), phase: 'ready' }), null);
  assert.equal(elsewhereOf({ ...awayStatus('library_disk_changed', 'Library Disk', false), error: 'vpn_connect_failed' }), null);
  assert.equal(elsewhereOf({ ...awayStatus('library_disk_changed', 'Library Disk', false), diskElsewhere: { root: 7, mount: 'x' } }), null);
  assert.deepEqual(enginesErrorWords({ phase: 'ready', error: null }), []);
});

test('"This is the library disk now" is not offered while the library disk itself is connected under another name', () => {
  const away = elsewhereOf(awayStatus('library_disk_changed', 'Library Disk', false));
  assert.equal(adoptOffer(changed, away), 'none');
  assert.equal(adoptOffer({ ...changed, uuid: null }, away), 'none');
  // Otherwise as before: the button for a disk the Mac named, the sentence for one it did not.
  assert.equal(adoptOffer(changed, null), 'adopt');
  assert.equal(adoptOffer({ ...changed, uuid: null }, null), 'noId');
});

test('a refusal of "This is the library disk now" says what happened, and that nothing was done', () => {
  assert.deepEqual(adoptWords('library_disk_elsewhere'), { key: 'setup.engines.diskChanged.err.library_disk_elsewhere' });
  // Refused like the disks' routes: their own words.
  for (const code of ['library_move_running', 'stop_everything_on', 'disk_disconnected']) assert.deepEqual(adoptWords(code), { key: `disks.err.${code}` }, code);
  assert.deepEqual(adoptWords('held'), { key: 'setup.engines.diskChanged.err.held' });
  assert.deepEqual(adoptWords('not_that_disk'), { key: 'setup.engines.diskChanged.err.not_that_disk' });
  assert.deepEqual(adoptWords('disk_not_found'), { key: 'setup.engines.diskChanged.err.disk_not_found' });
  assert.deepEqual(adoptWords('not_answered'), { key: 'disks.err.not_answered' });
  assert.deepEqual(adoptWords('failed'), { key: 'disks.err.failed' });
  assert.deepEqual(adoptWords('weird_thing'), { key: 'disks.err.otherPlain', detail: 'weird_thing' });
});

// The decisions' words (FIXES-DISKS.md, DG4), exactly, in both languages.
const DECIDED = {
  'move.doneHelp': [
    'הדיסק הישן מנותק, ושמו שונה ל-"{{name}} old" כדי שלא יתבלבל עם הדיסק החדש. שום דבר לא נמחק ממנו: יש עליו עדיין עותק מלא של הספרייה. שמור אותו כגיבוי. לפני שמוסיפים אותו לספרייה צריך למחוק אותו, מהשורה שלו בכרטיס "דיסקים של הספרייה".',
    'The old disk is disconnected and renamed to "{{name}} old" so it is not confused with the new disk. Nothing on it was deleted: it still holds a full copy of the library. Keep it as a backup. Before it is ever added to the library it must be erased, from its row in the "Library disks" card.',
  ],
  'disks.exfatNote': [
    'exFAT עובד, אבל פורמט של Mac עדיף: APFS ל-SSD,‏ ⁦Mac OS Extended (Journaled)⁩ לדיסק מכני',
    'exFAT works, but a Mac format is better: APFS for an SSD, Mac OS Extended (Journaled) for a hard disk',
  ],
  'disks.err.disk_has_library': [
    'על הדיסק הזה כבר יש תיקיות של ספרייה עם קבצים (למשל הדיסק הישן אחרי העברת ספרייה). אם יתווסף כך, Plex יסרוק כל סרט ופרק פעם שנייה. לפני שמוסיפים אותו צריך למחוק אותו.',
    'This disk already holds a library\'s folders with files (for example the old disk after a library move). Added as it is, Plex would scan every film and episode a second time. Before it can be added it must be erased.',
  ],
  'organize.failed.library_copy': [
    'התיקייה הזו היא עותק של ספרייה (למשל הדיסק הישן אחרי העברת ספרייה), ולכן "ארגון מדיה" לא נוגע בה.',
    'This folder is a copy of a library (for example the old disk after a library move), so Organize leaves it alone.',
  ],
  // Changed by the seventh pass (FIXES-DISKS-7.md, K3, words proposed to the lead): no "rename or eject" of a disk that
  // may have a twin; "Disconnect safely" on its row ejects by the place.
  'setup.engines.errors.library_disk_changed': [
    'הדיסק שעלה בשם "{{name}}" הוא לא דיסק הספרייה שהיה כאן. המנועים עצורים, והם לא כתבו עליו דבר. אם זה דיסק אחר שקיבל את אותו שם: בכרטיס "דיסקים של הספרייה", לחץ "נתק בבטחה" בשורה "{{name}}" (הדיסק שתופס את מקומו), אחר כך חבר את דיסק הספרייה אם הוא עוד לא מחובר, ולחץ "חיברתי, הפעל הכל".',
    'The disk that came up as "{{name}}" is not the library disk that was here. The engines are stopped, and they wrote nothing to it. If it is another disk with the same name: on the "Library disks" card, tap "Disconnect safely" on the row "{{name}}" (the disk in its place), then connect the library disk if it is not connected yet, and tap "Connected, start everything".',
  ],
  'setup.engines.diskChanged.adopt': ['זה דיסק הספרייה עכשיו', 'This is the library disk now'],
  'setup.engines.diskChanged.confirmAdopt': [
    'להשתמש בדיסק הזה כדיסק הספרייה? CineHarbor יפעיל עליו את המנועים. עשה זאת רק אם החלפת את דיסק הספרייה בכוונה (למשל שחזרת אותו לדיסק חדש). על הדיסק: {{used}} מתוך {{total}}.',
    'Use this disk as the library disk? CineHarbor will start the engines on it. Do this only if you replaced the library disk on purpose (for example restored it onto a new disk). On the disk: {{used}} of {{total}}.',
  ],
  'disks.unmountedTitle': ['מחוברים בכבל, אבל לא עלו', 'Plugged in, but not mounted'],
  'disks.connect': ['חבר', 'Connect'],
  'disks.connected': ['"{{name}}" מחובר עכשיו.', '"{{name}}" is connected now.'],
  'disks.connectFailed': ['לא הצלחתי לחבר את "{{name}}". בדוק שהכבל והחשמל שלו מחוברים, ונסה שוב.', 'I could not connect "{{name}}". Check that its cable and power are plugged in, and try again.'],
  // The second pass's rulings (FIXES-DISKS-2.md, R3, R4, R7).

  'disks.connectedReconnect': ['"{{name}}" מחובר עכשיו. לחץ "חיברתי, הפעל הכל" כדי להפעיל הכל.', '"{{name}}" is connected now. Press "Connected, start everything" to start everything.'],
  'disks.connectedEngines': ['"{{name}}" מחובר עכשיו. המנועים יופעלו לבד תוך דקה.', '"{{name}}" is connected now. The engines start by themselves within a minute.'],
  'disks.mountChecking': [
    'ה-Mac עוד בודק את "{{name}}" לפני שהוא מחבר אותו. זה יכול לקחת זמן רב בדיסק גדול. הוא יתחבר לבד כשהבדיקה תסתיים: הסתכל ברשימה בעוד כמה דקות, ואל תלחץ שוב בינתיים.',
    'The Mac is still checking "{{name}}" before it connects it. On a large disk this can take a long time. It connects by itself when the check ends: look at the list again in a few minutes, and do not press again meanwhile.',
  ],
  'disks.err.busy_connecting': ['דיסק מתחבר עכשיו. חכה שיסתיים, ונסה שוב', 'A disk is being connected right now. Wait for it, then try again'],
  'health.engines.diskChanged': [
    'דיסק אחר מחובר במקום של דיסק הספרייה, ולכן ההורדות עצורות. הפרטים בהגדרות, בכרטיס "מנועי הורדה".',
    "Another disk is connected in the library disk's place, so downloads are stopped. The details are in Settings, on the Download engines card.",
  ],
  'health.engines.diskAway': [
    'דיסק הספרייה לא מחובר או לא מזוהה כרגע, ולכן ההורדות עצורות. CineHarbor בודק שוב כל דקה.',
    'The library disk is not connected or cannot be told right now, so downloads are stopped. CineHarbor checks again every minute.',
  ],
  // The third pass's rulings (FIXES-DISKS-3.md, Q2, Q4, Q6).
  'disks.connectedEnginesStopped': [' המנועים עדיין עצורים: הפרטים בכרטיס "מנועי הורדה".', ' The engines are still stopped: the details are on the "Download engines" card.'],
  // Changed by the eighth pass (FIXES-DISKS-8.md, N2): the row gives it another name, nothing sends to Finder.
  'disks.err.disk_same_name': [
    'לדיסק הזה יש אותו שם כמו לאחד מדיסקי הספרייה ({{name}}). אחרי הפעלה מחדש של ה-Mac הם עלולים להתחלף. תן לו קודם שם אחר, ואז הוסף אותו.',
    "This disk has the same name as one of the library's disks ({{name}}). After a restart of the Mac the two could swap places. Give it another name first, then add it.",
  ],
  'setup.engines.diskChanged.err.held': [
    'מנועי ההורדה מוחזקים עצורים בכוונה כרגע, ולכן שום דבר לא נעשה. נסה שוב בעוד כמה דקות.',
    'The download engines are being kept stopped on purpose right now, so nothing was done. Try again in a few minutes.',
  ],
  // The fourth pass's rulings (FIXES-DISKS-4.md, V1).
  // Changed by the fifth pass (FIXES-DISKS-5.md, P4 and P5): no cause that may be untrue, no button to try.
  'disks.err.disk_is_library': [
    'זה דיסק הספרייה שלך. הוא מחובר עכשיו בשם אחר, כי המקום הרגיל שלו תפוס. הפרטים בכרטיס "מנועי הורדה".',
    'This is your library disk. It is connected under another name right now, because its usual place is taken. The details are on the "Download engines" card.',
  ],
  'disks.err.disk_unknown': ['לא הצלחתי לברר איזה דיסק זה כרגע. CineHarbor בודק שוב בעצמו.', 'I could not find out which disk this is right now. CineHarbor checks again by itself.'],
  // The erase round's first step (FIXES-ERASE-DRAFT.md, F6): the Mac silent about a disk for ten minutes on end.
  'disks.err.disk_unknown_long': [
    'אני עדיין לא מצליח לברר איזה דיסק זה: ה-Mac לא עונה לגביו. הוצא אותו ב-Mac, ואז נתק אותו וחבר אותו שוב; אם זה לא עוזר, שלח דוח מההגדרות.',
    'I still cannot find out which disk this is: the Mac does not answer about it. Eject it at the Mac, then unplug it and plug it in again; if that does not help, send a report from Settings.',
  ],
  // The fifth pass's rulings (FIXES-DISKS-5.md, P4): the library disk connected under another name.
  'setup.engines.diskElsewhere.connected': [
    'דיסק הספרייה מחובר, אבל בשם אחר ("{{mount}}"), כי המקום הרגיל שלו תפוס.',
    'The library disk is connected, but under another name ("{{mount}}"), because its usual place is taken.',
  ],
  // Changed by the sixth pass (FIXES-DISKS-6.md, G5): the disk in its place is disconnected from the Library disks card.
  'setup.engines.diskElsewhere.otherDisk': [
    ' בכרטיס "דיסקים של הספרייה", לחץ "נתק בבטחה" בשורה "{{other}}" (הדיסק שתופס את מקומו), ואחר כך "חיברתי, הפעל הכל": CineHarbor יחזיר את דיסק הספרייה למקומו ויפעיל הכל מחדש.',
    ' On the "Library disks" card, tap "Disconnect safely" on the row "{{other}}" (the disk in its place), then "Connected, start everything": CineHarbor puts the library disk back in its place and starts everything again.',
  ],
  'setup.engines.diskChanged.err.library_disk_elsewhere': [
    'דיסק הספרייה עצמו מחובר עכשיו בשם אחר, ולכן לא החלפתי דיסק. נתק את הדיסק השני, והספרייה תחזור.',
    'The library disk itself is connected right now under another name, so no disk was switched. Eject the other disk and the library comes back.',
  ],
  // V3: also said when the volume at the path is not the one of the last good look and no other disk is mounted.
  'setup.engines.errors.library_disk_unknown': [
    'לא הצלחתי לברר איזה דיסק מחובר עכשיו בשם "{{name}}", אז המנועים נשארים עצורים בינתיים. CineHarbor בודק שוב כל דקה ומפעיל אותם בעצמו.',
    'I could not find out which disk is connected as "{{name}}" right now, so the engines stay stopped for now. CineHarbor checks again every minute and starts them by itself.',
  ],
};
const at = (o, key) => key.split('.').reduce((x, k) => x?.[k], o);

test("the decisions' words stand in both languages exactly as decided", async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const [key, [h, e]] of Object.entries(DECIDED)) {
    assert.equal(at(he, key), h, `he ${key}`);
    assert.equal(at(en, key), e, `en ${key}`);
  }
});

test('every key the guards use has its words in both languages', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  const keys = new Set();
  for (const code of [undefined, 'mount_failed', 'mount_checking', 'disk_not_found', 'busy_connecting', 'stop_everything_on', 'library_move_running', 'not_answered', 'failed', 'x'])
    keys.add(connectWords(code).key);
  for (const next of ['reconnect', 'engines']) keys.add(connectWords(undefined, next).key);
  keys.add(connectWords(undefined, undefined, true).more);
  keys.add(candidateView({ sameNameAs: 'x' }).reason);
  for (const reason of ['disk_is_library', 'disk_unknown', 'disk_unknown_long', 'disk_has_library', 'disk_same_name', 'x']) keys.add(candidateView({ reason, sameNameAs: 'x' }).reason);
  for (const code of ['not_that_disk', 'disk_not_found', 'held', 'library_disk_elsewhere', 'library_move_running', 'stop_everything_on', 'disk_disconnected', 'not_answered', 'failed', 'x']) keys.add(adoptWords(code).key);
  for (const s of [awayStatus('library_disk_changed', 'Library Disk', false), awayStatus('library_disk_missing', null, true), awayStatus('library_disk_missing', null, false)]) for (const w of enginesErrorWords(s)) keys.add(w.key);
  for (const k of ['disks.connecting', 'setup.engines.errors.library_disk_missing', 'setup.engines.errors.library_disk_unknown', 'setup.engines.diskChanged.onIt', 'setup.engines.diskChanged.hasLibrary', 'setup.engines.diskChanged.noLibrary', 'setup.engines.diskChanged.noId', 'setup.engines.diskChanged.adopted', 'setup.engines.diskChanged.confirmAdoptNoAmounts', 'organize.itemError.library_copy', 'health.engines.diskChanged', 'health.engines.diskAway'])
    keys.add(k);
  for (const k of keys) {
    assert.equal(typeof at(en, k), 'string', `en ${k}`);
    assert.equal(typeof at(he, k), 'string', `he ${k}`);
    assert.ok(at(he, k).length > 0 && at(en, k).length > 0, k);
  }
});

test('the refusals of Connect for a library disk are gone with the rule that made them, in both languages', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const k of ['disks.err.library_disk_reconnect', 'disks.err.library_disk_engines']) {
    assert.equal(at(en, k), undefined, `en ${k}`);
    assert.equal(at(he, k), undefined, `he ${k}`);
  }
});

test("the Mac format's name is set apart in the Hebrew sentences, so it reads in its own order", async () => {
  const he = (await import('../../web/src/i18n/he.ts')).default;
  // (The sentence of a disk that holds a library no longer names the format: it is erased from its row. The erase's own
  // sentences are checked in diskerase.test.mjs.)
  for (const k of ['disks.exfatNote']) assert.ok(at(he, k).includes('\u2066Mac OS Extended (Journaled)\u2069'), k);
});

// ---------- Sixth pass (FIXES-DISKS-6.md, G2–G5) ----------

/** Core's answer while the library disk is at `mount`, another disk (`other`) or a folder in its place. */
const awayAt = (mount, other, renamesBack) => ({ ...awayStatus('library_disk_changed', other, renamesBack), diskElsewhere: { root: '/Volumes/Library Disk/CineHarbor', mount, other, renamesBack } });

test('the way back for the library disk under another name says only what works: the rename-back when it takes the disk, else plugging it in again, and a rename in Finder only to a name it does not have', () => {
  const keys = (s) => enginesErrorWords(s).map((w) => w.key.split('.').pop());
  // Another disk in its place.
  assert.deepEqual(keys(awayAt('Library Disk 1', 'Library Disk', true)), ['connected', 'otherDisk']);
  assert.deepEqual(keys(awayAt('Library Disk 1', 'Library Disk', false)), ['connected', 'otherDiskReplug']);
  assert.deepEqual(keys(awayAt('library disk 2', 'Library Disk', false)), ['connected', 'otherDiskReplug']);
  assert.deepEqual(keys(awayAt('Movies Backup', 'Library Disk', false)), ['connected', 'otherDiskRename']);
  // Only a folder in its place.
  assert.deepEqual(keys(awayAt('Library Disk 1', null, true)), ['connected', 'leftover']);
  assert.deepEqual(keys(awayAt('Library Disk 1', null, false)), ['connected', 'leftoverReplug']);
  assert.deepEqual(keys(awayAt('Movies Backup', null, false)), ['connected', 'leftoverRename']);
  // A name with signs a pattern would read otherwise is taken as it is.
  assert.deepEqual(keys({ ...awayAt('A+B 1', 'A+B', false), diskElsewhere: { root: '/Volumes/A+B/CineHarbor', mount: 'A+B 1', other: 'A+B', renamesBack: false } }), ['connected', 'otherDiskReplug']);
});

test('no sentence tells the owner to rename a disk in Finder to the name it already has', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const k of ['setup.engines.diskElsewhere.leftover', 'setup.engines.diskElsewhere.leftoverReplug', 'setup.engines.diskElsewhere.otherDisk', 'setup.engines.diskElsewhere.otherDiskReplug', 'disks.err.disk_other_name', 'quiet.errOtherName']) {
    assert.doesNotMatch(at(en, k), /rename/i, `en ${k}`);
    assert.doesNotMatch(at(he, k), /שנה את שמו|שנה ב-Finder/, `he ${k}`);
  }
});

test('while another disk that may be the library disk has no id from the Mac, the card offers no disk switch and says why; Core\'s refusal says the same, with that disk\'s name set apart', () => {
  const s = { ...refusing, diskMaybeElsewhere: { root: changed.root, mount: 'Library Disk 1' } };
  const maybe = maybeElsewhereOf(s);
  assert.deepEqual(maybe, { root: changed.root, mount: 'Library Disk 1' });
  assert.equal(adoptOffer(changed, null, maybe), 'maybe');
  assert.equal(adoptOffer({ ...changed, uuid: null }, null, maybe), 'maybe');
  // The library disk found elsewhere comes first; nothing said: as before.
  assert.equal(adoptOffer(changed, elsewhereOf(awayStatus('library_disk_changed', 'Library Disk', true)), maybe), 'none');
  assert.equal(adoptOffer(changed, null, null), 'adopt');
  // Only while the start refuses the place, and only as Core sends it.
  assert.equal(maybeElsewhereOf({ ...s, phase: 'ready' }), null);
  assert.equal(maybeElsewhereOf({ ...s, error: 'vpn_connect_failed' }), null);
  assert.equal(maybeElsewhereOf({ ...s, diskMaybeElsewhere: { root: changed.root } }), null);
  assert.equal(maybeElsewhereOf(refusing), null);
  assert.deepEqual(adoptWords('library_disk_maybe_elsewhere: Library Disk 1'), { key: 'setup.engines.diskChanged.err.library_disk_maybe_elsewhere', vars: { mount: '⁨Library Disk 1⁩' } });
});

test('a start that did not note the disk at the library\'s path (no id on file, a copy mounted elsewhere) shows that disk with its own sentence and question, so the owner can say which disk is the library\'s', () => {
  const unnoted = { phase: 'error', error: 'library_disk_unknown: Library Disk', diskChanged: { ...changed, holdsLibrary: true }, diskUnnoted: true };
  assert.deepEqual(diskChangedOf(unnoted), { ...changed, holdsLibrary: true });
  // (Seventh pass, K5: followed by the button's sentence when the card shows it, and the way for the other disk.)
  assert.deepEqual(enginesErrorWords(unnoted).map((w) => w.key), ['setup.engines.errors.library_disk_unnoted', 'setup.engines.diskUnnoted.adopt', 'setup.engines.diskUnnoted.notIt']);
  assert.equal(enginesErrorWords(unnoted)[0].vars.name, '⁨Library Disk⁩');
  assert.equal(adoptQuestion(changed, true).key, 'setup.engines.diskChanged.confirmAdoptUnnoted');
  assert.deepEqual(adoptQuestion(changed, true).amounts, adoptQuestion(changed).amounts);
  // Any other unknown: no disk shown, its usual sentence.
  const plain = { phase: 'error', error: 'library_disk_unknown: Library Disk', diskChanged: changed };
  assert.equal(diskChangedOf(plain), null);
  assert.deepEqual(enginesErrorWords(plain).map((w) => w.key), ['setup.engines.errors.library_disk_unknown']);
});

// The sixth pass's words: the lead's (G2, G4) and the ones proposed for the lead to rule (G3, G5).
const DECIDED6 = {
  'setup.engines.diskChanged.err.library_disk_maybe_elsewhere': [
    'דיסק אחר שמחובר עכשיו ("{{mount}}") מחזיק תיקיות של ספרייה, ועדיין לא הצלחתי לברר אם הוא דיסק הספרייה שלך. עד שזה יתברר אני לא מחליף דיסק. אני בודק שוב כל דקה.',
    'Another disk that is connected now ("{{mount}}") holds a library\'s folders, and I could not yet find out whether it is your library disk. Until that is known I do not switch disks. I look again every minute.',
  ],
};
// (Seventh pass, K7: in Hebrew the verb is Finder's own, and the Mac is written as the app's other sentences write it.)
const G4_AFTER = [
  ' אם אחרי כמה דקות הוא עדיין בשם הזה: הוצא אותו בבטחה ב-Finder, שלוף וחבר אותו שוב; אם הוא חוזר שוב בשם הזה, הפעל מחדש את ה-Mac.',
  ' If it still has this name in a few minutes: eject it safely in Finder, unplug it and plug it in again; if it comes back under this name again, restart the Mac.',
];

test("the sixth pass's words stand in both languages as decided, and every new key has its words", async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const [key, [h, e]] of Object.entries(DECIDED6)) {
    assert.equal(at(he, key), h, `he ${key}`);
    assert.equal(at(en, key), e, `en ${key}`);
  }
  assert.ok(at(he, 'setup.engines.diskElsewhere.leftover').endsWith(G4_AFTER[0]), 'he leftover');
  assert.ok(at(en, 'setup.engines.diskElsewhere.leftover').endsWith(G4_AFTER[1]), 'en leftover');
  for (const k of ['setup.engines.errors.library_disk_unnoted', 'setup.engines.diskChanged.confirmAdoptUnnoted', 'setup.engines.diskElsewhere.otherDiskReplug', 'setup.engines.diskElsewhere.otherDiskRename', 'setup.engines.diskElsewhere.leftoverReplug']) {
    assert.equal(typeof at(en, k), 'string', `en ${k}`);
    assert.equal(typeof at(he, k), 'string', `he ${k}`);
  }
  // The card's own names, as the cards and buttons are called.
  for (const k of ['setup.engines.diskElsewhere.otherDisk', 'setup.engines.diskElsewhere.otherDiskReplug', 'setup.engines.diskElsewhere.otherDiskRename']) {
    assert.ok(at(en, k).includes(`"${at(en, 'disks.title')}"`) && at(en, k).includes(`"${at(en, 'disks.disconnect')}"`) && at(en, k).includes(`"${at(en, 'disks.reconnect')}"`), `en ${k}`);
    assert.ok(at(he, k).includes(`"${at(he, 'disks.title')}"`) && at(he, k).includes(`"${at(he, 'disks.disconnect')}"`) && at(he, k).includes(`"${at(he, 'disks.reconnect')}"`), `he ${k}`);
  }
});

// ---------- Seventh pass (FIXES-DISKS-7.md, K1–K8) ----------

const plainText = (s) => s.replace(/[⁦-⁩]/g, '');

test('a disk that holds a library and bears the library disk\'s name is never told to be erased: its row asks to rename it first, with a button that names the new name', () => {
  const twin = { name: 'Library Disk 1', fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_has_library_same_name', renameTo: 'Library old' };
  const line = candidateLine(twin);
  assert.equal(line.add, false);
  assert.equal(line.words.key, 'disks.err.disk_has_library_same_name');
  assert.equal(line.rename, 'Library old');
  // No name Core could give: the sentence, no button. Any other row: no rename.
  assert.equal(candidateLine({ ...twin, renameTo: null }).rename, null);
  assert.equal(candidateLine({ ...twin, reason: 'disk_has_library', renameTo: 'Library old' }).rename, null);
  assert.equal(candidateLine({ ...twin, reason: 'disk_has_library' }).words.key, 'disks.err.disk_has_library');
  assert.equal(candidateLine({ ...twin, reason: 'disk_unknown', renameTo: 'Library old' }).rename, null);
});

test('a rename refused says what happened in words, the Mac\'s own words under Details', () => {
  const known = () => true;
  assert.deepEqual(refusalWords('rename_failed: Failed to rename volume', known), { key: 'disks.err.rename_failed', detail: 'Failed to rename volume' });
  assert.deepEqual(refusalWords('rename_unknown', known), { key: 'disks.err.rename_unknown' });
  assert.deepEqual(refusalWords('busy_renaming', known), { key: 'disks.err.busy_renaming' });
  assert.deepEqual(refusalWords('disk_is_library', known), { key: 'disks.err.disk_is_library' });
});

test('a look at the other disks that failed as a whole offers no disk switch, and says why in Core\'s words', () => {
  const blind = { ...refusing, diskLookFailed: true };
  assert.equal(lookFailedOf(blind), true);
  assert.equal(lookFailedOf(refusing), false);
  assert.equal(lookFailedOf({ ...blind, phase: 'ready' }), false);
  assert.equal(adoptOffer(changed, null, null, true), 'blind');
  assert.equal(adoptOffer({ ...changed, uuid: null }, null, null, true), 'blind');
  assert.equal(adoptOffer(changed, null, null, false), 'adopt');
  assert.deepEqual(adoptWords('library_disk_look_failed'), { key: 'setup.engines.diskChanged.err.library_disk_look_failed' });
});

test('the sentence of another disk at the library\'s place points to "Disconnect safely" on its row, never to rename or eject a disk that may have a twin', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  const e = at(en, 'setup.engines.errors.library_disk_changed');
  const h = at(he, 'setup.engines.errors.library_disk_changed');
  assert.doesNotMatch(e, /rename|eject/i);
  assert.doesNotMatch(h, /שנה את שמו|הוצא אותו/);
  assert.ok(e.includes(`"${at(en, 'disks.title')}"`) && e.includes(`"${at(en, 'disks.disconnect')}"`) && e.includes(`"${at(en, 'disks.reconnect')}"`) && e.includes('"{{name}}"'));
  assert.ok(h.includes(`"${at(he, 'disks.title')}"`) && h.includes(`"${at(he, 'disks.disconnect')}"`) && h.includes(`"${at(he, 'disks.reconnect')}"`) && h.includes('"{{name}}"'));
});

test('the sentence of a start that noted no disk names the button only when the card shows it, and the other disk as the Library disks card names it', () => {
  const unnoted = { phase: 'error', error: 'library_disk_unknown: Library Disk', diskChanged: { ...changed, holdsLibrary: true }, diskUnnoted: true };
  const keys = (s) => enginesErrorWords(s).map((w) => w.key);
  const base = 'setup.engines.errors.library_disk_unnoted';
  assert.deepEqual(keys(unnoted), [base, 'setup.engines.diskUnnoted.adopt', 'setup.engines.diskUnnoted.notIt']);
  // No button: the Mac silent about the disk at the path, a look-alike with no id, a look that failed.
  for (const s of [{ ...unnoted, diskChanged: { ...unnoted.diskChanged, uuid: null } }, { ...unnoted, diskMaybeElsewhere: { root: changed.root, mount: 'Library Disk 1' } }, { ...unnoted, diskLookFailed: true }])
    assert.deepEqual(keys(s), [base, 'setup.engines.diskUnnoted.wait', 'setup.engines.diskUnnoted.notIt']);
  // The other disk named: under the library disk's name with a number, or a name of its own.
  const one = enginesErrorWords({ ...unnoted, diskUnnotedCopy: 'Library Disk 1' });
  assert.deepEqual(one.map((w) => w.key), [base, 'setup.engines.diskUnnoted.adopt', 'setup.engines.diskUnnoted.notItReplug']);
  assert.deepEqual([plainText(one[2].vars.other), plainText(one[2].vars.name)], ['Library Disk 1', 'Library Disk']);
  assert.deepEqual(keys({ ...unnoted, diskUnnotedCopy: 'Library old' }), [base, 'setup.engines.diskUnnoted.adopt', 'setup.engines.diskUnnoted.notItRename']);
});

test("Home's engines line says that only the owner ends the wait of a start that noted no disk", () => {
  assert.equal(engineHealthKey({ id: 'engines', level: 'error', params: { disk: 'library_disk_unnoted' } }), 'health.engines.diskUnnoted');
  assert.equal(engineHealthKey({ id: 'engines', level: 'error', params: { disk: 'library_disk_unknown' } }), 'health.engines.diskAway');
});

test('disconnecting the disk that only holds the library disk\'s place says what comes next, never "after you connect it again"; any other disconnect as before', () => {
  const row = { root: '/Volumes/Library Disk/CineHarbor' };
  const away = (mount, other, renamesBack) => ({ ...refusing, diskElsewhere: { root: row.root, mount, other, renamesBack } });
  assert.deepEqual(placeTail(away('Library Disk 1', 'Library Disk', true), row), { key: 'disks.placeThen.back', vars: { mount: '⁨Library Disk 1⁩', lib: '⁨Library Disk⁩' } });
  assert.equal(placeTail(away('Library Disk 1', 'Library Disk', false), row).key, 'disks.placeThen.replug');
  assert.equal(placeTail(away('Movies Backup', 'Library Disk', false), row).key, 'disks.placeThen.rename');
  // Another disk at the place, the library disk's whereabouts not known: K3's words.
  assert.equal(placeTail(refusing, row).key, 'disks.placeThen.connect');
  // Not this row, only a folder in the place, a start that noted no disk, or the engines running: as before.
  assert.equal(placeTail(away('Library Disk 1', 'Library Disk', true), { root: '/Volumes/Fast SSD/CineHarbor' }), null);
  assert.equal(placeTail(away('Library Disk 1', null, true), row), null);
  assert.equal(placeTail({ ...refusing, error: 'library_disk_unknown: Library Disk', diskUnnoted: true }, row), null);
  assert.equal(placeTail({ ...refusing, phase: 'ready' }, row), null);
  assert.equal(placeTail(null, row), null);
});

// The seventh pass's words: the lead's (K1, K2, K6, K8), and K7's Hebrew verb.
const DECIDED7 = {
  'disks.err.disk_has_library_same_name': [
    'לדיסק הזה יש אותו שם כמו לדיסק הספרייה שלך, ויש עליו תיקיות של ספרייה עם קבצים (למשל הדיסק הישן אחרי העברת ספרייה). כדי ששני הדיסקים לא יתבלבלו, תן לו קודם שם אחר.',
    'This disk has the same name as your library disk, and it holds a library\'s folders with files (for example the old disk after a library move). So that the two disks are not mixed up, give it another name first.',
  ],
  'disks.renameTwin': ['שנה את שמו ל-"{{to}}"', 'Rename it "{{to}}"'],
  'disks.renamedTwin': ['שם הדיסק שונה ל-"{{to}}".', 'The disk is now named "{{to}}".'],
  'disks.err.rename_unknown': ['לא הצלחתי לברר איזה דיסק זה, ולכן לא שיניתי את שמו. נסה שוב בעוד דקה.', 'I could not find out which disk this is, so its name was not changed. Try again in a minute.'],
  // Changed by the eighth pass (N2): what to do next.
  'disks.err.rename_failed': [
    'ה-Mac לא שינה את שם הדיסק. אפשר לנסות שוב מאוחר יותר. עד אז השאר את שני הדיסקים כמו שהם: ב-Finder וב-Disk Utility הם נראים אותו דבר, ו-CineHarbor מבדיל ביניהם גם בלי השם.',
    'The Mac did not rename the disk. You can try again later. Until then leave both disks as they are: in Finder and Disk Utility they look the same, and CineHarbor tells them apart without their names.',
  ],
  'setup.engines.diskChanged.err.library_disk_look_failed': [
    'לא הצלחתי לבדוק אילו דיסקים מחוברים עכשיו, ולכן אני לא מחליף דיסק. אני בודק שוב כל דקה.',
    'I could not check which disks are connected right now, so I do not switch disks. I look again every minute.',
  ],
};
const K8 = [
  'לנתק את "{{name}}"? ההורדות, מנועי ההורדה ו-Plex נעצרים, והדיסק מוצא מה-Mac. אחרי זה לחץ "חיברתי, הפעל הכל": דיסק הספרייה חוזר למקומו.',
  'Disconnect "{{name}}"? Downloads, the download engines and Plex stop, and the disk is ejected from the Mac. Then press "Connected, start everything": the library disk goes back to its place.',
];

test("the seventh pass's words stand in both languages as decided, and every new key has its words", async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const [key, [h, e]] of Object.entries(DECIDED7)) {
    assert.equal(at(he, key), h, `he ${key}`);
    assert.equal(at(en, key), e, `en ${key}`);
  }
  assert.equal(at(he, 'disks.placeConfirm') + at(he, 'disks.placeThen.back'), K8[0]);
  assert.equal(at(en, 'disks.placeConfirm') + at(en, 'disks.placeThen.back'), K8[1]);
  // Home: where the owner says it, as the app names Settings and the card.
  assert.equal(at(en, 'health.engines.diskUnnoted'), `CineHarbor is waiting for you to say which disk is the library disk: ${at(en, 'nav.settings')} → ${at(en, 'settings.engines')}.`);
  assert.equal(at(he, 'health.engines.diskUnnoted'), `CineHarbor מחכה שתגיד איזה דיסק הוא דיסק הספרייה: ${at(he, 'nav.settings')} ← ${at(he, 'settings.engines')}.`);
  for (const k of ['disks.err.busy_renaming', 'disks.placeUnplug', 'disks.placeThen.replug', 'disks.placeThen.rename', 'disks.placeThen.connect', 'setup.engines.diskUnnoted.adopt', 'setup.engines.diskUnnoted.wait', 'setup.engines.diskUnnoted.notIt', 'setup.engines.diskUnnoted.notItReplug', 'setup.engines.diskUnnoted.notItRename']) {
    assert.equal(typeof at(en, k), 'string', `en ${k}`);
    assert.equal(typeof at(he, k), 'string', `he ${k}`);
  }
  // K7: Finder's own verb in Hebrew, and the Mac written as elsewhere, in every sentence of the family.
  for (const k of ['setup.engines.diskElsewhere.leftover', 'setup.engines.diskElsewhere.leftoverReplug', 'disks.err.disk_other_name', 'quiet.errOtherName']) {
    assert.ok(at(he, k).includes('הוצא אותו בבטחה ב-Finder'), `he ${k}`);
    assert.doesNotMatch(at(he, k), /נתק אותו בבטחה ב-Finder|המק\b|המק\./, `he ${k}`);
    assert.ok(at(he, k).includes('ה-Mac'), `he ${k}`);
  }
  // No "after you connect it again" in the place-holder's question or toast.
  for (const k of ['disks.placeConfirm', 'disks.placeUnplug', 'disks.placeThen.back', 'disks.placeThen.replug', 'disks.placeThen.rename', 'disks.placeThen.connect']) {
    assert.doesNotMatch(at(en, k), /connect it again/i, `en ${k}`);
    assert.doesNotMatch(at(he, k), /אחרי שתחבר אותו שוב/, `he ${k}`);
  }
});

// ---------- Eighth pass (FIXES-DISKS-8.md, N2–N4, N6) ----------

test('a disk that needs another name gets it from its row: the numbered name Core gives, also an empty disk named like a library disk; only with no name free is there no button, and the row says to leave both disks as they are', () => {
  const twin = { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_has_library_same_name', renameTo: 'Libra old 2' };
  assert.equal(candidateLine(twin).rename, 'Libra old 2');
  assert.deepEqual(rowActions(twin), [{ kind: 'rename', to: 'Libra old 2' }]);
  // An empty disk with the library disk's name: its sentence, with that name, and the same button.
  const empty = { ...twin, holdsLibrary: false, reason: 'disk_same_name', renameTo: 'Library old' };
  assert.deepEqual(candidateLine(empty), { add: false, words: { key: 'disks.err.disk_same_name', vars: { name: '⁨Library Disk⁩' } }, exfatNote: false, rename: 'Library old' });
  assert.deepEqual(rowActions(empty), [{ kind: 'rename', to: 'Library old' }]);
  // Core says no name is free (`renameTo: null` with one of these two reasons): no button, and words of its own.
  for (const c of [twin, empty]) {
    const none = candidateLine({ ...c, renameTo: null });
    assert.deepEqual([none.add, none.words.key, none.rename], [false, 'disks.err.disk_twin_no_name', null]);
    assert.deepEqual(rowActions({ ...c, renameTo: null }), []);
  }
  // A Core that sends no such field (an older one): the reason's own sentence, no button.
  const { renameTo: _, ...older } = empty;
  assert.deepEqual([candidateLine(older).words.key, candidateLine(older).rename], ['disks.err.disk_same_name', null]);
  // Every other row: Add, or nothing — never a rename, whatever Core sends beside the reason.
  assert.deepEqual(rowActions({ fsType: 'apfs', reason: null, renameTo: 'Library old' }), [{ kind: 'add' }]);
  for (const reason of ['disk_unknown', 'disk_is_library', 'disk_has_library', 'something_new']) assert.deepEqual(rowActions({ ...twin, reason }), [], reason);
});

test('a rename refused because the name was taken meanwhile says so in words of its own, with no raw code', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const known = (k) => typeof at(en, k) === 'string';
  assert.deepEqual(refusalWords('rename_no_name', known), { key: 'disks.err.rename_no_name' });
});

test('the card of a disk in the library\'s place offers "This is the library disk now" only when Core could look at the other disks and found none that is, or may be, the library disk', () => {
  const maybe = { root: changed.root, mount: 'Library Disk 1' };
  assert.equal(otherDiskCard(refusing).offer, 'adopt');
  assert.deepEqual(otherDiskCard(refusing).d, changed);
  // A look-alike whose id the Mac did not say, or a look that failed as a whole: not offered, and said why.
  assert.equal(otherDiskCard({ ...refusing, diskMaybeElsewhere: maybe }).offer, 'maybe');
  assert.equal(otherDiskCard({ ...refusing, diskLookFailed: true }).offer, 'blind');
  assert.equal(otherDiskCard({ ...refusing, diskMaybeElsewhere: maybe, diskLookFailed: true }).offer, 'blind');
  // The library disk itself under another name: nothing offered. No id of the disk at the path: said.
  assert.equal(otherDiskCard({ ...refusing, diskElsewhere: { root: changed.root, mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true } }).offer, 'none');
  assert.equal(otherDiskCard({ ...refusing, diskChanged: { ...changed, uuid: null } }).offer, 'noId');
  // The start that noted no disk: the same rules, and the card knows it.
  const unnoted = { phase: 'error', error: 'library_disk_unknown: Library Disk', diskChanged: { ...changed, holdsLibrary: true }, diskUnnoted: true };
  assert.deepEqual([otherDiskCard(unnoted).offer, otherDiskCard(unnoted).unnoted], ['adopt', true]);
  assert.equal(otherDiskCard({ ...unnoted, diskLookFailed: true }).offer, 'blind');
  // No disk refused at the path: no card.
  assert.equal(otherDiskCard({ ...refusing, phase: 'ready' }), null);
  assert.equal(otherDiskCard(null), null);
});

test('the question and the toast of "Disconnect safely" on the row that only holds the library disk\'s place say what comes next; every other row asks as before', () => {
  const row = { name: 'Library Disk', root: '/Volumes/Library Disk/CineHarbor' };
  const place = { ...refusing, diskElsewhere: { root: row.root, mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true } };
  const tail = { key: 'disks.placeThen.back', vars: { mount: '⁨Library Disk 1⁩', lib: '⁨Library Disk⁩' } };
  assert.deepEqual(disconnectWords(place, 2, row), { ask: [{ key: 'disks.placeConfirm', vars: { name: 'Library Disk' } }, tail], done: [{ key: 'disks.placeUnplug', vars: { name: 'Library Disk' } }, tail] });
  // The engines' status not read in time, or a calm install: the usual question, by what still has to keep sharing.
  const usual = (ask, n) => ({ ask: [{ key: ask, vars: { name: 'Library Disk', n } }], done: [{ key: 'disks.canUnplug', vars: { name: 'Library Disk' } }] });
  assert.deepEqual(disconnectWords(null, 2, row), usual('disks.confirmDisconnectOwing', 2));
  assert.deepEqual(disconnectWords({ phase: 'ready' }, 0, row), usual('disks.confirmDisconnect', 0));
  assert.deepEqual(disconnectWords({ phase: 'ready' }, undefined, row), usual('disks.confirmDisconnectUnknown', 0));
  // Another row while a disk holds the library's place: the usual question.
  assert.deepEqual(disconnectWords(place, 0, { name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' }).ask.map((w) => w.key), ['disks.confirmDisconnect']);
});

// The eighth pass's words, the lead's (N2, N3, N4).
const DECIDED8 = {
  'disks.err.disk_twin_no_name': [
    'לדיסק הזה יש אותו שם כמו לדיסק הספרייה שלך, וכל שם אחר שיכולתי לתת לו תפוס כרגע. השאר את שני הדיסקים כמו שהם: CineHarbor מבדיל ביניהם גם בלי השם. אל תשנה שם ואל תמחק אף אחד מהם ב-Finder או ב-Disk Utility, כי שם הם נראים אותו דבר.',
    'This disk has the same name as your library disk, and every other name I could give it is taken right now. Leave both disks as they are: CineHarbor tells them apart without their names. Do not rename or erase either of them in Finder or Disk Utility, where they look the same.',
  ],
  'disks.err.rename_no_name': ['השם שהתכוונתי לתת לו נתפס בינתיים. הסתכל שוב בשורה.', 'The name I meant to give it was taken meanwhile. Look at the row again.'],
  'disks.disconnectedNow': [
    '"{{name}}" נותק בכוונה. ההורדות, המנועים ו-Plex עצורים עד שתלחץ "חיברתי, הפעל הכל".',
    '"{{name}}" was disconnected on purpose. Downloads, the engines and Plex are stopped until you press "Connected, start everything".',
  ],
  'quiet.errWrongDisk': [
    'הדיסק שמחובר עכשיו בשם של דיסק הספרייה הוא דיסק אחר. חבר את דיסק הספרייה (אם לשני דיסקים יש אותו שם, תן לאחר שם אחר בשורה שלו בכרטיס "דיסקים של הספרייה") ונסה שוב.',
    'The disk connected under the library disk\'s name right now is another disk. Connect the library disk (if two disks have the same name, give the other one another name on its row in the "Library disks" card) and try again.',
  ],
};

test("the eighth pass's words stand in both languages as decided, and none of the round's sentences sends the owner to give a disk a name in Finder when two disks look the same", async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const [key, [h, e]] of Object.entries(DECIDED8)) {
    assert.equal(at(he, key), h, `he ${key}`);
    assert.equal(at(en, key), e, `en ${key}`);
  }
  // The lasting line names the button as the card writes it, and the refusal the card as the app writes it.
  assert.ok(at(en, 'disks.disconnectedNow').includes(`"${at(en, 'disks.reconnect')}"`));
  assert.ok(at(he, 'disks.disconnectedNow').includes(`"${at(he, 'disks.reconnect')}"`));
  assert.ok(at(en, 'quiet.errWrongDisk').includes(`"${at(en, 'disks.title')}"`));
  assert.ok(at(he, 'quiet.errWrongDisk').includes(`"${at(he, 'disks.title')}"`));
  for (const lang of [en, he]) {
    for (const k of ['disks.err.disk_same_name', 'disks.err.disk_has_library_same_name', 'disks.err.rename_failed', 'disks.err.rename_no_name', 'quiet.errWrongDisk']) {
      assert.ok(!/(rename|שנה את שמו|שנה את שם האחר)[^.]*Finder/.test(at(lang, k)), k);
    }
    assert.ok(!/connected again|יחובר שוב/.test(at(lang, 'disks.disconnectedNow')));
  }
});

// ── macOS indexing on the library's disks (the notice at the top of the Library disks card) ──

test('a disk macOS still indexes that has the marker is told as "asked to be left alone, from its next connection"; one without the marker keeps the plain sentence', () => {
  const on = (name, marker) => ({ name, mount: `/Volumes/${name}`, indexing: 'on', marker });
  assert.deepEqual(indexingSentences([on('Library 2', true), { name: 'Library Disk', indexing: 'off', marker: true }, on('Spare SSD', true)]), [{ key: 'disks.indexingOnMarked', disks: `${isolate('Library 2')}, ${isolate('Spare SSD')}` }]);
  assert.deepEqual(indexingSentences([on('Library 2', true), on('Spare SSD', false)]), [
    { key: 'disks.indexingOnMarked', disks: isolate('Library 2') },
    { key: 'disks.indexingOn', disks: isolate('Spare SSD') },
  ]);
  // An older Core sends no marker: the plain sentence. Not known, off, or an answer that is not a list: nothing.
  assert.deepEqual(indexingSentences([{ name: 'Library 2', indexing: 'on' }]), [{ key: 'disks.indexingOn', disks: isolate('Library 2') }]);
  assert.deepEqual(indexingSentences([{ name: 'Library 2', indexing: 'unknown', marker: true }, { name: 'Spare SSD', indexing: 'off' }]), []);
  assert.deepEqual(indexingSentences({ error: 'x' }), []);
});

test("after a try with the password that macOS refused, the screen names the disks and never shows macOS's own words; only a disk that has the marker is said to stop by itself", () => {
  const on = (name, marker) => ({ name, indexing: 'on', marker });
  const marked = [on('Library 2', true), on('Spare SSD', true)];
  assert.deepEqual(indexingStopWords('still_on: Library 2', marked), { lines: [{ key: 'disks.indexingNotNow', disks: isolate('Library 2') }] });
  assert.deepEqual(indexingStopWords('still_on: Library 2, Spare SSD', marked), { lines: [{ key: 'disks.indexingNotNow', disks: `${isolate('Library 2')}, ${isolate('Spare SSD')}` }] });
  // What an older Core sent after the names is dropped.
  assert.deepEqual(indexingStopWords("still_on: Library 2 — macOS said: Error: could not resolve path `/Volumes/Library 2'.\nError: again", marked), { lines: [{ key: 'disks.indexingNotNow', disks: isolate('Library 2') }] });
  // A disk still on with no marker (it could not be written, the list was not read, an older Core): nothing was
  // asked of macOS for its next connection, so it is not promised; the plain sentence, as before.
  assert.deepEqual(indexingStopWords('still_on: Library 2, Spare SSD', [on('Library 2', true), on('Spare SSD', false)]), {
    lines: [{ key: 'disks.indexingNotNow', disks: isolate('Library 2') }, { key: 'disks.indexingStillOn', disks: isolate('Spare SSD') }],
  });
  for (const list of [[on('Library 2', false)], [{ name: 'Library 2', indexing: 'on' }], [], null, { error: 'x' }]) assert.deepEqual(indexingStopWords('still_on: Library 2', list), { lines: [{ key: 'disks.indexingStillOn', disks: isolate('Library 2') }] });
  assert.deepEqual(indexingStopWords('cancelled', marked), { lines: [{ key: 'disks.indexingCancelled' }] });
  assert.deepEqual(indexingStopWords('no_answer', marked), { lines: [{ key: 'disks.indexingNoAnswer' }] });
  assert.deepEqual(indexingStopWords('not_answered', marked), { lines: [{ key: 'disks.err.not_answered' }] });
  assert.deepEqual(indexingStopWords('failed', marked), { lines: [{ key: 'disks.err.failed' }] });
  assert.deepEqual(indexingStopWords(undefined, marked), { lines: [{ key: 'disks.err.failed' }] });
  assert.deepEqual(indexingStopWords('execution error: 1', marked), { lines: [{ key: 'disks.indexingFailed' }], detail: 'execution error: 1' });
});

test('the sentences about indexing are the ones that were decided, word for word, in English and in Hebrew', () => {
  assert.equal(enWords.disks.indexingOnMarked, 'macOS is still indexing {{disks}}. The app has asked macOS to leave these disks alone; that should take effect the next time each disk is connected (after a restart of the Mac, or after "Disconnect safely" and plugging it in again). Until then indexing reads every new file on the disk, which slows copying and downloads.');
  assert.equal(heWords.disks.indexingOnMarked, 'macOS עדיין מאנדקס את {{disks}}. האפליקציה ביקשה מ-macOS להניח לדיסקים האלה, וזה אמור להיכנס לתוקף בפעם הבאה שכל דיסק מתחבר (אחרי הפעלה מחדש של ה-Mac, או אחרי "נתק בבטחה" וחיבור מחדש). עד אז האינדוקס קורא כל קובץ חדש בדיסק, וזה מאט העתקות והורדות.');
  assert.equal(enWords.disks.indexingNotNow, 'macOS did not let the app turn indexing off now for: {{disks}}. It should stop by itself the next time the disk is connected. What macOS answered is in the system log you can send from Settings.');
  assert.equal(heWords.disks.indexingNotNow, 'macOS לא נתן לאפליקציה לכבות את האינדוקס עכשיו בדיסקים: {{disks}}. הוא אמור להיפסק לבד בפעם הבאה שהדיסק יתחבר. מה ש-macOS ענה נמצא ביומן המערכת שאפשר לשלוח מההגדרות.');
  // The app's own name for what is sent from Settings, as its card is titled.
  assert.equal(heWords.diagnostics.title, 'יומן מערכת');
  // A disk with no marker: the sentence of before.
  assert.equal(enWords.disks.indexingStillOn, 'macOS left indexing (Spotlight) on for: {{disks}}. It can be turned off by hand, as written below.');
  assert.equal(heWords.disks.indexingStillOn, 'macOS השאיר את האינדוקס (Spotlight) פועל על: {{disks}}. אפשר לכבות אותו ידנית, כמו שכתוב למטה.');
  // The button's own words, as the sentence names them.
  assert.equal(enWords.disks.disconnect, 'Disconnect safely');
  assert.equal(heWords.disks.disconnect, 'נתק בבטחה');
});

// ── Free space when the library sits on more than one disk ──

test('the Disk space card keeps its words with one library disk, and names the main disk and lists the others when there are more', () => {
  assert.deepEqual(spaceWords({ free: 10.87e12, others: [] }), { key: 'cleanup.free', others: [] });
  // An older Core, an answer not read yet, an answer that is not one.
  assert.deepEqual(spaceWords({ free: 10.87e12 }), { key: 'cleanup.free', others: [] });
  assert.deepEqual(spaceWords(null), { key: 'cleanup.free', others: [] });
  assert.deepEqual(spaceWords({ free: 1, others: 'x' }), { key: 'cleanup.free', others: [] });
  const others = [{ name: 'Library 2', free: 22.3e12 }, { name: 'Spare SSD', free: 3.7e12 }];
  assert.deepEqual(spaceWords({ free: 10.87e12, others }), { key: 'cleanup.freeMain', others });
  // A row that is not a disk's is left out.
  assert.deepEqual(spaceWords({ free: 10.87e12, others: [null, { name: 'Library 2' }, others[1]] }), { key: 'cleanup.freeMain', others: [others[1]] });
});

test("Home's disk line names the main disk only when Core says the library has more than one disk; its level is Core's", () => {
  assert.equal(diskHealthKey({ id: 'disk', level: 'ok', params: { gb: 500 } }), null);
  assert.equal(diskHealthKey({ id: 'disk', level: 'warn', params: { gb: 150, disks: 1 } }), null);
  assert.equal(diskHealthKey({ id: 'disk', level: 'ok', params: { gb: 500, disks: 3 } }), 'health.disk.okMain');
  assert.equal(diskHealthKey({ id: 'disk', level: 'warn', params: { gb: 150, disks: 2 } }), 'health.disk.warnMain');
  assert.equal(diskHealthKey({ id: 'engines', level: 'ok', params: { disks: 3 } }), null);
});

test('the words about free space on several disks are the ones that were decided; with one disk they are as they were', () => {
  assert.equal(enWords.cleanup.free, 'Free on the library disk');
  assert.equal(heWords.cleanup.free, 'פנוי בדיסק של הספרייה');
  assert.equal(enWords.cleanup.freeMain, 'Free on the main disk (downloads are kept there): {{free}}');
  assert.equal(heWords.cleanup.freeMain, 'פנוי בדיסק הראשי (שם נשמרות ההורדות): {{free}}');
  assert.equal(enWords.cleanup.freeOthers, 'On the other library disks: {{list}}');
  assert.equal(heWords.cleanup.freeOthers, 'בשאר דיסקי הספרייה: {{list}}');
  assert.deepEqual(enWords.health.disk, { ok: '{{gb}} GB free on the disk', warn: 'Only {{gb}} GB left on the disk', okMain: '{{gb}} GB free on the main disk', warnMain: 'Only {{gb}} GB left on the main disk' });
  assert.deepEqual(heWords.health.disk, { ok: '{{gb}} GB פנויים בדיסק', warn: 'נשארו רק {{gb}} GB בדיסק', okMain: '{{gb}} GB פנויים בדיסק הראשי', warnMain: 'נשארו רק {{gb}} GB בדיסק הראשי' });
});

test('a move refused because the title already waits for its viewing, or because fifty moves wait, gets its own words in both languages, never "try again in a minute"', () => {
  const has = (words) => (key) => typeof key.split('.').reduce((o, k) => o?.[k], words) === 'string';
  for (const code of ['move_waiting', 'move_waits_full']) {
    for (const words of [enWords, heWords]) assert.deepEqual(refusalWords(code, has(words)), { key: `disks.err.${code}` });
  }
  assert.equal(enWords.disks.err.move_waiting, 'This title already waits to move; cancel that first.');
});

test("a disk that still holds downloads says how many, how many owe the private site, and until when, in both languages", () => {
  const when = (ms) => new Date(ms).toISOString().slice(0, 16);
  assert.deepEqual(downloadsWords('n=3;k=1;until=2026-12-04T10:00:00.000Z', when), { key: 'disks.err.disk_has_downloads', vars: { n: 3, k: 1, date: '2026-12-04T10:00' } });
  assert.deepEqual(downloadsWords('n=2;k=1;until=ratio', when), { key: 'disks.err.disk_has_downloads_ratio', vars: { n: 2, k: 1 } });
  assert.deepEqual(downloadsWords('n=2;k=0;until=none', when), { key: 'disks.err.disk_has_downloads_plain', vars: { n: 2 } });
  assert.equal(refusalWords('disk_has_downloads: n=2;k=0;until=none', () => true).key, 'disks.err.disk_has_downloads_plain');
  for (const words of [enWords, heWords]) for (const k of ['disk_has_downloads', 'disk_has_downloads_ratio', 'disk_has_downloads_plain', 'disk_away', 'disk_downloads_unknown']) assert.ok(words.disks.err[k], k);
});

test("a library disk's row says its own downloads by its state, and Main and a disk that takes none say nothing", () => {
  assert.equal(downloadsHereKey({ main: true, downloads: 'on' }), null);
  assert.equal(downloadsHereKey({ downloads: 'off' }), null);
  assert.equal(downloadsHereKey({}), null);
  assert.equal(downloadsHereKey({ downloads: 'on', parked: 'link-proof' }), 'disks.downloadsHere.checking');
  assert.equal(downloadsHereKey({ downloads: 'on', parked: 'films-only' }), 'disks.downloadsHere.test');
  assert.equal(downloadsHereKey({ downloads: 'on', parked: null }), 'disks.downloadsHere.on');
  assert.equal(downloadsHereKey({ downloads: 'closed' }), 'disks.downloadsHere.closed');
  assert.equal(downloadsHereKey({ downloads: 'draining', parked: 'draining' }), 'disks.downloadsHere.draining');
  for (const words of [enWords, heWords]) for (const k of ['checking', 'test', 'on', 'closed', 'draining']) assert.ok(words.disks.downloadsHere[k], k);
});

test('every hold of the engines that can reach the screen has its own words in both languages, never its raw code', () => {
  for (const h of ['stop_everything', 'library_switch', 'disk_disconnected:birch-disk', 'disk_rename', 'something_new']) {
    const key = heldKey(h);
    assert.match(key, /^setup\.engines\.held\./, h);
    for (const words of [enWords, heWords]) assert.ok(key.split('.').reduce((o, k) => o?.[k], words), `${h} → ${key}`);
  }
  assert.equal(heldKey('disk_disconnected:birch-disk'), 'setup.engines.held.disk_disconnected');
  assert.equal(heldKey('something_new'), 'setup.engines.held.other');
});
