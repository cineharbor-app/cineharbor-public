import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VARIANTS, decodeStrict, isTrialName, oddFile, trialFileName, trialLabel, withLabel, writeVariant, writeWhole } from '../src/engines/rtltrial.ts';
import { hebrewSrtName, tidyFile } from '../src/engines/rtl.ts';
import { alignSubtitles } from '../src/organize/organizer.ts';

// The direction marks, by their numbers (never as raw characters: nobody can see them in a file).
const RLE = '\u202B';
const PDF = '\u202C';
const RLI = '\u2067';
const PDI = '\u2069';
const RLM = '\u200F';
const LRM = '\u200E';
const MARKS = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/;

// Made-up lines, as a subtitle file holds them (letters in the order they are read).
const HELLO = 'שלום לכולם';
const WHAT = 'מה קרה';
const cue = (n: number, at: string, ...lines: string[]) => `${n}\n${at}\n${lines.join('\n')}\n`;
const T1 = '00:00:12,000 --> 00:00:14,500';
const T2 = '00:00:15,000 --> 00:00:17,000';
/** The text lines of the cues of a file, in order. */
const textLines = (srt: string) =>
  srt
    .split(/\r?\n\r?\n/)
    .flatMap((block) => block.split(/\r?\n/).slice(2))
    .filter((l) => l !== '');
const one = (line: string, v: 'A' | 'B' | 'C' | 'D') => textLines(writeVariant(cue(1, T1, line), v).text)[0];

test('the wrap opens after the leading tags and closes before the closing tags, on every Hebrew line by itself', () => {
  const src = [cue(1, T1, `{\\an8}<i>${HELLO}.</i>`, `${WHAT}?`), cue(2, T2, `- ${HELLO},`)].join('\n');
  const out = writeVariant(src, 'A').text;
  assert.deepEqual(textLines(out), [`{\\an8}<i>${RLE}${HELLO}.${PDF}</i>`, `${RLE}${WHAT}?${PDF}`, `${RLE}- ${HELLO},${PDF}`]);
  // Never left open across a line break: every line holds as many openings as closings.
  for (const l of out.split('\n')) assert.equal(l.split(RLE).length, l.split(PDF).length, l);
});

test('the isolate way differs from the wrap only in its two marks', () => {
  const src = [cue(1, T1, `<font color="#ffff00">${HELLO}!</font>`, 'Hello there.'), cue(2, T2, `${WHAT}?`)].join('\n');
  const a = writeVariant(src, 'A').text;
  const b = writeVariant(src, 'B').text;
  assert.notEqual(a, src);
  assert.equal(b, a.replaceAll(RLE, RLI).replaceAll(PDF, PDI));
  assert.equal(textLines(b)[0], `<font color="#ffff00">${RLI}${HELLO}!${PDI}</font>`);
});

test('marks already in a file are taken out first, so no way carries an older mark', () => {
  // The older fix's mark at both ends of a line, and the translator's wrap left open across a line break.
  const src = [cue(1, T1, `${RLM}${HELLO}.${RLM}`), cue(2, T2, `${RLE}${HELLO}`, `${WHAT}?${PDF}`), cue(3, T2, `${LRM}Hello.${PDF}`)].join('\n');
  assert.deepEqual(textLines(writeVariant(src, 'D').text), [`${HELLO}.`, HELLO, `${WHAT}?`, 'Hello.']);
  assert.deepEqual(textLines(writeVariant(src, 'A').text), [`${RLE}${HELLO}.${PDF}`, `${RLE}${HELLO}${PDF}`, `${RLE}${WHAT}?${PDF}`, 'Hello.']);
  assert.ok(!MARKS.test(writeVariant(src, 'C').text));
  assert.ok(!MARKS.test(writeVariant(src, 'D').text));
});

test('cue numbers, time lines, blank lines, the byte-order mark and Windows line ends stay; a line with no Hebrew letter is not changed', () => {
  const src = `\uFEFF1\r\n${T1}\r\n${HELLO}.\r\nHello, world.\r\n\r\n\r\n2\r\n${T2}\r\n42\r\n\r\n3\r\n${T2}\r\n${WHAT}?`;
  for (const v of ['A', 'B', 'C', 'D'] as const) {
    const out = writeVariant(src, v).text;
    const was = src.split('\r\n');
    const now = out.split('\r\n');
    assert.equal(now.length, was.length, v);
    // Only the two Hebrew text lines may differ (the first, and the last one, which has no line end).
    now.forEach((l, i) => {
      if (i !== 2 && i !== was.length - 1) assert.equal(l, was[i], `${v} line ${i}`);
    });
    assert.ok(out.startsWith('\uFEFF1\r\n'), v);
    assert.ok(!out.endsWith('\n'), v);
    assert.ok(!/[^\r]\n/.test(out), v);
  }
  assert.equal(writeVariant(src, 'A').text.split('\r\n')[2], `${RLE}${HELLO}.${PDF}`);
  assert.equal(writeVariant(src, 'D').text, src);
});

test('a text line that is only a number, or that sits before any time line, is never taken for a Hebrew line to change', () => {
  // A stray Hebrew line outside any cue (a note at the top of a file) is not a cue's text.
  const src = `${HELLO}.\n\n${cue(1, T1, '1984', `${HELLO}.`)}`;
  const out = writeVariant(src, 'A').text;
  assert.equal(out, `${HELLO}.\n\n1\n${T1}\n1984\n${RLE}${HELLO}.${PDF}\n`);
});

test('the full stop that ends a Hebrew line is moved to the start of the line, and no mark is added', () => {
  assert.equal(one(`${HELLO}.`, 'C'), `.${HELLO}`);
  assert.equal(one(`${HELLO}, ${WHAT}?`, 'C'), `?${HELLO}, ${WHAT}`);
  assert.equal(one(`<i>${HELLO}!</i>`, 'C'), `<i>!${HELLO}</i>`);
  // Nothing ends the line: nothing to move.
  assert.equal(one(HELLO, 'C'), HELLO);
});

test('a run of ending marks moves as one and comes out mirrored, the last mark first', () => {
  assert.equal(one(`${WHAT}?!`, 'C'), `!?${WHAT}`);
  assert.equal(one(`${HELLO}...`, 'C'), `...${HELLO}`);
  assert.equal(one(`${HELLO}\u2026`, 'C'), `\u2026${HELLO}`);
  assert.equal(one(`${HELLO} ...`, 'C'), `... ${HELLO}`);
  // A closing quote after the full stop: a quote looks the same from both sides, so it is moved as it is.
  assert.equal(one(`"${HELLO}."`, 'C'), `".${HELLO}"`);
});

test('the dash that opens a line of dialogue moves to the end of the line, with its space', () => {
  assert.equal(one(`- ${HELLO}.`, 'C'), `.${HELLO} -`);
  assert.equal(one(`-${WHAT}?`, 'C'), `?${WHAT}-`);
  assert.equal(one(`...${HELLO}`, 'C'), `${HELLO}...`);
  // Outer spaces stay where they were.
  assert.equal(one(`  - ${HELLO}. `, 'C'), `  .${HELLO} - `);
});

test('a bracket that moves is turned to face the other way, so the pair still closes around the words', () => {
  assert.equal(one(`(${HELLO})`, 'C'), `(${HELLO})`);
  assert.equal(one(`[${HELLO}].`, 'C'), `.[${HELLO}]`);
  assert.equal(one(`\u266A ${HELLO} \u266A`, 'C'), `\u266A ${HELLO} \u266A`);
});

test('marks that belong to a Hebrew word stay with it: an apostrophe inside a name, the Hebrew double mark of initials', () => {
  assert.equal(one("ג'ורג' הגיע.", 'C'), ".ג'ורג' הגיע");
  assert.equal(one('הוא בצה\u05F4ל.', 'C'), '.הוא בצה\u05F4ל');
  // A hyphen between two words is in the middle, not at an end.
  assert.equal(one('תל-אביב, עכשיו!', 'C'), '!תל-אביב, עכשיו');
});

test('a line that begins or ends with an English word, or begins with a number, is left alone and counted; English in the middle or a number at the end is moved', () => {
  assert.equal(one(`Plex ${HELLO}.`, 'C'), `Plex ${HELLO}.`);
  assert.equal(one(`${HELLO} OK.`, 'C'), `${HELLO} OK.`);
  assert.equal(one(`- 12 ${HELLO}.`, 'C'), `- 12 ${HELLO}.`);
  assert.equal(one(`${HELLO} Plex ${WHAT}.`, 'C'), `.${HELLO} Plex ${WHAT}`);
  assert.equal(one(`${HELLO} 12.`, 'C'), `.${HELLO} 12`);
  const src = [cue(1, T1, `Plex ${HELLO}.`, `${HELLO}.`), cue(2, T2, HELLO, 'Hello.')].join('\n');
  assert.deepEqual(writeVariant(src, 'C').counts, { changed: 1, left: 2, mixed: 1 });
});

test('each way counts the Hebrew lines it changed and the ones it left as they were', () => {
  const src = [cue(1, T1, `${RLM}${HELLO}.${RLM}`, `${WHAT}?`), cue(2, T2, 'Hello.')].join('\n');
  assert.deepEqual(writeVariant(src, 'A').counts, { changed: 2, left: 0 });
  assert.deepEqual(writeVariant(src, 'B').counts, { changed: 2, left: 0 });
  // The plain way changes only a line that carried a mark.
  assert.deepEqual(writeVariant(src, 'D').counts, { changed: 1, left: 1 });
});

test('the letter cue is numbered 1 and every cue after it one more; it ends half a second before the earliest line, 5 seconds at most', () => {
  const src = `\uFEFF1\r\n00:00:03,200 --> 00:00:05,000\r\n${HELLO}.\r\n\r\n2\r\n00:00:06,000 --> 00:00:07,000\r\n1984\r\n`;
  assert.equal(withLabel(src, 'B'), `\uFEFF1\r\n00:00:00,000 --> 00:00:02,700\r\nB\r\n\r\n2\r\n00:00:03,200 --> 00:00:05,000\r\n${HELLO}.\r\n\r\n3\r\n00:00:06,000 --> 00:00:07,000\r\n1984\r\n`);
  assert.equal(withLabel(cue(7, T1, HELLO), 'C'), `1\n00:00:00,000 --> 00:00:05,000\nC\n\n${cue(8, T1, HELLO)}`);
  // Cues out of order: "first" is the earliest start, wherever it stands in the file.
  const mixed = [cue(1, '00:00:20,000 --> 00:00:22,000', HELLO), cue(2, '00:00:04,000 --> 00:00:06,000', WHAT)].join('\n');
  assert.equal(withLabel(mixed, 'A'), `1\n00:00:00,000 --> 00:00:03,500\nA\n\n${[cue(2, '00:00:20,000 --> 00:00:22,000', HELLO), cue(3, '00:00:04,000 --> 00:00:06,000', WHAT)].join('\n')}`);
});

test('a file that does not number its cues gets the letter cue without a number, and a line of digits before a time line stays the text it is', () => {
  // No cue numbers: "1999" is the last line of the first cue's text.
  const src = `00:00:10,000 --> 00:00:12,000\n${HELLO}\n1999\n00:00:13,000 --> 00:00:15,000\n${WHAT}?\n`;
  assert.equal(withLabel(src, 'A'), `00:00:00,000 --> 00:00:05,000\nA\n\n${src}`);
  // A numbered file whose cue text ends in a year: the year is still the next cue's "number" by its place, as before;
  // what decides is only whether the FIRST time line has a number.
  const numbered = `1\n00:00:10,000 --> 00:00:12,000\n${HELLO}\n\n2\n00:00:13,000 --> 00:00:15,000\n1999\n`;
  assert.equal(withLabel(numbered, 'B'), `1\n00:00:00,000 --> 00:00:05,000\nB\n\n2\n00:00:10,000 --> 00:00:12,000\n${HELLO}\n\n3\n00:00:13,000 --> 00:00:15,000\n1999\n`);
});

test('when the first line comes within a second and a half, the letter stands on its own line above the text of the earliest cue, and no number changes', () => {
  const early = cue(1, '00:00:01,000 --> 00:00:02,000', HELLO, WHAT);
  assert.equal(withLabel(early, 'A'), `1\n00:00:01,000 --> 00:00:02,000\nA\n${HELLO}\n${WHAT}\n`);
  const mixed = [cue(1, '00:00:10,000 --> 00:00:12,000', HELLO), cue(2, '00:00:00,500 --> 00:00:02,000', WHAT)].join('\r\n').replaceAll('\n', '\r\n').replaceAll('\r\r', '\r');
  const out = withLabel(mixed, 'D');
  assert.equal(out, mixed.replace(`00:00:00,500 --> 00:00:02,000\r\n`, `00:00:00,500 --> 00:00:02,000\r\nD\r\n`));
  // Every way of every such file carries its letter.
  for (const v of ['A', 'B', 'C', 'D'] as const) assert.ok(withLabel(writeVariant(early, v).text, v).split('\n').includes(v), v);
});

test('marks are taken out of a line of a cue also when it comes after an empty line inside the cue; the next cue\'s number is not a text line', () => {
  const src = `1\n${T1}\n${RLM}${HELLO}.${RLM}\n\n${RLE}${WHAT}?${PDF}\n\n2\n${T2}\n${RLE}${HELLO}\n`;
  assert.equal(writeVariant(src, 'D').text, `1\n${T1}\n${HELLO}.\n\n${WHAT}?\n\n2\n${T2}\n${HELLO}\n`);
  assert.equal(writeVariant(src, 'A').text, `1\n${T1}\n${RLE}${HELLO}.${PDF}\n\n${RLE}${WHAT}?${PDF}\n\n2\n${T2}\n${RLE}${HELLO}${PDF}\n`);
  assert.deepEqual(writeVariant(src, 'D').counts, { changed: 3, left: 0 });
});

test('a line that held only a mark is dropped with its line end, so no empty line cuts the cue; a cue whose only line it is stays as it was', () => {
  const src = `1\r\n${T1}\r\n${RLE}\r\n${HELLO}.\r\n${PDF}\r\n\r\n2\r\n${T2}\r\n${RLM}\r\n\r\n3\r\n${T2}\r\n${WHAT}?\r\n${PDF}`;
  assert.equal(writeVariant(src, 'D').text, `1\r\n${T1}\r\n${HELLO}.\r\n\r\n2\r\n${T2}\r\n${RLM}\r\n\r\n3\r\n${T2}\r\n${WHAT}?`);
  assert.equal(writeVariant(src, 'A').text, `1\r\n${T1}\r\n${RLE}${HELLO}.${PDF}\r\n\r\n2\r\n${T2}\r\n${RLM}\r\n\r\n3\r\n${T2}\r\n${RLE}${WHAT}?${PDF}`);
});

test('the moved way judges a line by its own letters, not by the letters of a tag inside it', () => {
  assert.equal(one(`${HELLO}</i>.`, 'C'), `.${HELLO}</i>`);
  assert.equal(one(`<i>${HELLO}</i> ${WHAT}.`, 'C'), `<i>.${HELLO}</i> ${WHAT}`);
  assert.equal(one(`<font color="#ffffff">${HELLO}</font> ${WHAT}!`, 'C'), `<font color="#ffffff">!${HELLO}</font> ${WHAT}`);
  // An English word inside a tag is still an English word.
  assert.equal(one(`${HELLO} <b>OK</b>.`, 'C'), `${HELLO} <b>OK</b>.`);
});

test('a file with a line of more than 2,000 characters, with more than 20,000 cues, or with old line ends of a carriage return alone is odd; an ordinary long film is not', () => {
  assert.equal(oddFile(cue(1, T1, `${HELLO}.`)), false);
  assert.equal(oddFile(Array.from({ length: 20_000 }, (_, i) => cue(i + 1, T1, `${HELLO}.`)).join('\n')), false);
  assert.equal(oddFile(Array.from({ length: 20_001 }, (_, i) => cue(i + 1, T1, `${HELLO}.`)).join('\n')), true);
  assert.equal(oddFile(cue(1, T1, 'א'.repeat(2000))), false);
  assert.equal(oddFile(cue(1, T1, 'א'.repeat(2001))), true);
  assert.equal(oddFile(`1\r${T1}\r${HELLO}.\r`), true);
  assert.equal(oddFile(`1\r\n${T1}\r\n${HELLO}.\r\n`), false);
});

test('the time a line takes grows with its length and no faster: 200,000 full stops, spaces or tags in one line are written within two seconds', () => {
  const n = 200_000;
  const shapes = [`א${'.'.repeat(n)}א`, `א${' '.repeat(n)}א`, `${'<i>'.repeat(n)}א`, `א${'</i>'.repeat(n)}`, `${'.'.repeat(n)}א${' .'.repeat(n / 2)}`];
  for (const line of shapes)
    for (const v of ['A', 'B', 'C', 'D'] as const) {
      const from = Date.now();
      const out = writeVariant(cue(1, T1, line), v);
      assert.ok(Date.now() - from < 2000, `${v}: ${Date.now() - from} ms for a line that begins ${JSON.stringify(line.slice(0, 8))}`);
      assert.equal(out.counts.changed + out.counts.left, 1);
    }
});

test('bytes that are not UTF-8 are not read: an older Hebrew encoding, a two-byte encoding', () => {
  assert.equal(decodeStrict(Buffer.from(`\uFEFF1\r\n${T1}\r\n${HELLO}.\r\n`, 'utf8')), `\uFEFF1\r\n${T1}\r\n${HELLO}.\r\n`);
  // Windows-1255: Hebrew letters are single bytes from 0xE0.
  assert.equal(decodeStrict(Buffer.from([0x31, 0x0a, 0xf9, 0xec, 0xe5, 0xed, 0x2e, 0x0a])), null);
  assert.equal(decodeStrict(Buffer.from(`\uFEFF${HELLO}`, 'utf16le')), null);
});

test('the four files are named after the video, with the letter and the way before the language, and only such names are trial names', () => {
  const names = VARIANTS.map((v) => trialFileName('Lumen Fall (2026).mkv', v.letter));
  assert.deepEqual(names, ['Lumen Fall (2026).trial-A-wrap.he.srt', 'Lumen Fall (2026).trial-B-isolate.he.srt', 'Lumen Fall (2026).trial-C-moved.he.srt', 'Lumen Fall (2026).trial-D-plain.he.srt']);
  assert.deepEqual(VARIANTS.map((v) => trialLabel(v.letter)), ['trial-A-wrap', 'trial-B-isolate', 'trial-C-moved', 'trial-D-plain']);
  for (const n of names) assert.ok(isTrialName(n), n);
  for (const n of ['Lumen Fall (2026).he.srt', 'Lumen Fall (2026).he.forced.srt', 'Lumen Fall (2026).trial-A-wrap.en.srt', 'Lumen Fall (2026).trial-E-wrap.he.srt', 'Trial-A-wrap (2026).he.srt', 'Lumen Fall (2026).trial-A-wrap.he.srt.bak'])
    assert.ok(!isTrialName(n), n);
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rtltrial-'));

test('a trial file is written whole: through a temporary file in the same folder, and nothing of it stays', () => {
  const d = tmp();
  const f = path.join(d, 'Lumen Fall (2026).trial-A-wrap.he.srt');
  writeWhole(f, `${RLE}${HELLO}.${PDF}\n`);
  assert.equal(fs.readFileSync(f, 'utf8'), `${RLE}${HELLO}.${PDF}\n`);
  assert.deepEqual(fs.readdirSync(d), ['Lumen Fall (2026).trial-A-wrap.he.srt']);
  // A folder that is not there is never made: the write fails and leaves nothing.
  const gone = path.join(d, 'no such folder', 'x.trial-A-wrap.he.srt');
  assert.throws(() => writeWhole(gone, 'x'));
  assert.ok(!fs.existsSync(path.dirname(gone)));
});

test('the tidy of Hebrew subtitle files never touches a trial file, in either mode, though each trial file is written another way on purpose', async () => {
  const d = tmp();
  const text = cue(1, T1, `${RLI}${HELLO}.${PDI}`);
  const names = VARIANTS.map((v) => trialFileName('Lumen Fall (2026).mkv', v.letter));
  for (const n of names) fs.writeFileSync(path.join(d, n), text);
  fs.writeFileSync(path.join(d, 'Lumen Fall (2026).he.srt'), text);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(path.join(d, 'Lumen Fall (2026).he.srt'), old, old);
  // The folder's pass takes the title's own Hebrew file and none of the trial's.
  assert.deepEqual(fs.readdirSync(d).filter(hebrewSrtName), ['Lumen Fall (2026).he.srt']);
  for (const want of ['wrap', 'off'] as const)
    for (const n of names) {
      assert.deepEqual(await tidyFile(path.join(d, n), want, { there: () => true }), { end: 'trial' }, n);
      assert.equal(fs.readFileSync(path.join(d, n), 'utf8'), text, n);
    }
  assert.equal((await tidyFile(path.join(d, 'Lumen Fall (2026).he.srt'), 'wrap', { there: () => true })).end, 'changed');
});

test('the file-name fix leaves a trial file under its own name, also after the video got another name', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'Lumen Fall (2026) - Bluray-1080p.mkv'), '');
  fs.writeFileSync(path.join(d, 'Lumen Fall (2026).trial-C-moved.he.srt'), 'x');
  fs.writeFileSync(path.join(d, 'Lumen.Fall.2026.HEB.srt'), 'y');
  alignSubtitles(d);
  assert.deepEqual(fs.readdirSync(d).sort(), ['Lumen Fall (2026) - Bluray-1080p.he.srt', 'Lumen Fall (2026) - Bluray-1080p.mkv', 'Lumen Fall (2026).trial-C-moved.he.srt']);
});
