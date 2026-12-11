import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEND, MEND_KEY, mendHeld, mendRound, mendState, mendOwns, type MendRecord, type MendRow } from '../src/engines/mend.ts';

const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.parse('2026-12-01T08:00:00Z');
const hash = (i: number) => (0xb000 + i).toString(16).padStart(40, '0');
/** A library folder that is there (any path outside /Volumes counts as mounted on every system the tests run on). */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mend-'));

const store = (first: Record<string, unknown> = {}) => {
  const m = new Map<string, unknown>(Object.entries(first));
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
};

/** A whole-show pack from the site, in error part of the way, on the library's main disk. */
const pack = (i: number, o: Partial<MendRow> = {}): MendRow => ({ hash: hash(i), name: `Maple.Lane.S01-S05.1080p.WEB-GRP`, state: 'error', progress: 0.37, category: 'cineharbor-packs', tracker: '', save_path: '/data/downloads/packs', ...o });

/**
 * The download program with only what the round calls: its list, a torrent's trackers, a recheck and a start (each written
 * down with what the record said at that moment: the intent must be saved first).
 */
function world(rows: MendRow[], st = store(), o: { root?: string; holds?: string[] } = {}) {
  const w = {
    rows,
    st,
    now: T0,
    holds: o.holds ?? ([] as string[]),
    listFails: false,
    rechecks: [] as string[],
    starts: [] as string[],
    deletes: 0,
    stops: 0,
    phaseAtRecheck: [] as (string | undefined)[],
    phaseAtStart: [] as (string | undefined)[],
    logs: [] as string[],
    /** What a recheck does to the row (the real program: checking, then stopped with what it found). */
    onRecheck: (t: MendRow) => void (t.state = 'checkingDL'),
    onStart: (t: MendRow) => void (t.state = t.progress >= 1 ? 'stalledUP' : 'downloading'),
  };
  const rec = (h: string) => (st.get<Record<string, MendRecord>>(MEND_KEY) ?? {})[h.toLowerCase()];
  const find = (h: string) => w.rows.find((x) => x.hash === h)!;
  const q = {
    torrents: () => (w.listFails ? Promise.reject(new Error('silent')) : Promise.resolve(structuredClone(w.rows))),
    trackers: () => Promise.resolve(['https://tracker.example.org/announce']),
    recheck: (hashes: string[]) => {
      for (const h of hashes) {
        w.phaseAtRecheck.push(rec(h)?.phase);
        w.rechecks.push(h);
        w.onRecheck(find(h));
      }
      return Promise.resolve({ done: hashes, held: [] });
    },
    startTorrents: (hashes: string[]) => {
      for (const h of hashes) {
        w.phaseAtStart.push(rec(h)?.phase);
        w.starts.push(h);
        w.onStart(find(h));
      }
      return Promise.resolve({ done: hashes, held: [] });
    },
    deleteTorrents: () => Promise.resolve(void w.deletes++),
    stopTorrents: () => Promise.resolve(void w.stops++),
  };
  const round = () => mendRound({ q: q as never, state: st, holds: () => w.holds, libraryRoot: () => o.root ?? ROOT, now: () => w.now, log: (m) => void w.logs.push(m) });
  /** Rounds a minute apart, as the timer runs them. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      w.now += MIN;
      await round();
    }
  };
  return { w, round, minutes, rec };
}

test('a site pack left in error is rechecked and then started, the intent saved before each act, and nothing is ever deleted or stopped', async () => {
  const { w, round, minutes, rec } = world([pack(1)]);
  await round();
  assert.equal(rec(hash(1))?.phase, 'seen');
  assert.deepEqual(w.rechecks, [], 'a torrent in error a moment ago is left a few minutes: its disk may just have dropped');
  await minutes(6);
  assert.deepEqual(w.rechecks, [hash(1)]);
  assert.deepEqual(w.phaseAtRecheck, ['recheck']);
  assert.equal(rec(hash(1))?.phase, 'checking');
  assert.deepEqual(w.starts, [], 'not started while the check runs');
  // The check ends: the program leaves it stopped with what it found.
  w.rows[0].state = 'stoppedDL';
  w.rows[0].progress = 0.36;
  await minutes(1);
  assert.deepEqual(w.starts, [hash(1)]);
  assert.deepEqual(w.phaseAtStart, ['checking']);
  assert.equal(rec(hash(1))?.phase, 'started');
  await minutes(12);
  assert.equal(rec(hash(1)), undefined, 'running again: the record is closed');
  assert.equal(w.rechecks.length, 1);
  assert.equal(w.deletes + w.stops, 0);
});

test('a torrent still downloading, a public one in the engines’ own category and a stopped one are not this machine’s', async () => {
  const rows = [
    pack(3, { state: 'stalledDL', progress: 0.99 }),
    pack(4, { category: 'tv', tracker: 'udp://tracker.example:1337/announce' }),
    pack(5, { state: 'stoppedDL', progress: 1 }),
  ];
  const { w, minutes } = world(rows);
  await minutes(30);
  assert.deepEqual(w.rechecks, []);
  assert.deepEqual(w.starts, []);
});

test('with its disk away nothing is rechecked: a recheck against an empty folder would throw the data away', async () => {
  // A library on a disk that is not mounted (on Linux, anything under /Volumes; on a Mac, a name no disk has).
  const { w, minutes, rec } = world([pack(1)], store(), { root: '/Volumes/No Such Disk 405/Library' });
  await minutes(60);
  assert.deepEqual(w.rechecks, []);
  assert.deepEqual(w.starts, []);
  assert.equal(rec(hash(1))?.phase, 'seen', 'still noted, and tried once the disk is back');
  assert.equal(rec(hash(1))?.tries, 0, 'a wait for the disk is not a try');
});

test('a torrent on a disk that cannot be told, or on one not seen from inside the download program, is left alone', async () => {
  const { w, minutes } = world([pack(1, { save_path: '/somewhere/else' }), pack(2, { save_path: undefined })]);
  await minutes(30);
  assert.deepEqual(w.rechecks, []);
});

test('nothing is rechecked or started while another machine holds the torrents', async (t) => {
  const cases: [string, Record<string, unknown>, string[]][] = [
    ['downloads paused', { 'downloads.paused': { at: new Date(T0).toISOString(), hashes: [] } }, []],
    ['Stop everything waiting', { 'quiet.all': { phase: 'waiting' } }, []],
    ['Stop everything stopped', { 'quiet.all': { phase: 'stopped' } }, []],
    ['a library switch', { migrate: { phase: 'switching' } }, []],
    ['a switch coming back', { migrate: { phase: 'done', engineHold: true } }, []],
    ['a disk disconnected', { 'disks.disconnected': { stage: 'stopped' } }, []],
    ['a disk erase', { 'disks.erase': { id: 'e1', phase: 'erasing' } }, []],
    ['items moving between disks', { 'disks.moves': [{ id: 'm1', startedAt: T0 }] }, []],
    ['a disk rename', { 'disks.rename': { phase: 'renaming', torrentsChecked: false } }, []],
    ['the engines held', {}, ['host_switch']],
  ];
  for (const [name, stored, holds] of cases) {
    await t.test(name, async () => {
      const st = store(stored);
      assert.ok(mendHeld(st, holds), 'a reason is named');
      const { w, minutes } = world([pack(1)], st, { holds });
      await minutes(30);
      assert.deepEqual(w.rechecks, []);
      assert.deepEqual(w.starts, []);
    });
  }
  assert.equal(mendHeld(store({ 'quiet.all': { phase: 'idle' }, 'disks.moves': [{ id: 'm0', finishedAt: T0 }], 'disks.erase': { id: 'e0', phase: 'done' }, 'disks.rename': { phase: 'done' } }), []), null);
});

test('a torrent that "new only" or the stuck limit keeps stopped is never started by the mending', async () => {
  const st = store({ 'downloads.newOnly': { mode: 'new', held: [hash(1)], allow: [] }, 'downloads.stuckLimit': { held: { [hash(2)]: { act: 'stop', at: T0 } }, ran: {} } });
  const { w, minutes } = world([pack(1), pack(2)], st);
  await minutes(30);
  assert.deepEqual(w.rechecks, []);
  assert.deepEqual(w.starts, []);
});

test('a hold that begins during the check keeps the start waiting, and it is made once the hold is over', async () => {
  const { w, minutes, rec } = world([pack(1)]);
  await minutes(7);
  assert.equal(rec(hash(1))?.phase, 'checking');
  w.st.set('downloads.paused', { at: new Date(w.now).toISOString(), hashes: [] });
  w.rows[0].state = 'stoppedDL';
  await minutes(20);
  assert.deepEqual(w.starts, []);
  assert.equal(rec(hash(1))?.phase, 'checking');
  w.st.m.delete('downloads.paused');
  await minutes(1);
  assert.deepEqual(w.starts, [hash(1)]);
});

test('a restart between the recheck and the start: the next Core starts it from the saved record, with no second recheck', async () => {
  const st = store();
  const before = world([pack(1)], st);
  await before.minutes(7);
  assert.equal(before.rec(hash(1))?.phase, 'checking');
  // Core restarts; the check ended meanwhile. Only the store is carried over.
  const rows = [pack(1, { state: 'stoppedDL', progress: 0.36 })];
  const after = world(rows, st);
  after.w.now = before.w.now + 20 * MIN;
  await after.minutes(1);
  assert.deepEqual(after.w.rechecks, []);
  assert.deepEqual(after.w.starts, [hash(1)]);
});

test('a restart right after the intent was saved, before the recheck was asked: it is asked by the next Core', async () => {
  const st = store({ [MEND_KEY]: { [hash(1)]: { hash: hash(1), name: 'x', why: 'error', since: T0 - H, seenAt: T0, phase: 'recheck', at: T0, tries: 0, before: 0.37 } } });
  const { w, minutes } = world([pack(1)], st);
  await minutes(1);
  assert.deepEqual(w.rechecks, [hash(1)]);
});

test('one at a time: a second broken torrent waits until the first one’s check is over', async () => {
  const { w, minutes } = world([pack(1), pack(2, { name: 'Other.Show.S01-S03.1080p.WEB-GRP' })]);
  await minutes(10);
  assert.equal(w.rechecks.length, 1);
  w.rows.find((x) => x.hash === w.rechecks[0])!.state = 'stoppedDL';
  await minutes(2);
  assert.equal(w.rechecks.length, 2);
});

test('a torrent in error again after the start is tried again later, a few times, and then once a day: nothing waits for ever and nothing is hammered', async () => {
  const { w, minutes, rec } = world([pack(1)]);
  // Every recheck ends at once in error again, and so does every start.
  w.onRecheck = () => {};
  w.onStart = (t) => void (t.state = 'error');
  await minutes(12);
  assert.equal(w.rechecks.length, 1);
  assert.equal(rec(hash(1))?.phase, 'waiting');
  assert.equal(rec(hash(1))?.tries, 1);
  await minutes(20);
  assert.equal(w.rechecks.length, 1, 'not before its next try');
  await minutes(24 * 60);
  assert.equal(w.rechecks.length, MEND.tries, `after ${MEND.tries} tries it waits a day`);
  await minutes(24 * 60);
  assert.equal(w.rechecks.length, MEND.tries + 1);
  assert.equal(w.deletes + w.stops, 0);
});

test('a check that found far less than there was is not started: the owner is told instead (the files may not be where the program looks)', async () => {
  const { w, minutes, rec } = world([pack(1)]);
  await minutes(7);
  w.rows[0].state = 'stoppedDL';
  w.rows[0].progress = 0;
  await minutes(30);
  assert.deepEqual(w.starts, []);
  assert.equal(rec(hash(1))?.phase, 'short');
  assert.match(mendState(w.st.get, w.now, true).broken.join(), /found far less/);
});

test('a list that did not come, or came empty, tells nothing: no record is dropped and nothing is asked', async () => {
  const { w, minutes, rec } = world([pack(1)]);
  await minutes(2);
  w.listFails = true;
  await minutes(3);
  assert.ok(rec(hash(1)));
  w.listFails = false;
  w.rows.length = 0;
  await minutes(3);
  assert.ok(rec(hash(1)));
  assert.deepEqual(w.rechecks, []);
});

test('State now marks a site or pack torrent that has been in error for over an hour, and not one seen broken long ago', async () => {
  const { w, minutes } = world([pack(1)], store(), { holds: ['host_switch'] });
  await minutes(30);
  assert.deepEqual(mendState(w.st.get, w.now, true).broken, []);
  await minutes(45);
  const s = mendState(w.st.get, w.now, true);
  assert.match(s.broken.join(), /in error for over an hour/);
  assert.match(s.broken.join(), /Maple\.Lane/);
  // Engines not up (held on purpose): nothing is called out.
  assert.deepEqual(mendState(w.st.get, w.now, false).broken, []);
  // The record is old news once nothing has seen the torrent broken for a while.
  assert.deepEqual(mendState(w.st.get, w.now + 2 * H, true).broken, []);
});

test('the cleaner leaves a torrent in error to the mending while its record is open, and takes it back once the tries are used up', () => {
  const rec = (o: Partial<MendRecord>): Record<string, MendRecord> => ({ [hash(1)]: { hash: hash(1), name: 'x', why: 'error', since: T0, seenAt: T0, phase: 'seen', at: T0, tries: 0, ...o } });
  assert.equal(mendOwns(store({ [MEND_KEY]: rec({}) }), hash(1).toUpperCase()), true);
  assert.equal(mendOwns(store({ [MEND_KEY]: rec({ phase: 'waiting', tries: MEND.tries }) }), hash(1)), false);
  assert.equal(mendOwns(store(), hash(1)), false);
});
