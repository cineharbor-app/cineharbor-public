// Plex converting what plays: what Core reads of a conversion from Plex's sessions, when the mini player is told
// that the Mac barely keeps up, and the report's lines. Plex is a stand-in; the answers and titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-converting-'));
const { conversionOf, conversionLines, plexReasons, SlowConversions } = await import('../src/tv/converting.ts');
const { nowPlaying, conversionsSettled, forgetConversions } = await import('../src/tv/remote.ts');

/** A conversion as Plex lists it: beside `Media`, and with figures that may come as text. */
const HEAVY = { key: '/transcode/sessions/made-up-1', throttled: '0', complete: false, progress: '1.3', speed: '1.0', videoDecision: 'transcode', audioDecision: 'transcode', sourceVideoCodec: 'av1', sourceAudioCodec: 'truehd', videoCodec: 'h264', audioCodec: 'aac', transcodeHwRequested: '1', transcodeHwFullPipeline: '0' };
/** What Plex lists for a TV that CineHarbor follows: the entry of Core's own progress reports, which carries no conversion. */
const relayEntry = (player: string, key = '55') => ({ ratingKey: key, viewOffset: 95_000, duration: 7_200_000, Player: { machineIdentifier: `cineharbor-tv-${player}`, state: 'playing' }, Media: [{ videoResolution: '4k', Part: [{ id: 1 }] }] });
const tvEntry = (player: string, tc: unknown, key = '55') => ({ ratingKey: key, viewOffset: 95_000, duration: 7_200_000, Player: { machineIdentifier: player, state: 'playing' }, Media: [{ videoResolution: '4k', Part: [{ id: 1, decision: 'transcode' }] }], ...(tc ? { TranscodeSession: tc } : {}) });
const sessions = (...list: unknown[]) => ({ MediaContainer: { Metadata: list } });

test("a conversion is read from the session's own entry, beside Media, with its figures as numbers also when Plex sends them as text", () => {
  const c = conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null);
  assert.deepEqual(c, { video: 'transcode', audio: 'transcode', speed: 1, throttled: false, hwRequested: true, hwFull: false, sourceVideo: 'av1', sourceAudio: 'truehd', videoCodec: 'h264', audioCodec: 'aac', reason: null, complete: false, subtitles: null, convertedTo: null });
  // The same from real numbers and booleans.
  assert.deepEqual(conversionOf(sessions(tvEntry('P1', { ...HEAVY, throttled: false, speed: 1, transcodeHwRequested: true, transcodeHwFullPipeline: false })), 'P1', null), c);
});

test("the entry Core's own progress reports make carries no conversion: the TV's own entry beside it is the one read", () => {
  // This is what the report of Nov 15 showed: "decision=?" and no conversion while one ran.
  const both = sessions(relayEntry('P1'), tvEntry('P1', HEAVY));
  assert.equal(conversionOf(both, 'P1', null)?.video, 'transcode');
  assert.equal(conversionOf(sessions(tvEntry('P1', HEAVY), relayEntry('P1')), 'P1', null)?.video, 'transcode');
  // Another TV's conversion is never taken for this one.
  assert.equal(conversionOf(sessions(relayEntry('P1'), tvEntry('P2', HEAVY, '77')), 'P1', []), null);
});

test("only Core's own entry is listed: Plex's list of running conversions tells, when one conversion runs and one player plays; otherwise nothing is said", () => {
  const only = sessions(relayEntry('P1'));
  assert.equal(conversionOf(only, 'P1', [HEAVY])?.speed, 1);
  // Nothing converts: nothing to say. The list was not read: nothing known.
  assert.equal(conversionOf(only, 'P1', []), null);
  assert.equal(conversionOf(only, 'P1', null), null);
  // Two conversions, or two players: whose it is cannot be told.
  assert.equal(conversionOf(only, 'P1', [HEAVY, { ...HEAVY, key: '/transcode/sessions/made-up-2' }]), null);
  assert.equal(conversionOf(sessions(relayEntry('P1'), relayEntry('P2', '77')), 'P1', [HEAVY]), null);
  // A sessions answer that failed or is not in the form expected.
  for (const bad of [null, undefined, {}, { MediaContainer: {} }, 'x']) assert.equal(conversionOf(bad, 'P1', [HEAVY]), null);
});

test('"barely keeping up" is said only after two slow reads in a row at least 20 seconds apart, and ends with the first read that is not slow', () => {
  const slow = new SlowConversions();
  const c = conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null);
  const t0 = 1_000_000;
  // One slow read at the start of a film says nothing.
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 5_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 20_000), { video: true, slow: true });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 25_000), { video: true, slow: true });
  // Fast enough, or held back by Plex because it is far ahead: not slow, and the count starts over.
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...c!, speed: 2.4 }, t0 + 30_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 35_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...c!, throttled: true, speed: 0.4 }, t0 + 60_000), { video: true, slow: false });
  // A speed Plex did not say is no reading.
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...c!, speed: null }, t0 + 90_000), { video: true, slow: false });
  // Another title on the same TV starts its own count.
  slow.step('P1', '55', 'playing', c, t0 + 100_000);
  assert.deepEqual(slow.step('P1', '56', 'playing', c, t0 + 130_000), { video: true, slow: false });
  // A paused film is not "barely keeping up".
  assert.deepEqual(slow.step('P1', '56', 'paused', c, t0 + 160_000), { video: true, slow: false });
});

test('only the sound is converted: the status says so, as "the video is not converted, the sound is", and never as slow; nothing converted or nothing known: nothing to say', () => {
  const slow = new SlowConversions();
  const c = conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!;
  const soundOnly = { video: false, sound: true, slow: false };
  // The video copied or played as it is, the sound converted.
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...c, video: 'copy' }, 0), soundOnly);
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...c, video: 'directplay', audio: 'transcode' }, 30_000), soundOnly);
  // However slow Plex says it is, for however long, and with subtitles burned in or not: never slow, never `burn`.
  for (const t of [60_000, 90_000, 120_000]) assert.deepEqual(slow.step('P1', '55', 'playing', { ...c, video: 'copy', speed: 0.5, subtitles: 'burn' }, t), soundOnly);
  // Video and sound both converted: the shape of a video conversion, as it was.
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 150_000), { video: true, slow: false });
  // Nothing is converted (both copied or played as they are), or nothing is known.
  assert.equal(slow.step('P1', '55', 'playing', { ...c, video: 'copy', audio: 'copy' }, 180_000), null);
  assert.equal(slow.step('P1', '55', 'playing', { ...c, video: 'directplay', audio: 'directplay' }, 180_000), null);
  assert.equal(slow.step('P1', '55', 'playing', { ...c, video: null, audio: null }, 180_000), null);
  assert.equal(slow.step('P1', '55', 'playing', null, 210_000), null);
});

test('slow reads of a sound-only conversion do not count towards "barely keeping up" of a video conversion that follows', () => {
  const slow = new SlowConversions();
  const c = conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!;
  slow.step('P1', '55', 'playing', { ...c, video: 'copy' }, 0);
  slow.step('P1', '55', 'playing', { ...c, video: 'copy' }, 30_000);
  // The first slow read of the video conversion is a first read.
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 60_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 80_000), { video: true, slow: true });
});

/** Plex with one player that is not an LG TV, playing film 55. */
function fakePlex(o: { sessions: () => unknown; running?: () => unknown }) {
  const asked: string[] = [];
  return {
    asked,
    players: async () => [{ id: 'P1', name: 'Bedroom box', product: 'Plex HTPC' }],
    raw: async (p: string) => {
      asked.push(p);
      if (p === '/status/sessions') return o.sessions();
      if (p === '/transcode/sessions') return o.running ? o.running() : { MediaContainer: {} };
      if (p === '/library/metadata/55') return { MediaContainer: { Metadata: [{ ratingKey: '55', type: 'movie', title: 'The Copper Kettle', duration: 7_200_000 }] } };
      return { MediaContainer: {} };
    },
  };
}
const memState = () => {
  const m = new Map<string, unknown>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
};

test("the player's status answer carries `converting`: the video is converted and not yet slow at the first read; null when the sessions read failed", async () => {
  const plex = fakePlex({ sessions: () => sessions(relayEntry('P1'), tvEntry('P1', HEAVY)) });
  const [item] = await nowPlaying(plex as never, memState() as never);
  assert.deepEqual(item.converting, { video: true, slow: false });
  assert.ok(!plex.asked.includes('/transcode/sessions'), "the session's own entry said it: Plex's list is not asked");

  // Sound only: said as such.
  const sound = fakePlex({ sessions: () => sessions(tvEntry('P1', { ...HEAVY, videoDecision: 'copy' })) });
  assert.deepEqual((await nowPlaying(sound as never, memState() as never))[0].converting, { video: false, sound: true, slow: false });
  // Nothing converted, and a sessions read that failed: null.
  const none = fakePlex({ sessions: () => sessions(tvEntry('P1', null)) });
  assert.equal((await nowPlaying(none as never, memState() as never))[0].converting, null);
  const failed = fakePlex({ sessions: () => Promise.reject(new Error('made-up failure')) });
  assert.deepEqual((await nowPlaying(failed as never, memState() as never)).map((x) => x.converting), []);

  // Only Core's own entry: Plex's list of conversions tells. It is never waited for: the first answer says nothing
  // yet and starts one read; the next answers say it from memory, without asking again.
  forgetConversions();
  const listed = fakePlex({ sessions: () => sessions(relayEntry('P1')), running: () => ({ MediaContainer: { TranscodeSession: [{ ...HEAVY, context: 'streaming', duration: 7_200_000 }] } }) });
  assert.equal((await nowPlaying(listed as never, memState() as never))[0].converting, null);
  await conversionsSettled();
  assert.deepEqual((await nowPlaying(listed as never, memState() as never))[0].converting, { video: true, slow: false });
  await nowPlaying(listed as never, memState() as never);
  await conversionsSettled();
  assert.equal(listed.asked.filter((p) => p === '/transcode/sessions').length, 1);
});

test("the report's lines for a session: video and sound copied or converted and from what to what, the speed, held back or not, the hardware, Plex's reason; never a title", () => {
  const c = conversionOf(sessions(tvEntry('P1', { ...HEAVY, transcodeReason: 'video codec not supported by the player' })), 'P1', null);
  assert.deepEqual(conversionLines(c), ['video: converted (from av1 to h264)', 'sound: converted (from truehd to aac)', 'speed: 1 · throttled: no · hardware: asked yes / used for the whole conversion no', "Plex's reason: video codec not supported by the player"]);
  assert.deepEqual(conversionLines({ ...c!, video: 'copy', audio: 'copy', speed: null, throttled: null, hwRequested: null, hwFull: null, reason: null }), ['video: copied', 'sound: copied', 'speed: not said · throttled: not said · hardware: asked not said / used for the whole conversion not said']);
  assert.deepEqual(conversionLines(null), ['conversion: none that Plex lists for this session']);
});

test("Plex's own reasons from its log: what follows the title, never the title", () => {
  const log = [
    'Nov 15, 2026 15:50:01.100 [0x1] DEBUG - [Req#1a/Transcode] MDE: The Copper Kettle: Direct Play is disabled',
    'Nov 15, 2026 15:50:01.200 [0x1] DEBUG - [Req#1a/Transcode] MDE: The Copper Kettle: no direct play video profile exists for http/mkv/av1',
    'Nov 15, 2026 15:50:01.300 [0x1] DEBUG - [Req#1a/Transcode] MDE: Cannot direct stream video stream due to profile or setting limitations',
    'Nov 15, 2026 15:50:01.400 [0x1] DEBUG - [Req#1a/Transcode] MDE: The Copper Kettle: selected media 0 / part 0 / stream 2',
    'Nov 15, 2026 15:50:02.000 [0x1] DEBUG - Completed: [made-up] 200 GET /status/sessions',
    'Nov 15, 2026 15:50:03.300 [0x1] DEBUG - [Req#1b/Transcode] MDE: Cannot direct stream video stream due to profile or setting limitations',
  ];
  const reasons = plexReasons(log);
  // A line with no ": " cannot be told from a title: it is dropped, not printed whole.
  assert.deepEqual(reasons, ['Direct Play is disabled', 'no direct play video profile exists for http/mkv/av1']);
  assert.deepEqual(plexReasons(['Nov 15 [0x1] DEBUG - MDE: The Copper Kettle cannot direct play']), []);
  assert.ok(!reasons.join(' ').includes('Copper'));
  assert.deepEqual(plexReasons([]), []);
});

test("Plex's list of conversions is taken for the player only when its one conversion can be the one that plays: not ended, made for playing, as long as the title", () => {
  const only = sessions(relayEntry('P1'));
  const LENGTH = 7_200_000;
  assert.equal(conversionOf(only, 'P1', [{ ...HEAVY, context: 'streaming', duration: LENGTH }], LENGTH)?.video, 'transcode');
  // Plex does not say what for, or how long: the counts alone decide, as before.
  assert.equal(conversionOf(only, 'P1', [HEAVY], LENGTH)?.video, 'transcode');
  assert.equal(conversionOf(only, 'P1', [{ ...HEAVY, duration: LENGTH }], null)?.video, 'transcode');
  // A film played as it is, while Plex's one conversion is a download made for a phone, one that has ended, or another title's.
  assert.equal(conversionOf(only, 'P1', [{ ...HEAVY, context: 'static', duration: LENGTH }], LENGTH), null);
  assert.equal(conversionOf(only, 'P1', [{ ...HEAVY, context: 'streaming', complete: true, duration: LENGTH }], LENGTH), null);
  assert.equal(conversionOf(only, 'P1', [{ ...HEAVY, context: 'streaming', complete: '1', duration: LENGTH }], LENGTH), null);
  assert.equal(conversionOf(only, 'P1', [{ ...HEAVY, context: 'streaming', duration: 2_640_000 }], LENGTH), null);
});

test('a conversion that has ended, and a film that is loading, are not "barely keeping up"; slow reads more than 90 seconds apart are not in a row', () => {
  const slow = new SlowConversions();
  const c = conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!;
  const t0 = 5_000_000;
  // Ended: its speed stands at its last figure.
  slow.step('P1', '55', 'playing', { ...c, complete: true }, t0);
  assert.equal(slow.step('P1', '55', 'playing', { ...c, complete: true }, t0 + 30_000), null);
  // Loading (after a jump): not a slow read, and the count starts over.
  slow.step('P1', '55', 'playing', c, t0 + 40_000);
  assert.deepEqual(slow.step('P1', '55', 'buffering', c, t0 + 65_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 70_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 95_000), { video: true, slow: true });
  // The page was closed for an hour: the first read after it is one slow read, not the second of two.
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 95_000 + 3_600_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 95_000 + 3_600_000 + 80_000), { video: true, slow: true });
  // Reads a minute apart are still in a row.
  assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + 95_000 + 3_600_000 + 140_000), { video: true, slow: true });
});

test("the player's status answer never waits for Plex's list of conversions, asks for it once at a time, and a list that fails says nothing and is nobody's unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const seen = (err: unknown) => void unhandled.push(err);
  process.on('unhandledRejection', seen);
  try {
    forgetConversions();
    // A list that never answers: the answer comes at once, and three readers start one read.
    let open = (_v: unknown) => {};
    const hung = fakePlex({ sessions: () => sessions(relayEntry('P1')), running: () => new Promise((r) => (open = r)) });
    const t0 = Date.now();
    const answers = await Promise.all([nowPlaying(hung as never, memState() as never), nowPlaying(hung as never, memState() as never), nowPlaying(hung as never, memState() as never)]);
    assert.ok(Date.now() - t0 < 1500, `the answers took ${Date.now() - t0} ms`);
    assert.deepEqual(answers.map((a) => a[0].converting), [null, null, null]);
    assert.equal(hung.asked.filter((p) => p === '/transcode/sessions').length, 1);
    open({ MediaContainer: { TranscodeSession: [HEAVY] } });
    await conversionsSettled();
    assert.deepEqual((await nowPlaying(hung as never, memState() as never))[0].converting, { video: true, slow: false });

    // The list fails at the next read: what was known is forgotten (a failed answer tells nothing), the status
    // answer still comes, and nothing is thrown into it or left unhandled.
    forgetConversions();
    let fails = false;
    const flaky = fakePlex({ sessions: () => sessions(relayEntry('P1')), running: () => (fails ? Promise.reject(new Error('made-up failure')) : { MediaContainer: { TranscodeSession: [HEAVY] } }) });
    await nowPlaying(flaky as never, memState() as never);
    await conversionsSettled();
    assert.deepEqual((await nowPlaying(flaky as never, memState() as never))[0].converting, { video: true, slow: false });
    fails = true;
    const realNow = Date.now;
    Date.now = () => realNow() + 11_000;
    try {
      const [first] = await nowPlaying(flaky as never, memState() as never);
      assert.ok(first, 'the status answer came');
      await conversionsSettled();
      assert.equal((await nowPlaying(flaky as never, memState() as never))[0].converting, null);
    } finally {
      Date.now = realNow;
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', seen);
    forgetConversions();
  }
});

test("a reason Plex gives in its answer is printed with what can name a person or a folder masked, and cut at 200 characters", () => {
  const home = ['', 'Users', 'somebody', 'Films', 'x.mkv'].join('/');
  const c = conversionOf(sessions(tvEntry('P1', { ...HEAVY, transcodeReason: `cannot read ${home} ${'z'.repeat(400)}` })), 'P1', null)!;
  assert.ok(c.reason!.length <= 200);
  assert.ok(!c.reason!.includes('somebody') && c.reason!.includes('[user]'), c.reason!);
});

test('a speed of 0 is a speed Plex did not say (the report of Nov 15 evening printed "speed: 0" for a running conversion): never a figure, in the report "not said"', () => {
  for (const zero of [0, '0', '0.0', 0.0]) {
    const c = conversionOf(sessions(tvEntry('P1', { ...HEAVY, speed: zero })), 'P1', null)!;
    assert.equal(c.speed, null, `speed ${JSON.stringify(zero)}`);
    assert.ok(conversionLines(c)[2].startsWith('speed: not said'), conversionLines(c)[2]);
  }
  // A field that is missing was never read as 0.
  const { speed: _none, ...silent } = HEAVY;
  assert.equal(conversionOf(sessions(tvEntry('P1', silent)), 'P1', null)!.speed, null);
});

test('how far the conversion has got is read in either form Plex gives it: the last second it holds, or its progress in percent of the length', () => {
  const LENGTH = 7_200_000;
  // The last second converted (seconds, also as text).
  assert.equal(conversionOf(sessions(tvEntry('P1', { ...HEAVY, maxOffsetAvailable: '118.5' })), 'P1', null)!.convertedTo, 118_500);
  assert.equal(conversionOf(sessions(tvEntry('P1', { ...HEAVY, maxOffsetAvailable: 118.5, progress: 50 })), 'P1', null)!.convertedTo, 118_500);
  // Only the progress: of the conversion's own length, else of the title's.
  assert.equal(conversionOf(sessions(tvEntry('P1', { ...HEAVY, progress: '1.5', duration: LENGTH })), 'P1', null)!.convertedTo, 108_000);
  assert.equal(conversionOf(sessions(tvEntry('P1', { ...HEAVY, progress: '1.5' })), 'P1', null, LENGTH)!.convertedTo, 108_000);
  // Neither, or no length to take the percent of: not known.
  assert.equal(conversionOf(sessions(tvEntry('P1', { ...HEAVY, progress: '1.5' })), 'P1', null)!.convertedTo, null);
  const { progress: _p, ...bare } = HEAVY;
  assert.equal(conversionOf(sessions(tvEntry('P1', bare)), 'P1', null, LENGTH)!.convertedTo, null);
});

test('with no speed said, "barely keeping up" is told from how far ahead of the play position the conversion is: under 30 seconds and not growing, over two reads at least 20 seconds apart, and not held back by Plex', () => {
  const slow = new SlowConversions();
  const base = { ...conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!, speed: null };
  const at = (convertedTo: number | null, extra: object = {}) => ({ ...base, convertedTo, ...extra });
  const t0 = 9_000_000;
  // 12 s ahead, then 10 s ahead 20 s later: barely keeping up.
  assert.deepEqual(slow.step('P1', '55', 'playing', at(112_000), t0, 100_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', at(120_000), t0 + 10_000, 110_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', at(130_000), t0 + 20_000, 120_000), { video: true, slow: true });
  // The lead grows (still under 30 s): the Mac is catching up, and the count starts over from here.
  assert.deepEqual(slow.step('P1', '55', 'playing', at(155_000), t0 + 30_000, 130_000), { video: true, slow: false });
  // Far ahead: not slow.
  assert.deepEqual(slow.step('P1', '55', 'playing', at(400_000), t0 + 55_000, 155_000), { video: true, slow: false });
  // Close again for 20 s, but Plex holds the conversion back (it is far enough ahead by its own count): not slow.
  slow.step('P1', '55', 'playing', at(170_000, { throttled: true }), t0 + 60_000, 160_000);
  assert.deepEqual(slow.step('P1', '55', 'playing', at(190_000, { throttled: true }), t0 + 85_000, 185_000), { video: true, slow: false });
  // A conversion far behind the position (figures that do not fit each other, right after a jump): no reading.
  slow.step('P1', '55', 'playing', at(100_000), t0 + 100_000, 200_000);
  assert.deepEqual(slow.step('P1', '55', 'playing', at(100_000), t0 + 125_000, 225_000), { video: true, slow: false });
});

test('neither a speed nor how far the conversion has got can be read: "barely keeping up" is never guessed', () => {
  const slow = new SlowConversions();
  const c = { ...conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!, speed: null, convertedTo: null };
  const t0 = 11_000_000;
  for (let i = 0; i < 6; i++) assert.deepEqual(slow.step('P1', '55', 'playing', c, t0 + i * 20_000, 100_000 + i * 20_000), { video: true, slow: false });
  // How far it got is known, but not where the film is.
  for (let i = 0; i < 3; i++) assert.deepEqual(slow.step('P1', '55', 'playing', { ...c, convertedTo: 105_000 }, t0 + 200_000 + i * 20_000), { video: true, slow: false });
});

test('a speed Plex does say decides alone: a fast conversion that is only a little ahead (the start of a film) is not slow', () => {
  const slow = new SlowConversions();
  const c = { ...conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!, speed: 3.5, convertedTo: 110_000 };
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 0, 100_000), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...c, convertedTo: 135_000 }, 25_000, 125_000), { video: true, slow: false });
});

test('subtitles that Plex burns into the picture are said with the conversion, in the session entry or in the list of conversions, and in the report', () => {
  const slow = new SlowConversions();
  const c = conversionOf(sessions(tvEntry('P1', { ...HEAVY, subtitleDecision: 'burn' })), 'P1', null)!;
  assert.equal(c.subtitles, 'burn');
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 0), { video: true, slow: false, burn: true });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 20_000), { video: true, slow: true, burn: true });
  assert.ok(conversionLines(c).includes('subtitles: burned into the picture'), conversionLines(c).join('\n'));
  // How far the conversion got, and how far ahead of the film that is, when the session says where the film is.
  const far = conversionOf(sessions(tvEntry('P1', { ...HEAVY, maxOffsetAvailable: 107 })), 'P1', null)!;
  assert.ok(conversionLines(far, 95_000).includes('converted up to: 107 s · 12 s ahead of the play position'), conversionLines(far, 95_000).join('\n'));
  assert.ok(conversionLines(far).includes('converted up to: 107 s'));
  // Subtitles sent beside the picture, or none: nothing said.
  const beside = conversionOf(sessions(tvEntry('P1', { ...HEAVY, subtitleDecision: 'copy' })), 'P1', null)!;
  assert.deepEqual(slow.step('P2', '55', 'playing', beside, 0), { video: true, slow: false });
  assert.ok(!conversionLines(beside).some((l) => /burned/.test(l)));
});

test("the player's status answer says a conversion that barely keeps up from its lead when Plex says a speed of 0, with the burned subtitles", async () => {
  // What the report of Nov 15 evening showed: speed 0, not held back, subtitles burned in.
  let converted = 100;
  const plex = fakePlex({ sessions: () => sessions(tvEntry('P1', { ...HEAVY, speed: 0, subtitleDecision: 'burn', maxOffsetAvailable: converted })) });
  const state = memState();
  const realNow = Date.now;
  try {
    assert.deepEqual((await nowPlaying(plex as never, state as never))[0].converting, { video: true, slow: false, burn: true });
    // 25 s later the conversion is no further ahead of the film (the session's place is 95 s, as before).
    Date.now = () => realNow() + 25_000;
    converted = 101;
    assert.deepEqual((await nowPlaying(plex as never, state as never))[0].converting, { video: true, slow: true, burn: true });
  } finally {
    Date.now = realNow;
  }
});

test('the worst case is seen: a conversion at the play position, or up to 15 seconds behind it, counts as no lead at all; more than 15 seconds behind is not a reading', () => {
  const base = { ...conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!, speed: null };
  const t0 = 13_000_000;
  // Right at the position, then 10 s behind it: barely keeping up.
  const at = new SlowConversions();
  assert.deepEqual(at.step('P1', '55', 'playing', { ...base, convertedTo: 100_000 }, t0, 100_000), { video: true, slow: false });
  assert.deepEqual(at.step('P1', '55', 'playing', { ...base, convertedTo: 115_000 }, t0 + 25_000, 125_000), { video: true, slow: true });
  // Exactly 15 s behind still counts.
  const edge = new SlowConversions();
  edge.step('P1', '55', 'playing', { ...base, convertedTo: 85_000 }, t0, 100_000);
  assert.deepEqual(edge.step('P1', '55', 'playing', { ...base, convertedTo: 110_000 }, t0 + 25_000, 125_000), { video: true, slow: true });
  // 16 s behind: the figures do not fit each other.
  const far = new SlowConversions();
  far.step('P1', '55', 'playing', { ...base, convertedTo: 84_000 }, t0, 100_000);
  assert.deepEqual(far.step('P1', '55', 'playing', { ...base, convertedTo: 109_000 }, t0 + 25_000, 125_000), { video: true, slow: false });
});

test('a conversion that stays 30 seconds or more ahead of the film is not "barely keeping up", however steady that lead is; just under 30 seconds is', () => {
  const base = { ...conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!, speed: null };
  const t0 = 15_000_000;
  for (const [lead, slowAfter] of [[29_000, true], [30_000, false], [60_000, false], [300_000, false]] as const) {
    const slow = new SlowConversions();
    slow.step('P1', '55', 'playing', { ...base, convertedTo: 100_000 + lead }, t0, 100_000);
    slow.step('P1', '55', 'playing', { ...base, convertedTo: 125_000 + lead }, t0 + 25_000, 125_000);
    assert.deepEqual(slow.step('P1', '55', 'playing', { ...base, convertedTo: 150_000 + lead }, t0 + 50_000, 150_000), { video: true, slow: slowAfter }, `a steady lead of ${lead / 1000} s`);
  }
});

test('in the last minute of a title nothing is "barely keeping up": the conversion has reached the end and its lead can only shrink', () => {
  const LENGTH = 7_200_000;
  const base = { ...conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!, speed: null };
  const t0 = 17_000_000;
  // The conversion ended at the title's end (Plex did not say "complete"); the film is 50 s, then 25 s from it.
  const slow = new SlowConversions();
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...base, convertedTo: LENGTH }, t0, LENGTH - 50_000, LENGTH), { video: true, slow: false });
  assert.deepEqual(slow.step('P1', '55', 'playing', { ...base, convertedTo: LENGTH }, t0 + 25_000, LENGTH - 25_000, LENGTH), { video: true, slow: false });
  // The same with a speed Plex says: its last figure stands.
  const bySpeed = new SlowConversions();
  bySpeed.step('P1', '55', 'playing', { ...base, speed: 1 }, t0, LENGTH - 50_000, LENGTH);
  assert.deepEqual(bySpeed.step('P1', '55', 'playing', { ...base, speed: 1 }, t0 + 25_000, LENGTH - 25_000, LENGTH), { video: true, slow: false });
  // Just before the last minute it is still said.
  const before = new SlowConversions();
  before.step('P1', '55', 'playing', { ...base, speed: 1 }, t0, LENGTH - 120_000, LENGTH);
  assert.deepEqual(before.step('P1', '55', 'playing', { ...base, speed: 1 }, t0 + 25_000, LENGTH - 95_000, LENGTH), { video: true, slow: true });
});

test('the report never prints a negative lead: a conversion behind the play position is said to be behind it', () => {
  const c = conversionOf(sessions(tvEntry('P1', { ...HEAVY, maxOffsetAvailable: 100 })), 'P1', null)!;
  assert.ok(conversionLines(c, 190_000).includes('converted up to: 100 s · behind the play position by 90 s'), conversionLines(c, 190_000).join('\n'));
  assert.ok(conversionLines(c, 100_000).includes('converted up to: 100 s · 0 s ahead of the play position'));
  assert.ok(!conversionLines(c, 190_000).join(' ').includes('-'));
});

// The second check of the round: the line must not speak of a conversion that is not the TV's.
const FOLLOWED_LENGTH = 7_200_000;
/** What `nowPlaying` does for one read of a TV that Core follows, playing at `position` (ms), with Plex's list as given. */
const followedRead = (slow: InstanceType<typeof SlowConversions>, list: unknown[], position: number, now: number) =>
  slow.step('P1', '55', 'playing', conversionOf(sessions({ ...relayEntry('P1'), viewOffset: position }), 'P1', list, FOLLOWED_LENGTH), now, position, FOLLOWED_LENGTH);

test("a conversion another device left in Plex's list, standing far behind a film that plays as it is, gives no line; neither does a leftover of the sound only, nor one that does not say how far it got", () => {
  const slow = new SlowConversions();
  // The film is at 3000 s; the leftover stands at 700 s, held back.
  const left = { videoDecision: 'transcode', audioDecision: 'copy', sourceVideoCodec: 'av1', context: 'streaming', duration: FOLLOWED_LENGTH, maxOffsetAvailable: 700, throttled: '1' };
  for (const t of [0, 30_000, 60_000]) assert.equal(followedRead(slow, [left], 3_000_000 + t, 1e12 + t), null);
  const sound = { videoDecision: 'copy', audioDecision: 'transcode', context: 'streaming', duration: FOLLOWED_LENGTH, maxOffsetAvailable: 700 };
  assert.equal(followedRead(slow, [sound], 3_000_000, 1e12), null);
  // No figure of how far it got: it cannot be told whose it is.
  assert.equal(followedRead(slow, [{ ...left, maxOffsetAvailable: undefined }], 3_000_000, 1e12), null);
  assert.equal(followedRead(slow, [{ ...sound, maxOffsetAvailable: undefined }], 3_000_000, 1e12), null);
  // And such reads never count towards "barely keeping up".
  const crawling = { ...left, throttled: '0', speed: '0.5' };
  for (const t of [0, 30_000, 60_000]) assert.equal(followedRead(slow, [crawling], 3_000_000 + t, 1e12 + t), null);
});

test("a TV that Core follows, whose film Plex converts 87 seconds ahead of it, gets its line from Plex's list, with and without burned-in subtitles; so does a sound-only conversion that is its own", () => {
  const slow = new SlowConversions();
  // The owner's case of Nov 15: av1 to hevc, speed 2.3, 87 s ahead of the film.
  const mine = (position: number, more: Record<string, unknown> = {}) => [{ videoDecision: 'transcode', audioDecision: 'copy', sourceVideoCodec: 'av1', videoCodec: 'hevc', speed: '2.3', context: 'streaming', duration: FOLLOWED_LENGTH, maxOffsetAvailable: (position + 87_000) / 1000, ...more }];
  assert.deepEqual(followedRead(slow, mine(600_000, { subtitleDecision: 'burn' }), 600_000, 1e12), { video: true, slow: false, burn: true });
  assert.deepEqual(followedRead(slow, mine(630_000), 630_000, 1e12 + 30_000), { video: true, slow: false });
  // A little behind the position (the two figures are read at slightly different moments) still counts.
  assert.deepEqual(followedRead(slow, mine(660_000 - 87_000 - 10_000), 660_000, 1e12 + 60_000), { video: true, slow: false });
  assert.deepEqual(followedRead(slow, mine(690_000, { videoDecision: 'copy', audioDecision: 'transcode' }), 690_000, 1e12 + 90_000), { video: false, sound: true, slow: false });
});

test("a conversion Plex says has ended gives no line, on a TV's own entry too", () => {
  const slow = new SlowConversions();
  const own = (tc: unknown) => conversionOf(sessions(tvEntry('P1', tc)), 'P1', null);
  assert.deepEqual(slow.step('P1', '55', 'playing', own(HEAVY), 0), { video: true, slow: false });
  assert.equal(slow.step('P1', '55', 'playing', own({ ...HEAVY, complete: true }), 30_000), null);
  assert.equal(slow.step('P1', '55', 'playing', own({ ...HEAVY, complete: '1', videoDecision: 'copy' }), 60_000), null);
});

test('a read whose conversion says a sound decision and no video decision at all is not known: the line stays as the read before had it, and the slow count is not started over', () => {
  const slow = new SlowConversions();
  const c = conversionOf(sessions(tvEntry('P1', HEAVY)), 'P1', null)!;
  const odd = { ...c, video: null };
  slow.step('P1', '55', 'playing', c, 0);
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 20_000), { video: true, slow: true });
  // No flapping: slow, (no video decision), slow.
  assert.deepEqual(slow.step('P1', '55', 'playing', odd, 30_000), { video: true, slow: true });
  assert.deepEqual(slow.step('P1', '55', 'playing', c, 40_000), { video: true, slow: true });
  // It is never said as "only the sound", and with nothing before it (or another title before it) it says nothing.
  assert.equal(slow.step('P2', '55', 'playing', odd, 0), null);
  assert.equal(slow.step('P1', '56', 'playing', odd, 50_000), null);
  // After a read that says nothing is converted, it stays nothing.
  assert.equal(slow.step('P1', '55', 'playing', null, 60_000), null);
  assert.equal(slow.step('P1', '55', 'playing', odd, 70_000), null);
});

test('the report says for a playing session whether its subtitles went to the player as text, were burned into the picture, or are off — and "not known" when Plex does not tell', async () => {
  const { subtitleWay } = await import('../src/tv/converting.ts');
  const heb = { streamType: 3, languageCode: 'heb', selected: true };
  const own = (Stream: Record<string, unknown>[] = [heb]) => ({ Player: { machineIdentifier: 'den-tv' }, Media: [{ Part: [{ Stream }] }] });
  const conv = (subtitles: string | null) => ({ video: 'transcode', audio: 'transcode', subtitles }) as never;
  // Plex's conversion says what it does with them.
  assert.equal(subtitleWay(own(), conv('burn'), []), 'subtitles: burned into the picture by Plex’s conversion');
  assert.equal(subtitleWay(own(), conv('copy'), []), 'subtitles: as text (Plex’s conversion carries them: copy)');
  // The stream's own decision, when the conversion does not say.
  assert.equal(subtitleWay(own([{ ...heb, decision: 'burn' }]), null, []), 'subtitles: burned into the picture by Plex’s conversion');
  // No conversion at all: the player draws them itself.
  assert.equal(subtitleWay(own(), null, []), 'subtitles: as text (nothing is converted: the player draws them)');
  // Converted, with the subtitles not part of it: the player fetches them as text.
  assert.equal(subtitleWay(own(), conv(null), []), 'subtitles: as text (not part of Plex’s conversion: the player fetches them)');
  // None chosen.
  assert.equal(subtitleWay(own([{ streamType: 2, selected: true }]), null, []), 'subtitles: none');
  // Core's own entry for a followed TV, no conversion found: only a list that was read and is empty tells.
  const core = { ...own(), Player: { machineIdentifier: 'cineharbor-tv-den-tv' } };
  assert.equal(subtitleWay(core, null, []), 'subtitles: as text (nothing is converted: the player draws them)');
  assert.equal(subtitleWay(core, null, null), 'subtitles: not known (Plex’s list of conversions was not read)');
  assert.equal(subtitleWay(core, null, [{}]), 'subtitles: not known (a conversion runs that cannot be tied to this player)');
  // Plex lists no streams for the session.
  assert.equal(subtitleWay({ Player: { machineIdentifier: 'den-tv' }, Media: [{ Part: [{}] }] }, null, []), 'subtitles: not known (Plex lists no streams for this session)');
});

test("a conversion the Mac's video chip does from end to end is light: said so to the player, and slow reads still count (1 December 2026)", () => {
  const slow = new SlowConversions();
  // The report of 1 December: 4K hevc to hevc, the sound from TrueHD, subtitles burned in, hardware for the whole
  // conversion, held back by Plex because it was far ahead.
  const hw = conversionOf(sessions(tvEntry('P1', { ...HEAVY, transcodeHwFullPipeline: '1', subtitleDecision: 'burn', throttled: '1' })), 'P1', null)!;
  assert.deepEqual(slow.step('P1', '55', 'playing', hw, 0), { video: true, slow: false, burn: true, light: true });
  // Even the chip can fall behind: then the stronger sentences are said all the same.
  const behind = { ...hw, throttled: false, speed: 0.8 };
  slow.step('P2', '55', 'playing', behind, 0);
  assert.deepEqual(slow.step('P2', '55', 'playing', behind, 20_000), { video: true, slow: true, burn: true, light: true });
  // Software for any part (or not said): not light.
  assert.deepEqual(slow.step('P3', '55', 'playing', conversionOf(sessions(tvEntry('P3', HEAVY)), 'P3', null), 0), { video: true, slow: false });
});
