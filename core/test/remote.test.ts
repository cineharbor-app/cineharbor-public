import { test } from 'node:test';
import assert from 'node:assert/strict';
import { metaFromPlex, nextInOrder, parseVolume } from '../src/tv/remote.ts';

test('next episode follows season order, across seasons, skipping specials', () => {
  const list = [
    { ratingKey: '3', parentIndex: 2, index: 1 },
    { ratingKey: '1', parentIndex: 1, index: 1 },
    { ratingKey: '9', parentIndex: 0, index: 1 },
    { ratingKey: '2', parentIndex: 1, index: 2 },
  ];
  assert.equal(nextInOrder(list, '1'), '2');
  assert.equal(nextInOrder(list, '2'), '3');
  assert.equal(nextInOrder(list, '3'), null);
});

test('volume from old and new webOS answers', () => {
  assert.deepEqual(parseVolume({ volume: 12, muted: false }), { level: 12, muted: false });
  assert.deepEqual(parseVolume({ volumeStatus: { volume: 30, muteStatus: true } }), { level: 30, muted: true });
  assert.equal(parseVolume({}), null);
});

test('episode details and tracks for the mini player', () => {
  const m = metaFromPlex({
    type: 'episode',
    title: 'Pilot',
    grandparentTitle: 'Show',
    grandparentRatingKey: 7,
    parentIndex: 1,
    index: 2,
    grandparentThumb: '/library/metadata/7/thumb/1',
    duration: 1000,
    Media: [{ Part: [{ id: 5, Stream: [
      { id: 1, streamType: 2, extendedDisplayTitle: 'English (AAC Stereo)', selected: true },
      { id: 2, streamType: 3, displayTitle: 'Hebrew (SRT External)' },
      { id: 3, streamType: 1, displayTitle: '1080p' },
    ] }] }],
  });
  assert.equal(m.episode, 'S01E02 · Pilot');
  assert.equal(m.title, 'Show');
  assert.equal(m.showKey, '7');
  assert.equal(m.partId, 5);
  assert.deepEqual(m.audio, [{ id: 1, label: 'English (AAC Stereo)', selected: true }]);
  assert.deepEqual(m.subtitles, [{ id: 2, label: 'Hebrew (SRT External)', selected: false }]);
});

test('volume presses in a row become one change; everyone gets the result', async () => {
  const { bumpVolume } = await import('../src/tv/remote.ts');
  const sent: number[] = [];
  const send = async (_tv: unknown, delta: number) => {
    sent.push(delta);
    return { level: 20 + delta, muted: false };
  };
  const tv = { id: 't', ip: '1.2.3.4' };
  const presses = [1, 1, 1, 1, -1].map((s) => bumpVolume(tv as never, s as 1 | -1, () => {}, send as never, 30));
  const results = await Promise.all(presses);
  assert.deepEqual(sent, [3]);
  assert.ok(results.every((r) => r?.level === 23));
  // A later press is a new change.
  await bumpVolume(tv as never, -1, () => {}, send as never, 10);
  assert.deepEqual(sent, [3, -1]);
});
