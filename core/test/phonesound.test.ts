// Sound on the phone (core/src/tv/phonesound.ts, core/src/routes/phonesound.ts): the picture on the TV, the sound in the
// phone's headphones. The record is saved before anything is done and read back after a restart; the TV is muted only
// when it was not, and its sound is put back only when Core muted it; a play that cannot be told is never taken as ended.
// Made-up devices and files only.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { PhoneSound, phoneSoundReport, soundWays, ffmpegArgs, ffmpegOptions, findFfmpeg, plexSoundPath, soundOf, type SoundWay } from '../src/tv/phonesound.ts';
import { phoneSoundRoutes } from '../src/routes/phonesound.ts';
import { StreamHandles } from '../src/tv/airplay/stream.ts';

const DEV = 'c0ffee012345';
const PLAYER = `cast:${DEV}`;
function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (JSON.parse(JSON.stringify(m.get(k))) as T) : null), set: (k: string, v: unknown) => void m.set(k, v) };
}
/** A Cast way with a TV whose mute is a value, and a play that can be changed. */
function fakeWay(o: { muted?: boolean; play?: { ratingKey: string } | null | undefined; readFails?: boolean; setFails?: boolean } = {}) {
  const tv = { muted: o.muted ?? false, sets: [] as boolean[], play: o.play === undefined && !('play' in o) ? { ratingKey: '27568' } : o.play, readFails: !!o.readFails, setFails: !!o.setFails, pos: { state: 'playing' as const, positionMs: 600_000, at: 1_000 } };
  const way: SoundWay = {
    via: 'cast',
    play: () => tv.play,
    position: () => tv.pos,
    readMuted: async () => (tv.readFails ? null : tv.muted),
    setMuted: async (_d, m) => {
      if (tv.setFails) return false;
      tv.sets.push(m);
      tv.muted = m;
      return true;
    },
  };
  return { tv, way };
}
const settle = () => new Promise((r) => setTimeout(r, 5));
function machine(st: ReturnType<typeof store>, way: SoundWay, clock: { t: number }) {
  const s = new PhoneSound({ state: st, ways: () => [way] });
  s.now = () => clock.t;
  return s;
}

test('turning it on saves the record first, mutes a TV that was not muted, and a second tap gets the same record', async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const a = s.start(PLAYER, '27568');
  assert.equal(a.ok, true);
  // Saved before the TV is asked anything.
  assert.equal(st.get<{ phase: string }>('phoneSound.play')?.phase, 'starting');
  await settle();
  assert.deepEqual(tv.sets, [true]);
  assert.deepEqual(st.get<{ mute: unknown }>('phoneSound.play')?.mute, { before: false, asked: true, ok: true, at: clock.t });
  const b = s.start(PLAYER, '27568');
  assert.deepEqual(b, a, 'the same record: never a second mute');
  assert.deepEqual(tv.sets, [true]);
  assert.deepEqual(s.start(PLAYER, '99'), { ok: false, error: 'not_playing' }, 'another title than the one that plays');
  assert.deepEqual(s.start('lg:1', '27568'), { ok: false, error: 'not_here' }, 'a way that does not carry it');
  s.stopRounds();
});

test("a TV that was muted already is not touched, and is not unmuted at the end", async () => {
  const st = store();
  const { tv, way } = fakeWay({ muted: true });
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  await settle();
  assert.deepEqual(tv.sets, []);
  assert.ok(r.ok);
  s.stop(r.id);
  await settle();
  assert.deepEqual(tv.sets, [], 'not a mute Core made: never put back');
  assert.equal(tv.muted, true);
  assert.equal(st.get('phoneSound.play'), null);
  assert.equal(st.get<{ tv: string; end: string }>('phoneSound.last')?.tv, 'not_touched');
  s.stopRounds();
});

test('a TV that does not say whether it is muted is not touched (Core would not know whether to put it back)', async () => {
  const st = store();
  const { tv, way } = fakeWay({ readFails: true });
  const s = machine(st, way, { t: 1_000_000 });
  const r = s.start(PLAYER, '27568');
  await settle();
  assert.deepEqual(tv.sets, []);
  assert.equal(s.viewFor(PLAYER, '27568')?.tvMuted, null, 'the page says to mute the TV by hand');
  assert.ok(r.ok);
  s.stop(r.id);
  await settle();
  assert.deepEqual(tv.sets, []);
  s.stopRounds();
});

test('a play that ends ends the sound on the phone, and the TV muted by Core gets its sound back', async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  await settle();
  assert.ok(r.ok);
  // The phone's look says it has ended, before the round does.
  tv.play = null;
  assert.equal(s.look(r.id)?.state, 'ended');
  await s.tick();
  await settle();
  assert.equal(st.get('phoneSound.play'), null);
  assert.deepEqual(tv.sets, [true, false]);
  assert.deepEqual(st.get<{ end: string; tv: string }>('phoneSound.last') && { end: st.get<{ end: string }>('phoneSound.last')!.end, tv: st.get<{ tv: string }>('phoneSound.last')!.tv }, { end: 'play_ended', tv: 'put_back' });
  assert.equal(s.look(r.id), null, 'the phone is told the record is gone (it stops)');
  s.stopRounds();
});

test('another title on the same TV ends it too (the phone would play the wrong film)', async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const s = machine(st, way, { t: 1_000_000 });
  s.start(PLAYER, '27568');
  await settle();
  tv.play = { ratingKey: '31' };
  await s.tick();
  await settle();
  assert.equal(st.get<{ end: string }>('phoneSound.last')?.end, 'other_title');
  s.stopRounds();
});

test('a play that cannot be told (the device did not answer) leaves it as it is: never stopped on a failed read, at most ten minutes', async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  await settle();
  assert.ok(r.ok);
  tv.play = undefined;
  for (let i = 0; i < 20; i++) {
    clock.t += 25_000;
    // The phone keeps asking: told "not known", so it holds what it does (no jump, no stop).
    assert.equal(s.look(r.id)?.state, 'not_known');
    await s.tick();
  }
  assert.equal(st.get<{ phase: string }>('phoneSound.play')?.phase, 'starting');
  assert.deepEqual(tv.sets, [true], 'the TV is still muted: nothing was decided');
  clock.t += 10 * 60_000;
  await s.tick();
  await settle();
  assert.equal(st.get<{ end: string }>('phoneSound.last')?.end, 'play_not_known');
  assert.deepEqual(tv.sets, [true, false]);
  s.stopRounds();
});

test('a restart in the middle keeps the record; the play gone by then, the TV gets its sound back', async () => {
  const st = store();
  const first = fakeWay();
  const clock = { t: 1_000_000 };
  const a = machine(st, first.way, clock);
  const r = a.start(PLAYER, '27568');
  await settle();
  assert.ok(r.ok);
  a.stopRounds();
  // Core restarts: a Cast play is not followed across it, so Core's way says none plays there.
  const after = fakeWay({ muted: true, play: null });
  const b = machine(st, after.way, clock);
  assert.equal(b.record()?.id, r.id, 'read back');
  await b.tick();
  await settle();
  assert.deepEqual(after.tv.sets, [false], 'Core muted it before the restart: Core puts it back');
  assert.equal(st.get('phoneSound.play'), null);
  b.stopRounds();
});

test('a restart between asking the TV to mute and its answer still puts the sound back', async () => {
  const st = store();
  st.set('phoneSound.play', { id: 'a'.repeat(32), via: 'cast', device: DEV, player: PLAYER, ratingKey: '27568', phase: 'starting', since: 1, startedAt: 1, mute: { before: false, asked: true, ok: false } });
  const { tv, way } = fakeWay({ muted: true, play: null });
  const s = machine(st, way, { t: 1_000_000 });
  await s.tick();
  await settle();
  assert.deepEqual(tv.sets, [false]);
  s.stopRounds();
});

test('a restart with the play still going on keeps the sound on the phone, and gives the phone a minute to ask again', async () => {
  const st = store();
  const first = fakeWay();
  const clock = { t: 1_000_000 };
  const a = machine(st, first.way, clock);
  const r = a.start(PLAYER, '27568');
  await settle();
  assert.ok(r.ok);
  a.stopRounds();
  clock.t += 5 * 60_000;
  const b = machine(st, first.way, clock);
  await b.tick();
  assert.equal(b.record()?.id, r.id);
  clock.t += 59_000;
  await b.tick();
  assert.ok(b.record(), 'within a minute of the start of Core');
  b.stopRounds();
});

test('a phone that stops asking for a minute (the app closed) ends it, and the TV gets its sound back', async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  await settle();
  assert.ok(r.ok);
  clock.t += 30_000;
  s.look(r.id, { gapMs: 40 });
  clock.t += 59_000;
  await s.tick();
  assert.ok(s.record());
  clock.t += 2_000;
  await s.tick();
  await settle();
  assert.equal(st.get<{ end: string }>('phoneSound.last')?.end, 'phone_silent');
  assert.deepEqual(tv.sets, [true, false]);
  s.stopRounds();
});

test("in step and out of step follow the phone's gaps: drifting only after fifteen seconds out of step", async () => {
  const st = store();
  const { way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  assert.ok(r.ok);
  s.look(r.id, { gapMs: 60 });
  assert.equal(s.record()?.phase, 'in_sync');
  // Out of step from the first of these looks: fourteen seconds later the phone is still closing the gap.
  for (let i = 0; i < 15; i++) {
    clock.t += 1000;
    s.look(r.id, { gapMs: 400 });
  }
  assert.equal(s.record()?.phase, 'in_sync', 'the phone is still closing the gap');
  clock.t += 1000;
  s.look(r.id, { gapMs: 380 });
  assert.equal(s.record()?.phase, 'drifting');
  assert.equal(s.viewFor(PLAYER, '27568')?.state, 'drifting');
  clock.t += 1000;
  s.look(r.id, { gapMs: -30 });
  assert.equal(s.record()?.phase, 'in_sync');
  s.stopRounds();
});

test("the TV's sound that cannot be put back is tried again, then said as left muted", async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  await settle();
  assert.ok(r.ok);
  tv.setFails = true;
  s.stop(r.id);
  await settle();
  assert.equal(s.record()?.phase, 'stopping');
  clock.t += 5 * 60_000;
  await s.tick();
  assert.equal(s.record()?.phase, 'stopping', 'tried again');
  tv.setFails = false;
  await s.tick();
  assert.equal(st.get<{ tv: string }>('phoneSound.last')?.tv, 'put_back');
  // And when it never answers: given up after ten minutes, and said.
  const r2 = s.start(PLAYER, '27568');
  await settle();
  assert.ok(r2.ok);
  tv.setFails = true;
  s.stop(r2.id);
  await settle();
  clock.t += 11 * 60_000;
  await s.tick();
  assert.equal(st.get<{ tv: string }>('phoneSound.last')?.tv, 'left_muted');
  assert.equal(s.counts().left_muted, 1);
  s.stopRounds();
});

test('the next title on the same TV keeps the mute Core made (never put back and made again)', async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const s = machine(st, way, { t: 1_000_000 });
  s.start(PLAYER, '27568');
  await settle();
  tv.play = { ratingKey: '31' };
  const r = s.start(PLAYER, '31');
  await settle();
  assert.ok(r.ok);
  assert.deepEqual(tv.sets, [true]);
  assert.deepEqual(s.record()?.mute, { before: false, asked: true, ok: true, at: 1_000_000 });
  s.stopRounds();
});

// ---------- the real path: ffmpeg's arguments, its options, the routes through Fastify ----------

test("ffmpeg is asked for the sound alone, from the place, and its time limit is a whole number (Node refuses a fraction)", () => {
  assert.deepEqual(ffmpegArgs('/Volumes/Main/Films/A film (2020)/a.mkv', 61.2345, 1), ['-nostdin', '-hide_banner', '-v', 'error', '-ss', '61.235', '-i', '/Volumes/Main/Films/A film (2020)/a.mkv', '-map', '0:1', '-vn', '-sn', '-dn', '-ac', '2', '-c:a', 'aac', '-b:a', '160k', '-f', 'adts', 'pipe:1']);
  assert.deepEqual(ffmpegArgs('/x.mp4', -3, null).slice(4, 10), ['-ss', '0.000', '-i', '/x.mp4', '-map', '0:a:0']);
  const o = ffmpegOptions(5423.123, 61.5);
  assert.ok(Number.isInteger(o.timeout), String(o.timeout));
  assert.equal(o.timeout, Math.ceil((5423.123 - 61.5 + 600) * 1000));
  assert.equal(ffmpegOptions(null, 0).timeout, (4 * 3600 + 600) * 1000);
  assert.equal(ffmpegOptions(40_000, 0).timeout, 6 * 3600 * 1000);
});

test('the sound track is the one Plex chose, by its index in the file', () => {
  const of = soundOf({ duration: 7_200_000, Media: [{ Part: [{ file: '/Volumes/Main/a.mkv', Stream: [{ id: 1, index: 0, streamType: 1 }, { id: 2, index: 1, streamType: 2 }, { id: 3, index: 2, streamType: 2, selected: true }] }] }] } as never);
  assert.deepEqual(of, { file: '/Volumes/Main/a.mkv', streamIndex: 2, streamId: 3, durationSec: 7200 });
});

test("with no ffmpeg, Plex's conversion is asked for a very small picture and the sound in AAC, never a burned subtitle", () => {
  const q = new URL(`http://x${plexSoundPath('27568', 'cineharbor-phone-abc', 3)}`).searchParams;
  assert.equal(q.get('path'), '/library/metadata/27568');
  assert.equal(q.get('audioStreamID'), '3');
  assert.equal(q.get('videoResolution'), '320x180');
  assert.equal(q.get('subtitles'), 'none');
  assert.equal(q.get('session'), 'cineharbor-phone-abc');
  assert.match(q.get('X-Plex-Client-Profile-Extra') ?? '', /audioCodec=aac/);
});

const ffmpegHere = findFfmpeg();

async function server(o: { ffmpeg?: string | null; file?: string | null } = {}) {
  const st = store();
  const { tv, way } = fakeWay();
  const clock = { t: Date.now() };
  const s = machine(st, way, clock);
  const app = Fastify();
  const handles = new StreamHandles();
  const metaFile = o.file === undefined ? '/nowhere/a.mkv' : o.file;
  await app.register(phoneSoundRoutes, {
    sound: () => s,
    meta: async () => ({ duration: 3000, Media: [{ Part: [{ file: metaFile, Stream: [{ id: 5, index: 1, streamType: 2, selected: true }] }] }] }) as never,
    ffmpeg: () => (o.ffmpeg === undefined ? ffmpegHere : o.ffmpeg),
    handles,
    plex: () => ({ base: 'http://127.0.0.1:1', token: 'made-up', clientId: 'test' }),
  });
  return { app, s, tv, clock, handles };
}

test('the routes: on, where the TV is (with Core\'s clock and the age of the reading), and off; an unknown handle is 404', async () => {
  const { app, s, tv, clock } = await server();
  const on = await app.inject({ method: 'POST', url: '/api/phone-sound/start', payload: { player: PLAYER, ratingKey: '27568' } });
  assert.equal(on.statusCode, 200);
  const id = on.json().id as string;
  assert.match(id, /^[0-9a-f]{32}$/);
  clock.t = 5_000;
  tv.pos = { state: 'playing', positionMs: 600_000, at: 4_000 };
  const pos = await app.inject({ method: 'GET', url: `/api/phone-sound/${id}/position?gap=-35&seeks=2` });
  assert.equal(pos.statusCode, 200);
  assert.deepEqual(pos.json(), { phase: 'in_sync', state: 'playing', positionMs: 600_000, at: 4_000, now: 5_000, ageMs: 1_000 });
  assert.equal((await app.inject({ method: 'GET', url: `/api/phone-sound/${'b'.repeat(32)}/position` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/phone-sound/..%2f/position' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/phone-sound/start', payload: { player: PLAYER, ratingKey: 'x' } })).statusCode, 400);
  const off = await app.inject({ method: 'POST', url: `/api/phone-sound/${id}/stop` });
  assert.equal(off.statusCode, 200);
  await settle();
  assert.equal(s.record(), null);
  await app.close();
  s.stopRounds();
});

test("with no ffmpeg on the Mac, the phone is given Plex's conversion under its own handle, which reaches nothing else", async () => {
  const { app, s, handles } = await server({ ffmpeg: null });
  const id = (await app.inject({ method: 'POST', url: '/api/phone-sound/start', payload: { player: PLAYER, ratingKey: '27568' } })).json().id as string;
  const src = await app.inject({ method: 'GET', url: `/api/phone-sound/${id}/source` });
  assert.equal(src.statusCode, 200);
  const body = src.json() as { kind: string; url: string };
  assert.equal(body.kind, 'hls');
  const m = /^\/api\/phone-sound\/hls\/([0-9a-f]{32})\/(.+)$/.exec(body.url);
  assert.ok(m, body.url);
  assert.match(handles.resolve(m[1], m[2]) ?? '', /^\/video\/:\/transcode\/universal\/start\.m3u8\?.*videoResolution=320x180/);
  assert.equal(handles.resolve(m[1], 'video/:/transcode/universal/session/cineharbor-cast-c0ffee012345/base/index.m3u8'), null, "another play's conversion");
  await app.close();
  s.stopRounds();
});

test('the sound alone, made by the real ffmpeg from a real file, through the real route', { skip: ffmpegHere ? false : 'no ffmpeg here' }, async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'phonesound-'));
  const film = path.join(dir, 'made up film.mkv');
  try {
    // Three seconds of a picture and a tone; the sound is the file's second stream (index 1).
    execFileSync(ffmpegHere!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:r=5:d=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', film], { timeout: 60_000 });
    const { app, s } = await server({ file: film });
    const id = (await app.inject({ method: 'POST', url: '/api/phone-sound/start', payload: { player: PLAYER, ratingKey: '27568' } })).json().id as string;
    const src = await app.inject({ method: 'GET', url: `/api/phone-sound/${id}/source` });
    assert.deepEqual(src.json(), { kind: 'adts', url: `/api/phone-sound/${id}/sound.aac`, durationMs: 3000 });
    const r = await app.inject({ method: 'GET', url: `/api/phone-sound/${id}/sound.aac?from=1.5` });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['content-type'], 'audio/aac');
    const b = r.rawPayload;
    // ADTS frames: twelve bits of ones at the start of each.
    assert.ok(b.length > 1000, `${b.length} bytes`);
    assert.equal(b[0], 0xff);
    assert.equal(b[1] & 0xf0, 0xf0);
    // About a second and a half of sound (from 1.5 s of 3): far less than the whole.
    const whole = execFileSync(ffmpegHere!, ffmpegArgs(film, 0, 1), { maxBuffer: 1 << 24 });
    assert.ok(b.length < whole.length * 0.8, `${b.length} of ${whole.length}`);
    await app.close();
    s.stopRounds();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the child's options are taken by Node as they are built (a real start of a harmless command)", async () => {
  const o = ffmpegOptions(12.3456, 0.5);
  const code = await new Promise<number | null>((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', 'process.stdout.write("ok")'], o);
    c.on('error', reject);
    c.on('close', resolve);
  });
  assert.equal(code, 0);
});

test('State now says what the sound on the phone does, and marks a TV left muted and a record nothing ends', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const st = store();
  const line = (phoneSound: object | undefined, now = 2_000_000) => stateNow({ now, get: st.get, holds: [], engines: { phase: 'ready' }, phoneSound } as never).find((l) => l.machine === 'Sound on the phone');
  assert.equal(line({ lookAgoMs: null, gapMs: null }), undefined, 'never used: no line');
  st.set('phoneSound.play', { id: 'a'.repeat(32), via: 'cast', device: DEV, player: PLAYER, ratingKey: '27568', phase: 'in_sync', since: 1_000_000, startedAt: 1_000_000, mute: { before: false, asked: true, ok: true } });
  st.set('phoneSound.counts', { starts: 1 });
  const on = line({ lookAgoMs: 1000, gapMs: -40 });
  assert.equal(on?.state, 'on, by Google Cast · in sync · the TV muted by Core · the phone asked 1 s ago · the sound 40 ms behind the picture · turned on 1 time(s)');
  assert.deepEqual(on?.broken, []);
  assert.match(line(undefined)?.broken?.[0] ?? '', /not following/);
  assert.match(line({ lookAgoMs: 4 * 60_000, gapMs: null })?.broken?.[0] ?? '', /nothing is ending it/);
  // The phone's word on its player, and Plex refusing the sound, are said on the line.
  st.set('phoneSound.play', { ...st.get<object>('phoneSound.play'), phase: 'starting', trouble: 'plex_refused' });
  assert.match(line({ lookAgoMs: 1000, gapMs: null, phonePlayer: 'error:http400' })?.state ?? '', /starting · the TV muted by Core · the phone asked 1 s ago · the phone's player: error http400 · Plex refused to make the sound/);
  st.set('phoneSound.play', null);
  st.set('phoneSound.last', { at: 1_900_000, end: 'play_ended', via: 'cast', minutes: 40, tv: 'left_muted', seeks: 3, driftingSec: 0 });
  const off = line({ lookAgoMs: null, gapMs: null });
  assert.match(off?.state ?? '', /^off \(used only on the owner's tap\) · the last ended: play ended, 2 min ago, after 40 min, the TV's sound could not be put back, 3 jump\(s\)/);
  assert.match(off?.broken?.[0] ?? '', /unmute it on the TV/);
});

test("the report's section is in fixed words: never a title, a device's mark or a handle", () => {
  const st = store();
  const { way } = fakeWay();
  const s = machine(st, way, { t: 1_000_000 });
  const r = s.start(PLAYER, '27568');
  assert.ok(r.ok);
  const text = phoneSoundReport(s, null, 1_005_000);
  assert.match(text, /^the sound is made by: Plex's conversion \(no ffmpeg on this Mac\)\nnow: on, by Google Cast, starting for 5 s/);
  assert.ok(!text.includes(DEV) && !text.includes(r.id) && !text.includes('27568'), text);
  s.stopRounds();
});

test('after a restart Core follows no Cast play, so a Cast play there is taken as ended (the truth: its controls are gone too)', async () => {
  const { CastVideo } = await import('../src/tv/cast/manager.ts');
  const v = new CastVideo({} as never);
  assert.equal(v.soundPlay(DEV), null);
  assert.equal(v.soundPosition(DEV), null);
  assert.equal(v.quickFor(DEV), false);
});

test("the TV muted is the LG TV on the device's path when there is one; else a Cast device's own; an Apple TV with no LG is not touched", async () => {
  const said: string[] = [];
  const src = { soundPlay: () => ({ ratingKey: '1' }), soundPosition: () => null };
  const cast = { ...src, readMuted: async () => (said.push('cast read'), false), setMuted: async (_d: string, m: boolean) => (said.push(`cast ${m}`), true) };
  const ways = soundWays<string>({
    cast,
    airplay: src,
    pathTv: (key) => (key === `cast-${DEV}` || key === 'atv-a1b2c3d4e5f6' ? 'Living TV' : null),
    lgMuted: async (tv) => (said.push(`${tv} read`), false),
    lgSetMute: async (tv, m) => (said.push(`${tv} ${m}`), true),
  });
  const [c, a] = ways;
  assert.deepEqual([c.via, a.via], ['cast', 'airplay']);
  await c.readMuted(DEV);
  await c.setMuted(DEV, true);
  await c.readMuted('0123456789ab');
  await c.setMuted('0123456789ab', true);
  await a.setMuted('a1b2c3d4e5f6', true);
  assert.equal(await a.readMuted('ffffffffffff'), null);
  assert.equal(await a.setMuted('ffffffffffff', true), false);
  assert.deepEqual(said, ['Living TV read', 'Living TV true', 'cast read', 'cast true', 'Living TV true']);
});

test('after a restart Core follows no AirPlay play either: the sound on the phone ends and the TV gets its sound back', async () => {
  const { AirPlayVideo } = await import('../src/tv/airplay/manager.ts');
  const v = new AirPlayVideo({} as never);
  assert.equal(v.soundPlay('a1b2c3d4e5f6'), null);
  assert.equal(v.soundPosition('a1b2c3d4e5f6'), null);
});

test('an AirPlay play carries it too: the page is offered the switch on it, never on a play of another way', () => {
  const st = store();
  const { way } = fakeWay();
  const air = { ...way, via: 'airplay' as const };
  const s = new PhoneSound({ state: st, ways: () => [way, air] });
  assert.deepEqual(s.viewFor('air:a1b2c3d4e5f6', '1'), { state: 'off' });
  assert.equal(s.viewFor('lg:1', '1'), null);
  assert.equal(s.viewFor('p-lg1', '1'), null);
  s.stopRounds();
});

test("turned on again on the same TV while its sound was being put back: the TV is muted again, as the new record owns", async () => {
  const st = store();
  const { tv, way } = fakeWay();
  const s = machine(st, way, { t: 1_000_000 });
  const a = s.start(PLAYER, '27568');
  await settle();
  assert.ok(a.ok);
  // The unmute is on its way when the owner turns it on again.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const set = way.setMuted;
  way.setMuted = async (d, m) => {
    if (!m) await gate;
    return set(d, m);
  };
  s.stop(a.id);
  await settle();
  const b = s.start(PLAYER, '27568');
  assert.ok(b.ok && b.id !== a.id);
  release();
  await settle();
  assert.deepEqual(tv.sets, [true, false, true]);
  assert.equal(tv.muted, true);
  assert.deepEqual(s.record()?.mute, { before: false, asked: true, ok: true, at: 1_000_000 });
  s.stopRounds();
});

test("Plex's refusal is told to the page only while the phone fails on it: once the phone loads again or plays, the card never says the Mac could not make it", async () => {
  const st = store();
  const { way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  assert.ok(r.ok);
  await settle();
  // Plex refuses one start (an earlier conversion still held); the phone asks again 2 s later and Plex says yes.
  s.plexRefused(r.id, 'Sound on the phone: Plex refused to make the sound (it answered 400)');
  s.look(r.id, { player: 'error:http400' });
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, 'plex_refused', 'while it fails, the page says why');
  // The phone tries again: what is true now is that it loads, not the refusal (Nov 23: one 400, the retry worked).
  s.look(r.id, { player: 'loading' });
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, undefined, 'the phone loads again: the refusal words go away');
  assert.equal(s.viewFor(PLAYER, '27568')?.phone, 'loading');
  clock.t += 2_000;
  s.look(r.id, { player: 'playing' });
  assert.equal(s.viewFor(PLAYER, '27568')?.state, 'starting');
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, undefined, 'the phone plays: no refusal on the card');
  s.look(r.id, { player: 'playing', gapMs: 30 });
  assert.equal(s.viewFor(PLAYER, '27568')?.state, 'in_sync');
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, undefined, 'in step: no refusal on the card');
  // Kept for the log, the count, the report and the last record.
  assert.equal(s.counts().plex_refused, 1);
  assert.equal(s.record()?.trouble, 'plex_refused');
  assert.match(phoneSoundReport(s, null, clock.t), /Plex refused to make the sound \(its decision is in the log\)/);
  s.stop(r.id);
  await settle();
  await s.tick();
  await settle();
  assert.equal(st.get<{ trouble?: string }>('phoneSound.last')?.trouble, 'plex_refused');
  // After the end, the page is told the refusal only when the sound was never heard: here it was, so it is not.
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, undefined);
  s.stopRounds();
});

test("a refusal the next try cured is never shown again: the card says the phone's state now, and at the end the end's own reason", async () => {
  const st = store();
  const { way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  assert.ok(r.ok);
  await settle();
  // Nov 23 (app 1.8.1): Plex refused the first load once, the retry worked, the player was ready (paused, waiting for
  // the picture), then the app ended it for a reason of its own. The card said "The Mac could not make the sound".
  s.look(r.id, { player: 'loading' });
  s.plexRefused(r.id, 'Sound on the phone: Plex refused to make the sound (it answered 400)');
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, undefined, 'the phone has not said it failed yet: it still loads');
  s.look(r.id, { player: 'error:http400' });
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, 'plex_refused', 'the phone fails because Plex refused: said so');
  s.look(r.id, { player: 'paused' });
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, undefined, 'ready: the refusal is cured');
  assert.equal(s.record()?.cured, true, 'cured is saved: a restart does not bring the refusal back');
  // A later failure of another kind is not Plex's refusal any more.
  s.look(r.id, { player: 'error:io_network_connection_failed' });
  assert.deepEqual(s.viewFor(PLAYER, '27568'), { state: 'starting', id: r.id, gapMs: null, tvMuted: true, phone: 'error' });
  s.stop(r.id, 'other_sound');
  await settle();
  await s.tick();
  await settle();
  assert.equal(s.record(), null);
  assert.deepEqual(s.viewFor(PLAYER, '27568'), { state: 'off', ended: 'other_sound' }, 'the end says its own reason, never the older refusal');
  const last = st.get<{ trouble?: string; cured?: boolean }>('phoneSound.last');
  assert.equal(last?.trouble, 'plex_refused', 'kept for the report');
  assert.equal(last?.cured, true);
  assert.match(phoneSoundReport(s, null, clock.t), /Plex refused to make the sound; the next try worked/);
  s.stopRounds();
});

test("Plex refusing again after a cure is the truth again, and a refusal never cured is the reason the phone gave up", async () => {
  const st = store();
  const { way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  assert.ok(r.ok);
  await settle();
  s.plexRefused(r.id, 'Sound on the phone: Plex refused to make the sound (it answered 400)');
  s.look(r.id, { player: 'paused' });
  assert.equal(s.record()?.cured, true);
  // A jump opens Plex's conversion again and Plex refuses it: no longer cured, said again, counted once in all.
  s.plexRefusedAgain(r.id);
  assert.equal(s.record()?.cured, undefined);
  s.look(r.id, { player: 'error:http400' });
  assert.equal(s.viewFor(PLAYER, '27568')?.trouble, 'plex_refused');
  assert.equal(s.counts().plex_refused, 1);
  // The phone gives up (five errors in a row): the refusal is why, said after the end.
  s.stop(r.id, 'phone_failed');
  await settle();
  await s.tick();
  await settle();
  assert.deepEqual(s.viewFor(PLAYER, '27568'), { state: 'off', ended: 'phone_failed', trouble: 'plex_refused' });
  s.stopRounds();
});

test("the owner's own off after a refusal says nothing of the refusal", async () => {
  const st = store();
  const { way } = fakeWay();
  const clock = { t: 1_000_000 };
  const s = machine(st, way, clock);
  const r = s.start(PLAYER, '27568');
  assert.ok(r.ok);
  await settle();
  s.plexRefused(r.id, 'Sound on the phone: Plex refused to make the sound (it answered 400)');
  s.look(r.id, { player: 'error:http400' });
  s.stop(r.id);
  await settle();
  await s.tick();
  await settle();
  assert.deepEqual(s.viewFor(PLAYER, '27568'), { state: 'off' });
  s.stopRounds();
});
