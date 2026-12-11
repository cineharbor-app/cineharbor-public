// The names Organize's file-name fix gives a subtitle file (alignSubtitles, organize/organizer.ts). Plex reads a
// sidecar's language from its NAME alone: `<video>.<language>[.forced].<ext>`. A file named "und", or with a part Plex
// does not know after the language, is listed as "Unknown", though the subtitle engine (which reads the text) calls
// it Hebrew: the owner then sees "Hebrew" in CineHarbor's window and "Unknown (SRT External)" on the TV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { alignSubtitles, looksHebrew } from '../src/organize/organizer.ts';
import { hebrewSrtName } from '../src/engines/rtl.ts';

const T = '00:00:12,000 --> 00:00:14,500';
const HEBREW = `1\n${T}\nשלום לכולם.\n\n2\n${T}\n- מה קרה?\n- כלום, OK.\n`;
const ENGLISH = `1\n${T}\nHello, all.\n\n2\n${T}\nWhat happened?\n`;
const folder = (files: Record<string, string | Buffer>) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-subnames-'));
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(d, n), c);
  return d;
};
const subs = (d: string) => fs.readdirSync(d).filter((n) => !n.endsWith('.mkv')).sort();

test('a subtitle file whose name tells no language and whose lines are Hebrew is named Hebrew, so Plex lists it as Hebrew and not as "Unknown"; one that is not Hebrew keeps "und"', () => {
  const d = folder({ 'Lumen Fall (2026) - Bluray-1080p.mkv': '', 'Lumen.Fall.2026.1080p.BluRay.x264-GRP.srt': HEBREW });
  alignSubtitles(d);
  assert.deepEqual(subs(d), ['Lumen Fall (2026) - Bluray-1080p.he.srt']);
  assert.equal(fs.readFileSync(path.join(d, 'Lumen Fall (2026) - Bluray-1080p.he.srt'), 'utf8'), HEBREW);
  const e = folder({ 'Lumen Fall (2026) - Bluray-1080p.mkv': '', 'Lumen.Fall.2026.1080p.BluRay.x264-GRP.srt': ENGLISH });
  alignSubtitles(e);
  assert.deepEqual(subs(e), ['Lumen Fall (2026) - Bluray-1080p.und.srt']);
});

test('a file is Hebrew by its lines only when it is text read as UTF-8 with Hebrew in at least a third of them: an old encoding, an image format and an English file with one Hebrew word are not', () => {
  const d = folder({
    'he.srt': HEBREW,
    'en.srt': ENGLISH,
    'mixed.srt': `1\n${T}\n${'Hello there.\n'.repeat(9)}שלום\n`,
    'old.srt': Buffer.concat([Buffer.from(`1\n${T}\n`), Buffer.from([0xf9, 0xec, 0xe5, 0xed, 0x0a])]),
    'pic.sup': HEBREW,
    'empty.srt': '',
  });
  assert.deepEqual(['he.srt', 'en.srt', 'mixed.srt', 'old.srt', 'pic.sup', 'empty.srt', 'gone.srt'].map((n) => looksHebrew(path.join(d, n))), [true, false, false, false, false, false, false]);
});

test('a second Hebrew file of one video gets its number before the language, which stays the last part before ".srt" where Plex looks for it; both names are ones the marks take for Hebrew', () => {
  const d = folder({ 'Lumen Fall (2026).mkv': '', 'Lumen Fall (2026).he.srt': HEBREW, 'Lumen.Fall.2026.heb.srt': HEBREW });
  alignSubtitles(d);
  const names = subs(d);
  assert.equal(names.length, 2);
  const second = names.find((n) => n !== 'Lumen Fall (2026).he.srt')!;
  assert.match(second, /^Lumen Fall \(2026\)\.\d+\.he\.srt$/);
  assert.ok(names.every(hebrewSrtName));
});

// Pass 2: three files of one language in one folder. The clash name was made from the clock, and only the first name
// was looked at: two clashes in one millisecond got one name, and the rename put one file over the other.
const frozen = <T>(fn: () => T): T => {
  const real = Date.now;
  Date.now = () => 1794880000000;
  try {
    return fn();
  } finally {
    Date.now = real;
  }
};
const texts = (d: string) => subs(d).map((n) => fs.readFileSync(path.join(d, n), 'utf8')).sort();

for (const [what, files] of [
  ['two Hebrew files whose names tell no language beside the video’s own Hebrew file', { 'Lumen Fall (2026).he.srt': `${HEBREW}a`, 'Lumen.Fall.2026.GRP.srt': `${HEBREW}b`, 'Lumen.Fall.2026.OTHER.srt': `${HEBREW}c` }],
  ['three English files', { 'Lumen Fall (2026).en.srt': `${ENGLISH}a`, 'Lumen.Fall.2026.eng.srt': `${ENGLISH}b`, 'Lumen.Fall.2026.english.srt': `${ENGLISH}c` }],
  ['".heb", ".hebrew" and ".he"', { 'Lumen Fall (2026).he.srt': `${HEBREW}a`, 'Lumen.Fall.heb.srt': `${HEBREW}b`, 'Lumen.Fall.hebrew.srt': `${HEBREW}c` }],
] as const)
  test(`three subtitle files of one language, renamed in the same millisecond, stay three files with their own text, each under a name of its own (${what})`, () => {
    const d = folder({ 'Lumen Fall (2026).mkv': '', ...files });
    const r = frozen(() => alignSubtitles(d));
    assert.equal(subs(d).length, 3);
    assert.deepEqual(texts(d), Object.values(files).sort());
    assert.ok(subs(d).every((n) => n.startsWith('Lumen Fall (2026).')), subs(d).join(' | '));
    assert.deepEqual(r, { left: 0 });
  });

test('a subtitle file for which no free name is found in a few tries stays where it is, under its own name, and the result says so: nothing is renamed onto a name that exists', () => {
  const taken: Record<string, string> = { 'Lumen Fall (2026).he.srt': `${HEBREW}0` };
  for (let n = 2; n <= 40; n++) taken[`Lumen Fall (2026).${n}.he.srt`] = `${HEBREW}${n}`;
  const d = folder({ 'Lumen Fall (2026).mkv': '', ...taken, 'Lumen.Fall.2026.heb.srt': `${HEBREW}mine` });
  const r = alignSubtitles(d);
  assert.deepEqual(r, { left: 1 });
  assert.equal(fs.readFileSync(path.join(d, 'Lumen.Fall.2026.heb.srt'), 'utf8'), `${HEBREW}mine`);
  for (const [n, c] of Object.entries(taken)) assert.equal(fs.readFileSync(path.join(d, n), 'utf8'), c, n);
});

test('a name held by a link that leads nowhere is taken: a second Hebrew file is not renamed onto it, the link stays, and the file gets the next name', () => {
  const d = folder({ 'Lumen Fall (2026).mkv': '', 'Lumen Fall (2026).he.srt': `${HEBREW}a`, 'Lumen.Fall.heb.srt': `${HEBREW}b` });
  fs.symlinkSync(path.join(d, 'nowhere.srt'), path.join(d, 'Lumen Fall (2026).2.he.srt'));
  assert.deepEqual(alignSubtitles(d), { left: 0 });
  assert.equal(fs.readlinkSync(path.join(d, 'Lumen Fall (2026).2.he.srt')), path.join(d, 'nowhere.srt'));
  assert.equal(fs.readFileSync(path.join(d, 'Lumen Fall (2026).3.he.srt'), 'utf8'), `${HEBREW}b`);
});

test('a name that cannot be looked at is not taken for free: the file is not renamed onto it', () => {
  const d = folder({ 'Lumen Fall (2026).mkv': '', 'Lumen Fall (2026).he.srt': `${HEBREW}a`, 'Lumen.Fall.heb.srt': `${HEBREW}b` });
  const real = fs.lstatSync;
  // Every candidate name answers as the disk does when it cannot say (an error that is not "no such file").
  (fs as { lstatSync: unknown }).lstatSync = (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p).includes('Lumen Fall (2026).') && String(p).endsWith('.he.srt') && !String(p).endsWith('(2026).he.srt')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return (real as (...a: unknown[]) => fs.Stats)(p, ...rest);
  };
  try {
    assert.deepEqual(alignSubtitles(d), { left: 1 });
  } finally {
    (fs as { lstatSync: unknown }).lstatSync = real;
  }
  assert.equal(fs.readFileSync(path.join(d, 'Lumen.Fall.heb.srt'), 'utf8'), `${HEBREW}b`);
  assert.equal(fs.readFileSync(path.join(d, 'Lumen Fall (2026).he.srt'), 'utf8'), `${HEBREW}a`);
});
