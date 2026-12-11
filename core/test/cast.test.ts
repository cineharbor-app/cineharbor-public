// Google Cast video: the state machine of each device (connecting, launching, loading, playing, the ends, a restart in
// the middle), the choice of the film, the Hebrew track, and the one-time address the device fetches it from.
// Against a stand-in Cast device (caststandin.ts) and a stand-in Plex on the loopback. Made-up names only.
import './nodocker.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import Fastify from 'fastify';
import { CastVideo, type CastDeps } from '../src/tv/cast/manager.ts';
import { chooseCastStream, hebrewSubtitle } from '../src/tv/cast/stream.ts';
import { StreamHandles, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { castRoutes } from '../src/routes/cast.ts';
import { castReport } from '../src/tv/cast/report.ts';
import { StandInCast, type CastScript } from './caststandin.ts';
import type { FwState } from '../src/system/firewall.ts';

const LO = [127, 0, 0, 1].join('.');
const DEV = 'c0ffee012345';
const devices: StandInCast[] = [];
const servers: { close: () => unknown }[] = [];
after(async () => {
  for (const d of devices) await d.stop();
  for (const s of servers) await s.close();
});

const SRT = { streamType: 3, codec: 'srt', languageCode: 'heb', key: '/library/streams/91' };
const MP4: PlexMeta = { duration: 7_200_000, viewOffset: 600_000, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4', Stream: [SRT] }] }] };
/** A 700 s film kept at 600 s: the stand-in's few seconds of play reach its last three minutes. */
const SHORT_MP4: PlexMeta = { duration: 700_000, viewOffset: 600_000, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4', Stream: [SRT] }] }] };
const MKV: PlexMeta = { duration: 7_200_000, viewOffset: 600_000, Media: [{ container: 'mkv', videoCodec: 'hevc', audioCodec: 'eac3', Part: [{ key: '/library/parts/12/1700000000/file.mkv', container: 'mkv', Stream: [SRT] }] }] };
const HEVC_MP4: PlexMeta = { duration: 7_200_000, Media: [{ container: 'mp4', videoCodec: 'hevc', audioCodec: 'aac', Part: [{ key: '/library/parts/13/1700000000/file.mp4', container: 'mp4' }] }] };
const HEBREW = '1\n00:00:01,000 --> 00:00:02,000\n‫שלום.\n\n2\n00:10:05,000 --> 00:10:07,000\nעוד\n';

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 5000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(script: Partial<CastScript> = {}, o: { meta?: PlexMeta | null; found?: boolean; model?: string | null; state?: ReturnType<typeof store>; subtitles?: string | null; port?: number; handles?: StreamHandles; firewall?: FwState; decide?: CastDeps['decide']; pathTv?: boolean; shows?: 'input' | 'other' | 'off' | 'unknown'; stopConversionMs?: number; lg?: { level: { level: number; muted: boolean } | null; answer?: { ok: false; error: string } } } = {}) {
  const d = new StandInCast(script);
  devices.push(d);
  await d.start();
  const state = o.state ?? store();
  const told: { state: string; timeMs: number; session: string }[] = [];
  /** The film's length Plex was told with each position. */
  const lengths: number[] = [];
  const conversionsStopped: string[] = [];
  const handles = o.handles ?? new StreamHandles();
  const streamsSet: { part: number; s: Record<string, number> }[] = [];
  const turnedOff: string[] = [];
  const lgActs: unknown[] = [];
  const deps: CastDeps = {
    state,
    target: async () => (o.found === false ? null : { host: LO, port: d.port, model: o.model === undefined ? 'Chromecast with Google TV' : o.model }),
    meta: async () => (o.meta === undefined ? MP4 : o.meta),
    decide: o.decide ?? (async () => ({ status: 200, general: { code: 1001, text: 'Direct play not available; Conversion OK' } })),
    subtitles: async () => (o.subtitles === undefined ? HEBREW : o.subtitles),
    timeline: async (_k, s, timeMs, d, session) => void (told.push({ state: s, timeMs, session }), lengths.push(d)),
    stopConversion: async (s) => {
      conversionsStopped.push(s);
      if (o.stopConversionMs) await new Promise((r) => setTimeout(r, o.stopConversionMs));
    },
    handles,
    port: o.port ?? 8480,
    firewall: async () => o.firewall ?? { known: false, on: null, blockAll: null, stealth: null, core: null },
    setStreams: async (part, s) => void streamsSet.push({ part, s }),
    canTurnOff: () => o.pathTv === true,
    turnOff: async (dev) => (turnedOff.push(dev), true),
    pathShown: async () => o.shows ?? 'input',
    // The LG TV of the device's path, for the volume (tv/pathvolume.ts); none unless the test gives one.
    ...(o.lg
      ? {
          lgVolume: {
            has: () => true,
            level: () => o.lg!.level,
            refresh: () => void lgActs.push('refresh'),
            act: async (_dev: string, act: unknown) => {
              lgActs.push(act);
              if (o.lg!.answer) return o.lg!.answer as never;
              const l = o.lg!.level ?? { level: 20, muted: false };
              o.lg!.level = act === 'up' ? { ...l, level: l.level + 1 } : act === 'down' ? { ...l, level: l.level - 1 } : { ...l, muted: (act as { mute: boolean }).mute };
              return { ok: true as const, volume: o.lg!.level };
            },
          },
        }
      : {}),
  };
  const v = new CastVideo(deps);
  Object.assign(v.limits, { stepMs: 1500, pollMs: 15, timelineMs: 0, loadMs: 300 });
  return { d, v, state, told, handles, conversionsStopped, streamsSet, turnedOff, lengths, lgActs };
}

test('a film plays on a Cast device from Plex\'s kept position through a one-time address; saved before anything is sent, and Plex hears where it is until its end', async () => {
  // A film whose end the stand-in reaches (it plays a few seconds): FINISHED there is the film's real end.
  const s = await setup({ playsFor: 3 }, { meta: SHORT_MP4 });
  const r = s.v.play(DEV, '27568', 'kept');
  assert.equal(r.ok, true);
  assert.equal(s.v.summary().jobs[0]?.phase, 'connecting', 'saved first (rule 1)');
  await until(() => s.d.loads.length === 1);
  const l = s.d.loads[0];
  assert.equal(l.currentTime, 600);
  assert.equal(l.contentType, 'video/mp4');
  assert.match(l.contentId, /^http:\/\/127\.0\.0\.1:8480\/api\/cast\/stream\/[0-9a-f]{32}\/library\/parts\/11\/1700000000\/file\.mp4$/);
  assert.ok(!/token/i.test(l.contentId));
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'ended');
  assert.deepEqual(s.told.map((t) => t.state), ['playing', 'playing', 'playing', 'stopped']);
  assert.equal(s.told.at(-1)?.timeMs, 606_000);
  assert.equal(s.told[0].session, `cineharbor-cast-${DEV}`);
  assert.equal(s.handles.count, 0, 'the address ends with the play');
  assert.equal(s.v.summary().counts.ended, 1);
});

test('"From the start" starts at 0; a file the device does not play as it is goes by Plex\'s HLS from the film\'s 0, the device is told the kept position, and its positions are the film\'s as they are', async () => {
  const start = await setup({ playsFor: 1 });
  start.v.play(DEV, '27568', 'start');
  await until(() => start.d.loads.length === 1);
  assert.equal(start.d.loads[0].currentTime, 0);
  await until(() => start.v.view(DEV).phase === null);

  const hls = await setup({ playsFor: 2 }, { meta: MKV });
  hls.v.play(DEV, '27568', 'kept');
  await until(() => hls.d.loads.length === 1);
  const l = hls.d.loads[0];
  // Plex numbers a session's pieces from its offset: a device told 0 asked for pieces Plex never made (0.9.280).
  assert.equal(l.currentTime, 600, 'the device is told the kept position');
  assert.equal(new URL(chooseCastStream(MKV, '27568', 600, 's', null)!.path, 'http://x').searchParams.get('offset'), '0', 'Plex is asked from the film\'s 0');
  assert.equal(l.contentType, 'application/x-mpegurl');
  assert.match(l.contentId, /\/api\/cast\/stream\/[0-9a-f]{32}\/video\/:\/transcode\/universal\/start\.m3u8$/);
  await until(() => hls.v.view(DEV).phase === null);
  // The device said 2 s, then 4 s: the film's 602 s and 604 s.
  assert.deepEqual(hls.told.map((t) => t.timeMs), [602_000, 604_000, 604_000]);
  assert.deepEqual(hls.conversionsStopped, [`cineharbor-cast-${DEV}`], "Plex's conversion is ended with the play");
});

test('HEVC in MP4 plays as it is on a Google TV, and by HLS on a device Google does not promise HEVC for (or one whose model is not known)', () => {
  assert.equal(chooseCastStream(HEVC_MP4, '1', 0, 's', 'Google TV Streamer')?.how, 'direct');
  assert.equal(chooseCastStream(HEVC_MP4, '1', 0, 's', 'Chromecast')?.how, 'hls');
  assert.equal(chooseCastStream(HEVC_MP4, '1', 0, 's', null)?.how, 'hls');
  assert.equal(chooseCastStream(MP4, '1', 0, 's', null)?.how, 'direct', 'H.264 and AAC in MP4: every Cast device');
  assert.equal(chooseCastStream({ ...MP4, Media: [{ ...MP4.Media![0], audioCodec: 'ac3' }] }, '1', 0, 's', 'Google TV Streamer')?.how, 'hls', 'AC-3 only passes through: not promised');
  assert.match(chooseCastStream(MKV, '1', 90, 'cineharbor-cast-x', null)?.path ?? '', /X-Plex-Platform=Chrome&/, 'asked as a browser asks: the "Chromecast" client had no HLS target for this film (the owner\'s Plex refused it)');
  assert.equal(chooseCastStream({ duration: 1 }, '1', 0, 's', null), null);
  assert.equal(hebrewSubtitle(MP4), '/library/streams/91');
  assert.equal(hebrewSubtitle({ Media: [{ Part: [{ Stream: [{ ...SRT, languageCode: 'eng' }, { ...SRT, codec: 'pgs' }, { ...SRT, key: '/elsewhere/9' }] }] }] }), null);
});

test('the Hebrew subtitles go with the film as a WebVTT track Core serves itself, on the film\'s own times also by HLS; without a Hebrew file, no track', async () => {
  const direct = await setup({ playsFor: 1 });
  direct.v.play(DEV, '27568', 'kept');
  await until(() => direct.d.loads.length === 1);
  const t = direct.d.loads[0].tracks[0];
  assert.match(t.trackContentId ?? '', /\/api\/cast\/stream\/([0-9a-f]{32})\/subtitles\.vtt$/);
  const handle = /stream\/([0-9a-f]{32})\//.exec(t.trackContentId!)![1];
  assert.equal(direct.handles.textOf(handle, 'subtitles.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n\u200fשלום.\u200f\n\n00:10:05.000 --> 00:10:07.000\n\u200fעוד\u200f\n');
  assert.deepEqual(direct.d.loads[0].activeTrackIds, [1]);
  await until(() => direct.v.view(DEV).phase === null);

  const hls = await setup({ playsFor: 1 }, { meta: MKV });
  hls.v.play(DEV, '27568', 'kept');
  await until(() => hls.d.loads.length === 1);
  const h = /stream\/([0-9a-f]{32})\//.exec(hls.d.loads[0].tracks[0].trackContentId!)![1];
  // Plex's HLS now runs from the film's 0 and the device is told where to start: the track keeps the film's times.
  assert.equal(hls.handles.textOf(h, 'subtitles.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n\u200fשלום.\u200f\n\n00:10:05.000 --> 00:10:07.000\n\u200fעוד\u200f\n', 'the film\'s own times');
  await until(() => hls.v.view(DEV).phase === null);

  const none = await setup({ playsFor: 1 }, { subtitles: null });
  none.v.play(DEV, '27568', 'kept');
  await until(() => none.d.loads.length === 1);
  assert.deepEqual(none.d.loads[0].tracks, []);
  await until(() => none.v.view(DEV).phase === null);
});

test("the owner's stop stops the device and ends the play as stopped", async () => {
  const s = await setup({ playsFor: 10_000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.view(DEV).positionSec !== null);
  assert.deepEqual(s.v.stopPlay(DEV), { ok: true });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'stopped');
  assert.equal(s.d.stops, 1);
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.v.stopPlay(DEV), { ok: false, error: 'not_playing' });
});

test('a restart in the middle is said as "not known", with Plex told the last position heard and its conversion ended; the job is removed', async () => {
  const state = store();
  state.set('cast.job', { [DEV]: { phase: 'playing', since: 1, ratingKey: '27568', startSec: 600, how: 'hls', posSec: 1234, durSec: 7200 } });
  const s = await setup({}, { state });
  s.v.recover();
  assert.equal(s.v.view(DEV).last?.end, 'not_known');
  assert.deepEqual(s.told, [{ state: 'stopped', timeMs: 1_234_000, session: `cineharbor-cast-${DEV}` }]);
  assert.deepEqual(s.conversionsStopped, [`cineharbor-cast-${DEV}`]);
  assert.deepEqual(state.get('cast.job'), {});
  assert.equal(s.v.summary().counts.not_known, 1);
});

test('each way a play can fail ends in its own fixed word, within its limits, and leaves nothing open', async () => {
  const cases: [Partial<CastScript>, Parameters<typeof setup>[1], string][] = [
    [{}, { found: false }, 'not_found'],
    [{}, { meta: null }, 'plex_no_answer'],
    [{}, { meta: { duration: 1 } }, 'plex_no_file'],
    [{ launch: 'fail' }, {}, 'launch_failed'],
    [{ load: 'fail' }, {}, 'device_refused'],
    // It never fetched anything from Core: said as such, not as a film that did not start.
    [{ after: 'never' }, {}, 'device_never_asked'],
    [{ after: 'error' }, {}, 'device_error'],
    [{ silentAfterLoad: true }, {}, 'device_no_answer'],
    [{ dropAfterLoad: true }, {}, 'connection_lost'],
  ];
  for (const [script, o, end] of cases) {
    const s = await setup(script, o);
    if (end === 'device_no_answer') Object.assign(s.v.limits, { stepMs: 150 });
    s.v.play(DEV, '27568', 'kept');
    await until(() => s.v.view(DEV).phase === null, 8000);
    assert.equal(s.v.view(DEV).last?.end, end, end);
    assert.equal(s.handles.count, 0, `${end}: no address left open`);
    assert.equal(s.v.isRunning(DEV), false);
  }
});

test('the device fetches the film and its subtitles through Core\'s relay: at home only, with the headers a Cast player needs, never the token', async () => {
  // A stand-in Plex: the file's part (it checks the token in the header) and nothing else.
  const plexSaw: { url: string; token: string | undefined }[] = [];
  const plex = http.createServer((req, res) => {
    plexSaw.push({ url: req.url ?? '', token: req.headers['x-plex-token'] as string | undefined });
    if (req.url === '/library/parts/11/1700000000/file.mp4') return void res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4', 'content-length': '4' }).end('MP4!');
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => plex.listen(0, LO, r));
  servers.push({ close: () => new Promise((r) => plex.close(r)) });
  const app = Fastify();
  const handles = new StreamHandles();
  const plexFor = () => ({ base: `http://${LO}:${(plex.address() as { port: number }).port}`, token: 'made-up-token', clientId: 'cineharbor' });
  // The routes need the manager; the play itself comes from the stand-in's fetch below.
  let video: CastVideo | null = null;
  await app.register(castRoutes, { video: () => video!, handles, devices: () => [{ key: DEV, name: 'Made-Up Den TV', model: 'Google TV Streamer' }], item: async () => ({ ratingKey: '27568' }), plex: plexFor });
  await app.listen({ port: 0, host: LO });
  servers.push({ close: () => app.close() });
  const port = (app.server.address() as { port: number }).port;
  const s = await setup({ playsFor: 5, fetch: true }, { port, handles });
  video = s.v;
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.d.fetched.length === 2);
  const [film, track] = s.d.fetched;
  assert.equal(film.status, 206);
  assert.equal(film.body, 'MP4!');
  assert.equal(film.cors, '*');
  assert.equal(track.status, 200);
  assert.equal(track.cors, '*');
  assert.match(track.body ?? '', /^WEBVTT/);
  assert.deepEqual(plexSaw, [{ url: '/library/parts/11/1700000000/file.mp4', token: 'made-up-token' }], 'Plex saw the file only, with the token in a header; the track is Core\'s own');
  // From away (the tunnel), or another address under the handle: refused. A preflight is answered.
  const handle = /stream\/([0-9a-f]{32})\//.exec(film.url)![1];
  const far = await app.inject({ method: 'GET', url: `/api/cast/stream/${handle}/library/parts/11/1700000000/file.mp4`, headers: { 'cf-connecting-ip': '198.51.100.7' } });
  assert.equal(far.statusCode, 403);
  const other = await app.inject({ method: 'GET', url: `/api/cast/stream/${handle}/library/parts/99/1/other.mp4` });
  assert.equal(other.statusCode, 404);
  const pre = await app.inject({ method: 'OPTIONS', url: `/api/cast/stream/${handle}/subtitles.vtt` });
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers['access-control-allow-origin'], '*');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('the routes: the Cast TVs with what each is doing, play and stop by the device\'s mark, and nothing of an address or an id', async () => {
  const s = await setup({ playsFor: 10_000 });
  const app = Fastify();
  await app.register(castRoutes, { video: () => s.v, handles: s.handles, devices: () => [{ key: DEV, name: 'Made-Up Den TV', model: 'Chromecast' }], item: async () => ({ ratingKey: '27568' }), plex: () => null });
  const list = (await app.inject({ method: 'GET', url: '/api/cast' })).json();
  assert.deepEqual(Object.keys(list.devices), [DEV]);
  assert.equal(list.devices[DEV].name, 'Made-Up Den TV');
  assert.equal(list.devices[DEV].phase, null);
  assert.equal(list.devices[DEV].form, 'tv', 'a device whose form is not said is named as a TV');
  assert.equal((await app.inject({ method: 'POST', url: '/api/cast/zz/play', payload: { key: '1', from: 'kept' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/api/cast/${DEV}/play`, payload: { key: '1', from: 'sideways' } })).statusCode, 400);
  const go = await app.inject({ method: 'POST', url: `/api/cast/${DEV}/play`, payload: { key: '27568', from: 'start' } });
  assert.equal(go.statusCode, 200);
  // A second tap of the same title: it already plays there, nothing is restarted.
  const again = await app.inject({ method: 'POST', url: `/api/cast/${DEV}/play`, payload: { key: '27568', from: 'start' } });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error, 'already_playing');
  await until(() => s.v.view(DEV).phase === 'playing');
  const playing = JSON.stringify((await app.inject({ method: 'GET', url: '/api/cast' })).json());
  assert.ok(!playing.includes(LO) && !/[0-9a-f]{32}/.test(playing), 'no address and no handle in the answer');
  assert.equal((await app.inject({ method: 'POST', url: `/api/cast/${DEV}/stop` })).statusCode, 200);
  await until(() => s.v.view(DEV).phase === null);
  await app.close();
});

// --- State now and the report ----------------------------------------------------------------------------------

test('State now says a saved play that nothing follows, and a film address left open, as faults; a calm one as idle, with no mark of a device', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const st = store();
  st.set('cast.job', { [DEV]: { phase: 'playing', since: 1000 } });
  st.set('cast.counts', { plays: 3, ended: 1, stopped: 1, device_error: 1 });
  st.set('cast.last', { [DEV]: { at: 3_000_000, end: 'device_error', how: 'hls', steps: [] } });
  const line = (cast: object | undefined) => stateNow({ now: 3_600_000, get: st.get, holds: [], engines: { phase: 'ready' }, cast } as never).find((l) => l.machine === 'Google Cast video');
  const bad = line({ running: 0, handles: 1 })!;
  assert.equal(bad.broken?.length, 2, bad.broken?.join(' | '));
  assert.ok(bad.broken!.some((b) => b.includes('not following')));
  assert.ok(bad.broken!.some((b) => b.includes('film address')));
  st.set('cast.job', {});
  const calm = line({ running: 0, handles: 0 })!;
  assert.deepEqual(calm.broken, []);
  assert.equal(calm.state, "idle (used only on the owner's tap) · plays 3: ended 1, stopped 1, not known 0, failed 1 · the last ended: device error (Plex's HLS), 10 min ago");
  assert.ok(!JSON.stringify(calm).includes(DEV));
  // Never used: no line at all.
  const fresh = store();
  assert.equal(stateNow({ now: 1, get: fresh.get, holds: [], engines: { phase: 'ready' }, cast: { running: 0, handles: 0 } } as never).find((l) => l.machine === 'Google Cast video'), undefined);
});

test('the report says how plays ended in fixed words, devices as "device 1, 2": no name, mark, address, handle or token', async () => {
  const { castReport } = await import('../src/tv/cast/report.ts');
  const s = await setup({ playsFor: 2 }, { meta: SHORT_MP4 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === null);
  const text = castReport(s.v);
  assert.match(text, /plays since counting: 1 \(ended 1\)/);
  assert.match(text, /device 1, its last play: ended \(the file as it is, with the Hebrew subtitles\)/);
  assert.match(text, /the first position the device said: 602 s\n/);
  for (const x of [DEV, LO, String(s.d.port), 'Made-Up', 'made-up']) assert.ok(!text.includes(x), `the report never names ${x}`);
  assert.ok(!/[0-9a-f]{32}/.test(text), 'no handle');
  assert.equal(castReport(null), '(not running)');
});

/** Core's Cast film routes on the loopback, sharing the manager's handles, with a stand-in Plex. */
async function castRoutesUp(plexAnswer: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const plex = http.createServer(plexAnswer);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  servers.push({ close: () => new Promise((r) => plex.close(r)) });
  const app = Fastify();
  const handles = new StreamHandles();
  let video: CastVideo | null = null;
  await app.register(castRoutes, { video: () => video!, handles, devices: () => [{ key: DEV, name: 'Made-Up Den TV', model: 'Google TV Streamer' }], item: async () => ({ ratingKey: '27568' }), plex: () => ({ base: `http://${LO}:${(plex.address() as { port: number }).port}`, token: 'made-up-token', clientId: 'cineharbor' }) });
  await app.listen({ port: 0, host: LO });
  servers.push({ close: () => app.close() });
  return { handles, port: (app.server.address() as { port: number }).port, set: (v: CastVideo) => (video = v) };
}

test('every request of the Cast device for its film and track is traced with its kind, Core\'s answer and Plex\'s; one that took them but never played is "did not start"', async () => {
  const r = await castRoutesUp((_req, res) => void res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4', 'content-length': '4' }).end('MP4!'));
  const s = await setup({ after: 'never', fetch: true }, { port: r.port, handles: r.handles });
  r.set(s.v);
  Object.assign(s.v.limits, { askMs: 2000, loadMs: 400 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'never_started');
  const text = s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  assert.match(text, /the device asked Core: the file, 0 s after the load, answered 206 \(Plex 206\)/);
  assert.match(text, /the device asked Core: the subtitles, 0 s after the load, answered 200/);
  assert.match(text, /the device asked Core 2 time\(s\) in all: the file 1, the subtitles 1; answers: 200 x1, 206 x1/);
});

test('a Cast device that asked but got only errors says so with the status; one that asked nothing names the firewall only when it is on and keeps Core out', async () => {
  const r = await castRoutesUp((_req, res) => void res.writeHead(500).end());
  const s = await setup({ after: 'never', fetch: true }, { port: r.port, handles: r.handles, subtitles: null });
  r.set(s.v);
  Object.assign(s.v.limits, { askMs: 2000, loadMs: 400 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'device_got_errors');
  assert.equal(s.v.view(DEV).last?.code, 500);
  for (const [fw, why] of [
    [{ known: true, on: true, blockAll: false, stealth: false, core: 'blocked' }, 'firewall_blocks'],
    [{ known: true, on: false, blockAll: false, stealth: false, core: null }, 'firewall_off'],
  ] as [FwState, string][]) {
    const q = await setup({ after: 'never' }, { firewall: fw });
    Object.assign(q.v.limits, { askMs: 100, loadMs: 3000 });
    q.v.play(DEV, '27568', 'kept');
    await until(() => q.v.view(DEV).phase === null);
    assert.equal(q.v.view(DEV).last?.end, 'device_never_asked');
    assert.equal(q.v.view(DEV).last?.why, why);
    assert.match(q.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n'), /the device asked Core nothing within 0 s of the load[\s\S]*the Mac's firewall: /);
  }
});

test('a Cast device gets the same browser question with its own targets: AAC sound only, H.264 pictures; Plex\'s refusal ends the play before anything is loaded', async () => {
  const q = (model: string | null) => new URL(chooseCastStream(MKV, '27568', 426, `cineharbor-cast-${DEV}`, model)!.path, 'http://x').searchParams;
  for (const model of ['Google TV Streamer', null]) {
    const p = q(model);
    assert.equal(p.get('X-Plex-Platform'), 'Chrome');
    assert.equal(p.get('X-Plex-Client-Identifier'), `cineharbor-cast-${DEV}`);
    assert.equal(p.get('directStreamAudio'), '0');
    // Google promises AC-3 only passed through, and HEVC in HLS only in fMP4 pieces: H.264 and AAC in MPEG-TS.
    assert.equal(p.get('X-Plex-Client-Profile-Extra'), 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac&replace=true)');
  }
  const s = await setup({ playsFor: 1 }, { meta: MKV, decide: async () => ({ status: 400, general: { code: 2000, text: 'Neither direct play nor conversion is available.' } }) });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'plex_cannot_prepare');
  assert.deepEqual(s.d.loads, [], 'nothing loaded on the TV');
  assert.match(s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n'), /Plex's decision \(400\): general 2000, Neither direct play nor conversion is available/);
});

test("the first pieces the device gets are traced with their size and Plex's type, so a report shows what the player was given", async () => {
  const SESSION = `cineharbor-cast-${DEV}`;
  const r = await castRoutesUp((req, res) => {
    const u = req.url ?? '';
    if (u.startsWith('/video/:/transcode/universal/start.m3u8')) return void res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\nsession/${SESSION}/base/index.m3u8\n`);
    if (u.endsWith('.ts')) return void res.writeHead(200, { 'content-type': 'video/MP2T', 'content-length': '1000' }).end(Buffer.alloc(1000, 0x47));
    res.writeHead(404).end();
  });
  const s = await setup({ after: 'never' }, { meta: MKV, port: r.port, handles: r.handles, subtitles: null });
  r.set(s.v);
  Object.assign(s.v.limits, { askMs: 5000, loadMs: 5000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.d.loads.length === 1);
  const at = new URL(s.d.loads[0].contentId);
  const base = at.pathname.replace(/video\/:\/transcode\/universal\/start\.m3u8$/, '');
  for (const n of ['00000', '00001', '00002']) {
    const got = await fetch(`${at.origin}${base}video/:/transcode/universal/session/${SESSION}/base/${n}.ts`);
    assert.equal((await got.arrayBuffer()).byteLength, 1000);
  }
  await new Promise((res) => setTimeout(res, 100));
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  const text = s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  assert.equal((text.match(/the device got a piece: 1000 bytes \(video\/mp2t\)/g) ?? []).length, 2, text);
  assert.match(text, /the device asked Core 3 time\(s\) in all: a piece 3; answers: 200 x3; bytes passed: 3000/);
});

test('the path to the screen is walked before the device is looked for, and a walk that fails does not stop the play', async () => {
  const s = await setup({ playsFor: 1 });
  const order: string[] = [];
  const deps = (s.v as unknown as { d: CastDeps }).d;
  const target = deps.target;
  deps.target = async (k) => (order.push('target'), target(k));
  deps.path = async (k) => {
    order.push(`path ${k}`);
    throw new Error('the TV did not answer');
  };
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.d.loads.length === 1);
  assert.deepEqual(order.slice(0, 2), [`path ${DEV}`, 'target']);
});

test("the first piece the device's first playlist names is traced by its number (digits only), so a report shows what the device was told to ask", async () => {
  const SESSION = `cineharbor-cast-${DEV}`;
  const r = await castRoutesUp((req, res) => {
    const u = req.url ?? '';
    if (u.startsWith('/video/:/transcode/universal/start.m3u8')) return void res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\nsession/${SESSION}/base/index.m3u8\n`);
    if (u.endsWith('/index.m3u8')) return void res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n00426.ts\n#EXTINF:2,\n00427.ts\n');
    res.writeHead(404).end();
  });
  const s = await setup({ after: 'never' }, { meta: MKV, port: r.port, handles: r.handles, subtitles: null });
  r.set(s.v);
  Object.assign(s.v.limits, { askMs: 5000, loadMs: 5000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.d.loads.length === 1);
  const at = new URL(s.d.loads[0].contentId);
  const base = at.pathname.replace(/video\/:\/transcode\/universal\/start\.m3u8$/, '');
  await (await fetch(`${at.origin}${base}video/:/transcode/universal/session/${SESSION}/base/index.m3u8`)).text();
  await new Promise((res) => setTimeout(res, 100));
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  const text = s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  assert.match(text, /the device's first playlist begins with piece 426/);
});

// ---- The mini player (cast-mini): a play by Google Cast is listed and controlled from Core's own state ----

test("a Cast play is listed for the mini player from Core's own state, and Pause, Play, a jump and Stop go to the device", async () => {
  const s = await setup({ playsFor: 1000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  const [n] = s.v.nowList();
  assert.equal(n.device, DEV);
  assert.equal(n.ratingKey, '27568');
  assert.equal(n.state, 'playing');
  assert.ok(n.positionSec! >= 600, String(n.positionSec));
  assert.ok(n.at > 0);
  assert.deepEqual(await s.v.command(DEV, 'pause'), { ok: true });
  assert.deepEqual(await s.v.command(DEV, 'play'), { ok: true });
  assert.deepEqual(await s.v.command(DEV, 'seek', 1_000_000), { ok: true });
  assert.deepEqual(await s.v.command(DEV, 'skip', 30), { ok: true });
  assert.deepEqual(s.d.controls.slice(0, 3), [{ type: 'PAUSE' }, { type: 'PLAY' }, { type: 'SEEK', currentTime: 1000 }]);
  // A jump counts from where the device was last heard, moved on by the time since while it plays.
  assert.equal(s.d.controls[3].type, 'SEEK');
  assert.ok(Math.abs(s.d.controls[3].currentTime! - 1030) < 5, String(s.d.controls[3].currentTime));
  assert.deepEqual(await s.v.command(DEV, 'stop'), { ok: true });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.d.stops, 1);
  assert.equal(s.v.view(DEV).last?.end, 'stopped');
  assert.deepEqual(s.v.nowList(), []);
  assert.deepEqual(await s.v.command(DEV, 'pause'), { ok: false, error: 'not_playing' });
});

test('every stall of the device is traced, its start with the film\'s position and its end with how long it lasted, and counted for the play', async () => {
  const s = await setup({
    playsFor: 1000,
    say: [
      { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'PLAYING', currentTime: 600 }] },
      { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'BUFFERING', currentTime: 612 }] },
      { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'PLAYING', currentTime: 612 }] },
    ],
  });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing');
  await new Promise((r) => setTimeout(r, 300));
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  const text = s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  assert.match(text, /buffering began at 612 s of the film, \d+ s into the play/);
  assert.match(text, /buffering ended after \d+ ms/);
  assert.match(text, /buffering: 1 time\(s\), \d+ ms in all/);
});

// ---- A play stopped on the TV itself (cast-mini): Core notices, tells Plex "stopped" and ends the conversion ----

async function stoppedOnTv(push: (d: StandInCast) => void, end: string, said: RegExp, meta: PlexMeta = MKV, limits: Partial<CastVideo['limits']> = {}) {
  const s = await setup({ playsFor: 100000 }, { meta });
  Object.assign(s.v.limits, limits);
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  push(s.d);
  await until(() => s.v.view(DEV).phase === null, 4000);
  assert.equal(s.v.view(DEV).last?.end, end);
  const text = s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  assert.match(text, said);
  assert.equal(s.told.at(-1)?.state, 'stopped', 'Plex was told "stopped" last');
  const n = s.told.length;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.told.length, n, 'nothing more told to Plex after the end');
  assert.deepEqual(s.conversionsStopped, [`cineharbor-cast-${DEV}`], "Plex's conversion is ended");
  assert.deepEqual(s.v.nowList(), []);
}

test("the TV's own remote closing its player (Back or Home) ends the play as stopped on the TV, at once", async () => {
  await stoppedOnTv((d) => d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [] } }), 'stopped_on_device', /the TV closed its player/);
});

test("a stop said by the TV (IDLE, CANCELLED) ends the play as stopped on the TV; the film's end (FINISHED) as ended", async () => {
  await stoppedOnTv((d) => d.push('media', { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'IDLE', idleReason: 'CANCELLED' }] }), 'stopped_on_device', /the TV said the film was stopped there/);
  await stoppedOnTv((d) => d.push('media', { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'IDLE', idleReason: 'FINISHED' }] }), 'ended', /the TV said the film ended/, { ...MKV, duration: 700_000, viewOffset: 600_000 });
});

test('another film on the TV (another media session) ends this play as interrupted', async () => {
  await stoppedOnTv((d) => d.push('media', { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 99, playerState: 'PLAYING' }] }), 'interrupted', /another film plays on the TV/);
});

test('our connection to the TV\'s player closed by the TV ends the play, and Plex hears "stopped"', async () => {
  await stoppedOnTv((d) => d.push('connection', { type: 'CLOSE' }), 'connection_lost', /the connection to the device closed/);
});

// ---- The check of cast-mini (8b9e825a): an older media session's statuses around the LOAD never end the new play ----

async function keepsPlaying(script: Partial<CastScript>) {
  const s = await setup({ playsFor: 100000, ...script });
  s.v.play(DEV, '27568', 'kept');
  await new Promise((r) => setTimeout(r, 600));
  const r = { phase: s.v.view(DEV).phase, last: s.v.view(DEV).last?.end ?? null };
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  return r;
}
const OLD = (x: Record<string, unknown>) => ({ type: 'MEDIA_STATUS', status: [{ mediaSessionId: 3, ...x }] });

test("an older film's end said by the TV just before it took this one (IDLE, INTERRUPTED) does not end the new play (check P1)", async () => {
  assert.deepEqual(await keepsPlaying({ beforeLoad: [OLD({ playerState: 'IDLE', idleReason: 'INTERRUPTED' })] }), { phase: 'playing', last: null });
});
test("an older film's end said right after the TV took this one does not end the new play (check P2)", async () => {
  assert.deepEqual(await keepsPlaying({ afterLoadNow: [OLD({ playerState: 'IDLE', idleReason: 'INTERRUPTED' })] }), { phase: 'playing', last: null });
});
test("an older film's status sent before the LOAD's own answer is not taken for it (check P3)", async () => {
  assert.deepEqual(await keepsPlaying({ beforeLoad: [OLD({ playerState: 'PLAYING', currentTime: 100 })] }), { phase: 'playing', last: null });
});
test("an older film that ended (IDLE, FINISHED) just before does not end the new play (check P4)", async () => {
  assert.deepEqual(await keepsPlaying({ beforeLoad: [OLD({ playerState: 'IDLE', idleReason: 'FINISHED' })] }), { phase: 'playing', last: null });
});

test('a control from a page that shows another title than the one playing now acts on nothing, and says so (check P6)', async () => {
  const s = await setup({ playsFor: 100000 });
  s.v.play(DEV, '99999', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing');
  assert.deepEqual(await s.v.command(DEV, 'stop', undefined, '27568'), { ok: false, error: 'other_title' });
  assert.deepEqual(await s.v.command(DEV, 'pause', undefined, '27568'), { ok: false, error: 'other_title' });
  assert.equal(s.v.view(DEV).phase, 'playing');
  assert.deepEqual(s.d.controls, []);
  assert.deepEqual(await s.v.command(DEV, 'stop', undefined, '99999'), { ok: true });
  await until(() => s.v.view(DEV).phase === null);
  // A Stop for a play that ended meanwhile: said as already over.
  assert.deepEqual(await s.v.command(DEV, 'stop', undefined, '99999'), { ok: false, error: 'not_playing' });
});

test("a jump never goes past the film's length or before its start (check P7)", async () => {
  const s = await setup({ playsFor: 100000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  await s.v.command(DEV, 'seek', 99_000_000_000);
  await s.v.command(DEV, 'skip', -1e9);
  assert.deepEqual(s.d.controls.map((c) => c.currentTime), [7200, 0]);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a TV whose status names no application at all counts as its player closed (check, low)', async () => {
  await stoppedOnTv((d) => d.push('receiver', { type: 'RECEIVER_STATUS', status: { volume: { level: 1 } } }), 'stopped_on_device', /the TV closed its player/);
});

// ---- The mini player's controls for a play by Google Cast, as the LG TVs' (cast-tracks) ----

const HEB = { id: 91, streamType: 3, codec: 'srt', languageCode: 'heb', displayTitle: 'Hebrew (SRT External)', key: '/library/streams/91', selected: true };
const ENG = { id: 92, streamType: 3, codec: 'srt', languageCode: 'eng', displayTitle: 'English (SRT External)', key: '/library/streams/92' };
const PGS = { id: 93, streamType: 3, codec: 'pgs', languageCode: 'eng', displayTitle: 'English (PGS)' };
const A_ENG = { id: 201, streamType: 2, codec: 'dca', languageCode: 'eng', displayTitle: 'English (DTS-HD MA 5.1)', selected: true };
const A_HEB = { id: 202, streamType: 2, codec: 'ac3', languageCode: 'heb', displayTitle: 'עברית (AC3 5.1)' };
const TRACKED: PlexMeta = { duration: 7_200_000, viewOffset: 600_000, Media: [{ container: 'mkv', videoCodec: 'hevc', audioCodec: 'dca', Part: [{ id: 12, key: '/library/parts/12/1700000000/file.mkv', container: 'mkv', Stream: [A_ENG, A_HEB, HEB, ENG, PGS] }] }] };

test('the subtitles of a Cast play are chosen from the mini player: each text file of the title is a track of the film, switched on the TV and kept in Plex', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  // Every text file Plex has for the title goes with the film, Hebrew on; a picture subtitle (PGS) cannot be one.
  const l = s.d.loads[0];
  assert.deepEqual(l.tracks.map((t) => t.language), ['he', 'en']);
  assert.deepEqual(l.activeTrackIds, [1]);
  assert.deepEqual(s.v.nowList()[0].subtitles, [
    { id: 91, label: 'Hebrew (SRT External)', selected: true },
    { id: 92, label: 'English (SRT External)', selected: false },
  ]);
  assert.deepEqual(await s.v.command(DEV, 'subtitle', 92), { ok: true });
  assert.deepEqual(await s.v.command(DEV, 'subtitle', 0), { ok: true });
  assert.deepEqual(s.d.edits, [[2], []]);
  assert.deepEqual(s.streamsSet, [{ part: 12, s: { subtitleStreamID: 92 } }, { part: 12, s: { subtitleStreamID: 0 } }]);
  assert.equal(s.v.nowList()[0].subtitles!.some((x) => x.selected), false);
  assert.deepEqual(await s.v.command(DEV, 'subtitle', 93), { ok: false, error: 'bad_value' }, 'a picture subtitle is not offered');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('the sound of a Cast play by HLS is chosen from the mini player: kept in Plex, the conversion begun again from where it is, and the same play goes on', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  assert.deepEqual(s.v.nowList()[0].audio, [
    { id: 201, label: 'English (DTS-HD MA 5.1)', selected: true },
    { id: 202, label: 'עברית (AC3 5.1)', selected: false },
  ]);
  // Around the new LOAD the TV says the film it replaces ended: that is the change's own doing, not this play's end.
  s.d.script.beforeLoad = [{ type: 'MEDIA_STATUS', status: [{ mediaSessionId: s.d.mediaId, playerState: 'IDLE', idleReason: 'INTERRUPTED' }] }];
  assert.deepEqual(await s.v.command(DEV, 'audio', 202), { ok: true });
  assert.deepEqual(s.streamsSet, [{ part: 12, s: { audioStreamID: 202 } }]);
  assert.deepEqual(s.conversionsStopped, [`cineharbor-cast-${DEV}`], "Plex's conversion is begun again");
  assert.equal(s.d.loads.length, 2, 'loaded again on the TV');
  assert.ok(s.d.loads[1].currentTime >= 600, String(s.d.loads[1].currentTime));
  assert.deepEqual(s.d.loads[1].activeTrackIds, [1], 'the subtitles chosen stay');
  // The new film on the TV is this play's own: it goes on.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.v.view(DEV).phase, 'playing');
  assert.equal(s.v.nowList()[0].audio!.find((a) => a.selected)?.id, 202);
  const text = () => s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  assert.match(text(), /the sound changed: loaded again from \d+ s/);
  assert.equal(s.v.view(DEV).last?.end, 'stopped');
});

test("the TV's volume and its mute are set from the mini player, as for an LG TV", async () => {
  const s = await setup({ playsFor: 100000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  assert.deepEqual(s.v.nowList()[0].volume, { level: 50, muted: false });
  assert.equal(s.v.nowList()[0].canVolume, true);
  assert.deepEqual(await s.v.command(DEV, 'volume', 'up'), { ok: true });
  assert.deepEqual(await s.v.command(DEV, 'mute', true), { ok: true });
  assert.deepEqual(s.d.volumes, [{ level: 0.55 }, { muted: true }]);
  assert.deepEqual(s.v.nowList()[0].volume, { level: 55, muted: true });
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test("with a path to an LG TV, the mini player's volume is that LG's: one step a tap, mute, and its own number shown; nothing is sent to the device", async () => {
  const s = await setup({ playsFor: 100000 }, { lg: { level: { level: 20, muted: false } } });
  s.d.volume.controlType = 'fixed';
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  assert.equal(s.v.nowList()[0].canVolume, true);
  assert.deepEqual(s.v.nowList()[0].volume, { level: 20, muted: false });
  assert.deepEqual(await s.v.command(DEV, 'volume', 'up'), { ok: true, volume: { level: 21, muted: false } });
  assert.deepEqual(await s.v.command(DEV, 'volume', 'up'), { ok: true, volume: { level: 22, muted: false } });
  assert.deepEqual(await s.v.command(DEV, 'mute', true), { ok: true, volume: { level: 22, muted: true } });
  assert.ok(s.lgActs.includes('refresh'), "the LG's level is asked for the list");
  assert.deepEqual(s.lgActs.filter((a) => a !== 'refresh'), ['up', 'up', { mute: true }]);
  assert.deepEqual(s.d.volumes, [], 'nothing to the device');
  assert.deepEqual(s.v.nowList()[0].volume, { level: 22, muted: true });
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('the LG of the path showing something else, or not read, leaves the volume as it is and says why', async () => {
  for (const error of ['tv_shows_other', 'tv_not_read']) {
    const s = await setup({ playsFor: 100000 }, { lg: { level: { level: 20, muted: false }, answer: { ok: false, error } } });
    s.v.play(DEV, '27568', 'kept');
    await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
    assert.deepEqual(await s.v.command(DEV, 'volume', 'up'), { ok: false, error });
    assert.deepEqual(s.d.volumes, []);
    s.v.stopPlay(DEV);
    await until(() => s.v.view(DEV).phase === null);
  }
});

test('a device whose own volume is fixed, with no path to an LG, offers no volume buttons but says the volume is set on the TV', async () => {
  const s = await setup({ playsFor: 100000 });
  s.d.volume.controlType = 'fixed';
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  assert.equal(s.v.nowList()[0].canVolume, false);
  assert.equal(s.v.nowList()[0].volumeFixed, true);
  assert.deepEqual(await s.v.command(DEV, 'volume', 'up'), { ok: false, error: 'not_here' });
  assert.deepEqual(s.d.volumes, []);
  // A status whose volume does not say how it is controlled leaves it fixed.
  const seq = s.v.nowList().length;
  s.d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [{ appId: 'CC1AD845', transportId: 'web-5' }], volume: { level: 0.4, muted: false } } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(seq, 1);
  assert.equal(s.v.nowList()[0].volumeFixed, true);
  assert.equal(s.v.nowList()[0].canVolume, false);
  // One that says "attenuation" makes it the device's own again.
  s.d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [{ appId: 'CC1AD845', transportId: 'web-5' }], volume: { level: 0.4, muted: false, controlType: 'attenuation' } } });
  await until(() => s.v.nowList()[0]?.canVolume === true);
  assert.deepEqual(s.v.nowList()[0].volume, { level: 40, muted: false });
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a Stop pressed while the sound change waits on Plex is the end: the film is not loaded again after it', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED, stopConversionMs: 300 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  const change = s.v.command(DEV, 'audio', 202);
  await new Promise((r) => setTimeout(r, 50));
  s.v.stopPlay(DEV);
  assert.deepEqual(await change, { ok: false, error: 'not_playing' });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.d.loads.length, 1, 'no LOAD after the STOP');
  assert.equal(s.v.view(DEV).last?.end, 'stopped');
});

test('an end the TV says while the sound change waits on Plex stops the change, and the play ends as that end', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED, stopConversionMs: 300 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  const change = s.v.command(DEV, 'audio', 202);
  await new Promise((r) => setTimeout(r, 50));
  s.d.push('media', { type: 'MEDIA_STATUS', status: [{ mediaSessionId: s.d.mediaId, playerState: 'IDLE', idleReason: 'CANCELLED' }] });
  assert.deepEqual(await change, { ok: false, error: 'not_playing' });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.d.loads.length, 1);
  assert.equal(s.v.view(DEV).last?.end, 'stopped_on_device');
});

test('one sound change at a time for a play: a second while one is under way is answered busy', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED, stopConversionMs: 200 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  const first = s.v.command(DEV, 'audio', 202);
  assert.deepEqual(await s.v.command(DEV, 'audio', 201), { ok: false, error: 'busy' });
  assert.deepEqual(await first, { ok: true });
  assert.equal(s.d.loads.length, 2);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a paused film whose sound is changed is loaded again paused', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  s.d.paused = true;
  await until(() => s.v.nowList()[0]?.state === 'paused');
  assert.deepEqual(await s.v.command(DEV, 'audio', 202), { ok: true });
  assert.equal(s.d.loads[1].autoplay, false);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a sound Plex took but the TV refused to load is shown as the one Plex keeps, and the trace says so', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  s.d.script.load = 'fail';
  assert.deepEqual(await s.v.command(DEV, 'audio', 202), { ok: false, error: 'device_no_answer' });
  assert.equal(s.v.nowList()[0].audio!.find((a) => a.selected)?.id, 202);
  const text = () => s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  assert.match(text(), /Plex keeps the new sound, but the TV did not take the film again/);
});

test('subtitles switched on a TV that did not answer show what the TV says it shows at its next status', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: TRACKED });
  Object.assign(s.v.limits, { stepMs: 300 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  s.d.silentEdits = true;
  assert.deepEqual(await s.v.command(DEV, 'subtitle', 92), { ok: false, error: 'device_no_answer' });
  // The TV did switch: its next status says track 2 (English) is on.
  await until(() => s.v.nowList()[0]?.subtitles?.find((x) => x.selected)?.id === 92, 3000);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('volume taps while one is still out count from the level asked last, not the one heard', async () => {
  const s = await setup({ playsFor: 100000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
  await Promise.all([s.v.command(DEV, 'volume', 'up'), s.v.command(DEV, 'volume', 'up')]);
  assert.deepEqual(s.d.volumes, [{ level: 0.55 }, { level: 0.6 }]);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('"Turn off the TV" does nothing while the TV of the path shows something else, or cannot be read: the play goes on', async () => {
  for (const [shows, error] of [['other', 'tv_shows_other'], ['unknown', 'tv_not_read']] as const) {
    const s = await setup({ playsFor: 100000 }, { pathTv: true, shows });
    s.v.play(DEV, '27568', 'kept');
    await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1);
    assert.deepEqual(await s.v.command(DEV, 'power'), { ok: false, error });
    assert.equal(s.d.stops, 0);
    assert.deepEqual(s.turnedOff, []);
    assert.equal(s.v.view(DEV).phase, 'playing');
    s.v.stopPlay(DEV);
    await until(() => s.v.view(DEV).phase === null);
  }
});

test('"Turn off the TV" with the TV of the path already off stops the play and says the TV was already off: nothing is sent to the TV', async () => {
  const s = await setup({ playsFor: 100000 }, { pathTv: true, shows: 'off' });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1 && s.told.length > 0);
  assert.deepEqual(await s.v.command(DEV, 'power'), { ok: true, note: 'already_off' });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.turnedOff, []);
});

test('"Turn off the TV" for a Cast device goes through its path to the screen: the play is stopped first (Plex told "stopped"), then that LG TV is turned off; with no path it is not offered', async () => {
  const s = await setup({ playsFor: 100000 }, { pathTv: true });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.v.nowList().length === 1 && s.told.length > 0);
  assert.equal(s.v.nowList()[0].canPower, true);
  assert.deepEqual(await s.v.command(DEV, 'power'), { ok: true });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.d.stops, 1);
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.turnedOff, [DEV]);
  const none = await setup({ playsFor: 100000 });
  none.v.play(DEV, '27568', 'kept');
  await until(() => none.v.view(DEV).phase === 'playing' && none.v.nowList().length === 1);
  assert.equal(none.v.nowList()[0].canPower, false);
  assert.deepEqual(await none.v.command(DEV, 'power'), { ok: false, error: 'not_here' });
  assert.equal(none.v.view(DEV).phase, 'playing');
  none.v.stopPlay(DEV);
  await until(() => none.v.view(DEV).phase === null);
});

// ---- Home on a Google TV (cast-home, the owner on 0.9.284): its player goes to the background, paused, still listed ----

test("a TV that was on the film and then says, twice, that it left it (another input, standby, its home screen) ends the play as stopped on the TV", async () => {
  const ours = { appId: 'CC1AD845', transportId: 'web-5' };
  const on = { isActiveInput: true, isStandBy: false };
  // Asked by Core while it follows: first on the film, then away (the stand-in answers so from then on).
  const away = (gone: Record<string, unknown>) => (d: StandInCast) => {
    d.receiver = on;
    setTimeout(() => (d.receiver = gone), 300);
  };
  // The two readings must be a little apart (a short flicker is one reading); here that is 250 ms, not 5 s.
  const apart = { awayApartMs: 250 };
  await stoppedOnTv(away({ isActiveInput: false, isStandBy: false }), 'stopped_on_device', /the TV left the film \(another input\)/, MKV, apart);
  await stoppedOnTv(away({ isActiveInput: true, isStandBy: true }), 'stopped_on_device', /the TV left the film \(standby\)/, MKV, apart);
  // Pushed by the TV: on the film, then twice its home screen.
  await stoppedOnTv((d) => {
    d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [ours], ...on } });
    for (const ms of [100, 500]) setTimeout(() => d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [{ ...ours, isIdleScreen: true }], ...on } }), ms);
  }, 'stopped_on_device', /the TV left the film \(its home screen\)/, MKV, apart);
});

test('one short "not our input" moment, pushed by the TV and then answered to Core, is one reading: the play goes on (re-check P7b)', async () => {
  const ours = { appId: 'CC1AD845', transportId: 'web-5' };
  const s = await setup({ playsFor: 100000 }, { meta: MKV });
  Object.assign(s.v.limits, { pollMs: 100 });
  s.d.receiver = { isStandBy: false, isActiveInput: true };
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 1);
  await until(() => s.d.receiverAsked >= 2, 3000);
  // A soundbar waking claims the input for a moment: the TV pushes it, and answers so to Core's next question.
  const asked = s.d.receiverAsked;
  s.d.receiver = { isStandBy: false, isActiveInput: false };
  s.d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [ours], isStandBy: false, isActiveInput: false } });
  await until(() => s.d.receiverAsked > asked, 3000);
  await new Promise((r) => setTimeout(r, 50));
  s.d.receiver = { isStandBy: false, isActiveInput: true };
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(s.v.view(DEV).phase, 'playing');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a converted film paused, played (buffering) and paused again at the same place counts its pause afresh (re-check P11)', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: MKV });
  Object.assign(s.v.limits, { pausedMs: 400 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  const sess = (s.v as unknown as { running: Map<string, { session: { info: () => Promise<unknown> } }> }).running.get(DEV)!.session;
  let st = 'paused';
  sess.info = async () => ({ state: st, positionSec: 900, durationSec: 7200 });
  await new Promise((r) => setTimeout(r, 300));
  st = 'buffering';
  await new Promise((r) => setTimeout(r, 300));
  st = 'paused';
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(s.v.view(DEV).phase, 'playing', 'a new pause of 150 ms is not 400 ms');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a device never seen on our input in this play (behind a switcher, no CEC) is not taken as gone (check P1)', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: MKV });
  s.d.receiver = { isActiveInput: false, isStandBy: false };
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  await until(() => s.d.receiverAsked >= 3, 3000);
  assert.equal(s.v.view(DEV).phase, 'playing');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a TV still waking (standby for its first second) is not taken as gone (check P2)', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: MKV });
  s.d.receiver = { isStandBy: true, isActiveInput: true };
  setTimeout(() => (s.d.receiver = { isStandBy: false, isActiveInput: true }), 1500);
  s.v.play(DEV, '27568', 'kept');
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(s.v.view(DEV).phase, 'playing');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('"not our input" said once before the film played, and nothing more, is not taken as gone (check P3)', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: MKV });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.d.loads.length === 1);
  s.d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [{ appId: 'CC1AD845', transportId: 'web-5' }], isActiveInput: false } });
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(s.v.view(DEV).phase, 'playing');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a TV that never says whether it is on our input is not taken as gone (a missing word is not "no")', async () => {
  const s = await setup({ playsFor: 100000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  s.d.push('receiver', { type: 'RECEIVER_STATUS', status: { applications: [{ appId: 'CC1AD845', transportId: 'web-5' }], volume: { level: 0.4 } } });
  await until(() => s.d.receiverAsked >= 2, 3000);
  assert.equal(s.v.view(DEV).phase, 'playing');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a converted play (Plex HLS) paused long on the TV is ended there: stopped on the TV, its conversion ended, Plex told "stopped" at its place', async () => {
  const s = await setup({ playsFor: 100000 }, { meta: MKV });
  Object.assign(s.v.limits, { pausedMs: 200 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  s.d.paused = true;
  await until(() => s.v.view(DEV).phase === null, 4000);
  assert.equal(s.v.view(DEV).last?.end, 'paused_too_long');
  assert.equal(s.d.stops, 1);
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.conversionsStopped, [`cineharbor-cast-${DEV}`]);
});

test('a play of the file as it is, paused long and released, tells Plex a new place when it is moved while paused', async () => {
  const s = await setup({ playsFor: 100000 });
  Object.assign(s.v.limits, { pausedMs: 200 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  s.d.paused = true;
  await until(() => s.told.at(-1)?.state === 'stopped', 3000);
  const n = s.told.length;
  assert.deepEqual(await s.v.command(DEV, 'seek', 1_000_000), { ok: true });
  await until(() => s.told.length > n, 3000);
  assert.deepEqual([s.told.at(-1)?.state, s.told.at(-1)?.timeMs], ['stopped', 1_000_000]);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a play of the file as it is paused long on the TV is told to Plex as stopped (viewing mode ends), and is still followed: played again, Plex hears it plays', async () => {
  const s = await setup({ playsFor: 100000 });
  Object.assign(s.v.limits, { pausedMs: 200 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  s.d.paused = true;
  await until(() => s.told.at(-1)?.state === 'stopped', 3000);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.v.view(DEV).phase, 'playing', 'the play is still followed');
  assert.equal(s.told.filter((t) => t.state === 'stopped').length, 1, 'said once');
  assert.equal(s.told.at(-1)?.state, 'stopped', 'nothing more while it stays paused');
  s.d.paused = false;
  await until(() => s.told.at(-1)?.state === 'playing', 3000);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  assert.match(s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n'), /paused on the TV for \d+ min: Plex told stopped; still followed/);
});

test('the report shows a play that is being followed, with its steps so far, not only the plays that ended', async () => {
  const { castReport } = await import('../src/tv/cast/report.ts');
  const s = await setup({ playsFor: 100000 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  const text = castReport(s.v);
  assert.match(text, /device 1, playing now:/);
  assert.match(text, /\n {2}the device took the film/);
  assert.ok(!text.includes(DEV), 'no mark');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

// ---- "Watched to the end" after a few minutes (the owner, Home then an end two minutes later) ----

test("Plex is told the film's own length and the last place the TV said while it played, never a length the TV says (a converted film's grows as Plex converts)", async () => {
  // The TV says the film is 700 s long (what Plex had converted so far), Plex knows 7200 s.
  const s = await setup({ playsFor: 100000, duration: 700 }, { meta: MKV });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 1);
  assert.ok(s.lengths.every((l) => l === 7_200_000), s.lengths.join(','));
  // The TV says FINISHED far from the end (its player dropped in the background): not the film's end.
  s.d.push('media', { type: 'MEDIA_STATUS', status: [{ mediaSessionId: s.d.mediaId, playerState: 'IDLE', idleReason: 'FINISHED' }] });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'stopped_on_device');
  const last = s.told.at(-1)!;
  assert.equal(last.state, 'stopped');
  assert.ok(last.timeMs < 700_000, `told ${last.timeMs}`);
  assert.equal(s.lengths.at(-1), 7_200_000);
  const text = s.state.get<Record<string, { steps: string[] }>>('cast.last')![DEV].steps.join('\n');
  assert.match(text, /the TV said the film ended, but it was at \d+ s of 7200 s: taken as stopped there/);
  assert.match(text, /Plex was told "stopped" at \d+ s of 7200 s/);
});

test("FINISHED within three minutes of the film's end is the film's end", async () => {
  // A short film (1000 s) kept at 900 s: before the credits for Plex, within three minutes of its end.
  const near: PlexMeta = { ...MKV, duration: 1_000_000, viewOffset: 900_000 };
  const s = await setup({ playsFor: 100000 }, { meta: near });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.view(DEV).phase === 'playing' && s.told.length > 0);
  s.d.push('media', { type: 'MEDIA_STATUS', status: [{ mediaSessionId: s.d.mediaId, playerState: 'IDLE', idleReason: 'FINISHED' }] });
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.view(DEV).last?.end, 'ended');
});

// --- item 1: another title chosen while one plays ends the one playing by itself ------------------------------------
test('another title chosen for a Cast TV while one plays stops the one playing and starts the new one: never "stop it first"', async () => {
  const s = await setup({ playsFor: 400 });
  assert.equal(s.v.play(DEV, '27568', 'kept').ok, true);
  await until(() => s.v.nowList().length === 1);
  const r = s.v.play(DEV, '31337', 'start');
  assert.equal(r.ok, true, JSON.stringify(r));
  // Saved before the stop (rule 1), and the page follows the new title as being sent.
  assert.deepEqual(s.state.get<Record<string, { ratingKey: string }>>('cast.next')?.[DEV]?.ratingKey, '31337');
  assert.equal(s.v.view(DEV).phase, 'connecting');
  assert.equal(s.v.view(DEV).since, (r as { since: number }).since);
  await until(() => s.d.loads.length === 2);
  assert.equal(s.d.stops >= 1, true, 'the TV was told to stop the first film');
  assert.equal(s.d.loads[1].currentTime, 0, 'the new title from the start, as chosen');
  await until(() => s.v.nowList()[0]?.ratingKey === '31337');
  // The first play ended as stopped, Plex told so at its place; one play on the TV all along (rule 4).
  const first = s.v.summary().lasts[0];
  assert.equal(first.end, 'stopped');
  assert.ok(first.steps.includes('another title was chosen for this TV: this play is stopped for it'), first.steps.join('\n'));
  assert.equal(s.told.filter((t) => t.state === 'stopped').length, 1);
  assert.equal(s.v.summary().running, 1);
  assert.deepEqual(s.state.get('cast.next'), {});
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a title chosen while another is still being sent waits for that one to end; a later choice takes its place, and the owner\'s Stop drops it', async () => {
  // The device answers nothing to LAUNCH: the first play is still being sent when the next titles are chosen.
  const s = await setup({ launch: 'silent' });
  Object.assign(s.v.limits, { stepMs: 400 });
  s.v.play(DEV, '1001', 'kept');
  await until(() => s.d.launches === 1);
  assert.equal(s.v.play(DEV, '1002', 'kept').ok, true);
  assert.equal(s.v.play(DEV, '1003', 'kept').ok, true);
  assert.equal(s.state.get<Record<string, { ratingKey: string }>>('cast.next')?.[DEV]?.ratingKey, '1003', 'the later choice');
  // The first ends (stopped) and the last chosen is sent: never the one in between.
  await until(() => s.d.launches === 2);
  assert.equal(s.v.summary().running, 1);
  assert.equal((s.v as unknown as { running: Map<string, { ratingKey?: string }> }).running.get(DEV)?.ratingKey, '1003');
  // The owner's Stop while a next is waiting: nothing more is started after it.
  assert.equal(s.v.play(DEV, '1004', 'kept').ok, true);
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.d.launches, 2, 'the title chosen before the Stop was not started');
  assert.deepEqual(s.state.get('cast.next'), {});
});

test('a restart between the stop and the next title does not start that title by itself: the end says the restart', async () => {
  const state = store();
  state.set('cast.job', { [DEV]: { phase: 'playing', since: 1, ratingKey: '1001', posSec: 60, durSec: 7200 } });
  state.set('cast.next', { [DEV]: { ratingKey: '1002', from: 'kept', since: 2 } });
  const s = await setup({}, { state });
  s.v.recover();
  assert.deepEqual(state.get('cast.next'), {});
  assert.deepEqual(state.get('cast.job'), {});
  assert.equal(s.v.view(DEV).last?.end, 'not_known');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.d.launches, 0);
});

// --- item 2: Home on the Streamer leaves its player in the background, BUFFERING, asking for nothing ------------------
test('a TV whose player says BUFFERING for a minute while asking Core for nothing (its Home pressed) ends the play: told to stop, Plex told "stopped"', async () => {
  const s = await setup({ playsFor: 400 });
  Object.assign(s.v.limits, { backgroundMs: 300 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.nowList()[0]?.state === 'playing');
  s.d.background = true;
  await until(() => s.v.view(DEV).phase === null, 4000);
  const last = s.v.summary().lasts[0];
  assert.equal(last.end, 'stopped_on_device');
  assert.ok(last.steps.some((l) => /^the device said BUFFERING for \d+ s and asked Core for nothing in that time: its player was left in the background/.test(l)), last.steps.join('\n'));
  assert.ok(s.d.stops >= 1, 'the TV was told to stop (its sound went on in the background)');
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.equal(s.handles.count, 0);
});

test('a TV that buffers while it keeps asking Core for the film is a real stall: the play goes on', async () => {
  const s = await setup({ playsFor: 400 });
  Object.assign(s.v.limits, { backgroundMs: 300 });
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.v.nowList()[0]?.state === 'playing');
  s.d.background = true;
  // The device asks Core for a piece every 50 ms, as a player filling its buffer does.
  const handle = /\/api\/cast\/stream\/([0-9a-f]{32})\//.exec(s.d.loads[0].contentId)![1];
  const asking = setInterval(() => s.handles.hit(s.handles.seen(handle, 'library/parts/11/1700000000/file.mp4'), 206), 50);
  await new Promise((r) => setTimeout(r, 1200));
  clearInterval(asking);
  assert.equal(s.v.view(DEV).phase, 'playing', JSON.stringify(s.v.summary().lasts[0]?.steps ?? []));
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
  assert.equal(s.v.summary().lasts[0].end, 'stopped');
});

test("where the TV says it is (our input, standby, its home screen) is traced each time it changes, in yes and no only", async () => {
  const s = await setup({ playsFor: 400 });
  s.d.receiver = { isActiveInput: true, isStandBy: false };
  s.v.play(DEV, '27568', 'kept');
  await until(() => s.d.receiverAsked >= 2);
  s.d.receiver = { isActiveInput: false, isStandBy: false };
  await until(() => s.d.receiverAsked >= 4);
  const steps = s.v.summary().following[0].steps;
  assert.ok(steps.includes('the TV says: on our input yes, standby no, our player on its home screen not said'), steps.join('\n'));
  assert.ok(steps.includes('the TV says: on our input no, standby no, our player on its home screen not said'), steps.join('\n'));
  assert.equal(steps.filter((l) => l.startsWith('the TV says:')).length, 2, 'once per change');
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('State now says a play stopped for another title chosen, and a title chosen next with no play before it as a fault', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const st = store();
  st.set('cast.job', { [DEV]: { phase: 'playing', since: 1000 } });
  st.set('cast.next', { [DEV]: { ratingKey: '1002', from: 'kept', since: 2000 } });
  const line = () => stateNow({ now: 3_600_000, get: st.get, holds: [], engines: { phase: 'ready' }, cast: { running: 1, handles: 1 } } as never).find((l) => l.machine === 'Google Cast video')!;
  assert.deepEqual(line().broken, []);
  assert.match(line().state, /^following 1 play\(s\), 1 stopped for another title chosen/);
  st.set('cast.job', {});
  assert.ok(line().broken!.some((b) => b.includes('chosen next with no play going on')), line().broken!.join(' | '));
});

// --- backlog item 9: the Pixel Tablet (Nov 19) ---------------------------------------------------------------------
/** An episode as the owner's was: MKV with an H.264 picture (8-bit, high, level 4.0) and AAC sound. */
const H264_MKV: PlexMeta = { duration: 1_902_000, Media: [{ container: 'mkv', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/14/1700000000/file.mkv', container: 'mkv', Stream: [{ streamType: 1, codec: 'h264', profile: 'high', level: 40, bitDepth: 8, width: 1920, height: 1080, frameRate: 23.976 }] }] }] };
const withPicture = (o: Record<string, unknown>): PlexMeta => ({ ...H264_MKV, Media: [{ ...H264_MKV.Media![0], Part: [{ ...H264_MKV.Media![0].Part![0], Stream: [{ ...H264_MKV.Media![0].Part![0].Stream![0], ...o }] }] }] });
const directStream = (meta: PlexMeta, model: string | null, o: { convert?: boolean } = {}) => new URL(chooseCastStream(meta, '27568', 0, `cineharbor-cast-${DEV}`, model, o)!.path, 'http://x').searchParams.get('directStream');

test("a tablet or a hub with Google Cast gets an H.264 film with the picture made anew by Plex, not copied: the Pixel Tablet took Plex's HLS with the file's picture copied and said LOAD_FAILED three times", () => {
  assert.equal(directStream(H264_MKV, 'Pixel Tablet'), '0');
  assert.equal(directStream(H264_MKV, 'Google Nest Hub'), '0');
  assert.equal(chooseCastStream(H264_MKV, '1', 0, 's', 'Pixel Tablet')?.picture, 'converted');
  // A player plugged into a TV keeps the copied picture (direct stream): every Cast device is promised it.
  assert.equal(directStream(H264_MKV, 'Google TV Streamer'), '1');
  assert.equal(chooseCastStream(H264_MKV, '1', 0, 's', 'Google TV Streamer')?.picture, 'copied');
  // An MP4 file as it is stays the tablet's plainest case (Google promises it on every device).
  assert.equal(chooseCastStream(MP4, '1', 0, 's', 'Pixel Tablet')?.how, 'direct');
});

test('a picture beyond what Google promises every Cast device (10-bit, a profile above high, a level above 4.1) is made anew by Plex, on any device', () => {
  assert.equal(directStream(withPicture({ bitDepth: 10 }), 'Google TV Streamer'), '0');
  assert.equal(directStream(withPicture({ profile: 'high 10' }), 'Google TV Streamer'), '0');
  assert.equal(directStream(withPicture({ level: 51 }), 'Chromecast'), '0');
  // Level 4.2 is promised on the newer models, 4.1 on the plainest; Plex may say a level as 4.2 or as 42.
  assert.equal(directStream(withPicture({ level: 42 }), 'Google TV Streamer'), '1');
  assert.equal(directStream(withPicture({ level: '4.2' }), 'Chromecast'), '0');
  assert.equal(directStream(withPicture({ level: 41 }), 'Chromecast'), '1');
  // A picture Plex said nothing about is taken as before (copied).
  assert.equal(directStream({ ...H264_MKV, Media: [{ ...H264_MKV.Media![0], Part: [{ ...H264_MKV.Media![0].Part![0], Stream: [] }] }] }, 'Chromecast'), '1');
  // A 10-bit MP4 is not sent as it is either.
  assert.equal(chooseCastStream({ ...withPicture({ bitDepth: 10 }), Media: [{ ...withPicture({ bitDepth: 10 }).Media![0], container: 'mp4', Part: [{ ...withPicture({ bitDepth: 10 }).Media![0].Part![0], container: 'mp4', key: '/library/parts/14/1/file.mp4' }] }] }, '1', 0, 's', 'Chromecast')?.how, 'hls');
});

test('one failed play never makes the Streamer convert every film', async () => {
  const st = store();
  for (let n = 0; n < 2; n++) {
    const s = await setup({ after: 'error' }, { meta: H264_MKV, model: 'Google TV Streamer', state: st, subtitles: null });
    s.v.play(DEV, '27568', 'start');
    await until(() => s.v.view(DEV).phase === null);
    assert.equal(s.v.view(DEV).last?.end, 'device_error');
    assert.equal(s.v.view(DEV).last?.why, undefined, 'the page says the error as it is, not "from now on Plex prepares it"');
    const steps = s.v.summary().lasts[0].steps;
    assert.ok(steps.some((l) => /^the picture: h264, high, level 40, 8-bit, 1920x1080, 23\.976 fps; copied as it is/.test(l)), steps.join('\n'));
    assert.ok(steps.some((l) => l === 'the device: a player plugged into a TV; model Google TV Streamer; capabilities not said'), steps.join('\n'));
    assert.equal(s.v.copyRefused(DEV), false, `a Google player is never marked (play ${n + 1})`);
    assert.equal(s.v.summary().copyRefused, 0);
  }
  // Its next film goes as before: the picture copied, an HEVC file as it is.
  assert.equal(chooseCastStream(H264_MKV, '1', 0, 's', 'Google TV Streamer')?.picture, 'copied');
});

test("an unknown Cast TV gets Plex's picture only after two copied plays it did not play within 7 days, and for 7 days; the report says until when", async () => {
  const st = store();
  const TV = 'Alder 55 TV';
  const first = await setup({ after: 'error' }, { meta: H264_MKV, model: TV, state: st, subtitles: null });
  first.v.play(DEV, '27568', 'start');
  await until(() => first.v.view(DEV).phase === null);
  assert.equal(first.v.copyRefused(DEV), false, 'one failure marks nothing');
  assert.equal(first.v.view(DEV).last?.why, undefined);
  const second = await setup({ after: 'error' }, { meta: H264_MKV, model: TV, state: st, subtitles: null });
  second.v.play(DEV, '27568', 'start');
  await until(() => second.v.view(DEV).phase === null);
  assert.equal(second.v.view(DEV).last?.why, 'copy_refused', 'the second, on another play: marked, and the page says to try again');
  assert.ok(second.v.copyRefused(DEV));
  const rec = st.get<Record<string, { fails: number[]; until: number }>>('cast.copyRefused')![DEV];
  assert.ok(Math.abs(rec.until - (Date.now() + 7 * 24 * 3600_000)) < 60_000, 'for 7 days');
  assert.equal(second.v.summary().copyRefused, 1);
  const rep = castReport(second.v);
  assert.match(rep, /devices given a picture Plex makes, after two copied pictures they did not play: 1, until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  // The next play: Plex makes the picture.
  const next = await setup({ after: 'error' }, { meta: H264_MKV, model: TV, state: st, subtitles: null });
  next.v.play(DEV, '27568', 'start');
  await until(() => next.v.view(DEV).phase === null);
  assert.ok(next.v.summary().lasts[0].steps.some((l) => /made anew by Plex \(the device did not play a copied picture before\)$/.test(l)));
  assert.equal(next.v.copyRefused('0123456789ab'), false, 'another device is not touched');
  // A mark past its 7 days is over; a failure more than 7 days old does not count with a new one.
  st.set('cast.copyRefused', { [DEV]: { fails: [Date.now() - 8 * 24 * 3600_000], until: Date.now() - 1000 } });
  assert.equal(next.v.copyRefused(DEV), false);
  const late = await setup({ after: 'error' }, { meta: H264_MKV, model: TV, state: st, subtitles: null });
  late.v.play(DEV, '27568', 'start');
  await until(() => late.v.view(DEV).phase === null);
  assert.equal(late.v.copyRefused(DEV), false, 'the old failure is too old to count');
  // A mark kept by the version before (a bare time, 30 days, any device): not taken as a mark.
  st.set('cast.copyRefused', { [DEV]: Date.now() });
  assert.equal(late.v.copyRefused(DEV), false);
});

test('an HEVC file never loses its own picture because of the mark, and the HEVC players copy H.264 up to level 5.1', () => {
  assert.equal(chooseCastStream(HEVC_MP4, '1', 0, 's', 'Google TV Streamer', { convert: true })?.how, 'direct');
  assert.equal(directStream(withPicture({ level: 51 }), 'Google TV Streamer'), '1');
  assert.equal(directStream(withPicture({ level: 51 }), 'Chromecast with Google TV'), '1');
  assert.equal(directStream(withPicture({ level: 52 }), 'Chromecast with Google TV'), '0');
  assert.equal(directStream(withPicture({ level: 51 }), 'Chromecast Ultra'), '0', 'Google promises it 4.2');
  assert.equal(directStream(withPicture({ level: 51 }), 'Chromecast'), '0');
});

test('a second tap of the same title on the same Cast TV, while it plays or is being sent, says it already plays there and restarts nothing', async () => {
  const s = await setup({ playsFor: 400 });
  assert.equal(s.v.play(DEV, '27568', 'kept').ok, true);
  assert.deepEqual(s.v.play(DEV, '27568', 'kept'), { ok: false, error: 'already_playing' }, 'while being sent');
  await until(() => s.v.nowList().length === 1);
  assert.deepEqual(s.v.play(DEV, '27568', 'start'), { ok: false, error: 'already_playing' }, 'while it plays');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.d.loads.length, 1);
  assert.equal(s.d.stops, 0);
  assert.equal(s.v.summary().running, 1);
  assert.deepEqual(s.state.get('cast.next') ?? {}, {});
  s.v.stopPlay(DEV);
  await until(() => s.v.view(DEV).phase === null);
});

test('a converted picture that fails, and a copied one that played, mark nothing', async () => {
  const tablet = await setup({ after: 'error' }, { meta: H264_MKV, model: 'Pixel Tablet', subtitles: null });
  tablet.v.play(DEV, '27568', 'start');
  await until(() => tablet.v.view(DEV).phase === null);
  assert.equal(tablet.v.view(DEV).last?.why, undefined);
  assert.equal(tablet.v.copyRefused(DEV), false);
  assert.ok(tablet.v.summary().lasts[0].steps.includes('the device: a tablet (its own screen); model Pixel Tablet; capabilities not said'));
  const played = await setup({ playsFor: 2 }, { meta: H264_MKV, model: 'Google TV Streamer', subtitles: null });
  played.v.play(DEV, '27568', 'start');
  await until(() => played.v.view(DEV).phase === null);
  assert.equal(played.v.copyRefused(DEV), false);
});

test("what a device's LOAD_FAILED and error status carried is traced by field name (never a value), so the next report says more than the tablet's bare LOAD_FAILED", async () => {
  const s = await setup({ after: 'play', playsFor: 50, say: [{ type: 'LOAD_FAILED', itemId: 3, customData: { detailedErrorCode: 104, note: 'Alder' } }, { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 1, playerState: 'IDLE', idleReason: 'ERROR', currentTime: 0, extendedStatus: { playerState: 'LOADING' } }] }] }, { meta: H264_MKV, subtitles: null });
  s.v.play(DEV, '27568', 'start');
  await until(() => s.v.view(DEV).phase === null);
  const steps = s.v.summary().lasts[0].steps;
  assert.ok(steps.includes('the device said LOAD_FAILED: detailed error 104 (its fields: itemId, customData)'), steps.join('\n'));
  assert.ok(steps.some((l) => /^the device's player: IDLE \(ERROR\) \(its fields: currentTime, extendedStatus\)$/.test(l)), steps.join('\n'));
  assert.ok(!steps.join('\n').includes('Alder'));
});

test("the Cast route says what each device is, so the page names a tablet as a tablet (item 9)", async () => {
  const s = await setup();
  const app = Fastify();
  servers.push(app);
  await app.register(castRoutes, { video: () => s.v, handles: s.handles, devices: () => [{ key: DEV, name: 'Kitchen Tablet', model: 'Pixel Tablet', form: 'tablet' }], item: async () => ({ ratingKey: '27568' }), plex: () => null });
  const list = (await app.inject({ method: 'GET', url: '/api/cast' })).json();
  assert.equal(list.devices[DEV].form, 'tablet');
});
