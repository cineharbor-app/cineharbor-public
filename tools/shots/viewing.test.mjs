// The decisions behind the viewing-mode screens (web/src/viewing.ts): which line Home shows, what the Settings
// card says, and how an answer from Core is read. The web has no test runner of its own; these are plain
// functions with no React and no page, so they are tested here, next to the screenshots that show them.
// (Node 22.18 or later reads the TypeScript file as it is, as steps.mjs does with the i18n files.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readViewingAnswer, waitingIdsOf, homeLine, rowSlowOnly, statusLines, copyCapShown, doneKey, waitReason, waitingKey, waitingTitleKey, waitingTitles, doneBad, shownWaiting, lastDoneAt, canStartAnyway, asksBeforeAnyway, rowReason, shouldMarkSeen } from '../../web/src/viewing.ts';

const NOW = Date.parse('2026-11-10T20:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const calm = { enabled: true, up: 512000, down: 2097152, state: 'nobody', since: null, seenAt: null, slowed: false, upInForce: null, downInForce: null, restoring: false, waiting: [], done: [] };
const watching = { ...calm, state: 'watching', since: ago(40), seenAt: ago(0), slowed: true, upInForce: 512000, downInForce: 2097152 };
const v = (o) => readViewingAnswer({ ...calm, ...o });
const home = (o, extra = {}) => homeLine(v(o), { downloadsPaused: false, quietIdle: true, now: NOW, ...extra });

test('an answer with fields or values the page does not know is read as if they were absent', () => {
  const r = readViewingAnswer({
    enabled: 'yes', up: 'fast', state: 'dreaming', slowed: 1, extra: { x: 1 },
    waiting: [{ id: '1', job: 'organize', at: ago(5) }, { id: '2', job: 'paint', at: ago(5) }, { job: 'move' }, 'junk'],
    done: [{ id: '3', job: 'move', at: ago(5), outcome: 'failed', error: 'not_enough_space' }, { id: '4', job: 'move', at: ago(5), outcome: 'exploded' }],
  });
  assert.equal(r.enabled, true);
  assert.equal(r.up, null);
  assert.equal(r.state, 'nobody');
  assert.equal(r.slowed, false);
  assert.deepEqual(r.waiting.map((w) => w.id), ['1']);
  assert.deepEqual(r.done.map((d) => d.id), ['3']);
  // An answer that is not an object at all (an old Core's 404 page, a tunnel's text) gives nothing to show.
  assert.equal(readViewingAnswer('Not Found'), null);
  assert.equal(readViewingAnswer(null), null);
});

test('a waiting entry keeps what a page needs to find its own again: the kind, the items and the disk of a move', () => {
  const r = readViewingAnswer({ ...calm, waiting: [{ id: '7', job: 'move', at: ago(3), kind: 'tv', n: 2, to: 'fast-ssd', ids: [11, 12] }, { id: '8', job: 'move', at: ago(2), kind: 'film', ids: ['x'] }] });
  assert.deepEqual(r.waiting[0], { id: '7', job: 'move', at: ago(3), kind: 'tv', n: 2, to: 'fast-ssd', ids: [11, 12] });
  assert.deepEqual(r.waiting[1], { id: '8', job: 'move', at: ago(2) });
});

test('the waiting ids are read from each of the four answers, and an answer without one has none', () => {
  assert.deepEqual(waitingIdsOf({ ok: true, waiting: { id: 'a' } }), ['a']);
  assert.deepEqual(waitingIdsOf({ ok: true, jobs: [], waiting: [{ id: 'b' }, { id: 'c' }] }), ['b', 'c']);
  assert.deepEqual(waitingIdsOf({ waiting: { id: 'd' } }), ['d']);
  assert.deepEqual(waitingIdsOf([{ id: 'job-1' }]), []);
  assert.deepEqual(waitingIdsOf({ ok: true }), []);
  assert.deepEqual(waitingIdsOf({ results: [] }), []);
  assert.deepEqual(waitingIdsOf(null), []);
  assert.deepEqual(waitingIdsOf({ waiting: { id: 5 } }), []);
});

test('Home says downloads are slowed while someone watches, and seeding when the owner paused the downloads', () => {
  assert.equal(home(watching).first, 'viewing.home.slowed');
  assert.equal(home(watching, { downloadsPaused: true }).first, 'viewing.home.seedingSlowed');
  // Downloads set to "don't slow": only seeding is slowed, so Home does not say downloads are.
  assert.equal(home({ ...watching, downInForce: 0 }).first, 'viewing.home.seedingSlowed');
  assert.equal(home({ ...watching, state: 'unknown' }).first, 'viewing.home.slowed');
  assert.equal(home({ ...watching, slowed: false, upInForce: null, downInForce: null }).first, 'viewing.home.on');
  assert.equal(home(watching).amber, false);
});

test('Home shows nothing while nobody watches and nothing waits, and nothing while Stop everything speaks', () => {
  assert.equal(home(calm), null);
  assert.equal(home({ ...calm, state: 'off', enabled: false }), null);
  assert.equal(home(watching, { quietIdle: false }), null);
  assert.equal(homeLine(null, { downloadsPaused: false, quietIdle: true, now: NOW }), null);
});

test('Home says downloads are still slowed only ten minutes after the viewing, in amber', () => {
  assert.equal(home({ ...calm, state: 'restoring', restoring: true, seenAt: ago(3) }), null);
  const late = home({ ...calm, state: 'restoring', restoring: true, seenAt: ago(11) });
  assert.equal(late.first, 'viewing.home.stillSlow');
  assert.equal(late.amber, true);
});

test('Home counts the jobs that wait, also when nobody watches any more', () => {
  const one = home({ ...watching, waiting: [{ id: '1', job: 'organize', at: ago(5) }] });
  assert.deepEqual(one.waiting, { key: 'viewing.home.waitingOne', n: 1 });
  const two = home({ ...calm, waiting: [{ id: '1', job: 'organize', at: ago(5) }, { id: '2', job: 'cleanup', at: ago(4) }] });
  assert.equal(two.first, null);
  assert.deepEqual(two.waiting, { key: 'viewing.home.waitingMany', n: 2 });
});

test('Home says in amber that a waiting job did not start, for a day', () => {
  const failed = (outcome, min) => home({ ...calm, done: [{ id: '1', job: 'move', at: ago(min), outcome, error: 'not_enough_space' }] });
  assert.equal(failed('failed', 30).failed, true);
  assert.equal(failed('failed', 30).amber, true);
  assert.equal(failed('expired', 30).failed, true);
  assert.equal(failed('interrupted', 30).failed, true);
  assert.equal(failed('failed', 25 * 60), null);
  assert.equal(failed('started', 30), null);
  assert.equal(failed('cancelled', 30), null);
});

test('a download that looks stalled but has sources is only slow while downloads are slowed', () => {
  assert.equal(rowSlowOnly(v(watching), true, 3), true);
  assert.equal(rowSlowOnly(v(watching), true, 0), false);
  assert.equal(rowSlowOnly(v(watching), true, null), false);
  assert.equal(rowSlowOnly(v(watching), false, 3), false);
  assert.equal(rowSlowOnly(v({ ...watching, slowed: false }), true, 3), false);
  assert.equal(rowSlowOnly(null, true, 3), false);
});

test('the Settings card says what the mode is doing now, with the speeds in force', () => {
  assert.deepEqual(statusLines(v({ ...calm, state: 'off', enabled: false }), NOW), [{ key: 'viewing.statusOff' }]);
  assert.deepEqual(statusLines(v(calm), NOW), [{ key: 'viewing.statusNobody' }]);
  assert.deepEqual(statusLines(v(watching), NOW), [
    { key: 'viewing.statusWatching', since: watching.since },
    { key: 'viewing.statusSlowed', up: 512000, down: 2097152 },
  ]);
  assert.deepEqual(statusLines(v({ ...watching, downInForce: 0 }), NOW)[1], { key: 'viewing.statusSlowedUp', up: 512000 });
  assert.deepEqual(statusLines(v({ ...watching, upInForce: 0 }), NOW)[1], { key: 'viewing.statusSlowedDown', down: 2097152 });
  assert.deepEqual(statusLines(v({ ...watching, state: 'unknown' }), NOW)[0], { key: 'viewing.statusUnknown' });
  assert.deepEqual(statusLines(v({ ...watching, slowed: false, upInForce: null, downInForce: null }), NOW), [{ key: 'viewing.statusWatching', since: watching.since }]);
  assert.deepEqual(statusLines(v({ ...calm, state: 'restoring', restoring: true, seenAt: ago(2) }), NOW), [{ key: 'viewing.statusNobody' }]);
  assert.deepEqual(statusLines(v({ ...calm, state: 'restoring', restoring: true, seenAt: ago(20) }), NOW), [{ key: 'viewing.statusStillSlow', amber: true }]);
});

test('the note on the copy\'s cap shows only while the library is copied and the cap is below the chosen speed', () => {
  const during = v({ ...watching, up: 1048576, upInForce: 512000 });
  assert.equal(copyCapShown(during, true), true);
  assert.equal(copyCapShown(during, false), false);
  assert.equal(copyCapShown(v({ ...watching, up: 0, upInForce: 512000 }), true), true);
  assert.equal(copyCapShown(v(watching), true), false);
  assert.equal(copyCapShown(v(calm), true), false);
});

test('each last result has its own sentence, and an Organize list that changed says what to do', () => {
  const d = (o) => ({ id: '1', job: 'organize', at: ago(5), ...o });
  assert.equal(doneKey(d({ outcome: 'started' })), 'viewing.done.started');
  assert.equal(doneKey(d({ job: 'cleanup', outcome: 'started', summary: { ok: 2, failed: 1 } })), 'viewing.done.cleanup');
  assert.equal(doneKey(d({ outcome: 'failed', error: 'changed' })), 'viewing.done.changed');
  assert.equal(doneKey(d({ outcome: 'failed', error: 'busy' })), 'viewing.done.failed');
  assert.equal(doneKey(d({ outcome: 'expired' })), 'viewing.done.expired');
  assert.equal(doneKey(d({ outcome: 'interrupted' })), 'viewing.done.interrupted');
  assert.equal(doneKey(d({ outcome: 'cancelled' })), 'viewing.done.cancelled');
  // Still starting: nothing to say yet (Core sends it as "interrupted" once it is older than ten minutes).
  assert.equal(doneKey(d({ outcome: 'starting' })), null);
});

test('a job started with "Start now anyway" during the film is not said to have started after the viewing', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  // Core writes the same "started" or "failed" for a start the owner forced during the viewing as for one after it.
  for (const s of [en.viewing.done.started, en.viewing.done.failed, en.viewing.home.afterFailed]) assert.doesNotMatch(s, /after the viewing|viewing to end/);
  for (const s of [he.viewing.done.started, he.viewing.done.failed, he.viewing.home.afterFailed]) assert.doesNotMatch(s, /אחרי הצפייה|לסוף הצפייה/);
});

test('switched off while the speeds are still slowed, the card says Off, never On, and only the slowed speeds after ten minutes', () => {
  const off = { ...calm, enabled: false, state: 'off', restoring: true };
  assert.deepEqual(statusLines(v({ ...off, seenAt: ago(2) }), NOW), [{ key: 'viewing.statusOff' }]);
  // "The viewing has ended" is not known here: only the switch changed.
  assert.deepEqual(statusLines(v({ ...off, seenAt: ago(20) }), NOW), [{ key: 'viewing.statusOff' }, { key: 'viewing.statusStillSlowOff', amber: true }]);
  // An answer of a Core that still says 'restoring', or 'watching' in the answer to the tap itself: the switch wins.
  assert.deepEqual(statusLines(v({ ...off, state: 'restoring', seenAt: ago(2) }), NOW), [{ key: 'viewing.statusOff' }]);
  assert.deepEqual(statusLines(v({ ...watching, enabled: false }), NOW), [{ key: 'viewing.statusOff' }]);
  // Just switched on (the card trusts its own switch until Core answers): not "Off" next to a ticked switch.
  assert.deepEqual(statusLines(v({ ...calm, state: 'off', enabled: true }), NOW), [{ key: 'viewing.statusNobody' }]);
  // Home: the same "still slowed" from the flag, in the words that do not say the viewing has ended.
  const h = home({ ...off, seenAt: ago(20) });
  assert.equal(h.first, 'viewing.home.stillSlowOff');
  assert.equal(h.amber, true);
  assert.equal(home({ ...off, seenAt: ago(3) }), null);
});

test('a job still waiting after the viewing has ended is not described as waiting for someone watching', () => {
  const one = [{ id: '1', job: 'move', at: ago(30), kind: 'movie', n: 1, to: 'main', ids: [7] }];
  // Why the list starts nothing now, as Core says it (the runner's own answer).
  assert.equal(v({ waitingFor: null }).waitingFor, null);
  assert.equal(v({ waitingFor: 'stop_everything' }).waitingFor, 'stop_everything');
  assert.equal('waitingFor' in v({}), false);
  assert.equal('waitingFor' in v({ waitingFor: 'gap' }), false);
  // While somebody watches (or it is not known), today's words.
  assert.equal(waitReason(v({ ...watching, waitingFor: 'viewing', waiting: one })), 'viewing');
  assert.equal(waitReason(v({ ...calm, waitingFor: 'viewing', waiting: one })), 'viewing');
  // After the viewing: what is really in the way, or nothing (it starts within minutes).
  assert.equal(waitReason(v({ ...calm, waitingFor: 'stop_everything', waiting: one })), 'stop_everything');
  assert.equal(waitReason(v({ ...calm, waitingFor: 'switch', waiting: one })), 'switch');
  assert.equal(waitReason(v({ ...calm, waitingFor: 'disconnected', waiting: one })), 'disconnected');
  assert.equal(waitReason(v({ ...calm, waitingFor: null, waiting: one })), 'soon');
  assert.equal(waitReason(v({ ...calm, state: 'restoring', restoring: true, waitingFor: null, waiting: one })), 'soon');
  assert.equal(waitReason(v({ ...calm, enabled: false, state: 'off', waitingFor: null, waiting: one })), 'soon');
  // A Core that does not send it yet: as before.
  assert.equal(waitReason(v({ ...calm, waiting: one })), 'viewing');
  assert.equal(waitReason(null), 'viewing');
  // The words: each page's own while somebody watches, the shared ones after; the same for the card's title.
  assert.equal(waitingKey('viewing', 'disks.moveWaitsViewing'), 'disks.moveWaitsViewing');
  assert.equal(waitingKey('stop_everything', 'disks.moveWaitsViewing'), 'viewing.waitAfter.stop_everything');
  assert.equal(waitingKey('soon', 'organize.viewingWaiting'), 'viewing.waitAfter.soon');
  assert.equal(waitingTitleKey('viewing'), 'viewing.waitingTitle');
  assert.equal(waitingTitleKey('disconnected'), 'viewing.waitingTitleAfter.disconnected');
  // Home: "start by themselves when the viewing is over" only while it is.
  assert.deepEqual(home({ ...calm, waitingFor: null, waiting: one }).waiting, { key: 'viewing.home.waitingOneAfter', n: 1 });
  assert.deepEqual(home({ ...calm, waitingFor: 'switch', waiting: [...one, { id: '2', job: 'organize', at: ago(9) }] }).waiting, { key: 'viewing.home.waitingManyAfter', n: 2 });
  assert.deepEqual(home({ ...watching, waitingFor: 'viewing', waiting: one }).waiting, { key: 'viewing.home.waitingOne', n: 1 });
});

test('every waiting sentence exists in both languages', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  for (const r of ['stop_everything', 'switch', 'disconnected', 'move', 'soon']) {
    for (const lang of [en, he]) {
      assert.ok(lang.viewing.waitAfter[r], r);
      assert.ok(lang.viewing.waitingTitleAfter[r], r);
    }
  }
  for (const lang of [en, he]) assert.ok(lang.viewing.job.cannotNow);
});

test('a cleanup that waits for a move between disks is said so, and only "Don\'t start it" is offered for it', () => {
  const c = [{ id: '1', job: 'cleanup', at: ago(30), n: 2, items: [{ kind: 'movie', id: 1 }, { kind: 'tv', id: 2 }] }];
  assert.equal(v({ waitingFor: 'move', waiting: c }).waitingFor, 'move');
  assert.equal(waitReason(v({ ...calm, waitingFor: 'move', waiting: c })), 'move');
  assert.equal(waitingKey('move', 'cleanup.viewingWaiting'), 'viewing.waitAfter.move');
  assert.equal(waitingTitleKey('move'), 'viewing.waitingTitleAfter.move');
  // While somebody watches, the viewing is said first (Core says so too).
  assert.equal(waitReason(v({ ...watching, waitingFor: 'viewing', waiting: c })), 'viewing');
});

test('"Start now anyway" is offered only when the viewing or nothing holds the job, and asks first only while somebody watches', () => {
  assert.equal(canStartAnyway('viewing'), true);
  assert.equal(canStartAnyway('soon'), true);
  for (const r of ['stop_everything', 'switch', 'disconnected', 'move']) assert.equal(canStartAnyway(r), false, r);
  assert.equal(asksBeforeAnyway('viewing'), true);
  // After the viewing nobody watches: "Someone is watching now … start anyway?" would not be true.
  for (const r of ['soon', 'stop_everything', 'switch', 'disconnected', 'move']) assert.equal(asksBeforeAnyway(r), false, r);
});

test('a cleanup waiting for the viewing names its titles, so the Disk space card can show them as waiting and not offer them again', () => {
  const r = v({
    ...watching,
    waiting: [
      { id: '9', job: 'cleanup', at: ago(4), n: 3, items: [{ kind: 'movie', id: 12 }, { kind: 'tv', id: 40 }, { kind: 'film', id: 5 }, { kind: 'movie', id: '7' }] },
      { id: '7', job: 'move', at: ago(3), kind: 'movie', n: 1, to: 'main', ids: [12] },
      { id: '8', job: 'cleanup', at: ago(2), n: 1 },
    ],
  });
  // Only what the page can use: a kind it knows and a number.
  assert.deepEqual(r.waiting[0], { id: '9', job: 'cleanup', at: ago(4), n: 3, items: [{ kind: 'movie', id: 12 }, { kind: 'tv', id: 40 }] });
  assert.equal('items' in r.waiting[2], false);
  // A move of the same movie is not a cleanup: only the cleanup's own titles are marked.
  assert.deepEqual([...waitingTitles(r.waiting)].sort(), ['movie:12', 'tv:40']);
  assert.deepEqual([...waitingTitles([])], []);
});

test('a waiting cleanup that could not move every title is amber, counts on Home, and keeps why', () => {
  const part = { id: '1', job: 'cleanup', at: ago(30), outcome: 'started', summary: { ok: 1, failed: 1 }, errors: ['disk_not_connected', 7, 'EBUSY: resource busy'] };
  const r = v({ done: [part] });
  assert.deepEqual(r.done[0].errors, ['disk_not_connected', 'EBUSY: resource busy']);
  assert.equal(doneBad(r.done[0]), true);
  assert.equal(home({ done: [part] }).failed, true);
  assert.equal(home({ done: [part] }).amber, true);
  // Every title moved: grey, and Home says nothing.
  const all = { ...part, summary: { ok: 2, failed: 0 }, errors: undefined };
  assert.equal(doneBad(v({ done: [all] }).done[0]), false);
  assert.equal(home({ done: [all] }), null);
  // At most five reasons are kept, whatever Core sends.
  assert.equal(v({ done: [{ ...part, errors: ['a', 'b', 'c', 'd', 'e', 'f'] }] }).done[0].errors.length, 5);
});

test('a held tap shows its own entry until an answer fetched after the tap says otherwise, also when that answer is cut', () => {
  const organize = (w) => w.job === 'organize';
  const before = [{ id: '3', job: 'move', at: ago(9), kind: 'tv', n: 1, to: 'main', ids: [40] }];
  // The tap was answered with id 5; the list on the page is the one fetched before the tap (or the next one was cut).
  assert.deepEqual(shownWaiting(before, organize, ['5'], true).map((w) => w.id), ['5']);
  // Before any answer at all: the tap's ids.
  assert.deepEqual(shownWaiting(null, organize, ['5'], true).map((w) => w.id), ['5']);
  // An answer fetched after the tap: Core's list decides (5 has already started, or was cancelled elsewhere).
  assert.deepEqual(shownWaiting(before, organize, ['5'], false), []);
  const after = [...before, { id: '5', job: 'organize', at: ago(0) }];
  assert.deepEqual(shownWaiting(after, organize, ['5'], false).map((w) => w.id), ['5']);
  // Not shown twice when the list already has it.
  assert.deepEqual(shownWaiting(after, organize, ['5'], true).map((w) => w.id), ['5']);
});

test('Home\'s did-not-start line goes once the owner has seen it in Settings, and after a day at most', () => {
  const failed = { id: '1', job: 'move', at: ago(30), outcome: 'failed', error: 'not_enough_space' };
  // The card in Settings showed it: Home says no more about it.
  const seen = lastDoneAt(v({ done: [failed, { id: '2', job: 'organize', at: ago(90), outcome: 'started' }] }));
  assert.equal(seen, Date.parse(ago(30)));
  assert.equal(home({ done: [failed] }, { seen }), null);
  // Seen before this failure, or never: said.
  assert.equal(home({ done: [failed] }, { seen: Date.parse(ago(60)) }).failed, true);
  assert.equal(home({ done: [failed] }, { seen: null }).failed, true);
  // A newer failure after the card was seen is said again; the seen one stays quiet.
  const newer = { id: '3', job: 'cleanup', at: ago(5), outcome: 'expired' };
  assert.equal(home({ done: [failed, newer] }, { seen }).failed, true);
  // Never more than a day, seen or not.
  assert.equal(home({ done: [{ ...failed, at: ago(25 * 60) }] }, { seen: null }), null);
  assert.equal(lastDoneAt(v({})), null);
});

test('the screens trust what Core says holds the list: somebody watching after six hours of viewing mode is "within minutes", and during Stop everything it is Stop everything', () => {
  const one = [{ id: '1', job: 'move', at: ago(30), kind: 'movie', n: 1, to: 'main', ids: [7] }];
  // After six hours Core no longer holds jobs (waitingFor null) while the viewing goes on: they start within minutes.
  for (const state of ['watching', 'unknown']) {
    const r = waitReason(v({ ...watching, state, waitingFor: null, waiting: one }));
    assert.equal(r, 'soon', state);
    assert.equal(canStartAnyway(r), true);
    assert.equal(asksBeforeAnyway(r), false);
    assert.deepEqual(home({ ...watching, state, waitingFor: null, waiting: one }).waiting, { key: 'viewing.home.waitingOneAfter', n: 1 });
  }
  // Stop everything begun during a film: Core names it first, and "Start now anyway" is not offered.
  const r = waitReason(v({ ...watching, waitingFor: 'stop_everything', waiting: one }));
  assert.equal(r, 'stop_everything');
  assert.equal(canStartAnyway(r), false);
  // Held for the viewing, or a Core that does not send the field: the viewing.
  assert.equal(waitReason(v({ ...watching, waitingFor: 'viewing', waiting: one })), 'viewing');
  assert.equal(waitReason(v({ ...watching, waiting: one })), 'viewing');
});

test('each waiting line says what really holds it: a cleanup that waits for a move says the move, the other lines the list\'s reason', () => {
  const c = { id: '1', job: 'cleanup', at: ago(30), n: 1, items: [{ kind: 'movie', id: 1 }], waitsFor: 'move' };
  const o = { id: '2', job: 'organize', at: ago(20) };
  const r = v({ ...calm, waitingFor: null, waiting: [c, o] });
  // The reader keeps the field, and only that value.
  assert.equal(r.waiting[0].waitsFor, 'move');
  assert.equal('waitsFor' in r.waiting[1], false);
  assert.equal('waitsFor' in v({ waiting: [{ ...c, waitsFor: 'viewing' }] }).waiting[0], false);
  assert.equal('waitsFor' in v({ waiting: [{ ...c, waitsFor: 'gap' }] }).waiting[0], false);
  // The cleanup: the move, with only "Don't start it"; the Organize next to it: within minutes, both buttons.
  assert.equal(rowReason(waitReason(r), r.waiting[0]), 'move');
  assert.equal(canStartAnyway(rowReason(waitReason(r), r.waiting[0])), false);
  assert.equal(rowReason(waitReason(r), r.waiting[1]), 'soon');
  assert.equal(canStartAnyway(rowReason(waitReason(r), r.waiting[1])), true);
  assert.equal(waitingKey(rowReason(waitReason(r), r.waiting[0]), 'cleanup.viewingWaiting'), 'viewing.waitAfter.move');
  // Whatever holds the list, the cleanup's line says the move (Core refuses "anyway" for it with 'move').
  for (const why of ['viewing', 'stop_everything', 'switch', 'disconnected']) assert.equal(rowReason(why, c), 'move', why);
  for (const why of ['viewing', 'stop_everything', 'soon', 'move']) assert.equal(rowReason(why, o), why, why);
});

test('a job that was still starting when the Settings card was opened, and turns out cut off by a restart, still gets Home\'s amber line', () => {
  // The card at 22:32 shows nothing for a job "starting" since 22:30 (Core turns it into "interrupted" after ten
  // minutes, with the same time): "seen" is not moved by it.
  const starting = { id: '1', job: 'cleanup', at: ago(12), outcome: 'starting' };
  const before = { id: '2', job: 'organize', at: ago(60), outcome: 'started' };
  const seen = lastDoneAt(v({ done: [before, starting] }));
  assert.equal(seen, Date.parse(ago(60)));
  assert.equal(lastDoneAt(v({ done: [starting] })), null);
  assert.equal(home({ done: [before, { ...starting, outcome: 'interrupted' }] }, { seen }).failed, true);
  // Once the card has shown it as interrupted, Home is quiet about it.
  const shown = lastDoneAt(v({ done: [before, { ...starting, outcome: 'interrupted' }] }));
  assert.equal(home({ done: [before, { ...starting, outcome: 'interrupted' }] }, { seen: shown }), null);
});

test('Home\'s amber line is marked seen by the first answer after the Settings card opens, and later only while the card is on the screen', () => {
  // Opening Settings after the failure is seeing it (as decided), wherever the page is scrolled.
  for (const visible of [true, false]) for (const inView of [true, false, null]) assert.equal(shouldMarkSeen({ first: true, visible, inView }), true);
  // A later answer: only with the page in front of the owner and the card's own box in view.
  assert.equal(shouldMarkSeen({ first: false, visible: true, inView: true }), true);
  assert.equal(shouldMarkSeen({ first: false, visible: true, inView: false }), false, 'scrolled away');
  assert.equal(shouldMarkSeen({ first: false, visible: false, inView: true }), false, 'a background tab or the app in the background');
  // A browser that cannot tell whether the card is in view: as before, from the page being visible.
  assert.equal(shouldMarkSeen({ first: false, visible: true, inView: null }), true);
  assert.equal(shouldMarkSeen({ first: false, visible: false, inView: null }), false);
});

test('a move held behind a cleanup from the list says it waits for that cleanup, and only "Don\'t start it" is offered for it', async () => {
  const m = { id: '3', job: 'move', at: ago(20), kind: 'tv', n: 1, to: 'fast', ids: [4], waitsFor: 'cleanup' };
  const o = { id: '4', job: 'organize', at: ago(10) };
  const r = v({ ...calm, waitingFor: null, waiting: [m, o] });
  // The reader keeps both values Core sends on a line.
  assert.equal(r.waiting[0].waitsFor, 'cleanup');
  assert.equal(v({ waiting: [{ ...m, waitsFor: 'move' }] }).waiting[0].waitsFor, 'move');
  // The list's own reason does not name it (a list of moves held by a cleanup stays null): only the row does.
  assert.equal(waitReason(r), 'soon');
  for (const why of ['viewing', 'stop_everything', 'switch', 'disconnected', 'soon']) assert.equal(rowReason(why, m), 'cleanup', why);
  assert.equal(rowReason(waitReason(r), r.waiting[1]), 'soon');
  // Core refuses "anyway" for it with 'cleanup': the button is not offered, and nothing is asked.
  assert.equal(canStartAnyway('cleanup'), false);
  assert.equal(asksBeforeAnyway('cleanup'), false);
  assert.equal(waitingKey('cleanup', 'disks.moveWaitsViewing'), 'viewing.waitAfter.cleanup');
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  assert.equal(en.viewing.waitAfter.cleanup, 'Waiting: it starts by itself after the move to the Trash ends.');
  assert.equal(he.viewing.waitAfter.cleanup, 'ממתין: יתחיל לבד אחרי שההעברה לפח תסתיים.');
});

test('Home says jobs start "when the viewing is over" only when the viewing is what holds them: lines that each wait for another job are "waiting and start by themselves"', () => {
  const c = { id: '1', job: 'cleanup', at: ago(30), n: 1, items: [{ kind: 'movie', id: 1 }], waitsFor: 'move' };
  const m = { id: '2', job: 'move', at: ago(20), kind: 'tv', n: 1, to: 'fast', ids: [4], waitsFor: 'cleanup' };
  const o = { id: '3', job: 'organize', at: ago(10) };
  // Somebody watches and Core holds the list for the viewing, but each line waits for another job (hours perhaps).
  assert.deepEqual(home({ ...watching, waitingFor: 'viewing', waiting: [c] }).waiting, { key: 'viewing.home.waitingOneAfter', n: 1 });
  assert.deepEqual(home({ ...watching, waitingFor: 'viewing', waiting: [c, m] }).waiting, { key: 'viewing.home.waitingManyAfter', n: 2 });
  // One line that the viewing holds is enough for the viewing's words.
  assert.deepEqual(home({ ...watching, waitingFor: 'viewing', waiting: [c, o] }).waiting, { key: 'viewing.home.waitingMany', n: 2 });
  // An older Core (no waitingFor, no waitsFor): as before.
  assert.deepEqual(home({ ...watching, waiting: [o] }).waiting, { key: 'viewing.home.waitingOne', n: 1 });
});

test('Home says "heavy jobs wait until the viewing ends" only while the viewing really holds them', () => {
  const calmWatch = { ...watching, slowed: false, upInForce: null, downInForce: null };
  assert.equal(home({ ...calmWatch, waitingFor: 'viewing' }).first, 'viewing.home.on');
  // An older Core, without the field: as before.
  assert.equal(home(calmWatch).first, 'viewing.home.on');
  // After six hours of one viewing Core holds nothing (waitingFor null): the line is left out.
  assert.equal(home({ ...calmWatch, waitingFor: null }), null);
  const one = [{ id: '1', job: 'organize', at: ago(5) }];
  const h = home({ ...calmWatch, state: 'unknown', waitingFor: null, waiting: one });
  assert.equal(h.first, null);
  assert.deepEqual(h.waiting, { key: 'viewing.home.waitingOneAfter', n: 1 });
  // Slowed is still said: that is true whatever holds the jobs.
  assert.equal(home({ ...watching, waitingFor: null }).first, 'viewing.home.slowed');
});
