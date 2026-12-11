// A title that was removed is not shown as playing (the owner's report of Nov 13): a film removed with its files
// while it played on a TV went on being listed by Plex as playing on that TV — CineHarbor's own last report for the
// TV it followed — after the TV was stopped, turned off, and on again for another film whose start failed. What
// plays now leaves out a viewing of a title the removal's own record says was removed with its files, begun before
// that removal; the player is told to stop once and is no longer followed. Plex, the engines and the TVs are
// stand-ins; the titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-removedplaying-'));
const { nowPlaying, playingTitles, removedNow, confirmOff } = await import('../src/tv/remote.ts');
const { startTvWatcher } = await import('../src/tv/watcher.ts');
const { titleRemoved, forgetLibrary } = await import('../src/plex/history.ts');
const { markTurnedOff, clearTurnedOff, isTurnedOff, relayProgress, followingKey, isFollowing, stopRelay } = await import('../src/tv/relay.ts');
const { readViewing } = await import('../src/system/viewing.ts');

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (structuredClone(this.m.get(k)) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, structuredClone(v));
  }
}

// One player per test (none of them an LG TV, so no TV is asked who it is): the player list is remembered for 15 s
// across tests, and a stop is shown on its player for 8 s.
const PLAYERS = ['BOX1', 'BOX2', 'BOX3', 'BOX4', 'BOX5', 'BOX6', 'BOX7', 'BOX8', 'BOX9', 'BOX10', 'BOX11', 'BOX12', 'BOX13', 'BOX14', 'BOX15', 'BOX16', 'BOX17', 'BOX18', 'BOX19', 'BOX20', 'BOX21', 'BOX22', 'BOX23', 'BOX24', 'BOX25', 'BOX26', 'BOX27', 'BOX28', 'BOX29', 'BOX30'].map((id) => ({ id, name: `Box ${id}`, product: 'Plex HTPC' }));
type Item = { type: 'movie' | 'episode'; title: string; grandparentTitle?: string; grandparentRatingKey?: string; parentIndex?: number; index?: number; duration: number };

/**
 * Plex with one session on the box (`session`: its key, whose client reports it, its position; null: nothing
 * listed), the items and their ids, and every command sent to a player. `down`: Plex does not answer.
 */
function fakePlex(o: {
  box: string;
  session: { key: string; client?: string; offset?: number; state?: string } | null;
  /** More sessions on the same box, listed after `session` (another client, another title). */
  more?: { key: string; client?: string; state?: string }[];
  items: Record<string, Item>;
  guids: Record<string, string[]>;
  down?: boolean;
  /** The TV's own timeline (what a relay reads); never answers when absent. */
  timeline?: () => Promise<{ state: string; time: number; duration: number; ratingKey: string } | null>;
}) {
  const commands: string[] = [];
  const listed = (s: { key: string; client?: string; offset?: number; state?: string }) => ({ ratingKey: s.key, viewOffset: s.offset ?? 60_000, duration: 6_000_000, type: 'movie', Player: { machineIdentifier: (s.client ?? '') + o.box, state: s.state ?? 'playing', title: 'Study TV' } });
  return {
    o,
    commands,
    players: async () => PLAYERS,
    playerCommand: async (player: string, p: string) => void commands.push(`${player} ${p}`),
    // Only this box answers what it plays (the other boxes play nothing); without `timeline` it never answers.
    playerTimeline: (player: string) => (player !== o.box ? Promise.resolve(null) : o.timeline ? o.timeline() : new Promise<never>(() => {})),
    reportTimeline: async () => {},
    raw: async (p: string) => {
      if (o.down) throw new Error('The operation was aborted due to timeout');
      if (p === '/status/sessions') return { MediaContainer: { Metadata: [...(o.session ? [o.session] : []), ...(o.more ?? [])].map(listed) } };
      const ids = /^\/library\/metadata\/(\d+)\?includeGuids=1$/.exec(p);
      if (ids) return { MediaContainer: { Metadata: [{ Guid: (o.guids[ids[1]] ?? []).map((id) => ({ id })) }] } };
      const meta = /^\/library\/metadata\/(\d+)$/.exec(p);
      if (meta && o.items[meta[1]]) return { MediaContainer: { Metadata: [{ ratingKey: meta[1], ...o.items[meta[1]] }] } };
      if (/\/allLeaves$/.test(p)) return { MediaContainer: { Metadata: [] } };
      return { MediaContainer: {} };
    },
  };
}

/** The engines' library; null: that engine does not answer. */
function fakeEngines(o: { movies?: unknown[] | null; shows?: unknown[] | null }) {
  const answer = (x: () => unknown[] | null | undefined) => async () => {
    const v = x();
    if (v === null) throw new Error('The operation was aborted due to timeout');
    return v ?? [];
  };
  return { radarr: { get: answer(() => o.movies) }, sonarr: { get: answer(() => o.shows) } };
}

const stops = (commands: string[]) => commands.filter((c) => c.includes('/player/playback/stop')).length;

test("the report's case: a film removed while it played on a followed TV, the TV turned off and on for another film that did not start, Plex still listing CineHarbor's own stale report — the list is empty, nothing is stopped, and CineHarbor no longer follows it", async (t) => {
  forgetLibrary();
  const T0 = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const state = new MemState();
  const engines = fakeEngines({ movies: [{ id: 41, tmdbId: 9301 }], shows: [] });
  // Played on the TV CineHarbor follows: its relay reads the TV, and Plex lists CineHarbor's own report for it.
  let tvAnswers = true;
  const plex = fakePlex({
    box: 'BOX1',
    session: { key: '7301', client: 'cineharbor-tv-', offset: 2_160_000 },
    items: { '7301': { type: 'movie', title: 'Harbor Lights', duration: 6_000_000 } },
    guids: { '7301': ['tmdb://9301'] },
    timeline: () => (tvAnswers ? Promise.resolve({ state: 'playing', time: 2_160_000, duration: 6_000_000, ratingKey: '7301' }) : new Promise(() => {})),
  });
  relayProgress(plex as never, 'BOX1', 'Study TV', () => {}, 5);
  for (let i = 0; i < 200 && followingKey('BOX1') !== '7301'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(followingKey('BOX1'), '7301');
  tvAnswers = false;
  const before = await nowPlaying(plex as never, state as never, undefined, engines as never);
  assert.equal(before.length, 1);
  assert.equal(before[0].title, 'Harbor Lights');
  // Removed with its files while it played.
  t.mock.timers.setTime(T0 + 60_000);
  titleRemoved(state, { kind: 'movie', tmdbId: 9301, filesGone: true, folder: null });
  engines.radarr.get = async () => [];
  // The TV was turned off and on again for another film that did not start: it says nothing of its own any more,
  // and Plex still lists the old report, at the old position.
  t.mock.timers.setTime(T0 + 3 * 60_000);
  for (let i = 0; i < 3; i++) assert.deepEqual(await nowPlaying(plex as never, state as never, undefined, engines as never), []);
  // Nothing of the TV's own says it plays the removed film: no stop goes out (it could reach another film).
  assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
  // CineHarbor's own following of it ended: nothing goes on reporting it to Plex as playing.
  assert.equal(isFollowing('BOX1'), false);
});

test("after a restart, a stale report of a removed film while the same TV plays another film: the stale one is left out, the other film is not stopped", async () => {
  forgetLibrary();
  // A new store object stands for Core started again (the check's case): the start is read back from the store.
  const state = new MemState();
  state.set('tv.playingSince', { 'BOX12|7401': Date.now() - 60 * 60_000 });
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9401'], at: Date.now() - 30 * 60_000 }]);
  const plex = fakePlex({
    box: 'BOX12',
    session: { key: '7401', client: 'cineharbor-tv-' },
    more: [{ key: '7402' }],
    items: { '7401': { type: 'movie', title: 'Gone Reel', duration: 6_000_000 }, '7402': { type: 'movie', title: 'Other Reel', duration: 6_000_000 } },
    guids: { '7401': ['tmdb://9401'], '7402': ['tmdb://9402'] },
  });
  const left = await removedNow(plex as never, state as never, [
    { player: 'BOX12', ratingKey: '7401' },
    { player: 'BOX12', ratingKey: '7402' },
  ]);
  assert.deepEqual([...left], ['BOX12|7401']);
  // Viewing mode's round after the restart, the same way: the other film is somebody watching, and nothing is stopped.
  const leaveOut = async (entries: { player: string; ratingKey: string }[]) => {
    const out = await removedNow(plex as never, state as never, entries);
    return (player: string, ratingKey: string) => out.has(`${player}|${ratingKey}`);
  };
  const read = await readViewing({ get: () => null, plex: plex as never, relays: () => [], frozen: {}, now: Date.now(), leaveOut });
  assert.equal(read.seen, 'playing');
  assert.equal(read.players, 1);
  assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
});

test('the same title added again and played after the removal is shown like any other', async () => {
  forgetLibrary();
  const state = new MemState();
  titleRemoved(state, { kind: 'movie', tmdbId: 9302, filesGone: true, folder: null });
  await new Promise((r) => setTimeout(r, 5));
  // Downloaded again: a new item in Plex, played from now on.
  const engines = fakeEngines({ movies: [{ id: 42, tmdbId: 9302 }], shows: [] });
  const plex = fakePlex({ box: 'BOX2', session: { key: '7312' }, items: { '7312': { type: 'movie', title: 'Second Light', duration: 6_000_000 } }, guids: { '7312': ['tmdb://9302'] } });
  const list = await nowPlaying(plex as never, state as never, undefined, engines as never);
  assert.equal(list.length, 1);
  assert.equal(list[0].href, '/movies/42');
  assert.equal(stops(plex.commands), 0);
});

test('a title not in the removal record whose engine does not answer is shown as today', async () => {
  forgetLibrary();
  const state = new MemState();
  titleRemoved(state, { kind: 'movie', tmdbId: 9999, filesGone: true, folder: null });
  const engines = fakeEngines({ movies: null, shows: null });
  const plex = fakePlex({ box: 'BOX3', session: { key: '7321' }, items: { '7321': { type: 'movie', title: 'Quiet Pier', duration: 6_000_000 } }, guids: { '7321': ['tmdb://9321'] } });
  const list = await nowPlaying(plex as never, state as never, undefined, engines as never);
  assert.equal(list.length, 1);
  assert.equal(list[0].href, null);
  assert.equal(stops(plex.commands), 0);
});

test('a title removed with its files kept is shown: only a removal that took the files leaves a viewing out', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [], shows: [] });
  const plex = fakePlex({ box: 'BOX4', session: { key: '7331' }, items: { '7331': { type: 'movie', title: 'Kept Reel', duration: 6_000_000 } }, guids: { '7331': ['tmdb://9331'] } });
  await nowPlaying(plex as never, state as never, undefined, engines as never);
  titleRemoved(state, { kind: 'movie', tmdbId: 9331, filesGone: false, folder: null });
  assert.equal((await nowPlaying(plex as never, state as never, undefined, engines as never)).length, 1);
});

test('after a restart, a viewing first seen before the removal is still left out (its start was kept in the store), and nothing is stopped on the store alone', async () => {
  forgetLibrary();
  // A new store object stands for Core started again: the start of the viewing is read back from it.
  const state = new MemState();
  state.set('tv.playingSince', { 'BOX5|7341': Date.now() - 20 * 60_000 });
  state.set('watch.removed', [{ kind: 'movie', ids: ['tmdb://9341'], at: Date.now() - 10 * 60_000 }]);
  const engines = fakeEngines({ movies: [], shows: [] });
  const plex = fakePlex({ box: 'BOX5', session: { key: '7341', client: 'cineharbor-tv-' }, items: { '7341': { type: 'movie', title: 'Old Tide', duration: 6_000_000 } }, guids: { '7341': ['tmdb://9341'] } });
  assert.deepEqual(await nowPlaying(plex as never, state as never, undefined, engines as never), []);
  // Only CineHarbor's own stale report lists it, and the store remembers when it began: nothing is stopped on that.
  assert.equal(stops(plex.commands), 0);
});

test('an episode of a show removed with its files is left out by its show ids', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [], shows: [{ id: 51, tvdbId: 8351 }] });
  const plex = fakePlex({
    box: 'BOX10',
    session: { key: '7352' },
    items: { '7352': { type: 'episode', title: 'Low Water', grandparentTitle: 'Reed Bay', grandparentRatingKey: '7350', parentIndex: 1, index: 3, duration: 2_700_000 } },
    guids: { '7350': ['tvdb://8351'] },
  });
  assert.equal((await nowPlaying(plex as never, state as never, undefined, engines as never)).length, 1);
  titleRemoved(state, { kind: 'tv', tvdbId: 8351, filesGone: true, folder: null });
  assert.deepEqual(await nowPlaying(plex as never, state as never, undefined, engines as never), []);
});

test('a TV turned off from the controls leaves the list at once, and comes back once it answers again later', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [], shows: [] });
  const plex = fakePlex({ box: 'BOX6', session: { key: '7361' }, items: { '7361': { type: 'movie', title: 'Night Ferry', duration: 6_000_000 } }, guids: {} });
  assert.equal((await nowPlaying(plex as never, state as never, undefined, engines as never)).length, 1);
  const t0 = Date.now();
  markTurnedOff('BOX6', t0);
  assert.deepEqual(await nowPlaying(plex as never, state as never, undefined, engines as never), []);
  // A reading right after the command is the TV on its way off: still off.
  clearTurnedOff('BOX6', t0 + 2_000);
  assert.equal(isTurnedOff('BOX6'), true);
  // Seen playing well after it: shown again.
  clearTurnedOff('BOX6', t0 + 20_000);
  assert.equal((await nowPlaying(plex as never, state as never, undefined, engines as never)).length, 1);
});

test("viewing mode counts the same way: a removed title's stale session is nobody watching", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({ box: 'BOX7', session: { key: '7371', client: 'cineharbor-tv-' }, items: { '7371': { type: 'movie', title: 'Tin Lantern', duration: 6_000_000 } }, guids: { '7371': ['tmdb://9371'] } });
  const leaveOut = async (entries: { player: string; ratingKey: string }[]) => {
    const out = await removedNow(plex as never, state as never, entries);
    return (player: string, ratingKey: string) => out.has(`${player}|${ratingKey}`);
  };
  const read = () => readViewing({ get: () => null, plex: plex as never, relays: () => [], frozen: {}, now: Date.now(), leaveOut });
  assert.equal((await read()).seen, 'playing');
  titleRemoved(state, { kind: 'movie', tmdbId: 9371, filesGone: true, folder: null });
  const after = await read();
  assert.equal(after.seen, 'nobody');
  assert.equal(after.players, 0);
});

test('what plays for a removal: every session, also of a player that cannot be controlled from here, with its page; Plex not answering is not "nothing"', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [{ id: 81, tmdbId: 9381 }], shows: [] });
  const plex = fakePlex({ box: 'BOX8', session: { key: '7381', client: 'PHONE-' }, items: { '7381': { type: 'movie', title: 'Glass Dock', duration: 6_000_000 } }, guids: { '7381': ['tmdb://9381'] } });
  const list = await playingTitles(plex as never, state as never, engines as never);
  assert.deepEqual(list.map((x) => [x.player, x.page]), [['PHONE-BOX8', { kind: 'movie', id: 81 }]]);
  plex.o.down = true;
  await assert.rejects(playingTitles(plex as never, state as never, engines as never));
});

test('what plays for a removal does not count a stop sent a moment ago as a stop seen', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [{ id: 82, tmdbId: 9382 }], shows: [] });
  const plex = fakePlex({ box: 'BOX9', session: { key: '7382' }, items: { '7382': { type: 'movie', title: 'Slow Bell', duration: 6_000_000 } }, guids: { '7382': ['tmdb://9382'] } });
  const { control } = await import('../src/tv/remote.ts');
  await control(plex as never, state as never, 'BOX9', 'stop', null);
  // The mini player shows it stopped at once; Plex still lists it playing, so it has not been seen stopped.
  assert.deepEqual(await nowPlaying(plex as never, state as never, undefined, engines as never), []);
  assert.equal((await playingTitles(plex as never, state as never, engines as never)).length, 1);
});

test("a viewing of a removed title that the TV's own session still plays is told to stop once, however often it is looked at", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({ box: 'BOX11', session: { key: '7391' }, items: { '7391': { type: 'movie', title: 'Dry Dock', duration: 6_000_000 } }, guids: { '7391': ['tmdb://9391'] } });
  const entry = [{ player: 'BOX11', ratingKey: '7391' }];
  await removedNow(plex as never, state as never, entry);
  titleRemoved(state, { kind: 'movie', tmdbId: 9391, filesGone: true, folder: null });
  for (let i = 0; i < 4; i++) assert.deepEqual([...(await removedNow(plex as never, state as never, entry))], ['BOX11|7391']);
  assert.equal(stops(plex.commands), 1, plex.commands.join('\n'));
});

// ---------- V10: a test for every guard the checks found untested ----------

const waitFor = async (ok: () => boolean, ms = 2000) => {
  for (let i = 0; i < ms / 5 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  return ok();
};

test('what plays for a removal leaves out a TV the controls turned off', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [{ id: 83, tmdbId: 9383 }], shows: [] });
  const plex = fakePlex({ box: 'BOX13', session: { key: '7383' }, items: { '7383': { type: 'movie', title: 'Low Lamp', duration: 6_000_000 } }, guids: { '7383': ['tmdb://9383'] } });
  assert.equal((await playingTitles(plex as never, state as never, engines as never)).length, 1);
  markTurnedOff('BOX13');
  assert.deepEqual(await playingTitles(plex as never, state as never, engines as never), []);
  clearTurnedOff('BOX13', Date.now(), true);
});

test("what plays for a removal takes a followed TV's own reading over what Plex still lists for it", async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [{ id: 84, tmdbId: 9384 }, { id: 85, tmdbId: 9385 }], shows: [] });
  const plex = fakePlex({
    box: 'BOX14',
    // Plex still lists CineHarbor's report of the film before; the TV itself now plays another.
    session: { key: '7384', client: 'cineharbor-tv-' },
    items: { '7384': { type: 'movie', title: 'Before Reel', duration: 6_000_000 }, '7385': { type: 'movie', title: 'Now Reel', duration: 6_000_000 } },
    guids: { '7384': ['tmdb://9384'], '7385': ['tmdb://9385'] },
    timeline: async () => ({ state: 'playing', time: 120_000, duration: 6_000_000, ratingKey: '7385' }),
  });
  relayProgress(plex as never, 'BOX14', 'Study TV', () => {}, 5);
  try {
    assert.ok(await waitFor(() => followingKey('BOX14') === '7385'));
    const list = await playingTitles(plex as never, state as never, engines as never);
    assert.deepEqual(list.map((x) => [x.ratingKey, x.page]), [['7385', { kind: 'movie', id: 85 }]]);
  } finally {
    stopRelay('BOX14');
  }
});

test('what plays for a removal does not count a session Plex lists as stopped', async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [{ id: 86, tmdbId: 9386 }], shows: [] });
  const plex = fakePlex({ box: 'BOX20', session: { key: '7386', state: 'stopped' }, items: { '7386': { type: 'movie', title: 'Still Reel', duration: 6_000_000 } }, guids: { '7386': ['tmdb://9386'] } });
  assert.deepEqual(await playingTitles(plex as never, state as never, engines as never), []);
});

test('a viewing not seen for ten minutes is a new one: played again after the removal, it is shown', async (t) => {
  forgetLibrary();
  const T0 = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const state = new MemState();
  const plex = fakePlex({ box: 'BOX18', session: { key: '7681' }, items: { '7681': { type: 'movie', title: 'Two Nights', duration: 6_000_000 } }, guids: { '7681': ['tmdb://9681'] } });
  const entry = [{ player: 'BOX18', ratingKey: '7681' }];
  assert.equal((await removedNow(plex as never, state as never, entry)).size, 0);
  t.mock.timers.setTime(T0 + 5 * 60_000);
  titleRemoved(state, { kind: 'movie', tmdbId: 9681, filesGone: true, folder: null });
  // Not seen for eleven minutes, then playing again (added again under the same key): a viewing begun after the removal.
  t.mock.timers.setTime(T0 + 16 * 60_000);
  assert.equal((await removedNow(plex as never, state as never, entry)).size, 0);
  assert.equal(stops(plex.commands), 0);
});

test('the watcher shows again a TV the controls turned off once it answers that it plays', async () => {
  forgetLibrary();
  const state = new MemState();
  // The TV reports what it plays itself, so the watcher only looks (it does not follow it).
  const plex = fakePlex({ box: 'BOX15', session: { key: '7651' }, items: {}, guids: {}, timeline: async () => ({ state: 'playing', time: 300_000, duration: 6_000_000, ratingKey: '7651' }) });
  markTurnedOff('BOX15', Date.now() - 20_000);
  const stop = startTvWatcher(() => plex as never, state as never, () => {}, 5);
  try {
    assert.ok(await waitFor(() => !isTurnedOff('BOX15')), 'still marked turned off');
  } finally {
    stop();
  }
});

test('the watcher never follows again a viewing of a title removed with its files', async () => {
  forgetLibrary();
  const state = new MemState();
  // Only CineHarbor's own stale report is listed: the watcher would otherwise follow the TV again.
  const plex = fakePlex({
    box: 'BOX16',
    session: { key: '7661', client: 'cineharbor-tv-' },
    items: { '7661': { type: 'movie', title: 'Gone Tide', duration: 6_000_000 } },
    guids: { '7661': ['tmdb://9661'] },
    timeline: async () => ({ state: 'playing', time: 300_000, duration: 6_000_000, ratingKey: '7661' }),
  });
  const entry = [{ player: 'BOX16', ratingKey: '7661' }];
  await removedNow(plex as never, state as never, entry);
  titleRemoved(state, { kind: 'movie', tmdbId: 9661, filesGone: true, folder: null });
  assert.deepEqual([...(await removedNow(plex as never, state as never, entry))], ['BOX16|7661']);
  const stop = startTvWatcher(() => plex as never, state as never, () => {}, 5);
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(isFollowing('BOX16'), false);
  } finally {
    stop();
    stopRelay('BOX16');
  }
});

test("viewing mode leaves out a followed TV's reading of a removed title, or of a TV turned off: nobody watching", async () => {
  const plex = fakePlex({ box: 'BOX19', session: null, items: {}, guids: {} });
  const relays = () => [{ playerId: 'BOX19', paused: false, pending: false, ratingKey: '7691', time: 600_000 }];
  const read = (out: boolean) => readViewing({ get: () => null, plex: plex as never, relays, frozen: {}, now: Date.now(), leaveOut: async () => (p, k) => out && p === 'BOX19' && k === '7691' });
  assert.equal((await read(false)).seen, 'playing');
  const after = await read(true);
  assert.equal(after.seen, 'nobody');
  assert.equal(after.players, 0);
});

test("a followed TV's reading that it plays, taken a while after it was turned off from the controls, shows it again", async () => {
  const plex = fakePlex({ box: 'BOX17', session: null, items: {}, guids: {}, timeline: async () => ({ state: 'playing', time: 300_000, duration: 6_000_000, ratingKey: '7671' }) });
  markTurnedOff('BOX17', Date.now() - 20_000);
  relayProgress(plex as never, 'BOX17', 'Study TV', () => {}, 5);
  try {
    assert.ok(await waitFor(() => !isTurnedOff('BOX17')), 'still marked turned off');
  } finally {
    stopRelay('BOX17');
  }
});

test('a TV still on after the third turn-off is shown again (its turned-off mark ends)', async () => {
  const tv = { id: 'den', ip: '192.0.2.10', name: 'Den TV', clientKey: 'k' };
  const stillOn = () => ({ connect: async () => {}, register: async () => 'k', request: async () => ({ state: 'Active' }) as never, close: () => {} });
  markTurnedOff('BOX12', Date.now() - 60_000);
  await confirmOff(tv as never, () => {}, 3, 'BOX12', stillOn as never);
  assert.equal(isTurnedOff('BOX12'), false);
  // Off at the look: the mark stays.
  markTurnedOff('BOX12', Date.now() - 60_000);
  const off = () => ({ ...stillOn(), request: async () => ({ state: 'Screen Off' }) as never });
  await confirmOff(tv as never, () => {}, 3, 'BOX12', off as never);
  assert.equal(isTurnedOff('BOX12'), true);
  clearTurnedOff('BOX12', Date.now(), true);
});

// ---------- X7: the stop of a stale viewing, once more ----------

/** A removed film first seen playing on `box` before its removal, then removed with its files. */
async function removedWhileSeen(plex: { commands: string[] }, state: MemState, box: string, key: string, tmdbId: number) {
  await removedNow(plex as never, state as never, [{ player: box, ratingKey: key }]);
  titleRemoved(state, { kind: 'movie', tmdbId, filesGone: true, folder: null });
  return [...(await removedNow(plex as never, state as never, [{ player: box, ratingKey: key }]))];
}

test("a followed TV whose fresh reading is another film, next to a stale entry of a removed film: the stale one is left out, no stop is sent, and the following of the other film goes on", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({
    box: 'BOX21',
    // Plex still lists CineHarbor's own old report of the removed film; the TV itself reads the other film.
    session: { key: '7701', client: 'cineharbor-tv-' },
    items: { '7701': { type: 'movie', title: 'Gone Lantern', duration: 6_000_000 }, '7702': { type: 'movie', title: 'Other Lantern', duration: 6_000_000 } },
    guids: { '7701': ['tmdb://9701'], '7702': ['tmdb://9702'] },
    timeline: async () => ({ state: 'playing', time: 300_000, duration: 6_000_000, ratingKey: '7702' }),
  });
  relayProgress(plex as never, 'BOX21', 'Den TV', () => {}, 5);
  try {
    assert.ok(await waitFor(() => followingKey('BOX21') === '7702'), 'the relay never read the other film');
    assert.deepEqual(await removedWhileSeen(plex, state, 'BOX21', '7701', 9701), ['BOX21|7701']);
    assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
    assert.equal(isFollowing('BOX21'), true, 'the following of the other film ended');
    assert.equal(followingKey('BOX21'), '7702');
  } finally {
    stopRelay('BOX21');
  }
});

test("a followed TV whose fresh reading says it stopped the removed film is sent no stop", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({
    box: 'BOX22',
    session: { key: '7711', client: 'cineharbor-tv-' },
    items: { '7711': { type: 'movie', title: 'Gone Ferry', duration: 6_000_000 } },
    guids: { '7711': ['tmdb://9711'] },
    timeline: async () => ({ state: 'stopped', time: 300_000, duration: 6_000_000, ratingKey: '7711' }),
  });
  relayProgress(plex as never, 'BOX22', 'Den TV', () => {}, 5);
  try {
    assert.ok(await waitFor(() => followingKey('BOX22') === '7711'), 'the relay never read the TV');
    assert.deepEqual(await removedWhileSeen(plex, state, 'BOX22', '7711', 9711), ['BOX22|7711']);
    assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
  } finally {
    stopRelay('BOX22');
  }
});

test('a player whose own session of the removed film Plex lists as stopped is sent no stop', async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({ box: 'BOX23', session: { key: '7721', state: 'stopped' }, items: { '7721': { type: 'movie', title: 'Gone Pier', duration: 6_000_000 } }, guids: { '7721': ['tmdb://9721'] } });
  assert.deepEqual(await removedWhileSeen(plex, state, 'BOX23', '7721', 9721), ['BOX23|7721']);
  assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
});

test("a player with its own leftover session of the removed film and its own live session of another film is sent no stop: the other film goes on", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({
    box: 'BOX24',
    session: { key: '7731' },
    more: [{ key: '7732' }],
    items: { '7731': { type: 'movie', title: 'Gone Quay', duration: 6_000_000 }, '7732': { type: 'movie', title: 'Other Quay', duration: 6_000_000 } },
    guids: { '7731': ['tmdb://9731'], '7732': ['tmdb://9732'] },
  });
  assert.deepEqual(await removedWhileSeen(plex, state, 'BOX24', '7731', 9731), ['BOX24|7731']);
  assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
});

// ---------- Z6: the three orders of the stale stop that no test held ----------

test("a player with its own session of the removed film, next to CineHarbor's own report of another film for it, is sent no stop: the other film goes on", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({
    box: 'BOX25',
    session: { key: '7741' },
    // What CineHarbor itself reports for this TV counts as a session of the TV.
    more: [{ key: '7742', client: 'cineharbor-tv-' }],
    items: { '7741': { type: 'movie', title: 'Gone Jetty', duration: 6_000_000 }, '7742': { type: 'movie', title: 'Other Jetty', duration: 6_000_000 } },
    guids: { '7741': ['tmdb://9741'], '7742': ['tmdb://9742'] },
  });
  assert.deepEqual(await removedWhileSeen(plex, state, 'BOX25', '7741', 9741), ['BOX25|7741']);
  assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
});

test("a followed TV whose fresh reading is still the removed film, while Plex lists its own live session of another film, is sent no stop: the other session decides before the reading does", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({
    box: 'BOX26',
    session: { key: '7752' },
    items: { '7751': { type: 'movie', title: 'Gone Wharf', duration: 6_000_000 }, '7752': { type: 'movie', title: 'Other Wharf', duration: 6_000_000 } },
    guids: { '7751': ['tmdb://9751'], '7752': ['tmdb://9752'] },
    timeline: async () => ({ state: 'playing', time: 300_000, duration: 6_000_000, ratingKey: '7751' }),
  });
  relayProgress(plex as never, 'BOX26', 'Den TV', () => {}, 5);
  try {
    assert.ok(await waitFor(() => followingKey('BOX26') === '7751'), 'the relay never read the TV');
    assert.deepEqual(await removedWhileSeen(plex, state, 'BOX26', '7751', 9751), ['BOX26|7751']);
    assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
  } finally {
    stopRelay('BOX26');
  }
});

test("a followed TV whose fresh reading is the removed film is sent no stop while Plex does not say what plays: the reading alone does not decide", async () => {
  forgetLibrary();
  const state = new MemState();
  const plex = fakePlex({
    box: 'BOX27',
    session: { key: '7761', client: 'cineharbor-tv-' },
    items: { '7761': { type: 'movie', title: 'Gone Mole', duration: 6_000_000 } },
    guids: { '7761': ['tmdb://9761'] },
    timeline: async () => ({ state: 'playing', time: 300_000, duration: 6_000_000, ratingKey: '7761' }),
  });
  // Plex answers about the film itself, and not what plays now.
  const raw = plex.raw;
  plex.raw = async (p: string) => {
    if (p === '/status/sessions') throw new Error('The operation was aborted due to timeout');
    return raw(p);
  };
  relayProgress(plex as never, 'BOX27', 'Den TV', () => {}, 5);
  try {
    assert.ok(await waitFor(() => followingKey('BOX27') === '7761'), 'the relay never read the TV');
    assert.deepEqual(await removedWhileSeen(plex, state, 'BOX27', '7761', 9761), ['BOX27|7761']);
    assert.equal(stops(plex.commands), 0, plex.commands.join('\n'));
  } finally {
    stopRelay('BOX27');
  }
});

// ---------- Z2: Plex's own word about the item, next to the page ----------

test("what plays for a removal carries Plex's own word about each item: a film; an episode with its show's key and its numbers; nothing when Plex said nothing about the item", async () => {
  forgetLibrary();
  const state = new MemState();
  const engines = fakeEngines({ movies: [], shows: [] });
  const plex = fakePlex({
    box: 'BOX28',
    session: { key: '7771', client: 'PHONE-' },
    more: [{ key: '7772', client: 'TABLET-' }, { key: '7773', client: 'LAPTOP-' }],
    items: { '7771': { type: 'movie', title: 'Tide Table', duration: 6_000_000 }, '7772': { type: 'episode', title: 'Ebb', grandparentTitle: 'Salt Marsh', grandparentRatingKey: '7700', parentIndex: 2, index: 5, duration: 3_000_000 } },
    guids: {},
  });
  const list = await playingTitles(plex as never, state as never, engines as never);
  assert.deepEqual(
    list.map((x) => [x.player, x.page, x.item]),
    [
      ['PHONE-BOX28', null, { kind: 'movie', showKey: null, season: null, episode: null }],
      ['TABLET-BOX28', null, { kind: 'episode', showKey: '7700', season: 2, episode: 5 }],
      ['LAPTOP-BOX28', null, null],
    ],
  );
});

// ---------- pass 5, L4: viewing mode's round hands the left-out viewings to its read ----------

test("viewing mode's own round counts a left-out viewing as nobody watching: it hands its read what was left out", async () => {
  const { startViewing } = await import('../src/system/viewing.ts');
  const plex = fakePlex({ box: 'BOX29', session: null, items: {}, guids: {} });
  const round = async (leaveOut?: () => Promise<(p: string, k: string) => boolean>) => {
    const state = new MemState();
    const v = startViewing({
      state: state as never,
      settings: { get: () => ({ viewing: { enabled: false, up: 0, down: 0 } }) } as never,
      plex: () => plex as never,
      relays: () => [{ playerId: 'BOX29', paused: false, pending: false, ratingKey: '7781', time: 600_000 }],
      leaveOut,
      qbit: () => ({ preferences: async () => ({}), setPreferences: async () => {}, speedLimitsMode: async () => 0, setSpeedLimitsMode: async () => {} }) as never,
      engines: async () => ({ phase: 'ready', enginesUp: true }),
      log: () => {},
      timers: false,
    });
    await v.run();
    await v.settled();
    return state.get<{ read: { seen: string; players: number } }>('viewing.state')?.read;
  };
  assert.deepEqual({ ...(await round()), at: 0 }, { at: 0, seen: 'playing', players: 1 });
  assert.deepEqual({ ...(await round(async () => (p, k) => p === 'BOX29' && k === '7781')), at: 0 }, { at: 0, seen: 'nobody', players: 0 });
});
