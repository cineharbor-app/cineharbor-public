import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_VIEWING } from '../src/system/viewing.ts';
import { holdForLater, takeOut, putBack, expire, markDone, viewingJobs, jobStarters, type AfterEntry, type DoneEntry } from '../src/system/viewingjobs.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const t0 = Date.parse('2026-11-10T19:00:00Z');

/** A Map-backed state store. */
function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}
/** Somebody has been watching since `since`. */
const watching = (since = t0 - 10 * MIN) => ({ 'viewing.state': { ...NO_VIEWING, on: true, since, seenAt: t0, playingAt: t0 } });
/** The viewing ended a while ago. */
const over = { 'viewing.state': { ...NO_VIEWING, on: false, endedAt: t0 - 5 * MIN } };

/**
 * The runner over fakes: the store, Settings, the engines' phase, Core's uptime and the clock, and starters that
 * record what they were asked and answer as told.
 */
function rig(o: { world?: Record<string, unknown>; enginesWaitMs?: number } = {}) {
  const st = store(o.world);
  const r = {
    now: t0,
    uptime: 3600,
    engines: 'ready',
    settings: { viewing: { enabled: true, up: 512000, down: 2097152 } } as Record<string, unknown>,
    started: [] as string[],
    logs: [] as string[],
    /** What each starter does when called (throws a code, or answers). */
    organize: (() => {}) as (e: AfterEntry) => void,
    move: (async () => {}) as (e: AfterEntry) => Promise<void>,
    cleanup: (async () => ({ summary: { ok: 2, failed: 0 } })) as (e: AfterEntry) => Promise<{ summary: { ok: number; failed: number } }>,
    /** Checked by every starter at the moment it is called. */
    onStart: (_e: AfterEntry) => {},
    /** Titles are being moved between library disks (LibraryDisks.movesRunning). */
    moving: false,
    /** While set, the engines' answer waits for it (Docker is slow to say). */
    enginesWait: null as Promise<void> | null,
    /** How many times the engines were asked. */
    enginesAsked: 0,
  };
  const jobs = viewingJobs({
    state: st,
    settings: { get: () => r.settings } as never,
    engines: async () => {
      r.enginesAsked++;
      if (r.enginesWait) await r.enginesWait;
      return { phase: r.engines };
    },
    uptimeS: () => r.uptime,
    now: () => r.now,
    log: (m) => void r.logs.push(m),
    movesRunning: () => r.moving,
    ...(o.enginesWaitMs !== undefined ? { enginesWaitMs: o.enginesWaitMs } : {}),
    starters: {
      organize: (e) => (r.onStart(e), r.started.push(`organize ${e.id}`), r.organize(e)),
      move: async (e) => (r.onStart(e), r.started.push(`move ${e.id}`), r.move(e)),
      cleanup: async (e) => (r.onStart(e), r.started.push(`cleanup ${e.id}`), r.cleanup(e)),
    },
  });
  /** One round of the runner, and whatever it started, finished. */
  const round = async (at?: number) => {
    if (at !== undefined) r.now = at;
    await jobs.run(r.now);
    await jobs.settled();
  };
  const after = () => st.get<AfterEntry[]>('viewing.after') ?? [];
  const done = () => st.get<DoneEntry[]>('viewing.afterDone') ?? [];
  return { st, r, jobs, round, after, done };
}

test('two devices tapping the same job get the same waiting entry', () => {
  const st = store(watching());
  // Organize: one entry; a newer tap (another device, new ticks) replaces it and keeps its id.
  const a = holdForLater(st, { job: 'organize', gen: 3, ids: [1, 2] }, t0);
  const b = holdForLater(st, { job: 'organize', gen: 3, ids: [1, 2, 5] }, t0 + 1000);
  assert.equal(b.id, a.id);
  // A move: the same items to the same disk, in any order, is the same entry; another disk is another.
  const m1 = holdForLater(st, { job: 'move', kind: 'movie', ids: [7, 3], to: 'fast' }, t0 + 2000);
  const m2 = holdForLater(st, { job: 'move', kind: 'movie', ids: [3, 7, 7], to: 'fast' }, t0 + 3000);
  const m3 = holdForLater(st, { job: 'move', kind: 'movie', ids: [3, 7], to: 'old' }, t0 + 4000);
  assert.equal(m2.id, m1.id);
  assert.notEqual(m3.id, m1.id);
  // Cleanup: one entry, the titles of both taps together, each once.
  const c1 = holdForLater(st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 + 5000);
  const c2 = holdForLater(st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }, { kind: 'tv', id: 1 }] }, t0 + 6000);
  assert.equal(c2.id, c1.id);
  const list = st.get<AfterEntry[]>('viewing.after')!;
  assert.deepEqual(list.map((e) => e.job), ['organize', 'move', 'move', 'cleanup']);
  assert.deepEqual(list[0], { id: a.id, at: t0, job: 'organize', gen: 3, ids: [1, 2, 5] });
  assert.deepEqual((list[3] as { items: unknown[] }).items, [{ kind: 'movie', id: 1 }, { kind: 'tv', id: 1 }]);
  assert.equal(new Set(list.map((e) => e.id)).size, 4, 'every entry has its own id');
});

test('a full waiting list refuses a new job instead of growing', () => {
  const st = store(watching());
  for (let i = 0; i < 20; i++) holdForLater(st, { job: 'move', kind: 'movie', ids: [i], to: 'fast' }, t0 + i);
  assert.throws(() => holdForLater(st, { job: 'move', kind: 'movie', ids: [99], to: 'fast' }, t0 + 99), /viewing_list_full/);
  // The same tap again still gets its entry back.
  assert.equal(holdForLater(st, { job: 'move', kind: 'movie', ids: [0], to: 'fast' }, t0 + 100).id, st.get<AfterEntry[]>('viewing.after')![0].id);
  assert.equal(st.get<AfterEntry[]>('viewing.after')!.length, 20);
});

test('an entry is taken out before its job starts; a restart in between never starts it twice and shows it as not known', async () => {
  const x = rig({ world: over });
  const { id } = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [4], to: 'fast' }, t0 - 20 * MIN);
  // At the moment the move is asked for, it is no longer on the list, and "starting" is written down.
  x.r.onStart = () => {
    assert.deepEqual(x.after(), []);
    assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[id, 'starting']]);
  };
  // Core restarts while the move is on its way: its answer never comes.
  x.r.move = () => new Promise(() => {});
  await x.jobs.run(t0);
  assert.deepEqual(x.r.started, [`move ${id}`]);
  // The next life of Core, much later: nothing is started again.
  const y = rig({ world: Object.fromEntries(x.st.mem) });
  await y.round(t0 + 30 * MIN);
  assert.deepEqual(y.r.started, []);
  // The screen says it is not known whether it started, once that is older than ten minutes.
  assert.equal(y.jobs.lists().done[0].outcome, 'interrupted');
  y.r.now = t0 + 5 * MIN;
  assert.equal(y.jobs.lists().done[0].outcome, 'starting');
  // Taken out once only: a second take-out finds nothing.
  assert.equal(takeOut(y.st, id, t0), null);
});

test('the runner starts one job at a time, two minutes apart, oldest first', async () => {
  const x = rig({ world: over });
  const a = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 30 * MIN);
  const b = holdForLater(x.st, { job: 'organize', gen: 1 }, t0 - 20 * MIN);
  const c = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 10 * MIN);
  await x.round(t0);
  assert.deepEqual(x.r.started, [`cleanup ${a.id}`]);
  await x.round(t0 + 30_000);
  await x.round(t0 + 90_000);
  assert.deepEqual(x.r.started, [`cleanup ${a.id}`], 'nothing more within two minutes');
  await x.round(t0 + 2 * MIN);
  await x.round(t0 + 2 * MIN + 30_000);
  assert.deepEqual(x.r.started, [`cleanup ${a.id}`, `organize ${b.id}`]);
  await x.round(t0 + 4 * MIN);
  assert.deepEqual(x.r.started, [`cleanup ${a.id}`, `organize ${b.id}`, `move ${c.id}`]);
  assert.deepEqual(x.after(), []);
  // What became of each: the cleanup with its count, the others started.
  assert.deepEqual(
    x.done().map((d) => [d.id, d.job, d.outcome, d.summary ?? null]),
    [
      [a.id, 'cleanup', 'started', { ok: 2, failed: 0 }],
      [b.id, 'organize', 'started', null],
      [c.id, 'move', 'started', null],
    ],
  );
  assert.match(x.r.logs.join('\n'), /Viewing over: starting what waited — moving to the Trash/);
});

test('a job that refuses at its start is shown as not started, with its own reason', async () => {
  const x = rig({ world: over });
  const { id } = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 10 * MIN);
  x.r.move = async () => {
    throw new Error('not_enough_space');
  };
  await x.round(t0);
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome, d.error]), [[id, 'failed', 'not_enough_space']]);
  assert.deepEqual(x.jobs.lists().done.map((d) => d.error), ['not_enough_space']);
  assert.match(x.r.logs.join('\n'), /did not start: not_enough_space/);
  // An Organize whose list changed meanwhile is not started either, and says why.
  holdForLater(x.st, { job: 'organize', gen: 1, ids: [1] }, t0);
  x.r.organize = () => {
    throw new Error('changed');
  };
  await x.round(t0 + 2 * MIN);
  assert.deepEqual(x.done().map((d) => [d.job, d.outcome, d.error]), [['move', 'failed', 'not_enough_space'], ['organize', 'failed', 'changed']]);
  assert.deepEqual(x.after(), []);
});

test('Organize busy at the runner\'s start puts the entry back, at its place, and it is tried again', async () => {
  const x = rig({ world: over });
  const a = holdForLater(x.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 30 * MIN);
  const b = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 10 * MIN);
  // The owner is scanning: Organize answers busy.
  x.r.organize = () => {
    throw new Error('busy');
  };
  const c = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [3], to: 'fast' }, t0 - 5 * MIN);
  await x.round(t0);
  // (The move behind it starts in the same round.)
  assert.deepEqual(x.r.started, [`organize ${a.id}`, `move ${b.id}`]);
  assert.deepEqual(x.after().map((e) => e.id), [a.id, c.id], 'back at its old place, first');
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[b.id, 'started']], 'nothing is said about it');
  x.r.organize = () => {};
  await x.round(t0 + 2 * MIN);
  assert.deepEqual(x.r.started, [`organize ${a.id}`, `move ${b.id}`, `organize ${a.id}`]);
  assert.deepEqual(x.after().map((e) => e.id), [c.id]);
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[b.id, 'started'], [a.id, 'started']]);
});

test('the runner starts nothing while Stop everything, a switch, a disconnect or held engines are on, nor in the first ninety seconds', async () => {
  const blockers: [string, Record<string, unknown>, Partial<{ engines: string; uptime: number }>][] = [
    ['Stop everything waiting', { 'quiet.all': { phase: 'waiting' } }, {}],
    ['Stop everything stopped', { 'quiet.all': { phase: 'stopped' } }, {}],
    ['Stop everything starting', { 'quiet.all': { phase: 'starting' } }, {}],
    ['the switch', { migrate: { phase: 'switching' } }, {}],
    ['the switch bringing the engines back', { migrate: { phase: 'idle', engineHold: true } }, {}],
    ['the switch bringing Plex back', { migrate: { phase: 'idle', plexStopped: true } }, {}],
    ['a disk disconnected', { 'disks.disconnected': { slug: 'fast', name: 'x', at: 1 } }, {}],
    ['engines held', {}, { engines: 'held' }],
    ['engines starting', {}, { engines: 'starting' }],
    ['Core just started', {}, { uptime: 60 }],
  ];
  for (const [why, world, r] of blockers) {
    const x = rig({ world: { ...over, ...world } });
    Object.assign(x.r, r);
    holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 10 * MIN);
    await x.round(t0);
    assert.deepEqual(x.r.started, [], why);
    assert.equal(x.after().length, 1, why);
  }
  // With none of them, and Core up for 90 seconds, it starts.
  const x = rig({ world: { ...over, 'quiet.all': { phase: 'idle' }, migrate: { phase: 'copying' } } });
  x.r.uptime = 90;
  holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 10 * MIN);
  await x.round(t0);
  assert.equal(x.r.started.length, 1);
});

test('the runner asks the engines nothing while the list is empty, nor while someone watches', async () => {
  let asked = 0;
  for (const world of [over, watching()]) {
    const st = store(world);
    if (world !== over) holdForLater(st, { job: 'organize' }, t0);
    const jobs = viewingJobs({
      state: st,
      settings: { get: () => ({}) } as never,
      engines: async () => (asked++, { phase: 'ready' }),
      uptimeS: () => 3600,
      now: () => t0,
      log: () => {},
      movesRunning: () => false,
      starters: { organize: () => assert.fail('started'), move: async () => assert.fail('started'), cleanup: async () => assert.fail('started') },
    });
    await jobs.run(t0);
  }
  assert.equal(asked, 0);
});

test('an entry older than twelve hours is dropped as expired, also while the runner is blocked', async () => {
  const x = rig({ world: watching(t0 - 13 * HOUR) });
  // Somebody has watched all night (jobs are not held after 6 hours), but Stop everything is on.
  x.st.set('quiet.all', { phase: 'stopped' });
  const old = holdForLater(x.st, { job: 'organize', gen: 1 }, t0 - 12 * HOUR - MIN);
  const young = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'tv', id: 3 }] }, t0 - 11 * HOUR);
  await x.round(t0);
  assert.deepEqual(x.after().map((e) => e.id), [young.id]);
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[old.id, 'expired']]);
  assert.deepEqual(x.r.started, []);
  assert.match(x.r.logs.join('\n'), /Organize waited over 12 hours, dropped/);
  // The same rule as a plain function: nothing to expire returns nothing.
  assert.deepEqual(expire(x.st, t0), []);
});

test('switching viewing mode off starts what waited', async () => {
  const x = rig({ world: watching() });
  const { id } = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 5 * MIN);
  await x.round(t0);
  assert.deepEqual(x.r.started, [], 'held while someone watches');
  // Switched off in Settings: the record still says "on" until the next detection round; the hold is off at once.
  x.r.settings = { viewing: { enabled: false, up: 512000, down: 2097152 } };
  await x.round(t0 + 30_000);
  assert.deepEqual(x.r.started, [`move ${id}`]);
});

test('after six hours of viewing mode jobs are no longer held, and what waited starts', async () => {
  const x = rig({ world: watching(t0 - 6 * HOUR + MIN) });
  const { id } = holdForLater(x.st, { job: 'organize', gen: 1 }, t0 - 3 * HOUR);
  await x.round(t0);
  assert.deepEqual(x.r.started, []);
  await x.round(t0 + MIN);
  assert.deepEqual(x.r.started, [`organize ${id}`]);
});

test('"start now anyway" and "don\'t start" each take the entry out once; a second tap finds nothing', async () => {
  const x = rig({ world: watching() });
  const a = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0);
  const b = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 9 }] }, t0);
  assert.equal(await x.jobs.startNow(a.id), true);
  assert.equal(await x.jobs.startNow(a.id), false);
  await x.jobs.settled();
  assert.deepEqual(x.r.started, [`move ${a.id}`]);
  assert.match(x.r.logs.join('\n'), /a move between disks started anyway during a viewing/);
  assert.equal(x.jobs.cancel(b.id), true);
  assert.equal(x.jobs.cancel(b.id), false);
  assert.equal(await x.jobs.startNow(b.id), false);
  assert.deepEqual(x.after(), []);
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[a.id, 'started'], [b.id, 'cancelled']]);
});

test('"start now anyway" overrides the viewing only: during Stop everything, the switch, a disconnect, or a cleanup while titles move, the entry stays on the list untouched, and the same tap starts it once that is over', async () => {
  const cases: [string, Record<string, unknown>, boolean, string, Record<string, unknown>][] = [
    ['Stop everything', { 'quiet.all': { phase: 'stopped' } }, false, 'stop_everything', { 'quiet.all': { phase: 'idle' } }],
    ['the switch', { migrate: { phase: 'switching' } }, false, 'switch', { migrate: { phase: 'idle' } }],
    ['a disk disconnected', { 'disks.disconnected': { slug: 'fast', name: 'x', at: 1 } }, false, 'disconnected', { 'disks.disconnected': null }],
    ['titles moving between disks', {}, true, 'move', {}],
  ];
  for (const [why, world, moving, want, cleared] of cases) {
    // Also while somebody watches: "anyway" is for the viewing, not for what else holds the job.
    for (const viewing of [over, watching()]) {
      const x = rig({ world: { ...viewing, ...world } });
      x.r.moving = moving;
      const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 30 * MIN);
      const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 20 * MIN);
      const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [3] }, t0 - 10 * MIN);
      // The cleanup, in the middle of the list: what a move refuses is a cleanup only.
      const target = want === 'move' ? c.id : m.id;
      const before = x.after();
      assert.equal(await x.jobs.startNow(target), want, why);
      await x.jobs.settled();
      assert.deepEqual(x.after(), before, `${why}: the same entries, in the same places`);
      assert.deepEqual(x.done(), [], `${why}: nothing written as done`);
      assert.deepEqual(x.r.started, [], `${why}: nothing started`);
      assert.deepEqual(x.r.logs.filter((l) => /start/.test(l)), [], `${why}: no starting line`);
      // What held it is over: the same tap starts it.
      for (const [k, v] of Object.entries(cleared)) x.st.set(k, v);
      x.r.moving = false;
      assert.equal(await x.jobs.startNow(target), true, why);
      await x.jobs.settled();
      assert.deepEqual(x.r.started, [`${want === 'move' ? 'cleanup' : 'move'} ${target}`], why);
      assert.deepEqual(x.after().map((e) => e.id), [m.id, c.id, o.id].filter((id) => id !== target), why);
    }
  }
  // While titles move, a move or an Organize is not held back by it.
  const y = rig({ world: watching() });
  y.r.moving = true;
  const m = holdForLater(y.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 30 * MIN);
  assert.equal(await y.jobs.startNow(m.id), true);
  await y.jobs.settled();
  assert.deepEqual(y.r.started, [`move ${m.id}`]);
  // Core's first ninety seconds and the two-minute gap do not refuse "anyway".
  const z = rig({ world: over });
  z.r.uptime = 10;
  const a = holdForLater(z.st, { job: 'move', kind: 'movie', ids: [1], to: 'fast' }, t0 - 30 * MIN);
  const b = holdForLater(z.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 20 * MIN);
  assert.equal(await z.jobs.startNow(a.id), true);
  assert.equal(await z.jobs.startNow(b.id), true);
  await z.jobs.settled();
  assert.deepEqual(z.r.started, [`move ${a.id}`, `move ${b.id}`]);
});

test('the lists for the screen: what waits (a move with its items, count and disk, so a title\'s page finds its own move again), and what became of the last day\'s', () => {
  const x = rig({ world: watching() });
  const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [4, 5], to: 'fast' }, t0);
  holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 + 1);
  holdForLater(x.st, { job: 'organize', gen: 2, ids: [1, 2, 3] }, t0 + 2);
  markDone(x.st, { id: 'old', job: 'move' }, 'failed', t0 - 25 * HOUR, { error: 'x' });
  const l = x.jobs.lists();
  assert.deepEqual(l.waiting, [
    { id: m.id, job: 'move', at: new Date(t0).toISOString(), kind: 'tv', n: 2, to: 'fast', ids: [4, 5] },
    { id: l.waiting[1].id, job: 'cleanup', at: new Date(t0 + 1).toISOString(), n: 1, items: [{ kind: 'movie', id: 1 }] },
    { id: l.waiting[2].id, job: 'organize', at: new Date(t0 + 2).toISOString() },
  ]);
  assert.deepEqual(l.done, [], 'older than a day is not shown');
  // putBack keeps the order of when each was tapped.
  const out = takeOut(x.st, m.id, t0)!;
  putBack(x.st, out);
  assert.deepEqual(x.after()[0].id, m.id);
});

test('a cleanup still running in this Core after ten minutes is not shown as cut off by a restart; after a restart it is', async () => {
  for (const how of ['runner', 'start now anyway'] as const) {
    const x = rig({ world: over });
    const { id } = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 20 * MIN);
    // Slow engines: every title's delete and re-checks take minutes.
    let finish!: () => void;
    x.r.cleanup = () => new Promise((r) => (finish = () => r({ summary: { ok: 1, failed: 0 } })));
    if (how === 'runner') await x.jobs.run(t0);
    else assert.equal(await x.jobs.startNow(id), true);
    x.r.now = t0 + 11 * MIN;
    assert.equal(x.jobs.lists().done[0].outcome, 'starting', how);
    // Core restarts while it runs: its answer never comes, and the next life of Core says so.
    const y = rig({ world: Object.fromEntries(x.st.mem) });
    y.r.now = t0 + 11 * MIN;
    assert.equal(y.jobs.lists().done[0].outcome, 'interrupted', how);
    // In this Core it ends, and says what it did.
    finish();
    await x.jobs.settled();
    assert.deepEqual(x.jobs.lists().done.map((d) => [d.outcome, d.summary]), [['started', { ok: 1, failed: 0 }]], how);
  }
});

test('an Organize that waited, tried again while the owner\'s own Organize runs, says "starting" only once it really starts', async () => {
  const x = rig({ world: over });
  const { id } = holdForLater(x.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 30 * MIN);
  x.r.organize = () => {
    throw new Error('busy');
  };
  for (let i = 0; i < 6; i++) await x.round(t0 + i * 2 * MIN);
  // "Start now anyway" while it is still busy: put back too, and not said either.
  assert.equal(await x.jobs.startNow(id), 'busy');
  await x.jobs.settled();
  assert.equal(x.r.started.length, 7);
  assert.deepEqual(x.r.logs.filter((l) => /starting what waited|started anyway/.test(l)), []);
  assert.deepEqual(x.after().map((e) => e.id), [id]);
  x.r.organize = () => {};
  await x.round(t0 + 20 * MIN);
  assert.deepEqual(x.r.logs.filter((l) => /starting what waited/.test(l)), ['Viewing over: starting what waited — Organize']);
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[id, 'started']]);
});

test('"start now anyway" on an Organize busy with the owner\'s own work says it did not start: it stays at its place, opens no gap, and the same tap starts it once that work is over', async () => {
  for (const viewing of [watching(), over]) {
    const x = rig({ world: viewing });
    const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 30 * MIN);
    const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 20 * MIN);
    x.r.organize = () => {
      throw new Error('busy');
    };
    assert.equal(await x.jobs.startNow(o.id), 'busy');
    assert.deepEqual(x.after().map((e) => e.id), [o.id, m.id], 'back at its place');
    assert.deepEqual(x.done(), [], 'nothing written');
    assert.deepEqual(x.r.logs.filter((l) => /start/.test(l)), [], 'no starting line');
    // No gap: the move behind it may start at once.
    assert.equal(await x.jobs.startNow(m.id), true);
    x.r.organize = () => {};
    assert.equal(await x.jobs.startNow(o.id), true);
    await x.jobs.settled();
    assert.deepEqual(x.r.started, [`organize ${o.id}`, `move ${m.id}`, `organize ${o.id}`]);
    assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[m.id, 'started'], [o.id, 'started']]);
  }
  // The runner is not held by a busy answer to "anyway" either: its next round starts what waits.
  const y = rig({ world: over });
  const o = holdForLater(y.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 30 * MIN);
  y.r.organize = () => {
    throw new Error('busy');
  };
  assert.equal(await y.jobs.startNow(o.id), 'busy');
  y.r.organize = () => {};
  await y.round(t0 + 1000);
  assert.deepEqual(y.done().map((d) => [d.id, d.outcome]), [[o.id, 'started']]);
});

test('a cleanup that waited is not started while items are moving between disks: the jobs behind it start, and it starts once the move has ended', async () => {
  const x = rig({ world: over });
  const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 30 * MIN);
  const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 20 * MIN);
  // A move started before the film still runs (the engine copies for hours).
  x.r.moving = true;
  await x.round(t0);
  assert.deepEqual(x.r.started, [`move ${m.id}`], 'the oldest entry that can start');
  assert.deepEqual(x.after().map((e) => e.id), [c.id], 'the cleanup stays on the list');
  for (let k = 1; k <= 10; k++) await x.round(t0 + k * 2 * MIN);
  assert.deepEqual(x.r.started, [`move ${m.id}`], 'never while the move runs');
  assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[m.id, 'started']]);
  // The move ends: the cleanup's turn.
  x.r.moving = false;
  await x.round(t0 + 30 * MIN);
  assert.deepEqual(x.r.started, [`move ${m.id}`, `cleanup ${c.id}`]);
  assert.deepEqual(x.after(), []);
  // A move that never ends: the cleanup still leaves the list after twelve hours.
  const y = rig({ world: over });
  y.r.moving = true;
  const old = holdForLater(y.st, { job: 'cleanup', items: [{ kind: 'tv', id: 3 }] }, t0 - 12 * HOUR + MIN);
  await y.round(t0);
  assert.deepEqual(y.after().map((e) => e.id), [old.id]);
  await y.round(t0 + 2 * MIN);
  assert.deepEqual(y.r.started, []);
  assert.deepEqual(y.done().map((d) => [d.id, d.outcome]), [[old.id, 'expired']]);
});

test('an Organize busy with the owner\'s own work does not hold back a move waiting behind it, and its busy answer is not counted as a start', async () => {
  const x = rig({ world: over });
  const a = holdForLater(x.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 40 * MIN);
  const b = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [9], to: 'fast' }, t0 - 30 * MIN);
  const c = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [10], to: 'fast' }, t0 - 20 * MIN);
  // The owner is identifying again: Organize answers busy.
  x.r.organize = () => {
    throw new Error('busy');
  };
  await x.round(t0);
  // In the same round, the next entry starts.
  assert.deepEqual(x.r.started, [`organize ${a.id}`, `move ${b.id}`]);
  assert.deepEqual(x.after().map((e) => e.id), [a.id, c.id], 'Organize back at its place, first');
  // Two minutes later: Organize is tried first again, still busy; the next move starts.
  await x.round(t0 + 2 * MIN);
  assert.deepEqual(x.r.started, [`organize ${a.id}`, `move ${b.id}`, `organize ${a.id}`, `move ${c.id}`]);
  assert.deepEqual(x.r.logs.filter((l) => /starting what waited — Organize/.test(l)), [], 'no start it did not make');
  // A busy answer alone does not restart the two-minute gap: once the re-identify ends, Organize starts at the next round.
  const y = rig({ world: over });
  const o = holdForLater(y.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 40 * MIN);
  y.r.organize = () => {
    throw new Error('busy');
  };
  await y.round(t0);
  y.r.organize = () => {};
  await y.round(t0 + 30_000);
  assert.deepEqual(y.r.started, [`organize ${o.id}`, `organize ${o.id}`]);
  assert.deepEqual(y.done().map((d) => [d.id, d.outcome]), [[o.id, 'started']]);
  assert.deepEqual(y.r.logs.filter((l) => /starting what waited/.test(l)), ['Viewing over: starting what waited — Organize']);
});

test('the list says what keeps it from starting: the viewing, Stop everything, the switch, a disconnect; nothing for Core\'s first ninety seconds or the two-minute gap', async () => {
  const cases: [string, Record<string, unknown>, string | null][] = [
    ['someone watches', watching(), 'viewing'],
    ['Stop everything', { ...over, 'quiet.all': { phase: 'stopping' } }, 'stop_everything'],
    ['the switch', { ...over, migrate: { phase: 'idle', plexStopped: true } }, 'switch'],
    ['a disk disconnected', { ...over, 'disks.disconnected': { slug: 'fast', name: 'x', at: 1 } }, 'disconnected'],
    ['nothing', over, null],
  ];
  for (const [why, world, want] of cases) {
    const x = rig({ world });
    x.r.uptime = 30;
    assert.equal(x.jobs.lists().waitingFor, want, why);
  }
  // Just after a start, the gap: within minutes, so nothing is said.
  const x = rig({ world: over });
  holdForLater(x.st, { job: 'move', kind: 'movie', ids: [1], to: 'fast' }, t0 - MIN);
  holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - MIN);
  await x.round(t0);
  assert.equal(x.r.started.length, 1);
  assert.equal(x.jobs.lists().waitingFor, null);
});

test('a cleanup alone on the list while titles move between disks says it waits for the move; with a job that can start behind it, or the move over, nothing is said; a viewing comes first', () => {
  const x = rig({ world: over });
  holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 30 * MIN);
  x.r.moving = true;
  assert.equal(x.jobs.lists().waitingFor, 'move', 'every entry waits for the move');
  // An Organize behind it does start within minutes.
  const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [1] }, t0 - 20 * MIN);
  assert.equal(x.jobs.lists().waitingFor, null);
  x.jobs.cancel(o.id);
  assert.equal(x.jobs.lists().waitingFor, 'move');
  // The move is over: the cleanup's turn comes within minutes.
  x.r.moving = false;
  assert.equal(x.jobs.lists().waitingFor, null);
  // Somebody watching is said first.
  x.r.moving = true;
  x.st.set('viewing.state', watching()['viewing.state']);
  assert.equal(x.jobs.lists().waitingFor, 'viewing');
  // An empty list waits for nothing.
  const y = rig({ world: over });
  y.r.moving = true;
  assert.equal(y.jobs.lists().waitingFor, null);
});

test('while somebody watches during Stop everything, the switch or a disconnect, the list says that block, not the viewing: "anyway" would not start it', async () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['Stop everything', { 'quiet.all': { phase: 'waiting' } }, 'stop_everything'],
    ['the switch', { migrate: { phase: 'idle', engineHold: true } }, 'switch'],
    ['a disk disconnected', { 'disks.disconnected': { slug: 'fast', name: 'x', at: 1, stage: 'stopping' } }, 'disconnected'],
  ];
  for (const [why, world, want] of cases) {
    const x = rig({ world: { ...watching(), ...world } });
    const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [1], to: 'fast' }, t0 - 5 * MIN);
    assert.equal(x.jobs.lists().waitingFor, want, why);
    // The same name Core gives the tap it refuses.
    assert.equal(await x.jobs.startNow(m.id), want, why);
  }
  // The viewing alone: the viewing.
  assert.equal(rig({ world: watching() }).jobs.lists().waitingFor, 'viewing');
});

test('a cleanup that waits for a move between disks says so on its own line, whatever else holds the list; no other line says it', async () => {
  const x = rig({ world: over });
  const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 30 * MIN);
  const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [3] }, t0 - 20 * MIN);
  const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [4], to: 'fast' }, t0 - 10 * MIN);
  const waitsFor = () => Object.fromEntries(x.jobs.lists().waiting.map((w) => [w.id, w.waitsFor ?? null]));
  // Nothing moving: no line says it.
  assert.deepEqual(waitsFor(), { [c.id]: null, [o.id]: null, [m.id]: null });
  // Titles moving between disks, nobody watching: the list starts the Organize within minutes, the cleanup waits.
  x.r.moving = true;
  assert.equal(x.jobs.lists().waitingFor, null);
  assert.deepEqual(waitsFor(), { [c.id]: 'move', [o.id]: null, [m.id]: null });
  assert.equal(await x.jobs.startNow(c.id), 'move');
  // Somebody watching, or Stop everything: the list says that, the cleanup's line still says the move.
  x.st.set('viewing.state', watching()['viewing.state']);
  assert.equal(x.jobs.lists().waitingFor, 'viewing');
  assert.deepEqual(waitsFor(), { [c.id]: 'move', [o.id]: null, [m.id]: null });
  x.st.set('quiet.all', { phase: 'stopped' });
  assert.equal(x.jobs.lists().waitingFor, 'stop_everything');
  assert.deepEqual(waitsFor(), { [c.id]: 'move', [o.id]: null, [m.id]: null });
  // A move from the list on its way (it saves its job only after reading the engines) holds the cleanup too.
  x.st.set('quiet.all', { phase: 'idle' });
  x.st.set('viewing.state', over['viewing.state']);
  x.r.moving = false;
  const g = gate();
  x.r.move = () => g.p;
  assert.equal(await x.jobs.startNow(m.id), true);
  assert.deepEqual(waitsFor(), { [c.id]: 'move', [o.id]: null });
  g.open();
  await x.jobs.settled();
  assert.deepEqual(waitsFor(), { [c.id]: null, [o.id]: null });
});

test('a move held behind a cleanup from the list says so on its own line, and the list\'s reason does not change', async () => {
  const x = rig({ world: over });
  const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }, { kind: 'movie', id: 2 }] }, t0 - 30 * MIN);
  const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, t0 - 20 * MIN);
  const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [5] }, t0 - 10 * MIN);
  const waitsFor = () => Object.fromEntries(x.jobs.lists().waiting.map((w) => [w.id, w.waitsFor ?? null]));
  assert.deepEqual(waitsFor(), { [c.id]: null, [m.id]: null, [o.id]: null });
  // The cleanup works through its titles: the move waits for it (and "anyway" is refused with that name).
  const g = gate();
  x.r.cleanup = async () => (await g.p, { summary: { ok: 2, failed: 0 } });
  await x.jobs.run(t0);
  assert.deepEqual(x.r.started, [`cleanup ${c.id}`]);
  assert.deepEqual(waitsFor(), { [m.id]: 'cleanup', [o.id]: null });
  assert.equal(await x.jobs.startNow(m.id), 'cleanup');
  // The list's own reason is the same as before: with an Organize that can start, and with the move alone.
  assert.equal(x.jobs.lists().waitingFor, null);
  x.jobs.cancel(o.id);
  assert.deepEqual(waitsFor(), { [m.id]: 'cleanup' });
  assert.equal(x.jobs.lists().waitingFor, null, 'a list of moves held by a cleanup is not said for the list');
  // Somebody watching: the list says the viewing, the move's line still says the cleanup.
  x.st.set('viewing.state', watching()['viewing.state']);
  assert.equal(x.jobs.lists().waitingFor, 'viewing');
  assert.deepEqual(waitsFor(), { [m.id]: 'cleanup' });
  // The cleanup has ended: nothing is said any more.
  x.st.set('viewing.state', over['viewing.state']);
  g.open();
  await x.jobs.settled();
  assert.deepEqual(waitsFor(), { [m.id]: null });
});

/** A promise held open until `open()`: a job that is still working. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

test('a cleanup and a move from the list never run into each other: started by the runner in either order, the second waits on the list, untouched, until the first has ended', async () => {
  // [cleanup, move]: the cleanup is still working through its titles two minutes later; the move would make it
  // refuse every title it has not reached yet.
  {
    const x = rig({ world: over });
    const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }, { kind: 'movie', id: 2 }] }, t0 - 30 * MIN);
    const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, t0 - 20 * MIN);
    const g = gate();
    x.r.cleanup = async () => (await g.p, { summary: { ok: 2, failed: 0 } });
    await x.jobs.run(t0);
    assert.deepEqual(x.r.started, [`cleanup ${c.id}`]);
    const before = x.after();
    for (let k = 1; k <= 5; k++) await x.jobs.run(t0 + k * 2 * MIN + 1000);
    assert.deepEqual(x.r.started, [`cleanup ${c.id}`], 'the move does not start while the cleanup runs');
    assert.deepEqual(x.after(), before, 'the move stays where it was');
    assert.deepEqual(x.jobs.lists().waitingFor, null, 'a move behind a cleanup is minutes: nothing is said');
    g.open();
    await x.jobs.settled();
    await x.round(t0 + 12 * MIN);
    assert.deepEqual(x.r.started, [`cleanup ${c.id}`, `move ${m.id}`]);
    assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[c.id, 'started'], [m.id, 'started']]);
  }
  // [move, cleanup]: the move is still reading the engines and has not saved its job (titles are not yet
  // "moving between disks"), and the cleanup must wait for it all the same.
  {
    const x = rig({ world: over });
    const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, t0 - 30 * MIN);
    const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 20 * MIN);
    const g = gate();
    x.r.move = () => g.p;
    await x.jobs.run(t0);
    assert.deepEqual(x.r.started, [`move ${m.id}`]);
    const before = x.after();
    await x.jobs.run(t0 + 2 * MIN + 1000);
    assert.deepEqual(x.r.started, [`move ${m.id}`], 'the cleanup does not start while the move is on its way');
    assert.deepEqual(x.after(), before);
    assert.equal(x.jobs.lists().waitingFor, 'move', 'every entry left is a cleanup waiting for a move');
    // The move has saved its job and answered: from here on the move between disks itself holds the cleanup.
    x.r.moving = true;
    g.open();
    await x.jobs.settled();
    await x.round(t0 + 6 * MIN);
    assert.deepEqual(x.r.started, [`move ${m.id}`]);
    x.r.moving = false;
    await x.round(t0 + 8 * MIN);
    assert.deepEqual(x.r.started, [`move ${m.id}`, `cleanup ${c.id}`]);
  }
});

test('"start now anyway" on a move and at once on a cleanup (or the other way round) starts the first only: the second stays on the list, untouched, says what holds it, and starts once the first has ended', async () => {
  // A move, then the cleanup: the move has not saved its job yet.
  {
    const x = rig({ world: watching() });
    const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, t0 - 30 * MIN);
    const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 20 * MIN);
    const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [5] }, t0 - 10 * MIN);
    const g = gate();
    x.r.move = () => g.p;
    assert.equal(await x.jobs.startNow(m.id), true);
    const before = x.after();
    assert.equal(await x.jobs.startNow(c.id), 'move');
    assert.deepEqual(x.after(), before, 'the cleanup stays where it was');
    assert.deepEqual(x.r.started, [`move ${m.id}`]);
    // An Organize never waits for either.
    assert.equal(await x.jobs.startNow(o.id), true);
    g.open();
    await x.jobs.settled();
    assert.equal(await x.jobs.startNow(c.id), true);
    await x.jobs.settled();
    assert.deepEqual(x.r.started, [`move ${m.id}`, `organize ${o.id}`, `cleanup ${c.id}`]);
  }
  // A cleanup, then a move: the cleanup is still working through its titles.
  {
    const x = rig({ world: watching() });
    const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }, { kind: 'movie', id: 2 }] }, t0 - 30 * MIN);
    const m = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, t0 - 20 * MIN);
    const g = gate();
    x.r.cleanup = async () => (await g.p, { summary: { ok: 2, failed: 0 } });
    assert.equal(await x.jobs.startNow(c.id), true);
    const before = x.after();
    assert.equal(await x.jobs.startNow(m.id), 'cleanup');
    assert.deepEqual(x.after(), before, 'the move stays where it was');
    assert.deepEqual(x.r.started, [`cleanup ${c.id}`]);
    assert.deepEqual(x.done().map((d) => [d.id, d.outcome]), [[c.id, 'starting']], 'nothing written for the move');
    g.open();
    await x.jobs.settled();
    assert.equal(await x.jobs.startNow(m.id), true);
    await x.jobs.settled();
    assert.deepEqual(x.r.started, [`cleanup ${c.id}`, `move ${m.id}`]);
  }
  // Only moves: one in flight does not hold another.
  {
    const x = rig({ world: watching() });
    const a = holdForLater(x.st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, t0 - 30 * MIN);
    const b = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [4], to: 'fast' }, t0 - 20 * MIN);
    const g = gate();
    x.r.move = () => g.p;
    assert.equal(await x.jobs.startNow(a.id), true);
    assert.equal(await x.jobs.startNow(b.id), true);
    g.open();
    await x.jobs.settled();
    assert.deepEqual(x.r.started, [`move ${a.id}`, `move ${b.id}`]);
  }
});

test('"start now anyway" asks the engines first, as the runner does: while they are not ready the job stays on the list, untouched, and the same tap starts it once they are', async () => {
  for (const job of ['organize', 'move', 'cleanup'] as const) {
    for (const viewing of [over, watching()]) {
      const x = rig({ world: viewing });
      x.r.engines = 'starting';
      const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 30 * MIN);
      const c = holdForLater(x.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 20 * MIN);
      const o = holdForLater(x.st, { job: 'organize', gen: 1, ids: [3] }, t0 - 10 * MIN);
      const target = { organize: o, move: m, cleanup: c }[job].id;
      const before = x.after();
      assert.equal(await x.jobs.startNow(target), 'engines', job);
      await x.jobs.settled();
      assert.deepEqual(x.after(), before, `${job}: the same entries, in the same places`);
      assert.deepEqual(x.done(), [], `${job}: nothing written as done`);
      assert.deepEqual(x.r.started, [], `${job}: nothing started`);
      assert.deepEqual(x.r.logs.filter((l) => /start/.test(l)), [], `${job}: no starting line`);
      // An engines' answer that failed is no "ready" either.
      x.r.enginesWait = Promise.reject(new Error('docker not answering'));
      x.r.enginesWait.catch(() => {});
      assert.equal(await x.jobs.startNow(target), 'engines', job);
      x.r.enginesWait = null;
      x.r.engines = 'ready';
      // A viewing does not refuse: "anyway" during a film starts the job once the engines are ready.
      assert.equal(await x.jobs.startNow(target), true, job);
      await x.jobs.settled();
      assert.deepEqual(x.r.started, [`${job} ${target}`], job);
    }
  }
});

test('"start now anyway" reads the list again after the engines\' answer: two taps at once start the job once, and a "don\'t start" or a block that came meanwhile is kept', async () => {
  // Two taps (or two devices) while the engines' answer is on its way: one start, the other finds nothing.
  const x = rig({ world: watching() });
  const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 30 * MIN);
  const g = gate();
  x.r.enginesWait = g.p;
  const first = x.jobs.startNow(m.id);
  const second = x.jobs.startNow(m.id);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(x.r.started, [], 'nothing before the engines have answered');
  assert.deepEqual(x.after().map((e) => e.id), [m.id], 'still on the list while the engines are asked');
  g.open();
  assert.deepEqual([await first, await second].sort(), [false, true]);
  await x.jobs.settled();
  assert.deepEqual(x.r.started, [`move ${m.id}`]);
  // "Don't start" while the engines are asked: it stays cancelled.
  const y = rig({ world: watching() });
  const c = holdForLater(y.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 30 * MIN);
  const gy = gate();
  y.r.enginesWait = gy.p;
  const tap = y.jobs.startNow(c.id);
  assert.equal(y.jobs.cancel(c.id), true);
  gy.open();
  assert.equal(await tap, false);
  assert.deepEqual(y.r.started, []);
  assert.deepEqual(y.done().map((d) => [d.id, d.outcome]), [[c.id, 'cancelled']]);
  // Stop everything begun while the engines are asked: the job keeps waiting.
  const z = rig({ world: watching() });
  const o = holdForLater(z.st, { job: 'organize', gen: 1, ids: [3] }, t0 - 30 * MIN);
  const gz = gate();
  z.r.enginesWait = gz.p;
  const tz = z.jobs.startNow(o.id);
  z.st.set('quiet.all', { phase: 'stopping' });
  gz.open();
  assert.equal(await tz, 'stop_everything');
  assert.deepEqual(z.r.started, []);
  assert.deepEqual(z.after().map((e) => e.id), [o.id]);
  assert.deepEqual(z.done(), []);
});

test('"start now anyway" never keeps the request open on engines that do not answer, and never starts the job after refusing it', async () => {
  for (const job of ['organize', 'move', 'cleanup'] as const) {
    const x = rig({ world: over, enginesWaitMs: 50 });
    const e = job === 'organize' ? holdForLater(x.st, { job, gen: 1, ids: [3] }, t0 - MIN) : job === 'move' ? holdForLater(x.st, { job, kind: 'movie', ids: [2], to: 'fast' }, t0 - MIN) : holdForLater(x.st, { job, items: [{ kind: 'movie', id: 1 }] }, t0 - MIN);
    // Docker wedged: the engines' question is still open.
    const g = gate();
    x.r.enginesWait = g.p;
    const before = x.after();
    const asked = Date.now();
    assert.equal(await x.jobs.startNow(e.id), 'engines', job);
    assert.ok(Date.now() - asked < 2000, `${job}: answered within the limit`);
    assert.deepEqual(x.after(), before, `${job}: the entry untouched`);
    assert.deepEqual(x.done(), [], job);
    // The answer comes later: nothing is started by it.
    g.open();
    await new Promise((r) => setTimeout(r, 20));
    await x.jobs.settled();
    assert.deepEqual(x.r.started, [], `${job}: no start after the refusal`);
    assert.deepEqual(x.after(), before, job);
    assert.deepEqual(x.done(), [], job);
  }
  // An answer in time starts the job, and leaves no timer running behind it.
  const y = rig({ world: over, enginesWaitMs: 60_000 });
  const m = holdForLater(y.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - MIN);
  const timers = () => process.getActiveResourcesInfo().filter((k) => k === 'Timeout').length;
  const was = timers();
  assert.equal(await y.jobs.startNow(m.id), true);
  await y.jobs.settled();
  assert.equal(timers(), was, 'the limit\'s timer is cleared once the engines have answered');
  assert.deepEqual(y.r.started, [`move ${m.id}`]);
});

test('the runner waits for engines that do not answer no longer than "start now anyway" does: the list stays untouched, the next round asks again, and a late answer starts nothing', async () => {
  const x = rig({ world: over, enginesWaitMs: 50 });
  const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 10 * MIN);
  // Docker wedged: the engines' question stays open.
  const g = gate();
  x.r.enginesWait = g.p;
  const before = x.after();
  const asked = Date.now();
  let limit: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([x.jobs.run(t0).then(() => 'ended'), new Promise((r) => (limit = setTimeout(() => r('still running'), 2000)))]);
  clearTimeout(limit);
  assert.equal(ended, 'ended', 'the round ends within the limit');
  assert.ok(Date.now() - asked < 2000);
  assert.deepEqual(x.after(), before, 'the entry untouched');
  assert.deepEqual(x.done(), []);
  // The runner is free again: the next round asks the engines again (still no answer).
  await x.jobs.run(t0 + 30_000);
  assert.equal(x.r.enginesAsked, 2, 'the next round asked again');
  // The late answers come: nothing is started by them.
  g.open();
  await new Promise((r) => setTimeout(r, 20));
  await x.jobs.settled();
  assert.deepEqual(x.r.started, []);
  assert.deepEqual(x.after(), before);
  // A round that gets its answer starts the move.
  await x.round(t0 + 60_000);
  assert.deepEqual(x.r.started, [`move ${m.id}`]);
});

test('"start now anyway" asks the engines nothing for an entry that is gone or held by something else', async () => {
  const x = rig({ world: { ...watching(), 'quiet.all': { phase: 'stopped' } } });
  const m = holdForLater(x.st, { job: 'move', kind: 'movie', ids: [2], to: 'fast' }, t0 - 30 * MIN);
  assert.equal(await x.jobs.startNow('nothing'), false);
  assert.equal(await x.jobs.startNow(m.id), 'stop_everything');
  assert.equal(x.r.enginesAsked, 0);
});

test('a cleanup that waited and could not move every title says which refusals kept them, each once, five at most', async () => {
  const x = rig({ world: over });
  const codes = ['disk_not_connected', 'move_running', 'disk_not_connected', 'outside_library', 'not_found', 'delete_unconfirmed', 'folder_not_moved', 'x'];
  const s = jobStarters({
    organizer: { apply: () => {} },
    disks: { move: async () => {} },
    cleanup: async (items) => ({ results: [{ ok: true }, ...items.map((_, i) => ({ ok: false, error: codes[i] }))] }),
  });
  x.r.cleanup = async (e) => (await s.cleanup(e as never)) as never;
  const { id } = holdForLater(x.st, { job: 'cleanup', items: codes.map((_, i) => ({ kind: 'movie' as const, id: i + 1 })) }, t0 - 10 * MIN);
  await x.round(t0);
  assert.deepEqual(x.jobs.lists().done, [
    { id, job: 'cleanup', at: new Date(t0).toISOString(), outcome: 'started', summary: { ok: 1, failed: 8 }, errors: ['disk_not_connected', 'move_running', 'outside_library', 'not_found', 'delete_unconfirmed'] },
  ]);
  // Every title moved: no errors.
  const y = rig({ world: over });
  holdForLater(y.st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, t0 - 10 * MIN);
  await y.round(t0);
  assert.equal(y.jobs.lists().done[0].errors, undefined);
});

test('a viewing or Stop everything that starts while the runner waits for the engines keeps the job waiting', async () => {
  for (const [why, meanwhile] of [
    ['a viewing', (st: ReturnType<typeof store>) => st.set('viewing.state', watching(t0)['viewing.state'])],
    ['Stop everything', (st: ReturnType<typeof store>) => st.set('quiet.all', { phase: 'stopping' })],
  ] as const) {
    const st = store(over);
    const { id } = holdForLater(st, { job: 'move', kind: 'movie', ids: [1], to: 'fast' }, t0 - 10 * MIN);
    const started: string[] = [];
    const jobs = viewingJobs({
      state: st,
      settings: { get: () => ({ viewing: { enabled: true, up: 512000, down: 2097152 } }) } as never,
      // Saved by the detection round (or a tap) while Docker is asked.
      engines: async () => (meanwhile(st), { phase: 'ready' }),
      uptimeS: () => 3600,
      now: () => t0,
      log: () => {},
      movesRunning: () => false,
      starters: { organize: () => {}, move: async (e) => void started.push(e.id), cleanup: async () => ({}) },
    });
    await jobs.run(t0);
    await jobs.settled();
    assert.deepEqual(started, [], why);
    assert.deepEqual((st.get<AfterEntry[]>('viewing.after') ?? []).map((e) => e.id), [id], why);
    assert.deepEqual(st.get('viewing.afterDone') ?? [], [], why);
  }
});
