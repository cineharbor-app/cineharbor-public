import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, nobodyWatching, NO_VIEWING, type ViewingState, type Reading } from '../src/system/viewing.ts';
import { NoViewingWaits, NOWATCH_KEY, STEP_LIMIT_MS, type NoViewingWait } from '../src/system/nowatch.ts';
import { stateNow } from '../src/system/statenow.ts';

const MIN = 60_000;
const t0 = Date.parse('2026-11-27T20:00:00Z');
const UP = 3600;

/** A Map-backed state store. */
function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, v)) };
}
const reading = (seen: Reading['seen']): Reading => ({ seen, players: seen === 'playing' || seen === 'paused' ? 1 : 0 });

/** The viewing round, every 30 s from `from` to `to`, with the readings `at(t)` gives and the mode switched as given. */
function rounds(s: ReturnType<typeof store>, at: (t: number) => Reading['seen'], from: number, to: number, enabled: boolean) {
  for (let t = from; t <= to; t += 30_000) s.set('viewing.state', decide(s.get<ViewingState>('viewing.state') ?? NO_VIEWING, reading(at(t)), { enabled }, UP, t));
}

function waits(s: ReturnType<typeof store>, clock: { t: number }, ran: string[], log: string[] = []) {
  const w = new NoViewingWaits({ state: s, nobody: (now) => nobodyWatching(s, now), now: () => clock.t, log: (m) => log.push(m) });
  w.register('engines-restart', async () => void ran.push(`ran at ${clock.t}`));
  return w;
}

test('a restart waits for a film to end, also with viewing mode off', async () => {
  const s = store();
  const clock = { t: t0 };
  const ran: string[] = [];
  const w = waits(s, clock, ran);
  // A film plays from 20:00 to 21:30, viewing mode switched off in Settings the whole time.
  const filmEnds = t0 + 90 * MIN;
  rounds(s, (t) => (t < filmEnds ? 'playing' : 'nobody'), t0, t0 + 60 * MIN, false);
  assert.equal(s.get<ViewingState>('viewing.state')!.on, false, 'viewing mode is off');
  assert.equal(w.waitNoViewing('a-restart', 'engines-restart'), 'saved');
  assert.equal(s.get<Record<string, NoViewingWait>>(NOWATCH_KEY)!['a-restart'].phase, 'waiting for no viewing');
  clock.t = t0 + 60 * MIN;
  await w.look();
  assert.deepEqual(ran, [], 'nothing runs while the film plays');
  // Ended at 21:30; ten minutes later nobody is seen, but a film ended less than 30 minutes ago.
  rounds(s, (t) => (t < filmEnds ? 'playing' : 'nobody'), t0 + 60 * MIN + 30_000, filmEnds + 10 * MIN, false);
  clock.t = filmEnds + 10 * MIN;
  await w.look();
  assert.deepEqual(ran, []);
  rounds(s, () => 'nobody', filmEnds + 10 * MIN + 30_000, filmEnds + 31 * MIN, false);
  clock.t = filmEnds + 31 * MIN;
  await w.look();
  assert.equal(ran.length, 1, 'it runs once nobody has watched for 30 minutes');
  assert.equal(s.get<Record<string, NoViewingWait>>(NOWATCH_KEY)!['a-restart'], undefined, 'the wait is gone once its step ran');
});

test('two failed looks at Plex count as watching', () => {
  const s = store();
  // Nobody for an hour, then Plex does not answer twice.
  rounds(s, () => 'nobody', t0, t0 + 60 * MIN, true);
  assert.equal(nobodyWatching(s, t0 + 60 * MIN), true);
  rounds(s, () => 'unknown', t0 + 60 * MIN + 30_000, t0 + 61 * MIN, true);
  assert.equal(nobodyWatching(s, t0 + 61 * MIN), false);
  // A reading older than two minutes says nothing either (the round did not run: Core just started).
  const fresh = store();
  rounds(fresh, () => 'nobody', t0, t0 + 60 * MIN, true);
  assert.equal(nobodyWatching(fresh, t0 + 63 * MIN), false);
  // No record at all (a new install): watching, until a round has looked.
  assert.equal(nobodyWatching(store(), t0), false);
  // A pause is somebody watching.
  const paused = store();
  rounds(paused, () => 'nobody', t0, t0 + 60 * MIN, true);
  rounds(paused, () => 'paused', t0 + 60 * MIN + 30_000, t0 + 61 * MIN, true);
  assert.equal(nobodyWatching(paused, t0 + 61 * MIN), false);
});

test('a restart of Core while waiting keeps waiting and runs the step once', async () => {
  const s = store();
  const clock = { t: t0 };
  const ran: string[] = [];
  rounds(s, () => 'playing', t0, t0 + 10 * MIN, true);
  const before = waits(s, clock, ran);
  before.waitNoViewing('a-restart', 'engines-restart');
  // A second ask while it waits does not make a second wait.
  assert.equal(before.waitNoViewing('a-restart', 'engines-restart'), 'already');
  // Core restarts: a new instance reads the saved wait.
  const after = waits(s, clock, ran);
  after.resumeAtStart();
  clock.t = t0 + 10 * MIN;
  await after.look();
  assert.deepEqual(ran, []);
  rounds(s, () => 'nobody', t0 + 10 * MIN + 30_000, t0 + 45 * MIN, true);
  clock.t = t0 + 45 * MIN;
  // Two looks at once (a minute's look and a poke): one run.
  await Promise.all([after.look(), after.look()]);
  await after.look();
  assert.equal(ran.length, 1);

  // A step that began, then Core restarted before it ended: it is not run a second time.
  const s2 = store({ [NOWATCH_KEY]: { 'b-restart': { phase: 'running', since: t0, step: 'engines-restart', ranAt: t0 + 40 * MIN } } });
  rounds(s2, () => 'nobody', t0, t0 + 45 * MIN, true);
  const ran2: string[] = [];
  const log: string[] = [];
  const again = waits(s2, clock, ran2, log);
  again.resumeAtStart();
  await again.look();
  assert.deepEqual(ran2, []);
  assert.equal(s2.get<Record<string, NoViewingWait>>(NOWATCH_KEY)!['b-restart'], undefined);
  assert.match(log.join('\n'), /began before Core restarted/);
});

test('every open wait has its line in State now, and only a step running too long is marked', () => {
  const get = (rec: Record<string, NoViewingWait>) => <T>(k: string) => ((k === NOWATCH_KEY ? rec : null) as T) ?? null;
  const lines = stateNow({ now: t0, get: get({ 'a-restart': { phase: 'waiting for no viewing', since: t0 - 3 * 24 * 60 * MIN, step: 'engines-restart' } }), holds: [], engines: { phase: 'ready' } });
  const l = lines.find((x) => x.machine === 'Wait for no viewing: a-restart')!;
  assert.match(l.state, /waiting for no viewing/);
  assert.deepEqual(l.broken, [], 'no ceiling: a wait of days is not marked');
  const long = stateNow({ now: t0, get: get({ 'a-restart': { phase: 'running', since: t0 - 60 * MIN, step: 'engines-restart', ranAt: t0 - STEP_LIMIT_MS - MIN } }), holds: [], engines: { phase: 'ready' } });
  assert.equal(long.find((x) => x.machine === 'Wait for no viewing: a-restart')!.broken!.length, 1);
  assert.equal(stateNow({ now: t0, get: get({}), holds: [], engines: { phase: 'ready' } }).some((x) => x.machine.startsWith('Wait for no viewing')), false);
});
