// "Test AirPlay" (airplay-probe): short test plays one after another on a paired box, each stopped after and traced in
// fixed words; and the play queue way (pyatv pull requests 2846 / 2941), against the stand-in box on the loopback.
import './nodocker.ts';
import assert from 'node:assert/strict';
import type net from 'node:net';
import { after, test } from 'node:test';
import { AirPlayVideo, type AirPlayDeps } from '../src/tv/airplay/manager.ts';
import { ProbeFilm, StreamHandles, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { QUEUE_PLAY } from '../src/tv/airplay/session.ts';
import { plistRead, plistWrite, PlistReal } from '../src/tv/airplay/bplist.ts';
import { airplayReport } from '../src/tv/airplay/report.ts';
import { TEST_FILM_MP4 } from '../src/tv/airplay/testfilm.ts';
import { StandInAirPlay, type AirPlayScript } from './airplaystandin.ts';

const LO = [127, 0, 0, 1].join('.');
const BOX = 'a1b2c3d4e5f6';
/** The Mac's name the test by name gives the box: it must never be printed or kept. */
const MAC_NAME = 'Secret-Mac-Name';
/** Test (a)'s address in tests: nothing outside is ever reached (port 9 on the loopback answers nothing). */
const APPLE = `http://${LO}:9/never/master.m3u8`;
const boxes: StandInAirPlay[] = [];
const closers: (() => Promise<unknown>)[] = [];
after(async () => {
  for (const b of boxes) await b.stop();
  for (const c of closers) await c();
});

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 8000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const MP4: PlexMeta = { duration: 7_200_000, viewOffset: 0, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ key: '/library/parts/11/1700000000/file.mp4', container: 'mp4' }] }] };

/** Core's AirPlay routes on the loopback (the test film's address, and the films' relay to a stand-in Plex). */
async function routes(film: ProbeFilm, handles: StreamHandles) {
  const Fastify = (await import('fastify')).default;
  const http = await import('node:http');
  const { airplayRoutes } = await import('../src/routes/airplay.ts');
  const plex = http.createServer((_req, res) => void res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4', 'content-length': '4' }).end('MP4!'));
  await new Promise<void>((r) => plex.listen(0, LO, r));
  closers.push(() => new Promise((r) => plex.close(r)));
  const app = Fastify();
  await app.register(airplayRoutes, { video: {} as never, handles, probeFilm: film, boxes: () => [], item: async () => ({ error: 'x' }), plex: () => ({ base: `http://${LO}:${(plex.address() as net.AddressInfo).port}`, token: 'T', clientId: 'c' }) });
  await app.listen({ port: 0, host: LO });
  closers.push(() => app.close());
  return { app, port: (app.server.address() as net.AddressInfo).port };
}

async function setup(script: Partial<AirPlayScript> = {}, o: { hostname?: string | null; noFilm?: boolean } = {}) {
  const box = new StandInAirPlay({ fetch: true, transient: true, ...script });
  boxes.push(box);
  await box.start();
  const state = store();
  const film = new ProbeFilm();
  const handles = new StreamHandles();
  const r = await routes(film, handles);
  const logs: string[] = [];
  const deps: AirPlayDeps = {
    state,
    secrets: { get: () => ({}), set: () => {} },
    target: async () => ({ host: LO, port: box.port }),
    wake: async () => 'awake',
    meta: async () => MP4,
    timeline: async () => {},
    stopConversion: async () => {},
    handles,
    port: r.port,
    ...(o.noFilm ? {} : { probeFilm: film }),
    hostname: () => (o.hostname === undefined ? MAC_NAME : o.hostname),
    log: (l) => void logs.push(l),
  };
  const v = new AirPlayVideo(deps);
  v.appleUrl = APPLE;
  Object.assign(v.limits, { stepMs: 1500, pollMs: 15, timelineMs: 0, loadMs: 3000, askMs: 150, probeMs: 3000, probeGapMs: 20, checkMs: 300 });
  // Paired open (no code), as the stand-in box lets anyone at home play.
  v.startPair(BOX);
  await until(() => v.view(BOX).phase === null);
  assert.equal(v.view(BOX).paired, 'transient');
  return { box, v, state, film, logs, port: r.port, app: r.app };
}
type Probe = { at: number; end: string; results: { test: string; outcome: string; play?: number; asked: number; first?: string; infoStatus?: number; heard?: boolean }[]; steps: string[] };
const probeOf = (s: Awaited<ReturnType<typeof setup>>) => s.state.get<Record<string, Probe>>('airplay.probes')![BOX];

test('Test AirPlay runs its four test plays one after another, each stopped before the next starts, and says for each whether the box asked Core', async () => {
  // A box of tvOS 27 as the owner's: it takes /play (200) and never fetches; it plays what is queued.
  const s = await setup({ takes: 'queue' });
  const r = s.v.probe(BOX);
  assert.equal(r.ok, true);
  // Saved before anything is sent (rule 1), one at a time (rule 4).
  assert.equal(s.state.get<Record<string, { phase: string }>>('airplay.job')![BOX].phase, 'probing');
  assert.equal(s.v.view(BOX).phase, 'probing');
  assert.deepEqual(s.v.probe(BOX), { ok: false, error: 'busy' });
  assert.deepEqual(s.v.play(BOX, '1', 'start'), { ok: false, error: 'busy' }, 'no film while it tests');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const p = probeOf(s);
  assert.equal(p.end, 'done');
  assert.deepEqual(p.results.map((x) => [x.test, x.outcome]), [
    ['apple', 'not_played'],
    ['address', 'asked_nothing'],
    ['name', 'asked_nothing'],
    ['queue', 'played'],
  ]);
  // (a) is Apple's own address; (b) and (c) Core's test film by address, then by name; (d) queued, by address.
  assert.deepEqual(s.box.played.map((x) => x.url.replace(/[0-9a-f]{32}/, 'T')), [APPLE, `http://${LO}:${s.port}/api/airplay/probe/T/test.mp4`, `http://${MAC_NAME}.local:${s.port}/api/airplay/probe/T/test.mp4`]);
  assert.match(s.box.queued[0].url, new RegExp(`^http://127\\.0\\.0\\.1:${s.port}/api/airplay/probe/[0-9a-f]{32}/test\\.mp4$`));
  // The film was fetched from Core, with a range, answered 206 with Core's own bytes (never Plex).
  assert.equal(s.box.fetched.length, 1);
  assert.deepEqual(s.box.fetched[0], { status: 206, length: 100, range: `bytes 0-99/${TEST_FILM_MP4.length}` });
  const d = p.results[3];
  assert.equal(d.asked, 1);
  assert.equal(d.first, 'test film with a range (GET), answered 206');
  assert.equal(d.play, 200);
  assert.equal(p.results[1].play, 200, "/play's 200 is kept: the box took it and fetched nothing");
  // Each test was stopped before the next one connected: four /stop, each before the next verify.
  // The last /stop may still be on its way when the phase ends (seen once on a loaded build machine): wait for it.
  await until(() => s.box.stops >= 4, 3000).catch(() => {});
  assert.equal(s.box.stops, 4, s.box.asked.join(","));
  const seq = s.box.asked.filter((l) => l === 'POST /stop' || l === 'POST /pair-verify' || l === 'POST /pair-setup');
  const firsts = seq.map((l, i) => (l !== 'POST /stop' && (i === 0 || seq[i - 1] === 'POST /stop') ? i : -1)).filter((i) => i >= 0);
  assert.equal(firsts.length, 4, seq.join(','));
  for (let i = 1; i < firsts.length; i++) assert.equal(seq[firsts[i] - 1], 'POST /stop');
  // The box sees each connection close a moment after Core closed it.
  await until(() => s.box.open === 0, 3000);
  // The trace: each test in its own fixed words, in order, with its result.
  const at = (re: RegExp) => p.steps.findIndex((l) => re.test(l));
  assert.ok(at(/^test \(a\) Apple's sample over HTTPS/) < at(/^test \(b\) Core's test film by address/), p.steps.join('\n'));
  assert.ok(at(/^test \(b\)/) < at(/^test \(c\) Core's test film by name/));
  assert.ok(at(/^test \(c\)/) < at(/^test \(d\) Core's test film by address, the play queue way/));
  assert.ok(at(/^\(b\) test film by address: never asked Core for the film; film answered 200; asked Core 0 time\(s\)/) > 0, p.steps.join('\n'));
  assert.ok(at(/^\(d\) test film, play queue: played; film answered 200; asked Core 1 time\(s\), first test film with a range \(GET\), answered 206/) > 0, p.steps.join('\n'));
  assert.ok(at(/^self-check by address: Core answers \(200/) > 0, 'Core asked itself on the address it gave the box');
  assert.ok(at(/^self-check by name/) > 0);
  assert.ok(at(/^the box said on the event channel: playbackState playing$/) > 0);
  assert.equal(s.v.summary().handles, 0);
  assert.deepEqual(s.v.summary().counts, {}, 'a test is not a play: no play counted');
  // The page's view: each test's outcome.
  assert.deepEqual(s.v.view(BOX).probe?.results.map((x) => x.outcome), ['not_played', 'asked_nothing', 'asked_nothing', 'played']);
  // The token ends with the test: the film is nobody's any more.
  const url = s.box.queued[0].url.replace(`http://${LO}:${s.port}`, '');
  assert.equal((await s.app.inject({ url })).statusCode, 404);
});

test('a test play that never plays is still stopped when its last look at the box comes right at the end of its time', async () => {
  // A box slow to say where it is (200 ms a look), looked at again at once: the last look of each test that does not
  // play begins a moment before the test's time is up. Cut by what was left of that time, the look ended the
  // connection and the /stop after it was never sent: a test play left on the owner's screen.
  const s = await setup({ takes: 'queue', infoDelayMs: 200 });
  Object.assign(s.v.limits, { pollMs: 1, probeMs: 1200 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.deepEqual(probeOf(s).results.map((x) => x.outcome), ['not_played', 'asked_nothing', 'asked_nothing', 'played']);
  await until(() => s.box.stops >= 4, 3000).catch(() => {});
  assert.equal(s.box.stops, 4, 'each of the four test plays was stopped');
  assert.ok(!probeOf(s).steps.includes('the connection to the box closed'), probeOf(s).steps.join('\n'));
});

test("the Mac's name goes to the box only: never in the steps, the saved state, the view, the report or the log", async () => {
  const s = await setup({ takes: 'v2' });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const everything = [JSON.stringify([...s.state.m.entries()]), JSON.stringify(s.v.view(BOX)), airplayReport(s.v), s.logs.join('\n')].join('\n');
  assert.ok(!everything.toLowerCase().includes(MAC_NAME.toLowerCase()), 'the name is nowhere');
  assert.ok(!/\.local\b/.test(everything), 'nor anything by .local');
  assert.match(everything, /self-check by name/);
  // A box that takes pyatv's /play and fetches: (a) plays (it fetched nothing of Core), (b) and (c) played Core's film.
  assert.deepEqual(probeOf(s).results.map((x) => x.outcome), ['played', 'played', 'played', 'asked_nothing']);
  // The report has each result line, in plain words.
  const report = airplayReport(s.v);
  assert.match(report, /the AirPlay test 1 \(newest first\): done/);
  assert.match(report, /\(a\) Apple's sample: played; film answered 200; asked Core 0 time\(s\)/);
  assert.match(report, /what it said: \/playback-info 200; length 7201 s, position 0 s/);
  assert.ok(!report.includes('(a step in other words, not printed)'), report);
});

test('a Mac with no usable name skips the test by name, and says so', async () => {
  const s = await setup({ takes: 'v2' }, { hostname: 'not a name!' });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.deepEqual(probeOf(s).results.map((x) => x.outcome), ['played', 'played', 'skipped', 'asked_nothing']);
  assert.equal(s.box.played.length, 2, 'no play for the skipped test');
});

test("the owner's Stop during a test stops the box and ends the test as stopped; no later test is run", async () => {
  const s = await setup({ takes: 'queue', playsFor: 1000 });
  s.v.limits.probeMs = 5000;
  s.v.probe(BOX);
  await until(() => s.box.played.length === 1);
  await until(() => s.box.infoAsked > 0);
  assert.deepEqual(s.v.stopPlay(BOX), { ok: true });
  await until(() => s.v.view(BOX).phase === null);
  const p = probeOf(s);
  assert.equal(p.end, 'stopped');
  assert.deepEqual(p.results.map((x) => [x.test, x.outcome]), [['apple', 'stopped']]);
  assert.equal(s.box.stops, 1);
  assert.equal(s.box.played.length, 1);
});

test('a restart in the middle of a test is said as not known, and the box can be tested again', async () => {
  const s = await setup({ takes: 'queue', playsFor: 1000 });
  s.v.limits.probeMs = 5000;
  s.v.probe(BOX);
  await until(() => s.box.played.length === 1);
  // Core stops: the job stays saved; the next start says it.
  s.v.stop();
  await until(() => !s.v.isRunning(BOX));
  assert.equal(s.state.get<Record<string, { phase: string }>>('airplay.job')![BOX].phase, 'probing');
  const v2 = new AirPlayVideo({ state: s.state, secrets: { get: () => ({}), set: () => {} }, target: async () => null, wake: async () => 'awake', meta: async () => null, timeline: async () => {}, stopConversion: async () => {}, handles: new StreamHandles(), port: 1, probeFilm: new ProbeFilm() });
  v2.recover();
  assert.deepEqual(s.state.get('airplay.job'), {});
  assert.equal(v2.view(BOX).probe?.end, 'not_known');
  assert.deepEqual(v2.summary().counts, {}, 'not counted as a play');
});

test('a test needs a pairing, no other test in the house, and its film address', async () => {
  const s = await setup({ takes: 'queue' });
  assert.deepEqual(s.v.probe('ffffffffffff'), { ok: false, error: 'not_paired' });
  const n = await setup({ takes: 'queue' }, { noFilm: true });
  assert.deepEqual(n.v.probe(BOX), { ok: false, error: 'no_test' });
});

test("the test film's address serves Core's own bytes with ranges at home only, and counts every request but Core's own check", async () => {
  const film = new ProbeFilm();
  const { app } = await routes(film, new StreamHandles());
  assert.equal((await app.inject({ url: `/api/airplay/probe/${'a'.repeat(32)}/test.mp4` })).statusCode, 404, 'no test: nothing');
  const t = film.open();
  const base = `/api/airplay/probe/${t}`;
  const whole = await app.inject({ url: `${base}/test.mp4` });
  assert.equal(whole.statusCode, 200);
  assert.equal(whole.rawPayload.length, TEST_FILM_MP4.length);
  assert.ok(TEST_FILM_MP4.length < 200_000);
  const two = await app.inject({ url: `${base}/test.mp4`, headers: { range: 'bytes=0-1' } });
  assert.equal(two.statusCode, 206);
  assert.equal(two.headers['content-range'], `bytes 0-1/${TEST_FILM_MP4.length}`);
  assert.deepEqual(two.rawPayload, TEST_FILM_MP4.subarray(0, 2));
  assert.equal((await app.inject({ url: `${base}/test.mp4`, headers: { range: `bytes=${TEST_FILM_MP4.length}-` } })).statusCode, 416);
  assert.equal((await app.inject({ url: `${base}/ping` })).statusCode, 200);
  assert.equal((await app.inject({ url: `${base}/other.mp4` })).statusCode, 404);
  assert.equal((await app.inject({ url: `${base}/test.mp4`, headers: { 'cf-connecting-ip': [10, 0, 0, 9].join('.') } })).statusCode, 403);
  assert.deepEqual(film.hitsSince(0).map((h) => `${h.kind} ${h.range} ${h.status}`), ['test film false 200', 'test film true 206', 'test film true 416', 'another address false 404', 'from away false 403']);
  // An MP4 whose index is at its front (a box can start it as it comes).
  assert.equal(TEST_FILM_MP4.subarray(4, 8).toString('latin1'), 'ftyp');
  assert.ok(TEST_FILM_MP4.indexOf('moov') < TEST_FILM_MP4.indexOf('mdat'));
});

// --- the play queue way (pyatv pull requests 2846 and 2941) -------------------------------------------------------

test('the play queue: the item as macOS sends it, a file as "file" from its start, HLS as "streaming", the rate a real 1.0', () => {
  const [ins, prop, rate] = QUEUE_PLAY.commands('http://h/a/file.mp4', 600);
  assert.equal(ins.type, 'insertPlayQueueItem');
  const item = plistRead(plistWrite(ins)) as Record<string, Record<string, unknown>>;
  assert.equal(item.item.mediaType, 'file');
  assert.equal(item.item['Content-Location'], 'http://h/a/file.mp4');
  assert.deepEqual(item.item['Start-Position'], { flags: 1, value: 600_000_000_000, epoch: 0, timescale: 1_000_000_000 });
  assert.match(String(item.item.uuid), /^[0-9A-F-]{36}$/);
  assert.deepEqual(prop, { type: 'setProperty', property: 'actionAtItemEnd', value: 1 });
  const hls = QUEUE_PLAY.item('http://h/video/:/transcode/universal/start.m3u8', 0);
  assert.equal(hls.mediaType, 'streaming');
  assert.equal(hls['Start-Position'], undefined, 'from its start: no start said (a live playlist would not start)');
  assert.ok(hls.timeToPausePlayback && hls.timeToPauseBuffering);
  // 1.0 is written as a real (0x23), as Python's plistlib writes pyatv's 1.0; a whole 1 would be 0x10 01.
  const b = plistWrite(rate);
  assert.ok(b.includes(Buffer.from([0x23, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0])), 'rate 1.0 as a real');
  assert.ok(plistWrite({ v: new PlistReal(1) }).includes(Buffer.from([0x23, 0x3f, 0xf0])));
  // The command travels inside params.data.
  const outer = plistRead(QUEUE_PLAY.wrap(prop)) as { params: { data: Buffer } };
  assert.deepEqual(plistRead(outer.params.data), prop);
});

test('a box that takes /play and never fetches, with /playback-info refused (403), plays the film the third way, the play queue, reported on its event channel; that way starts its next tap', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  const r = s.v.play(BOX, '27568', 'start');
  assert.equal(r.ok, true);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const last = s.state.get<Record<string, { end: string; steps: string[] }>>('airplay.last')![BOX];
  assert.equal(last.end, 'ended', last.steps.join('\n'));
  assert.equal(s.box.played.length, 2, 'AirPlay 2 and AirPlay 1 were taken and ignored, as the owner\'s box does');
  assert.equal(s.box.queued.length, 1);
  assert.match(s.box.queued[0].url, /\/api\/airplay\/stream\/[0-9a-f]{32}\/library\/parts\/11\/1700000000\/file\.mp4$/);
  assert.deepEqual(s.box.commands.slice(0, 3), ['insertPlayQueueItem', 'setProperty', 'setRate']);
  // /playback-info refused: the queue itself is asked where it is at each look.
  assert.ok(s.box.commands.slice(3).length > 0 && s.box.commands.slice(3).every((c) => c === 'playbackInfo'));
  assert.match(s.box.commandHeads[0], /\r\nX-Apple-StreamID: 6\r?$/m);
  assert.equal(s.box.rcStreams, 1);
  const text = last.steps.join('\n');
  assert.match(text, /^third way: the play queue \(the box asked nothing the way before\)$/m);
  assert.match(text, /^the box gave a remote control stream$/m);
  assert.match(text, /^\/command insertPlayQueueItem: 200$/m);
  assert.match(text, /^the box plays \(after \d+ s\)$/m);
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'queue' });
  // The next tap starts with the play queue: no /play at all.
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.equal(s.box.played.length, 2);
  assert.equal(s.box.queued.length, 2);
});

test('the play queue can be switched off for films: a play then tries the two /play ways only', async () => {
  const s = await setup({ takes: 'queue', playsFor: 4 });
  s.v.playWays = ['v2', 'v1'];
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.equal(s.v.view(BOX).last?.end, 'box_never_asked');
  assert.equal(s.box.queued.length, 0);
});

test('State now says a saved test of AirPlay that nothing runs as a fault, and a running one among the plays followed', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const st = store();
  st.set('airplay.boxes', { [BOX]: { how: 'transient', at: 1 } });
  st.set('airplay.job', { [BOX]: { phase: 'probing', since: 1000 } });
  const line = (airplay: object) => stateNow({ now: 3_600_000, get: st.get, holds: [], engines: { phase: 'ready' }, airplay } as never).find((l) => l.machine === 'AirPlay video')!;
  const bad = { broken: [] as string[], ...line({ running: 0, pairing: null, keyIds: [], handles: 0, codeMs: 120_000 }) };
  assert.equal(bad.broken.length, 1, bad.broken.join(' | '));
  assert.match(bad.broken[0], /not following: a job outlived its work/);
  const ok = line({ running: 1, pairing: null, keyIds: [], handles: 0, codeMs: 120_000 });
  assert.deepEqual(ok.broken, []);
  assert.match(ok.state, /following 1 play\(s\) \(a test of AirPlay among them\)/);
});

// --- what the box says on its event channel, read with care (the check of airplay-probe, CK-A, CK-B, CK-F) ----------
const lastOf = (s: Awaited<ReturnType<typeof setup>>) => s.state.get<Record<string, { end: string; steps: string[] }>>('airplay.last')?.[BOX];

test('a film sent by /play whose box once said "playing" on its event channel still ends when /playback-info says nothing plays (CK-A)', async () => {
  const s = await setup({ takes: 'v2', playsFor: 30 });
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === 'playing');
  s.box.say({ type: 'playbackState', name: 'playing', params: { position: 5, duration: 100 } });
  await until(() => s.v.view(BOX).phase === null, 6000);
  assert.equal(lastOf(s)?.end, 'ended');
});

test('a queued film whose box answers /playback-info 403 and then says nothing more is given up on after its limit, not followed for ever (CK-B)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  Object.assign(s.v.limits, { heardMs: 300, relayAliveMs: 300 });
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === 'playing');
  await until(() => s.v.view(BOX).phase === null, 6000);
  const last = lastOf(s)!;
  assert.equal(last.end, 'box_no_answer', last.steps.join('\n'));
  // Before giving up, Core asked the box where it is on its queue's stream.
  assert.ok(s.box.commands.includes('playbackInfo'), s.box.commands.join(','));
});

test('a queued film stays followed while the box answers the queue\'s own question of where it is (CK-B)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9, answersInfo: true });
  s.v.playWays = ['queue'];
  s.v.limits.heardMs = 200;
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === 'playing');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(s.v.view(BOX).phase, 'playing', 'still followed past the limit: the box answered');
  await until(() => (s.v.view(BOX).positionSec ?? 0) > 0);
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'stopped');
});

test('a queued film that played to its end and then paused (actionAtItemEnd 1) ends as ended, not paused for ever (CK-F)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.say({ type: 'notification', name: 'itemPlayedToEnd' });
  s.box.say({ type: 'playbackState', name: 'paused', params: { position: 10, duration: 10 } });
  await until(() => s.v.view(BOX).phase === null, 4000);
  assert.equal(lastOf(s)?.end, 'ended');
});

test('a queued film paused at its very end, with no word of the end, ends as ended too (CK-F)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.say({ type: 'playbackState', name: 'paused', params: { position: 99, duration: 100 } });
  await until(() => s.v.view(BOX).phase === null, 4000);
  assert.equal(lastOf(s)?.end, 'ended');
});

// --- the re-check of airplay-probe (CK-H, CK-K): only our own question's answer, read with care; the relay as a sign of life

test('an answer on the event channel to another command, or to a question Core never asked, changes nothing of a queued film (CK-H)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.say({ type: 'setRate', kind: 'response', messageID: 1 });
  s.box.say({ type: 'playbackInfo', kind: 'response', messageID: 9999, params: {} });
  s.box.say({ kind: 'response' });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.v.view(BOX).phase, 'playing');
  assert.equal(s.v.nowList()[0]?.state, 'playing');
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'stopped');
});

test('answers of the box that cannot be read, or say absurd numbers, are ignored: a queued film keeps playing (CK-K0..K6)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  await until(() => s.box.commands.filter((c) => c === 'playbackInfo').length >= 3);
  // Answers to questions Core did ask (ids 1 and 2), each unreadable in its own way, and a state with absurd numbers.
  for (const m of [
    { type: 'playbackInfo', kind: 'response', messageID: 1, params: Buffer.from('x') },
    { type: 'playbackInfo', kind: 'response', messageID: 2, params: { duration: 'x', position: [], rate: 'y' } },
    { type: 'playbackInfo', kind: 'response', messageID: 3, params: { duration: { value: 1, timescale: 0 } } },
    { type: 'playbackInfo', kind: 'response', messageID: 1, params: { duration: 100, position: 3, rate: 'z' } },
    { type: 'playbackState', name: 'playing', params: { duration: -5, position: 1.5e15 } },
  ])
    s.box.say(m as never);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.v.view(BOX).phase, 'playing');
  const n = s.v.nowList()[0];
  assert.equal(n?.state, 'playing');
  assert.ok((n?.positionSec ?? 0) < 1e6 && (n?.durationSec ?? 10) > 0, JSON.stringify(n));
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test("a well-formed answer to Core's own question that says nothing plays ends a queued film (CK-H)", async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  await until(() => s.box.commands.includes('playbackInfo'));
  s.box.say({ type: 'playbackInfo', kind: 'response', messageID: 1, params: {} });
  await until(() => s.v.view(BOX).phase === null, 4000);
  assert.equal(lastOf(s)?.end, 'ended');
});

test("a queued film whose box says nothing at all stays followed while it fetches the film from Core's relay, its place estimated; it ends once the fetching stops too", async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  Object.assign(s.v.limits, { heardMs: 200, relayAliveMs: 500 });
  s.v.play(BOX, '27568', 'start');
  await until(() => s.box.queued.length === 1);
  const path = s.box.queued[0].url.replace(/^http:\/\/[^/]+/, '');
  // The box reads the film in pieces, as it plays: one request every 100 ms through Core's relay.
  let fetching = true;
  const reader = (async () => {
    while (fetching) {
      await s.app.inject({ url: path, headers: { range: 'bytes=0-1' } });
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  await until(() => s.v.nowList().length > 0);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(s.v.view(BOX).phase, 'playing', 'followed by its fetching, far past the time its words are trusted');
  assert.ok((s.v.nowList()[0]?.positionSec ?? 0) >= 1, `its place estimated from the time: ${JSON.stringify(s.v.nowList())}`);
  fetching = false;
  await reader;
  await until(() => s.v.view(BOX).phase === null, 6000);
  const last = lastOf(s)!;
  assert.equal(last.end, 'box_no_answer', last.steps.join('\n'));
  assert.ok(last.steps.some((l) => /^the box says nothing of the film but still fetches it from Core: followed by that$/.test(l)), last.steps.join('\n'));
});

test('a queued film the box said it paused stays followed while the box answers, though nothing is fetched', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9 });
  s.v.playWays = ['queue'];
  Object.assign(s.v.limits, { heardMs: 200, relayAliveMs: 200 });
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.say({ type: 'playbackState', name: 'paused', params: { position: 40, duration: 7200 } });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(s.v.view(BOX).phase, 'playing');
  assert.equal(s.v.nowList()[0]?.state, 'paused');
  assert.equal(s.v.nowList()[0]?.positionSec, 40, 'a paused film does not move');
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

// --- the third check (CK-L): a long pause ends, a deep buffer does not ------------------------------------------------

test('a queued film the box said it paused, and then nothing more, ends as paused too long after its limit, with Plex told the place (CK-L)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 1e9, fetch: false });
  s.v.playWays = ['queue'];
  Object.assign(s.v.limits, { heardMs: 200, relayAliveMs: 200, askMs: 100_000, loadMs: 100_000, pausedMs: 600 });
  const told: { state: string; timeMs: number }[] = [];
  (s.v as unknown as { d: AirPlayDeps }).d.timeline = async (_k, state, timeMs) => void told.push({ state, timeMs });
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.say({ type: 'playbackState', name: 'paused', params: { position: 50, duration: 7200 } });
  await until(() => s.v.view(BOX).phase === null, 6000);
  const last = lastOf(s)!;
  assert.equal(last.end, 'paused_too_long', last.steps.join('\n'));
  assert.deepEqual(told.at(-1), { state: 'stopped', timeMs: 50_000 });
  assert.ok(s.box.stops >= 1, 'the box was told to stop');
});

test('a long pause is three hours, and a box is trusted to read nothing for two minutes before a playing film counts as unanswered', async () => {
  const { AIRPLAY_LIMITS } = await import('../src/tv/airplay/manager.ts');
  assert.equal(AIRPLAY_LIMITS.pausedMs, 3 * 3600_000);
  assert.equal(AIRPLAY_LIMITS.relayAliveMs, 120_000, 'a deep HLS buffer may fetch nothing for more than 45 s; ending the play would stop the film');
});

// --- the way a test proved starts the next film (airplay-way: the owner's box played only the queue) -----------------

test('a test whose play-queue film played makes the queue the box\'s first way, and the next film tries the /play way the test saw fail last', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.deepEqual(probeOf(s).results.map((x) => x.outcome), ['not_played', 'asked_nothing', 'asked_nothing', 'played']);
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'queue' });
  assert.ok(probeOf(s).steps.some((l) => /^the play queue played: films start that way on this box; AirPlay 2 skipped$/.test(l)), probeOf(s).steps.join('\n'));
  const playedBefore = s.box.played.length;
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const last = lastOf(s)!;
  assert.equal(last.end, 'ended', last.steps.join('\n'));
  assert.equal(s.box.played.length, playedBefore, 'no /play at all: the queue first, and it played');
  assert.ok(last.steps.some((l) => /^the way: the play queue/.test(l)));
});

test('the ways a test saw fail are tried last in the tap, the others keep their order: a test never makes a box unplayable (S5)', async () => {
  // The test kept the queue first and saw AirPlay 2 fail; the box now plays only by AirPlay 2.
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  s.box.script.takes = 'v2';
  s.box.script.infoStatus = undefined;
  const queued = s.box.queued.length;
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const steps = lastOf(s)!.steps;
  assert.equal(lastOf(s)!.end, 'ended', steps.join('\n'));
  assert.equal(s.box.queued.length, queued + 1, 'the queue first');
  assert.ok(steps.some((l) => /^tried last, as the last test saw it fail: AirPlay 2$/.test(l)), steps.join('\n'));
  const at = (re: RegExp) => steps.findIndex((l) => re.test(l));
  assert.ok(at(/^second way: AirPlay 1/) < at(/^third way: AirPlay 2 \(the box asked nothing the way before\), the one the last test saw fail$/), steps.join('\n'));
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'v2' }, 'the way that played starts the next film');
});

test('a tap where every way failed, the skipped ones included, drops the skip list and does not blame the firewall (S5)', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.deepEqual(s.state.get<Record<string, { skip?: string[] }>>('airplay.wayFrom')![BOX].skip, ['v2']);
  // The box now takes nothing at all.
  s.box.script.takes = 'v2';
  s.box.script.fetch = false;
  const played = s.box.played.length;
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const last = s.state.get<Record<string, { end: string; why?: string; steps: string[] }>>('airplay.last')![BOX];
  assert.equal(last.end, 'box_never_asked', last.steps.join('\n'));
  assert.equal(last.why, 'way_skipped');
  assert.equal(s.box.played.length, played + 2, 'AirPlay 1, then the skipped AirPlay 2');
  assert.equal(s.state.get<Record<string, { skip?: string[] }>>('airplay.wayFrom')![BOX].skip, undefined, 'the skip list dropped');
  assert.ok(!airplayReport(s.v).includes('keeping Core out'));
});

test('the test by name proves nothing of the way films use: alone, it sets no first way and skips nothing', () => {
  const s = new AirPlayVideo({ state: store(), secrets: { get: () => ({}), set: () => {} }, target: async () => null, wake: async () => 'awake', meta: async () => null, timeline: async () => {}, stopConversion: async () => {}, handles: new StreamHandles(), port: 1 });
  const st = (s as unknown as { d: AirPlayDeps }).d.state;
  s.keepTestedWay(BOX, 0, [
    { test: 'address', outcome: 'asked_nothing', asked: 0, sec: 1 },
    { test: 'name', outcome: 'played', asked: 1, sec: 1 },
    { test: 'queue', outcome: 'asked_nothing', asked: 0, sec: 1 },
  ]);
  assert.equal(st.get('airplay.ways'), null);
  s.keepTestedWay(BOX, 0, [
    { test: 'address', outcome: 'played', asked: 1, sec: 1 },
    { test: 'name', outcome: 'asked_nothing', asked: 0, sec: 1 },
    { test: 'queue', outcome: 'played', asked: 1, sec: 1 },
  ]);
  assert.deepEqual(st.get('airplay.ways'), { [BOX]: 'v2' }, 'by address first, as films go');
  assert.equal(st.get<Record<string, { skip?: string[] }>>('airplay.wayFrom')![BOX].skip, undefined);
});

test('a way a real film proved after the test is never overwritten by that test, and a real film clears what the test skipped', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  // A real film proved AirPlay 2 after the test began (written here as a film writes it).
  const at = Date.now();
  s.state.set('airplay.ways', { [BOX]: 'v2' });
  s.state.set('airplay.wayFrom', { [BOX]: { at, by: 'play' } });
  // The same test's result saved again (as when two tests of one box end close together) leaves the real film's way.
  const rec = s.state.get<Record<string, { at: number }>>('airplay.probes')![BOX];
  (s.v as unknown as { keepTestedWay: (box: string, since: number, results: unknown[]) => void }).keepTestedWay(BOX, rec.at, probeOf(s).results);
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'v2' });
  assert.equal(s.state.get<Record<string, { by: string }>>('airplay.wayFrom')![BOX].by, 'play');
  // A real film that works keeps its way and clears the test's skip list.
  s.box.script.takes = 'v2';
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const from = s.state.get<Record<string, { by: string; skip?: string[] }>>('airplay.wayFrom')![BOX];
  assert.equal(from.by, 'play');
  assert.equal(from.skip, undefined);
});

test('a test where no film of Core played changes no way', async () => {
  const s = await setup({ takes: 'v1' });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.ok(probeOf(s).results.every((x) => x.outcome !== 'played' || x.test === 'apple'));
  assert.equal(s.state.get('airplay.ways'), null);
  assert.equal(s.state.get('airplay.wayFrom'), null);
});

// --- airplay-known: a box whose way is known is tested by that way (and Apple's sample) only ----------------------

test('a box whose way a test proved is tested again by that way only, with Apple\'s sample; the ways known to fail are not tried, and the skip list stays', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'queue' });
  const played = s.box.played.length;
  const queued = s.box.queued.length;
  assert.equal(s.v.probe(BOX).ok, true);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const p = probeOf(s);
  // Apple's sample goes by the known way too: no /play at all.
  assert.deepEqual(p.results.map((x) => [x.test, x.outcome]), [['apple', 'played'], ['queue', 'played']]);
  assert.equal(s.box.played.length, played, 'no /play way: they are known to fail');
  assert.equal(s.box.queued.length, queued + 2);
  assert.ok(p.steps.some((l) => /^only the way that worked before, and Apple's sample: the play queue$/.test(l)), p.steps.join('\n'));
  assert.deepEqual(s.state.get<Record<string, { skip?: string[] }>>('airplay.wayFrom')![BOX].skip, ['v2'], 'what the full test saw fail is kept');
  assert.equal(s.v.view(BOX).probe?.known, true);
});

test('"Test every way again" runs the full test on a box whose way is known', async () => {
  const s = await setup({ takes: 'queue', infoStatus: 403, playsFor: 4 });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.equal(s.v.probe(BOX, { all: true }).ok, true);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  assert.deepEqual(probeOf(s).results.map((x) => x.test), ['apple', 'address', 'name', 'queue']);
  assert.equal(s.v.view(BOX).probe?.known, undefined);
});

test('a way proven by a film, AirPlay 1, is tested by that way: the test film by address sent the AirPlay 1 way', async () => {
  const s = await setup({ takes: 'v1' });
  s.state.set('airplay.ways', { [BOX]: 'v1' });
  s.state.set('airplay.wayFrom', { [BOX]: { at: Date.now() - 1000, by: 'play' } });
  s.v.probe(BOX);
  await until(() => s.v.view(BOX).phase === null, 15_000);
  const p = probeOf(s);
  assert.deepEqual(p.results.map((x) => [x.test, x.outcome]), [['apple', 'played'], ['address', 'played']]);
  assert.match(String(s.box.playHeads.at(-1)), /MediaControl\/1\.0/);
  assert.deepEqual(s.state.get('airplay.ways'), { [BOX]: 'v1' }, 'still AirPlay 1: what played is what films use');
});
