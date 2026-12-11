// The relay counted by minute of a play (cast-mini): the bytes passed each minute and its slowest piece, from the
// device's request to Plex's first byte and to the piece's end, so a report can tell stutters from a slow Mac.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { minuteLine, relayByMinute } from '../src/tv/airplay/hits.ts';
import type { Hit } from '../src/tv/airplay/stream.ts';

const piece = (at: number, bytes: number, firstMs: number, lastMs: number): Hit => ({ at, kind: 'piece', status: 200, plex: 200, type: 'video/mp2t', bytes, firstMs, lastMs });

test('the relay is counted by minute of the play: bytes passed, and the slowest piece with its time to the first byte and to its end', () => {
  const ref = 1_000_000;
  const hits: Hit[] = [
    piece(ref + 1_000, 2_000_000, 40, 300),
    piece(ref + 20_000, 2_000_000, 900, 2_400),
    { at: ref + 30_000, kind: 'playlist', status: 200, plex: 200, type: 'application/vnd.apple.mpegurl', bytes: 500, firstMs: 5000, lastMs: 5000 },
    piece(ref + 61_000, 1_000_000, 50, 200),
    piece(ref + 185_000, 3_000_000, 60, 700),
  ];
  assert.deepEqual(relayByMinute(hits, ref), [
    "the relay by minute of the play: 3 minute(s) with pieces; bytes per minute lowest 1000000, highest 4000000",
    'the slowest piece: 900 ms to its first byte, 2400 ms to its end, in minute 1',
    'minute 1: 4000000 bytes, slowest piece 900 ms to first byte, 2400 ms to end',
    'minute 2: 1000000 bytes, slowest piece 50 ms to first byte, 200 ms to end',
    'minute 4: 3000000 bytes, slowest piece 60 ms to first byte, 700 ms to end',
  ]);
  // A buffering line says its minute so far.
  assert.equal(minuteLine(hits, ref, ref + 25_000), 'minute 1 so far: 4000000 bytes, slowest piece 900 ms to first byte, 2400 ms to end');
  assert.equal(minuteLine(hits, ref, ref + 125_000), 'minute 3 so far: no piece');
  assert.deepEqual(relayByMinute([], ref), []);
});
