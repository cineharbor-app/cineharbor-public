import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDiskAway, DISK_AWAY_KEY, type DiskAwayRecord } from '../src/system/diskaway.ts';
import { alertRound, type HealthItem } from '../src/system/health.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 26, 5, 25);

function memState() {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

/**
 * The engines' side as the alert reads it: which library disks the start waits for (`StackManager.missingDisks`) and
 * the phase. Names are made up.
 */
function world(language: 'he' | 'en' = 'en') {
  const settings = { setupComplete: true, language, libraryRoot: '/Volumes/Alder Media', libraryDisks: [{ root: '/Volumes/Birch Extra' }] };
  const stack = { missing: [] as string[], phase: 'ready', missingDisks: () => stack.missing, phaseNow: () => stack.phase };
  const state = memState();
  const sent: string[] = [];
  let problems = true;
  const d = { stack: stack as never, settings: { get: () => settings } as never, state: state as never };
  const tick = (now: number) => runDiskAway(d, (t) => sent.push(t), () => problems, now);
  return { settings, stack, state, sent, tick, setProblems: (p: boolean) => (problems = p) };
}

test('a library disk away for three minutes sends one message naming it, and one when it is back and downloads run again', () => {
  const w = world();
  // The owner's Nov 26 test: the disk is pulled, the engines stop and wait for it.
  w.stack.missing = ['Alder Media'];
  w.stack.phase = 'error';
  w.tick(T0);
  w.tick(T0 + MIN);
  w.tick(T0 + 2 * MIN);
  assert.deepEqual(w.sent, [], 'not before three minutes');
  w.tick(T0 + 3 * MIN);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0], /"⁨Alder Media⁩"/, 'the name, isolated');
  assert.match(w.sent[0], /Downloads are stopped until it is back; nothing was deleted\./);
  assert.match(w.sent[0], /Connect it again/);
  assert.match(w.sent[0], /"⁨Alder Media 1⁩"/, 'what to do when it comes back under another name');
  for (let i = 4; i < 10; i++) w.tick(T0 + i * MIN);
  assert.equal(w.sent.length, 1, 'once');
  // Back: the disk is mounted again and the start runs. Nothing until the engines are ready.
  w.stack.missing = [];
  w.stack.phase = 'starting';
  w.tick(T0 + 10 * MIN);
  assert.equal(w.sent.length, 1);
  w.stack.phase = 'ready';
  w.tick(T0 + 11 * MIN);
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1], /"⁨Alder Media⁩" is connected again, and downloads are running again\./);
  assert.equal(w.state.get(DISK_AWAY_KEY), null, 'nothing left to watch');
  w.tick(T0 + 12 * MIN);
  assert.equal(w.sent.length, 2);
});

test('a disk that drops for less than three minutes sends nothing at all', () => {
  const w = world();
  w.stack.missing = ['Alder Media'];
  w.stack.phase = 'error';
  w.tick(T0);
  w.tick(T0 + 2 * MIN);
  w.stack.missing = [];
  w.stack.phase = 'configuring';
  w.tick(T0 + 3 * MIN);
  w.stack.phase = 'ready';
  w.tick(T0 + 4 * MIN);
  assert.deepEqual(w.sent, []);
  assert.equal(w.state.get(DISK_AWAY_KEY), null);
});

test('a restart of Core in between neither loses nor repeats a message: the count and the "told" mark are stored', () => {
  const w = world();
  w.stack.missing = ['Alder Media'];
  w.stack.phase = 'error';
  w.tick(T0);
  // Core restarts two minutes in: the next run reads the stored record (the same state store, a new tick).
  const rec = w.state.get<DiskAwayRecord>(DISK_AWAY_KEY)!;
  assert.equal(rec.since, T0);
  w.tick(T0 + 3 * MIN);
  assert.equal(w.sent.length, 1, 'counted from the first sighting, before the restart');
  assert.ok(w.state.get<DiskAwayRecord>(DISK_AWAY_KEY)!.toldAt, 'told is stored with the message');
  // Another restart: told stays told, and "back" still comes.
  w.tick(T0 + 5 * MIN);
  assert.equal(w.sent.length, 1);
  w.stack.missing = [];
  w.stack.phase = 'ready';
  w.tick(T0 + 8 * MIN);
  assert.equal(w.sent.length, 2);
});

test('the message is in the app\'s language, and two disks away are named together', () => {
  const w = world('he');
  w.stack.missing = ['Alder Media', 'Birch Extra'];
  w.stack.phase = 'error';
  w.tick(T0);
  w.tick(T0 + 3 * MIN);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0], /דיסקי הספרייה "⁨Alder Media⁩", "⁨Birch Extra⁩" לא מחוברים/);
  assert.match(w.sent[0], /שום דבר לא נמחק/);
  w.stack.missing = [];
  w.stack.phase = 'ready';
  w.tick(T0 + 9 * MIN);
  assert.match(w.sent[1], /מחוברים שוב/);
});

test('a disk name with HTML signs reaches Telegram as text', () => {
  const w = world();
  w.stack.missing = ['A<b>&C'];
  w.stack.phase = 'error';
  w.tick(T0);
  w.tick(T0 + 3 * MIN);
  assert.match(w.sent[0], /A&lt;b&gt;&amp;C/);
});

test('with the "Problems" switch off nothing is sent, and the outage is still remembered: no late "away", and its "back" comes', () => {
  const w = world();
  w.setProblems(false);
  w.stack.missing = ['Alder Media'];
  w.stack.phase = 'error';
  w.tick(T0);
  w.tick(T0 + 3 * MIN);
  assert.deepEqual(w.sent, []);
  w.setProblems(true);
  w.tick(T0 + 4 * MIN);
  assert.deepEqual(w.sent, [], 'not late');
  w.stack.missing = [];
  w.stack.phase = 'ready';
  w.tick(T0 + 6 * MIN);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0], /connected again/);
});

test('a disk taken out of the library while it was away gets no "connected again"', () => {
  const w = world();
  w.stack.missing = ['Birch Extra'];
  w.stack.phase = 'error';
  w.tick(T0);
  w.tick(T0 + 3 * MIN);
  assert.equal(w.sent.length, 1);
  w.settings.libraryDisks = [];
  w.stack.missing = [];
  w.stack.phase = 'ready';
  w.tick(T0 + 6 * MIN);
  assert.equal(w.sent.length, 1);
  assert.equal(w.state.get(DISK_AWAY_KEY), null);
});

test('engines that wait for a library disk that is away are not counted as engines down: the disk has its own message', () => {
  // Nov 26: State now said "watching: engines" through the whole outage; at 15 minutes a second, vaguer message would
  // have gone out for the same cause.
  const waiting: HealthItem[] = [{ id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_missing', name: 'Alder Media' } }];
  let r = alertRound(waiting, false, {}, [], T0);
  assert.equal(r.since.engines, undefined);
  r = alertRound(waiting, false, r.since, r.alerted, T0 + 20 * MIN);
  assert.deepEqual(r.send, []);
  assert.deepEqual(r.alerted, []);
  // Another disk at its place is still the engines' own alert (it needs the owner).
  const changed: HealthItem[] = [{ id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_changed' } }];
  r = alertRound(changed, false, {}, [], T0);
  assert.equal(r.since.engines, T0);
});
