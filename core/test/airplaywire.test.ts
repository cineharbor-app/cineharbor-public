// AirPlay video, step A: the wire (binary plists, the sealed frames, pairing with a code and without, pair-verify, a
// film started, read, and stopped), against a stand-in box on the loopback.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { after, test } from 'node:test';
import { plistRead, plistWrite, PlistError } from '../src/tv/airplay/bplist.ts';
import { AirPlayConn, AirPlayError, frameNonce } from '../src/tv/airplay/conn.ts';
import { pinFinish, pinStart, transientVerify, type AirPlayCredentials } from '../src/tv/airplay/pair.ts';
import { AirPlaySession } from '../src/tv/airplay/session.ts';
import { StandInAirPlay } from './airplaystandin.ts';

const boxes: StandInAirPlay[] = [];
after(async () => {
  for (const b of boxes) await b.stop();
});
async function box(script: ConstructorParameters<typeof StandInAirPlay>[0] = {}) {
  const b = new StandInAirPlay(script);
  boxes.push(b);
  await b.start();
  return b;
}
const LO = [127, 0, 0, 1].join('.');

/** A film server on the loopback, standing in for Core's handle URL. */
async function filmServer(): Promise<{ url: string; close: () => void }> {
  const film = Buffer.alloc(1000, 7);
  const s = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range ?? ''));
    if (!m) return void res.writeHead(200, { 'Content-Length': film.length }).end(film);
    const [a, b] = [Number(m[1]), Number(m[2])];
    res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${film.length}`, 'Content-Length': b - a + 1 }).end(film.subarray(a, b + 1));
  });
  await new Promise<void>((r) => s.listen(0, LO, r));
  return { url: `http://${LO}:${(s.address() as net.AddressInfo).port}/film`, close: () => s.close() };
}

test('a binary plist written is read back the same, and a broken one is refused, not guessed', () => {
  const v = { 'Content-Location': 'http://x/y', 'Start-Position-Seconds': 612.5, n: 3, big: 2 ** 40, neg: -1, yes: true, no: false, list: [1, 'a', { b: Buffer.from([1, 2]) }], word: 'שלום' };
  assert.deepEqual(plistRead(plistWrite(v)), v);
  assert.throws(() => plistRead(Buffer.from('bplist00garbage')), PlistError);
  assert.throws(() => plistRead(Buffer.from('not a plist at all, longer than the trailer is')), PlistError);
});

test('a sealed frame counts from the fifth byte of its nonce, as the box does (not from the first)', () => {
  const n = frameNonce(258);
  assert.equal(n.length, 12);
  assert.deepEqual([...n.subarray(0, 4)], [0, 0, 0, 0]);
  assert.equal(n.readBigUInt64LE(4), 258n);
});

test('pairing with the code shown on the TV gives keys, and a wrong code gives nothing', async () => {
  const b = await box({ pin: '4826' });
  const lines: string[] = [];
  const conn = await AirPlayConn.connect(LO, b.port, 2000);
  const asked = await pinStart(conn, 2000, (l) => lines.push(l));
  assert.equal(b.pinsShown, 1);
  const c = await pinFinish(conn, asked, '4826', 2000, (l) => lines.push(l));
  conn.close();
  assert.equal(c.boxKey.length, 64);
  assert.ok(c.clientId && c.seed && c.boxId);
  // Nothing secret goes to the trace: not the code, not a key.
  const all = lines.join('\n');
  for (const secret of ['4826', c.seed, c.boxKey, c.boxId]) assert.ok(!all.includes(secret), 'nothing secret is traced');

  const conn2 = await AirPlayConn.connect(LO, b.port, 2000);
  const asked2 = await pinStart(conn2, 2000, () => {});
  await assert.rejects(pinFinish(conn2, asked2, '1111', 2000, () => {}), (e: AirPlayError) => e.code === 'refused');
  conn2.close();
});

test('a box that lets only paired senders play says so to a sender without a code (needs a pairing)', async () => {
  const b = await box({ transient: false });
  const conn = await AirPlayConn.connect(LO, b.port, 2000);
  await assert.rejects(transientVerify(conn, 2000, () => {}), (e: AirPlayError) => e.code === 'needs_pin');
  conn.close();
  assert.equal(b.pinsShown, 0, 'no code is shown on the TV for a pairing without one');
});

async function paired(b: StandInAirPlay): Promise<AirPlayCredentials> {
  const conn = await AirPlayConn.connect(LO, b.port, 2000);
  const c = await pinFinish(conn, await pinStart(conn, 2000, () => {}), b.script.pin, 2000, () => {});
  conn.close();
  return c;
}

test('a film is sent with its address and start, and the box reads it through the sealed channel, then stops', async () => {
  const b = await box();
  const film = await filmServer();
  const c = await paired(b);
  const lines: string[] = [];
  const s = await AirPlaySession.start({ host: LO, port: b.port, credentials: c, url: () => film.url, startSec: 612, stepMs: 2000, trace: (l) => lines.push(l) });
  assert.deepEqual(b.played, [{ url: film.url, start: 612 }]);
  assert.deepEqual(b.rates, ['1.000000']);
  assert.equal(b.setups.length, 1);
  assert.equal(b.setups[0].timingProtocol, 'NTP');
  // The box's own event message was answered, and its timing question too.
  for (let i = 0; i < 50 && (b.eventAnswered < 1 || b.timingAnswered < 1 || b.fetched.length < 1); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.eventAnswered, 1);
  assert.equal(b.timingAnswered, 1);
  assert.deepEqual(b.fetched, [{ status: 206, length: 100, range: 'bytes 0-99/1000' }]);

  const i1 = await s.info(2000);
  assert.equal(i1.state, 'playing');
  assert.equal(i1.positionSec, 612, 'the box counts from where it was told to start');
  assert.equal(i1.durationSec, 7200.5);
  await s.info(2000);
  await s.info(2000);
  assert.equal((await s.info(2000)).state, 'none', 'nothing plays any more once the box answers without a length');
  await s.stop(2000);
  assert.equal(b.stops, 1);
  assert.ok(s.ended);
  assert.ok(!lines.join('\n').includes(c.seed));
  film.close();
});

test('the film is started as pyatv starts it on an AirPlay 2 box: its /play keys, the properties after the rate, and a keep-alive while it plays; Core checks its own address first', async () => {
  const b = await box({ transient: true, fetch: false });
  const order: string[] = [];
  const s = await AirPlaySession.start({
    host: LO,
    port: b.port,
    credentials: null,
    url: (here) => `http://${here}:1/api/airplay/stream/${'a'.repeat(32)}/video/:/transcode/universal/start.m3u8`,
    check: async (here) => void order.push(`check ${here} (box has ${b.played.length} play)`),
    startSec: 0,
    stepMs: 2000,
    feedbackMs: 30,
    trace: () => {},
  });
  // The check runs with the address the box was reached from, before /play.
  assert.deepEqual(order, [`check ${LO} (box has 0 play)`]);
  const p = b.playBodies[0];
  assert.match(String(p['Content-Location']), /\.m3u8$/, 'an HLS address ends in .m3u8');
  for (const [k, v] of Object.entries({ 'Start-Position-Seconds': 0, streamType: 1, mediaType: 'file', volume: 1, rate: 1, playbackRestrictions: 0, referenceRestrictions: 3, mightSupportStorePastisKeyRequests: true, SenderMACAddress: 'AA:BB:CC:DD:EE:FF', model: 'iPhone14,3' })) assert.deepEqual(p[k], v, k);
  // pyatv's own: `str(uuid4())`, lower case.
  assert.match(String(p.uuid), /^[0-9a-f-]{36}$/);
  const after = b.paths.slice(b.paths.findIndex((l) => l.startsWith('POST /play')));
  assert.deepEqual(
    after.filter((l) => !l.includes('/feedback')).slice(0, 6),
    ['POST /play', 'PUT /setProperty?isInterestedInDateRange', 'PUT /setProperty?actionAtItemEnd', 'POST /rate?value=1.000000', 'PUT /setProperty?forwardEndTime', 'PUT /setProperty?reverseEndTime'],
  );
  for (let i = 0; i < 50 && b.feedbacks < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(b.feedbacks >= 2, 'a keep-alive every little while');
  s.close();
  const n = b.feedbacks;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(b.feedbacks, n, 'none once the session is closed');
});

test('a box that lets anyone on the network play gets the film without a pairing', async () => {
  const b = await box({ transient: true });
  const s = await AirPlaySession.start({ host: LO, port: b.port, credentials: null, url: (here) => `http://${here}:1/x`, startSec: 0, stepMs: 2000, trace: () => {} });
  assert.equal(b.played.length, 1);
  assert.equal(b.played[0].start, 0);
  assert.match(b.played[0].url, /^http:\/\/127\.0\.0\.1:1\/x$/, 'the address the box was reached from is the one in the URL');
  assert.equal(b.pinsShown, 0);
  s.close();
});

test('kept keys of another box are refused before anything is sent to it', async () => {
  const a = await box();
  const other = await box();
  const c = await paired(a);
  await assert.rejects(AirPlaySession.start({ host: LO, port: other.port, credentials: c, url: () => 'http://x/', startSec: 0, stepMs: 2000, trace: () => {} }), (e: AirPlayError) => e.code === 'not_this_box');
  assert.equal(other.played.length, 0);
});

test('a box that refuses the film is a "said no", and nothing stays open', async () => {
  const b = await box({ playStatus: 500 });
  const c = await paired(b);
  await assert.rejects(AirPlaySession.start({ host: LO, port: b.port, credentials: c, url: () => 'http://x/', startSec: 0, stepMs: 2000, trace: () => {} }), (e: AirPlayError) => e.code === 'said_no' && e.status === 500);
  for (let i = 0; i < 50 && b.open > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.open, 0);
});

test('an error the box reports while playing is read as failed, with its number only', async () => {
  const b = await box({ infoError: true });
  const c = await paired(b);
  const s = await AirPlaySession.start({ host: LO, port: b.port, credentials: c, url: () => 'http://x/', startSec: 0, stepMs: 2000, trace: () => {} });
  assert.deepEqual(await s.info(2000), { state: 'failed', positionSec: null, durationSec: null, errorCode: -11828 });
  s.close();
});

test('a box that does not answer is given up on within the limit', async () => {
  // A listener that never answers anything.
  const quiet = net.createServer(() => {});
  await new Promise<void>((r) => quiet.listen(0, LO, r));
  const t0 = Date.now();
  await assert.rejects(AirPlaySession.start({ host: LO, port: (quiet.address() as net.AddressInfo).port, credentials: null, url: () => 'http://x/', startSec: 0, stepMs: 300, trace: () => {} }), (e: AirPlayError) => e.code === 'box_no_answer');
  assert.ok(Date.now() - t0 < 2000);
  quiet.close();
});

// --- the /play pyatv sends (airplay-play2: the owner's box took /play and never asked for the film) ---------------------
test("pyatv's AirPlay 2 /play: after RECORD, with its session header and a lower-case uuid; the box asks for the film, and the trace names the way", async () => {
  const b = await box({ takes: 'v2' });
  const film = await filmServer();
  const c = await paired(b);
  const lines: string[] = [];
  const s = await AirPlaySession.start({ host: LO, port: b.port, credentials: c, url: () => film.url, startSec: 612, stepMs: 2000, trace: (l) => lines.push(l) });
  for (let i = 0; i < 50 && b.fetched.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.ignored, 0, 'the box took the /play as one it plays');
  assert.equal(b.fetched.length, 1, 'the box asked for the film');
  const head = b.playHeads[0];
  for (const h of ['User-Agent: AirPlay/550.10', 'Content-Type: application/x-apple-binary-plist', 'X-Apple-ProtocolVersion: 1', 'X-Apple-Stream-ID: 1']) assert.ok(head.includes(h), h);
  assert.match(head, /X-Apple-Session-ID: [0-9a-f-]{36}/);
  const body = b.playBodies[0];
  assert.deepEqual(Object.keys(body).sort(), ['Content-Location', 'SenderMACAddress', 'Start-Position-Seconds', 'authMs', 'bonjourMs', 'clientBundleID', 'clientProcName', 'connectMs', 'infoMs', 'mediaType', 'mightSupportStorePastisKeyRequests', 'model', 'osBuildVersion', 'playbackRestrictions', 'postAuthMs', 'rate', 'referenceRestrictions', 'secureConnectionMs', 'streamType', 'uuid', 'volume'].sort());
  assert.equal(body['Start-Position-Seconds'], 612);
  assert.ok(lines.includes("the way: pyatv's AirPlay 2 (SETUP, RECORD, then /play)"), lines.join('\n'));
  s.close();
  film.close();
});

test("pyatv's AirPlay 1 /play, the other way: right after pair-verify, no SETUP or RECORD, MediaControl/1.0, Start-Position and a session id in the body", async () => {
  const b = await box({ takes: 'v1' });
  const film = await filmServer();
  const c = await paired(b);
  const lines: string[] = [];
  const s = await AirPlaySession.start({ host: LO, port: b.port, credentials: c, url: () => film.url, startSec: 612, stepMs: 2000, trace: (l) => lines.push(l), way: 'v1' });
  for (let i = 0; i < 50 && b.fetched.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.ignored, 0);
  assert.equal(b.fetched.length, 1);
  assert.equal(b.setups.length, 0, 'no SETUP');
  assert.ok(!b.asked.includes('RECORD'), 'no RECORD');
  assert.equal(b.playBodies[0]['Start-Position'], 612);
  assert.match(String(b.playBodies[0]['X-Apple-Session-ID']), /^[0-9a-f-]{36}$/);
  assert.ok(lines.includes("the way: pyatv's AirPlay 1 (pair-verify, then /play: no SETUP, no RECORD)"), lines.join('\n'));
  // Read as the AirPlay 2 way reads it.
  assert.equal((await s.info(2000)).state, 'playing');
  s.close();
  film.close();
});
