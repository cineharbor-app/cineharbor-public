// Hebrew subtitle files in an older encoding (engines/subencoding.ts, docs/STATE-MACHINES.md 9.8 "Older encodings"):
// told by Node's own decoder, converted to UTF-8 and marked by the one writer, their original bytes kept beside them.
// Real files in a temp folder, through the real writer (tidyFile): nothing of the file system is replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderScans, hebrewSrtName, tidyFile } from '../src/engines/rtl.ts';
import { decodeOld, originalNameOf, plainlyHebrew } from '../src/engines/subencoding.ts';

const RLE = String.fromCharCode(0x202b);
const PDF = String.fromCharCode(0x202c);
const T1 = '00:00:12,000 --> 00:00:14,500';
const T2 = '00:00:15,000 --> 00:00:17,000';
const TEXT = `1\r\n${T1}\r\nשלום לכולם, מה שלומכם?\r\nאני הולך הביתה עכשיו.\r\n\r\n2\r\n${T2}\r\n<i>זה לא הזמן — "בבקשה" ...</i>\r\n`;
const MARKED = `1\r\n${T1}\r\n${RLE}שלום לכולם, מה שלומכם?${PDF}\r\n${RLE}אני הולך הביתה עכשיו.${PDF}\r\n\r\n2\r\n${T2}\r\n<i>${RLE}זה לא הזמן — "בבקשה" ...${PDF}</i>\r\n`;
const NAME = 'Lumen Fall (2026).he.srt';

/** The text in Windows-1255, written byte by byte from its own table (letters at 0xE0-0xFA), not by the code under test. */
function cp1255(text: string): Buffer {
  const out: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c >= 0x05d0 && c <= 0x05ea) out.push(0xe0 + (c - 0x05d0));
    else if (c === 0x2014) out.push(0x97);
    else throw new Error(`not in the sample's table: ${ch}`);
  }
  return Buffer.from(out);
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ch-enc-'));
const there = () => true;
const put = (dir: string, name: string, content: string | Buffer) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old, old);
  return file;
};

test('a Windows-1255 Hebrew file is converted to UTF-8 and marked, and its original bytes are kept beside it, byte for byte: copying them back undoes the write exactly', async () => {
  const d = tmp();
  const old = cp1255(TEXT);
  const file = put(d, NAME, old);
  const r = await tidyFile(file, 'wrap', { there });
  assert.equal(r.end, 'changed');
  assert.equal(r.converted, 'windows-1255');
  assert.equal(fs.readFileSync(file, 'utf8'), MARKED);
  // The original, under a hidden name that no player or engine takes for a subtitle, is the very bytes that were there.
  const kept = originalNameOf(file, old);
  assert.ok(fs.readFileSync(kept).equals(old));
  assert.equal(hebrewSrtName(path.basename(kept)), false);
  assert.match(path.basename(kept), /^\.Lumen Fall \(2026\)\.he\.srt\.[0-9a-f]{10}\.cineharbor-orig$/);
  assert.equal(fs.statSync(kept).mode & 0o777, fs.statSync(file).mode & 0o777);
  assert.deepEqual(fs.readdirSync(d).sort(), [path.basename(kept), NAME].sort());
  // The undo: the kept bytes put back are the file as it came.
  fs.copyFileSync(kept, file);
  assert.ok(fs.readFileSync(file).equals(old));
});

test('a converted file is right at the next tidy: it is not written again, and its kept original stays as it is', async () => {
  const d = tmp();
  const old = cp1255(TEXT);
  const file = put(d, NAME, old);
  assert.equal((await tidyFile(file, 'wrap', { there })).end, 'changed');
  const kept = originalNameOf(file, old);
  const old2 = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old2, old2);
  const before = `${fs.statSync(file).mtimeMs} ${fs.statSync(kept).mtimeMs}`;
  assert.equal((await tidyFile(file, 'wrap', { there })).end, 'right');
  assert.equal(`${fs.statSync(file).mtimeMs} ${fs.statSync(kept).mtimeMs}`, before);
});

test('with the marks off an old-encoding file is converted too (it is what makes it readable), with no mark, and its original kept', async () => {
  const d = tmp();
  const old = cp1255(TEXT);
  const file = put(d, NAME, old);
  const r = await tidyFile(file, 'off', { there });
  assert.deepEqual([r.end, r.converted], ['changed', 'windows-1255']);
  assert.equal(fs.readFileSync(file, 'utf8'), TEXT);
  assert.ok(fs.readFileSync(originalNameOf(file, old)).equals(old));
});

test('ISO-8859-8 and UTF-16 with its byte-order mark are told too; UTF-16 needs no Hebrew to be told', async () => {
  // A no-break space and the double low line of ISO-8859-8 (0xDF), which Windows-1255 does not have.
  const iso = Buffer.concat([cp1255(`1\n${T1}\nשלום לכולם, מה שלומכם?`), Buffer.from([0xa0, 0xdf, 0x0a])]);
  assert.equal(decodeOld(iso)?.from, 'iso-8859-8');
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(TEXT, 'utf16le')]);
  assert.deepEqual(decodeOld(le), { text: TEXT, from: 'utf-16le' });
  const be = Buffer.from(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`1\n${T1}\nHello.\n`, 'utf16le')]).swap16());
  assert.deepEqual(decodeOld(be), { text: `1\n${T1}\nHello.\n`, from: 'utf-16be' });
  const d = tmp();
  const file = put(d, NAME, le);
  const r = await tidyFile(file, 'wrap', { there });
  assert.deepEqual([r.end, r.converted], ['changed', 'utf-16le']);
  assert.equal(fs.readFileSync(file, 'utf8'), MARKED);
  assert.ok(fs.readFileSync(originalNameOf(file, le)).equals(le));
});

test('what is not plainly Hebrew is never guessed: a Latin file in a Western code page, a file of mixed encodings and a short one stay as they are, with no copy made', async () => {
  // French in Windows-1252: é (0xE9) and è (0xE8) read as Hebrew letters glued to Latin ones.
  const french = Buffer.from(`1\n${T1}\nC'est l'été, déjà. Très bien, voilà le café et la crème.\n`, 'latin1');
  // UTF-8 Hebrew with one Windows-1255 line in it.
  const mixed = Buffer.concat([Buffer.from(`1\n${T1}\nשלום לכולם, מה שלומכם?\n`), cp1255('אני הולך הביתה עכשיו.\n')]);
  // "שלום." alone: too little to tell.
  const short = Buffer.concat([Buffer.from(`1\n${T1}\n`), Buffer.from([0xf9, 0xec, 0xe5, 0xed, 0x2e, 0x0a])]);
  // DOS Hebrew (letters at 0x80-0x9A): read as Windows-1255 it is punctuation and signs.
  const dos = Buffer.from([...Buffer.from(`1\n${T1}\n`), ...[...'שלום לכולם מה שלומכם'].map((c) => (c === ' ' ? 0x20 : 0x80 + c.codePointAt(0)! - 0x05d0)), 0x0a]);
  for (const [name, bytes] of [['french', french], ['mixed', mixed], ['short', short], ['dos', dos]] as const) {
    assert.equal(decodeOld(bytes), null, name);
    const d = tmp();
    const file = put(d, NAME, bytes);
    const r = await tidyFile(file, 'wrap', { there });
    assert.equal(r.end, 'notUtf8', name);
    assert.ok(fs.readFileSync(file).equals(bytes), name);
    assert.deepEqual(fs.readdirSync(d), [NAME], name);
  }
  assert.equal(plainlyHebrew(TEXT), true);
});

test('the original is never lost: a link or a folder planted under the kept name stops the conversion, and a copy a stop cut short is written again whole before the file is replaced', async () => {
  for (const planted of ['link', 'folder'] as const) {
    const d = tmp();
    const old = cp1255(TEXT);
    const file = put(d, NAME, old);
    const kept = originalNameOf(file, old);
    const target = put(d, 'elsewhere.txt', 'not yours');
    if (planted === 'link') fs.symlinkSync(target, kept);
    else fs.mkdirSync(kept);
    const told: string[] = [];
    const r = await tidyFile(file, 'wrap', { there, beforeWrite: () => void told.push('before'), writeFailed: () => void told.push('failed') });
    assert.equal(r.end, 'failed', planted);
    assert.ok(fs.readFileSync(file).equals(old), planted);
    assert.equal(fs.readFileSync(target, 'utf8'), 'not yours', planted);
    // What was told before the write was taken back; no temporary file stays.
    assert.deepEqual(told, ['before', 'failed'], planted);
    assert.ok(!fs.readdirSync(d).some((n) => n.endsWith('.cineharbor-tmp')), planted);
  }
  const d = tmp();
  const old = cp1255(TEXT);
  const file = put(d, NAME, old);
  const kept = originalNameOf(file, old);
  fs.writeFileSync(kept, old.subarray(0, 10));
  assert.equal((await tidyFile(file, 'wrap', { there })).end, 'changed');
  assert.ok(fs.readFileSync(kept).equals(old));
});

test('the folder’s pass converts an old-encoding Hebrew file, and the kept original is never taken for a Hebrew file of the folder', async () => {
  const d = tmp();
  const old = cp1255(TEXT);
  put(d, NAME, old);
  const scans = folderScans({ hostFolder: () => d, there: () => true, want: () => 'wrap', askPlex: async () => {}, log: () => {} });
  await scans.fixAndScan('movie', '/data/Movies/Lumen Fall (2026)');
  assert.equal(fs.readFileSync(path.join(d, NAME), 'utf8'), MARKED);
  const names = fs.readdirSync(d);
  assert.equal(names.length, 2);
  assert.deepEqual(names.filter(hebrewSrtName), [NAME]);
});
