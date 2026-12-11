// Before a play: the answer the page turns into one quiet line under the Watch on TV buttons. Reads only; every
// name is made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { forgetPlayChecks, playCheck } from '../src/tv/playcheck.ts';
import { tvViews } from '../src/tv/records.ts';

const HOME = [10, 0, 0, 23].join('.');
const T0 = Date.UTC(2026, 10, 15, 20, 0, 0);
const memState = (lessons: Record<string, unknown>) => {
  const m = new Map<string, unknown>([
    ['tvs', [{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1', clientKey: 'k' }, { id: 'tv2', ip: HOME, name: 'Study TV', playerId: 'P2', clientKey: 'k' }, { id: 'tv3', ip: HOME, name: 'Hall TV' }]],
    ['tv.av1', lessons],
  ]);
  return { get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
};
const lesson = (plays: string) => ({ plays, at: T0, lastSeenAt: T0, flipsAt: [] });
const plexWith = (answer: () => unknown) => {
  const asked: string[] = [];
  return {
    asked,
    readItem: async (key: string) => {
      asked.push(key);
      const a = answer();
      if (a === null) throw new Error('made-up failure');
      return a as never;
    },
  };
};
const versions = (...codecs: string[]) => ({ Media: codecs.map((videoCodec) => ({ videoCodec })) });

beforeEach(() => forgetPlayChecks());

test('the warning line shows for an AV1 title on a TV known not to play it, and for no other TV', async () => {
  const state = memState({ P1: lesson('no'), P2: lesson('yes') });
  const plex = plexWith(() => versions('av1'));
  const r = await playCheck(state, plex, '55', T0);
  assert.deepEqual(r, { tvs: [{ tv: 'lg:tv1', plays: 'no' }, { tv: 'lg:tv2', plays: 'yes' }], av1: true, other: false });
  // A title that is not AV1: nothing to say about any TV.
  forgetPlayChecks();
  assert.equal((await playCheck(state, plexWith(() => versions('hevc')), '56', T0)).av1, false);
  // A title with an AV1 version and another one: which one a TV would get cannot be told here.
  assert.deepEqual(await playCheck(state, plexWith(() => versions('av1', 'h264')), '57', T0), { tvs: r.tvs, av1: true, other: true });
});

test('no line when Plex did not answer, and no line from a title Plex lists no format for', async () => {
  const state = memState({ P1: lesson('no') });
  assert.equal((await playCheck(state, plexWith(() => null), '55', T0)).unknown, true);
  assert.equal((await playCheck(state, plexWith(() => ({})), '55', T0)).unknown, true);
  assert.equal((await playCheck(state, plexWith(() => versions('av1', '')), '55', T0)).unknown, true);
  // The title's details did not lead to an item, or finding it failed.
  assert.equal((await playCheck(state, plexWith(() => versions('av1')), async () => null, T0)).unknown, true);
  assert.equal((await playCheck(state, plexWith(() => versions('av1')), async () => Promise.reject(new Error('made-up failure')), T0)).unknown, true);
  // A failed read is not kept: the next ask reads again.
  const plex = plexWith(() => versions('av1'));
  assert.equal((await playCheck(state, plex, '55', T0)).av1, true);
  assert.deepEqual(plex.asked, ['55']);
});

test('Plex is asked nothing while no TV is known not to play AV1, and once in ten minutes about one title otherwise', async () => {
  const plex = plexWith(() => versions('av1'));
  for (const lessons of [{}, { P2: lesson('yes') }, { P1: lesson('odd') }, { P9: lesson('no') }]) {
    const r = await playCheck(memState(lessons), plex, '55', T0);
    assert.equal(r.av1, undefined);
    assert.equal(r.unknown, undefined);
  }
  assert.deepEqual(plex.asked, []);
  const state = memState({ P1: lesson('no') });
  await playCheck(state, plex, '55', T0);
  await playCheck(state, plex, '55', T0 + 9 * 60_000);
  assert.deepEqual(plex.asked, ['55']);
  await playCheck(state, plex, '55', T0 + 11 * 60_000);
  assert.deepEqual(plex.asked, ['55', '55']);
});

test('the TV list says of each TV what is known about AV1, and nothing of a TV not known', () => {
  const state = memState({ P1: { ...lesson('no'), at: Date.now(), lastSeenAt: Date.now() }, P2: { ...lesson('yes'), lastSeenAt: Date.now() } });
  const views = tvViews(state as never, []);
  assert.deepEqual(views.map((v) => [v.name, v.av1]), [['Den TV', 'no'], ['Study TV', 'yes'], ['Hall TV', undefined]]);
});

test('the line speaks of a 4K film only for a film whose picture Plex says is 4K', async () => {
  const state = memState({ P1: lesson('no') });
  const item = (type: string, videoResolution: string) => ({ type, Media: [{ videoCodec: 'av1', videoResolution }] });
  assert.equal((await playCheck(state, plexWith(() => item('movie', '4k')), '61', T0)).film4k, true);
  assert.equal((await playCheck(state, plexWith(() => item('movie', '1080')), '62', T0)).film4k, undefined);
  assert.equal((await playCheck(state, plexWith(() => item('episode', '4k')), '63', T0)).film4k, undefined);
  assert.equal((await playCheck(state, plexWith(() => versions('av1')), '64', T0)).film4k, undefined);
});

test("the check before a play never builds Core's index of Plex: with no index yet, a title asked by its details is not known, and Plex is asked nothing", async () => {
  const { plexItemKeyIfIndexed } = await import('../src/plex/plex.ts');
  const asked: string[] = [];
  const client = new Proxy({}, { get: (_t, name) => async () => (asked.push(String(name)), assert.fail(`Plex was asked: ${String(name)}`)) });
  assert.equal(await plexItemKeyIfIndexed(client as never, { kind: 'movie', tmdb: '900007', title: 'The Salt Road', year: 2024 }), null);
  assert.deepEqual(asked, []);
  // And the check then says "not known": no line.
  const state = memState({ P1: lesson('no') });
  const plex = plexWith(() => versions('av1'));
  const r = await playCheck(state, plex, () => plexItemKeyIfIndexed(client as never, { kind: 'movie', tmdb: '900007' }), T0);
  assert.equal(r.unknown, true);
  assert.deepEqual(plex.asked, []);
});
