// Google Cast, a session with a device: TLS to its Cast port (its own self-signed certificate taken for this socket
// only), the connection, the Default Media Receiver launched, the film loaded with its address, type and start, the
// device's positions, its heartbeat, and stop. Against a stand-in device on the loopback (caststandin.ts).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { CastError, CastSession } from '../src/tv/cast/session.ts';
import { StandInCast, type CastScript } from './caststandin.ts';

const LO = [127, 0, 0, 1].join('.');
const devices: StandInCast[] = [];
after(async () => {
  for (const d of devices) await d.stop();
});
async function device(script: Partial<CastScript> = {}) {
  const d = new StandInCast(script);
  devices.push(d);
  await d.start();
  return d;
}
const FILM = { url: 'http://192.0.2.10:8480/api/cast/stream/0123456789abcdef0123456789abcdef/library/parts/11/1/file.mp4', contentType: 'video/mp4', startSec: 600, durationSec: 7200 };

test('a film is sent to the device: connected, the Default Media Receiver launched, the film loaded with its address, type and start, and its positions read back', async () => {
  const d = await device({ playsFor: 5 });
  const steps: string[] = [];
  const s = await CastSession.start({ host: LO, port: d.port, load: FILM, stepMs: 1500, trace: (l) => steps.push(l) });
  assert.equal(d.launches, 1);
  assert.deepEqual(d.connects, ['CONNECT receiver-0', 'CONNECT web-5']);
  assert.deepEqual(d.loads, [{ contentId: FILM.url, contentType: 'video/mp4', streamType: 'BUFFERED', currentTime: 600, tracks: [], activeTrackIds: [], autoplay: true }]);
  const i = await s.info(1500);
  assert.deepEqual(i, { state: 'playing', positionSec: 602, durationSec: 7200 });
  await s.stop(1500);
  assert.equal(d.stops, 1);
  assert.equal((await s.info(1500))?.state, 'idle');
  s.close();
  assert.ok(steps.some((l) => /launched/.test(l)));
  assert.ok(!steps.join(' ').includes(LO), 'the trace names no address');
});

test("the device's heartbeat is answered and Core sends its own; a device silent past the limit ends the session", async () => {
  const d = await device({ silentAfterLoad: true });
  const s = await CastSession.start({ host: LO, port: d.port, load: FILM, stepMs: 1500, trace: () => {}, pingMs: 30, quietMs: 200 });
  for (let t = 0; !s.ended && t < 3000; t += 20) await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.ended, true);
  assert.equal(await s.info(300), null, 'a status question to a silent device ends within its limit');
});

test('a device that refuses the app, refuses the film, or never answers the launch: each its own error, within the limit, nothing left open', async () => {
  for (const [script, code] of [
    [{ launch: 'fail' }, 'launch_failed'],
    [{ load: 'fail' }, 'load_failed'],
    [{ launch: 'silent' }, 'device_no_answer'],
  ] as [Partial<CastScript>, string][]) {
    const d = await device(script);
    const t0 = Date.now();
    await assert.rejects(
      () => CastSession.start({ host: LO, port: d.port, load: FILM, stepMs: 400, trace: () => {} }),
      (e: unknown) => e instanceof CastError && e.code === code,
    );
    assert.ok(Date.now() - t0 < 2000, `${code}: within its limit`);
  }
  // No device at that port: not found, at once.
  await assert.rejects(() => CastSession.start({ host: LO, port: 1, load: FILM, stepMs: 400, trace: () => {} }), (e: unknown) => e instanceof CastError && e.code === 'device_no_answer');
});

test('the Hebrew subtitles go with the film as a WebVTT track, turned on; by HLS the film is loaded as HLS with its pieces said', async () => {
  const d = await device();
  const track = 'http://192.0.2.10:8480/api/cast/stream/0123456789abcdef0123456789abcdef/subtitles.vtt';
  const s = await CastSession.start({ host: LO, port: d.port, load: { ...FILM, url: FILM.url.replace('library/parts/11/1/file.mp4', 'video/:/transcode/universal/start.m3u8'), contentType: 'application/x-mpegurl', startSec: 0, hls: true, track }, stepMs: 1500, trace: () => {} });
  s.close();
  const l = d.loads[0];
  assert.equal(l.contentType, 'application/x-mpegurl');
  // Google's names (cast.framework.messages.HlsSegmentFormat.TS, HlsVideoSegmentFormat.MPEG2_TS): Plex's pieces are MPEG-TS.
  assert.equal(l.hlsSegmentFormat, 'ts');
  assert.equal(l.hlsVideoSegmentFormat, 'mpeg2_ts');
  assert.equal(l.currentTime, 0);
  assert.deepEqual(l.tracks, [{ trackId: 1, type: 'TEXT', subtype: 'SUBTITLES', trackContentId: track, trackContentType: 'text/vtt', language: 'he', name: 'עברית' }]);
  assert.deepEqual(l.activeTrackIds, [1]);
});

test("what the device's player says on its own is traced in fixed words and numbers: its state as it changes, and an error with its detailed code", async () => {
  const d = await device({
    after: 'never',
    say: [
      { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'BUFFERING', extendedStatus: { playerState: 'LOADING' } }] },
      { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'BUFFERING' }] },
      { type: 'ERROR', detailedErrorCode: 314, reason: 'ERROR', itemId: 1, customData: { url: 'http://192.0.2.10/secret' } },
      { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 7, playerState: 'IDLE', idleReason: 'ERROR' }] },
    ],
  });
  const lines: string[] = [];
  const s = await CastSession.start({ host: LO, port: d.port, load: { ...FILM, hls: true, contentType: 'application/x-mpegurl' }, stepMs: 1500, trace: (l) => lines.push(l) });
  for (let i = 0; i < 50 && !lines.some((l) => l.includes('IDLE')); i++) await new Promise((r) => setTimeout(r, 20));
  s.close();
  const said = lines.filter((l) => l.startsWith("the device's player") || l.startsWith('the device said'));
  assert.deepEqual(said, [
    "the device's player: BUFFERING (LOADING)",
    "the device's player: BUFFERING",
    // The names of its other fields (never their values): what to read when it says no code (backlog item 9).
    'the device said ERROR: detailed error 314, reason ERROR (its fields: itemId, customData)',
    "the device's player: IDLE (ERROR)",
  ]);
  assert.ok(!lines.join('\n').includes('secret'), 'nothing but fixed words and numbers');
});

test("a status the TV broadcasts with no media session while Core asks for its status is not taken as the answer (re-check, low)", async () => {
  const d = await device({ playsFor: 100 });
  const s = await CastSession.start({ host: LO, port: d.port, load: FILM, stepMs: 1500, trace: () => {} });
  // Before the answer to the question, a broadcast saying IDLE with no session number.
  d.push('media', { type: 'MEDIA_STATUS', status: [{ playerState: 'IDLE', idleReason: 'CANCELLED' }] });
  const i = await s.info(1500);
  assert.notEqual(i?.state, 'idle', 'the answer is the one to the question');
  assert.equal(s.endedBy, null, 'and the broadcast, not this film\'s session, ends nothing');
  s.close();
});
