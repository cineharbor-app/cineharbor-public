// The self-test's screens (each LG TV with the players its "Connected to" paths bring to it; a player with no path on
// its own) and its ways driven through their own machines: Google Cast end to end against the stand-in Cast device,
// with a fake Plex that hears Core's timeline as the real one does. Made-up names and keys only.
import './nodocker.ts';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { CastVideo } from '../src/tv/cast/manager.ts';
import { StreamHandles, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { SelfTest, selfTestReport, wayWorked, type PlexMark, type SessionLine } from '../src/tv/selftest.ts';
import { selfTestDriver, selfTestScreenNow, selfTestScreens, selfTestTurnOff, sessionLines, type WaysDeps } from '../src/tv/selftestways.ts';
import { StandInCast } from './caststandin.ts';

const LO = [127, 0, 0, 1].join('.');
const DEV = 'c0ffee012345';
const devices: StandInCast[] = [];
after(async () => {
  for (const d of devices) await d.stop();
});
function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 20_000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function deps(o: Partial<WaysDeps> = {}): WaysDeps {
  return {
    tvs: () => [
      { id: 'tv-living', ip: '192.0.2.10', name: 'Living room', clientKey: 'made-up-key', macs: ['aa:bb:cc:00:11:22'] },
      { id: 'tv-den', ip: '192.0.2.11', name: 'Den' },
    ],
    paths: () => ({ [`cast-${DEV}`]: { tv: 'tv-living', input: 'HDMI_4', inputLabel: 'Switcher' }, 'atv-0123456789ab': { tv: 'tv-living', input: 'HDMI_4', inputLabel: 'Switcher' } }),
    castTvs: () => [
      { key: DEV, name: 'Streamer' },
      { key: 'feedfacecafe', name: 'Bedroom Chromecast' },
    ],
    cast: () => null,
    airplay: () => ({ view: (b: string) => ({ paired: b === '0123456789ab' ? 'pin' : null }) }) as never,
    pairing: () =>
      ({
        list: () => ({
          boxes: [
            { id: '0123456789ab', name: 'Living Apple TV', paired: true, asked: { plex: 'yes' }, power: null },
            { id: 'ba9876543210', name: 'Bedroom Apple TV', paired: true, asked: null, power: null },
          ],
        }),
      }) as never,
    sessions: async () => [],
    serverId: async () => 'abcdef0123456789',
    lg: {
      look: async () => ({ power: 'on', app: 'com.webos.app.hdmi1' }),
      muted: async () => false,
      setMute: async () => true,
      putBack: async () => true,
      play: async () => {},
      control: async () => {},
      timeline: async () => null,
    },
    ...o,
  };
}

test('the screens to choose: each LG TV with the players connected to it, every way they offer; a player with no path is its own, with the word to set one', () => {
  const s = selfTestScreens(deps());
  assert.deepEqual(
    s.map((x) => ({ id: x.id, noPath: !!x.noPath, ways: x.ways.map((w) => `${w.way}:${w.device}`) })),
    [
      { id: 'lg-tv-living', noPath: false, ways: ['lg_plex:lg-tv-living', `cast:cast-${DEV}`, 'airplay:atv-0123456789ab', 'atv_plex:atv-0123456789ab'] },
      { id: 'lg-tv-den', noPath: false, ways: [] },
      { id: 'cast-feedfacecafe', noPath: true, ways: ['cast:cast-feedfacecafe'] },
    ],
    'the Den TV is not paired (no Plex on it from here); the bedroom Apple TV offers no way yet (not asked, no AirPlay)',
  );
});

test('a Google Cast tablet is a screen of its own: offered by itself, without the word to set a path to a TV', () => {
  const s = selfTestScreens(deps({ castTvs: () => [{ key: DEV, name: 'Streamer', form: 'player' }, { key: 'ab12cd34ef56', name: 'Kitchen Tablet', form: 'tablet' }] }));
  const tablet = s.find((x) => x.id === 'cast-ab12cd34ef56');
  assert.ok(tablet);
  assert.equal(tablet.noPath, undefined);
  assert.deepEqual(tablet.ways.map((w) => w.way), ['cast']);
});

test("a TV that is off and has no known network card cannot be woken: the LG's own way is not tried", async () => {
  const d = deps({ tvs: () => [{ id: 'tv-living', ip: '192.0.2.10', clientKey: 'made-up-key' }], lg: { ...deps().lg, look: async () => ({ power: 'no_answer', app: null }) } });
  const drv = selfTestDriver(d, { device: 'lg-tv-living', kind: 'lg_tv', way: 'lg_plex', name: 'x' })!;
  assert.deepEqual(await drv.prepare(), { before: 'off_cannot_wake', saved: null });
});

test('what the TV shows is read before a run: off, its screen off, Plex or its home screen is free; another app or an input is busy; on and silent about it is not known; a player with no TV is free', async () => {
  const look = { power: 'on' as 'on' | 'screen_off' | 'no_answer', app: 'com.webos.app.hdmi1' as string | null };
  const d = deps({ lg: { ...deps().lg, look: async () => ({ ...look }) } });
  const screen = selfTestScreens(d)[0];
  assert.equal(await selfTestScreenNow(d, screen), 'busy');
  look.app = 'netflix';
  assert.equal(await selfTestScreenNow(d, screen), 'busy');
  look.app = 'cdp-30';
  assert.equal(await selfTestScreenNow(d, screen), 'free');
  look.app = 'com.webos.app.home';
  assert.equal(await selfTestScreenNow(d, screen), 'free');
  look.app = null;
  assert.equal(await selfTestScreenNow(d, screen), 'not_known');
  look.power = 'screen_off';
  assert.equal(await selfTestScreenNow(d, screen), 'free');
  look.power = 'no_answer';
  assert.equal(await selfTestScreenNow(d, screen), 'free');
  assert.equal(await selfTestScreenNow(d, { id: 'cast-feedfacecafe', kind: 'cast_tv', name: 'x', ways: [] }), 'free');
});

test("Plex's sessions are read into lines: the title, the player, its state and place", () => {
  assert.deepEqual(sessionLines({ MediaContainer: { Metadata: [{ ratingKey: 7, viewOffset: 61000, Player: { machineIdentifier: 'p1', product: 'Plex for LG', address: '192.0.2.10', state: 'paused' } }, { title: 'none' }] } }), [
    { ratingKey: '7', playerId: 'p1', product: 'Plex for LG', address: '192.0.2.10', state: 'paused', viewOffsetMs: 61000 },
  ]);
  assert.deepEqual(sessionLines(null), []);
});

const SRT = { streamType: 3, codec: 'srt', languageCode: 'heb', key: '/library/streams/91' };
const MP4: PlexMeta = { duration: 1_800_000, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4', Stream: [SRT] }] }] };

async function castEndToEnd(meta: PlexMeta, tracks: number) {
  const dev = new StandInCast({ playsFor: 1_000_000, duration: 1800 });
  devices.push(dev);
  await dev.start();
  // A fake Plex that hears Core's timeline as Plex does: a session per client while it plays, the place kept at "stopped".
  const mark: PlexMark = { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 };
  const live = new Map<string, SessionLine>();
  const state = store();
  const video = new CastVideo({
    state,
    target: async () => ({ host: LO, port: dev.port, model: 'Chromecast with Google TV' }),
    meta: async () => ({ ...meta, viewOffset: mark.viewOffsetMs }),
    decide: async () => ({ status: 200, general: { code: 1001, text: 'ok' } }),
    subtitles: async () => '1\n00:00:01,000 --> 00:00:02,000\nשלום.\n',
    timeline: async (key, st, timeMs, _d, session) => {
      if (st === 'stopped') {
        live.delete(session);
        mark.viewOffsetMs = timeMs;
      } else live.set(session, { ratingKey: key, playerId: session, state: st, viewOffsetMs: timeMs });
    },
    stopConversion: async () => {},
    handles: new StreamHandles(),
    port: 8480,
  });
  Object.assign(video.limits, { stepMs: 1500, pollMs: 15, timelineMs: 0, loadMs: 2000 });
  const backs: unknown[] = [];
  const muted: boolean[] = [];
  const wd = deps({ cast: () => video, lg: { ...deps().lg, muted: async () => false, setMute: async (_t, m) => (muted.push(m), true), putBack: async (_t, b) => (backs.push(b), true) } });
  const t = new SelfTest({
    state,
    screens: () => selfTestScreens(wd).map((s) => ({ ...s, ways: s.ways.filter((w) => w.way === 'cast') })),
    driver: (x) => selfTestDriver(wd, x),
    plex: {
      mark: async () => ({ ...mark }),
      sessions: async () => [...live.values()],
      setOffset: async (_k, ms) => ((mark.viewOffsetMs = ms), true),
      unwatched: async () => (Object.assign(mark, { viewOffsetMs: 0, viewCount: 0 }), true),
      films: async () => [{ key: '27568', title: 'Short', minutes: 30, fresh: true }],
    },
    watching: () => false,
  });
  Object.assign(t.limits, { advanceMs: 80, pollMs: 5, controlMs: 3000, plexMs: 3000, stopMs: 3000, startMs: 8000, wayMs: 30_000, prepareMs: 1000, restoreMs: 1000 });
  assert.equal((await t.start('lg-tv-living')).ok, true);
  await until(() => !t.isRunning());
  const w = t.last()!.results[0];
  assert.ok(wayWorked(w), JSON.stringify(w.steps));
  assert.equal(dev.loads[0].currentTime, 360, 'started a fifth in, from the place the run set in Plex');
  assert.equal(dev.loads[0].tracks.length, tracks, 'the tracks sent');
  const he = dev.loads[0].tracks.findIndex((x) => x.language === 'he') + 1;
  assert.ok(he > 0);
  assert.deepEqual(dev.loads[0].activeTrackIds, [he], 'the Hebrew track on, by its own number among those sent');
  assert.equal(w.steps.find((x) => x.step === 'subtitles')?.verdict, 'ok');
  assert.deepEqual(dev.volumes, [{ muted: true }, { muted: false }], "the device's own sound off, then back");
  assert.deepEqual(muted, [true, false], "and the TV's");
  assert.deepEqual(dev.controls.map((c) => c.type), ['PAUSE', 'PLAY', 'SEEK']);
  assert.equal(dev.stops, 1);
  assert.deepEqual(backs, [{ off: false, app: 'com.webos.app.hdmi1' }], "the TV's input back as it was");
  assert.deepEqual(mark, { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 }, "Plex's place of the title put back");
  assert.equal(t.last()!.plexBack, 'put_back');
  assert.match(selfTestReport(t), /Google Cast device [0-9a-f]{6} · Google Cast: works/);
  assert.equal(state.get('cast.job') && Object.keys(state.get<object>('cast.job')!).length, 0, 'no play left behind');

}

test('Google Cast end to end: started from a place far from the end, muted, playing, paused, resumed, a minute forward, the Hebrew track on, stopped; Plex kept the last place, not watched, and everything put back', async () => {
  await castEndToEnd(MP4, 1);
});

test("Google Cast with several subtitle tracks: the Hebrew one is checked by its own number as the TV says it, not by being the first", async () => {
  const EN = { id: 90, streamType: 3, codec: 'srt', languageCode: 'eng', key: '/library/streams/90' };
  const HE = { ...SRT, id: 91 };
  const two: PlexMeta = { duration: 1_800_000, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4', Stream: [EN, HE] }] }] };
  await castEndToEnd(two, 2);
});

test("a self-test's Cast play cut by a restart does not tell Plex its last place (the run puts the film's place back itself); another play still does", async () => {
  for (const isTest of [true, false]) {
    const state = store();
    state.set('cast.job', { [DEV]: { phase: 'playing', since: Date.now() - 60_000, ratingKey: '27568', posSec: 400, durSec: 1800 } });
    const told: string[] = [];
    const v = new CastVideo({
      state,
      target: async () => null,
      meta: async () => null,
      subtitles: async () => null,
      timeline: async (key, st) => void told.push(`${key} ${st}`),
      stopConversion: async () => {},
      handles: new StreamHandles(),
      port: 8480,
      isTest: () => isTest,
    });
    v.recover();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(told, isTest ? [] : ['27568 stopped']);
  }
});


test('a TV is never turned off by the putting back: on before, its input (its app) comes back; off before, nothing is done to it', async () => {
  const backs: unknown[] = [];
  const look = { power: 'on' as 'on' | 'screen_off' | 'no_answer', app: 'com.webos.app.hdmi1' };
  const d = deps({ lg: { ...deps().lg, look: async () => ({ ...look }), putBack: async (_t, b) => (backs.push(b), true) } });
  const atv = selfTestDriver(d, { device: 'atv-0123456789ab', kind: 'apple_tv', way: 'airplay', name: 'x' })!;
  const on = await atv.prepare();
  assert.deepEqual(on, { before: 'was_on', saved: { tv: { id: 'tv-living', power: 'on', app: 'com.webos.app.hdmi1', apps: ['cdp-30', 'com.webos.app.hdmi4'] } } });
  await atv.finish(on.saved);
  for (const power of ['screen_off', 'no_answer'] as const) {
    look.power = power;
    const off = await atv.prepare();
    Object.assign(look, { power: 'on', app: 'cdp-30' });
    assert.equal(await selfTestDriver(d, { device: 'atv-0123456789ab', kind: 'apple_tv', way: 'airplay', name: 'x' })!.finish(off.saved), null);
  }
  assert.deepEqual(backs, [{ off: false, app: 'com.webos.app.hdmi1' }]);
});

test("the owner's \"Turn it off\" turns a TV off only while it shows the test's input or Plex; its screen already off counts as off", async () => {
  const backs: unknown[] = [];
  const look = { power: 'on' as 'on' | 'screen_off' | 'no_answer', app: 'cdp-30' as string | null };
  const d = deps({ lg: { ...deps().lg, look: async () => ({ ...look }), putBack: async (_t, b) => (backs.push(b), true) } });
  const apps = ['cdp-30', 'com.webos.app.hdmi4'];
  assert.equal(await selfTestTurnOff(d, 'tv-living', apps), 'off');
  look.app = 'com.webos.app.hdmi4';
  assert.equal(await selfTestTurnOff(d, 'tv-living', apps), 'off');
  look.app = 'netflix';
  assert.equal(await selfTestTurnOff(d, 'tv-living', apps), 'showing_other');
  look.power = 'screen_off';
  assert.equal(await selfTestTurnOff(d, 'tv-living', apps), 'off');
  look.power = 'no_answer';
  assert.equal(await selfTestTurnOff(d, 'tv-living', apps), 'no_answer');
  assert.deepEqual(backs, [{ off: true, app: null }, { off: true, app: null }]);
});

test('a TV the test\'s own play woke is saved as such, so the card offers to turn it off', async () => {
  let n = 0;
  const d = deps({
    tvs: () => [{ id: 'tv-living', ip: '192.0.2.10', name: 'Living room', clientKey: 'made-up-key', macs: ['aa:bb:cc:00:11:22'], playerId: 'P1' }],
    lg: { ...deps().lg, look: async () => (n++ === 0 ? { power: 'no_answer', app: null } : { power: 'on', app: 'cdp-30' }), play: async () => ({ name: 'Living room', woke: true }) },
  });
  const drv = selfTestDriver(d, { device: 'lg-tv-living', kind: 'lg_tv', way: 'lg_plex', name: 'x' })!;
  const p = await drv.prepare();
  assert.deepEqual(p.saved?.tv?.power, 'unknown');
  assert.equal(await drv.start('27568', new AbortController().signal), true);
  assert.equal(drv.woke?.(), true);
});

// --- the owner's Nov 19 runs: each check against what a manual viewing shows (item 5) ------------------------------

test("Plex sees a play by Watch on TV under CineHarbor's own report for the TV (cineharbor-tv-<player>), as Plex lists it in a viewing by hand", () => {
  const d = deps({ tvs: () => [{ id: 'tv-living', ip: '192.0.2.10', name: 'Living room', clientKey: 'made-up-key', playerId: 'p1a2b3c4d5' }] });
  const drv = selfTestDriver(d, { device: 'lg-tv-living', kind: 'lg_tv', way: 'lg_plex', name: 'Living room' })!;
  assert.equal(drv.mine({ ratingKey: '1', playerId: 'cineharbor-tv-p1a2b3c4d5', product: 'CineHarbor' }), true, "the relay's own report");
  assert.equal(drv.mine({ ratingKey: '1', playerId: 'p1a2b3c4d5' }), true, "the TV's app reporting itself");
  assert.equal(drv.mine({ ratingKey: '1', playerId: 'cineharbor-tv-other' }), false);
  assert.equal(drv.mine({ ratingKey: '1', playerId: 'cineharbor-cast-p1a2b3c4d5' }), false);
});

test("the LG's power is read with time for a whole first read (its connection and pairing take seconds), not 4 s", async () => {
  const asked: number[] = [];
  const d = deps({ lg: { ...deps().lg, look: async (_t, ms) => (asked.push(ms), { power: 'on', app: 'com.webos.app.hdmi1' }) } });
  const drv = selfTestDriver(d, { device: 'lg-tv-living', kind: 'lg_tv', way: 'lg_plex', name: 'Living room' })!;
  assert.equal((await drv.prepare()).before, 'was_on');
  assert.ok(asked[0] >= 15_000, String(asked[0]));
  const { SELFTEST_LIMITS } = await import('../src/tv/selftest.ts');
  assert.ok(SELFTEST_LIMITS.prepareMs > asked[0], 'the step waits longer than the read it holds');
});

test("Plex on the Apple TV: a play order that found Plex's search not open (the box not ready) is tried once more, and when it still fails it is said as not ready, not as the box saying no", async () => {
  const box = { id: '0123456789ab', name: 'Living Apple TV', paired: true, asked: { plex: 'yes' }, power: null, acting: null as string | null, act: null as { at: number; what: string; code: string } | null };
  const codes = ['search_not_open', 'playing'];
  const orders: number[] = [];
  const pairing = {
    list: () => ({ boxes: [box] }),
    startPlay: () => {
      orders.push(Date.now());
      box.acting = 'play';
      setTimeout(() => ((box.acting = null), (box.act = { at: Date.now(), what: 'play', code: codes.shift() ?? 'search_not_open' })), 20);
      return { ok: true };
    },
    remoteKey: async () => ({ ok: true }),
    remoteClose: () => ({ ok: true }),
    startOrder: () => ({ ok: true }),
    boxForPlayer: () => null,
  };
  const d = deps({ pairing: () => pairing as never, atvRetryMs: 100 });
  const t = { device: 'atv-0123456789ab', kind: 'apple_tv' as const, way: 'atv_plex' as const, name: 'Living Apple TV' };
  const drv = selfTestDriver(d, t)!;
  assert.equal(await drv.start('27568', new AbortController().signal), true, 'played at the second try');
  assert.equal(orders.length, 2);
  assert.ok(orders[1] - orders[0] >= 100, 'the box was left a moment first');
  codes.push('search_not_open', 'search_not_open');
  const drv2 = selfTestDriver(d, t)!;
  assert.equal(await drv2.start('27568', new AbortController().signal), false);
  assert.equal(drv2.failWhy?.(), 'box_not_ready');
  codes.push('box_playing');
  const drv3 = selfTestDriver(d, t)!;
  const n = orders.length;
  assert.equal(await drv3.start('27568', new AbortController().signal), false);
  assert.equal(orders.length, n + 1, 'something of the owner playing on the box: never tried again');
  assert.equal(drv3.failWhy?.(), 'box_busy');
});

test("AirPlay's reading is the box's own word on its place (when it said it), not Core's guess from the time since or from a jump it asked", async () => {
  let heard: { state: string; positionSec: number | null; at: number } | null = { state: 'playing', positionSec: 812, at: 1000 };
  const air = {
    view: () => ({ paired: 'pin' }),
    nowList: () => [{ device: '0123456789ab', ratingKey: '1', state: 'playing', positionSec: 872, at: 5000 }],
    isRunning: () => true,
    heardOf: () => heard,
    play: () => ({ ok: true }),
    command: async () => ({ ok: true }),
    stopPlay: () => ({ ok: true }),
  };
  const drv = selfTestDriver(deps({ airplay: () => air as never }), { device: 'atv-0123456789ab', kind: 'apple_tv', way: 'airplay', name: 'Living Apple TV' })!;
  assert.deepEqual(await drv.read(), { state: 'playing', positionSec: 812, at: 1000, source: 'device' });
  heard = null;
  assert.deepEqual({ ...(await drv.read())!, at: 0 }, { state: 'buffering', positionSec: null, at: 0, source: 'device' }, 'nothing said yet: no place');
});

test("a film the owner chose over the test's own play (Google Cast or AirPlay: a new title ends the one playing) is never read, paused, moved or stopped by the test", async () => {
  for (const way of ['cast', 'airplay'] as const) {
    let playing = '27568';
    let started = false;
    const calls: string[] = [];
    const machine = {
      view: () => ({ paired: 'pin' }),
      nowList: () => (started ? [{ device: way === 'cast' ? DEV : '0123456789ab', ratingKey: playing, state: 'playing', positionSec: 300, at: Date.now() }] : []),
      isRunning: () => started,
      play: () => ((started = true), { ok: true }),
      // As the real machines: a control for another title than the one playing acts on nothing.
      command: async (_d: string, action: string, _v?: unknown, key?: string) => (calls.push(`${action} ${key ?? 'any'}`), key !== undefined && key !== playing ? { ok: false, error: 'other_title' } : { ok: true }),
      stopPlay: () => (calls.push('stopPlay any'), { ok: true }),
      readMuted: async () => false,
      setMute: async () => true,
    };
    const d = deps(way === 'cast' ? { cast: () => machine as never } : { airplay: () => machine as never });
    const drv = selfTestDriver(d, way === 'cast' ? { device: `cast-${DEV}`, kind: 'cast_tv', way: 'cast', name: 'x' } : { device: 'atv-0123456789ab', kind: 'apple_tv', way: 'airplay', name: 'x' })!;
    assert.equal(await drv.start('27568', new AbortController().signal), true);
    assert.equal((await drv.read())?.positionSec, 300, 'its own play is read');
    // The owner chose another title on the same device: it replaced the test's film.
    playing = '999';
    assert.notEqual((await drv.read())?.positionSec, 300, `${way}: the owner's film is not read as the test's`);
    assert.equal(await drv.pause(), false);
    assert.equal(await drv.resume(), false);
    assert.equal(await drv.seek!(400), false);
    assert.equal(await drv.stop(), false, `${way}: the owner's film is not stopped`);
    assert.ok(!calls.includes('stopPlay any') && calls.every((c) => c.endsWith(' 27568')), `${way}: ${calls.join(', ')}`);
  }
});

test("the test's own Google Cast play never takes the place of a film already playing on the device: the way is said busy (not known), nothing sent", async () => {
  const plays: string[] = [];
  const machine = {
    nowList: () => [{ device: DEV, ratingKey: '999', state: 'playing', positionSec: 300, at: Date.now() }],
    isRunning: () => true,
    play: (_d: string, key: string) => (plays.push(key), { ok: true }),
    command: async () => ({ ok: true }),
    stopPlay: () => ({ ok: true }),
  };
  const drv = selfTestDriver(deps({ cast: () => machine as never }), { device: `cast-${DEV}`, kind: 'cast_tv', way: 'cast', name: 'x' })!;
  assert.equal(await drv.start('27568', new AbortController().signal), false);
  assert.deepEqual(plays, []);
  assert.equal(drv.failWhy?.(), 'box_busy');
});
