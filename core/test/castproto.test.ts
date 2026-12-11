// Google Cast, the wire: the CastV2 message as protobuf (written by hand, no dependency), its frames (a 4-byte length,
// then the message), and the Hebrew subtitle file turned into the WebVTT track a Cast device shows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeCastMessage, encodeCastMessage, FrameReader, frame } from '../src/tv/cast/proto.ts';
import { srtToVtt } from '../src/tv/cast/subtitles.ts';

test('a Cast message is written as the protobuf a device reads: each field with its number and wire type, the text as UTF-8', () => {
  const bytes = encodeCastMessage({ source: 'sender-0', destination: 'receiver-0', namespace: 'urn:x-cast:com.google.cast.tp.heartbeat', payload: '{"type":"PING"}' });
  // protocol_version (1, varint 0), source_id (2), destination_id (3), namespace (4), payload_type (5, varint 0 = text), payload_utf8 (6).
  const expect = Buffer.concat([
    Buffer.from([0x08, 0x00]),
    Buffer.from([0x12, 8]),
    Buffer.from('sender-0'),
    Buffer.from([0x1a, 10]),
    Buffer.from('receiver-0'),
    Buffer.from([0x22, 39]),
    Buffer.from('urn:x-cast:com.google.cast.tp.heartbeat'),
    Buffer.from([0x28, 0x00]),
    Buffer.from([0x32, 15]),
    Buffer.from('{"type":"PING"}'),
  ]);
  assert.deepEqual(bytes, expect);
  assert.deepEqual(decodeCastMessage(bytes), { source: 'sender-0', destination: 'receiver-0', namespace: 'urn:x-cast:com.google.cast.tp.heartbeat', payload: '{"type":"PING"}' });
});

test('a long text takes a length of more than one byte, Hebrew included, and a field Core does not know is passed over', () => {
  const payload = JSON.stringify({ type: 'LOAD', text: 'שלום '.repeat(60) });
  const bytes = encodeCastMessage({ source: 'sender-0', destination: 'web-5', namespace: 'urn:x-cast:com.google.cast.media', payload });
  assert.equal(decodeCastMessage(bytes)?.payload, payload);
  // A field 9 (not one of CastV2's) before the payload: read past, the rest still read.
  const odd = Buffer.concat([bytes.subarray(0, bytes.length - Buffer.byteLength(payload) - 3), Buffer.from([0x48, 0x05]), bytes.subarray(bytes.length - Buffer.byteLength(payload) - 3)]);
  assert.equal(decodeCastMessage(odd)?.payload, payload);
  // A message cut short, or a binary payload: nothing is made of it.
  assert.equal(decodeCastMessage(bytes.subarray(0, 20)), null);
  assert.equal(decodeCastMessage(Buffer.from([0x08, 0x00, 0x28, 0x01, 0x3a, 0x01, 0x00])), null);
});

test('frames that come in pieces, or two in one piece, are read whole; one over the limit stops the reading', () => {
  const a = frame(encodeCastMessage({ source: 's', destination: 'd', namespace: 'n', payload: '{"a":1}' }));
  const b = frame(encodeCastMessage({ source: 's', destination: 'd', namespace: 'n', payload: '{"b":2}' }));
  assert.equal(a.readUInt32BE(0), a.length - 4);
  const r = new FrameReader(64 * 1024);
  const got: string[] = [];
  for (const piece of [a.subarray(0, 3), a.subarray(3, 9), Buffer.concat([a.subarray(9), b])]) for (const m of r.push(piece)) got.push(decodeCastMessage(m)!.payload);
  assert.deepEqual(got, ['{"a":1}', '{"b":2}']);
  const big = Buffer.alloc(4);
  big.writeUInt32BE(70 * 1024);
  assert.throws(() => new FrameReader(64 * 1024).push(big), /too long/);
});

test('the Hebrew subtitle file becomes a WebVTT track: dots for commas, each Hebrew line held right to left by its own marks, tags of other players dropped, and its times moved back when asked', () => {
  const srt = '﻿1\r\n00:00:01,500 --> 00:00:03,000\r\n‫שלום, עולם!‬\r\n\r\n2\n00:10:00,000 --> 00:10:02,250\n{\\an8}<i>למעלה</i>\n\n3\n00:00:00,100 --> 00:00:00,900\nלפני ההתחלה\n';
  assert.equal(srtToVtt(srt, 0), 'WEBVTT\n\n00:00:01.500 --> 00:00:03.000\n\u200fשלום, עולם!\u200f\n\n00:10:00.000 --> 00:10:02.250\n\u200f<i>למעלה</i>\u200f\n\n00:00:00.100 --> 00:00:00.900\n\u200fלפני ההתחלה\u200f\n');
  // From 1 s on (a film started from Plex's kept position by HLS): a cue wholly before it goes, the others move back.
  assert.equal(srtToVtt(srt, 1), 'WEBVTT\n\n00:00:00.500 --> 00:00:02.000\n\u200fשלום, עולם!\u200f\n\n00:09:59.000 --> 00:10:01.250\n\u200f<i>למעלה</i>\u200f\n');
  // Nothing that reads as subtitles: none.
  assert.equal(srtToVtt('not a subtitle file', 0), null);
});

test('a long message that comes a byte at a time is not copied again for every byte', () => {
  // A device may trickle a message in one byte per packet; joining all that came so far at each byte copied
  // gigabytes for one 60 kB message. The pieces are joined once the message is whole.
  const msg = frame(encodeCastMessage({ source: 's', destination: 'd', namespace: 'n', payload: JSON.stringify({ x: 'a'.repeat(60 * 1024 - 200) }) }));
  const realConcat = Buffer.concat;
  let copied = 0;
  Buffer.concat = ((list: readonly Uint8Array[], total?: number) => {
    const out = realConcat(list, total);
    copied += out.length;
    return out;
  }) as typeof Buffer.concat;
  const r = new FrameReader(64 * 1024);
  const got: Buffer[] = [];
  const began = performance.now();
  try {
    for (let i = 0; i < msg.length; i++) got.push(...r.push(msg.subarray(i, i + 1)));
  } finally {
    Buffer.concat = realConcat;
  }
  const took = performance.now() - began;
  assert.equal(got.length, 1);
  assert.equal(decodeCastMessage(got[0])!.payload.length, 60 * 1024 - 200 + 8);
  assert.ok(copied <= 3 * msg.length, `copied ${copied} bytes for a message of ${msg.length}`);
  assert.ok(took < 200, `took ${Math.round(took)} ms`);
});

test('a subtitle line that holds "-->" does not end its cue in WebVTT: the arrow is written as →', () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,000\na --> b\n‫לשם --> לכאן‬\n';
  assert.equal(srtToVtt(srt, 0), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\na → b\n\u200fלשם → לכאן\u200f\n');
});

test("each Hebrew line of a cue is held right to left by a right-to-left mark at its start and its end, in place of embedding marks a Cast receiver ignores: its punctuation stays where it belongs", () => {
  const srt = [
    '1', '00:00:01,000 --> 00:00:02,000', '\u202bהכונן הקשיח נעלם.\u202c', '',
    '2', '00:00:03,000 --> 00:00:04,000', '-?אתה בטוח', '-\u202bכן!\u202c', '',
    '3', '00:00:05,000 --> 00:00:06,000', '\u202eחכה...\u202c', 'OK?', '',
    '4', '00:00:07,000 --> 00:00:08,000', '\u200fכבר יש סימן\u200f', '\u202aBond 007\u202c', '',
  ].join('\n');
  assert.equal(
    srtToVtt(srt, 0),
    [
      'WEBVTT', '',
      '00:00:01.000 --> 00:00:02.000', '\u200fהכונן הקשיח נעלם.\u200f', '',
      '00:00:03.000 --> 00:00:04.000', '\u200f-?אתה בטוח\u200f', '\u200f-כן!\u200f', '',
      '00:00:05.000 --> 00:00:06.000', '\u200fחכה...\u200f', 'OK?', '',
      // A mark already there is not doubled; a line with no Hebrew letter is left as it is, its marks taken off.
      '00:00:07.000 --> 00:00:08.000', '\u200fכבר יש סימן\u200f', 'Bond 007', '',
    ].join('\n'),
  );
});
