import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NEEDS, NOTES, answerSaid, downloadNowButton, cardButtons, cardLine, groupEndSaid, hnrWords, lineClass, packWords, lineParts, lineWords, listView, placeOffered, placePaths, runLineShown, replacesWords, moveReadAgainMs, percentOf, removeAsk, replaceAsk, showGroupLine, showReplaceOffered, speedLine, statusClass, statusWord, type CardItem } from '../../web/src/homecard.ts';

const { ownFailureKey } = await import('../../web/src/failwords.ts');

// What a Home card says (web/src/homecard.ts): Core's verdict as one line, a status word that never says the
// opposite, and nothing read from the engines' English text.
const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Record<string, unknown>;
const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Record<string, unknown>;
const words = (dict: Record<string, unknown>, key: string) => {
  const s = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], dict);
  if (typeof s !== 'string') throw new Error(`no words for ${key}`);
  return s;
};
const root = path.resolve(import.meta.dirname, '..', '..');

/** A download as Core lists it, downloading, with nothing to say. */
const item = (o: Partial<CardItem> = {}): CardItem => ({ status: 'downloading', progress: 0.4, speed: 1e6, seeds: 12, ...o });
const calm = { viewing: null };
const slowed = { slowed: true } as never;

test('every reason and every kind Core can give has its sentence, in both languages', () => {
  // The unions as Core writes them (core/src/engines/verdict.ts), so a new reason there cannot reach a card unsaid.
  const src = fs.readFileSync(path.join(root, 'core/src/engines/verdict.ts'), 'utf8');
  const union = (name: string) => [...(src.match(new RegExp(`export type ${name} = ([^;]+);`))?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...NEEDS].sort(), union('Need'));
  assert.deepEqual([...NOTES].sort(), union('Note'));
  for (const dict of [he, en]) {
    for (const n of NEEDS) words(dict, `verdict.need.${n}`);
    for (const n of NOTES) words(dict, `verdict.note.${n}`);
    words(dict, 'verdict.unknown');
  }
});

test('a sentence that names a button names it in that button\'s own words', () => {
  for (const dict of [he, en]) {
    const cancel = words(dict, 'queue.cancel');
    assert.ok(words(dict, 'verdict.need.packKept').includes(`"${cancel}"`));
    assert.ok(words(dict, 'verdict.need.packUnchecked').includes(`"${cancel}"`));
    for (const k of ['verdict.need.packUncheckedNamedIn', 'verdict.packLeft.plain', 'verdict.packLeft.tried']) assert.ok(words(dict, k).includes(`"${cancel}"`), k);
  }
});

test('a need is its sentence in the amber place; a note one calm line; null "not known right now"; none: no line', () => {
  assert.deepEqual(cardLine(item({ verdict: { need: 'filesGone' } }), calm), { tone: 'need', key: 'verdict.need.filesGone' });
  assert.deepEqual(cardLine(item({ verdict: { note: 'notUpgrade' } }), calm), { tone: 'note', key: 'verdict.note.notUpgrade' });
  assert.deepEqual(cardLine(item({ verdict: null }), calm), { tone: 'note', key: 'verdict.unknown' });
  assert.equal(cardLine(item({}), calm), null);
});

test('the engine\'s English text alone never makes a line: a "stalled" message with no verdict says nothing', () => {
  assert.equal(cardLine(item({ error: 'The download is stalled with no connections', speed: 0, seeds: 0 } as never), calm), null);
  assert.equal(cardLine(item({ status: 'importBlocked', error: 'Not an upgrade for existing movie file' } as never), calm), null);
});

test('while the cleaner cannot run, its promise ends as Core says what it waits for: downloads to resume, or the library disk', () => {
  for (const note of ['cleanerRemoves', 'cleanerReleases', 'notUpgrade', 'noSources', 'movieImport'] as const) {
    assert.deepEqual(cardLine(item({ verdict: { note, waits: 'resume' } }), calm), { tone: 'note', key: `verdict.noteResume.${note}` });
    for (const dict of [he, en]) words(dict, `verdict.noteResume.${note}`);
  }
  // Downloads run, the library disk is away: the junk stage waits for the disk ("once downloads resume" would be untrue).
  for (const note of ['cleanerRemoves', 'cleanerReleases', 'notUpgrade', 'movieImport'] as const) {
    assert.deepEqual(cardLine(item({ verdict: { note, waits: 'disk' } }), calm), { tone: 'note', key: `verdict.noteDisk.${note}` });
    for (const dict of [he, en]) words(dict, `verdict.noteDisk.${note}`);
  }
  // Waiting for nothing: the plain promise.
  assert.deepEqual(cardLine(item({ verdict: { note: 'notUpgrade' } }), calm), { tone: 'note', key: 'verdict.note.notUpgrade' });
});

test('the page\'s own pause poll decides no line: before it answers, the line is already Core\'s', () => {
  // cardLine takes no pause at all: what the cleaner waits for is in the verdict.
  assert.equal(cardLine.length, 2);
  const keys = (o: Record<string, unknown>) => cardLine(item({ verdict: { note: 'cleanerRemoves', waits: 'disk' } }), o as never)?.key;
  assert.equal(keys({ viewing: null, downloadsPaused: null }), 'verdict.noteDisk.cleanerRemoves');
  assert.equal(keys({ viewing: null, downloadsPaused: true }), 'verdict.noteDisk.cleanerRemoves');
});

test('slowed for a viewing, a download with sources reads "slow", in place of a no-sources line, never over a need', () => {
  const v = { viewing: slowed };
  assert.deepEqual(cardLine(item({ verdict: { note: 'noSources' }, speed: 0, seeds: 4 }), v), { tone: 'note', key: 'viewing.rowSlow' });
  assert.deepEqual(cardLine(item({ verdict: { note: 'noSourcesPrivate' }, speed: 0, seeds: 4 }), v), { tone: 'note', key: 'viewing.rowSlow' });
  // Downloading with nothing coming in and seeds, no verdict: only slow (what the engine's "stalled" text used to tell).
  assert.deepEqual(cardLine(item({ speed: 0, seeds: 4 }), v), { tone: 'note', key: 'viewing.rowSlow' });
  // No seeds: really no sources, Core's own line stays.
  assert.deepEqual(cardLine(item({ verdict: { note: 'noSources' }, speed: 0, seeds: 0 }), v), { tone: 'note', key: 'verdict.note.noSources' });
  assert.deepEqual(cardLine(item({ verdict: { need: 'engineSays' }, speed: 0, seeds: 4 }), v), { tone: 'need', key: 'verdict.need.engineSays', then: 'verdict.engineSaysThen.choose' });
  // Not slowed: no slow line.
  assert.equal(cardLine(item({ speed: 0, seeds: 4 }), calm), null);
});

test('a blocked card whose verdict is a note says "Waiting", never "Needs your decision"', () => {
  const o = { held: false, downloadsPaused: false };
  assert.deepEqual(statusWord(item({ status: 'importBlocked', verdict: { note: 'notUpgrade' } }), o), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(statusWord(item({ status: 'importPending', verdict: { note: 'cleanerReleases' } }), o), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(statusWord(item({ status: 'importPending', verdict: { note: 'enginePending' } }), o), { key: 'status.waiting', tone: 'plain' });
  // Not known, or nothing to say (a movie the cleaner may import itself): waiting, not a decision.
  assert.deepEqual(statusWord(item({ status: 'importBlocked', verdict: null }), o), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(statusWord(item({ status: 'importBlocked' }), o), { key: 'status.waiting', tone: 'plain' });
  // A need: the decision is the owner's.
  assert.deepEqual(statusWord(item({ status: 'importBlocked', verdict: { need: 'unclear' } }), o), { key: 'status.importBlocked', tone: 'amber' });
  assert.deepEqual(statusWord(item({ status: 'importPending', verdict: { need: 'engineSays' } }), o), { key: 'status.importBlocked', tone: 'amber' });
  // An import with nothing to say is still importing.
  assert.deepEqual(statusWord(item({ status: 'importPending', progress: 1 }), o), { key: 'status.importPending', tone: 'plain' });
});

test('a whole-show pack\'s word follows its phase, not the "downloading" its record carries', () => {
  const o = { held: false, downloadsPaused: false };
  const pack = (o2: Partial<CardItem>) => item({ phase: 'downloading', progress: 1, ...o2 });
  assert.deepEqual(statusWord(pack({ phase: 'kept', verdict: { need: 'packKept' } }), o), { key: 'status.importBlocked', tone: 'amber' });
  assert.deepEqual(statusWord(pack({ phase: 'kept', verdict: { note: 'keptSeeding' } }), o), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(statusWord(pack({ phase: 'dvdWait', verdict: { note: 'packWaits' } }), o), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(statusWord(pack({ phase: 'importing' }), o), { key: 'status.importing', tone: 'plain' });
  // From its job while qBittorrent's list is not read (no progress): kept is still kept, also while paused.
  assert.deepEqual(statusWord(pack({ phase: 'kept', progress: null, verdict: null }), { held: false, downloadsPaused: true }), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(statusWord(pack({ phase: 'downloading', progress: 0.3, speed: 2e6 }), o), { key: 'status.downloading', tone: 'plain' });
});

// The page check's first finding (step 1a's second round): "Waiting" next to a bar moving at 2.4 MB/s.
test('a pack no job follows says what its torrent does, as a pack being chosen or downloading does: downloading, or waiting for sources when dead', () => {
  const o = { held: false, downloadsPaused: false };
  const orphan = (o2: Partial<CardItem>) => item({ phase: 'orphan', ...o2 });
  assert.deepEqual(statusWord(orphan({ progress: 0.58, speed: 2.4 * 1024 ** 2, seeds: 6, verdict: { note: 'packOrphanSeeding' } }), o), { key: 'status.downloading', tone: 'plain' });
  assert.deepEqual(statusWord(orphan({ progress: 0.5, speed: 0, seeds: 0, verdict: { note: 'noSourcesPrivate' } }), o), { key: 'status.stalled', tone: 'amber' });
  // The same words a downloading pack with a job gets.
  for (const v of [{ progress: 0.58, speed: 2e6, seeds: 6 }, { progress: 0.5, speed: 0, seeds: 0 }]) {
    assert.deepEqual(statusWord(orphan(v), o), statusWord(item({ phase: 'downloading', ...v }), o));
  }
  // Paused, it is paused; a public one nothing follows still needs the owner.
  assert.deepEqual(statusWord(orphan({ progress: 0.58, verdict: { note: 'packOrphanSeeding' } }), { held: false, downloadsPaused: true }), { key: 'status.paused', tone: 'plain' });
  assert.deepEqual(statusWord(orphan({ progress: 0.64, verdict: { need: 'packOrphan' } }), o), { key: 'status.importBlocked', tone: 'amber' });
});

test('held by "new only", paused, no sources: the words they had', () => {
  assert.deepEqual(statusWord(item({}), { held: true, downloadsPaused: false }), { key: 'newOnly.waiting', tone: 'sky' });
  assert.deepEqual(statusWord(item({}), { held: false, downloadsPaused: true }), { key: 'status.paused', tone: 'plain' });
  assert.deepEqual(statusWord(item({ status: 'queued' }), { held: false, downloadsPaused: true }), { key: 'status.paused', tone: 'plain' });
  assert.deepEqual(statusWord(item({ speed: 0, seeds: 0, verdict: { note: 'noSources' } }), { held: false, downloadsPaused: false }), { key: 'status.stalled', tone: 'amber' });
  assert.deepEqual(statusWord(item({ status: 'failed' }), { held: false, downloadsPaused: false }), { key: 'status.failed', tone: 'red' });
  // A need wins over the pause: a pack nobody follows still needs the owner while downloads are paused.
  assert.deepEqual(statusWord(item({ progress: 0.2, phase: 'orphan', verdict: { need: 'packOrphan' } }), { held: false, downloadsPaused: true }), { key: 'status.importBlocked', tone: 'amber' });
});

// --- Who answered (GET /api/activity `sources`, `engines`, the speeds).

const all = { movies: true, tv: true, torrents: true };

test('a queue that did not answer is one line in place of its items; the other queue\'s cards stay', () => {
  assert.deepEqual(listView({ engines: 'ok', sources: { ...all, movies: false }, items: 3 }), { lines: ['movies'], unknown: false, empty: false });
  assert.deepEqual(listView({ engines: 'ok', sources: { ...all, tv: false }, items: 0 }), { lines: ['tv'], unknown: false, empty: false });
  assert.deepEqual(listView({ engines: 'ok', sources: all, items: 3 }), { lines: [], unknown: false, empty: false });
  // qBittorrent alone silent: the queues answered, so no line (its packs come from their jobs, its speeds are left out).
  assert.deepEqual(listView({ engines: 'ok', sources: { ...all, torrents: false }, items: 2 }), { lines: [], unknown: false, empty: false });
});

test('both queues silent while the engines run: both lines and the packs, never "the engines are down", never "nothing downloading"', () => {
  const silent = { movies: false, tv: false, torrents: true };
  assert.deepEqual(listView({ engines: 'silent', sources: silent, items: 0 }), { lines: ['movies', 'tv'], unknown: false, empty: false });
  assert.deepEqual(listView({ engines: 'silent', sources: silent, items: 2 }), { lines: ['movies', 'tv'], unknown: false, empty: false });
});

test('engines held, starting or down with nothing listed: today\'s sentence, no lines; a calm empty queue says "nothing downloading"', () => {
  const none = { movies: false, tv: false, torrents: false };
  for (const engines of ['held', 'starting', 'down'] as const) assert.deepEqual(listView({ engines, sources: none, items: 0 }), { lines: [], unknown: true, empty: false });
  // Packs still listed while the engines are down: they are drawn, under the two lines.
  assert.deepEqual(listView({ engines: 'down', sources: none, items: 1 }), { lines: ['movies', 'tv'], unknown: false, empty: false });
  assert.deepEqual(listView({ engines: 'ok', sources: all, items: 0 }), { lines: [], unknown: false, empty: true });
  // An answer from a Core before `sources`: as before.
  assert.deepEqual(listView({ engines: 'ok', items: 0 }), { lines: [], unknown: false, empty: true });
});

test('the lines of a queue that did not answer are the decided ones', () => {
  assert.equal(words(he, 'home.unknownMovies'), 'תור הסרטים: לא ידוע כרגע. שום הורדה לא נמחקה.');
  assert.equal(words(he, 'home.unknownTv'), 'תור הסדרות: לא ידוע כרגע. שום הורדה לא נמחקה.');
  assert.equal(words(en, 'home.unknownMovies'), "The movies' queue: not known right now. No download was removed.");
  assert.equal(words(en, 'home.unknownTv'), "The shows' queue: not known right now. No download was removed.");
});

test('a speed that is not known is left out of the speed line; both not known: no line', () => {
  assert.deepEqual(speedLine(2e6, 3e5), [{ dir: 'down', speed: 2e6 }, { dir: 'up', speed: 3e5 }]);
  assert.deepEqual(speedLine(null, 3e5), [{ dir: 'up', speed: 3e5 }]);
  assert.deepEqual(speedLine(2e6, null), [{ dir: 'down', speed: 2e6 }]);
  assert.deepEqual(speedLine(null, null), []);
  // A real 0 is said.
  assert.deepEqual(speedLine(0, 0), [{ dir: 'down', speed: 0 }, { dir: 'up', speed: 0 }]);
});

test('with qBittorrent\'s list not read no move is offered, and a pack from its job has no percent', () => {
  const d = { queueId: 4, position: 2, searchable: true, hash: 'ab' };
  assert.equal(cardButtons(d, { torrents: true }).moves, true);
  assert.equal(cardButtons(d, { torrents: false }).moves, false);
  assert.equal(cardButtons({ ...d, position: null }, { torrents: true }).moves, false);
  assert.equal(percentOf(null), null);
  assert.equal(percentOf(0.426), 43);
});

// --- "Look for another version": when it is offered, its question, and the answers' words.

test('"Look for another version" is offered only where Core has something to search for; cancel always (a pack: by its torrent)', () => {
  const d = { queueId: 4, position: 2, searchable: true, hash: 'ab' };
  assert.deepEqual(cardButtons(d, { torrents: true }), { moves: true, cancel: true, replace: true, list: false, via: 'queue' });
  assert.deepEqual(cardButtons({ ...d, searchable: false }, { torrents: true }), { moves: true, cancel: true, replace: false, list: false, via: 'queue' });
  // A whole-show pack: never searchable; cancelled by its torrent, so a job with no torrent yet has nothing to cancel.
  assert.deepEqual(cardButtons({ queueId: -1, position: null, searchable: false, hash: 'cd' }, { torrents: true }), { moves: false, cancel: true, replace: false, list: false, via: 'pack' });
  assert.deepEqual(cardButtons({ queueId: -1, position: null, searchable: false, hash: null }, { torrents: false }), { moves: false, cancel: false, replace: false, list: false, via: 'pack' });
  // A show's "for all": only when every download of it can be searched for (its question says each is looked for).
  assert.equal(showReplaceOffered([{ queueId: 1, searchable: true }, { queueId: 2, searchable: true }, { queueId: -1, searchable: false }]), true);
  assert.equal(showReplaceOffered([{ queueId: 1, searchable: true }, { queueId: 2, searchable: false }]), false);
  assert.equal(showReplaceOffered([{ queueId: -1, searchable: false }]), false);
});

test('one text for the button and every sentence that names it, in each language', () => {
  assert.equal(words(he, 'queue.replace'), 'חפש גרסה אחרת');
  assert.equal(words(en, 'queue.replace'), 'Look for another version');
  assert.equal(words(he, 'home.replaceShow'), 'חפש גרסה אחרת לכולן');
  assert.equal(words(en, 'home.replaceShow'), 'Look for another version for all');
  for (const dict of [he, en]) {
    // The questions open with the button's own words (as a question: "לחפש" / "Look for").
    const verb = dict === he ? 'לחפש גרסה אחרת' : 'Look for another version';
    for (const k of ['queue.replaceConfirmGrabbed', 'queue.replaceConfirmOwn', 'home.replaceShowConfirm']) assert.ok(words(dict, k).startsWith(verb), k);
  }
});

test('the question for another version says what happens to this version, by who grabbed it, and names its buttons', () => {
  assert.deepEqual(replaceAsk(true), { key: 'queue.replaceConfirmGrabbed', yes: 'queue.replace', no: 'common.keep' });
  assert.deepEqual(replaceAsk(false), { key: 'queue.replaceConfirmOwn', yes: 'queue.replace', no: 'common.keep' });
  assert.equal(words(he, 'queue.replaceConfirmGrabbed'), 'לחפש גרסה אחרת ל-"{{title}}"? ההורדה הזו תימחק, והגרסה הזו לא תיבחר שוב.');
  assert.equal(words(en, 'queue.replaceConfirmGrabbed'), 'Look for another version of "{{title}}"? This download is deleted, and this version is not picked again.');
  assert.equal(words(he, 'queue.replaceConfirmOwn'), 'לחפש גרסה אחרת ל-"{{title}}"? ההורדה הזו תימחק, ויתחיל חיפוש של גרסה אחרת.');
  assert.equal(words(en, 'queue.replaceConfirmOwn'), 'Look for another version of "{{title}}"? This download is deleted, and another version is looked for.');
  assert.equal(words(he, 'home.replaceShowConfirm'), 'לחפש גרסה אחרת לכל {{n}} ההורדות של הסדרה הזו? ההורדות יימחקו, ויתחיל חיפוש של גרסאות אחרות.');
  assert.equal(words(en, 'home.replaceShowConfirm'), 'Look for another version of all {{n}} downloads of this show? The downloads are deleted, and other versions are looked for.');
  assert.equal(words(he, 'common.keep'), 'השאר');
  assert.equal(words(en, 'common.keep'), 'Keep');
});

test('a download already gone is said calmly, not as a failure; a search that did not start is said', () => {
  assert.deepEqual(answerSaid({ ok: true, gone: true }, false), { key: 'queue.gone', error: false });
  assert.deepEqual(answerSaid({ ok: true, gone: true }, true), { key: 'queue.gone', error: false });
  assert.deepEqual(answerSaid({ ok: true, searching: false }, true), { key: 'queue.notSearching', error: true });
  // A cancel never searches: its "searching: false" is no news.
  assert.equal(answerSaid({ ok: true, searching: false }, false), null);
  assert.equal(answerSaid({ ok: true, searching: true }, true), null);
  // An older Core said only ok.
  assert.equal(answerSaid({ ok: true }, true), null);
  assert.equal(words(he, 'queue.gone'), 'ההורדה כבר לא ברשימה: אולי הסתיימה ונכנסה לספרייה, או בוטלה קודם (גם בלחיצה קודמת שלך). הפעם לא שיניתי כלום.');
  assert.equal(words(en, 'queue.gone'), 'This download is no longer in the list: it may have finished and gone into the library, or been cancelled before (also by your own earlier tap). Nothing was changed this time.');
  assert.equal(words(he, 'queue.notSearching'), 'ההורדה בוטלה, אבל לא התחיל חיפוש של גרסה אחרת. אפשר לחפש בעמוד של הכותר.');
  assert.equal(words(en, 'queue.notSearching'), "The download was cancelled, but no search for another version was started. You can search on the title's page.");
});

test('a show\'s loop ends with one toast: a failure first, then what could not be checked, the pause, a search that did not start; gone says nothing', () => {
  const none = { failed: 0, unchecked: 0, pausedNow: false, notSearching: 0, blocklist: true };
  assert.equal(groupEndSaid(none), null);
  assert.deepEqual(groupEndSaid({ ...none, failed: 1, notSearching: 2 }), { key: 'actionFailed.replace', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, failed: 1, blocklist: false }), { key: 'actionFailed.cancel', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, unchecked: 2, notSearching: 1 }), { key: 'actionFailed.notChecked', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, pausedNow: true }), { key: 'actionFailed.pausedReplace', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, notSearching: 1 }), { key: 'queue.notSearching', n: 1 });
  assert.deepEqual(groupEndSaid({ ...none, notSearching: 3 }), { key: 'queue.notSearchingMany', n: 3 });
  // The order holds with two at once: a failure before what could not be checked, what could not be checked before
  // the pause, the pause before a search not started.
  assert.deepEqual(groupEndSaid({ ...none, failed: 1, unchecked: 2 }), { key: 'actionFailed.replace', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, failed: 1, unchecked: 2, blocklist: false }), { key: 'actionFailed.cancel', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, unchecked: 1, pausedNow: true }), { key: 'actionFailed.notChecked', n: 0 });
  assert.deepEqual(groupEndSaid({ ...none, pausedNow: true, notSearching: 2 }), { key: 'actionFailed.pausedReplace', n: 0 });
  for (const dict of [he, en]) words(dict, 'queue.notSearchingMany');
});

// --- A download held by "new only": its "Download now".

test('a held download\'s "Download now" is off while its request is on its way, like every other button', () => {
  const held = new Set(['abc']);
  assert.deepEqual(downloadNowButton('ABC', held, new Set()), { disabled: false });
  assert.deepEqual(downloadNowButton('ABC', held, new Set(['abc'])), { disabled: true });
  // Not held: no button at all.
  assert.equal(downloadNowButton('def', held, new Set()), null);
  assert.equal(downloadNowButton(null, held, new Set()), null);
});

// --- What a component decides, it takes from here: each decision one plain function.

test('a need is drawn amber and a note grey; the status word by its tone', () => {
  assert.equal(lineClass({ tone: 'need', key: 'x' }), 'text-amber-300');
  assert.equal(lineClass({ tone: 'note', key: 'x' }), 'text-muted');
  assert.equal(lineClass(null), 'text-muted');
  assert.equal(statusClass('amber'), 'text-amber-300');
  assert.equal(statusClass('red'), 'text-red-400');
  assert.equal(statusClass('sky'), 'text-sky-300');
  assert.equal(statusClass('plain'), '');
});

test('which question a tap asks: "cancel" its own, "another version" by who grabbed it', () => {
  assert.deepEqual(removeAsk({ grabbed: true }, false), { key: 'queue.confirmCancelTitle', yes: 'queue.cancel', no: 'common.keep' });
  assert.deepEqual(removeAsk({ grabbed: false }, false), { key: 'queue.confirmCancelTitle', yes: 'queue.cancel', no: 'common.keep' });
  assert.deepEqual(removeAsk({ grabbed: true }, true), replaceAsk(true));
  assert.deepEqual(removeAsk({ grabbed: false }, true), replaceAsk(false));
  assert.equal(removeAsk({ grabbed: true }, true).key, 'queue.replaceConfirmGrabbed');
  assert.equal(removeAsk({ grabbed: false }, true).key, 'queue.replaceConfirmOwn');
});

test('a card\'s cancel goes by its queue record, a whole-show pack\'s by its torrent', () => {
  assert.equal(cardButtons({ queueId: 4, position: null, searchable: false, hash: 'ab' }, { torrents: true }).via, 'queue');
  assert.equal(cardButtons({ queueId: -1, position: null, searchable: false, hash: 'ab' }, { torrents: true }).via, 'pack');
});

test('a show\'s group says how many are downloading now only when qBittorrent\'s list was read', () => {
  const items = [{ speed: 1e6 }, { speed: 0 }, { speed: null }, { speed: 2e5 }];
  assert.deepEqual(showGroupLine(items, true), { key: 'home.showGroup', n: 4, active: 2 });
  assert.deepEqual(showGroupLine(items, false), { key: 'home.showGroupCount', n: 4 });
  for (const dict of [he, en]) words(dict, 'home.showGroupCount');
});

test('after a move the list is read once more two seconds later when Core did not see the move, or did not say (a Core from before)', () => {
  // Core waited until qBittorrent's list showed the move: the read right after the answer shows it.
  assert.equal(moveReadAgainMs({ ok: true, seen: true }), null);
  // Not seen within Core's limit, or a Core from before that never waits: the list may still show the old place.
  assert.equal(moveReadAgainMs({ ok: true, seen: false }), 2000);
  assert.equal(moveReadAgainMs({ ok: true }), 2000);
  // A move that failed: read once, as before (its sentence was said).
  assert.equal(moveReadAgainMs(null), null);
});

// Nov 28: a season pack whose two parts the library keeps as one joined file read only "The download engine reports a
// problem". Now the card says nothing is missing, how many are joined, and what happens to the copy, until when.
process.env.TZ = 'Asia/Jerusalem';
const fill = (dict: Record<string, unknown>) => (key: string, o: Record<string, unknown> = {}) => words(dict, key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(o[k]));
// Saturday 28 November 2026, 07:30 in Israel.
const sat = new Date('2026-11-28T07:30:00+02:00');

test('a misnumbered pack and a missing episode are named on the card, each kept left to right', () => {
  const line = cardLine(item({ status: 'importBlocked', verdict: { need: 'packNumbering', episodes: [{ season: 7, number: 11, title: 'Broken Glass' }] } }), calm)!;
  assert.match(lineWords(line, fill(en), 'en', sat), /Not in the library from it: \u2068S07E11 · Broken Glass\u2069\. Keep the download/);
  const miss = cardLine(item({ status: 'importBlocked', verdict: { need: 'engineSays', episodes: [{ season: 1, number: 16, title: 'Last One' }] } }), calm)!;
  assert.equal(lineWords(miss, fill(en), 'en', sat), 'The download is finished, but not all of it got into the library. Missing: \u2068S01E16 · Last One\u2069. The engine\'s reason, in its own words, is below. What you can do: "Look for another version" replaces this download with another one; "Cancel download" only deletes it.');
});

test('a placement that ended short says how many files came in, names the ones that did not, left to right, and how to try again', () => {
  const v = { need: 'packNumbering' as const, tried: true as const, episodes: [{ season: 1, number: 12, title: 'Cold Harbor' }], placed: 12, of: 13, names: ['Made.Up.Voyage.S01E11.iNTERNAL.480p.WEB.x264-GRP.mkv'] };
  const line = cardLine(item({ status: 'importBlocked', verdict: v }), calm)!;
  assert.equal(line.tone, 'need');
  assert.deepEqual(line.names, v.names);
  assert.equal(lineWords(line, fill(en), 'en', sat), '12 of 13 files are in their own episodes. Not added (1): \u2066Made.Up.Voyage.S01E11.iNTERNAL.480p.WEB.x264-GRP.mkv\u2069. Tap "Put each file in its own episode" to try again. The download keeps its files.');
  assert.equal(lineWords(line, fill(he), 'he', sat), '12 מתוך 13 קבצים נמצאים בפרקים שלהם. לא נוספו (1): \u2066Made.Up.Voyage.S01E11.iNTERNAL.480p.WEB.x264-GRP.mkv\u2069. אפשר ללחוץ שוב על "שים כל קובץ בפרק שלו" כדי לנסות שוב. ההורדה שומרת על הקבצים שלה.');
  // The card puts the names between the sentence and what to do.
  assert.deepEqual(lineParts(line, fill(en), 'en', sat), { first: '12 of 13 files are in their own episodes. Not added (1):', then: 'Tap "Put each file in its own episode" to try again. The download keeps its files.' });
  // The button it names is the card's own, word for word, and it is offered.
  for (const dict of [he, en]) assert.ok(words(dict, 'verdict.packNumberingRetry').includes(`"${words(dict, 'place.button')}"`));
  assert.equal(placeOffered({ queueId: 5, hash: 'ab', adding: false, source: 'tv', verdict: v }), true);
  // The season's page says the same, and names the button that is there.
  for (const dict of [he, en]) assert.ok(fill(dict)('place.season.partlyRetry', { button: words(dict, 'place.season.check') }).includes(`"${words(dict, 'place.season.check')}"`));
  // A record from before the files were counted: the episodes, as it always said.
  assert.equal(cardLine(item({ status: 'importBlocked', verdict: { need: 'packNumbering', tried: true, episodes: v.episodes } }), calm)!.key, 'verdict.need.packNumberingTried');
});

test("CineHarbor's own failure is never said as the engine's refusal, and good news is never drawn as a failure", () => {
  // The OK's failure: no answer at all, a fault inside CineHarbor (500), or a refusal with its own words (null here).
  assert.equal(ownFailureKey(null), 'manualImport.notReached');
  assert.equal(ownFailureKey(500), 'manualImport.coreFailed');
  for (const status of [409, 422, 503]) assert.equal(ownFailureKey(status), null);
  assert.equal(words(en, 'manualImport.coreFailed'), 'Something went wrong inside CineHarbor, not in the engine, so nothing was added. Send a report from Settings.');
  assert.equal(words(he, 'manualImport.coreFailed'), 'משהו השתבש בתוך CineHarbor עצמו, לא במנוע, ולכן שום דבר לא נוסף. כדאי לשלוח דוח מההגדרות.');
  assert.equal(words(en, 'manualImport.refusedAll'), 'The engine refused the import, so nothing was added. Try again in a minute.');
  // Both sheets ask it before they read a refusal's code.
  for (const f of ['web/src/components/PlaceByTitle.tsx', 'web/src/components/AddToLibrary.tsx']) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /ownFailureKey\(err instanceof ApiError \? err\.status : null\) \?\? refusalKey/, f);
  // A toast is drawn red unless it is told it is no failure (components/Toast.tsx): each of these says so. "Sent. The
  // episodes are put in place within a few minutes…" was shown with the red border of a failure.
  const good: [string, string][] = [
    ['web/src/components/PlaceByTitle.tsx', 'place.sent'],
    ['web/src/components/PlaceByTitle.tsx', 'place.season.asideBack'],
    ['web/src/components/AddToLibrary.tsx', 'manualImport.sent'],
    ['web/src/components/QueueControls.tsx', 'queue.listOnlyDone'],
    ['web/src/components/QueueControls.tsx', 'queue.bringPackStarted'],
    ['web/src/components/ShowNumbering.tsx', 'numbering.started'],
    ['web/src/components/ShowNumbering.tsx', 'cards.hidden'],
  ];
  for (const [f, key] of good) {
    const call = fs.readFileSync(path.join(root, f), 'utf8').split('\n').find((l) => l.includes('showToast(') && l.includes(`'${key}'`));
    assert.ok(call, `${key} in ${f}`);
    assert.match(call, /\{ error: false \}\);/, `${key} in ${f}`);
  }
});
test('the sheet says what each sent file replaces, the next episode by name; and sends only the files Core said it would send', () => {
  const ep = { season: 7, number: 11 };
  assert.equal(replacesWords({ episode: ep, holds: [{ season: 7, number: 12, title: 'Bloodline' }] }, fill(en)), 'Replaces the file there, which holds the next episode (\u2068S07E12 · Bloodline\u2069).');
  assert.equal(replacesWords({ episode: ep, holds: [{ season: 7, number: 13, title: 'Last Light (1)' }, { season: 7, number: 14, title: 'Last Light (2)' }] }, fill(en)), 'Replaces the file there, which holds \u2068S07E13 · Last Light (1)\u2069, \u2068S07E14 · Last Light (2)\u2069.');
  assert.equal(replacesWords({ episode: ep, holds: [] }, fill(he)), 'ממלא מקום ריק.');
  assert.deepEqual(placePaths([{ path: 'a', state: 'send' }, { path: 'b', state: 'unsure' }, { path: 'c', state: 'inPlace' }, { path: 'd', state: 'kept' }]), ['a']);
});

test('"Bring them from the download" is offered on a kept pack whose named episodes are still out, and only there', async () => {
  const { packBringOffered } = await import('../../web/src/homecard.ts');
  const pack = { queueId: -1, hash: 'a'.repeat(40) };
  assert.equal(packBringOffered({ ...pack, verdict: { need: 'packUnchecked', left: 3, episodes: [] } }), true);
  assert.equal(packBringOffered({ ...pack, verdict: { need: 'packKept', left: 1, tried: true, episodes: [] } }), true);
  // Every named one in, being brought now, a pack kept before the count, a queue download, a pack with no torrent: no.
  assert.equal(packBringOffered({ ...pack, verdict: { need: 'packUnchecked', left: 0, unnamed: 2 } }), false);
  assert.equal(packBringOffered({ ...pack, verdict: { note: 'packBringing', count: 3 } }), false);
  assert.equal(packBringOffered({ ...pack, verdict: { need: 'packUnchecked' } }), false);
  assert.equal(packBringOffered({ queueId: 4, hash: pack.hash, verdict: { need: 'packUnchecked', left: 3 } }), false);
  assert.equal(packBringOffered({ queueId: -1, hash: null, verdict: { need: 'packUnchecked', left: 3 } }), false);
  for (const dict of [he, en]) for (const k of ['queue.bringPack', 'queue.bringPackStarted', 'queue.bringPackAlready']) words(dict, k);
});

test("a downloading episode a season's waiting OK waits for says so on its card, calmly, and never over what Core has to say", () => {
  assert.deepEqual(cardLine(item({ seasonWait: 3 }), calm), { tone: 'note', key: 'place.season.wait.home', values: { n: 3 } });
  assert.equal(cardLine(item({ seasonWait: 3, verdict: { note: 'noSources' } }), calm)?.key, 'verdict.note.noSources');
  assert.equal(cardLine(item(), calm), null);
});

test('a season found wrong again does not say "Done: its files are in their own episodes" above the warning', () => {
  const done = { phase: 'done' as const, files: 15, placed: 15, putBack: 0, held: 0 };
  // Put right once, then found wrong again (a pack imported over it): the old "Done" is not said above "sit in the wrong episodes".
  assert.equal(runLineShown(done, { flagged: true, onTheWay: false }), false);
  // Still right: the line stays.
  assert.equal(runLineShown(done, { flagged: false, onTheWay: false }), true);
  // A run that tells why the season is still wrong stays beside the warning: files that went back, files held, a put back.
  assert.equal(runLineShown({ ...done, putBack: 2 }, { flagged: true, onTheWay: false }), true);
  assert.equal(runLineShown({ ...done, held: 1 }, { flagged: true, onTheWay: false }), true);
  assert.equal(runLineShown({ ...done, phase: 'putBack' }, { flagged: true, onTheWay: false }), true);
  // A run under way is always said.
  assert.equal(runLineShown({ ...done, phase: 'moving' }, { flagged: true, onTheWay: true }), true);
  // A run that only brought episodes from a download has its own lines, not this one.
  assert.equal(runLineShown({ ...done, files: 0, bring: [{ name: 'x', end: 'placed' }] }, { flagged: false, onTheWay: false }), false);
});

// Dec 9: "Needs your decision. The download engine reports a problem with this download." explained nothing, and offered
// "Cancel download" on a private site's pack that had seeded only part of its hours.

test('a pack told by its own count says that it counts the season differently, and offers only "Put each file in its own episode" while it owes its sharing', () => {
  const v = { need: 'packNumbering' as const, counted: true as const, owes: true as const };
  const line = cardLine(item({ status: 'importBlocked', progress: 1, verdict: v }), calm)!;
  assert.deepEqual(line, { tone: 'need', key: 'verdict.need.packNumberingCounted' });
  assert.match(lineWords(line, fill(en), 'en', sat), /^This download counts the episodes of the season differently from the library: a two-part episode is one file in it/);
  assert.match(lineWords(line, fill(he), 'he', sat), /^ההורדה הזו סופרת את פרקי העונה אחרת מהספרייה/);
  assert.equal(placeOffered({ verdict: v, queueId: 5, hash: 'h' }), true);
  // Neither Cancel nor another version, and no "Remove from the list" either: the placement is its way out.
  assert.deepEqual(cardButtons({ queueId: 5, position: null, searchable: true, hash: 'h', verdict: v }, { torrents: true }), { moves: false, cancel: false, replace: false, list: false, via: 'queue' });
  assert.deepEqual(statusWord(item({ status: 'importBlocked', progress: 1, verdict: v }), { held: false, downloadsPaused: false }), { key: 'status.importBlocked', tone: 'amber' });
});

test('a pack\'s card says which seasons it holds, so two packs of one show are told apart; seasons not known: the words as before', () => {
  const t = (dict: Record<string, unknown>) => (key: string, o: Record<string, unknown> = {}) => words(dict, key).replace(/\{\{(\w+)\}\}/g, (_, k) => String(o[k]));
  const e = t(en);
  const h = t(he);
  // Dec 10: seasons 2 and 3 of one show, each "only what is missing", both read "Whole-show pack · Only what is missing".
  assert.equal(packWords({ seriesPack: 'missing', packSeasons: [2] }, e), 'Season 2 pack · Only what is missing');
  assert.equal(packWords({ seriesPack: 'missing', packSeasons: [3] }, e), 'Season 3 pack · Only what is missing');
  assert.equal(packWords({ seriesPack: 'missing', packSeasons: [2] }, h), 'חבילת עונה 2 · רק מה שחסר');
  assert.equal(packWords({ seriesPack: 'all', packSeasons: [2] }, e), 'Season 2 pack · All episodes');
  assert.equal(packWords({ seriesPack: 'season:2', packSeasons: [2] }, e), 'Season 2 pack', 'the season taken is the pack itself: said once');
  assert.equal(packWords({ seriesPack: 'missing', packSeasons: [1, 2, 3] }, e), 'Pack of seasons 1–3 · Only what is missing');
  assert.equal(packWords({ seriesPack: 'season:2', packSeasons: [1, 2, 3] }, e), 'Pack of seasons 1–3 · Only season 2');
  assert.equal(packWords({ seriesPack: 'season:2', packSeasons: [1, 2, 3] }, h), 'חבילת עונות 1 עד 3 · רק עונה 2');
  // A whole-show pack, or one whose seasons could not be told: today's words.
  assert.equal(packWords({ seriesPack: 'missing' }, e), 'Whole-show pack · Only what is missing');
  assert.equal(packWords({ seriesPack: 'all' }, e), 'Whole-show pack · Whole pack');
  assert.equal(packWords({ seriesPack: 'season:4' }, e), 'Whole-show pack · Season 4');
  // The season comes first, where a line cut at the side of a phone still shows it.
  for (const dict of [he, en]) for (const k of ['cardSeason', 'cardSeasons']) assert.match(words(dict, `seriesPacks.${k}`), /^(\S+ ){1,3}\{\{(n|from)\}\}/);
  // A Hebrew line never begins with an English word.
  for (const k of ['cardSeason', 'cardSeasons', 'cardAll', 'cardOnly']) assert.doesNotMatch(words(he, `seriesPacks.${k}`), /^[A-Za-z]/);
});
