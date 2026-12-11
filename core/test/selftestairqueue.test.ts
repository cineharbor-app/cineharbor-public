// AirPlay on the play queue (the owner's boxes of tvOS 26 and 27 take only that way): a jump goes as the queue's own
// `seek` (Nov 19: /scrub was taken and the film did not move), and the self-test reads the box's own words on its place.
// `AirPlayVideo` paired with the stand-in Apple TV, whose queued film keeps its own clock; made-up names and keys only.
import './nodocker.ts';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AirPlayVideo } from '../src/tv/airplay/manager.ts';
import { StreamHandles, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { SelfTest, wayVerdict, type PlexMark, type SessionLine } from '../src/tv/selftest.ts';
import { selfTestDriver, selfTestScreens, type WaysDeps } from '../src/tv/selftestways.ts';
import { StandInAirPlay, type AirPlayScript } from './airplaystandin.ts';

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

/** A box of the owner's kind: /playback-info refused, the film queued, its place said on the event channel. */
async function queueBox(script: Partial<AirPlayScript> = {}) {
  const box = new StandInAirPlay({ fetch: false, takes: 'queue', infoStatus: 403, answersInfo: true, playsFor: 1_000_000, live: { speed: 100 }, ...script });
  boxes.push(box);
  await box.start();
  const state = store();
  // The way that worked before on this box: the play queue.
  state.set('airplay.ways', { [BOX]: 'queue' });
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
  assert.deepEqual(video.startPair(BOX), { ok: true });
  await until(() => video.view(BOX).code);
  video.sendCode(BOX, box.script.pin);
  await until(() => video.view(BOX).paired === 'pin');
  return { box, video, state, mark, live };
}

test("on the play queue, the mini player's jump goes as the queue's own seek, naming the queued item, and the box moves there; /scrub is never sent", async () => {
  const { box, video } = await queueBox();
  assert.equal(video.play(BOX, '27568', 'start').ok, true);
  await until(() => (video.heardOf(BOX)?.positionSec ?? 0) > 0 && video.heardOf(BOX)?.state === 'playing');
  const from = video.heardOf(BOX)!.positionSec!;
  assert.deepEqual(await video.command(BOX, 'skip', 600), { ok: true });
  assert.equal(box.seeks.length, 1);
  assert.equal(box.seeks[0].uuid, String(box.queued[0].item.uuid), 'the queued item, by its own uuid');
  assert.equal(box.seeks[0].kind, 'request');
  assert.ok(Math.abs(box.seeks[0].sec - (from + 600)) < 60, `${box.seeks[0].sec} vs ${from + 600}`);
  assert.deepEqual(box.scrubs, [], 'no /scrub: the queue way does not take it');
  // The box's own next word on its place is past the jump.
  const at = Date.now();
  await until(() => (video.heardOf(BOX)?.at ?? 0) > at && (video.heardOf(BOX)?.positionSec ?? 0) >= from + 550);
  video.stopPlay(BOX);
  await until(() => video.summary().running === 0);
});

test("a box that refuses the queue's seek is asked by /scrub after it", async () => {
  const { box, video } = await queueBox({ queueSeekStatus: 400 });
  assert.equal(video.play(BOX, '27568', 'start').ok, true);
  await until(() => video.heardOf(BOX)?.state === 'playing');
  await video.command(BOX, 'skip', 30);
  assert.equal(box.seeks.length, 1);
  assert.equal(box.scrubs.length, 1);
  video.stopPlay(BOX);
  await until(() => video.summary().running === 0);
});

test('the self-test on the play queue: played, paused, played again, a minute forward and stopped, each read from the box\'s own words', async () => {
  const { box, video, mark, live } = await queueBox();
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
      setMute: async () => true,
      putBack: async () => true,
      play: async () => {},
      control: async () => {},
      timeline: async () => null,
    },
  };
  const t = new SelfTest({
    state: store(),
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
  Object.assign(t.limits, { advanceMs: 100, pollMs: 10, controlMs: 3000, plexMs: 3000, stopMs: 3000, startMs: 8000, wayMs: 40_000, prepareMs: 1000, restoreMs: 1000, lateMs: 300, lateEveryMs: 20, moveMs: 3000, resumeMs: 3000, seekMs: 3000, clearMs: 100, clearEveryMs: 20 });
  assert.equal((await t.start('lg-tv-living')).ok, true);
  await until(() => !t.isRunning(), 60_000);
  const w = t.last()!.results[0];
  assert.deepEqual(wayVerdict(w), { verdict: 'works', missing: [], unsure: [] }, JSON.stringify(w.steps));
  assert.equal(w.steps.find((x) => x.step === 'seek')?.verdict, 'ok');
  assert.equal(box.seeks.length, 1);
  assert.deepEqual(box.scrubs, []);
  assert.equal(video.summary().running, 0, 'no play left behind');
});
