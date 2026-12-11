// Plays by Google Cast and AirPlay in the mini player's list, from Core's own state (cast-mini): any page, after a
// reload or on another device, shows the play and can stop it. Their device by its own name, never Plex's
// "CineHarbor (Google Cast)".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directControl, directNames, directPlays, type DirectSource } from '../src/tv/directnow.ts';

const META = async (k: string) => (k === '27568' ? { kind: 'movie' as const, title: 'Made-Up Film', episode: null, thumb: '/library/metadata/27568/thumb/1', duration: 7_200_000, href: '/movies/7' } : null);
function sources(sent: string[] = []): DirectSource[] {
  return [
    {
      via: 'cast',
      list: () => [{ device: 'c0ffee012345', ratingKey: '27568', state: 'paused', positionSec: 1646, durationSec: 7200, at: 1000 }],
      name: (d) => (d === 'c0ffee012345' ? 'Den TV' : null),
      command: async (d, action, value, key) => (sent.push(`cast ${d} ${action}${value !== undefined ? ` ${value}` : ''}${key ? ` for ${key}` : ''}`), { ok: true }),
    },
    {
      via: 'airplay',
      list: () => [{ device: 'a1b2c3d4e5f6', ratingKey: '99', state: 'playing', positionSec: 10, durationSec: null, at: 2000 }],
      name: () => null,
      command: async (d, action) => (sent.push(`air ${d} ${action}`), { ok: false, error: 'not_playing' }),
    },
  ];
}

test('a page opened after the play started finds it in the mini player\'s list, by the device\'s own name, with only the controls that work', async () => {
  const list = await directPlays(sources(), META);
  // The AirPlay play's item is not known to Plex here: it is left out, never shown with no title.
  assert.equal(list.length, 1);
  const n = list[0];
  assert.deepEqual(
    { player: n.player, name: n.name, via: n.via, ratingKey: n.ratingKey, title: n.title, state: n.state, time: n.time, duration: n.duration, at: n.at, href: n.href },
    { player: 'cast:c0ffee012345', name: 'Den TV · Google Cast', via: 'cast', ratingKey: '27568', title: 'Made-Up Film', state: 'paused', time: 1_646_000, duration: 7_200_000, at: 1000, href: '/movies/7' },
  );
  assert.deepEqual([n.subtitles, n.audio, n.canVolume, n.canPower, n.hasNext, n.hasPrev, n.autoNext], [[], [], false, false, false, false, false]);
  assert.match(n.thumb ?? '', /^\/api\/plex\/thumb\?path=/);
  // Recently watched names the device the same way, by the item.
  assert.deepEqual([...directNames(sources()).entries()], [['27568', 'Den TV · Google Cast'], ['99', 'Apple TV · AirPlay']]);
});

test("the mini player's Stop, Pause, Play and jumps for such a play go to its own machine; anything else is refused", async () => {
  const sent: string[] = [];
  const src = sources(sent);
  // The page says which title it shows: a control for another one is refused by the play (not here: the fake takes it).
  assert.deepEqual(await directControl(src, 'cast:c0ffee012345', 'stop', undefined, '27568'), { ok: true });
  assert.deepEqual(await directControl(src, 'cast:c0ffee012345', 'seek', 61_000), { ok: true });
  assert.deepEqual(await directControl(src, 'air:a1b2c3d4e5f6', 'pause'), { ok: false, error: 'not_playing' });
  assert.deepEqual(sent, ['cast c0ffee012345 stop for 27568', 'cast c0ffee012345 seek 61000', 'air a1b2c3d4e5f6 pause']);
  assert.deepEqual(await directControl(src, 'cast:c0ffee012345', 'next'), { ok: false, error: 'not_here' });
  assert.equal(await directControl(src, 'lg:1', 'stop'), null, 'not one of these: the TVs\' own way');
});

test("a Cast play's note says what Plex's conversion does, from Plex's own session of the play, as an LG TV's does", async () => {
  const { noteDirect } = await import('../src/tv/remote.ts');
  const now = Date.now();
  const item = (player: string) => ({ player, via: 'cast' as const, ratingKey: '27568', state: 'playing' as const, time: 60_000, at: now, duration: 7_200_000, converting: null as never });
  const sessions = (decision: Record<string, unknown>) => ({ MediaContainer: { Metadata: [{ ratingKey: '27568', Player: { machineIdentifier: 'cineharbor-cast-c0ffee012345' }, TranscodeSession: { videoDecision: 'transcode', audioDecision: 'transcode', speed: 3.1, ...decision } }] } });
  const a = item('cast:c0ffee012345');
  noteDirect([a], sessions({}), now);
  assert.deepEqual(a.converting, { video: true, slow: false });
  // The picture copied, only the sound converted: said as light work.
  const b = item('cast:c0ffee012345');
  noteDirect([b], sessions({ videoDecision: 'copy' }), now);
  assert.deepEqual(b.converting, { video: false, slow: false, sound: true });
  // Another device's session says nothing of this one.
  const c = item('cast:0123456789ab');
  noteDirect([c], sessions({}), now);
  assert.equal(c.converting, null);
});

test("a device's fixed volume reaches the mini player's item, and a volume tap's answer carries the TV's level back", async () => {
  const src: DirectSource[] = [
    {
      via: 'cast',
      list: () => [{ device: 'c0ffee012345', ratingKey: '27568', state: 'playing', positionSec: 1, durationSec: 7200, at: 1000, volume: null, canVolume: false, volumeFixed: true }],
      name: () => 'Den TV',
      command: async () => ({ ok: true, volume: { level: 21, muted: false } }),
    },
  ];
  const [n] = await directPlays(src, META);
  assert.equal(n.volumeFixed, true);
  assert.deepEqual(await directControl(src, 'cast:c0ffee012345', 'volume', 'up'), { ok: true, volume: { level: 21, muted: false } });
});

test('a play by Google Cast on a Streamer paired with its remote names that device, so the mini player offers its Remote; another does not', async () => {
  const [plain] = await directPlays(sources(), META);
  assert.equal(plain.googleTv, undefined);
  const src = sources();
  src[0].googleTvRemote = (d) => d === 'c0ffee012345';
  const [n] = await directPlays(src, META);
  assert.equal(n.googleTv, 'c0ffee012345');
});
