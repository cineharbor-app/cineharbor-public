// The mini player and an Apple TV (the report of Nov 17, 11:29): Plex for Apple TV is not among the players Plex can
// control (`/clients` listed none of it while Plex played there), so nothing playing on an Apple TV ever reached the
// mini player, and its Remote button could not appear. A session of Plex for Apple TV that the pairing matches for
// certain is now an item of its own: the remote is its only control. Plex and the pairing are stand-ins; names and
// addresses are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-atvmini-'));
const { nowPlaying } = await import('../src/tv/remote.ts');
const { appleTvPairing } = await import('../src/tv/appletv/pairing.ts');

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}
const AT = [192, 168, 1, 40].join('.');
const BOX_ID = '3f9a12c07b55';
const atvSession = { ratingKey: '501', viewOffset: 60_000, duration: 3_000_000, Player: { machineIdentifier: 'ATV-PLAYER', product: 'Plex for Apple TV', platform: 'tvOS', title: 'Living Room', address: AT, state: 'paused', local: true } };
const phoneSession = { ratingKey: '502', viewOffset: 1_000, duration: 3_000_000, Player: { machineIdentifier: 'PHONE', product: 'Plex for iOS', platform: 'iOS', address: [192, 168, 1, 41].join('.'), state: 'playing' } };
const plex = {
  // Plex can control none of them: the Apple TV's app is not among its players.
  players: async () => [],
  raw: async (p: string) => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [atvSession, phoneSession] } };
    if (p === '/library/metadata/501' || p === '/library/metadata/502') return { MediaContainer: { Metadata: [{ ratingKey: p.slice(-3), type: 'movie', title: 'A Made-up Film', duration: 3_000_000 }] } };
    return { MediaContainer: {} };
  },
};

test('a title on a paired Apple TV that Plex cannot control is in the mini player, with the remote as its only control; only a session that plays notes the box awake', async () => {
  const noted: string[] = [];
  const asked: unknown[] = [];
  appleTvPairing.instance = {
    boxForPlayer: (p: { product?: string; address?: string }) => (asked.push(p), p.address === AT && p.product === 'Plex for Apple TV' ? { id: BOX_ID, name: 'Den Apple TV' } : null),
    notePlaying: (id: string) => void noted.push(id),
  } as never;
  const list = await nowPlaying(plex as never, new MemState() as never);
  assert.equal(list.length, 1, 'a session of a player that is not an Apple TV became an item');
  const [item] = list;
  assert.deepEqual(
    [item.player, item.appleTv, item.appleTvName, item.name, item.remoteOnly, item.state, item.time, item.canVolume, item.canPower, item.hasNext, item.hasPrev],
    ['ATV-PLAYER', BOX_ID, 'Den Apple TV', 'Den Apple TV', true, 'paused', 60_000, false, false, false, false],
  );
  // Paused: Plex may keep listing a session of a box that went to sleep; only one that plays says the box is awake.
  assert.deepEqual(noted, []);
  atvSession.Player.state = 'playing';
  await nowPlaying(plex as never, new MemState() as never);
  atvSession.Player.state = 'buffering';
  await nowPlaying(plex as never, new MemState() as never);
  assert.deepEqual(noted, [BOX_ID, BOX_ID]);
  atvSession.Player.state = 'paused';
  // Not matched for certain: no item, as before (it could not be controlled, nor steered by the remote).
  appleTvPairing.instance = { boxForPlayer: () => null, notePlaying: () => {} } as never;
  assert.deepEqual(await nowPlaying(plex as never, new MemState() as never), []);
  appleTvPairing.instance = null;
  assert.deepEqual(await nowPlaying(plex as never, new MemState() as never), []);
});

// --- atv-mini: the mini player's controls for a play in Plex on an Apple TV (the owner on 0.9.287) ------------------------
const { AppleTvMini } = await import('../src/tv/appletv/mini.ts');
const STUDY = '7c1d0e5a9b24';
const PLAYER = { id: 'STUDY-PLAYER', product: 'Plex for Apple TV', address: AT };
/** A box whose Plex plays a title (or nothing), whose remote keys act on it, and whose path may lead to an LG TV. */
function studyBox(o: { state?: 'playing' | 'paused'; backStops?: boolean; lg?: boolean; shows?: 'input' | 'other' | 'off' | 'unknown'; plexDown?: boolean } = {}) {
  const box = { playing: { ratingKey: '777', state: o.state ?? 'playing' } as { ratingKey: string; state: 'playing' | 'paused' } | null, keys: [] as string[], lgActs: [] as unknown[], tvOff: 0, plexDown: !!o.plexDown };
  const mini = new AppleTvMini({
    sessions: async () => (box.plexDown ? null : box.playing ? [{ box: STUDY, ratingKey: box.playing.ratingKey, state: box.playing.state, player: PLAYER }] : []),
    key: async (id, key, player) => {
      assert.deepEqual([id, player], [STUDY, PLAYER], 'a key to another box, or not bound to the player that plays');
      box.keys.push(key);
      if (key === 'play_pause' && box.playing) box.playing.state = box.playing.state === 'paused' ? 'playing' : 'paused';
      if (key === 'menu' && o.backStops !== false) box.playing = null;
      return { ok: true };
    },
    ...(o.lg
      ? {
          lgVolume: { has: () => true, level: () => ({ level: 12, muted: false }), refresh: () => {}, act: async (_b: string, act: unknown) => (box.lgActs.push(act), { ok: true as const, volume: { level: 13, muted: false } }) },
          canTurnOff: () => true,
          pathShown: async () => o.shows ?? 'input',
          turnOff: async () => (box.tvOff++, true),
        }
      : {}),
  });
  mini.limits = { sessionsMs: 200, keyMs: 200, stopMs: 150, everyMs: 10 };
  return { box, mini };
}

test("Play and Pause on an Apple TV's play are its Play/Pause key, pressed only when Plex's session is not already so", async () => {
  const { box, mini } = studyBox({ state: 'playing' });
  assert.deepEqual(await mini.act(STUDY, 'play', undefined, '777'), { ok: true });
  assert.deepEqual(box.keys, [], 'a toggle pressed while it plays would have paused it');
  assert.deepEqual(await mini.act(STUDY, 'pause', undefined, '777'), { ok: true });
  assert.deepEqual([box.keys, box.playing?.state], [['play_pause'], 'paused']);
  // A page that shows another title acts on nothing; Plex not answering is said so, nothing pressed.
  assert.deepEqual(await mini.act(STUDY, 'play', undefined, '501'), { ok: false, error: 'other_title' });
  box.plexDown = true;
  assert.deepEqual(await mini.act(STUDY, 'play', undefined, '777'), { ok: false, error: 'plex_no_answer' });
  assert.deepEqual(box.keys, ['play_pause']);
});

test("jumps on an Apple TV's play (item 4) are its Left and Right keys, one per tap, only while Plex's session plays the title", async () => {
  const { box, mini } = studyBox({ state: 'playing' });
  assert.deepEqual(await mini.act(STUDY, 'skip', -10, '777'), { ok: true });
  assert.deepEqual(await mini.act(STUDY, 'skip', 30, '777'), { ok: true });
  assert.deepEqual(box.keys, ['left', 'right']);
  // Paused: Left and Right may move the focus over Plex's buttons; nothing is pressed.
  box.playing!.state = 'paused';
  assert.deepEqual(await mini.act(STUDY, 'skip', 30, '777'), { ok: false, error: 'not_while_paused' });
  // Another title on the box, Plex not answering, a value that is no number: nothing pressed.
  box.playing!.state = 'playing';
  assert.deepEqual(await mini.act(STUDY, 'skip', 30, '501'), { ok: false, error: 'other_title' });
  assert.deepEqual(await mini.act(STUDY, 'skip', 'far', '777'), { ok: false, error: 'bad_value' });
  box.plexDown = true;
  assert.deepEqual(await mini.act(STUDY, 'skip', 30, '777'), { ok: false, error: 'plex_no_answer' });
  assert.deepEqual(box.keys, ['left', 'right']);
});

test("Stop on an Apple TV's play is Back, done only once Plex's session of the title is gone; a second Back once, then said as not stopped", async () => {
  const a = studyBox();
  assert.deepEqual(await a.mini.act(STUDY, 'stop', undefined, '777'), { ok: true });
  assert.deepEqual(a.box.keys, ['menu']);
  const b = studyBox({ backStops: false });
  assert.deepEqual(await b.mini.act(STUDY, 'stop', undefined, '777'), { ok: false, error: 'not_stopped' });
  assert.deepEqual(b.box.keys, ['menu', 'menu']);
  // Two taps of Stop together are one run.
  const c = studyBox();
  const [x, y] = await Promise.all([c.mini.act(STUDY, 'stop', undefined, '777'), c.mini.act(STUDY, 'stop', undefined, '777')]);
  assert.deepEqual([x, y, c.box.keys], [{ ok: true }, { ok: true }, ['menu']]);
});

test("Plex not answering after Back is not read as stopped", async () => {
  const { box, mini } = studyBox({ backStops: false });
  // Back is taken, and from then on Plex says nothing (an empty or failed answer tells nothing, rule 6).
  const key = (mini as unknown as { d: { key: (...a: unknown[]) => Promise<unknown> } }).d.key;
  (mini as unknown as { d: { key: unknown } }).d.key = async (...a: unknown[]) => {
    const r = await key(...a);
    box.plexDown = true;
    return r;
  };
  assert.deepEqual(await mini.act(STUDY, 'stop', undefined, '777'), { ok: false, error: 'not_stopped' });
});

test("volume on an Apple TV's play: the LG TV of its path when there is one, with its number; else the remote's volume keys, no number and no mute", async () => {
  const lg = studyBox({ lg: true });
  assert.deepEqual(lg.mini.view(STUDY), { canVolume: true, volume: { level: 12, muted: false }, volumeKeys: false, canPower: true, powerSleep: false });
  assert.deepEqual(await lg.mini.act(STUDY, 'volume', 'up', '777'), { ok: true, volume: { level: 13, muted: false } });
  assert.deepEqual(await lg.mini.act(STUDY, 'mute', true, '777'), { ok: true, volume: { level: 13, muted: false } });
  assert.deepEqual([lg.box.lgActs, lg.box.keys], [['up', { mute: true }], []]);
  const keys = studyBox();
  assert.deepEqual(keys.mini.view(STUDY), { canVolume: true, volume: null, volumeKeys: true, canPower: true, powerSleep: true });
  assert.deepEqual(await keys.mini.act(STUDY, 'volume', 'up', '777'), { ok: true });
  assert.deepEqual(await keys.mini.act(STUDY, 'volume', 'down', '777'), { ok: true });
  assert.deepEqual(await keys.mini.act(STUDY, 'mute', true, '777'), { ok: false, error: 'not_here' });
  assert.deepEqual(keys.box.keys, ['volume_up', 'volume_down']);
});

test("Turn off the TV on an Apple TV's play with a path to an LG: only while the LG shows the path's input, the play stopped first, then the LG off", async () => {
  const a = studyBox({ lg: true });
  assert.deepEqual(await a.mini.act(STUDY, 'power', undefined, '777'), { ok: true });
  assert.deepEqual([a.box.keys, a.box.tvOff], [['menu'], 1]);
  for (const [shows, error] of [['other', 'tv_shows_other'], ['unknown', 'tv_not_read']] as const) {
    const b = studyBox({ lg: true, shows });
    assert.deepEqual(await b.mini.act(STUDY, 'power', undefined, '777'), { ok: false, error });
    assert.deepEqual([b.box.keys, b.box.tvOff], [[], 0], shows);
  }
  const off = studyBox({ lg: true, shows: 'off' });
  assert.deepEqual(await off.mini.act(STUDY, 'power', undefined, '777'), { ok: true, note: 'already_off' });
  assert.equal(off.box.tvOff, 0);
  // Not stopped: the TV stays on (the box would play on to a dark screen).
  const stays = studyBox({ lg: true, backStops: false });
  assert.deepEqual(await stays.mini.act(STUDY, 'power', undefined, '777'), { ok: false, error: 'not_stopped' });
  assert.equal(stays.box.tvOff, 0);
  // No path: not from here (the page asks the Apple TV to sleep through its own order route).
  assert.deepEqual(await studyBox().mini.act(STUDY, 'power', undefined, '777'), { ok: false, error: 'not_here' });
});

test("with the Apple TV's controls running, its play is a full item of the mini player: Play/Pause, Stop, volume and Turn off, and the Remote still there", async () => {
  const { appleTvMini } = await import('../src/tv/appletv/mini.ts');
  appleTvPairing.instance = { boxForPlayer: (p: { address?: string }) => (p.address === AT ? { id: BOX_ID, name: 'Study Apple TV' } : null), notePlaying: () => {} } as never;
  appleTvMini.instance = { view: () => ({ canVolume: true, volume: null, volumeKeys: true, canPower: true, powerSleep: true }) } as never;
  const [item] = await nowPlaying(plex as never, new MemState() as never);
  assert.deepEqual(
    [item.via, item.remoteOnly, item.appleTv, item.canVolume, item.volumeKeys, item.canPower, item.powerSleep],
    ['atv', undefined, BOX_ID, true, true, true, true],
  );
  appleTvMini.instance = null;
  appleTvPairing.instance = null;
});

test("the mini player's control route sends a tap for an Apple TV's play to that box's controls, and says their answer", async () => {
  const Fastify = (await import('fastify')).default;
  const { tvRoutes } = await import('../src/routes/tv.ts');
  const { appleTvMini } = await import('../src/tv/appletv/mini.ts');
  const got: unknown[] = [];
  appleTvMini.instance = { act: async (...a: unknown[]) => (got.push(a), a[1] === 'stop' ? { ok: false, error: 'not_stopped' } : { ok: true }) } as never;
  const app = Fastify();
  await app.register(tvRoutes, { secrets: { get: () => ({ plexToken: 'made-up', plexClientId: 'test' }) } as never, state: new MemState() as never });
  const r = await app.inject({ method: 'POST', url: '/api/tvs/control', payload: { player: 'STUDY-PLAYER', box: STUDY, action: 'pause', key: '777' } });
  assert.deepEqual([r.statusCode, r.json()], [200, { ok: true }]);
  const s = await app.inject({ method: 'POST', url: '/api/tvs/control', payload: { player: 'STUDY-PLAYER', box: STUDY, action: 'stop', key: '777' } });
  assert.deepEqual([s.statusCode, s.json()], [409, { error: 'not_stopped' }]);
  assert.deepEqual(got, [[STUDY, 'pause', undefined, '777'], [STUDY, 'stop', undefined, '777']]);
  appleTvMini.instance = null;
  await app.close();
});
