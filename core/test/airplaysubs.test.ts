// AirPlay with subtitles and a full mini player (airplay-subs): the Hebrew subtitles burned in by Plex's conversion,
// the subtitle and sound chosen from the mini player (Plex keeps the choice, the conversion is ended, and the film is
// sent again from where it is, through the same way: the same play), against the stand-in box on the loopback.
import './nodocker.ts';
import assert from 'node:assert/strict';
import type net from 'node:net';
import { after, test } from 'node:test';
import { AirPlayVideo, type AirPlayDeps } from '../src/tv/airplay/manager.ts';
import { chooseStream, hlsPath, StreamHandles, type PlexMeta } from '../src/tv/airplay/stream.ts';
import { StandInAirPlay, type AirPlayScript } from './airplaystandin.ts';

const LO = [127, 0, 0, 1].join('.');
const BOX = 'a1b2c3d4e5f6';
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

const streams = [
  { id: 1, streamType: 1, codec: 'hevc' },
  { id: 201, streamType: 2, codec: 'dca', languageCode: 'eng', displayTitle: 'English (DTS-HD MA 5.1)', selected: true },
  { id: 202, streamType: 2, codec: 'ac3', languageCode: 'heb', displayTitle: 'Hebrew (AC3 5.1)' },
  { id: 92, streamType: 3, codec: 'srt', languageCode: 'eng', key: '/library/streams/92', displayTitle: 'English (SRT External)' },
  { id: 91, streamType: 3, codec: 'srt', languageCode: 'heb', key: '/library/streams/91', displayTitle: 'Hebrew (SRT External)' },
  { id: 93, streamType: 3, codec: 'pgs', languageCode: 'heb', displayTitle: 'Hebrew (PGS)' },
];
const MKV: PlexMeta = { duration: 7_200_000, viewOffset: 0, Media: [{ container: 'mkv', videoCodec: 'hevc', audioCodec: 'dca', Part: [{ id: 501, key: '/library/parts/12/1700000000/file.mkv', container: 'mkv', Stream: streams }] }] };
/** A file the box plays as it is, but with a Hebrew subtitle file: by HLS, to burn it. */
const MP4_HE: PlexMeta = { duration: 7_200_000, viewOffset: 0, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ id: 502, key: '/library/parts/11/1700000000/file.mp4', container: 'mp4', Stream: [{ id: 1, streamType: 1, codec: 'h264' }, { id: 2, streamType: 2, codec: 'aac', languageCode: 'eng', selected: true }, { id: 95, streamType: 3, codec: 'srt', languageCode: 'heb', key: '/library/streams/95', displayTitle: 'Hebrew (SRT External)' }] }] }] };
/** Only an English subtitle and a Hebrew one drawn in pictures inside the file: no Hebrew text file, no subtitles. */
const MP4_NO_HE: PlexMeta = { duration: 7_200_000, viewOffset: 0, Media: [{ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', Part: [{ id: 503, key: '/library/parts/13/1700000000/file.mp4', container: 'mp4', Stream: [{ id: 2, streamType: 2, codec: 'aac', selected: true }, { id: 96, streamType: 3, codec: 'srt', languageCode: 'eng', key: '/library/streams/96' }, { id: 97, streamType: 3, codec: 'pgs', languageCode: 'heb' }] }] }] };

async function setup(meta: PlexMeta, script: Partial<AirPlayScript> = {}, refuse: (path: string) => boolean = () => false) {
  const box = new StandInAirPlay({ fetch: true, transient: true, takes: 'queue', infoStatus: 403, playsFor: 1e9, ...script });
  boxes.push(box);
  await box.start();
  const Fastify = (await import('fastify')).default;
  const http = await import('node:http');
  const { airplayRoutes } = await import('../src/routes/airplay.ts');
  const plex = http.createServer((_req, res) => void res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4', 'content-length': '4' }).end('MP4!'));
  await new Promise<void>((r) => plex.listen(0, LO, r));
  closers.push(() => new Promise((r) => plex.close(r)));
  const handles = new StreamHandles();
  const app = Fastify();
  await app.register(airplayRoutes, { video: {} as never, handles, boxes: () => [], item: async () => ({ error: 'x' }), plex: () => ({ base: `http://${LO}:${(plex.address() as net.AddressInfo).port}`, token: 'T', clientId: 'c' }) });
  await app.listen({ port: 0, host: LO });
  closers.push(() => app.close());
  const state = store();
  const asked: string[] = [];
  const kept: { part: number; s: Record<string, number> }[] = [];
  const conversionsStopped: string[] = [];
  const told: string[] = [];
  const toldAt: { state: string; timeMs: number }[] = [];
  let hold: Promise<void> | null = null;
  const deps: AirPlayDeps = {
    state,
    secrets: { get: () => ({}), set: () => {} },
    target: async () => ({ host: LO, port: box.port }),
    wake: async () => 'awake',
    meta: async () => meta,
    decide: async (path) => {
      asked.push(path);
      return refuse(path) ? { status: 200, general: { code: 2000, text: 'Neither direct play nor conversion is available' } } : { status: 200, general: { code: 1001, text: 'Conversion OK' } };
    },
    setStreams: async (part, s) => {
      if (hold) await hold;
      kept.push({ part, s: s as Record<string, number> });
    },
    timeline: async (_k, st, timeMs) => void (told.push(st), toldAt.push({ state: st, timeMs })),
    stopConversion: async (s) => void conversionsStopped.push(s),
    handles,
    port: (app.server.address() as net.AddressInfo).port,
  };
  const v = new AirPlayVideo(deps);
  v.playWays = ['queue'];
  Object.assign(v.limits, { stepMs: 1500, pollMs: 15, timelineMs: 0, loadMs: 3000, askMs: 2000 });
  v.startPair(BOX);
  await until(() => v.view(BOX).phase === null);
  return { box, v, state, asked, kept, conversionsStopped, told, toldAt, hold: (p: Promise<void> | null) => void (hold = p) };
}
const lastOf = (s: Awaited<ReturnType<typeof setup>>) => s.state.get<Record<string, { end: string; steps: string[] }>>('airplay.last')?.[BOX];
const q = (path: string) => new URLSearchParams(path.split('?')[1]);

test("Plex's HLS question burns a chosen subtitle in, and chooses a sound, when asked; else no subtitles", () => {
  const plain = q(hlsPath('1', 0, 's', 'appletv'));
  assert.equal(plain.get('subtitles'), 'none');
  assert.equal(plain.get('subtitleStreamID'), null);
  const burn = q(hlsPath('1', 0, 's', 'appletv', { subtitle: 91, audio: 202 }));
  assert.equal(burn.get('subtitles'), 'burn');
  assert.equal(burn.get('subtitleStreamID'), '91');
  assert.equal(burn.get('audioStreamID'), '202');
  // A file the box plays as it is goes by HLS when a subtitle is to be burned in.
  assert.equal(chooseStream(MP4_HE, '1', 0, 's')?.how, 'direct');
  assert.equal(chooseStream(MP4_HE, '1', 0, 's', { subtitle: 95 })?.how, 'hls');
});

test('a film with a Hebrew subtitle file plays by AirPlay with it burned in by Plex, the Hebrew kept in Plex first; a film the box plays as it is goes by HLS for it', async () => {
  const s = await setup(MP4_HE);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  assert.equal(q(s.asked[0]).get('subtitles'), 'burn');
  assert.equal(q(s.asked[0]).get('subtitleStreamID'), '95');
  assert.deepEqual(s.kept[0], { part: 502, s: { subtitleStreamID: 95 } });
  assert.match(s.box.queued[0].url, /\/video\/:\/transcode\/universal\/start\.m3u8$/);
  const now = s.v.nowList()[0];
  assert.deepEqual(now.subtitles!, [{ id: 95, label: 'Hebrew (SRT External)', selected: true }]);
  assert.ok(lastOf(s) === undefined);
  assert.ok(s.v.isRunning(BOX));
  const steps = (s.v as unknown as { running: Map<string, { steps: string[] }> }).running.get(BOX)!.steps;
  assert.ok(steps.some((l) => /^the Hebrew subtitles are burned in by Plex's conversion$/.test(l)), steps.join('\n'));
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test('with no Hebrew subtitle file, the film goes without subtitles (the file as it is when it can)', async () => {
  const s = await setup(MP4_NO_HE);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  assert.equal(s.asked.length, 0, 'no conversion asked: the file as it is');
  assert.match(s.box.queued[0].url, /file\.mp4$/);
  assert.equal(s.kept.length, 0);
  assert.deepEqual(s.v.nowList()[0].subtitles!.map((x) => [x.id, x.selected]), [[97, false], [96, false]]);
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test("the mini player offers every subtitle Plex has (and Off) and the film's sounds; a subtitle chosen there is kept in Plex, the conversion ended, and the film sent again from where it is: the same play", async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  const now = s.v.nowList()[0];
  assert.deepEqual(now.subtitles!.map((x) => [x.id, x.selected]), [[91, true], [93, false], [92, false]], 'Hebrew first, then Plex\'s order');
  assert.deepEqual(now.audio?.map((x) => [x.id, x.selected]), [[201, true], [202, false]]);
  // Somewhere in the film: the box said where.
  s.box.say({ type: 'playbackState', name: 'playing', params: { position: 600, duration: 7200 } });
  await until(() => (s.v.nowList()[0]?.positionSec ?? 0) >= 600);
  const r = await s.v.command(BOX, 'subtitle', 93, '27568');
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(s.kept.at(-1), { part: 501, s: { subtitleStreamID: 93 } });
  assert.deepEqual(s.conversionsStopped, [`cineharbor-airplay-${BOX}`]);
  assert.equal(s.box.queued.length, 2, 'sent again');
  const again = s.box.queued[1].item['Start-Position'] as { value: number; timescale: number };
  assert.ok(again.value / again.timescale >= 600, JSON.stringify(again));
  assert.equal(q(s.asked.at(-1)!).get('subtitleStreamID'), '93');
  // The same play: no end said, still followed, the new subtitle shown as on.
  await until(() => s.v.nowList().length > 0);
  assert.equal(lastOf(s), undefined);
  assert.equal(s.v.view(BOX).phase, 'playing');
  assert.deepEqual(s.v.nowList()[0].subtitles!.map((x) => [x.id, x.selected]), [[91, false], [93, true], [92, false]]);
  assert.ok(!s.told.includes('stopped'), 'Plex was not told it stopped');
  // Off: no subtitles burned in.
  assert.deepEqual(await s.v.command(BOX, 'subtitle', 0, '27568'), { ok: true });
  assert.equal(q(s.asked.at(-1)!).get('subtitles'), 'none');
  assert.deepEqual(s.kept.at(-1), { part: 501, s: { subtitleStreamID: 0 } });
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'stopped');
});

test('another sound from the mini player goes the same way, and a paused film comes back paused', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.say({ type: 'playbackState', name: 'paused', params: { position: 120, duration: 7200 } });
  await until(() => s.v.nowList()[0]?.state === 'paused');
  assert.deepEqual(await s.v.command(BOX, 'audio', 202, '27568'), { ok: true });
  assert.deepEqual(s.kept.at(-1), { part: 501, s: { audioStreamID: 202 } });
  assert.equal(q(s.asked.at(-1)!).get('audioStreamID'), '202');
  assert.equal(q(s.asked.at(-1)!).get('subtitleStreamID'), '91', 'the subtitle chosen stays');
  assert.equal(s.box.rates.at(-1), 'queue 0', 'paused again after it was sent');
  assert.deepEqual(await s.v.command(BOX, 'audio', 999, '27568'), { ok: false, error: 'bad_value' });
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test('a Stop during a change ends the change and the play as stopped; nothing is sent again; a second change meanwhile is told busy', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  let open!: () => void;
  s.hold(new Promise<void>((r) => (open = r)));
  const changing = s.v.command(BOX, 'subtitle', 92, '27568');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await s.v.command(BOX, 'audio', 202, '27568'), { ok: false, error: 'busy' });
  s.v.stopPlay(BOX);
  open();
  assert.deepEqual(await changing, { ok: false, error: 'not_playing' });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'stopped');
  assert.equal(s.box.queued.length, 1, 'never sent again');
});

test('an end on the box during a change ends the change: the play ends as the box said', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  let open!: () => void;
  s.hold(new Promise<void>((r) => (open = r)));
  const changing = s.v.command(BOX, 'subtitle', 92, '27568');
  await new Promise((r) => setTimeout(r, 50));
  s.box.say({ type: 'notification', name: 'itemPlayedToEnd' });
  await until(() => s.v.view(BOX).phase === null, 4000);
  open();
  assert.deepEqual(await changing, { ok: false, error: 'not_playing' });
  assert.equal(lastOf(s)?.end, 'ended');
  assert.equal(s.box.queued.length, 1);
});

test('a subtitle Plex cannot burn in changes nothing on the box, and Plex is given its choice back', async () => {
  const s = await setup(MKV, {}, (path) => q(path).get('subtitleStreamID') === '93');
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  assert.deepEqual(await s.v.command(BOX, 'subtitle', 93, '27568'), { ok: false, error: 'plex_cannot_prepare' });
  assert.equal(s.box.queued.length, 1, 'the film on the box was left alone');
  assert.deepEqual(s.conversionsStopped, []);
  await until(() => s.kept.length >= 3);
  assert.deepEqual(s.kept.at(-1), { part: 501, s: { subtitleStreamID: 91 } }, 'Plex has the Hebrew again');
  assert.deepEqual(s.v.nowList()[0].subtitles!.find((x) => x.selected)?.id, 91);
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

// --- the check of airplay-subs: after a change, and the skip list ------------------------------------------------

/** Somewhere in the film, the box said where (600 s). */
async function at600(s: Awaited<ReturnType<typeof setup>>) {
  s.box.say({ type: 'playbackState', name: 'playing', params: { position: 600, duration: 7200 } });
  await until(() => (s.v.nowList()[0]?.positionSec ?? 0) >= 600);
}

test('a box that does not take the film again after a change gets no other way: the play ends unanswered, Plex told "stopped" once at the place of the change (S1)', async () => {
  const s = await setup(MKV);
  s.v.playWays = ['queue', 'v2', 'v1'];
  s.v.limits.askMs = 300;
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  await at600(s);
  // From now on the box takes nothing queued: it neither fetches nor plays.
  s.box.script.takes = 'v2';
  assert.deepEqual(await s.v.command(BOX, 'subtitle', 92, '27568'), { ok: true });
  await until(() => s.v.view(BOX).phase === null, 6000);
  const last = lastOf(s)!;
  assert.equal(last.end, 'box_no_answer', last.steps.join('\n'));
  assert.ok(last.steps.includes('the box did not take the film again after the change'));
  assert.equal(s.box.played.length, 0, 'no /play way tried after the change');
  assert.equal(s.box.queued.length, 2);
  const stopped = s.toldAt.filter((t) => t.state === 'stopped');
  assert.equal(stopped.length, 1, 'told once');
  assert.ok(stopped[0].timeMs >= 600_000 && stopped[0].timeMs < 610_000, JSON.stringify(stopped));
});

test('a play stopped after a change, before the box is seen playing again, tells Plex "stopped" once, at the place of the change', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  await at600(s);
  s.box.script.playDelayMs = 60_000;
  assert.deepEqual(await s.v.command(BOX, 'subtitle', 92, '27568'), { ok: true });
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'stopped');
  const stopped = s.toldAt.filter((t) => t.state === 'stopped');
  assert.equal(stopped.length, 1);
  assert.ok(stopped[0].timeMs >= 600_000 && stopped[0].timeMs < 610_000, JSON.stringify(stopped));
});

test('after a change the box loading the film again is not taken for its end: the play goes on and is seen playing again (M11)', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  s.box.script.playDelayMs = 400;
  assert.deepEqual(await s.v.command(BOX, 'subtitle', 92, '27568'), { ok: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.v.view(BOX).phase, 'playing', 'still the same play while the box loads it again');
  assert.equal(lastOf(s), undefined);
  await until(() => s.v.nowList().length > 0);
  const steps = (s.v as unknown as { running: Map<string, { steps: string[] }> }).running.get(BOX)!.steps;
  assert.equal(steps.filter((l) => /^the box plays \(after/.test(l)).length, 2, 'seen playing again');
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});

test('a box that refuses the film sent again after a change ends the play unanswered, Plex told the place (M12)', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  await at600(s);
  const real = s.v.connect;
  s.v.connect = (async () => {
    throw new Error('the box went away');
  }) as typeof real;
  assert.deepEqual(await s.v.command(BOX, 'audio', 202, '27568'), { ok: false, error: 'box_no_answer' });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'box_no_answer');
  const stopped = s.toldAt.filter((t) => t.state === 'stopped');
  assert.equal(stopped.length, 1);
  assert.ok(stopped[0].timeMs >= 600_000 && stopped[0].timeMs < 610_000);
});

test('a Stop that lands just as the film is sent again: the new film is stopped on the box, the change says not playing, the play ends stopped (M6)', async () => {
  const s = await setup(MKV);
  s.v.play(BOX, '27568', 'start');
  await until(() => s.v.nowList().length > 0);
  const real = s.v.connect;
  s.v.connect = (async (o: Parameters<typeof real>[0]) => {
    const session = await real(o);
    // The owner's Stop, right as the box took the film again.
    s.v.stopPlay(BOX);
    return session;
  }) as typeof real;
  const stopsBefore = s.box.stops;
  assert.deepEqual(await s.v.command(BOX, 'subtitle', 92, '27568'), { ok: false, error: 'not_playing' });
  await until(() => s.v.view(BOX).phase === null);
  assert.equal(lastOf(s)?.end, 'stopped');
  assert.equal(s.box.queued.length, 2);
  assert.ok(s.box.stops > stopsBefore, 'the film sent again was stopped on the box');
  await until(() => s.box.open === 0, 3000);
});

test('a jump before the box said a place counts from where the film was sent to start, not from 0 (M8)', async () => {
  const s = await setup(MKV, { playDelayMs: 60_000 });
  (s.v as unknown as { d: AirPlayDeps }).d.meta = async () => ({ ...MKV, viewOffset: 600_000 });
  s.v.play(BOX, '27568', 'kept');
  await until(() => s.box.queued.length === 1);
  await until(() => s.v.view(BOX).phase === 'playing');
  assert.deepEqual(await s.v.command(BOX, 'skip', 30, '27568'), { ok: true });
  // A queued film jumps by the queue's own seek (airplay-seek), to the place counted from where it was sent to start.
  assert.deepEqual(s.box.seeks.map((x) => x.sec), [630]);
  assert.ok(!s.box.paths.some((x) => x.includes('scrub')), 'no /scrub: the queue way does not take it');
  s.v.stopPlay(BOX);
  await until(() => s.v.view(BOX).phase === null);
});
