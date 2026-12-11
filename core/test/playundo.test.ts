import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlayUndo, UNDO_MS, type PlexMark, type UndoRec } from '../src/tv/undo.ts';

// Undo of a play on a TV (tv/undo.ts; docs/STATE-MACHINES.md 10.37). Made-up TVs and titles.

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, structuredClone(v));
  }
}

/** Plex's mark of each title, as the fake Plex keeps it; `down`: Plex does not answer. */
function fakePlex(marks: Record<string, PlexMark>) {
  const calls: string[] = [];
  const p = {
    down: false,
    calls,
    marks,
    mark: async (k: string) => (p.down ? null : marks[k] ? { ...marks[k] } : null),
    setOffset: async (k: string, ms: number) => {
      calls.push(`offset ${k} ${ms}`);
      marks[k] = { ...marks[k], viewOffsetMs: ms };
      return true;
    },
    unwatched: async (k: string) => {
      calls.push(`unwatched ${k}`);
      marks[k] = { viewOffsetMs: 0, viewCount: 0 };
      return true;
    },
  };
  return p;
}

function setup(marks: Record<string, PlexMark>, o: { state?: MemState; clock?: { at: number } } = {}) {
  const state = o.state ?? new MemState();
  const clock = o.clock ?? { at: 1_700_000_000_000 };
  const plex = fakePlex(marks);
  const u = new PlayUndo({ state: state as never, plex, now: () => clock.at, settleMs: 0, markMs: 50 });
  const did: string[] = [];
  // The LG way as the fakes see it: stops the play; turns the TV off when the play turned it on.
  u.way('tv', async (rec: UndoRec) => {
    did.push(`stop ${rec.target}`);
    if (rec.wasOff) did.push(`off ${rec.target}`);
    // While the play is stopped, the TV's last report moves Plex's place a few seconds on.
    if (marks[rec.ratingKey]) marks[rec.ratingKey] = { viewOffsetMs: marks[rec.ratingKey].viewOffsetMs + 9_000, viewCount: marks[rec.ratingKey].viewCount };
    return { stopped: 'yes', off: rec.wasOff ? 'yes' : 'not_needed' };
  });
  return { u, state, clock, plex, did };
}

test('an Undo within 10 seconds stops the play, turns off the TV the play turned on, and puts Plex\'s place back as it was before the tap', async () => {
  const { u, plex, did, clock } = setup({ '501': { viewOffsetMs: 41 * 60_000, viewCount: 0 } });
  const id = (await u.begin('tv', 'lg:made-up-den', '501'))!;
  u.note(id, { wasOff: true, player: 'player-den' });
  assert.ok(u.opened(id));
  // The play went on for a while and Plex was told a later place.
  plex.marks['501'] = { viewOffsetMs: 41 * 60_000 + 30_000, viewCount: 0 };
  clock.at += UNDO_MS - 500;
  assert.deepEqual(u.undo(id), { ok: true, phase: 'undoing' });
  await u.idle();
  assert.deepEqual(did, ['stop lg:made-up-den', 'off lg:made-up-den']);
  assert.deepEqual(plex.marks['501'], { viewOffsetMs: 41 * 60_000, viewCount: 0 });
  assert.deepEqual(u.view(id), { phase: 'done', end: { stopped: 'yes', off: 'yes', plex: 'put_back' } });
});

test('a TV that was already on is only stopped, never turned off', async () => {
  const { u, did } = setup({ '502': { viewOffsetMs: 0, viewCount: 0 } });
  const id = (await u.begin('tv', 'lg:made-up-study', '502'))!;
  u.note(id, { wasOff: false, player: 'player-study' });
  u.opened(id);
  u.undo(id);
  await u.idle();
  assert.deepEqual(did, ['stop lg:made-up-study']);
  assert.equal(u.view(id)?.end?.off, 'not_needed');
});

test('an Undo after the 10 seconds is refused politely, and nothing is stopped', async () => {
  const { u, did, clock } = setup({ '503': { viewOffsetMs: 0, viewCount: 0 } });
  const id = (await u.begin('tv', 'lg:made-up-den', '503'))!;
  u.opened(id);
  clock.at += UNDO_MS + 20_000;
  assert.deepEqual(u.undo(id), { ok: false, error: 'too_late' });
  await u.idle();
  assert.deepEqual(did, []);
});

test('a play the page was never answered for (it failed) offers no Undo', async () => {
  const { u, did } = setup({ '504': { viewOffsetMs: 0, viewCount: 0 } });
  const id = (await u.begin('tv', 'lg:made-up-den', '504'))!;
  assert.deepEqual(u.undo(id), { ok: false, error: 'too_late' });
  assert.deepEqual(u.undo('no-such-record'), { ok: false, error: 'not_found' });
  assert.deepEqual(did, []);
});

test('a second Undo tap, or one from another device, joins the first: the play is stopped once', async () => {
  const { u, did } = setup({ '505': { viewOffsetMs: 0, viewCount: 0 } });
  const id = (await u.begin('tv', 'lg:made-up-den', '505'))!;
  u.opened(id);
  assert.deepEqual(u.undo(id), { ok: true, phase: 'undoing' });
  assert.deepEqual(u.undo(id), { ok: true, phase: 'undoing' });
  await u.idle();
  assert.deepEqual(u.undo(id), { ok: true, phase: 'done', end: { stopped: 'yes', off: 'not_needed', plex: 'put_back' } });
  assert.deepEqual(did, ['stop lg:made-up-den']);
});

test('the record of a play is saved before the play goes out: an Undo after a Core restart within the 10 seconds still stops it and turns the TV off', async () => {
  const state = new MemState();
  const clock = { at: 1_700_000_000_000 };
  const first = setup({ '506': { viewOffsetMs: 0, viewCount: 0 } }, { state, clock });
  const id = (await first.u.begin('tv', 'lg:made-up-den', '506'))!;
  first.u.note(id, { wasOff: true, player: 'player-den' });
  first.u.opened(id);
  // Core restarts: a new instance reads what was saved.
  clock.at += 4000;
  const after = setup({ '506': { viewOffsetMs: 0, viewCount: 0 } }, { state, clock });
  assert.deepEqual(after.u.undo(id), { ok: true, phase: 'undoing' });
  await after.u.idle();
  assert.deepEqual(after.did, ['stop lg:made-up-den', 'off lg:made-up-den']);
});

test('an Undo cut off by a restart is carried on after it', async () => {
  const state = new MemState();
  const clock = { at: 1_700_000_000_000 };
  const first = setup({ '507': { viewOffsetMs: 0, viewCount: 0 } }, { state, clock });
  const id = (await first.u.begin('tv', 'lg:made-up-den', '507'))!;
  first.u.opened(id);
  // Saved as running, then Core went away before its run (the way is never reached here).
  const rec = state.get<Record<string, UndoRec>>('tv.undo')![id];
  state.set('tv.undo', { [id]: { ...rec, phase: 'undoing' } });
  const after = setup({ '507': { viewOffsetMs: 0, viewCount: 0 } }, { state, clock });
  after.u.recover();
  await after.u.idle();
  assert.deepEqual(after.did, ['stop lg:made-up-den']);
  assert.equal(after.u.view(id)?.phase, 'done');
});

test('when Plex\'s place could not be read before the tap, Undo still stops the play and turns the TV off, and says the place was not put back', async () => {
  const { u, plex, did } = setup({ '508': { viewOffsetMs: 12 * 60_000, viewCount: 0 } });
  plex.down = true;
  const id = (await u.begin('tv', 'lg:made-up-den', '508'))!;
  plex.down = false;
  u.note(id, { wasOff: true });
  u.opened(id);
  u.undo(id);
  await u.idle();
  assert.deepEqual(did, ['stop lg:made-up-den', 'off lg:made-up-den']);
  assert.deepEqual(u.view(id)?.end, { stopped: 'yes', off: 'yes', plex: 'not_known' });
  assert.deepEqual(plex.calls, []);
});

test('a title unwatched before is made unwatched again with its old place; a title watched before gets its old place back and its count of views is never touched', async () => {
  const a = setup({ '509': { viewOffsetMs: 0, viewCount: 0 } });
  const ia = (await a.u.begin('tv', 'lg:made-up-den', '509'))!;
  a.u.opened(ia);
  // The play ran to the credits and Plex marked it watched.
  a.plex.marks['509'] = { viewOffsetMs: 0, viewCount: 1 };
  a.u.undo(ia);
  await a.u.idle();
  assert.deepEqual(a.plex.calls, ['unwatched 509']);
  assert.equal(a.u.view(ia)?.end?.plex, 'put_back');

  const b = setup({ '510': { viewOffsetMs: 20 * 60_000, viewCount: 2 } });
  const ib = (await b.u.begin('tv', 'lg:made-up-den', '510'))!;
  b.u.opened(ib);
  b.plex.marks['510'] = { viewOffsetMs: 21 * 60_000, viewCount: 2 };
  b.u.undo(ib);
  await b.u.idle();
  assert.deepEqual(b.plex.calls, [`offset 510 ${20 * 60_000}`]);
  assert.equal(b.u.view(ib)?.end?.plex, 'put_back');
});

test('another play asked on the same TV after the tap: Undo leaves that play alone', async () => {
  const { u, did, clock } = setup({ '511': { viewOffsetMs: 0, viewCount: 0 }, '512': { viewOffsetMs: 0, viewCount: 0 } });
  const id = (await u.begin('tv', 'lg:made-up-den', '511'))!;
  u.opened(id);
  clock.at += 2000;
  await u.begin('tv', 'lg:made-up-den', '512');
  u.undo(id);
  await u.idle();
  assert.deepEqual(did, []);
  assert.equal(u.view(id)?.end?.stopped, 'newer_play');
});

test('State now has a line for Undo of a play, and marks an Undo that has been running for over 5 minutes', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const { u, state, clock } = setup({ '513': { viewOffsetMs: 0, viewCount: 0 } });
  const line = () => stateNow({ now: clock.at, get: (k: string) => state.get(k), holds: [], engines: { phase: 'ready' } } as never).find((l) => l.machine === 'Undo of a play');
  assert.equal(line(), undefined);
  const id = (await u.begin('tv', 'lg:made-up-den', '513'))!;
  u.opened(id);
  assert.equal(line()?.state, 'Undo offered for 1 play');
  const rec = state.get<Record<string, UndoRec>>('tv.undo')![id];
  state.set('tv.undo', { [id]: { ...rec, phase: 'undoing' } });
  clock.at += 6 * 60_000;
  assert.equal(line()?.state, 'undoing 1 play');
  assert.match(line()!.broken!.join(), /running for over 5 minutes/);
});
