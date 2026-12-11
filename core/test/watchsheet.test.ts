import { test } from 'node:test';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import { clock, coreSkew, endKey, noteCoreClock, orderPlaces, tapOrder, undoEndKeys, watchLabel } from '../../web/src/watch.ts';

// The one watch button and its sheet (web/src/watch.ts, used by web/src/components/WatchButton.tsx). docs 12.x.

type Words = Record<string, unknown>;
const word = (all: Words, key: string) => key.split('.').reduce<unknown>((o, k) => (o as Words | undefined)?.[k], all);

test('the watch button says "Watch", "Continue from 41:15" where Plex has a position, and "Playing now on <TV>" for a title that plays, in both languages', () => {
  assert.deepEqual(watchLabel({}), { key: 'watch.watch' });
  assert.deepEqual(watchLabel({ offsetMs: 41 * 60_000 + 15_000 }), { key: 'watch.continueFrom', vars: { at: '41:15' } });
  assert.deepEqual(watchLabel({ offsetMs: 41 * 60_000, playingOn: 'Made-Up Den TV' }), { key: 'watch.playingOn', vars: { tv: 'Made-Up Den TV' } });
  assert.equal(clock(62 * 60_000 + 3_000), '1:02:03');
  for (const all of [en, he] as unknown as Words[]) for (const k of ['watch.watch', 'watch.continueFrom', 'watch.playingOn', 'watch.sheetTitle', 'watch.fromAt', 'watch.fromStart', 'watch.plexHere', 'watch.more']) assert.equal(typeof word(all, k), 'string', k);
  assert.equal(word(en as unknown as Words, 'watch.watch'), '▶ Watch');
  assert.equal(word(he as unknown as Words, 'watch.watch'), '▶ צפה');
  assert.equal(word(en as unknown as Words, 'watch.continueFrom'), '▶ Continue from {{at}}');
  assert.equal(word(he as unknown as Words, 'watch.continueFrom'), '▶ המשך מ-{{at}}');
  assert.equal(word(he as unknown as Words, 'watch.sheetTitle'), 'איפה לצפות?');
});

test('Plex on this device stays on top of the sheet in a fixed order; the place used last is only marked, never moved up', () => {
  // The owner's play went to another room's TV: a TV used last sat where "Plex on this phone" usually is.
  const all = ['plex', 'tv:lg1', 'tv:lg2', 'atv:box1'] as const;
  assert.deepEqual(orderPlaces([...all]), [...all]);
  assert.deepEqual(orderPlaces(['tv:lg1', 'plex', 'atv:box1']), ['plex', 'tv:lg1', 'atv:box1']);
  for (const lang of [en, he] as unknown as Words[]) assert.equal(typeof word(lang, 'watch.last'), 'string');
});

test('every play order carries a fresh tap id, the tap time by the Mac\'s clock, the page, the row and whether it was the place used last', () => {
  const now = 1_700_000_000_000;
  const a = tapOrder({ from: 'recent', row: 2, last: true, openedAt: now - 1500 }, now);
  const b = tapOrder({ from: 'recent' }, now);
  assert.match(a.tap, /^[A-Za-z0-9-]{8,40}$/);
  assert.notEqual(a.tap, b.tap);
  assert.deepEqual({ ...a, tap: '' }, { tap: '', at: now, from: 'recent', row: 2, last: true, sinceOpenMs: 1500 });
  // A phone whose clock is 3 minutes behind the Mac's: the tap time is said by the Mac's clock (its Date answer).
  noteCoreClock(new Date(now + 180_000).toUTCString(), now);
  assert.equal(tapOrder({ from: 'title' }, now).at, now + 180_000);
  // A few seconds apart is the Date answer's own rounding: left alone.
  noteCoreClock(new Date(now + 2_000).toUTCString(), now);
  assert.equal(coreSkew(), 0);
});

test('the Undo bar\'s words: playing on the TV with Undo, and how an Undo ended, in both languages', () => {
  assert.deepEqual(undoEndKeys({ stopped: 'yes', off: 'yes', plex: 'put_back' }), ['undo.end.stopped', 'undo.end.off']);
  assert.deepEqual(undoEndKeys({ stopped: 'yes', off: 'no', plex: 'not_known' }), ['undo.end.stopped', 'undo.end.offFailed', 'undo.end.plexNotBack']);
  assert.deepEqual(undoEndKeys({ stopped: 'newer_play', off: 'not_needed', plex: 'newer_play' }), ['undo.end.newerPlay']);
  assert.deepEqual(undoEndKeys({ stopped: 'no', off: 'cannot', plex: 'nothing_to_put_back' }), ['undo.end.notStopped', 'undo.end.offCannot']);
  for (const lang of [en, he] as unknown as Words[])
    for (const k of ['undo.playing', 'undo.undo', 'undo.undoing', 'undo.tooLate', 'undo.failed', 'undo.end.stopped', 'undo.end.nothing', 'undo.end.newerPlay', 'undo.end.notStopped', 'undo.end.off', 'undo.end.offFailed', 'undo.end.offCannot', 'undo.end.plexNotBack', 'tvs.err.stale_tap', 'tvs.err.already_asked', 'tvs.err.undone']) assert.equal(typeof word(lang, k), 'string', k);
  assert.equal(word(en as unknown as Words, 'undo.playing'), 'Playing on {{tv}}');
  assert.equal(word(he as unknown as Words, 'undo.playing'), 'מתנגן ב־{{tv}}');
  assert.equal(word(en as unknown as Words, 'undo.undo'), 'Undo');
  assert.equal(word(he as unknown as Words, 'undo.undo'), 'בטל');
});

test('the AV1 line before any tap speaks of watching on that TV, which is now a row of the sheet, not a button beside the line', () => {
  for (const k of ['tvs.av1Warn', 'tvs.av1Warn4k']) {
    assert.match(word(en as unknown as Words, k) as string, /^Watching on \{\{name\}\}\? That TV /, k);
    assert.match(word(he as unknown as Words, k) as string, /^צופים ב-\{\{name\}\}\? הטלוויזיה הזו /, k);
  }
});

test('a device that never asked the Mac for its film is worded by what the firewall told; every such end has its words in both languages', () => {
  assert.equal(endKey('box_never_asked', 'firewall_blocks'), 'box_never_asked_blocks');
  assert.equal(endKey('device_never_asked', 'firewall_off'), 'device_never_asked_off');
  assert.equal(endKey('box_never_asked', 'firewall_allows'), 'box_never_asked_allows');
  // Not read: the words that say "perhaps the firewall".
  assert.equal(endKey('box_never_asked', 'firewall_not_known'), 'box_never_asked');
  assert.equal(endKey('box_never_asked'), 'box_never_asked');
  assert.equal(endKey('never_started', 'firewall_blocks'), 'never_started');
  for (const lang of [en, he]) {
    for (const [sec, pre] of [['air', 'box'], ['cast', 'device']] as const) {
      const end = lang[sec].end as Record<string, string>;
      for (const tail of ['', '_blocks', '_allows', '_off']) assert.ok(end[`${pre}_never_asked${tail}`], `${sec} ${pre}_never_asked${tail}`);
      assert.match(end[`${pre}_got_errors`], /\{\{code\}\}/);
    }
  }
  // The firewall is blamed only where it keeps CineHarbor out (or could not be read), never when it is off or lets it in.
  assert.match(en.air.end.box_never_asked_blocks, /firewall keeps CineHarbor out/);
  assert.match(en.air.end.box_never_asked_blocks, /System Settings → Network → Firewall → Options/);
  assert.doesNotMatch(en.air.end.box_never_asked_off, /Options/);
  assert.doesNotMatch(en.air.end.box_never_asked_allows, /Options/);
});
