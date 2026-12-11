import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeRle, readPgs, toPgm } from '../src/engines/pgs.ts';
import { buildSup, drawText, encodeRle } from './pgsfile.ts';

test('the run-length coding of a picture subtitle is read back pixel for pixel (short and long runs, of the empty and of a colour)', () => {
  const width = 300;
  const height = 4;
  const px = new Uint8Array(width * height);
  // A long run of a colour, a long empty run, single pixels, a short run.
  for (let x = 0; x < 200; x++) px[x] = 1;
  px[width + 5] = 2;
  px[width + 6] = 1;
  for (let x = 10; x < 20; x++) px[2 * width + x] = 2;
  const back = decodeRle(encodeRle(px, width, height), width, height);
  assert.deepEqual(Array.from(back), Array.from(px));
});

test('each subtitle of a picture track comes out as one picture with its exact times, white fill as black ink and the outline as paper', () => {
  const sup = buildSup([
    { start: 1_000, end: 3_500, text: 'HI' },
    { start: 61_250, end: 63_001, text: 'OH' },
  ]);
  const r = readPgs(sup);
  assert.equal(r.brokenAt, null);
  assert.deepEqual(r.pictures.map((p) => [p.start, p.end]), [[1_000, 3_500], [61_250, 63_001]]);
  const want = drawText('HI');
  const p = r.pictures[0];
  assert.deepEqual([p.width, p.height], [want.width, want.height]);
  // The fill (inside the outline) is ink; the outline (around it, touching the empty) and the empty are paper.
  for (let i = 0; i < want.px.length; i++) assert.equal(p.grey[i], want.px[i] === 1 ? 0 : 255, `pixel ${i}`);
});

test('an object split over several segments is joined before it is decoded', () => {
  const whole = readPgs(buildSup([{ start: 0, end: 2_000, text: 'HOH' }]));
  const split = readPgs(buildSup([{ start: 0, end: 2_000, text: 'HOH' }], { split: 7 }));
  assert.equal(split.pictures.length, 1);
  assert.deepEqual(Array.from(split.pictures[0].grey), Array.from(whole.pictures[0].grey));
});

test('a fade (a change of the palette only) is the same subtitle going on, not a second one', () => {
  const r = readPgs(buildSup([{ start: 5_000, end: 9_000, text: 'HI' }], { fade: true }));
  assert.deepEqual(r.pictures.map((p) => [p.start, p.end]), [[5_000, 9_000]]);
});

test('a file cut in the middle keeps the subtitles before the cut and says where it stopped', () => {
  const sup = buildSup([
    { start: 0, end: 1_000, text: 'HI' },
    { start: 2_000, end: 3_000, text: 'OH' },
  ]);
  const cut = sup.subarray(0, sup.length - 70);
  const r = readPgs(cut);
  assert.equal(r.pictures.length, 1);
  assert.notEqual(r.brokenAt, null);
});

test('a subtitle that nothing ends, and bytes that are not a picture track, give no picture', () => {
  const sup = buildSup([{ start: 0, end: 1_000, text: 'HI' }]);
  // Without its clearing presentation, window and end (24, 23 and 13 bytes).
  const open = sup.subarray(0, sup.length - (24 + 23 + 13));
  assert.equal(readPgs(open).pictures.length, 0);
  const junk = readPgs(new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nHello\n'));
  assert.equal(junk.pictures.length, 0);
  assert.equal(junk.brokenAt, 0);
});

test('a picture is written as a greyscale PGM with a white border', () => {
  const pgm = toPgm({ width: 2, height: 1, grey: Uint8Array.from([0, 128]) }, 1);
  const head = 'P5\n4 3\n255\n';
  assert.equal(pgm.subarray(0, head.length).toString('ascii'), head);
  assert.deepEqual(Array.from(pgm.subarray(head.length)), [255, 255, 255, 255, 255, 0, 128, 255, 255, 255, 255, 255]);
});

import fs from 'node:fs';
const fixture = (name: string) => new Uint8Array(fs.readFileSync(new URL(`./fixtures/pgs/${name}`, import.meta.url)));

test('a real Blu-ray track: every subtitle has the times FFmpeg itself decodes, each ended by its own clear, to the millisecond', () => {
  // FFmpeg 6.1's decode of the file: a frame with a picture, then the clear that ends it (ms).
  const ffmpeg = [
    [15974, 18893], [22272, 26443], [26860, 28862], [29237, 31489], [31656, 34034],
    [34242, 36244], [36703, 39414], [41916, 46046], [49841, 51676], [54554, 55764],
  ];
  const r = readPgs(fixture('bluray-cut.sup'));
  assert.equal(r.brokenAt, null);
  assert.equal(r.presentations, 21);
  // The 21st presentation shows a subtitle the cut file never ends: it has no time, and is not kept.
  assert.deepEqual(r.pictures.map((p) => [p.start, p.end]), ffmpeg);
  for (const p of r.pictures) assert.ok(p.grey.some((v) => v < 128), `no ink at ${p.start}`);
});

test('a real subtitle whose text is dark on a darker outline is read as ink too (not only white text)', () => {
  const r = readPgs(fixture('dark-text.sup'));
  assert.deepEqual(r.pictures.map((p) => [p.start, p.end, p.width, p.height]), [[1001, 9009, 689, 56]]);
  const p = r.pictures[0];
  const ink = p.grey.filter((v) => v < 128).length;
  // The letters are ink, the outline and the empty are paper: ink is a part of the picture, not all of it.
  assert.ok(ink > 2000 && ink < p.grey.length / 2, `ink ${ink} of ${p.grey.length}`);
});

test('the flags of a shown object are read as the format has them: 0x80 cropped (with its rectangle), 0x40 forced (no rectangle)', () => {
  const sup = buildSup([{ start: 0, end: 1_000, text: 'HI' }]);
  // The composition object's flag byte: forced (0x40) on a set with one object must not eat the next bytes as a crop.
  const b = Uint8Array.from(sup);
  // The first segment is the PCS: its object's flags are at 13 + 11 + 3.
  b[13 + 11 + 3] = 0x40;
  assert.equal(readPgs(b).pictures.length, 1);
  assert.equal(readPgs(b).pictures[0].forced, true);
  assert.equal(readPgs(sup).pictures[0].forced, false);
});

test('each subtitle keeps its own picture when the next one is written before its own composition, shown right after, with no clear between (never the next text at this time)', () => {
  const cues = [
    { start: 1_000, end: 3_000, text: 'HI' },
    { start: 3_000, end: 6_000, text: 'OH NO MORE' },
    { start: 6_000, end: 8_000, text: 'NO' },
  ];
  for (const o of [{ odsFirst: true, backToBack: true }, { backToBack: true }, { odsFirst: true }]) {
    const r = readPgs(buildSup(cues, o));
    assert.equal(r.brokenAt, null);
    assert.deepEqual(
      r.pictures.map((p) => [p.start, p.end, p.width, p.height]),
      cues.map((c) => [c.start, c.end, drawText(c.text).width, drawText(c.text).height]),
      JSON.stringify(o),
    );
  }
});

test('a real film: the track taken out with CineHarbor\'s own command has the times of the film\'s own track, by the check the reading makes', { skip: !fs.existsSync('/usr/bin/ffmpeg') && 'no ffmpeg here' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const { extractArgs, filmCompare, filmPacketsArgs, filmStarts, filmStartsArgs, filmVerdict, filmWindows } = await import('../src/engines/subocr.ts');
  const film = new URL('./fixtures/pgs/supsample.mkv', import.meta.url).pathname;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-film-'));
  try {
    const run = (a: string[]) => execFileSync(a[0], a.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    run(extractArgs(film, 1, path.join(dir, 'track.sup'), path.join(dir, 'progress.txt')));
    const r = readPgs(new Uint8Array(fs.readFileSync(path.join(dir, 'track.sup'))));
    assert.deepEqual(r.times, [1001, 9009]);
    const windows = filmWindows(r.times);
    const c = filmCompare(r.times, run(filmPacketsArgs(film, 1, windows)), windows);
    assert.equal(c.checked, 2);
    assert.equal(c.medianMs, 0);
    assert.equal(filmVerdict(c), null);
    assert.deepEqual(filmStarts(run(filmStartsArgs(film)), 1), { videoStart: 0, subStart: 1001 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 6 December 2026, the owner's two episodes: "the times read differ from the film's own track: 0 of 19 presentations have
// none of ours within a frame, and 2 of ours have none of the film's". Every presentation the film's own reading gave
// matched ours exactly; the film's reading of the window simply ended before ours did (ffprobe reads a window from where
// it could seek), so ours after its last packet had nothing to be compared with, and the reading was thrown away.
test("our presentations after the film's own reading of a window ended are not counted as having none of the film's", async () => {
  const { filmCompare, filmVerdict } = await import('../src/engines/subocr.ts');
  const windows: [number, number][] = [[15, 60], [600, 60]];
  // The film's reading: up to 50 s in the first window, up to 640 s in the second.
  const filmT = [17, 20.585, 25, 30, 35, 40, 45, 50, 602, 610, 620, 630, 640];
  const ours = [...filmT.map((s) => Math.round(s * 1000)), 55_000, 650_000];
  const c = filmCompare(ours, filmT.map((s) => s.toFixed(3)).join('\n'), windows);
  assert.equal(c.oursAlone, 0);
  assert.equal(filmVerdict(c), null);
  // Times really shifted (ours a second late everywhere) still fail.
  const late = filmT.map((s) => Math.round(s * 1000) + 1000);
  assert.notEqual(filmVerdict(filmCompare(late, filmT.map((s) => s.toFixed(3)).join('\n'), windows)), null);
  // One of ours inside the span the film covered with no packet of the film near it is still counted.
  const stray = filmCompare([...ours, 33_000, 47_000], filmT.map((s) => s.toFixed(3)).join('\n'), windows);
  assert.equal(stray.oursAlone, 2);
});
