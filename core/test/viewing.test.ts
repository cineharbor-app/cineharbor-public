import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { decide, readViewing, viewingHold, NO_VIEWING, type ViewingState, type Reading } from '../src/system/viewing.ts';

const MIN = 60_000;
const t0 = Date.parse('2026-11-10T19:00:00Z');
const UP = 3600; // Core has been up an hour (seconds)
const ON = { enabled: true };

/** A Map-backed state store. */
function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, v)) };
}

type Session = { type?: string; ratingKey?: string; viewOffset?: number; state?: string; machine?: string; playerTitle?: string; userTitle?: string; title?: string };
/** A Plex that answers /status/sessions with these entries (or fails), and counts the asks. */
function plexWith(sessions: Session[] | 'fail') {
  const p = {
    asked: 0,
    sessions,
    raw: async (path: string) => {
      p.asked++;
      assert.equal(path, '/status/sessions');
      if (p.sessions === 'fail') throw new Error('timeout');
      return {
        MediaContainer: {
          size: p.sessions.length,
          Metadata: p.sessions.map((s) => ({
            type: s.type ?? 'movie',
            ratingKey: s.ratingKey ?? '1',
            title: s.title ?? 'Some Film',
            viewOffset: s.viewOffset,
            Player: { state: s.state ?? 'playing', machineIdentifier: s.machine ?? 'abc', title: s.playerTitle ?? 'Living Room TV' },
            User: { title: s.userTitle ?? 'Somebody' },
          })),
        },
      };
    },
  };
  return p;
}

/** One detection reading with fakes: Plex's sessions, the TV relays, the stored world. */
import type { RelayLine } from '../src/system/viewing.ts';
async function read(o: { plex?: ReturnType<typeof plexWith> | null; relays?: RelayLine[]; world?: Record<string, unknown>; frozen?: ViewingState['frozen']; now?: number }) {
  return readViewing({ get: store(o.world).get, plex: (o.plex === undefined ? plexWith([]) : o.plex) as never, relays: () => o.relays ?? [], frozen: o.frozen ?? {}, now: o.now ?? t0 });
}

const reading = (seen: Reading['seen'], players = seen === 'playing' || seen === 'paused' ? 1 : 0): Reading => ({ seen, players });

/** Drives decide() every 30 s with the readings `at(t)` gives, from `from` to `to`; returns when it went off (or null). */
function drive(prev: ViewingState, at: (t: number) => Reading['seen'], from: number, to: number, uptimeAt = (_t: number) => UP) {
  let s = prev;
  for (let t = from; t <= to; t += 30_000) {
    const was = s.on;
    s = decide(s, reading(at(t)), ON, uptimeAt(t), t);
    if (was && !s.on) return { s, offAt: t };
  }
  return { s, offAt: null as number | null };
}

test('a film that starts playing turns viewing mode on at the first sighting', async () => {
  const r = await read({ plex: plexWith([{ viewOffset: 1000 }]) });
  assert.equal(r.seen, 'playing');
  const s = decide(NO_VIEWING, r, ON, UP, t0);
  assert.equal(s.on, true);
  assert.equal(s.since, t0);
  assert.equal(s.seenAt, t0);
  assert.equal(s.playingAt, t0);
  assert.deepEqual(s.read, { at: t0, seen: 'playing', players: 1 });
});

test('a film left paused since yesterday does not turn viewing mode on', async () => {
  const r = await read({ plex: plexWith([{ state: 'paused', viewOffset: 5000 }]) });
  assert.equal(r.seen, 'paused');
  const { s, offAt } = drive(NO_VIEWING, () => 'paused', t0, t0 + 60 * MIN);
  assert.equal(s.on, false);
  // Never on at any round (an "on" ended by the 30-minute pause rule would also end off).
  assert.equal(decide(NO_VIEWING, reading('paused'), ON, UP, t0).on, false);
  assert.equal(offAt, null);
  // Nor does a Plex that does not answer, or nobody.
  assert.equal(decide(NO_VIEWING, reading('unknown'), ON, UP, t0).on, false);
  assert.equal(decide(NO_VIEWING, reading('nobody'), ON, UP, t0).on, false);
});

test('a ten-minute pause keeps viewing mode on; a pause of over thirty minutes lets it end two minutes later', () => {
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0);
  // Paused from t0 + 30 s for ten minutes, then playing again: never off.
  const short = drive(on, (t) => (t < t0 + 10 * MIN ? 'paused' : 'playing'), t0 + 30_000, t0 + 20 * MIN);
  assert.equal(short.offAt, null);
  assert.equal(short.s.on, true);
  // Paused for good from t0 + 30 s: kept for 30 minutes after the last playing reading, off two minutes later.
  const long = drive(on, () => 'paused', t0 + 30_000, t0 + 60 * MIN);
  // The last pause that keeps it is at +29.5 min (under 30 minutes after the last playing reading).
  assert.equal(long.offAt, t0 + 31.5 * MIN);
  assert.equal(long.s.endedAt, long.offAt);
  assert.equal(long.s.since, null);
});

test('viewing mode ends two minutes after the last sighting, not before', () => {
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0);
  const r = drive(on, () => 'nobody', t0 + 30_000, t0 + 10 * MIN);
  assert.equal(r.offAt, t0 + 2 * MIN);
  // A sighting in between starts the two minutes again.
  const again = drive(on, (t) => (t === t0 + 90_000 ? 'playing' : 'nobody'), t0 + 30_000, t0 + 10 * MIN);
  assert.equal(again.offAt, t0 + 90_000 + 2 * MIN);
});

test('Plex not answering changes nothing for ten minutes, then ends viewing mode', () => {
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0);
  const r = drive(on, () => 'unknown', t0 + 30_000, t0 + 30 * MIN);
  assert.equal(r.offAt, t0 + 10 * MIN);
  // Meanwhile it says since when Plex has not answered.
  const mid = drive(on, () => 'unknown', t0 + 30_000, t0 + 5 * MIN).s;
  assert.equal(mid.on, true);
  assert.equal(mid.unknownSince, t0 + 30_000);
  assert.equal(mid.seenAt, t0);
  // An answer clears it.
  assert.equal(decide(mid, reading('playing'), ON, UP, t0 + 6 * MIN).unknownSince, null);
});

test('a TV started with "Watch on TV" counts before Plex lists it (a relay with no reading yet)', async () => {
  const r = await read({ plex: plexWith([]), relays: [{ playerId: 'tv1', paused: false }] });
  assert.deepEqual({ seen: r.seen, players: r.players }, { seen: 'playing', players: 1 });
});

test('a paused TV followed again by the watcher does not start viewing mode before its first look', async () => {
  // The relay has no reading yet and was not made by a play: neither playing nor paused, and its own stale
  // session in Plex (CineHarbor's last report for it, "playing") is still not counted.
  const tv = { playerId: 'tv1', paused: false, pending: true };
  const r = await read({ plex: plexWith([{ machine: 'cineharbor-tv-tv1', viewOffset: 50 * MIN }]), relays: [tv] });
  assert.deepEqual({ seen: r.seen, players: r.players }, { seen: 'nobody', players: 0 });
  assert.equal(decide(NO_VIEWING, r, ON, UP, t0).on, false);
  // Plex silent: it tells nothing either.
  assert.equal((await read({ plex: plexWith('fail'), relays: [tv] })).seen, 'unknown');
  // Another player still counts as it says.
  assert.equal((await read({ plex: plexWith([{ machine: 'phone', viewOffset: 1 }]), relays: [tv] })).seen, 'playing');
  // A viewing that is on is kept on by the usual rules meanwhile (a pending TV does not end it at once).
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0 - 30_000);
  assert.equal(decide(on, r, ON, UP, t0).on, true);
});

test('a followed TV is frozen like a Plex session, by its own key; one still being brought to its saved place, or with no reading, is not', async () => {
  const tv = { playerId: 'tv1', paused: false, pending: false, ratingKey: '9', time: 42_000 };
  let frozen: ViewingState['frozen'] = {};
  const seen: string[] = [];
  for (let t = t0; t <= t0 + 5 * MIN; t += 30_000) {
    const r = await read({ plex: plexWith([]), relays: [tv], frozen, now: t });
    frozen = r.frozen;
    seen.push(r.seen);
  }
  assert.deepEqual([seen.at(-2), seen.at(-1)], ['playing', 'paused']);
  assert.deepEqual(frozen, { 'cineharbor-tv-tv1:9': { offset: 42_000, since: t0 } });
  // Plex silent meanwhile: the TV's own reading still counts, frozen or not, and what was known is kept.
  const silent = await read({ plex: plexWith('fail'), relays: [tv], frozen, now: t0 + 6 * MIN });
  assert.deepEqual({ seen: silent.seen, frozen: silent.frozen }, { seen: 'unknown', frozen });
  const moving = await read({ plex: plexWith('fail'), relays: [{ ...tv, time: 50_000 }], frozen, now: t0 + 6 * MIN });
  assert.equal(moving.seen, 'playing');
  // No position handed out (no reading yet from a play, or a jump under way): playing, as before.
  for (const r of [{ playerId: 'tv1', paused: false, pending: false }]) {
    let f: ViewingState['frozen'] = {};
    let last = '';
    for (let t = t0; t <= t0 + 10 * MIN; t += 30_000) {
      const x = await read({ plex: plexWith([]), relays: [r], frozen: f, now: t });
      f = x.frozen;
      last = x.seen;
    }
    assert.equal(last, 'playing');
  }
});

test('a TV still being brought to its saved place counts as playing, even while Plex lists it as paused', async () => {
  // The relay says playing (it is jumping); CineHarbor's own report to Plex for that TV says paused.
  const r = await read({ plex: plexWith([{ state: 'paused', machine: 'cineharbor-tv-tv1', viewOffset: 0 }]), relays: [{ playerId: 'tv1', paused: false }] });
  assert.equal(r.seen, 'playing');
});

test('a relay that plays while Plex does not answer keeps viewing mode on', async () => {
  const r = await read({ plex: plexWith('fail'), relays: [{ playerId: 'tv1', paused: false }] });
  assert.equal(r.seen, 'playing');
  // A paused relay with Plex silent tells nothing.
  assert.equal((await read({ plex: plexWith('fail'), relays: [{ playerId: 'tv1', paused: true }] })).seen, 'unknown');
  assert.equal((await read({ plex: plexWith('fail') })).seen, 'unknown');
});

test('an answer from Plex that is not a session list is read as unknown, never nobody, and never throws', async () => {
  const known = { 'abc:1': { offset: 5, since: t0 - MIN } };
  // What http() hands back for an empty body (undefined) or one that is not JSON (the text), and lists of an odd shape.
  for (const answer of [undefined, null, '', '<?xml version="1.0"?><MediaContainer size="1"><Video type="movie"/></MediaContainer>', 42, [], {}, { MediaContainer: 'x' }, { MediaContainer: { Metadata: { type: 'movie' } } }, { MediaContainer: { Metadata: 'x' } }]) {
    const plex = { raw: async () => answer };
    const r = await readViewing({ get: store().get, plex: plex as never, relays: () => [], frozen: known, now: t0 });
    assert.equal(r.seen, 'unknown', JSON.stringify(answer));
    // What was known about frozen sessions is kept, as for a failed read.
    assert.deepEqual(r.frozen, known, JSON.stringify(answer));
    // A followed TV that plays is still a fact.
    const withTv = await readViewing({ get: store().get, plex: plex as never, relays: () => [{ playerId: 'tv1', paused: false }], frozen: {}, now: t0 });
    assert.equal(withTv.seen, 'playing', JSON.stringify(answer));
  }
  // A list with no Metadata at all is nobody (that is how Plex says it when nobody watches).
  assert.equal((await readViewing({ get: store().get, plex: { raw: async () => ({ MediaContainer: { size: 0 } }) } as never, relays: () => [], frozen: {}, now: t0 })).seen, 'nobody');
  // Entries that are not objects are skipped; the good ones still count.
  const mixed = { MediaContainer: { Metadata: [null, 7, 'x', { type: 'movie', ratingKey: '1', viewOffset: 1, Player: { state: 'playing', machineIdentifier: 'abc' } }] } };
  const r = await readViewing({ get: store().get, plex: { raw: async () => mixed } as never, relays: () => [], frozen: {}, now: t0 });
  assert.deepEqual({ seen: r.seen, players: r.players }, { seen: 'playing', players: 1 });
});

test('a session whose position has not moved for five minutes counts as paused, also after a restart', async () => {
  const plex = plexWith([{ viewOffset: 42_000, machine: 'ghost', ratingKey: '9' }]);
  const st = store();
  // One round every 30 s; the stored record carries `frozen` from one round to the next (and across a restart).
  const round = async (now: number) => {
    const prev = st.get<ViewingState>('viewing.state') ?? NO_VIEWING;
    const r = await readViewing({ get: st.get, plex: plex as never, relays: () => [], frozen: prev.frozen, now });
    st.set('viewing.state', decide(prev, r, ON, UP, now));
    return r.seen;
  };
  const seen: string[] = [];
  for (let t = t0; t <= t0 + 5 * MIN; t += 30_000) seen.push(await round(t));
  assert.equal(seen.at(-2), 'playing');
  assert.equal(seen.at(-1), 'paused');
  // Core restarts: only the stored record is left, and the ghost is still a ghost.
  const stored = JSON.parse(JSON.stringify(st.get('viewing.state'))) as ViewingState;
  assert.deepEqual(stored.frozen, { 'ghost:9': { offset: 42_000, since: t0 } });
  const after = await readViewing({ get: st.get, plex: plex as never, relays: () => [], frozen: stored.frozen, now: t0 + 6 * MIN });
  assert.equal(after.seen, 'paused');
  // A position that moves is playing again, and is watched afresh.
  plex.sessions = [{ viewOffset: 50_000, machine: 'ghost', ratingKey: '9' }];
  const moved = await readViewing({ get: st.get, plex: plex as never, relays: () => [], frozen: stored.frozen, now: t0 + 7 * MIN });
  assert.equal(moved.seen, 'playing');
  assert.deepEqual(moved.frozen, { 'ghost:9': { offset: 50_000, since: t0 + 7 * MIN } });
  // A session gone from a good read is dropped; a failed read keeps what was known.
  plex.sessions = [];
  assert.deepEqual((await readViewing({ get: st.get, plex: plex as never, relays: () => [], frozen: moved.frozen, now: t0 + 8 * MIN })).frozen, {});
  plex.sessions = 'fail';
  assert.deepEqual((await readViewing({ get: st.get, plex: plex as never, relays: () => [], frozen: moved.frozen, now: t0 + 8 * MIN })).frozen, moved.frozen);
});

test('a session listed as playing with no position for five minutes counts as paused; one that then reports a position plays', async () => {
  const plex = plexWith([{ machine: 'ghost', ratingKey: '3' }]); // no viewOffset
  let frozen: ViewingState['frozen'] = {};
  const seen: string[] = [];
  for (let t = t0; t <= t0 + 5 * MIN; t += 30_000) {
    const r = await readViewing({ get: store().get, plex: plex as never, relays: () => [], frozen, now: t });
    frozen = r.frozen;
    seen.push(r.seen);
  }
  assert.equal(seen[0], 'playing');
  assert.equal(seen.at(-2), 'playing');
  assert.equal(seen.at(-1), 'paused');
  assert.deepEqual(frozen, { 'ghost:3': { offset: 0, since: t0 } });
  // It reports a position: playing again, watched afresh.
  plex.sessions = [{ machine: 'ghost', ratingKey: '3', viewOffset: 4000 }];
  const r = await readViewing({ get: store().get, plex: plex as never, relays: () => [], frozen, now: t0 + 6 * MIN });
  assert.equal(r.seen, 'playing');
  assert.deepEqual(r.frozen, { 'ghost:3': { offset: 4000, since: t0 + 6 * MIN } });
  // A position that is garbage still cannot be told frozen: taken as it says.
  plex.sessions = [{ machine: 'ghost', ratingKey: '3', viewOffset: 'soon' as never }];
  const g = await readViewing({ get: store().get, plex: plex as never, relays: () => [], frozen: {}, now: t0 + 7 * MIN });
  assert.deepEqual({ seen: g.seen, frozen: g.frozen }, { seen: 'playing', frozen: {} });
});

test('music and photos do not count; a trailer does', async () => {
  assert.equal((await read({ plex: plexWith([{ type: 'track' }, { type: 'photo' }]) })).seen, 'nobody');
  assert.equal((await read({ plex: plexWith([{ type: 'clip', viewOffset: 1 }]) })).seen, 'playing');
  assert.equal((await read({ plex: plexWith([{ type: 'episode', viewOffset: 1 }]) })).seen, 'playing');
  // A player Plex lists as stopped does not count either.
  assert.equal((await read({ plex: plexWith([{ state: 'stopped' }]) })).seen, 'nobody');
  // Buffering is playing.
  assert.equal((await read({ plex: plexWith([{ state: 'buffering', viewOffset: 1 }]) })).seen, 'playing');
});

test('a TV seen both as a relay and as CineHarbor\'s own Plex session counts once', async () => {
  const r = await read({ plex: plexWith([{ machine: 'cineharbor-tv-tv1', viewOffset: 1 }, { machine: 'phone', viewOffset: 1 }]), relays: [{ playerId: 'tv1', paused: false }] });
  assert.deepEqual({ seen: r.seen, players: r.players }, { seen: 'playing', players: 2 });
});

test('viewing mode does not end in the first ninety seconds after a restart', () => {
  // Stored before the restart: on, last seen five minutes ago (Core was down meanwhile).
  const prev = decide(NO_VIEWING, reading('playing'), ON, UP, t0 - 5 * MIN);
  assert.equal(decide(prev, reading('nobody'), ON, 45, t0).on, true);
  assert.equal(decide(prev, reading('nobody'), ON, 75, t0 + 30_000).on, true);
  // Plex silent for over ten minutes since the last sighting, with rounds running till the restart: still waits for 90 s.
  const silent = decide(prev, reading('unknown'), ON, UP, t0 - 30_000);
  assert.equal(decide(silent, reading('unknown'), ON, 75, t0 + 6 * MIN).on, true);
  assert.equal(decide(prev, reading('nobody'), ON, 105, t0 + 60_000).on, false);
  // A start is allowed right away.
  assert.equal(decide(NO_VIEWING, reading('playing'), ON, 45, t0).on, true);
});

test('switching viewing mode off in Settings ends it in the same round', () => {
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0);
  const off = decide(on, reading('playing'), { enabled: false }, 30, t0 + 30_000);
  assert.equal(off.on, false);
  assert.equal(off.since, null);
  assert.equal(off.endedAt, t0 + 30_000);
  // Switched off, a playing film does not turn it on.
  assert.equal(decide(off, reading('playing'), { enabled: false }, UP, t0 + 60_000).on, false);
  assert.equal(decide(off, reading('playing'), { enabled: false }, UP, t0 + 60_000).endedAt, t0 + 30_000);
});

test('the Mac waking hours later ends viewing mode at the first answer', () => {
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0);
  assert.equal(decide(on, reading('nobody'), ON, UP, t0 + 5 * 60 * MIN).on, false);
  assert.equal(decide(on, reading('unknown'), ON, UP, t0 + 5 * 60 * MIN).on, false);
  assert.equal(decide(on, reading('paused'), ON, UP, t0 + 5 * 60 * MIN).on, false);
});

test('a clock set back ends viewing mode two minutes after the viewing ended, and a pause keeps it thirty minutes, not more', async () => {
  const on: ViewingState = { ...NO_VIEWING, on: true, since: t0 - 20 * MIN, seenAt: t0, playingAt: t0 };
  // The clock goes back one hour right after the last sighting; nobody watches from then on.
  const back = t0 - 60 * MIN;
  assert.equal(drive(on, () => 'nobody', back + 30_000, back + 30 * MIN).offAt, back + 30_000 + 2 * MIN);
  // Plex silent after the clock went back: ten minutes, as always.
  assert.equal(drive(on, () => 'unknown', back + 30_000, back + 30 * MIN).offAt, back + 30_000 + 10 * MIN);
  // Paused after the clock went back: the thirty minutes count from the jump, then the usual two.
  assert.equal(drive(on, () => 'paused', back + 30_000, back + 60 * MIN).offAt, back + 32 * MIN);
  // A viewing that goes on: its start is never later than now, so the six-hour hold counts from the jump at most.
  assert.equal(decide(on, reading('playing'), ON, UP, back + 30_000).since, back + 30_000);
  // A session last seen unmoving before the jump is frozen five minutes after it, not an hour and five minutes.
  const plex = plexWith([{ viewOffset: 42_000, machine: 'ghost', ratingKey: '9' }]);
  const first = await readViewing({ get: store().get, plex: plex as never, relays: () => [], frozen: { 'ghost:9': { offset: 42_000, since: t0 } }, now: back });
  assert.deepEqual(first.frozen, { 'ghost:9': { offset: 42_000, since: back } });
  assert.equal((await readViewing({ get: store().get, plex: plex as never, relays: () => [], frozen: first.frozen, now: back + 5 * MIN })).seen, 'paused');
});

test('a viewing that begins after hours with no reading starts its own clock and its jobs are held', () => {
  // The film was paused and the Mac slept (or Core stayed down): no round ran, the record still says "on".
  const before: ViewingState = { ...NO_VIEWING, on: true, since: t0, seenAt: t0 + 10 * MIN, playingAt: t0 + 5 * MIN, read: { at: t0 + 10 * MIN, seen: 'paused', players: 1 } };
  const next = t0 + 23 * 60 * MIN;
  const settings = { get: () => ({ viewing: { enabled: true, up: 512000, down: 2097152 } }) } as never;
  for (const uptime of [UP, 45]) {
    // A film that starts then is a new viewing, with its own start, whatever Core's uptime.
    const s = decide(before, reading('playing'), ON, uptime, next);
    assert.deepEqual({ on: s.on, since: s.since, seenAt: s.seenAt, playingAt: s.playingAt, unknownSince: s.unknownSince }, { on: true, since: next, seenAt: next, playingAt: next, unknownSince: null }, `uptime ${uptime}`);
    assert.equal(viewingHold(store({ 'viewing.state': s }), settings, next + MIN), true);
    // Anything else ends the old one at once, also in Core's first 90 s.
    for (const seen of ['paused', 'nobody', 'unknown'] as const) {
      const e = decide(before, reading(seen), ON, uptime, next);
      assert.deepEqual({ on: e.on, since: e.since, endedAt: e.endedAt }, { on: false, since: null, endedAt: next }, `${seen}, uptime ${uptime}`);
    }
  }
  // With no stored reading at all, the last sighting tells the age.
  const noRead = { ...before, read: null };
  assert.equal(decide(noRead, reading('playing'), ON, 45, next).since, next);
  // A short gap (an ordinary restart) carries the same viewing on.
  const short = decide(before, reading('playing'), ON, 45, t0 + 15 * MIN);
  assert.equal(short.since, t0);
});

test('no Plex connected: viewing mode never goes on', async () => {
  const r = await read({ plex: null });
  assert.equal(r.seen, 'nobody');
  assert.equal(decide(NO_VIEWING, r, ON, UP, t0).on, false);
});

test('no device or account name is stored', async () => {
  const st = store();
  const plex = plexWith([{ viewOffset: 1, playerTitle: 'Bedroom TV', userTitle: 'Grandma', title: 'A Film Title' }, { state: 'paused', playerTitle: 'Kitchen iPad', userTitle: 'Friend' }]);
  const r = await readViewing({ get: st.get, plex: plex as never, relays: () => [{ playerId: 'tv7', paused: false }], frozen: {}, now: t0 });
  st.set('viewing.state', decide(NO_VIEWING, r, ON, UP, t0));
  const text = JSON.stringify([...st.mem.entries()]);
  for (const name of ['Bedroom', 'Grandma', 'Film Title', 'Kitchen', 'Friend', 'title']) assert.ok(!text.includes(name), `${name} stored: ${text}`);
});

test('heavy jobs are held only while viewing mode is on and switched on, for six hours at most, from the store alone', () => {
  const settings = (enabled: boolean) => ({ get: () => ({ viewing: { enabled, up: 512000, down: 2097152 } }) });
  const on = decide(NO_VIEWING, reading('playing'), ON, UP, t0);
  assert.equal(viewingHold(store({ 'viewing.state': on }) as never, settings(true) as never, t0 + MIN), true);
  assert.equal(viewingHold(store() as never, settings(true) as never, t0), false);
  assert.equal(viewingHold(store({ 'viewing.state': on }) as never, settings(false) as never, t0 + MIN), false);
  assert.equal(viewingHold(store({ 'viewing.state': on }) as never, settings(true) as never, t0 + 6 * 60 * MIN - 1), true);
  assert.equal(viewingHold(store({ 'viewing.state': on }) as never, settings(true) as never, t0 + 6 * 60 * MIN), false);
  // Right after a restart: the record as it comes back from the database.
  assert.equal(viewingHold(store({ 'viewing.state': JSON.parse(JSON.stringify(on)) }) as never, settings(true) as never, t0 + 10_000), true);
  const off = decide(on, reading('nobody'), ON, UP, t0 + 3 * MIN);
  assert.equal(viewingHold(store({ 'viewing.state': off }) as never, settings(true) as never, t0 + 3 * MIN), false);
});

// ---------------------------------------------------------------------------------------------------
// Plex's own work during a viewing.

import { stopPlexWork, newPlexWorkMemory } from '../src/system/viewingplex.ts';
import { NIGHT_TASKS } from '../src/plex/quiet.ts';

/** A Plex with only what the Plex step may use: no setPrefs, no timeline report, no "stop every task". */
function workPlex(o: { activities?: { uuid: string; type: string; title: string; cancellable: boolean }[] | 'fail'; prefs?: Record<string, string> | 'fail'; running?: string[] } = {}) {
  const p = {
    cancelled: [] as string[],
    stopped: [] as string[],
    prefsAsked: 0,
    activities: async () => {
      if (o.activities === 'fail') throw new Error('timeout');
      return o.activities ?? [];
    },
    cancelActivity: async (uuid: string) => {
      p.cancelled.push(uuid);
      if (uuid.startsWith('gone')) throw new Error('HTTP 404');
    },
    stopButlerTask: async (name: string) => {
      p.stopped.push(name);
      if (!(o.running ?? []).includes(name)) throw new Error('HTTP 404');
    },
    prefs: async () => {
      p.prefsAsked++;
      if (o.prefs === 'fail') throw new Error('timeout');
      return o.prefs ?? { ButlerStartHour: '2', ButlerEndHour: '5' };
    },
  };
  return p;
}
const act = (uuid: string, type: string, cancellable = true) => ({ uuid, type, title: `${type} on Some Film`, cancellable });

test('only media.generate jobs are cancelled; scans, metadata refreshes, the database backup and the butler run are left alone', async () => {
  const plex = workPlex({
    activities: [
      act('a', 'media.generate.intros'),
      act('b', 'media.generate.bif'),
      act('c', 'media.generate.credits', false),
      act('gone1', 'media.generate.chapter.thumbs'),
      act('d', 'library.update.section'),
      act('e', 'library.refresh.items'),
      act('f', 'general.database.backup'),
      act('g', 'butler'),
      act('h', 'provider.subscriptions.process'),
      act('i', 'media.analyze'),
    ],
  });
  const logs: string[] = [];
  const r = await stopPlexWork(plex as never, t0, newPlexWorkMemory(), (m) => void logs.push(m), t0, 13);
  assert.deepEqual(plex.cancelled, ['a', 'b', 'gone1']);
  assert.deepEqual(r.jobs, ['media.generate.intros', 'media.generate.bif']);
  // The log names Plex's kinds of work, never the title it works on.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /media\.generate\.intros/);
  assert.ok(!logs[0].includes('Some Film'));
});

test('a viewing changes no Plex setting and never stops every task at once', async () => {
  const plex = workPlex({ activities: [act('a', 'media.generate.intros')], running: ['DeepMediaAnalysis'] });
  const mem = newPlexWorkMemory();
  for (let i = 0; i < 10; i++) await stopPlexWork(plex as never, t0 + i * 30_000, mem, () => {}, t0, 3);
  assert.ok(plex.stopped.length > 0);
  // Only nightly tasks by their own names: never the empty name ("DELETE /butler" stops everything, the database backup too).
  for (const name of plex.stopped) assert.ok(NIGHT_TASKS.includes(name), name);
  assert.ok(!('setPrefs' in plex));
});

test('nightly tasks are stopped by name only in Plex\'s nightly hours, every two minutes', async () => {
  const at = async (hour: number, prefs?: Record<string, string> | 'fail') => {
    const plex = workPlex({ prefs, running: ['RefreshLibraries'] });
    const r = await stopPlexWork(plex as never, t0, newPlexWorkMemory(), () => {}, t0, hour);
    return { plex, r };
  };
  assert.deepEqual((await at(13)).plex.stopped, []);
  assert.deepEqual((await at(3)).plex.stopped, NIGHT_TASKS);
  assert.deepEqual((await at(3)).r.tasks, ['RefreshLibraries']);
  // Up to two hours after the nightly hours (a task that began late runs on).
  assert.deepEqual((await at(6)).plex.stopped, NIGHT_TASKS);
  assert.deepEqual((await at(8)).plex.stopped, []);
  // Plex's hours not known: every hour counts.
  assert.deepEqual((await at(13, 'fail')).plex.stopped, NIGHT_TASKS);
  // Every two minutes, and Plex's hours are read once.
  const plex = workPlex();
  const mem = newPlexWorkMemory();
  for (let i = 0; i <= 4; i++) await stopPlexWork(plex as never, t0 + i * 30_000, mem, () => {}, t0, 3);
  assert.equal(plex.stopped.length, 2 * NIGHT_TASKS.length);
  assert.equal(plex.prefsAsked, 1);
});

test('Plex not answering stops nothing and is said once per viewing', async () => {
  const plex = workPlex({ activities: 'fail' });
  const mem = newPlexWorkMemory();
  const logs: string[] = [];
  for (let i = 0; i < 6; i++) await stopPlexWork(plex as never, t0 + i * 30_000, mem, (m) => void logs.push(m), t0, 13);
  assert.deepEqual(plex.cancelled, []);
  assert.deepEqual(logs, ['Viewing: Plex did not answer; its background work could not be checked']);
  // The next viewing says it again.
  await stopPlexWork(plex as never, t0 + 3 * 3_600_000, mem, (m) => void logs.push(m), t0 + 3 * 3_600_000, 13);
  assert.equal(logs.length, 2);
});

test('a nightly task Plex keeps answering as stopped is logged and counted once per viewing', async () => {
  // A Plex that answers 200 for every task, running or not.
  const plex = workPlex({ running: [...NIGHT_TASKS] });
  const mem = newPlexWorkMemory();
  const logs: string[] = [];
  for (let i = 0; i < 120; i++) await stopPlexWork(plex as never, t0 + i * 30_000, mem, (m) => void logs.push(m), t0, 3);
  assert.equal(plex.stopped.length, 30 * NIGHT_TASKS.length, 'still asked every two minutes');
  assert.equal(logs.length, 1);
  assert.equal(mem.stopped.tasks, NIGHT_TASKS.length);
  // The next viewing: said and counted again.
  const later = t0 + 5 * 3_600_000;
  await stopPlexWork(plex as never, later, mem, (m) => void logs.push(m), later, 3);
  assert.equal(logs.length, 2);
  assert.equal(mem.stopped.tasks, 2 * NIGHT_TASKS.length);
});

test('Plex\'s running work is looked at when the mode turns on, then once a minute', async () => {
  let asked = 0;
  const plex = { ...workPlex(), activities: async () => (asked++, []) };
  const mem = newPlexWorkMemory();
  for (let i = 0; i < 5; i++) await stopPlexWork(plex as never, t0 + i * 30_000, mem, () => {}, t0, 13);
  assert.equal(asked, 3); // at 0, 60 and 120 s
});

// ---------------------------------------------------------------------------------------------------
// The round: detection, then the slow step and the Plex step, each on its own flight.

import { startViewing } from '../src/system/viewing.ts';

/** A fake world for the round: Plex sessions, a qBittorrent, the engines, a clock that moves by hand. */
function roundRig(o: { sessions?: Session[] | 'fail'; world?: Record<string, unknown>; settings?: Record<string, unknown> } = {}) {
  const st = store(o.world);
  const plex = { ...plexWith(o.sessions ?? [{ viewOffset: 1 }]), ...workPlex() };
  const raw = plexWith(o.sessions ?? [{ viewOffset: 1 }]);
  plex.raw = raw.raw;
  const q = {
    calls: [] as string[],
    hang: false,
    prefs: { up_limit: 0, dl_limit: 0, alt_up_limit: 10240, alt_dl_limit: 10240, scheduler_enabled: false } as Record<string, unknown>,
    mode: 0,
    preferences: async () => {
      q.calls.push('prefs');
      if (q.hang) await new Promise(() => {});
      return { ...q.prefs };
    },
    setPreferences: async (p: Record<string, unknown>) => void (q.calls.push('set'), Object.assign(q.prefs, p)),
    speedLimitsMode: async () => (q.calls.push('mode?'), q.mode),
    setSpeedLimitsMode: async (m: number) => void (q.calls.push(`mode=${m}`), (q.mode = m)),
  };
  const r = {
    st,
    raw,
    plex,
    q,
    now: t0,
    uptime: 3600,
    logs: [] as string[],
    ticks: [] as number[],
    settings: { viewing: { enabled: true, up: 512000, down: 2097152 }, ...o.settings },
  };
  const v = startViewing({
    state: st,
    settings: { get: () => r.settings } as never,
    plex: () => plex as never,
    relays: () => [],
    qbit: () => q as never,
    engines: async () => ({ phase: 'ready', enginesUp: true }),
    log: (m) => void r.logs.push(m),
    jobs: { tick: (now) => void r.ticks.push(now) },
    now: () => r.now,
    uptimeS: () => r.uptime,
    hour: () => 13,
    timers: false,
    // Its own Plex memory: one shared with earlier tests would skip a pass for the wrong reason.
    plexMemory: newPlexWorkMemory(),
  });
  return { ...r, v, r };
}

test('a round saves who is watching, then slows qBittorrent and stops Plex\'s work, and hands the time to the waiting list', async () => {
  const x = roundRig();
  x.plex.activities = async () => [act('a', 'media.generate.intros')];
  await x.v.run();
  await x.v.settled();
  const s = x.st.get<ViewingState>('viewing.state')!;
  assert.equal(s.on, true);
  assert.equal(x.q.mode, 1);
  assert.deepEqual(x.plex.cancelled, ['a']);
  assert.deepEqual(x.ticks, [t0]);
  assert.match(x.logs.join('\n'), /someone is watching \(1 player\(s\)\) — viewing mode on/);
  // The viewing ends: two minutes later the speeds are back.
  x.raw.sessions = [];
  x.r.now = t0 + 2 * MIN;
  x.plex.cancelled.length = 0;
  await x.v.run();
  await x.v.settled();
  assert.equal(x.st.get<ViewingState>('viewing.state')!.on, false);
  assert.equal(x.q.mode, 0);
  assert.equal(x.st.get('viewing.slow'), null);
  assert.deepEqual(x.plex.cancelled, []);
  assert.match(x.logs.join('\n'), /Viewing over — viewing mode off \(watched 2 min\)/);
});

test('a hung qBittorrent does not delay the detection round', async () => {
  const x = roundRig();
  x.q.hang = true;
  await x.v.run(); // the slow step hangs on its first call
  x.raw.sessions = [];
  for (let i = 1; i <= 6; i++) {
    x.r.now = t0 + i * 30_000;
    await x.v.run();
  }
  // Every round ran and saved its reading; the slow step was not started again on top of the hung one.
  const s = x.st.get<ViewingState>('viewing.state')!;
  assert.equal(s.read!.at, t0 + 3 * MIN);
  assert.equal(s.on, false);
  assert.deepEqual(x.q.calls, ['prefs']);
  assert.equal(x.ticks.length, 7);
});

test('a poke during a round runs exactly one more round after it, never two at once', async () => {
  const x = roundRig();
  let release!: () => void;
  let inFlight = 0;
  let most = 0;
  const raw = x.raw.raw;
  x.raw.raw = async (p: string) => {
    inFlight++;
    most = Math.max(most, inFlight);
    if (x.raw.asked === 0) await new Promise<void>((r) => (release = r));
    try {
      return await raw(p);
    } finally {
      inFlight--;
    }
  };
  x.plex.raw = x.raw.raw;
  const first = x.v.run();
  await new Promise((r) => setImmediate(r));
  x.v.poke();
  x.v.poke();
  x.v.poke();
  release();
  await first;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(x.raw.asked, 2);
  assert.equal(most, 1);
});

test('the round never throws out of its timer: a store that fails, or a waiting list that throws, is caught', async () => {
  const x = roundRig();
  const v = startViewing({
    state: { get: () => null, set: () => { throw new Error('disk full'); } } as never,
    settings: { get: () => x.settings } as never,
    plex: () => x.plex as never,
    relays: () => [],
    qbit: () => x.q as never,
    engines: async () => ({ phase: 'ready' }),
    log: () => {},
    jobs: { tick: () => { throw new Error('boom'); } },
    now: () => t0,
    uptimeS: () => 3600,
    timers: false,
  });
  await v.run();
  v.poke();
  await v.settled();
  // And a waiting list that throws does not stop the round's other work.
  const y = roundRig();
  const w = startViewing({
    state: y.st,
    settings: { get: () => y.settings } as never,
    plex: () => y.plex as never,
    relays: () => [],
    qbit: () => y.q as never,
    engines: async () => ({ phase: 'ready' }),
    log: () => {},
    jobs: { tick: () => { throw new Error('boom'); } },
    now: () => t0,
    uptimeS: () => 3600,
    timers: false,
  });
  await w.run();
  await w.settled();
  assert.equal(y.q.mode, 1);
});

test('a viewing during a library copy leaves plex.quiet and plex.quietNight exactly as they were', async () => {
  const quiet = { at: t0 - 86_400_000, prev: { GenerateBIFBehavior: 'asap' } };
  const night = { at: t0 - 86_400_000, prev: { ButlerTaskDeepMediaAnalysis: 'true' }, start: 2, end: 5 };
  const x = roundRig({ world: { migrate: { phase: 'copying' }, 'plex.quiet': quiet, 'plex.quietNight': night, 'migrate.uploadCap': { prev: 0 } } });
  x.plex.activities = async () => [act('a', 'media.generate.intros')];
  for (let i = 0; i < 6; i++) {
    x.r.now = t0 + i * 30_000;
    await x.v.run();
    await x.v.settled();
  }
  assert.deepEqual(x.st.get('plex.quiet'), quiet);
  assert.deepEqual(x.st.get('plex.quietNight'), night);
  assert.deepEqual(x.st.get('migrate.uploadCap'), { prev: 0 });
  assert.ok(!('setPrefs' in x.plex));
  assert.ok(x.plex.cancelled.length > 0);
});

test('switching viewing mode off in Settings ends it in the round and leaves Plex\'s work alone', async () => {
  const x = roundRig({ settings: { viewing: { enabled: false, up: 512000, down: 2097152 } } });
  // On from an earlier round, with a film still playing.
  x.st.set('viewing.state', decide(NO_VIEWING, reading('playing'), ON, UP, t0 - 30_000));
  x.plex.activities = async () => [act('a', 'media.generate.intros')];
  await x.v.run();
  await x.v.settled();
  assert.equal(x.st.get<ViewingState>('viewing.state')!.on, false);
  assert.match(x.logs.join('\n'), /switched off in Settings — viewing mode off/);
  assert.deepEqual(x.plex.cancelled, []);
  assert.deepEqual(x.q.calls, []);
});

test('a session Plex keeps listed as playing while viewing mode is switched off does not start a viewing when the mode is switched on again', async () => {
  // Plex keeps a stopped player listed a while: the same position, round after round.
  const x = roundRig({ sessions: [{ viewOffset: 1234, machine: 'stuck' }], settings: { viewing: { enabled: false, up: 512000, down: 2097152 } } });
  // Switched off for an hour, with that session listed all along. The round must still read Plex meanwhile:
  // that is how it knows the session is stuck when the mode comes back on.
  for (let i = 0; i <= 120; i++) {
    x.r.now = t0 + i * 30_000;
    await x.v.run();
  }
  await x.v.settled();
  assert.equal(x.st.get<ViewingState>('viewing.state')!.on, false);
  x.r.settings = { viewing: { enabled: true, up: 512000, down: 2097152 } };
  x.r.now = t0 + 61 * MIN;
  await x.v.run();
  await x.v.settled();
  assert.equal(x.st.get<ViewingState>('viewing.state')!.on, false, 'a session that has not moved for an hour started a viewing');
  assert.deepEqual(x.q.calls.filter((c) => c === 'set' || c.startsWith('mode=')), [], 'the downloads were slowed for nobody');
});

test('nothing is asked of Plex\'s work while Plex is quit on purpose, even with the mode still on', async () => {
  for (const [why, world] of [
    ['Stop everything', { 'quiet.all': { phase: 'stopped' } }],
    ['the switch', { migrate: { phase: 'done', plexStopped: true } }],
    ['a disk disconnected', { 'disks.disconnected': { slug: 'fast', name: 'x', at: 1 } }],
  ] as const) {
    const x = roundRig({ world });
    // On since a minute ago: the reading is "nobody" now, and the mode stays on for its two minutes.
    x.st.set('viewing.state', decide(NO_VIEWING, reading('playing'), ON, UP, t0 - MIN));
    let asked = 0;
    x.plex.activities = async () => (asked++, [act('a', 'media.generate.intros')]);
    x.plex.stopButlerTask = async (name: string) => void (asked++, x.plex.stopped.push(name));
    await x.v.run();
    await x.v.settled();
    assert.equal(x.st.get<ViewingState>('viewing.state')!.on, true, why);
    assert.equal(asked, 0, why);
    assert.deepEqual(x.plex.cancelled, [], why);
  }
});

test('a reading that throws is an unknown reading: the round still saves, slows, and hands the time to the waiting list', async () => {
  const x = roundRig();
  // Viewing mode is on from an earlier round; then the reading itself throws (here, the relay list).
  x.st.set('viewing.state', decide(NO_VIEWING, reading('playing'), ON, UP, t0 - 30_000));
  const v = startViewing({
    state: x.st,
    settings: { get: () => x.settings } as never,
    plex: () => x.plex as never,
    relays: () => {
      throw new Error('boom');
    },
    qbit: () => x.q as never,
    engines: async () => ({ phase: 'ready', enginesUp: true }),
    log: (m) => void x.logs.push(m),
    jobs: { tick: (now) => void x.ticks.push(now) },
    now: () => t0,
    uptimeS: () => 3600,
    hour: () => 13,
    timers: false,
  });
  await v.run();
  await v.settled();
  const s = x.st.get<ViewingState>('viewing.state')!;
  assert.deepEqual(s.read, { at: t0, seen: 'unknown', players: 0 });
  assert.equal(s.on, true);
  assert.equal(s.unknownSince, t0);
  assert.equal(x.q.mode, 1);
  assert.deepEqual(x.ticks, [t0]);
  assert.match(x.logs.join('\n'), /could not be read \(boom\)/);
});

test('after hours with no round, the log says the last viewing is over, not how long it was watched', async () => {
  const x = roundRig();
  x.st.set('viewing.state', decide(NO_VIEWING, reading('playing'), ON, UP, t0 - 5 * 60 * MIN));
  await x.v.run();
  assert.equal(x.st.get<ViewingState>('viewing.state')!.since, t0);
  assert.match(x.logs.join('\n'), /no look for 300 min .* a new one starts/);
  const y = roundRig({ sessions: [] });
  y.st.set('viewing.state', decide(NO_VIEWING, reading('playing'), ON, UP, t0 - 5 * 60 * MIN));
  await y.v.run();
  assert.equal(y.st.get<ViewingState>('viewing.state')!.on, false);
  assert.match(y.logs.join('\n'), /no look for 300 min .* viewing mode off/);
  assert.doesNotMatch(y.logs.join('\n'), /watched/);
});

test('after a start, the first viewing round is 45 seconds later, not before, then one every 30 seconds', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const rounds: number[] = [];
  let clock = 0;
  try {
    const st = store();
    startViewing({
      state: st,
      settings: { get: () => ({ viewing: { enabled: true, up: 512000, down: 2097152 } }) } as never,
      plex: () => {
        rounds.push(clock);
        return null;
      },
      relays: () => [],
      qbit: () => ({}) as never,
      engines: async () => ({ phase: 'ready' }),
      log: () => {},
      now: () => clock,
      uptimeS: () => clock / 1000,
    });
    for (let s = 1; s <= 120; s++) {
      clock = s * 1000;
      mock.timers.tick(1000);
      await new Promise((r) => setImmediate(r));
    }
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(rounds, [45_000, 75_000, 105_000]);
});
