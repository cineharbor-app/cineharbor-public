// The mini player's volume for a play by Google Cast or AirPlay whose device reaches the screen through a path to an LG
// TV (cast-lgvol): the device's own volume can be fixed (a Google TV Streamer says "Use a remote to adjust the volume"),
// so the LG's own volume is changed instead, one step a tap, and only while the LG shows the path's input. Every step
// is the TV's level asked outright (safe to send twice), never "one up". Fakes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PathVolume } from '../src/tv/pathvolume.ts';

const KEY = 'cast-0f1e2d3c4b5a';
function world(o: { path?: { tv: string; sig: string } | null; shows?: 'input' | 'other' | 'off' | 'unknown' | 'slow'; level?: number | null; setMs?: number } = {}) {
  let t = 1_000_000;
  const sent: string[] = [];
  const asked: string[] = [];
  let reads = 0;
  const tv = { level: o.level === undefined ? 20 : o.level, muted: false };
  const v = new PathVolume({
    pathOf: () => (o.path === undefined ? { tv: 'uuid:lg-living', sig: 'HDMI_4 #1' } : o.path),
    shows: async (k) => {
      asked.push(k);
      if (o.shows === 'slow') await new Promise(() => {});
      await new Promise((r) => setTimeout(r, 10));
      return (o.shows as 'input') ?? 'input';
    },
    set: async (_tv, level, signal) => {
      if (o.setMs) await new Promise((r) => setTimeout(r, o.setMs));
      if (signal.aborted) return null;
      sent.push(`set ${level}`);
      if (tv.level === null) return null;
      tv.level = level;
      return { level, muted: tv.muted };
    },
    mute: async (_tv, muted, signal) => {
      if (signal.aborted) return null;
      sent.push(`mute ${muted}`);
      tv.muted = muted;
      return tv.level === null ? null : { level: tv.level, muted };
    },
    read: async () => (reads++, tv.level === null ? null : { level: tv.level, muted: tv.muted }),
    now: () => t,
  });
  return { v, sent, asked, tv, reads: () => reads, tick: (ms: number) => (t += ms), set: (s: typeof o.shows) => (o.shows = s), o };
}

test("a device with a path to an LG TV has its volume changed on that LG, each step as the TV's level asked outright, read back as its own number", async () => {
  const w = world();
  assert.equal(w.v.has(KEY), true);
  assert.deepEqual(await w.v.act(KEY, 'up'), { ok: true, volume: { level: 21, muted: false } });
  assert.deepEqual(await w.v.act(KEY, 'down'), { ok: true, volume: { level: 20, muted: false } });
  assert.deepEqual(await w.v.act(KEY, { mute: true }), { ok: true, volume: { level: 20, muted: true } });
  assert.deepEqual(w.sent, ['set 21', 'set 20', 'mute true']);
  assert.deepEqual(w.v.level(KEY), { level: 20, muted: true });
});

test('quick taps add up from the level asked last: three taps at once are +3, and share one look at what the TV shows', async () => {
  const w = world();
  const all = await Promise.all([w.v.act(KEY, 'up'), w.v.act(KEY, 'up'), w.v.act(KEY, 'up')]);
  assert.deepEqual(all.map((r) => r.ok && r.volume.level), [21, 22, 23]);
  assert.deepEqual(w.sent, ['set 21', 'set 22', 'set 23']);
  assert.equal(w.asked.length, 1);
  assert.equal(w.reads(), 1, "the TV's level is read once, then counted on");
});

test('"shows our input" is held 10 s, renewed by each tap, never past 30 s from the look; mute always asks the TV', async () => {
  const w = world();
  await w.v.act(KEY, 'up');
  w.tick(9000);
  await w.v.act(KEY, 'up');
  w.tick(9000);
  await w.v.act(KEY, 'up');
  assert.equal(w.asked.length, 1, 'renewed by each tap');
  w.tick(11_000);
  await w.v.act(KEY, 'up');
  assert.equal(w.asked.length, 2, '10 s with no tap');
  w.tick(9000);
  await w.v.act(KEY, 'up');
  w.tick(9000);
  await w.v.act(KEY, 'up');
  w.tick(9000);
  await w.v.act(KEY, 'up');
  w.tick(4000);
  await w.v.act(KEY, 'up');
  assert.equal(w.asked.length, 3, 'never past 30 s from the look');
  await w.v.act(KEY, { mute: true });
  assert.equal(w.asked.length, 4, 'mute always asks');
});

test('what was learned of a path is not used once the path is saved again, or leads to another TV or input', async () => {
  const w = world();
  await w.v.act(KEY, 'up');
  w.o.path = { tv: 'uuid:lg-living', sig: 'HDMI_4 #2' };
  await w.v.act(KEY, 'up');
  assert.equal(w.asked.length, 2);
});

test('on an LG that shows something else, cannot be read or is off, the volume is not changed, and the next tap asks again', async () => {
  for (const [shows, error] of [['other', 'tv_shows_other'], ['unknown', 'tv_not_read'], ['off', 'tv_is_off']] as const) {
    const w = world({ shows });
    assert.deepEqual(await w.v.act(KEY, 'up'), { ok: false, error });
    assert.deepEqual(w.sent, []);
    w.set('input');
    assert.equal((await w.v.act(KEY, 'up')).ok, true);
    assert.equal(w.asked.length, 2);
  }
});

test('an LG whose answer about what it shows never comes is "could not tell" within the limit', async () => {
  const w = world({ shows: 'slow' });
  w.v.limits.showsMs = 150;
  const t0 = Date.now();
  assert.deepEqual(await w.v.act(KEY, 'up'), { ok: false, error: 'tv_not_read' });
  assert.ok(Date.now() - t0 < 1500);
});

test('a step given up on after the owner was told the TV did not answer never lands later', async () => {
  const w = world({ setMs: 300 });
  w.v.limits.tapMs = 100;
  assert.deepEqual(await w.v.act(KEY, 'up'), { ok: false, error: 'tv_unreachable' });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(w.sent, [], 'not sent after the answer');
  assert.equal(w.tv.level, 20);
});

test('an LG that did not take the step is said so; a device with no path to an LG has no such volume', async () => {
  const w = world({ level: null });
  assert.deepEqual(await w.v.act(KEY, 'up'), { ok: false, error: 'tv_unreachable' });
  const none = world({ path: null });
  assert.equal(none.v.has(KEY), false);
  assert.deepEqual(await none.v.act(KEY, 'up'), { ok: false, error: 'not_here' });
});

test("the LG's level is read in the background for the mini player, at most once in 30 s, and kept", async () => {
  const w = world({ level: 33 });
  assert.equal(w.v.level(KEY), null);
  w.v.refresh(KEY);
  w.v.refresh(KEY);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(w.v.level(KEY), { level: 33, muted: false });
  assert.equal(w.reads(), 1);
});
