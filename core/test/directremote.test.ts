// Item 13: a film sent straight to an Apple TV by AirPlay is listed in the mini player with that box's remote (when the
// box is paired for its remote), so the "What's New" screen over the film can be dismissed from the phone. A play by
// Google Cast has none. Stand-in sources; made-up names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directPlays, type DirectSource } from '../src/tv/directnow.ts';

const BOX = '3f9a12c07b55';
const play = (device: string) => ({ device, ratingKey: '27568', state: 'playing' as const, positionSec: 60, durationSec: 7200, at: 1 });
const meta = async () => ({ kind: 'movie' as const, title: 'A Made-up Film', episode: null, thumb: null, duration: 7_200_000, href: '/movies/1' });

test('a film straight on an Apple TV paired for its remote is listed with that box as its remote; one on a box not paired for it, and a Cast play, with none', async () => {
  const air: DirectSource = { via: 'airplay', list: () => [play(BOX), play('a1b2c3d4e5f6')], name: () => 'Den Apple TV', remote: (d) => (d === BOX ? { id: BOX, name: 'Den Apple TV' } : null), command: async () => ({ ok: true }) };
  const cast: DirectSource = { via: 'cast', list: () => [play('c0ffee012345')], name: () => 'Den TV', command: async () => ({ ok: true }) };
  const list = await directPlays([air, cast], meta);
  assert.deepEqual(list.map((x) => [x.player, (x as { appleTv?: string }).appleTv ?? null, (x as { appleTvName?: string }).appleTvName ?? null]), [
    [`air:${BOX}`, BOX, 'Den Apple TV'],
    ['air:a1b2c3d4e5f6', null, null],
    ['cast:c0ffee012345', null, null],
  ]);
});

// airplay-off (the owner on 6 Dec 2026: "besides Stop, an option to turn off the TV, like the other remotes"): a film
// straight on an Apple TV paired for its remote, with no LG TV on its path, offers "Turn off the TV" as the box's sleep
// (the page stops the play, then asks the box's own order route). With an LG on the path, the LG's own turn-off stays;
// a box not paired for its remote, and a Cast play with no path, offer none.
test('a film straight on an Apple TV paired for its remote offers Turn off as the box going to sleep; with an LG on its path the LG turn-off stays; unpaired or Cast with no path, none', async () => {
  const LGBOX = '0a0b0c0d0e0f';
  const withPath = (d: string) => ({ ...play(d), canPower: d === LGBOX });
  const air: DirectSource = {
    via: 'airplay',
    list: () => [withPath(BOX), withPath(LGBOX), withPath('a1b2c3d4e5f6')],
    name: () => 'Den Apple TV',
    remote: (d) => (d === 'a1b2c3d4e5f6' ? null : { id: d, name: 'Den Apple TV' }),
    command: async () => ({ ok: true }),
  };
  const cast: DirectSource = { via: 'cast', list: () => [withPath('c0ffee012345')], name: () => 'Den TV', command: async () => ({ ok: true }) };
  const list = await directPlays([air, cast], meta);
  assert.deepEqual(list.map((x) => [x.player, x.canPower, (x as { powerSleep?: boolean }).powerSleep ?? false]), [
    [`air:${BOX}`, true, true],
    [`air:${LGBOX}`, true, false],
    ['air:a1b2c3d4e5f6', false, false],
    ['cast:c0ffee012345', false, false],
  ]);
});
