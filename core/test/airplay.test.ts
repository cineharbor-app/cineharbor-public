// AirPlay video, step A: the state machine of each box (pairing, sending, playing, the ends, a restart in the middle)
// and the film's one-time address, against a stand-in box and a stand-in Plex on the loopback.
import './nodocker.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { after, test } from 'node:test';
import { AirPlayVideo, type AirPlayDeps } from '../src/tv/airplay/manager.ts';
import { askDecision, chooseStream, decisionLines, relayToPlex, StreamHandles, withoutToken, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { StandInAirPlay, type AirPlayScript } from './airplaystandin.ts';
import { AirPlaySession } from '../src/tv/airplay/session.ts';
import type { FwState } from '../src/system/firewall.ts';

const LO = [127, 0, 0, 1].join('.');
const BOX = 'a1b2c3d4e5f6';
const boxes: StandInAirPlay[] = [];
const servers: http.Server[] = [];
after(async () => {
  for (const b of boxes) await b.stop();
  for (const s of servers) s.close();
});

const MP4: PlexMeta = { duration: 7_200_000, viewOffset: 600_000, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4' }] }] };
const MKV: PlexMeta = { duration: 7_200_000, viewOffset: 600_000, Media: [{ container: 'mkv', videoCodec: 'hevc', audioCodec: 'dca', Part: [{ key: '/library/parts/12/1700000000/file.mkv', container: 'mkv' }] }] };

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 4000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(script: Partial<AirPlayScript> = {}, o: { meta?: PlexMeta | null; target?: boolean; state?: ReturnType<typeof store>; handles?: StreamHandles; port?: number; firewall?: FwState; decide?: AirPlayDeps['decide']; canTurnOff?: boolean; shows?: 'input' | 'other' | 'off' | 'unknown'; lg?: boolean; endOther?: AirPlayDeps['endOther'] } = {}) {
  const box = new StandInAirPlay({ fetch: false, ...script });
  boxes.push(box);
  await box.start();
  const state = o.state ?? store();
  let secret: { airplayPairings?: string } = {};
  const told: { state: string; timeMs: number; session: string }[] = [];
  /** The film's length Plex was told with each position. */
  const lengths: number[] = [];
  const conversionsStopped: string[] = [];
  const handles = o.handles ?? new StreamHandles();
  const turnedOff: string[] = [];
  const lgActs: unknown[] = [];
  const deps: AirPlayDeps = {
    state,
    secrets: { get: () => secret, set: (p) => void (secret = { ...secret, ...p }) },
    target: async () => (o.target === false ? null : { host: LO, port: box.port }),
    wake: async () => 'awake',
    meta: async () => (o.meta === undefined ? MP4 : o.meta),
    decide: o.decide ?? (async () => ({ status: 200, general: { code: 1001, text: 'Direct play not available; Conversion OK' } })),
    timeline: async (_k, s, timeMs, d, session) => void (told.push({ state: s, timeMs, session }), lengths.push(d)),
    stopConversion: async (s) => void conversionsStopped.push(s),
    handles,
    port: o.port ?? 8480,
    firewall: async () => o.firewall ?? { known: false, on: null, blockAll: null, stealth: null, core: null },
    canTurnOff: () => o.canTurnOff === true,
    turnOff: async (b) => (turnedOff.push(b), true),
    pathShown: async () => o.shows ?? 'input',
    ...(o.endOther ? { endOther: o.endOther } : {}),
    ...(o.lg
      ? {
          lgVolume: {
            has: () => true,
            level: () => ({ level: 14, muted: false }),
            refresh: () => {},
            act: async (_b: string, act: unknown) => (lgActs.push(act), { ok: true as const, volume: { level: act === 'up' ? 15 : 13, muted: false } }),
          },
        }
      : {}),
  };
  const v = new AirPlayVideo(deps);
  Object.assign(v.limits, { stepMs: 1500, pollMs: 15, timelineMs: 0, loadMs: 300, codeMs: 5000 });
  return { box, v, state, secret: () => secret, told, handles, conversionsStopped, turnedOff, lengths, lgActs };
}
async function pair(s: Awaited<ReturnType<typeof setup>>) {
  assert.deepEqual(s.v.startPair(BOX), { ok: true });
  await until(() => s.v.view(BOX).code || s.v.view(BOX).phase === null);
  if (s.v.view(BOX).code) {
    assert.deepEqual(s.v.sendCode(BOX, s.box.script.pin), { ok: true });
    await until(() => s.v.view(BOX).phase === null);
  }
}

test('pairing for AirPlay with the code on the TV keeps keys only in the secrets store', async () => {
  const s = await setup({ pin: '4826' });
  await pair(s);
  assert.equal(s.box.pinsShown, 1);
  assert.equal(s.v.view(BOX).paired, 'pin');
  assert.equal(s.v.view(BOX).lastPair?.end, 'paired');
  const keys = JSON.parse(s.secret().airplayPairings ?? '{}');
  assert.ok(keys[BOX]?.seed);
  // Nothing of the keys, nor the code, is anywhere in what is stored outside the secrets.
  const stored = JSON.stringify([...s.state.m.entries()]);
  for (const x of [keys[BOX].seed, keys[BOX].boxKey, keys[BOX].boxId, '4826']) assert.ok(!stored.includes(x), 'nothing secret outside the secrets store');
  assert.equal(s.v.summary().keys, 1);
});

test('a box that lets anyone at home play is paired with no code and nothing kept', async () => {
  const s = await setup({ transient: true });
  await pair(s);
  assert.equal(s.box.pinsShown, 0);
  assert.equal(s.v.view(BOX).paired, 'transient');
  assert.equal(s.v.view(BOX).lastPair?.end, 'paired_open');
  assert.equal(s.secret().airplayPairings, undefined);
});

test('a wrong code pairs nothing, and a second pairing elsewhere waits for the first', async () => {
  const s = await setup({ pin: '4826' });
  s.v.startPair(BOX);
  await until(() => s.v.view(BOX).code);
  assert.deepEqual(s.v.startPair('ffffffffffff'), { ok: false, error: 'busy_other' });
  assert.deepEqual(s.v.sendCode(BOX, '12a4'), { ok: false, error: 'bad_code' });
  s.v.sendCode(BOX, '1111');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).lastPair?.end, 'bad_code');
  assert.equal(s.v.view(BOX).paired, null);
  assert.equal(s.secret().airplayPairings, undefined);
});

test('a film plays from Plex\'s kept position through a one-time address, and Plex hears where it is until its end', async () => {
  const s = await setup({ playsFor: 3 });
  await pair(s);
  const r = s.v.play(BOX, '27568', 'kept');
  assert.equal(r.ok, true);
  // Saved before anything is sent (rule 1).
  assert.equal(s.v.summary().jobs[0]?.phase, 'sending');
  await until(() => s.box.played.length === 1);
  const sent = s.box.played[0];
  assert.equal(sent.start, 600);
  assert.match(sent.url, /^http:\/\/127\.0\.0\.1:8480\/api\/airplay\/stream\/[0-9a-f]{32}\/library\/parts\/11\/1700000000\/file\.mp4$/);
  assert.ok(!/token/i.test(sent.url));
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'ended');
  assert.deepEqual(s.told.map((t) => t.state), ['playing', 'playing', 'playing', 'stopped']);
  assert.equal(s.told.at(-1)?.timeMs, 606_000);
  assert.equal(s.told[0].session, `cineharbor-airplay-${BOX}`);
  assert.equal(s.handles.count, 0, 'the address ends with the play');
  assert.equal(s.v.summary().counts.ended, 1);
});

test('"From the start" starts at 0, and a file the box cannot play as is goes by Plex\'s HLS', async () => {
  const s = await setup({}, { meta: MKV });
  await pair(s);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.box.played.length === 1);
  assert.equal(s.box.played[0].start, 0);
  assert.match(s.box.played[0].url, /\/api\/airplay\/stream\/[0-9a-f]{32}\/video\/:\/transcode\/universal\/start\.m3u8$/);
  await until(() => s.v.view(BOX).phase === null);
  assert.deepEqual(s.conversionsStopped, [`cineharbor-airplay-${BOX}`], "Plex's conversion is ended with the play");
});

test("the owner's stop stops the box and ends the play as stopped", async () => {
  const s = await setup({ playsFor: 10_000 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.view(BOX).positionSec !== null);
  assert.deepEqual(s.v.stopPlay(BOX), { ok: true });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.box.stops, 1);
  assert.equal(s.v.view(BOX).last?.end, 'stopped');
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.v.stopPlay(BOX), { ok: false, error: 'not_playing' });
});

test('a restart in the middle of a play is said as not known, and Plex is told the last position heard', async () => {
  const st = store();
  st.set('airplay.job', { [BOX]: { phase: 'playing', since: 1, ratingKey: '27568', startSec: 0, how: 'direct', posSec: 1234, durSec: 7200 } });
  const s = await setup({}, { state: st });
  s.v.recover();
  await until(() => s.told.length === 1);
  assert.equal(s.v.view(BOX).last?.end, 'not_known');
  assert.equal(s.v.view(BOX).phase, null);
  assert.deepEqual(s.told[0], { state: 'stopped', timeMs: 1_234_000, session: `cineharbor-airplay-${BOX}` });
  assert.equal(s.box.played.length, 0, 'nothing is sent again after a restart');
});

test('a box not found at home, and a Plex that does not answer, end the play in their own words', async () => {
  const a = await setup({}, { target: true, meta: null });
  await pair(a);
  a.v.play(BOX, '27568', 'kept');
  await until(() => a.v.view(BOX).phase === null);
  assert.equal(a.v.view(BOX).last?.end, 'plex_no_answer');
  const b = await setup();
  await pair(b);
  // Now gone from home.
  (b.v as unknown as { d: AirPlayDeps }).d.target = async () => null;
  b.v.play(BOX, '27568', 'kept');
  await until(() => b.v.view(BOX).phase === null);
  assert.equal(b.v.view(BOX).last?.end, 'not_found');
  assert.equal(b.box.played.length, 0);
});

test('a box counts as playing directly only once a film was seen playing on it and ended there; a failed play proves nothing', async () => {
  const s = await setup({ playsFor: 3 });
  await pair(s);
  assert.equal(s.v.view(BOX).proven, false, 'paired is not proven');
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'ended');
  assert.equal(s.v.view(BOX).proven, true);
  // A later play that fails does not take it back: the way was shown to work on this box.
  (s.v as unknown as { d: AirPlayDeps }).d.target = async () => null;
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.deepEqual([s.v.view(BOX).last?.end, s.v.view(BOX).proven], ['not_found', true]);
  const b = await setup({}, { target: true, meta: null });
  await pair(b);
  b.v.play(BOX, '27568', 'kept');
  await until(() => b.v.view(BOX).phase === null);
  assert.deepEqual([b.v.view(BOX).last?.end, b.v.view(BOX).proven], ['plex_no_answer', false]);
});

test('a box that takes the film but never plays it is given up on after its limit', async () => {
  // It did ask Core for the film (and got it): a film that did not start, not a box that never asked.
  const r = await withRoutes(filePart);
  const s = await setup({ playsFor: 0, fetch: true }, { handles: r.handles, port: r.port });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'never_started');
  assert.equal(s.box.stops, 1);
});

test('an error the box says while playing ends the play with its number', async () => {
  const s = await setup({ infoError: true });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.deepEqual(s.v.view(BOX).last, { at: s.v.view(BOX).last!.at, end: 'box_error', code: -11828 });
});

test('kept keys the box no longer knows ask for a new pairing, and nothing is sent', async () => {
  const s = await setup();
  await pair(s);
  // The box forgot us (a reset): a new box at the same place.
  await s.box.stop();
  const fresh = new StandInAirPlay({ fetch: false });
  boxes.push(fresh);
  await fresh.start();
  (s.v as unknown as { d: AirPlayDeps }).d.target = async () => ({ host: LO, port: fresh.port });
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'pair_again');
  assert.equal(fresh.played.length, 0);
});

test('a play needs a pairing, a known item, and no pairing going on', async () => {
  const s = await setup();
  assert.deepEqual(s.v.play(BOX, '27568', 'kept'), { ok: false, error: 'not_paired' });
  await pair(s);
  assert.deepEqual(s.v.play(BOX, '../x', 'kept'), { ok: false, error: 'bad_item' });
  assert.deepEqual(s.v.play(BOX, '1', 'middle'), { ok: false, error: 'bad_item' });
  assert.deepEqual(s.v.forget(BOX), { ok: true });
  assert.equal(s.v.view(BOX).paired, null);
  assert.equal(JSON.parse(s.secret().airplayPairings ?? '{}')[BOX], undefined);
});

// --- the film's address ----------------------------------------------------------------------------------------

test('the box plays a file as is only when it can: MP4 or MOV with H.264 or HEVC and AAC, AC3 or E-AC3', () => {
  assert.equal(chooseStream(MP4, '1', 0, 's')?.how, 'direct');
  assert.equal(chooseStream({ ...MP4, Media: [{ ...MP4.Media![0], audioCodec: 'eac3' }] }, '1', 0, 's')?.how, 'direct');
  assert.equal(chooseStream({ ...MP4, Media: [{ ...MP4.Media![0], audioCodec: 'dca' }] }, '1', 0, 's')?.how, 'hls');
  assert.equal(chooseStream({ ...MP4, Media: [{ ...MP4.Media![0], videoCodec: 'vc1' }] }, '1', 0, 's')?.how, 'hls');
  // A part key not of Plex's own shape is never opened as a file.
  assert.equal(chooseStream({ ...MP4, Media: [{ ...MP4.Media![0], Part: [{ key: '/library/parts/1/../../../etc', container: 'mp4' }] }] }, '1', 0, 's')?.how, 'hls');
  const hls = chooseStream(MKV, '27568', 600, 'sess')!;
  const q = new URLSearchParams(hls.path.split('?')[1]);
  assert.equal(q.get('path'), '/library/metadata/27568');
  assert.equal(q.get('offset'), '0', 'Plex converts from the film\'s 0; the box is told the start');
  assert.equal(q.get('directStream'), '1');
  assert.equal(chooseStream({}, '1', 0, 's'), null);
});

test('a one-time address reaches only what it was made for, ends with its time, and one box has one', () => {
  let now = 1000;
  const h = new StreamHandles(() => now);
  const direct = h.open('box1', chooseStream(MP4, '1', 0, 's')!, 60_000);
  assert.equal(h.resolve(direct, 'library/parts/11/1700000000/file.mp4'), '/library/parts/11/1700000000/file.mp4');
  assert.equal(h.resolve(direct, 'library/parts/12/1700000000/file.mp4'), null);
  assert.equal(h.resolve(direct, 'library/sections'), null);
  assert.equal(h.resolve(direct, 'library/parts/11/1700000000/../../12/1/file.mp4'), null);
  assert.equal(h.resolve('0'.repeat(32), 'library/parts/11/1700000000/file.mp4'), null);
  const hls = h.open('box2', chooseStream(MKV, '1', 0, 's')!, 60_000);
  assert.match(h.resolve(hls, 'video/:/transcode/universal/start.m3u8')!, /^\/video\/:\/transcode\/universal\/start\.m3u8\?path=/);
  // Only its own conversion's pieces, and never a question of the box's (the token is in the header).
  assert.equal(h.resolve(hls, 'video/:/transcode/universal/session/s/base/00001.ts?X-Plex-Token=x&a=1'), '/video/:/transcode/universal/session/s/base/00001.ts');
  assert.equal(h.resolve(hls, 'video/:/transcode/universal/decision'), null);
  assert.equal(h.resolve(hls, 'video/:/transcode/universal/session/%2e%2e/x'), null);
  // One box, one address: a new one ends the old.
  const again = h.open('box1', chooseStream(MP4, '1', 0, 's')!, 60_000);
  assert.equal(h.resolve(direct, 'library/parts/11/1700000000/file.mp4'), null);
  assert.ok(h.resolve(again, 'library/parts/11/1700000000/file.mp4'));
  now += 60_001;
  assert.equal(h.resolve(again, 'library/parts/11/1700000000/file.mp4'), null);
  assert.equal(h.count, 0);
});

test('a live HLS address reaches its own conversion only: never another box\'s, a TV\'s or a phone\'s, and no question of the box reaches Plex', () => {
  const h = new StreamHandles();
  const hls = h.open('a1b2c3d4e5f6', chooseStream(MKV, '1', 0, 'cineharbor-airplay-a1b2c3d4e5f6')!, 60_000);
  for (const other of [
    'video/:/transcode/universal/session/cineharbor-tv-9f8e7d6c5b4a3210/base/00001.ts',
    'video/:/transcode/universal/session/cineharbor-airplay-ffffffffffff/base/index.m3u8',
    'video/:/transcode/universal/session/0c7a5e1b-2d3f-4a5b-8c9d-0e1f2a3b4c5d/base/index.m3u8',
    'video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6x/base/index.m3u8',
    'video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6',
  ])
    assert.equal(h.resolve(hls, other), null, other);
  assert.equal(h.resolve(hls, 'video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6/base/index.m3u8?X-Plex-Client-Identifier=evil&path=/library/sections'), '/video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6/base/index.m3u8');
  // Its own playlist: with the question made by Core, whatever the box adds.
  const own = h.resolve(hls, 'video/:/transcode/universal/start.m3u8?path=/library/metadata/999&offset=0')!;
  assert.equal(new URLSearchParams(own.split('?')[1]).get('path'), '/library/metadata/1');
});

test('by HLS from a kept position, Plex converts from the film\'s 0 and the box is told the start; its positions are the film\'s as they are', async () => {
  const s = await setup({ playsFor: 3 }, { meta: MKV });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.box.played.length === 1);
  // Plex numbers a session's pieces from its offset: a box told 0 would ask for pieces Plex never made (0.9.280).
  assert.equal(s.box.played[0].start, 600, 'the box is told the start');
  assert.equal(new URL(chooseStream(MKV, '27568', 600, 's')!.path, 'http://x').searchParams.get('offset'), '0');
  await until(() => s.v.view(BOX).phase === null);
  assert.deepEqual(s.told.map((t) => [t.state, t.timeMs]), [['playing', 600_000], ['playing', 603_000], ['playing', 606_000], ['stopped', 606_000]]);
  const steps = (s.state.get('airplay.last') as Record<string, { steps: string[] }>)[BOX].steps.join('\n');
  assert.match(steps, /start: Plex's conversion from the film's 0, the box from 600 s/);
  assert.match(steps, /the first position the box said: 600 s/);
});

test('the file as it is from a kept position: the box is told the start, and its positions are the film\'s', async () => {
  const s = await setup({ playsFor: 2 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.box.played[0].start, 600);
  assert.equal(s.told[0].timeMs, 600_000);
  const steps = (s.state.get('airplay.last') as Record<string, { steps: string[] }>)[BOX].steps.join('\n');
  assert.match(steps, /start: the box from 600 s/);
  assert.match(steps, /the first position the box said: 600 s/);
});

/** A stand-in Plex for the relay's own limits, and a front that relays every request to it. */
async function relayPair(plexFn: http.RequestListener, idleMs = 2000) {
  const plex = http.createServer(plexFn);
  servers.push(plex);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  const base = `http://${LO}:${(plex.address() as net.AddressInfo).port}`;
  const front = http.createServer((req, res) => void relayToPlex({ base, path: req.url!, token: 'T', clientId: 'c', method: 'GET', limitMs: 2000, idleMs }, res));
  servers.push(front);
  await new Promise<void>((r) => front.listen(0, LO, r));
  const at = `http://${LO}:${(front.address() as net.AddressInfo).port}`;
  return (p: string) =>
    new Promise<{ status: number; body: string; ms: number }>((resolve) => {
      const t0 = Date.now();
      const req = http.get(`${at}${p}`, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b, ms: Date.now() - t0 }));
        res.on('error', () => resolve({ status: -1, body: b, ms: Date.now() - t0 }));
        res.on('aborted', () => resolve({ status: -1, body: b, ms: Date.now() - t0 }));
      });
      req.on('error', () => resolve({ status: -1, body: '', ms: Date.now() - t0 }));
      req.setTimeout(6000, () => (req.destroy(), resolve({ status: 0, body: '', ms: 6000 })));
    });
}

test('a playlist too long to read is answered 502 at once, and the box is never left waiting', async () => {
  const get = await relayPair((_req, res) => void res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n' + 'seg.ts\n'.repeat(200_000)));
  const r = await get('/video/:/transcode/universal/start.m3u8');
  assert.equal(r.status, 502);
  assert.ok(r.ms < 3000);
});

test("Plex's error answers the box with its status only, never Plex's words", async () => {
  const get = await relayPair((_req, res) => void res.writeHead(500, { 'Content-Type': 'text/html' }).end('<p>what Plex says</p>'));
  const r = await get('/library/parts/1/1/f.mp4');
  assert.equal(r.status, 500);
  assert.equal(r.body, '');
});

test('a relayed film that stops flowing is closed after its idle limit, not kept open for ever', async () => {
  const get = await relayPair((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '1000' });
    res.write(Buffer.alloc(10));
    // …and nothing more.
  }, 300);
  const r = await get('/library/parts/1/1/f.mp4');
  assert.notEqual(r.status, 0, 'the box was left waiting');
  assert.ok(r.ms < 3000, `closed after ${r.ms} ms`);
});

test('one address carries a few connections at a time at most', () => {
  const h = new StreamHandles(Date.now, 2);
  const id = h.open('box1', chooseStream(MP4, '1', 0, 's')!, 60_000);
  const a = h.enter(id);
  const b = h.enter(id);
  assert.ok(a && b);
  assert.equal(h.enter(id), null, 'a third at once is refused');
  a!();
  a!();
  const c = h.enter(id);
  assert.ok(c, 'one ended: one more may come');
  assert.equal(h.enter(id), null, 'a release counted once');
});

test('the relay gives Plex its token in a header, passes the pieces asked, and takes any token out of a playlist', async () => {
  const seen: { url: string; token: string | undefined; range: string | undefined }[] = [];
  const plex = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', token: req.headers['x-plex-token'] as string | undefined, range: req.headers.range });
    if (req.url?.includes('.m3u8')) return void res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\nsession/s1/base/index.m3u8?X-Plex-Token=SECRETVALUE\n');
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-9/1000', 'Content-Length': '10', 'X-Plex-Protocol': '1.0' }).end(Buffer.alloc(10));
  });
  servers.push(plex);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  const base = `http://${LO}:${(plex.address() as net.AddressInfo).port}`;
  const front = http.createServer((req, res) => {
    relayToPlex({ base, path: req.url!, token: 'SECRETVALUE', clientId: 'c', range: req.headers.range, method: 'GET', limitMs: 2000 }, res).catch(() => {});
  });
  servers.push(front);
  await new Promise<void>((r) => front.listen(0, LO, r));
  const at = `http://${LO}:${(front.address() as net.AddressInfo).port}`;
  const get = (p: string, range?: string) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve) =>
      http.get(`${at}${p}`, { headers: range ? { Range: range } : {} }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
      }),
    );
  const piece = await get('/library/parts/11/1/file.mp4', 'bytes=0-9');
  assert.equal(piece.status, 206);
  assert.equal(piece.headers['content-range'], 'bytes 0-9/1000');
  assert.equal(piece.headers['x-plex-protocol'], undefined, "Plex's own headers are not passed");
  assert.deepEqual(seen[0], { url: '/library/parts/11/1/file.mp4', token: 'SECRETVALUE', range: 'bytes=0-9' });
  const list = await get('/video/:/transcode/universal/start.m3u8?path=x');
  assert.equal(list.body, '#EXTM3U\nsession/s1/base/index.m3u8\n');
  assert.equal(withoutToken('a.ts?x=1&X-Plex-Token=t&y=2'), 'a.ts?x=1&y=2');
});

// --- State now and the report ----------------------------------------------------------------------------------

test('State now says a saved play that nothing follows, and an address left open, as faults; a calm one as idle', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const st = store();
  st.set('airplay.boxes', { [BOX]: { how: 'pin', at: 1 } });
  st.set('airplay.job', { [BOX]: { phase: 'playing', since: 1000 } });
  const line = (airplay: object) => stateNow({ now: 3_600_000, get: st.get, holds: [], engines: { phase: 'ready' }, airplay } as never).find((l) => l.machine === 'AirPlay video')!;
  const bad = { broken: [] as string[], ...line({ running: 0, pairing: null, keyIds: [], handles: 1, codeMs: 120_000 }) };
  assert.equal(bad.broken.length, 3, bad.broken.join(' | '));
  assert.ok(bad.broken.some((b) => b.includes('not following')));
  assert.ok(bad.broken.some((b) => b.includes('film address')));
  assert.ok(bad.broken.some((b) => b.includes('without keys')));
  st.set('airplay.job', {});
  const calm = line({ running: 0, pairing: null, keyIds: [BOX], handles: 0, codeMs: 120_000 });
  assert.deepEqual(calm.broken, []);
  assert.match(calm.state, /^idle/);
  assert.ok(!calm.state.includes(BOX), 'no mark of a box in State now');
});

test('the report says how plays ended in fixed words, with no address, mark, key or token in it', async () => {
  const { airplayReport } = await import('../src/tv/airplay/report.ts');
  const s = await setup({ playsFor: 2 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  const text = airplayReport(s.v);
  assert.match(text, /box 1, its last play: ended \(the file as it is\)/);
  assert.match(text, /plays since counting: 1 \(ended 1\)/);
  const keys = JSON.parse(s.secret().airplayPairings ?? '{}')[BOX];
  for (const x of [BOX, LO, keys.seed, keys.boxKey, keys.clientId, String(s.box.port)]) assert.ok(!text.includes(x), `the report never names ${x === LO ? 'an address' : 'a mark or key'}`);
});

test('the report says a box that never asked with what the firewall told, and one that got errors with Core\'s answer', async () => {
  const { airplayReport } = await import('../src/tv/airplay/report.ts');
  const now = Date.now();
  const summary = (last: object) => ({ paired: 1, keys: 1, running: 0, handles: 0, counts: {}, pairing: null, lastPair: null, lasts: [{ at: now, steps: [], ...last }], jobs: [] });
  assert.match(airplayReport({ summary: () => summary({ end: 'box_never_asked', why: 'firewall_blocks' }) } as never, now), /box 1, its last play: box never asked, the firewall: on and keeping Core out,/);
  assert.match(airplayReport({ summary: () => summary({ end: 'box_never_asked', why: 'firewall_off' }) } as never, now), /box never asked, the firewall: off,/);
  assert.match(airplayReport({ summary: () => summary({ end: 'box_got_errors', code: 500 }) } as never, now), /box got errors, Core answered it 500,/);
});

test('the film route serves a handle at home only, and an unknown handle is nothing', async () => {
  const Fastify = (await import('fastify')).default;
  const { airplayRoutes } = await import('../src/routes/airplay.ts');
  const plex = http.createServer((req, res) => void res.writeHead(206, { 'Content-Range': 'bytes 0-1/2', 'Content-Length': '2' }).end(req.headers['x-plex-token'] === 'T' ? 'ok' : 'no'));
  servers.push(plex);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  const handles = new StreamHandles();
  const app = Fastify();
  await app.register(airplayRoutes, { video: {} as never, handles, boxes: () => [], item: async () => ({ error: 'x' }), plex: () => ({ base: `http://${LO}:${(plex.address() as net.AddressInfo).port}`, token: 'T', clientId: 'c' }) });
  const h = handles.open('box1', chooseStream(MP4, '1', 0, 's')!, 60_000);
  const url = `/api/airplay/stream/${h}/library/parts/11/1700000000/file.mp4`;
  const ok = await app.inject({ url, headers: { range: 'bytes=0-1' } });
  assert.equal(ok.statusCode, 206);
  assert.equal(ok.body, 'ok');
  assert.equal((await app.inject({ url, headers: { 'cf-connecting-ip': [10, 0, 0, 9].join('.') } })).statusCode, 403);
  assert.equal((await app.inject({ url: url.replace(h, 'f'.repeat(32)) })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/airplay/stream/${h}/library/sections` })).statusCode, 404);
  await app.close();
});

test('thirty pieces relayed over one kept-alive connection to Plex leave no listener behind on it', async () => {
  const warnings: string[] = [];
  const onWarning = (w: Error) => void warnings.push(w.name);
  process.on('warning', onWarning);
  const sockets = new Set<net.Socket>();
  const get = await relayPair((req, res) => {
    sockets.add(req.socket);
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-9/1000', 'Content-Length': '10' }).end(Buffer.alloc(10));
  });
  for (let i = 0; i < 30; i++) assert.equal((await get('/library/parts/1/1/f.mp4')).status, 206);
  await new Promise((r) => setTimeout(r, 50));
  process.off('warning', onWarning);
  assert.ok(sockets.size < 30, 'the connection to Plex is reused (else this test proves nothing)');
  assert.deepEqual(warnings.filter((w) => w === 'MaxListenersExceededWarning'), []);
  // The relay's own end of each reused connection: no timeout listener left from earlier pieces.
  const agent = http.globalAgent as unknown as { freeSockets: Record<string, net.Socket[]> };
  for (const list of Object.values(agent.freeSockets)) for (const s of list) assert.ok(s.listenerCount('timeout') <= 1, `${s.listenerCount('timeout')} timeout listeners on one connection`);
});

test('an address of its own conversion with any escape in it is refused', () => {
  const h = new StreamHandles();
  const hls = h.open('a1b2c3d4e5f6', chooseStream(MKV, '1', 0, 'cineharbor-airplay-a1b2c3d4e5f6')!, 60_000);
  assert.equal(h.resolve(hls, 'video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6/%252e%252e/%252e%252e/library/sections'), null);
  assert.equal(h.resolve(hls, 'video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6/base/x%20y.ts'), null);
  assert.ok(h.resolve(hls, 'video/:/transcode/universal/session/cineharbor-airplay-a1b2c3d4e5f6/base/00001.ts'));
});

// ---- Did the box ever reach Core? (the owner's first try: the box never fetched the film, and nothing said so) ----

/** Core's film routes on the loopback, with the same handles as the manager, and a stand-in Plex. */
async function withRoutes(plexAnswer: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const Fastify = (await import('fastify')).default;
  const { airplayRoutes } = await import('../src/routes/airplay.ts');
  const plexSaw: string[] = [];
  const plex = http.createServer((req, res) => {
    plexSaw.push(req.url ?? '');
    plexAnswer(req, res);
  });
  servers.push(plex);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  const handles = new StreamHandles();
  const app = Fastify();
  await app.register(airplayRoutes, { video: {} as never, handles, boxes: () => [], item: async () => ({ error: 'x' }), plex: () => ({ base: `http://${LO}:${(plex.address() as net.AddressInfo).port}`, token: 'T', clientId: 'c' }) });
  await app.listen({ port: 0, host: LO });
  servers.push({ close: () => void app.close() } as never);
  return { app, handles, plexSaw, port: (app.server.address() as net.AddressInfo).port, plexBase: `http://${LO}:${(plex.address() as net.AddressInfo).port}` };
}
const filePart = (_req: http.IncomingMessage, res: http.ServerResponse) => void res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4', 'content-length': '4' }).end('MP4!');

test('every request of the box for its film is traced: its kind, the seconds after /play, Core\'s answer and Plex\'s, and a count at the end', async () => {
  const r = await withRoutes(filePart);
  const s = await setup({ playsFor: 3, fetch: true }, { handles: r.handles, port: r.port });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  const steps = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps;
  const text = steps.join('\n');
  // Before /play: Core asked itself on the very address it gives the box, answered by the relay without Plex.
  assert.match(text, /self-check: Core answers on the film's address \(200, \d+ ms\)/);
  assert.ok(steps.findIndex((l) => l.startsWith('self-check')) < steps.findIndex((l) => l.startsWith('/play')));
  assert.match(text, /the box asked Core: the file, 0 s after \/play, answered 206 \(Plex 206\)/);
  assert.match(text, /the box asked Core 1 time\(s\) in all: the file 1; answers: 206 x1/);
  assert.deepEqual(r.plexSaw, ['/library/parts/11/1700000000/file.mp4'], 'the self-check never reached Plex');
  assert.equal(s.v.view(BOX).last?.end, 'ended');
});

test('a box that asks Core nothing within its limit after /play ends as "the box never asked", not as a film that did not start', async () => {
  const r = await withRoutes(filePart);
  const fw: FwState = { known: true, on: true, blockAll: false, stealth: false, core: 'not_listed' };
  const s = await setup({ playsFor: 0, fetch: false }, { handles: r.handles, port: r.port, firewall: fw });
  Object.assign(s.v.limits, { askMs: 150, loadMs: 3000 });
  await pair(s);
  const t0 = Date.now();
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.ok(Date.now() - t0 < 2500, 'given up at the asking limit, not the loading one');
  assert.equal(s.v.view(BOX).last?.end, 'box_never_asked');
  // Every way was tried in the tap (airplay-play2, airplay-probe: AirPlay 2, AirPlay 1, the play queue), each stopped
  // when the box asked nothing.
  assert.equal(s.box.stops, 3);
  const text = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n');
  assert.match(text, /the box asked Core nothing within 0 s of \/play/);
  assert.match(text, /the box never asked Core for the film/);
  assert.match(text, /the Mac's firewall: on; block-all off; stealth off; Core's program: not listed/);
  // The firewall is on and does not let Core's program in: that is said as the likely cause.
  assert.equal(s.v.view(BOX).last?.why, 'firewall_blocks');
  assert.equal(s.v.summary().counts.box_never_asked, 1);
});

test('a box that never asked, with the firewall off or letting Core in, does not blame the firewall; not read, it may be', async () => {
  const cases: [FwState, string][] = [
    [{ known: true, on: false, blockAll: false, stealth: false, core: 'not_listed' }, 'firewall_off'],
    [{ known: true, on: true, blockAll: false, stealth: false, core: 'allowed' }, 'firewall_allows'],
    [{ known: true, on: true, blockAll: true, stealth: false, core: 'allowed' }, 'firewall_blocks'],
    [{ known: true, on: true, blockAll: false, stealth: false, core: 'blocked' }, 'firewall_blocks'],
    [{ known: false, on: null, blockAll: null, stealth: null, core: null }, 'firewall_not_known'],
  ];
  for (const [fw, why] of cases) {
    const s = await setup({ playsFor: 0, fetch: false }, { firewall: fw });
    Object.assign(s.v.limits, { askMs: 100, loadMs: 3000 });
    await pair(s);
    s.v.play(BOX, '27568', 'kept');
    await until(() => s.v.view(BOX).phase === null);
    assert.equal(s.v.view(BOX).last?.end, 'box_never_asked');
    assert.equal(s.v.view(BOX).last?.why, why, JSON.stringify(fw));
  }
});

test('a box that asked Core but got only errors says so, with the status it got', async () => {
  const r = await withRoutes((_req, res) => void res.writeHead(500).end());
  const s = await setup({ playsFor: 0, fetch: true }, { handles: r.handles, port: r.port });
  Object.assign(s.v.limits, { askMs: 2000, loadMs: 300 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'box_got_errors');
  assert.equal(s.v.view(BOX).last?.code, 500);
  const text = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n');
  assert.match(text, /the box asked Core: the file, 0 s after \/play, answered 500 \(Plex 500\)/);
});

test('the film route counts every request under a handle: the relay\'s, a refused address, one from away, an ended handle, an unknown one, and its own ping', async () => {
  const r = await withRoutes(filePart);
  const h = r.handles.open('box1', chooseStream(MP4, '1', 0, 's')!, 60_000);
  const base = `/api/airplay/stream/${h}`;
  assert.equal((await r.app.inject({ url: `${base}/library/parts/11/1700000000/file.mp4`, headers: { range: 'bytes=0-3' } })).statusCode, 206);
  assert.equal((await r.app.inject({ url: `${base}/library/sections` })).statusCode, 404);
  assert.equal((await r.app.inject({ url: `${base}/library/parts/11/1700000000/file.mp4`, headers: { 'cf-connecting-ip': [10, 0, 0, 9].join('.') } })).statusCode, 403);
  const ping = await r.app.inject({ url: `${base}/ping` });
  assert.equal(ping.statusCode, 200);
  assert.equal(ping.body, 'ok');
  assert.deepEqual(
    r.handles.hitsFor('box1').map((x) => [x.kind, x.status, x.plex]),
    [
      ['file', 206, 206],
      ['refused', 404, null],
      ['from away', 403, null],
      ['ping', 200, null],
    ],
  );
  assert.deepEqual(r.plexSaw, ['/library/parts/11/1700000000/file.mp4'], 'only the relay reached Plex');
  // The play ended: a box that still asks under its old handle is counted for that box, and answered 404.
  r.handles.close('box1');
  assert.equal((await r.app.inject({ url: `${base}/library/parts/11/1700000000/file.mp4` })).statusCode, 404);
  assert.deepEqual(r.handles.hitsFor('box1').at(-1)?.kind, 'ended');
  assert.equal((await r.app.inject({ url: `${base}/ping` })).statusCode, 404, 'no ping under an ended handle');
  // A handle Core never made: nobody's, counted apart.
  assert.equal((await r.app.inject({ url: `/api/airplay/stream/${'e'.repeat(32)}/x.ts` })).statusCode, 404);
  assert.equal(r.handles.strays(0), 1);
});

// ---- Plex refused to convert (the owner's 05:20 report): its log said "using profile Chromecast", "no direct play
// video profile exists for http/mkv/hevc/dca", "General=2000, Neither direct play nor conversion is available", and
// answered the start playlist 400; the box was given an address that could never play. ----

/**
 * A stand-in Plex that converts only for a client that says what it can take: a browser's platform and an explicit
 * HLS target in the profile's extra (as Plex Web does). Anything else gets the refusal the owner's Plex gave.
 */
function choosyPlex(seen: { path: string; client: string | undefined }[] = []) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: u.pathname, client: req.headers['x-plex-client-identifier'] as string | undefined });
    const extra = u.searchParams.get('X-Plex-Client-Profile-Extra') ?? '';
    const ok = u.searchParams.get('X-Plex-Platform') === 'Chrome' && /add-transcode-target\(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac/.test(extra) && u.searchParams.get('protocol') === 'hls';
    if (u.pathname === '/video/:/transcode/universal/decision') {
      const mc = ok
        ? { generalDecisionCode: 1001, generalDecisionText: 'Direct play not available; Conversion OK.', transcodeDecisionCode: 1001, transcodeDecisionText: 'Direct play not available; Conversion OK.' }
        : { generalDecisionCode: 2000, generalDecisionText: 'Neither direct play nor conversion is available.', directPlayDecisionCode: 3000, directPlayDecisionText: 'App cannot direct play this item. Direct play is disabled.', transcodeDecisionCode: 4005, transcodeDecisionText: 'Cannot make a decision because either the file is unplayable or the client provided bad data.' };
      return void res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ MediaContainer: mc }));
    }
    if (u.pathname === '/video/:/transcode/universal/start.m3u8') {
      if (!ok) return void res.writeHead(400).end();
      return void res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\nsession/x/base/index.m3u8\n');
    }
    res.writeHead(404).end();
  };
}

test('Plex is asked for HLS as a browser client that names what the device takes: an explicit HLS target, the sound converted, the session its own client', () => {
  const c = chooseStream(MKV, '27568', 426, `cineharbor-airplay-${BOX}`)!;
  assert.equal(c.how, 'hls');
  const q = new URL(c.path, 'http://x').searchParams;
  for (const [k, v] of Object.entries({ protocol: 'hls', directPlay: '0', directStream: '1', directStreamAudio: '0', fastSeek: '1', offset: '0', session: `cineharbor-airplay-${BOX}`, 'X-Plex-Platform': 'Chrome', 'X-Plex-Client-Identifier': `cineharbor-airplay-${BOX}`, 'X-Plex-Product': 'CineHarbor', videoResolution: '1920x1080' })) assert.equal(q.get(k), v, k);
  assert.ok(Number(q.get('maxVideoBitrate')) > 0);
  // Not `copyts`: the pieces' clocks then start at the film's position, while the device starts at its own 0 (AP-2).
  assert.equal(q.get('copyts'), null);
  assert.ok(Number(q.get('mediaBufferSize')) > 0);
  // The Apple TV: H.264 pictures in MPEG-TS pieces (HEVC in HLS needs fMP4 pieces, which Plex does not make), AAC, AC-3 or E-AC-3 sound.
  assert.equal(q.get('X-Plex-Client-Profile-Extra'), 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac,ac3,eac3&replace=true)');
  assert.match(c.path, /^\/video\/:\/transcode\/universal\/start\.m3u8\?/);
});

test("Plex's decision is asked first with the same question: a refusal ends the play in its own words with Plex's reason, and the box is sent nothing", async () => {
  const plex = http.createServer(choosyPlex());
  servers.push(plex);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  const base = `http://${LO}:${(plex.address() as net.AddressInfo).port}`;
  // As the old question was (a tvOS client with no target): Plex's own refusal.
  const old = await askDecision({ base, token: 'T' }, '/video/:/transcode/universal/start.m3u8?protocol=hls&X-Plex-Platform=tvOS', `cineharbor-airplay-${BOX}`, 2000);
  assert.deepEqual(old, { status: 400, general: { code: 2000, text: 'Neither direct play nor conversion is available.' }, directPlay: { code: 3000, text: 'App cannot direct play this item. Direct play is disabled.' }, transcode: { code: 4005, text: 'Cannot make a decision because either the file is unplayable or the client provided bad data.' } });
  const s = await setup({}, { meta: MKV, decide: async () => old });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'plex_cannot_prepare');
  assert.deepEqual(s.box.played, [], 'no address that cannot play is given to the box');
  const text = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n');
  assert.match(text, /Plex's decision \(400\): general 2000, Neither direct play nor conversion is available\nPlex's decision, direct play 3000, App cannot direct play this item\. Direct play is disabled\nPlex's decision, conversion 4005, Cannot make a decision because either the file is unplayable or the client provided bad data\n/);
  assert.deepEqual(s.conversionsStopped, [`cineharbor-airplay-${BOX}`]);
  // No answer at all from Plex's decision tells nothing (rule 6): the play goes on, and the trace says so.
  const q = await setup({ playsFor: 1 }, { meta: MKV, decide: async () => null });
  await pair(q);
  q.v.play(BOX, '27568', 'kept');
  await until(() => q.v.view(BOX).phase === null);
  assert.equal(q.box.played.length, 1);
  assert.match(q.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n'), /Plex's decision: not known \(no answer\); going on/);
});

test('with the question a browser asks, Plex converts: the decision says so, and the box\'s start playlist is answered 200 through the relay, by its session as Plex\'s client', async () => {
  const seen: { path: string; client: string | undefined }[] = [];
  const r = await withRoutes(choosyPlex(seen));
  // The decision is asked of the same stand-in Plex the relay reaches.
  const plexAddr = r.plexBase;
  const s = await setup({ playsFor: 2, fetch: true }, { meta: MKV, handles: r.handles, port: r.port, decide: (path, client) => askDecision({ base: plexAddr, token: 'T' }, path, client, 2000) });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  const text = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n');
  assert.match(text, /Plex's decision \(200\): general 1001, Direct play not available; Conversion OK/);
  assert.match(text, /the box asked Core: the start playlist, 0 s after \/play, answered 200 \(Plex 200\)/);
  assert.deepEqual(seen.map((x) => x.path), ['/video/:/transcode/universal/decision', '/video/:/transcode/universal/start.m3u8']);
  assert.deepEqual(seen.map((x) => x.client), [`cineharbor-airplay-${BOX}`, `cineharbor-airplay-${BOX}`], "Plex knows the play by its own session as the client, for the decision and the film alike");
});

// ---- The independent check of airplay-reach ----

test('a box session that finishes starting after the send limit is closed at once, and its keep-alive stops (check M-1, probe R1)', async () => {
  const s = await setup({ playsFor: 30 });
  await pair(s);
  let late: AirPlaySession | null = null;
  s.v.connect = async (o) => {
    const sess = await AirPlaySession.start({ ...o, feedbackMs: 50 });
    // The box answers each step in time, but the whole start takes longer than what is left of the send.
    await new Promise((r) => setTimeout(r, 700));
    late = sess;
    return sess;
  };
  Object.assign(s.v.limits, { sendMs: 400 });
  s.v.play(BOX, '1', 'start');
  await until(() => s.v.view(BOX).phase === null && s.v.view(BOX).last !== null);
  assert.equal(s.v.view(BOX).last?.end, 'box_no_answer');
  await until(() => late !== null, 3000);
  await until(() => (late as unknown as AirPlaySession).ended, 1000);
  const f0 = s.box.feedbacks;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.box.feedbacks, f0, 'no keep-alive after the end');
});

test('a start whose play ended meanwhile sends nothing more: not /play, not a keep-alive (check M-1)', async () => {
  const s = await setup({ playsFor: 30 });
  await pair(s);
  // The send ends before the box is even reached: the start that comes late must send nothing.
  Object.assign(s.v.limits, { sendMs: 400 });
  const realStart = AirPlaySession.start;
  s.v.connect = async (o) => {
    await new Promise((r) => setTimeout(r, 500)); // past the send limit before the box is even reached
    return realStart({ ...o, feedbackMs: 50 });
  };
  s.v.play(BOX, '1', 'start');
  await until(() => s.v.view(BOX).phase === null && s.v.view(BOX).last !== null);
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(s.box.played, [], 'no /play for an address already closed');
  assert.equal(s.box.feedbacks, 0);
  assert.ok(!s.box.paths.some((l) => l.startsWith('RECORD')), 'nothing past the end');
});

test("Plex's decision words never carry a path: a run that starts with a slash is cut, a codec list like http/mkv/hevc stays (check L-2)", () => {
  const lines = decisionLines({ status: 400, general: { code: 2000, text: 'Neither direct play nor conversion is available for /Volumes/Films/Secret Title (2020).mkv sorry' }, directPlay: { code: 3000, text: 'no direct play video profile exists for http/mkv/hevc/dca' } });
  const text = lines.join('\n');
  assert.ok(!/Secret|Volumes|2020|mkv sorry/.test(text), text);
  assert.match(text, /general 2000, Neither direct play nor conversion is available for\n/);
  assert.match(text, /direct play 3000, no direct play video profile exists for http\/mkv\/hevc\/dca/);
});

test('a Stop tapped while the firewall is read for a box that never asked stays "stopped" (check L-3)', async () => {
  const s = await setup({ playsFor: 0, fetch: false });
  let release!: () => void;
  (s.v as unknown as { d: AirPlayDeps }).d.firewall = () => new Promise((r) => (release = () => r({ known: true, on: true, blockAll: false, stealth: false, core: 'not_listed' })));
  Object.assign(s.v.limits, { askMs: 100, loadMs: 3000 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => typeof release === 'function');
  s.v.stopPlay(BOX);
  release();
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'stopped');
});

test("Plex's decision has a limit of its own for the whole answer, not only for silence (check L-1)", async () => {
  const plex = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    // A body that trickles: a byte every 100 ms, never ending in time.
    const t = setInterval(() => res.write(' '), 100);
    res.on('close', () => clearInterval(t));
  });
  servers.push(plex);
  await new Promise<void>((r) => plex.listen(0, LO, r));
  const t0 = Date.now();
  const d = await askDecision({ base: `http://${LO}:${(plex.address() as net.AddressInfo).port}`, token: 'T' }, '/video/:/transcode/universal/start.m3u8?protocol=hls', 'c', 400);
  assert.equal(d, null);
  assert.ok(Date.now() - t0 < 1200, `took ${Date.now() - t0} ms`);
});

test('the path to the screen is walked before the box is woken and looked for; a walk that fails does not stop the play', async () => {
  const s = await setup({ playsFor: 1 });
  await pair(s);
  const order: string[] = [];
  const deps = (s.v as unknown as { d: AirPlayDeps }).d;
  deps.wake = async () => (order.push('wake'), 'awake');
  deps.path = async (k) => {
    order.push(`path ${k}`);
    throw new Error('the TV did not answer');
  };
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.box.played.length === 1);
  assert.deepEqual(order.slice(0, 2), [`path ${BOX}`, 'wake']);
});

// --- the second way in the same tap (airplay-play2) -----------------------------------------------------------------
test('a box that asks nothing after the AirPlay 2 way is tried once more, in the same tap, the AirPlay 1 way; the way that worked starts the next tap', async () => {
  const r = await withRoutes(filePart);
  const s = await setup({ playsFor: 2, fetch: true, takes: 'v1' }, { handles: r.handles, port: r.port });
  Object.assign(s.v.limits, { askMs: 150, loadMs: 3000 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null, 6000);
  assert.equal(s.v.view(BOX).last?.end, 'ended', 'it played the second way');
  assert.equal(s.box.ignored, 1, 'the first /play (AirPlay 2) was taken and never played, as the owner\'s box did');
  assert.equal(s.box.played.length, 2);
  const steps = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps;
  const at = (re: RegExp) => steps.findIndex((l) => re.test(l));
  assert.ok(at(/^the way: pyatv's AirPlay 2/) >= 0 && at(/^second way: AirPlay 1/) > at(/^the way: pyatv's AirPlay 2/), steps.join('\n'));
  assert.ok(at(/^the way: pyatv's AirPlay 1/) > at(/^second way: AirPlay 1/));
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'v1' });
  // The next tap starts with the way that worked: one /play only.
  s.box.ignored = 0;
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null, 6000);
  assert.equal(s.box.played.length, 3);
  assert.equal(s.box.ignored, 0);
  assert.ok(s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.some((l) => /^the way: pyatv's AirPlay 1/.test(l)));
});

test('each way is tried once only: a box that asks nothing any way ends as never asked, within the tries\' limits', async () => {
  const s = await setup({ playsFor: 0, fetch: false });
  Object.assign(s.v.limits, { askMs: 120, loadMs: 3000 });
  await pair(s);
  const t0 = Date.now();
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null, 6000);
  assert.ok(Date.now() - t0 < 4000);
  assert.equal(s.v.view(BOX).last?.end, 'box_never_asked');
  assert.equal(s.box.played.length, 2, 'the two /play ways, one try each');
  assert.equal(s.box.queued.length, 1, 'and the play queue once');
  assert.equal(s.state.get('airplay.ways'), null, 'no way is remembered when neither worked');
});

// ---- The mini player (cast-mini): a play straight on the Apple TV is listed and controlled from Core's own state ----

test("an AirPlay play is listed for the mini player from Core's own state, and Pause, Play, a jump and Stop go to the box", async () => {
  const s = await setup({ playsFor: 1000 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1);
  const [n] = s.v.nowList();
  assert.equal(n.device, BOX);
  assert.equal(n.ratingKey, '27568');
  assert.ok(n.positionSec! >= 600);
  assert.deepEqual(await s.v.command(BOX, 'pause'), { ok: true });
  assert.deepEqual(await s.v.command(BOX, 'play'), { ok: true });
  assert.deepEqual(await s.v.command(BOX, 'seek', 1_000_000), { ok: true });
  assert.ok(s.box.rates.includes('0.000000') && s.box.rates.filter((r) => r === '1.000000').length >= 2, s.box.rates.join(','));
  assert.ok(s.box.paths.includes('POST /scrub?position=1000'), s.box.paths.filter((p) => p.includes('scrub')).join(','));
  assert.deepEqual(await s.v.command(BOX, 'stop'), { ok: true });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.v.view(BOX).last?.end, 'stopped');
  assert.deepEqual(s.v.nowList(), []);
});

test('a box that stalls while it plays (its buffer empty) is traced and counted, as by Google Cast', async () => {
  const s = await setup({ playsFor: 1000 });
  await pair(s);
  let stall = 0;
  const real = s.v.connect;
  s.v.connect = async (o) => {
    const sess = await real(o);
    const info = sess.info.bind(sess);
    sess.info = async (ms: number) => {
      const i = await info(ms);
      // The 3rd and 4th looks: the box says its buffer is empty.
      stall++;
      return stall === 3 || stall === 4 ? { ...i, stalled: true } : i;
    };
    return sess;
  };
  s.v.play(BOX, '27568', 'kept');
  await until(() => stall >= 6);
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  const text = s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n');
  assert.match(text, /buffering began at \d+ s of the film/);
  assert.match(text, /buffering ended after \d+ ms/);
  assert.match(text, /buffering: 1 time\(s\)/);
});

test('a pause or a jump the box refuses is said as refused, and a slow jump neither waits for ever nor ends the play (check M-1)', async () => {
  const s = await setup({ playsFor: 100000, scrubStatus: 500, pauseStatus: 403 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1);
  assert.deepEqual(await s.v.command(BOX, 'pause'), { ok: false, error: 'box_refused' });
  assert.deepEqual(await s.v.command(BOX, 'seek', 60_000), { ok: false, error: 'box_refused' });
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);

  const slow = await setup({ playsFor: 100000, scrubDelayMs: 600 });
  await pair(slow);
  slow.v.play(BOX, '27568', 'kept');
  await until(() => slow.v.view(BOX).phase === 'playing' && slow.v.nowList().length === 1, 6000);
  Object.assign(slow.v.limits, { stepMs: 300, controlMs: 200 });
  const t0 = Date.now();
  assert.deepEqual(await slow.v.command(BOX, 'seek', 60_000), { ok: false, error: 'box_no_answer' });
  assert.ok(Date.now() - t0 < 500, "the page is answered within the control's own limit");
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(slow.v.view(BOX).phase, 'playing', 'the slow jump did not end the play');
  slow.v.stopPlay(BOX);
  await until(() => slow.v.view(BOX).phase === null);
});

// ---- The re-check of c34664d4: a Stop pressed while a jump waits on the connection ----

for (const delay of [300, 3000]) {
  test(`a Stop pressed while a jump waits still reaches the Apple TV (the jump answered after ${delay} ms)`, async () => {
    const s = await setup({ playsFor: 100000, scrubDelayMs: delay });
    await pair(s);
    s.v.play(BOX, '27568', 'kept');
    await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1, 6000);
    // The play's loop asleep between its looks: it wakes after the Stop, while the jump still waits for its answer.
    Object.assign(s.v.limits, { controlMs: 200, pollMs: 200 });
    await new Promise((r) => setTimeout(r, 50));
    const jump = s.v.command(BOX, 'seek', 60_000);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(s.v.stopPlay(BOX), { ok: true });
    await jump;
    await until(() => s.v.view(BOX).phase === null, 6000);
    await until(() => s.box.stops === 1, 2000);
    assert.equal(s.v.view(BOX).last?.end, 'stopped');
  });
}

test("a jump the box is slow to answer is given up on for the page without losing the connection, and a Stop still reaches the box", async () => {
  const s = await setup({ playsFor: 100000, scrubDelayMs: 3000 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1, 6000);
  Object.assign(s.v.limits, { controlMs: 200 });
  const t0 = Date.now();
  assert.deepEqual(await s.v.command(BOX, 'seek', 60_000), { ok: false, error: 'box_no_answer' });
  assert.ok(Date.now() - t0 < 600, 'the page is answered within the control\'s limit');
  // The box answers one request at a time: its questions after the jump wait for it, but the connection holds.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(s.v.view(BOX).phase, 'playing');
  s.v.stopPlay(BOX);
  await until(() => s.box.stops === 1, 8000);
  await until(() => s.v.view(BOX).phase === null, 8000);
  assert.equal(s.v.view(BOX).last?.end, 'stopped');
});

test('"Turn off the TV" for a play straight on an Apple TV stops the play first (Plex told "stopped") and then turns the screen off its own way; where there is none, it is not offered', async () => {
  const s = await setup({ playsFor: 100000 }, { canTurnOff: true });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1 && s.told.length > 0);
  assert.equal(s.v.nowList()[0].canPower, true);
  // No tracks or volume by AirPlay here: hidden.
  assert.deepEqual([s.v.nowList()[0].subtitles, s.v.nowList()[0].audio, s.v.nowList()[0].canVolume], [[], [], false]);
  assert.deepEqual(await s.v.command(BOX, 'power'), { ok: true });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.box.stops, 1);
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.turnedOff, [BOX]);
  const none = await setup({ playsFor: 100000 });
  await pair(none);
  none.v.play(BOX, '27568', 'kept');
  await until(() => none.v.view(BOX).phase === 'playing' && none.v.nowList().length === 1);
  assert.equal(none.v.nowList()[0].canPower, false);
  assert.deepEqual(await none.v.command(BOX, 'power'), { ok: false, error: 'not_here' });
  none.v.stopPlay(BOX);
  await until(() => none.v.view(BOX).phase === null);
});

test('"Turn off the TV" for a play straight on an Apple TV does nothing while the TV of its path shows something else, or cannot be read', async () => {
  for (const [shows, error] of [['other', 'tv_shows_other'], ['unknown', 'tv_not_read']] as const) {
    const s = await setup({ playsFor: 100000 }, { canTurnOff: true, shows });
    await pair(s);
    s.v.play(BOX, '27568', 'kept');
    await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1);
    assert.deepEqual(await s.v.command(BOX, 'power'), { ok: false, error });
    assert.equal(s.box.stops, 0);
    assert.deepEqual(s.turnedOff, []);
    assert.equal(s.v.view(BOX).phase, 'playing');
    s.v.stopPlay(BOX);
    await until(() => s.v.view(BOX).phase === null);
  }
});

test('"Turn off the TV" for a play straight on an Apple TV with the TV of its path already off stops the play and says so', async () => {
  const s = await setup({ playsFor: 100000 }, { canTurnOff: true, shows: 'off' });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1 && s.told.length > 0);
  assert.deepEqual(await s.v.command(BOX, 'power'), { ok: true, note: 'already_off' });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(s.told.at(-1)?.state, 'stopped');
  assert.deepEqual(s.turnedOff, []);
});

test("a play straight on an Apple TV whose path leads to an LG TV has that LG's volume in the mini player; without one, none", async () => {
  const s = await setup({ playsFor: 100000 }, { lg: true });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.v.nowList().length === 1);
  assert.equal(s.v.nowList()[0].canVolume, true);
  assert.deepEqual(s.v.nowList()[0].volume, { level: 14, muted: false });
  assert.deepEqual(await s.v.command(BOX, 'volume', 'up'), { ok: true, volume: { level: 15, muted: false } });
  assert.deepEqual(await s.v.command(BOX, 'mute', true), { ok: true, volume: { level: 13, muted: false } });
  assert.deepEqual(s.lgActs, ['up', { mute: true }]);
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  const none = await setup({ playsFor: 100000 });
  await pair(none);
  none.v.play(BOX, '27568', 'kept');
  await until(() => none.v.view(BOX).phase === 'playing' && none.v.nowList().length === 1);
  assert.equal(none.v.nowList()[0].canVolume, false);
  assert.deepEqual(await none.v.command(BOX, 'volume', 'up'), { ok: false, error: 'not_here' });
  none.v.stopPlay(BOX);
  await until(() => none.v.view(BOX).phase === null);
});

test('the report shows a play straight on the Apple TV that is being followed, with its steps so far', async () => {
  const { airplayReport } = await import('../src/tv/airplay/report.ts');
  const s = await setup({ playsFor: 100000 });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === 'playing' && s.told.length > 0);
  const text = airplayReport(s.v);
  assert.match(text, /box 1, playing now:/);
  assert.match(text, /\n {2}\/play: 200/);
  assert.ok(!text.includes(BOX));
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test("by AirPlay too, Plex is told the film's own length, never the length the box says", async () => {
  const s = await setup({ playsFor: 3, duration: 700 }, { meta: MKV });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.ok(s.lengths.length > 0 && s.lengths.every((l) => l === 7_200_000), s.lengths.join(','));
  assert.match(s.state.get<Record<string, { steps: string[] }>>('airplay.last')![BOX].steps.join('\n'), /Plex was told "stopped" at \d+ s of 7200 s/);
});

// --- item 1: another title chosen while one plays ends the one playing by itself ------------------------------------
test('another title chosen for a box while one plays straight on it stops the one playing and starts the new one: never "stop it first"', async () => {
  const s = await setup({ playsFor: 10_000 });
  await pair(s);
  assert.equal(s.v.play(BOX, '27568', 'kept').ok, true);
  await until(() => s.v.nowList().length === 1);
  const r = s.v.play(BOX, '31337', 'start');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.state.get<Record<string, { ratingKey: string }>>('airplay.next')?.[BOX]?.ratingKey, '31337', 'saved before the stop (rule 1)');
  assert.equal(s.v.view(BOX).phase, 'sending');
  await until(() => s.box.played.length === 2);
  assert.equal(s.box.played[1].start, 0, 'the new title from the start, as chosen');
  await until(() => s.v.nowList()[0]?.ratingKey === '31337');
  const first = s.v.summary().lasts[0];
  assert.equal(first.end, 'stopped');
  assert.ok(first.steps.includes('another title was chosen for this box: this play is stopped for it'), first.steps.join('\n'));
  assert.equal(s.v.summary().running, 1);
  assert.deepEqual(s.state.get('airplay.next'), {});
  // The owner's Stop while another title waits: nothing more is started.
  s.v.play(BOX, '4242', 'kept');
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.box.played.length, 2);
});

test('a second tap of the same title on the same box, while it plays or is being sent, says it already plays there and restarts nothing', async () => {
  const s = await setup({ playsFor: 10_000 });
  await pair(s);
  assert.equal(s.v.play(BOX, '27568', 'kept').ok, true);
  assert.deepEqual(s.v.play(BOX, '27568', 'kept'), { ok: false, error: 'already_playing' }, 'while being sent');
  await until(() => s.v.nowList().length === 1);
  assert.deepEqual(s.v.play(BOX, '27568', 'start'), { ok: false, error: 'already_playing' }, 'while it plays');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.box.played.length, 1);
  assert.equal(s.v.summary().running, 1);
  assert.deepEqual(s.state.get('airplay.next') ?? {}, {});
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test('a title in Plex for Apple TV on the box is ended first, and said in the trace; one that cannot be ended does not stop the play', async () => {
  const ended: string[] = [];
  const s = await setup({ playsFor: 3 }, { endOther: async (b) => (ended.push(b), 'a title in Plex for Apple TV on this box was stopped first') });
  await pair(s);
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.view(BOX).phase === null);
  assert.deepEqual(ended, [BOX]);
  assert.ok(s.v.summary().lasts[0].steps.includes('a title in Plex for Apple TV on this box was stopped first'));
  assert.equal(s.v.summary().lasts[0].end, 'ended');
  // Plex never answering: the play goes on after the limit.
  const slow = await setup({ playsFor: 3 }, { endOther: () => new Promise(() => {}) });
  Object.assign(slow.v.limits, { otherMs: 50 });
  await pair(slow);
  slow.v.play(BOX, '27568', 'kept');
  await until(() => slow.v.view(BOX).phase === null);
  assert.equal(slow.v.summary().lasts[0].end, 'ended');
  assert.ok(slow.v.summary().lasts[0].steps.includes('ending what played in Plex took too long: going on'));
});

test('another way about to play on the box stops the film sent straight to it and waits for its end; with none playing nothing is done', async () => {
  const s = await setup({ playsFor: 10_000 });
  await pair(s);
  assert.equal(await s.v.endFor(BOX), null, 'nothing played: nothing said');
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.v.nowList().length === 1);
  assert.equal(await s.v.endFor(BOX), 'the film playing straight on this box was stopped first');
  assert.equal(s.v.isRunning(BOX), false);
  assert.equal(s.v.summary().lasts[0].end, 'stopped');
});
