// The self-test of the ways to watch: one run on one screen, every way on it, each step checked from the device's own
// state and from Plex's sessions; saved before anything is sent, one at a time, never while somebody watches, a restart
// in the middle said as not known with Plex's watched state put back. Fake devices and a fake Plex; made-up keys only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { END_AFTER, ROUND_EVERY } from '../src/system/viewing.ts';
import { SELFTEST_LIMITS, SelfTest, selfTestReport, shortId, wayWorked, type PlexMark, type Read, type Screen, type SelfTestDeps, type SessionLine, type WayDriver, type ScreenBefore, type ScreenSaved } from '../src/tv/selftest.ts';

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 8000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const KEY = '4242';
/** Each fake device's store's saved job, as the run saved it (read when the play is sent). */
const stateOf = new Map<FakeDevice, unknown>();
/** A fake device: its film moves 100 seconds for each real second while it plays. */
class FakeDevice {
  state: Read['state'] = 'none';
  base = 0;
  t = Date.now();
  sent: string[] = [];
  muted = false;
  /** What each finish was given (the screen as it was saved). */
  finished: (ScreenSaved | null)[] = [];
  /** The mute requests it got (true: off, false: on). */
  mutes: boolean[] = [];
  /** Whether the start's signal was aborted when the late play would have gone out. */
  abortedAt: boolean | null = null;
  unmutes = 0;
  /** The TV as it shows now (read by `look`), and how many times it was put back. */
  screen: { power: 'on' | 'screen_off'; app: string | null } = { power: 'on', app: 'cdp-30' };
  /** The job as it was saved when the play was sent (what a restart right then would find). */
  jobAtStart: unknown = null;
  constructor(
    public o: { pauses?: boolean; seeks?: boolean; startOk?: boolean; before?: ScreenBefore; slowStart?: number; subtitles?: 'on' | 'off' | 'no_file'; mute?: boolean; hang?: boolean; thenWatch?: SessionLine[]; lateStart?: number; honorsAbort?: boolean; wasMuted?: boolean; muteLost?: boolean; muteRead?: 'lost'; saved?: ScreenSaved | null; unmuteRefused?: number; finishRefused?: number; lookLost?: boolean; unmuteDelay?: number; readFails?: number; resumeStill?: number; silentAfterResume?: boolean; stopRefusedOnce?: boolean; plexEveryMs?: number } = {},
  ) {}
  /** After Play it says "playing" but its place stays until then (a buffer filled first). */
  holdUntil = 0;
  /** When each start and stop was sent (the settle between two ways on one device). */
  startsAt: number[] = [];
  stopsAt: number[] = [];
  silent = false;
  pos(at = Date.now()) {
    return this.state === 'playing' ? this.base + (Math.max(0, at - Math.max(this.t, this.holdUntil)) / 1000) * 100 : this.base;
  }
  set(state: Read['state'], base = this.pos()) {
    this.base = base;
    this.t = Date.now();
    this.state = state;
  }
}
function driverOf(dev: FakeDevice, plex: FakePlex, id: string): WayDriver {
  return {
    prepare: async () => ({ before: dev.o.before ?? 'was_on', saved: dev.o.saved === undefined ? { tv: { id: id, power: dev.o.before === 'woken' ? 'screen_off' : 'on', app: 'com.webos.app.hdmi2' } } : dev.o.saved }),
    start: async (k, signal) => {
      dev.jobAtStart = structuredClone(stateOf.get(dev) ?? null);
      dev.sent.push('start');
      dev.startsAt.push(Date.now());
      if (dev.o.startOk === false) return false;
      // A start that is late: past the run's limit the film still reaches the TV (a request already on its way), unless
      // the play heeds the abort.
      if (dev.o.lateStart) {
        setTimeout(() => {
          dev.abortedAt = signal.aborted;
          if (dev.o.honorsAbort && signal.aborted) return;
          dev.set('playing', plex.marks.get(k)!.viewOffsetMs / 1000);
          plex.playing.set(id, k);
        }, dev.o.lateStart);
        return new Promise<boolean>(() => {});
      }
      if (dev.o.slowStart) await new Promise((r) => setTimeout(r, dev.o.slowStart));
      dev.set('playing', plex.marks.get(k)!.viewOffsetMs / 1000);
      plex.playing.set(id, k);
      return true;
    },
    read: async () => {
      if (dev.o.hang) return new Promise<Read | null>(() => {});
      if (dev.silent) return null;
      // Plex's sessions as the source: a place Plex heard only every `plexEveryMs` (the Apple TV's Plex reports so).
      if (dev.o.plexEveryMs) {
        const at = Math.floor(Date.now() / dev.o.plexEveryMs) * dev.o.plexEveryMs;
        return { state: dev.state, positionSec: dev.state === 'none' ? null : dev.pos(Math.max(at, dev.t)), at: Date.now(), source: 'plex' };
      }
      return { state: dev.state, positionSec: dev.state === 'none' ? null : dev.pos(), at: Date.now(), source: 'device' };
    },
    pause: async () => (dev.sent.push('pause'), dev.o.pauses !== false && dev.set('paused'), true),
    resume: async () => {
      dev.sent.push('resume');
      dev.set('playing');
      if (dev.o.resumeStill) dev.holdUntil = Date.now() + dev.o.resumeStill;
      if (dev.o.silentAfterResume) dev.silent = true;
      return true;
    },
    ...(dev.o.seeks === false ? {} : { seek: async (to: number) => (dev.sent.push('seek'), dev.set(dev.state, to), true) }),
    stop: async () => {
      dev.sent.push('stop');
      dev.stopsAt.push(Date.now());
      if (dev.o.stopRefusedOnce) {
        dev.o.stopRefusedOnce = false;
        return false;
      }
      // Plex keeps the last place heard (Core's timeline, or the TV's app), far from the end: not watched.
      plex.marks.get(KEY)!.viewOffsetMs = Math.round(dev.pos() * 1000);
      dev.set('idle');
      plex.playing.delete(id);
      if (dev.o.thenWatch) plex.others = dev.o.thenWatch;
      return true;
    },
    // Its sound: read (an answer that can be lost), and set; a lost answer to the mute still mutes it.
    ...(dev.o.mute === false
      ? {}
      : {
          sound: [
            {
              part: 'tv' as const,
              read: async () => {
                if (dev.o.readFails) {
                  dev.o.readFails--;
                  return null;
                }
                return dev.o.muteRead === 'lost' ? new Promise<boolean | null>(() => {}) : dev.muted;
              },
              set: async (m: boolean) => {
                dev.mutes.push(m);
                dev.muted = m;
                if (!m && dev.o.unmuteDelay) await new Promise((r) => setTimeout(r, dev.o.unmuteDelay));
                if (!m && dev.o.unmuteRefused) {
                  dev.o.unmuteRefused--;
                  dev.muted = true;
                  return false;
                }
                if (!m) dev.unmutes++;
                return m && dev.o.muteLost ? new Promise<boolean>(() => {}) : true;
              },
            },
          ],
        }),
    ...(dev.o.subtitles ? { subtitles: async () => dev.o.subtitles! } : {}),
    // Its own Plex session (by the TV's player), or a client of CineHarbor's own for it (as Cast and AirPlay report).
    mine: (s) => s.playerId === id || s.playerId === `cineharbor-${id}`,
    look: async () => (dev.o.lookLost ? null : { ...dev.screen }),
    finish: async (saved: ScreenSaved | null) => {
      dev.finished.push(saved);
      if (dev.o.finishRefused) {
        dev.o.finishRefused--;
        return false;
      }
      return saved ? true : null;
    },
  };
}
class FakePlex {
  marks = new Map<string, PlexMark>([[KEY, { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 }]]);
  playing = new Map<string, string>();
  devices = new Map<string, FakeDevice>();
  others: SessionLine[] = [];
  calls: string[] = [];
  silent = false;
  /** Plex does not answer its next this many questions about the film (a blink). */
  blink = 0;
  api(): SelfTestDeps['plex'] {
    return {
      mark: async (k) => (this.silent || (this.blink > 0 && this.blink-- > 0) ? null : structuredClone(this.marks.get(k) ?? null)),
      sessions: async () => (this.silent ? null : [...this.others, ...[...this.playing].map(([id, k]) => ({ ratingKey: k, playerId: id, session: `test-${id}`, state: 'playing', viewOffsetMs: Math.round(this.devices.get(id)!.pos() * 1000) }))]),
      setOffset: async (k, ms) => (this.calls.push(`offset ${Math.round(ms / 1000)}`), (this.marks.get(k)!.viewOffsetMs = ms), true),
      unwatched: async (k) => (this.calls.push('unwatched'), Object.assign(this.marks.get(k)!, { viewOffsetMs: 0, viewCount: 0 }), true),
      films: async () => [{ key: KEY, title: 'A Made-up Short Film', minutes: 30, fresh: true }],
    };
  }
}

function setup(devs: Record<string, FakeDevice>, o: { watching?: boolean; screenNow?: SelfTestDeps['screenNow']; turnOff?: SelfTestDeps['turnOff'] } = {}) {
  const state = store();
  const plex = new FakePlex();
  for (const [id, d] of Object.entries(devs)) plex.devices.set(id, d);
  const screen: Screen = {
    id: 'lg-tv1',
    kind: 'lg_tv',
    name: 'Den TV',
    ways: [
      { device: 'lg-tv1', kind: 'lg_tv' as const, way: 'lg_plex' as const, name: 'Den TV' },
      ...Object.keys(devs)
        .filter((k) => k !== 'lg-tv1')
        .map((k) => ({ device: k, kind: 'cast_tv' as const, way: 'cast' as const, name: 'Streamer' })),
    ].filter((t) => devs[t.device]),
  };
  const lines: string[] = [];
  for (const d of Object.values(devs)) stateOf.set(d, null);
  const watchJob = state.set;
  state.set = (k: string, v: unknown) => {
    if (k === 'selftest.job') for (const d of Object.values(devs)) stateOf.set(d, v);
    watchJob(k, v);
  };
  const t = new SelfTest({ state, screens: () => [screen], driver: (x) => driverOf(devs[x.device], plex, x.device), plex: plex.api(), watching: () => !!o.watching, ...(o.screenNow ? { screenNow: o.screenNow } : {}), ...(o.turnOff ? { turnOff: o.turnOff } : {}), log: (l) => lines.push(l) });
  Object.assign(t.limits, { baseGapMs: 20, baseWaitMs: 1500, baseWaitEveryMs: 20, advanceMs: 60, pollMs: 5, controlMs: 1500, plexMs: 1500, stopMs: 1500, startMs: 2000, atvStartMs: 2000, wayMs: 5000, atvWayMs: 5000, prepareMs: 500, restoreMs: 500, lateMs: 300, lateEveryMs: 20, soundReadMs: 200, soundSetMs: 200, backEveryMs: 30, moveMs: 1500, plexMoveMs: 1500, resumeMs: 1500, seekMs: 1500, clearMs: 300, clearEveryMs: 20, settleMs: 20 });
  return { t, state, plex, screen, lines };
}

test('one tap tests every way on the chosen TV: each step checked from the device and from Plex, saved first, and Plex\'s watched state put back', async () => {
  const lg = new FakeDevice({ before: 'woken' });
  const cast = new FakeDevice({ subtitles: 'on' });
  const s = setup({ 'lg-tv1': lg, 'cast-c0ffee012345': cast });
  const r = await s.t.start('lg-tv1');
  assert.equal(r.ok, true);
  assert.ok(s.state.get('selftest.job'), 'saved before anything is sent (rule 1)');
  assert.deepEqual(await s.t.start('lg-tv1'), { ok: false, error: 'busy' }, 'one run at a time');
  await until(() => !s.t.isRunning());
  const last = s.t.last()!;
  assert.equal(last.end, 'done');
  assert.equal(last.results.length, 2);
  for (const w of last.results) assert.ok(wayWorked(w), JSON.stringify(w.steps));
  const steps = Object.fromEntries(last.results[1].steps.map((x) => [x.step, x.verdict]));
  for (const k of ['start', 'sound', 'plays', 'plex_sees', 'pause', 'resume', 'seek', 'subtitles', 'stop', 'plex_kept', 'not_watched', 'restore']) assert.equal(steps[k], 'ok', k);
  assert.deepEqual(lg.sent, ['start', 'pause', 'resume', 'seek', 'stop']);
  assert.equal(lg.muted, false, 'the sound put back');
  assert.deepEqual(lg.finished, [{ tv: { id: 'lg-tv1', power: 'screen_off', app: 'com.webos.app.hdmi2' } }], 'the TV it woke is put back as it was saved');
  assert.equal(s.state.get('selftest.job'), null);
  // The test started far from the end (a fifth in), and Plex has the title back as it was: no place, unwatched.
  assert.ok(s.plex.calls.includes('offset 360'), s.plex.calls.join(','));
  assert.deepEqual(s.plex.marks.get(KEY), { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 });
  assert.equal(last.plexBack, 'put_back');
  const rep = selfTestReport(s.t);
  assert.match(rep, new RegExp(`LG TV ${shortId('lg-tv1')} · Plex on the LG \\(Watch on TV\\): works`));
  assert.match(rep, /Google Cast device [0-9a-f]{6} · Google Cast: works — screen ok \(was on\); start ok \(device said playing; the device said playing\)/);
  assert.ok(!/Den TV|Streamer|Made-up|c0ffee|tv1|4242/.test(rep), 'no name, title, key or address in the report');
});

test('a device that does not pause is said so, and its play is still stopped and everything put back', async () => {
  const lg = new FakeDevice({ pauses: false });
  const s = setup({ 'lg-tv1': lg });
  assert.equal((await s.t.start('lg-tv1')).ok, true);
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.equal(wayWorked(w), false);
  assert.deepEqual(w.steps.find((x) => x.step === 'pause'), { step: 'pause', verdict: 'failed', why: 'not_paused', said: 'playing' });
  assert.ok(lg.sent.includes('stop'));
  assert.equal(lg.muted, false);
  assert.equal(s.t.last()!.plexBack, 'put_back');
});

test('a way with no jump says "not offered" for it, and a title with no Hebrew file says not known for the subtitles, and still works', async () => {
  const lg = new FakeDevice({ seeks: false, subtitles: 'no_file', mute: false });
  const s = setup({ 'lg-tv1': lg });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.equal(w.steps.find((x) => x.step === 'seek')?.verdict, 'not_offered');
  assert.equal(w.steps.find((x) => x.step === 'sound')?.verdict, 'not_offered');
  assert.deepEqual(w.steps.find((x) => x.step === 'subtitles'), { step: 'subtitles', verdict: 'not_known', why: 'no_hebrew_file' });
  assert.ok(wayWorked(w));
});

test('never while somebody watches: with viewing mode on, or Plex listing another title for the whole wait, nothing is played and the run says so; and it ends when somebody starts watching between ways', async () => {
  const aDev = new FakeDevice();
  const a = setup({ 'lg-tv1': aDev }, { watching: true });
  assert.equal((await a.t.start('lg-tv1')).ok, true, 'answered at once; the wait is in the background');
  await until(() => !a.t.isRunning());
  assert.equal(a.t.last()!.end, 'someone_watching');
  assert.deepEqual(aDev.sent, [], 'nothing sent');
  const bDev = new FakeDevice();
  const b = setup({ 'lg-tv1': bDev });
  b.plex.others = [{ ratingKey: '777', playerId: 'phone', state: 'playing' }];
  assert.equal((await b.t.start('lg-tv1')).ok, true);
  await until(() => !b.t.isRunning());
  assert.equal(b.t.last()!.end, 'someone_watching');
  assert.deepEqual(bDev.sent, [], 'nothing sent');
  assert.equal(b.state.get('selftest.job'), null, 'the run ended, nothing left saved');
  // Somebody begins watching after the first way: the second is not played.
  const lg = new FakeDevice({ thenWatch: [{ ratingKey: '777', playerId: 'phone' }] });
  const cast = new FakeDevice();
  const c = setup({ 'lg-tv1': lg, 'cast-c0ffee012345': cast });
  await c.t.start('lg-tv1');
  await until(() => !c.t.isRunning());
  assert.equal(c.t.last()!.end, 'someone_watching');
  assert.deepEqual(cast.sent, []);
  assert.deepEqual(c.t.last()!.results[1].steps, [{ step: 'start', verdict: 'not_known', why: 'someone_watching' }]);
});

test('somebody watching the very film the test would play, when the run starts, is never played over', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg });
  // Not the test's own play: nothing of this run has played yet (viewing mode off, or not in use).
  s.plex.others = [{ ratingKey: KEY, playerId: 'phone', state: 'playing' }];
  assert.equal((await s.t.start('lg-tv1')).ok, true);
  await until(() => !s.t.isRunning());
  assert.equal(s.t.last()!.end, 'someone_watching');
  assert.deepEqual(lg.sent, [], 'nothing sent');
});

test('a play stopped a moment ago is waited for as long as viewing mode itself takes to end, so it is not called somebody watching', () => {
  // Viewing mode ends END_AFTER after its last playing reading, read every ROUND_EVERY: the wait covers both.
  assert.ok(SELFTEST_LIMITS.clearMs >= END_AFTER + ROUND_EVERY, `clearMs ${SELFTEST_LIMITS.clearMs}`);
});

test('a TV that is off and that this way cannot wake is never played to', async () => {
  const lg = new FakeDevice({ before: 'off_cannot_wake' });
  const s = setup({ 'lg-tv1': lg });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  assert.deepEqual(lg.sent, []);
  assert.deepEqual(s.t.last()!.results[0].steps, [{ step: 'screen', verdict: 'failed', why: 'off_cannot_wake' }]);
});

test('a refused start is said, and the stop still goes out', async () => {
  const lg = new FakeDevice({ startOk: false });
  const s = setup({ 'lg-tv1': lg });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.deepEqual(w.steps.find((x) => x.step === 'start'), { step: 'start', verdict: 'failed', why: 'refused' });
  assert.ok(lg.sent.includes('stop'));
});

test('a device that stops answering cannot hold the run: every wait has its limit, and the way ends within its own', async () => {
  const lg = new FakeDevice({ hang: true });
  const s = setup({ 'lg-tv1': lg });
  Object.assign(s.t.limits, { wayMs: 1500, startMs: 600 });
  const t0 = Date.now();
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning(), 20_000);
  assert.ok(Date.now() - t0 < 15_000, String(Date.now() - t0));
  const w = s.t.last()!.results[0];
  // It never said anything after the start: not known (never "does not work"), and the way is not known.
  assert.deepEqual(w.steps.find((x) => x.step === 'start'), { step: 'start', verdict: 'not_known', why: 'no_answer' });
  assert.ok(lg.sent.includes('stop'), 'the play is stopped all the same');
});

test('the owner\'s Stop ends the run: the way that plays is stopped and put back, the next is not tried', async () => {
  const lg = new FakeDevice();
  const cast = new FakeDevice();
  const s = setup({ 'lg-tv1': lg, 'cast-c0ffee012345': cast });
  await s.t.start('lg-tv1');
  await until(() => lg.sent.includes('pause'));
  assert.deepEqual(s.t.cancel(), { ok: true });
  await until(() => !s.t.isRunning());
  assert.equal(s.t.last()!.end, 'cancelled');
  assert.ok(lg.sent.includes('stop'));
  assert.equal(lg.muted, false);
  assert.deepEqual(cast.sent, []);
  assert.equal(s.t.last()!.plexBack, 'put_back');
});

test('a run cut by a restart is never carried on: what was not finished is "not known", and Plex\'s watched state is put back from the saved one', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  // As a run left it: the title's place moved by the test, the job saved with the state before.
  s.plex.marks.set(KEY, { viewOffsetMs: 400_000, viewCount: 0, durationMs: 1_800_000 });
  s.state.set('selftest.job', { since: Date.now() - 30_000, screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 }, targets: s.screen.ways, at: 0, results: [] });
  await s.t.recover();
  const last = s.t.last()!;
  assert.equal(last.end, 'not_known');
  assert.deepEqual(last.results[0].steps, [{ step: 'start', verdict: 'not_known', why: 'restarted' }]);
  assert.equal(s.plex.marks.get(KEY)!.viewOffsetMs, 0);
  assert.equal(last.plexBack, 'put_back');
  assert.equal(s.state.get('selftest.job'), null);
});

test('a watched film is never used for the test (it could not be put back without counting a view more); one started and unwatched gets its own place back, and Plex is never told "watched"', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  s.plex.marks.set(KEY, { viewOffsetMs: 900_000, viewCount: 2, durationMs: 1_800_000 });
  assert.deepEqual(await s.t.start('lg-tv1'), { ok: false, error: 'title_watched' });
  assert.equal(s.state.get('selftest.job'), null);
  assert.equal(s.t.isRunning(), false);
  const hidden: string[] = [];
  const b = setup({ 'lg-tv1': new FakeDevice() });
  (b.t as unknown as { d: { hide: (k: string) => void } }).d.hide = (k) => hidden.push(k);
  b.plex.marks.set(KEY, { viewOffsetMs: 900_000, viewCount: 0, durationMs: 1_800_000 });
  await b.t.start('lg-tv1');
  await until(() => !b.t.isRunning());
  assert.deepEqual(b.plex.marks.get(KEY), { viewOffsetMs: 900_000, viewCount: 0, durationMs: 1_800_000 });
  assert.equal(b.t.last()!.plexBack, 'put_back');
  assert.ok(!b.plex.calls.includes('watched'));
  assert.deepEqual(hidden, [], 'a film the owner had started stays in Recently watched');
});

test('a start that comes late is told to give up; a film that still reaches the TV after the way is stopped, and said so', async () => {
  // The film reaches the TV after the start's limit (a request already on its way): watched for and stopped.
  const lg = new FakeDevice({ lateStart: 700 });
  const s = setup({ 'lg-tv1': lg });
  Object.assign(s.t.limits, { startMs: 300, lateMs: 3000, lateEveryMs: 20 });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  assert.equal(lg.abortedAt, true, 'the start was told to give up when its limit passed');
  const w = s.t.last()!.results[0];
  assert.deepEqual(w.steps.find((x) => x.step === 'late'), { step: 'late', verdict: 'failed', why: 'late_start_stopped' });
  assert.equal(lg.state, 'idle');
  assert.ok(s.lines.some((l) => /a late start was stopped/.test(l)), s.lines.join('\n'));
  assert.equal(s.plex.playing.size, 0);
  // A play that heeds the abort sends nothing: nothing late shows up.
  const lg2 = new FakeDevice({ lateStart: 400, honorsAbort: true });
  const b = setup({ 'lg-tv1': lg2 });
  Object.assign(b.t.limits, { startMs: 200, lateMs: 800, lateEveryMs: 20 });
  await b.t.start('lg-tv1');
  await until(() => !b.t.isRunning());
  assert.deepEqual(b.t.last()!.results[0].steps.find((x) => x.step === 'late'), { step: 'late', verdict: 'ok', why: 'nothing_late' });
  assert.equal(lg2.abortedAt, true);
  assert.notEqual(lg2.state, 'playing');
});

test('whether the sound was off is read and saved before the mute goes out, and the entry is gone once the sound is back', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg });
  const seen: { muted: unknown; mutesSent: number }[] = [];
  const set = s.state.set;
  s.state.set = (k: string, v: unknown) => {
    if (k === 'selftest.job' && v) seen.push({ muted: structuredClone((v as { muted?: unknown }).muted ?? null), mutesSent: lg.mutes.length });
    set(k, v);
  };
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  const first = seen.find((x) => x.muted && Object.keys(x.muted as object).length);
  assert.deepEqual(first, { muted: { 'lg-tv1|lg_plex|tv': { was: false } }, mutesSent: 0 }, 'saved before the mute was sent');
  assert.ok(seen.some((x) => x.muted && Object.keys(x.muted as object).length === 0), 'removed once the sound is back');
  assert.deepEqual(lg.mutes, [true, false]);
});

test('viewing mode and Recently watched leave the test film out while a run is saved', async () => {
  const { readViewing } = await import('../src/system/viewing.ts');
  const { logPlaying } = await import('../src/plex/history.ts');
  const s = setup({ 'lg-tv1': new FakeDevice() });
  const sessions = { MediaContainer: { Metadata: [{ type: 'movie', ratingKey: KEY, viewOffset: 1000, Player: { machineIdentifier: 'tv', state: 'playing' } }] } };
  const plex = { raw: async () => sessions };
  const read = () => readViewing({ get: s.state.get, plex: plex as never, relays: () => [{ playerId: 'tv', paused: false, ratingKey: KEY, time: 1000 }], frozen: {}, now: Date.now() });
  assert.equal((await read()).seen, 'playing', 'without a run it is somebody watching');
  s.state.set('selftest.job', { since: Date.now(), ratingKey: KEY, targets: [] });
  assert.equal((await read()).seen, 'nobody');
  assert.equal(await logPlaying(plex as never, s.state as never), 0);
  assert.equal(s.state.get('watch.log'), null);
});

test('the test title is the owner\'s choice, kept; a bad key is refused', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  assert.equal(s.t.chosenTitle(), null);
  assert.deepEqual(await s.t.chooseTitle(KEY), { ok: true });
  assert.equal(s.t.chosenTitle(), KEY);
  assert.deepEqual(await s.t.chooseTitle('../x'), { ok: false, error: 'bad_item' });
});

test('State now: the run, the last run in fixed words, and a saved run nobody follows marked', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const s = setup({ 'lg-tv1': new FakeDevice() });
  const base = { now: Date.now(), get: s.state.get, holds: [], engines: { phase: 'running' } } as never as Parameters<typeof stateNow>[0];
  assert.equal(stateNow({ ...base, selftest: s.t.summary() }).find((l) => l.machine === 'Self-test of the ways to watch'), undefined, 'no line before the first run');
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  const line = stateNow({ ...base, now: Date.now(), selftest: s.t.summary() }).find((l) => l.machine === 'Self-test of the ways to watch')!;
  assert.match(line.state, /^idle \(only on the owner's tap\) · the last run: done, 1 of 1 way\(s\) work, 0 min ago$/);
  assert.deepEqual(line.broken, []);
  // In Core's first moments, before it looked at a saved run, the run is not one left behind.
  const fresh = setup({ 'lg-tv1': new FakeDevice() });
  fresh.state.set('selftest.job', { since: Date.now(), phase: 'running', screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: null, targets: fresh.screen.ways, at: 0, results: [] });
  assert.deepEqual(stateNow({ ...base, get: fresh.state.get, selftest: fresh.t.summary() }).find((l) => l.machine === 'Self-test of the ways to watch')!.broken, [], 'no false alarm while starting');
  // After that look, a saved run nobody follows is marked.
  s.state.set('selftest.job', { since: Date.now(), phase: 'running', screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: null, targets: s.screen.ways, at: 0, results: [] });
  const stray = stateNow({ ...base, selftest: { ...s.t.summary(), starting: false } }).find((l) => l.machine === 'Self-test of the ways to watch')!;
  assert.match(stray.broken![0], /not following/);
});

test('the routes answer at once: the screens with their ways, the films to choose from, a start refused with its reason, a second start told busy', async () => {
  const Fastify = (await import('fastify')).default;
  const { selfTestRoutes } = await import('../src/routes/selftest.ts');
  const s = setup({ 'lg-tv1': new FakeDevice() });
  const app = Fastify();
  await app.register(selfTestRoutes, { test: s.t, screens: () => [s.screen], films: async () => [{ key: KEY, title: 'A Made-up Short Film', minutes: 30, fresh: true }] });
  await app.inject({ method: 'GET', url: '/api/selftest' });
  await new Promise((r) => setTimeout(r, 20));
  const g = (await app.inject({ method: 'GET', url: '/api/selftest' })).json();
  assert.deepEqual(g.screens[0].ways.map((w: { way: string }) => w.way), ['lg_plex']);
  assert.deepEqual(g.title, { key: KEY, title: 'A Made-up Short Film', minutes: 30, fresh: true });
  assert.equal(g.chosen, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/selftest/start', payload: { screen: 'nope' } })).json().error, 'no_screen');
  assert.equal((await app.inject({ method: 'POST', url: '/api/selftest/title', payload: { key: 'x' } })).statusCode, 400);
  const a = await app.inject({ method: 'POST', url: '/api/selftest/start', payload: { screen: 'lg-tv1' } });
  assert.equal(a.json().ok, true);
  assert.equal((await app.inject({ method: 'POST', url: '/api/selftest/start', payload: { screen: 'lg-tv1' } })).statusCode, 409);
  await until(() => !s.t.isRunning());
  await app.close();
});

test('a film the run found untouched is hidden from Recently watched at the end of the run', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  const hidden: string[] = [];
  (s.t as unknown as { d: { hide: (k: string) => void } }).d.hide = (k) => hidden.push(k);
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  assert.deepEqual(hidden, [KEY]);
});


// --- the check of 0b410281 ---------------------------------------------------------------------------------------
test('a mute whose answer is lost is taken as "maybe muted": the sound is put back on at the end', async () => {
  const lg = new FakeDevice({ muteLost: true });
  const s = setup({ 'lg-tv1': lg });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  const w = s.t.last()!.results[0];
  assert.deepEqual(w.steps.find((x) => x.step === 'sound'), { step: 'sound', verdict: 'failed', why: 'not_muted' });
  assert.deepEqual(lg.mutes, [true, false], 'put back on although the mute was never answered');
  assert.equal(lg.muted, false);
});

test('a sound whose state before could not be read is put back on at the end (unknown is "maybe muted")', async () => {
  const lg = new FakeDevice({ muteRead: 'lost' });
  const s = setup({ 'lg-tv1': lg });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  assert.deepEqual(lg.mutes, [true, false]);
  assert.equal(lg.muted, false);
});

test('a TV that shows something else is not taken over: refused in plain words, unless the owner goes on anyway', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg }, { screenNow: async () => 'busy' });
  assert.deepEqual(await s.t.start('lg-tv1'), { ok: false, error: 'tv_busy' });
  assert.equal(s.state.get('selftest.job'), null);
  assert.deepEqual(lg.sent, []);
  const n = setup({ 'lg-tv1': new FakeDevice() }, { screenNow: async () => 'not_known' });
  assert.deepEqual(await n.t.start('lg-tv1'), { ok: false, error: 'tv_busy' }, 'a TV on that does not say what it shows is not taken either');
  assert.equal((await s.t.start('lg-tv1', true)).ok, true);
  await until(() => s.state.get('selftest.job') === null);
  assert.ok((lg.sent as string[]).includes('start'));
});

test("the film chosen by hand follows the list's rules: never watched, ten minutes at least", async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  s.plex.marks.set('777', { viewOffsetMs: 0, viewCount: 1, durationMs: 1_800_000 });
  s.plex.marks.set('778', { viewOffsetMs: 0, viewCount: 0, durationMs: 300_000 });
  assert.deepEqual(await s.t.chooseTitle('777'), { ok: false, error: 'title_watched' });
  assert.deepEqual(await s.t.chooseTitle('778'), { ok: false, error: 'title_short' });
  assert.equal(s.t.chosenTitle(), null);
});

test('a Stop tapped while the run is starting is answered as a stop, not as a restart', async () => {
  let release: (v: 'free') => void = () => {};
  const s = setup({ 'lg-tv1': new FakeDevice() }, { screenNow: () => new Promise((r) => (release = r)) });
  const p = s.t.start('lg-tv1');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(s.t.cancel(), { ok: true });
  release('free');
  assert.deepEqual(await p, { ok: false, error: 'cancelled' });
  assert.equal(s.state.get('selftest.job'), null);
});


// --- the re-check of fcd5d414: putting back only undoes what the test left, never what the owner did after it -------
const putting = (s: ReturnType<typeof setup>) => (s.state.get('selftest.job') as { phase?: string } | null)?.phase === 'putting_back';

test('a film under ten minutes is refused at the start, also when it was chosen before the rule', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  s.plex.marks.set('779', { viewOffsetMs: 0, viewCount: 0, durationMs: 300_000 });
  s.state.set('selftest.title', '779');
  assert.deepEqual(await s.t.start('lg-tv1'), { ok: false, error: 'title_short' });
  assert.equal(s.state.get('selftest.job'), null);
});

test('an automatic update waits while a run plays its ways, and goes ahead once it is over', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Updater } = await import('../src/updater/updater.ts');
  const { selfTest, selfTestBusy } = await import('../src/tv/selftest.ts');
  const lg = new FakeDevice({ slowStart: 300 });
  const s = setup({ 'lg-tv1': lg });
  selfTest.instance = s.t;
  const updater = new Updater(s.state as never, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-')), 'app'), 'a-made-up-public-key');
  updater.setBusyCheck(() => selfTestBusy());
  await s.t.start('lg-tv1');
  assert.equal(updater.status().error, null);
  await assert.rejects(updater.install({ version: '9.0.0' } as never, { exit: false }), /selftest_running/);
  assert.equal(updater.status().error, 'selftest_running');
  await until(() => !s.t.isRunning());
  assert.equal(updater.status().error, null, 'no longer said once the ways are played');
  selfTest.instance = null;
  await until(() => s.state.get('selftest.job') === null);
});


// --- the third check (e2d529da): a simpler putting back -----------------------------------------------------------
const BEFORE = { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 };
const backJob = (s: ReturnType<typeof setup>, more: Record<string, unknown>) =>
  s.state.set('selftest.job', { id: 'run-1', since: Date.now() - 60_000, phase: 'putting_back', end: 'done', backSince: Date.now() - 10_000, screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: BEFORE, targets: s.screen.ways, at: 1, results: [], ...more });
const ended = (s: ReturnType<typeof setup>) => s.lines.filter((l) => /the run ended/.test(l)).length;

test('probe P: "Stop putting back" during a try, then Start: the old try writes nothing (no end, no saved job), the new run is untouched', async () => {
  // The old try waits 3 s on the TV: longer than the whole new run.
  const lg = new FakeDevice({ unmuteDelay: 3000 });
  lg.muted = true;
  const s = setup({ 'lg-tv1': lg });
  Object.assign(s.t.limits, { backEveryMs: 50, backForMs: 1500, soundSetMs: 5000 });
  backJob(s, { backSince: Date.now(), muted: { 'lg-tv1|lg_plex|tv': { was: false, sent: true } }, left: { plex: { viewOffsetMs: 0, viewCount: 0 }, sound: { 'lg-tv1|lg_plex|tv': true }, screens: {} } });
  const recovering = s.t.recover();
  await until(() => lg.mutes.length === 1 && s.t.summary().puttingBack);
  await new Promise((r) => setTimeout(r, 50)); // the try waits on the TV's answer
  assert.deepEqual(s.t.stopPuttingBack(), { ok: true });
  assert.equal(ended(s), 1);
  lg.o.unmuteDelay = 0;
  assert.equal((await s.t.start('lg-tv1')).ok, true);
  const newId = (s.state.get('selftest.job') as { id: string }).id;
  // The new run's own putting back runs (it is not handed the old try still waiting), and ends.
  await until(() => s.state.get('selftest.job') === null, 2500);
  await recovering;
  assert.notEqual(newId, 'run-1');
  assert.equal(ended(s), 2, 'the stopped run ended once, the new one once: the old try ended nothing');
  assert.equal(s.state.get('selftest.job'), null, 'the old try saved nothing back');
});

test('no reading of what the test left means: never touched, only listed for the owner (Plex, and a mute the TV never confirmed)', async () => {
  const lg = new FakeDevice();
  lg.muted = true;
  const s = setup({ 'lg-tv1': lg });
  s.plex.marks.set(KEY, { viewOffsetMs: 360_000, viewCount: 0, durationMs: 1_800_000 });
  backJob(s, { backSince: Date.now() - 170_000, muted: { 'lg-tv1|lg_plex|tv': { was: false, sent: false } }, left: { plex: null, sound: { 'lg-tv1|lg_plex|tv': null }, screens: {} } });
  s.t.limits.backEveryMs = 20;
  s.t.limits.backForMs = 180_000;
  await s.t.recover();
  await until(() => s.state.get('selftest.job') === null, 15_000);
  assert.deepEqual(lg.mutes, [], 'the sound never set');
  assert.ok(!s.plex.calls.includes('unwatched'), "Plex's place never touched");
  assert.equal(s.plex.marks.get(KEY)!.viewOffsetMs, 360_000);
  assert.deepEqual(s.t.last()!.leftOver, [{ item: 'sound', device: 'lg-tv1', way: 'lg_plex' }, { item: 'plex', atSec: 0 }]);
});

test("the sound is put back on only when the test's own mute was confirmed and the TV read muted right at the end of the ways", async () => {
  // Confirmed and read muted: put back on in the putting back (the TV refused it at the end of the way).
  const a = new FakeDevice({ unmuteRefused: 1 });
  const s = setup({ 'lg-tv1': a });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  assert.deepEqual(a.mutes, [true, false, false]);
  assert.equal(a.muted, false);
  // The mute never confirmed: never touched by the putting back, listed.
  const b = new FakeDevice({ muteLost: true, unmuteRefused: 1 });
  const t = setup({ 'lg-tv1': b });
  await t.t.start('lg-tv1');
  await until(() => t.state.get('selftest.job') === null);
  assert.deepEqual(b.mutes, [true, false], 'only the try at the end of the way');
  assert.deepEqual(t.t.last()!.leftOver, [{ item: 'sound', device: 'lg-tv1', way: 'lg_plex' }]);
});

test('the putting back lasts 3 minutes at most, Plex included; a restart past them ends the run at once and lists what is left', async () => {
  const lg = new FakeDevice();
  lg.muted = true;
  const s = setup({ 'lg-tv1': lg });
  s.plex.marks.set(KEY, { viewOffsetMs: 360_000, viewCount: 0, durationMs: 1_800_000 });
  backJob(s, { backSince: Date.now() - 4 * 60_000, muted: { 'lg-tv1|lg_plex|tv': { was: false, sent: true } }, left: { plex: { viewOffsetMs: 360_000, viewCount: 0 }, sound: { 'lg-tv1|lg_plex|tv': true }, screens: {} } });
  await s.t.recover();
  assert.equal(s.state.get('selftest.job'), null);
  assert.deepEqual(lg.mutes, [], 'nothing done after the 3 minutes');
  assert.equal(s.plex.marks.get(KEY)!.viewOffsetMs, 360_000);
  assert.deepEqual(s.t.last()!.leftOver, [{ item: 'sound', device: 'lg-tv1', way: 'lg_plex' }, { item: 'plex', atSec: 0 }]);
  // Within them, a Plex that never answers ends it at their end.
  const b = setup({ 'lg-tv1': new FakeDevice() });
  b.plex.silent = true;
  Object.assign(b.t.limits, { backEveryMs: 20, backForMs: 200 });
  backJob(b, { backSince: Date.now(), left: { plex: { viewOffsetMs: 360_000, viewCount: 0 }, sound: {}, screens: {} } });
  await b.t.recover();
  await until(() => b.state.get('selftest.job') === null);
  assert.deepEqual(b.t.last()!.leftOver, [{ item: 'plex', atSec: 0 }]);
});

test('a TV the test turned on is never turned off by itself: the card says it, and only the owner\'s tap turns it off, while it shows the test\'s input or Plex', async () => {
  const asked: unknown[] = [];
  const lg = new FakeDevice({ before: 'woken' });
  const s = setup({ 'lg-tv1': lg }, { turnOff: async (tv, apps) => (asked.push({ tv, apps }), 'off') });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  assert.deepEqual(asked, [], 'nothing turned off by the run');
  assert.deepEqual(s.t.last()!.woke, [{ tv: 'lg-tv1', device: 'lg-tv1', apps: [] }]);
  assert.deepEqual(await s.t.turnOff('lg-tv1'), { ok: true, done: 'off' });
  assert.deepEqual(asked, [{ tv: 'lg-tv1', apps: [] }]);
  assert.equal(s.t.last()!.woke![0].done, 'off');
  assert.equal((await s.t.turnOff('other-tv')).ok, false);
});

test('"Turn it off" is offered for an hour after the test: a day later the TV turned on then is not turned off by an old tap', async () => {
  const asked: unknown[] = [];
  const s = setup({ 'lg-tv1': new FakeDevice({ before: 'woken' }) }, { turnOff: async (tv) => (asked.push(tv), 'off') });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  const ended = s.t.last()!.at;
  // A day on, the TV has long been off or in use since: the old offer turns nothing off.
  s.t.now = () => ended + 24 * 3_600_000;
  assert.deepEqual(await s.t.turnOff('lg-tv1'), { ok: false, error: 'too_late' });
  s.t.now = () => ended + 61 * 60_000;
  assert.deepEqual(await s.t.turnOff('lg-tv1'), { ok: false, error: 'too_late' });
  assert.deepEqual(asked, []);
  s.t.now = () => ended + 59 * 60_000;
  assert.deepEqual(await s.t.turnOff('lg-tv1'), { ok: true, done: 'off' });
  assert.deepEqual(asked, ['lg-tv1']);
});

test('"Turn it off" on a TV\'s own last test works after another TV was tested since', async () => {
  const asked: unknown[] = [];
  const s = setup({ 'lg-tv1': new FakeDevice({ before: 'woken' }) }, { turnOff: async (tv) => (asked.push(tv), 'off') });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  const mine = s.t.last()!;
  // Another TV's test ended after it (the card shows both blocks, each with its own offer).
  const other = { ...mine, at: mine.at + 1000, screen: 'lg-tv2', woke: [{ tv: 'lg-tv2', device: 'lg-tv2', apps: [] }] };
  s.state.set('selftest.last', other);
  s.state.set('selftest.lasts', { ...(s.state.get('selftest.lasts') as object), 'lg-tv2': other });
  assert.deepEqual(await s.t.turnOff('lg-tv1'), { ok: true, done: 'off' });
  assert.deepEqual(asked, ['lg-tv1']);
  assert.equal((s.state.get('selftest.lasts') as Record<string, { woke: { done?: string }[] }>)['lg-tv1'].woke[0].done, 'off', 'said on its own block');
  assert.equal((s.state.get('selftest.lasts') as Record<string, { woke: { done?: string }[] }>)['lg-tv2'].woke[0].done, undefined);
});

test('after a restart only the session saved for the test\'s play is stopped: not one by an own-looking player id, not the owner\'s', async () => {
  for (const [plays, player, session, stops] of [[undefined, 'cineharbor-lg-tv1', 'other', 0], [{ 'lg-tv1|lg_plex': 'test-1' }, 'lg-tv1', 'owners', 0], [{ 'lg-tv1|lg_plex': 'test-1' }, 'lg-tv1', 'test-1', 1]] as const) {
    const lg = new FakeDevice();
    const s = setup({ 'lg-tv1': lg });
    s.plex.others = [{ ratingKey: KEY, playerId: player, session, state: 'playing' }];
    s.state.set('selftest.job', { id: 'run-1', since: Date.now() - 30_000, phase: 'running', screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: BEFORE, targets: s.screen.ways, at: 0, results: [], ...(plays ? { plays } : {}) });
    s.t.limits.backForMs = 200;
    s.t.limits.backEveryMs = 20;
    await s.t.recover();
    await until(() => s.state.get('selftest.job') === null);
    assert.equal(lg.sent.filter((x) => x === 'stop').length, stops, `${session}`);
  }
});

test('the screen saved before the play is what a restart right then puts back', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg });
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  const atStart = lg.jobAtStart as { screens?: Record<string, unknown> };
  assert.deepEqual(atStart.screens, { 'lg-tv1|lg_plex': { tv: { id: 'lg-tv1', power: 'on', app: 'com.webos.app.hdmi2' } } });
  const lg2 = new FakeDevice();
  const b = setup({ 'lg-tv1': lg2 });
  b.state.set('selftest.job', { ...(atStart as object), since: Date.now() });
  await b.t.recover();
  await until(() => b.state.get('selftest.job') === null);
  assert.deepEqual(lg2.finished, [{ tv: { id: 'lg-tv1', power: 'on', app: 'com.webos.app.hdmi2' } }]);
});

test("Plex once put back is done for good: set back by someone to exactly what the test left, it is never undone again", async () => {
  const lg = new FakeDevice({ unmuteRefused: 1000 });
  const s = setup({ 'lg-tv1': lg });
  Object.assign(s.t.limits, { backEveryMs: 30, backForMs: 600 });
  await s.t.start('lg-tv1');
  await until(() => (s.state.get('selftest.job') as { plexDone?: boolean } | null)?.plexDone === true);
  const left = (s.state.get('selftest.job') as { left: { plex: { viewOffsetMs: number } } }).left.plex;
  s.plex.marks.set(KEY, { viewOffsetMs: left.viewOffsetMs, viewCount: 0, durationMs: 1_800_000 });
  await until(() => s.state.get('selftest.job') === null);
  assert.equal(s.plex.marks.get(KEY)!.viewOffsetMs, left.viewOffsetMs);
});


// --- the fourth check (088b7e1f) -------------------------------------------------------------------------------
test('probe P: a new run on a screen whose last run says "the sound may still be off" is refused until the owner says he checked it (the note stays)', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg });
  const last = { at: Date.now() - 60_000, since: Date.now() - 300_000, screen: 'lg-tv1', screenKind: 'lg_tv', end: 'done', results: [], plexBack: 'put_back', leftOver: [{ item: 'sound', device: 'lg-tv1', way: 'lg_plex' }] };
  s.state.set('selftest.lasts', { 'lg-tv1': last });
  s.state.set('selftest.last', last);
  // The TV still says muted: refused.
  lg.muted = true;
  assert.deepEqual(await s.t.start('lg-tv1'), { ok: false, error: 'sound_unchecked' });
  assert.deepEqual(lg.sent, []);
  assert.deepEqual(await s.t.checkedSound('lg-tv1'), { ok: true });
  assert.deepEqual(s.t.lasts()['lg-tv1'].leftOver, last.leftOver, 'the note is not hidden');
  assert.equal(s.t.lasts()['lg-tv1'].soundChecked, true);
  assert.equal((await s.t.start('lg-tv1')).ok, true);
  await until(() => s.state.get('selftest.job') === null);
  // A TV that now says its sound is on needs no tap.
  const lg2 = new FakeDevice();
  const b = setup({ 'lg-tv1': lg2 });
  b.state.set('selftest.lasts', { 'lg-tv1': last });
  assert.equal((await b.t.start('lg-tv1')).ok, true);
  await until(() => b.state.get('selftest.job') === null);
});

test('probe S: a way cut by a restart before its Plex session was saved is listed as maybe still playing', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  s.state.set('selftest.job', { id: 'run-1', since: Date.now() - 30_000, phase: 'running', screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: BEFORE, targets: s.screen.ways, at: 0, results: [] });
  Object.assign(s.t.limits, { backForMs: 200, backEveryMs: 20 });
  await s.t.recover();
  await until(() => s.state.get('selftest.job') === null);
  assert.ok(s.t.last()!.leftOver!.some((x) => x.item === 'plays' && x.device === 'lg-tv1' && x.way === 'lg_plex'), JSON.stringify(s.t.last()!.leftOver));
  assert.equal(s.t.last()!.ratingKey, KEY, 'the card names the film');
});

test('what the test left is read with short retries: Plex and the sound silent for their first two questions are still read', async () => {
  const lg = new FakeDevice({ unmuteRefused: 1 });
  const s = setup({ 'lg-tv1': lg });
  const set = s.state.set;
  let armed = false;
  s.state.set = (k: string, v: unknown) => {
    if (k === 'selftest.job' && (v as { phase?: string } | null)?.phase === 'putting_back' && !armed) {
      armed = true;
      s.plex.blink = 2;
      lg.o.readFails = 2;
    }
    set(k, v);
  };
  await s.t.start('lg-tv1');
  await until(() => s.state.get('selftest.job') === null);
  assert.equal(s.t.last()!.leftOver, undefined, JSON.stringify(s.t.last()!.leftOver));
  assert.equal(lg.muted, false, 'the sound read on the third try, and put back on');
});

test('after a restart the run waits up to 2 minutes for Plex before it reads what the test left', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  s.plex.marks.set(KEY, { viewOffsetMs: 400_000, viewCount: 0, durationMs: 1_800_000 });
  s.state.set('selftest.job', { id: 'run-1', since: Date.now() - 30_000, phase: 'running', screen: 'lg-tv1', screenKind: 'lg_tv', ratingKey: KEY, before: BEFORE, targets: s.screen.ways, at: 0, results: [] });
  s.plex.silent = true;
  const r = s.t.recover();
  await new Promise((x) => setTimeout(x, 300));
  assert.equal(s.t.summary().puttingBack, true, 'waiting for Plex is followed (State now)');
  s.plex.silent = false;
  await until(() => s.state.get('selftest.job') === null);
  await r;
  assert.equal(s.plex.marks.get(KEY)!.viewOffsetMs, 0, "the film's place put back");
  assert.ok(!s.t.last()!.leftOver?.some((x) => x.item === 'plex'));
});

test('the end of a run is written only for the run that is saved: an old run object never ends a newer run', async () => {
  const s = setup({ 'lg-tv1': new FakeDevice() });
  backJob(s, {});
  const old = { ...(s.state.get('selftest.job') as object), id: 'an-older-run' };
  (s.t as unknown as { endRun: (j: unknown) => void }).endRun(old);
  assert.equal((s.state.get('selftest.job') as { id: string }).id, 'run-1', 'the saved run is left');
  assert.equal(s.t.last(), null, 'no end written');
});

test('a screen without a reading of what the test left is never acted on: skipped, listed, and the run still ends', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg });
  Object.assign(s.t.limits, { backForMs: 300, backEveryMs: 20 });
  backJob(s, { backSince: Date.now(), plexDone: true, screens: { 'lg-tv1|lg_plex': { tv: { id: 'lg-tv1', power: 'on', app: 'com.webos.app.hdmi2' } } }, left: { plex: { viewOffsetMs: 0, viewCount: 0 }, sound: {}, screens: { 'lg-tv1|lg_plex': null } } });
  await s.t.recover();
  await until(() => s.state.get('selftest.job') === null, 3000);
  assert.deepEqual(lg.finished, []);
  assert.deepEqual(s.t.last()!.leftOver, [{ item: 'screen', device: 'lg-tv1', way: 'lg_plex' }]);
});

// --- the owner's Nov 19 runs: "the diagnosis here is not right" (item 5) ------------------------------------------

test('a play still listed right after its Stop is waited for (a minute at most), not taken as somebody watching; one Plex says stopped never counts', async () => {
  const lg = new FakeDevice();
  const s = setup({ 'lg-tv1': lg });
  // The owner's own play, stopped a moment ago: Plex still lists it for a while, then lets it go.
  s.plex.others = [{ ratingKey: '777', playerId: 'phone', state: 'paused' }, { ratingKey: '778', playerId: 'tablet', state: 'stopped' }];
  setTimeout(() => (s.plex.others = [{ ratingKey: '778', playerId: 'tablet', state: 'stopped' }]), 120);
  assert.equal((await s.t.start('lg-tv1')).ok, true);
  await until(() => !s.t.isRunning());
  assert.equal(s.t.last()!.end, 'done');
  assert.ok(lg.sent.includes('start'));
  assert.ok(lg.startsAt[0] >= s.t.last()!.since + 100, 'played only once the old play cleared');
});

test('a way works when it played, paused, played again and stopped: a jump that did not move is listed as missing, never "does not work"', async () => {
  const { wayVerdict, wayLine } = await import('../src/tv/selftest.ts');
  const steps = ['screen', 'start', 'sound', 'plays', 'plex_sees', 'pause', 'resume', 'seek', 'subtitles', 'stop', 'plex_kept', 'not_watched', 'restore'].map((step) => ({ step, verdict: step === 'seek' ? 'failed' : step === 'subtitles' ? 'not_offered' : 'ok', ...(step === 'seek' ? { why: 'not_moved' } : {}) })) as never;
  const r = { device: 'atv-x', kind: 'apple_tv' as const, way: 'airplay' as const, short: shortId('atv-x'), steps, ms: 50_000 };
  assert.deepEqual(wayVerdict(r), { verdict: 'works', missing: ['seek'], unsure: [] });
  assert.ok(wayWorked(r));
  assert.match(wayLine(r), /· AirPlay: works \(without: seek\) — /);
  // A failed core step is "does not work"; a core step not known (and none failed) is "not known".
  const failed = { ...r, steps: (steps as { step: string; verdict: string }[]).map((x) => (x.step === 'resume' ? { ...x, verdict: 'failed' } : x)) as never };
  assert.equal(wayVerdict(failed).verdict, 'does_not_work');
  const unknown = { ...r, steps: (steps as { step: string; verdict: string }[]).map((x) => (x.step === 'resume' ? { ...x, verdict: 'not_known', why: 'no_answer' } : x)) as never };
  assert.equal(wayVerdict(unknown).verdict, 'not_known');
  assert.match(wayLine(unknown), /· AirPlay: not known \(without: seek\) — /);
});

test('a device that fills its buffer after Play (it says "playing" and stays put a few seconds) still plays again', async () => {
  const cast = new FakeDevice({ resumeStill: 400 });
  const s = setup({ 'lg-tv1': cast });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.deepEqual(w.steps.find((x) => x.step === 'resume'), { step: 'resume', verdict: 'ok', why: 'playing_again', said: 'playing' });
  assert.ok(wayWorked(w), JSON.stringify(w.steps));
});

test("Plex's place heard only every few seconds (the Apple TV's Plex) is enough to see the film play and play again", async () => {
  const atv = new FakeDevice({ plexEveryMs: 300 });
  const s = setup({ 'lg-tv1': atv });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.equal(w.steps.find((x) => x.step === 'plays')?.verdict, 'ok', JSON.stringify(w.steps));
  assert.equal(w.steps.find((x) => x.step === 'resume')?.verdict, 'ok', JSON.stringify(w.steps));
});

test('a device that stops answering after Play is "not known" for what it could not tell, never "does not work"', async () => {
  const dev = new FakeDevice({ silentAfterResume: true });
  const s = setup({ 'lg-tv1': dev });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.deepEqual(w.steps.find((x) => x.step === 'resume'), { step: 'resume', verdict: 'not_known', why: 'no_answer' });
  assert.equal(w.steps.find((x) => x.step === 'seek')?.verdict, 'not_known');
  assert.equal(w.steps.find((x) => x.step === 'stop')?.verdict, 'not_known');
  const { wayVerdict } = await import('../src/tv/selftest.ts');
  assert.equal(wayVerdict(w).verdict, 'not_known');
  assert.match(selfTestReport(s.t), /: not known/);
});

test('a Stop the device did not take is sent once more, and the way still works', async () => {
  const dev = new FakeDevice({ stopRefusedOnce: true });
  const s = setup({ 'lg-tv1': dev });
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  const w = s.t.last()!.results[0];
  assert.deepEqual(w.steps.find((x) => x.step === 'stop'), { step: 'stop', verdict: 'ok', why: 'ended', said: 'idle' });
  assert.equal(dev.stopsAt.length, 2);
  assert.ok(wayWorked(w), JSON.stringify(w.steps));
});

test('two ways in a row on one device: the second waits for the device to settle after the first one stopped', async () => {
  const box = new FakeDevice();
  const s = setup({ 'lg-tv1': box });
  s.screen.ways.push({ device: 'lg-tv1', kind: 'lg_tv', way: 'atv_plex', name: 'Den TV' });
  s.t.limits.settleMs = 250;
  await s.t.start('lg-tv1');
  await until(() => !s.t.isRunning());
  assert.equal(box.startsAt.length, 2);
  assert.ok(box.startsAt[1] - box.stopsAt[0] >= 240, String(box.startsAt[1] - box.stopsAt[0]));
});
