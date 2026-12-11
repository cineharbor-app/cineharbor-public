// The self-test's way "AirPlay" on a box whose way is known (airplay-known): only that way is tried. Set up as the end to end test of selftestair.test.ts: `AirPlayVideo` paired with the stand-in Apple TV (its own player keeps its
// clock: /rate pauses and plays it, /scrub moves it, /stop ends it), a fake Plex that hears Core's timeline as Plex
// does, and the LG the box is connected to (its sound off and back, its input back). Made-up names and keys only.
import './nodocker.ts';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AirPlayVideo } from '../src/tv/airplay/manager.ts';
import { StreamHandles, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { SelfTest, wayWorked, type PlexMark, type SessionLine } from '../src/tv/selftest.ts';
import { selfTestDriver, selfTestScreens, type WaysDeps } from '../src/tv/selftestways.ts';
import { StandInAirPlay } from './airplaystandin.ts';

const LO = [127, 0, 0, 1].join('.');
const BOX = 'a1b2c3d4e5f6';
const boxes: StandInAirPlay[] = [];
after(async () => {
  for (const b of boxes) await b.stop();
});
function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 30_000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const MP4: PlexMeta = { duration: 1_800_000, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4' }] }] };

import type { AirPlayScript } from './airplaystandin.ts';

async function rig(script: Partial<AirPlayScript>, before: (state: ReturnType<typeof store>) => void) {
  const box = new StandInAirPlay({ fetch: false, live: { speed: 100 }, ...script });
  boxes.push(box);
  await box.start();
  const state = store();
  before(state);
  let secret: { airplayPairings?: string } = {};
  const mark: PlexMark = { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 };
  const live = new Map<string, SessionLine>();
  const video = new AirPlayVideo({
    state,
    secrets: { get: () => secret, set: (p) => void (secret = { ...secret, ...p }) },
    target: async () => ({ host: LO, port: box.port }),
    wake: async () => 'awake',
    meta: async () => ({ ...MP4, viewOffset: mark.viewOffsetMs }),
    decide: async () => ({ status: 200, general: { code: 1001, text: 'ok' } }),
    timeline: async (key, st, timeMs, _d, session) => {
      if (st === 'stopped') {
        live.delete(session);
        mark.viewOffsetMs = timeMs;
      } else live.set(session, { ratingKey: key, playerId: session, state: st, viewOffsetMs: timeMs });
    },
    stopConversion: async () => {},
    handles: new StreamHandles(),
    port: 8480,
    firewall: async () => ({ known: false, on: null, blockAll: null, stealth: null, core: null }),
  });
  Object.assign(video.limits, { stepMs: 1500, pollMs: 15, timelineMs: 0, loadMs: 2000, codeMs: 5000 });
  // Paired with the code the TV shows, as the card does.
  assert.deepEqual(video.startPair(BOX), { ok: true });
  await until(() => video.view(BOX).code);
  video.sendCode(BOX, box.script.pin);
  await until(() => video.view(BOX).paired === 'pin');
  const lgSaid: unknown[] = [];
  const ways: WaysDeps = {
    tvs: () => [{ id: 'tv-living', ip: '192.0.2.10', name: 'Living room', clientKey: 'made-up-key' }],
    paths: () => ({ [`atv-${BOX}`]: { tv: 'tv-living', input: 'HDMI_4', inputLabel: 'Switcher' } }),
    castTvs: () => [],
    cast: () => null,
    airplay: () => video,
    pairing: () => ({ list: () => ({ boxes: [{ id: BOX, name: 'Living Apple TV', paired: true, asked: null, power: null, acting: null, act: null }] }) }) as never,
    sessions: async () => [...live.values()],
    serverId: async () => 'abcdef0123456789',
    lg: {
      look: async () => ({ power: 'on', app: 'com.webos.app.hdmi4' }),
      muted: async () => false,
      setMute: async (_t, m) => (lgSaid.push({ mute: m }), true),
      putBack: async (_t, b) => (lgSaid.push(b), true),
      play: async () => {},
      control: async () => {},
      timeline: async () => null,
    },
  };
  const t = new SelfTest({
    state,
    // The box's own way only (the TV's Plex is tested in selftestlg.test.ts).
    screens: () => selfTestScreens(ways).map((x) => ({ ...x, ways: x.ways.filter((y) => y.way === 'airplay') })),
    driver: (x) => selfTestDriver(ways, x),
    plex: {
      mark: async () => ({ ...mark }),
      sessions: ways.sessions,
      setOffset: async (_k, ms) => ((mark.viewOffsetMs = ms), true),
      unwatched: async () => (Object.assign(mark, { viewOffsetMs: 0, viewCount: 0 }), true),
      films: async () => [{ key: '27568', title: 'Short', minutes: 30, fresh: true }],
    },
    watching: () => false,
  });
  Object.assign(t.limits, { advanceMs: 100, pollMs: 10, controlMs: 3000, plexMs: 3000, stopMs: 3000, startMs: 8000, wayMs: 30_000, prepareMs: 1000, restoreMs: 1000, lateMs: 300, lateEveryMs: 20 });
  Object.assign(video.limits, { askMs: 300 });
  return { box, video, state, t, mark };
}

test('the self-test plays an AirPlay box with a known way by that way only: no fallback to the ways known to fail, and a plain word when it fails', async () => {
  // The box's last test kept the play queue and saw AirPlay 2 fail; the box now plays nothing queued.
  const r = await rig({ takes: 'v2' }, (st) => {
    st.set('airplay.ways', { [BOX]: 'queue' });
    st.set('airplay.wayFrom', { [BOX]: { at: Date.now() - 60_000, by: 'test', skip: ['v2'] } });
  });
  Object.assign(r.t.limits, { startMs: 3000 });
  assert.equal((await r.t.start('lg-tv-living')).ok, true);
  await until(() => !r.t.isRunning());
  const w = r.t.last()!.results[0];
  const start = w.steps.find((s) => s.step === 'start')!;
  assert.equal(start.verdict, 'failed', JSON.stringify(w.steps));
  assert.equal(start.why, 'known_way_failed');
  assert.equal(r.box.played.length, 0, 'no /play way tried: they are known to fail');
  assert.equal(r.box.queued.length, 1, 'the known way, once');
  const last = r.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX];
  assert.ok(last.steps.some((l) => /^only the way that worked before: the play queue$/.test(l)), last.steps.join('\n'));
  // A play from the owner's own tap keeps every way (tried last as before).
  assert.deepEqual(r.state.get<Record<string, { skip?: string[] }>>('airplay.wayFrom')![BOX].skip, ['v2'], 'the skip list kept: the self-test is not a tap');
});
