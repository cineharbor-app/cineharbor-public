// The one writer of a Hebrew subtitle file (tidyFile, engines/rtl.ts) and the folder's pass built on it, over real
// files in a temp folder. The disk's question is a function the test replaces: on the test machine every folder is
// "there".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RECENT_MS, TEMP_STALE_MS, folderScans, markText, tidyFile, tidyFileInTime } from '../src/engines/rtl.ts';

const RLE = String.fromCharCode(0x202b);
const PDF = String.fromCharCode(0x202c);
const RLM = String.fromCharCode(0x200f);
const BOM = String.fromCharCode(0xfeff);
const ANY_MARK = new RegExp(`[${[0x200e, 0x200f, 0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((c) => String.fromCharCode(c)).join('')}]`);
const T1 = '00:00:12,000 --> 00:00:14,500';
const PLAIN = `1\n${T1}\nשלום לכולם.\nמה קרה?\n`;
const WRAPPED = `1\n${T1}\n${RLE}שלום לכולם.${PDF}\n${RLE}מה קרה?${PDF}\n`;
// As the translator leaves a cue: one pair around the whole cue, open across the line break.
const TRANSLATED = `1\n${T1}\n${RLE}שלום לכולם.\nמה קרה?${PDF}\n`;
const NAME = 'Lumen Fall (2026).he.srt';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ch-tidy-'));
const there = () => true;
/** A file made an hour ago, so that a write shows in its time. */
const put = (dir: string, name: string, content: string | Buffer) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old, old);
  return file;
};
const stamp = (file: string) => `${fs.statSync(file).mtimeMs} ${fs.readFileSync(file).toString('hex')}`;
/** A tidy's answer without what it tells of the file afterwards (its size and time, for the memory of what was judged). */
const endOf = async (r: ReturnType<typeof tidyFile>) => {
  const { size: _s, mtimeMs: _m, hebrew: _h, ...rest } = await r;
  return rest;
};
const tmpOf = (file: string) => path.join(path.dirname(file), `.${path.basename(file)}.cineharbor-tmp`);

test('a file is replaced whole: the new text is written under a temporary name in the same folder and renamed over it, and nothing of the temporary file stays', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  let seen: string[] = [];
  const r = await tidyFile(file, 'wrap', { there, beforeWrite: () => void (seen = fs.readdirSync(d)) });
  assert.deepEqual(r, { end: 'changed', from: Buffer.byteLength(PLAIN), to: Buffer.byteLength(WRAPPED), hebrew: 2, size: Buffer.byteLength(WRAPPED), mtimeMs: fs.statSync(file).mtimeMs });
  assert.equal(fs.readFileSync(file, 'utf8'), WRAPPED);
  // Right before the write only the file itself is there; after it, again only the file.
  assert.deepEqual(seen, [NAME]);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('a file that is already right is not written: its time and its bytes stay, in both modes', async () => {
  const d = tmp();
  const wrapped = put(d, NAME, WRAPPED);
  const plain = put(d, 'Other (2026).he.srt', PLAIN);
  const before = [stamp(wrapped), stamp(plain)];
  assert.deepEqual(await endOf(tidyFile(wrapped, 'wrap', { there })), { end: 'right' });
  assert.deepEqual(await endOf(tidyFile(plain, 'off', { there })), { end: 'right' });
  assert.deepEqual([stamp(wrapped), stamp(plain)], before);
});

test('taking the marks out writes the file with no direction mark in it, and the same file marked again is what it was', async () => {
  const d = tmp();
  const file = put(d, NAME, WRAPPED);
  assert.equal((await tidyFile(file, 'off', { there })).end, 'changed');
  assert.equal(fs.readFileSync(file, 'utf8'), PLAIN);
  assert.ok(!ANY_MARK.test(fs.readFileSync(file, 'utf8')));
  // (A minute later: a file written just now is left alone for a minute.)
  assert.equal((await tidyFile(file, 'wrap', { there, now: () => Date.now() + 61_000 })).end, 'changed');
  assert.equal(fs.readFileSync(file, 'utf8'), WRAPPED);
});

test('with the disk away, or when that cannot be told, nothing is read or written and no folder is made', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const before = stamp(file);
  for (const answer of [false, null]) assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there: () => answer })), { end: 'away' });
  // A folder that is not there (the empty place a disk leaves behind) is never made.
  const gone = path.join(d, 'no such folder', NAME);
  assert.deepEqual(await endOf(tidyFile(gone, 'wrap', { there: () => false })), { end: 'away' });
  assert.ok(!fs.existsSync(path.dirname(gone)));
  assert.equal(stamp(file), before);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('a disk that drops off between the read and the write leaves the file as it was: the question is asked again right before the write', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const before = stamp(file);
  let asked = 0;
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there: () => ++asked === 1 })), { end: 'away' });
  assert.equal(asked, 2);
  assert.equal(stamp(file), before);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('a file that changed between the read and the rename is left as the other writer made it, and the temporary file is removed', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const other = `1\n${T1}\nקובץ אחר.\n`;
  // Somebody else (the subtitle engine) puts another file there in the moment before the write.
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there, beforeWrite: () => fs.writeFileSync(file, other) })), { end: 'busy' });
  assert.equal(fs.readFileSync(file, 'utf8'), other);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('a file that is not UTF-8 and whose encoding cannot be told (a few bytes of an older one: too little to tell) is never written, and is told apart from an unusual file', async () => {
  const d = tmp();
  // "שלום." in Windows-1255, between a time line and a line end.
  const old = Buffer.concat([Buffer.from(`1\n${T1}\n`), Buffer.from([0xf9, 0xec, 0xe5, 0xed, 0x2e, 0x0a])]);
  const file = put(d, NAME, old);
  const before = stamp(file);
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there })), { end: 'notUtf8' });
  assert.equal(stamp(file), before);
});

test('an unusual file is left alone: a line of more than 2,000 characters, line ends of a carriage return alone, more than 5 MB, or a link in the file’s place', async () => {
  const d = tmp();
  const long = put(d, 'a.he.srt', `1\n${T1}\n${'שלום '.repeat(500)}\n`);
  const cr = put(d, 'b.he.srt', `1\r${T1}\rשלום.\r`);
  const big = put(d, 'c.he.srt', Buffer.concat([Buffer.from(PLAIN), Buffer.alloc(5 * 1024 * 1024, 0x0a)]));
  const target = put(d, 'target.txt', PLAIN);
  const link = path.join(d, 'd.he.srt');
  fs.symlinkSync(target, link);
  const before = [long, cr, big, target].map(stamp);
  for (const f of [long, cr, big, link]) assert.deepEqual(await endOf(tidyFile(f, 'wrap', { there })), { end: 'odd' }, f);
  assert.deepEqual([long, cr, big, target].map(stamp), before);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('a file that is not there is said as that and nothing is made; a file of the punctuation trial is never written, in either mode', async () => {
  const d = tmp();
  assert.deepEqual(await endOf(tidyFile(path.join(d, NAME), 'wrap', { there })), { end: 'missing' });
  const trial = put(d, 'Lumen Fall (2026).trial-D-plain.he.srt', PLAIN);
  const marked = put(d, 'Lumen Fall (2026).trial-A-wrap.he.srt', WRAPPED);
  const before = [stamp(trial), stamp(marked)];
  assert.deepEqual(await endOf(tidyFile(trial, 'wrap', { there })), { end: 'trial' });
  assert.deepEqual(await endOf(tidyFile(marked, 'off', { there })), { end: 'trial' });
  assert.deepEqual([stamp(trial), stamp(marked)], before);
  assert.equal(fs.readdirSync(d).length, 2);
});

test('a byte-order mark and Windows line ends are written back as they were, and the size told is the size on the disk', async () => {
  const d = tmp();
  const src = `${BOM}1\r\n${T1}\r\nשלום לכולם.\r\n`;
  const file = put(d, NAME, src);
  const r = await endOf(tidyFile(file, 'wrap', { there }));
  const bytes = fs.readFileSync(file);
  assert.deepEqual(r, { end: 'changed', from: Buffer.byteLength(src), to: bytes.length });
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(bytes.toString('utf8'), `${BOM}1\r\n${T1}\r\n${RLE}שלום לכולם.${PDF}\r\n`);
});

test('a subtitle file that shares its bytes with a download still being seeded (a hard link) leaves the download’s copy exactly as it was', async () => {
  const d = tmp();
  const seeded = put(d, 'release.srt', PLAIN);
  const file = path.join(d, NAME);
  fs.linkSync(seeded, file);
  const before = stamp(seeded);
  assert.equal((await tidyFile(file, 'wrap', { there })).end, 'changed');
  assert.equal(fs.readFileSync(file, 'utf8'), WRAPPED);
  assert.equal(stamp(seeded), before);
});

test('a file changed within the last minute is left for later: whoever is writing it may not be done; once the minute has passed it is written', async () => {
  const d = tmp();
  const file = path.join(d, NAME);
  fs.writeFileSync(file, PLAIN);
  const before = stamp(file);
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there })), { end: 'recent' });
  assert.equal(stamp(file), before);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
  // The same file, looked at a minute and a second later.
  const later = Date.now() + RECENT_MS + 1000;
  assert.equal((await tidyFile(file, 'wrap', { there, now: () => later })).end, 'changed');
  assert.equal(fs.readFileSync(file, 'utf8'), WRAPPED);
});

test('a temporary file left by a write Core did not finish is removed once it is ten minutes old, and the file is written; a newer one waits its time', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  fs.writeFileSync(tmpOf(file), 'half a file');
  // A minute old: a write may still be going on. The file waits, and the temporary file is not touched.
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there })), { end: 'busy' });
  assert.equal(fs.readFileSync(tmpOf(file), 'utf8'), 'half a file');
  assert.equal(fs.readFileSync(file, 'utf8'), PLAIN);
  const old = new Date(Date.now() - TEMP_STALE_MS - 1000);
  fs.utimesSync(tmpOf(file), old, old);
  assert.equal((await tidyFile(file, 'wrap', { there })).end, 'changed');
  assert.equal(fs.readFileSync(file, 'utf8'), WRAPPED);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('the temporary file is made anew and never through a link: a link or a folder planted under its name is not followed, not removed, and the file waits', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const victim = put(d, 'victim.txt', 'not ours');
  fs.symlinkSync(victim, tmpOf(file));
  const old = new Date(Date.now() - TEMP_STALE_MS - 1000);
  fs.lutimesSync(tmpOf(file), old, old);
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there })), { end: 'busy' });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'not ours');
  assert.ok(fs.lstatSync(tmpOf(file)).isSymbolicLink());
  assert.equal(fs.readFileSync(file, 'utf8'), PLAIN);
  // A folder under the name: the same.
  fs.unlinkSync(tmpOf(file));
  fs.mkdirSync(tmpOf(file));
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there })), { end: 'busy' });
  assert.ok(fs.lstatSync(tmpOf(file)).isDirectory());
  // And one that appears in the instant before the write (after the look at the name): the write refuses it.
  fs.rmdirSync(tmpOf(file));
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there, beforeWrite: () => fs.symlinkSync(victim, tmpOf(file)) })), { end: 'busy' });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'not ours');
  assert.equal(fs.readFileSync(file, 'utf8'), PLAIN);
});

test('the written file keeps the old file’s permission bits, and its owner where Core may give it', async () => {
  const d = tmp();
  for (const mode of [0o640, 0o600, 0o664, 0o444]) {
    const file = put(d, `m${mode}.he.srt`, PLAIN);
    fs.chmodSync(file, mode);
    assert.equal((await tidyFile(file, 'wrap', { there })).end, 'changed', mode.toString(8));
    assert.equal(fs.statSync(file).mode & 0o777, mode, mode.toString(8));
  }
  // The owner: only where the test may give a file away (it runs as root on the build machine, not on a Mac).
  if (process.getuid?.() === 0) {
    const file = put(d, 'owner.he.srt', PLAIN);
    fs.chownSync(file, 1234, 2345);
    assert.equal((await tidyFile(file, 'wrap', { there })).end, 'changed');
    assert.deepEqual([fs.statSync(file).uid, fs.statSync(file).gid], [1234, 2345]);
  }
});

test('a file deleted between the read and the write is said as gone: it stays deleted and no temporary file is left', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there, beforeWrite: () => fs.unlinkSync(file) })), { end: 'gone' });
  assert.deepEqual(fs.readdirSync(d), []);
});

test('the size to come is told before the write (intent first), and taken back when the write does not happen', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const told: string[] = [];
  const parts = {
    there,
    beforeWrite: (from: number, to: number) => void told.push(`before ${from} ${to} ${fs.readFileSync(file, 'utf8') === PLAIN ? 'not written yet' : 'WRITTEN'}`),
    writeFailed: (from: number, to: number) => void told.push(`failed ${from} ${to}`),
  };
  assert.equal((await tidyFile(file, 'wrap', parts)).end, 'changed');
  assert.deepEqual(told, [`before ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)} not written yet`]);
  // A write that does not happen: the disk drops off right after the telling.
  const second = put(d, 'Other (2026).he.srt', PLAIN);
  told.length = 0;
  let asked = 0;
  assert.deepEqual(await endOf(tidyFile(second, 'wrap', { ...parts, there: () => ++asked === 1, beforeWrite: (from, to) => void told.push(`before ${from} ${to}`) })), { end: 'away' });
  assert.deepEqual(told, [`before ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)}`, `failed ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)}`]);
  // A file already right announces nothing.
  told.length = 0;
  await tidyFile(file, 'wrap', parts);
  assert.deepEqual(told, []);
});

test('a file whose place is not in the library is not even looked at; a "not now" right before the write leaves the file as it is', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const before = stamp(file);
  let asked = 0;
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { ours: () => false, there: () => (asked++, true) })), { end: 'outside' });
  assert.equal(asked, 0);
  assert.deepEqual(await endOf(tidyFile(file, 'wrap', { there, go: () => false })), { end: 'held' });
  assert.equal(stamp(file), before);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('a tidy tells how many Hebrew lines the file holds: a file with none is right, and has nothing to mark', async () => {
  const d = tmp();
  const he = put(d, NAME, WRAPPED);
  const en = put(d, 'English.he.srt', `1\n${T1}\nHello.\n`);
  const empty = put(d, 'Empty.he.srt', '');
  assert.deepEqual([(await tidyFile(he, 'wrap', { there })).hebrew, (await tidyFile(en, 'wrap', { there })).hebrew, (await tidyFile(empty, 'wrap', { there })).hebrew], [2, 0, 0]);
  assert.deepEqual([(await tidyFile(en, 'wrap', { there })).end, (await tidyFile(empty, 'wrap', { there })).end], ['right', 'right']);
});

test('a tidy that takes longer than its limit counts as busy, and writes nothing after the limit has passed', async () => {
  const d = tmp();
  // A big file: reading and working it takes far longer than a millisecond.
  const big = `1\n${T1}\n${'שלום לכולם.\n'.repeat(180_000)}`;
  const file = put(d, NAME, big);
  const before = stamp(file);
  assert.deepEqual(await tidyFileInTime(file, 'wrap', { there }, 1), { end: 'busy', late: true });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(stamp(file), before);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
  fs.rmSync(d, { recursive: true, force: true });
});

/** The folder's pass over a temp folder: what Plex was asked, and the scans written down before a write. */
function folder(want: () => 'wrap' | 'off' = () => 'wrap', thereNow: () => boolean | null = there) {
  const d = tmp();
  const asked: string[] = [];
  const owed: string[] = [];
  const logs: string[] = [];
  const scans = folderScans({ hostFolder: () => d, there: thereNow, want, askPlex: async (_k, f) => void asked.push(f), oweScan: (f) => void owed.push(f), log: (l) => void logs.push(l) });
  return { d, asked, owed, logs, scans };
}

test('two rounds over one folder: the first writes its Hebrew files, the second writes nothing and asks Plex for nothing, so two writers cannot keep each other going', async () => {
  const { d, asked, owed, scans } = folder();
  const he = put(d, NAME, TRANSLATED);
  const older = put(d, 'Lumen Fall (2026).he.forced.srt', `1\n${T1}\n${RLM}שלום לכולם.${RLM}\n`);
  const en = put(d, 'Lumen Fall (2026).en.srt', `1\n${T1}\nHello.\n`);
  const enBefore = stamp(en);
  await scans.fixAndScan('movie', '/data/Movies/Lumen Fall (2026)', true);
  assert.equal(fs.readFileSync(he, 'utf8'), WRAPPED);
  assert.equal(fs.readFileSync(older, 'utf8'), `1\n${T1}\n${RLE}שלום לכולם.${PDF}\n`);
  assert.deepEqual(asked, [d]);
  // The scan was written down before the first file was written (a restart in between loses nothing).
  assert.deepEqual(owed, [d]);
  const after = [stamp(he), stamp(older)];
  await scans.fixAndScan('movie', '/data/Movies/Lumen Fall (2026)', true);
  assert.deepEqual([stamp(he), stamp(older)], after);
  assert.deepEqual(asked, [d]);
  assert.deepEqual(owed, [d]);
  assert.equal(stamp(en), enBefore);
});

test('the subtitle engine puts its own file back (no marks): the next round marks it once, and the round after that writes nothing', async () => {
  const { d, asked, scans } = folder();
  const he = put(d, NAME, PLAIN);
  await scans.fixAndScan('movie', '/data/x', true);
  // The engine's upgrade: the same path, a file with no marks.
  put(d, NAME, `1\n${T1}\nכתובית טובה יותר.\n`);
  await scans.fixAndScan('movie', '/data/x', true);
  assert.equal(fs.readFileSync(he, 'utf8'), `1\n${T1}\n${RLE}כתובית טובה יותר.${PDF}\n`);
  const after = stamp(he);
  await scans.fixAndScan('movie', '/data/x', true);
  assert.equal(stamp(he), after);
  assert.equal(asked.length, 2);
});

test('with the marks switched off, the folder’s pass takes the translator’s marks out of a new file and adds none', async () => {
  const { d, scans } = folder(() => 'off');
  const he = put(d, NAME, TRANSLATED);
  await scans.fixAndScan('movie', '/data/x');
  assert.equal(fs.readFileSync(he, 'utf8'), PLAIN);
  assert.equal(markText(PLAIN, 'off'), PLAIN);
});

test('a scan asked after a change (a download, a delete) still asks Plex when no file needed writing; with the folder’s disk away nothing is read and Plex is not asked', async () => {
  const a = folder();
  put(a.d, NAME, WRAPPED);
  await a.scans.fixAndScan('movie', '/data/x');
  assert.deepEqual(a.asked, [a.d]);
  const b = folder(() => 'wrap', () => false);
  const file = put(b.d, NAME, PLAIN);
  const before = stamp(file);
  await b.scans.fixAndScan('movie', '/data/x');
  assert.equal(stamp(file), before);
  assert.deepEqual(b.asked, []);
});

test('no file is written while a timing act of that file is out; the other Hebrew files of the folder are, and the timing machine is told each one’s sizes by the path the engines see', async () => {
  const d = tmp();
  const told: string[] = [];
  const scans = folderScans({
    hostFolder: () => d,
    there,
    want: () => 'wrap',
    askPlex: async () => {},
    log: () => {},
    timing: { actOut: (p) => p === `/data/Movies/x/${NAME}`, rewritten: (p, from, to) => void told.push(`${p} ${from} ${to}`) },
  });
  const busy = put(d, NAME, PLAIN);
  const free = put(d, 'Lumen Fall (2026).he.forced.srt', PLAIN);
  const before = stamp(busy);
  await scans.fixAndScan('movie', '/data/Movies/x');
  assert.equal(stamp(busy), before);
  assert.equal(fs.readFileSync(free, 'utf8'), WRAPPED);
  assert.deepEqual(told, [`/data/Movies/x/Lumen Fall (2026).he.forced.srt ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)}`]);
});

test('the folder’s pass touches nothing outside the library: a folder the guard refuses is not read and Plex is not asked, and a file the guard refuses is left beside the ones it takes', async () => {
  const d = tmp();
  const asked: string[] = [];
  let outside = 0;
  const base = { there, want: () => 'wrap' as const, askPlex: async (_k: string, f: string) => void asked.push(f), outside: () => void outside++, log: () => {} };
  const file = put(d, NAME, PLAIN);
  const before = stamp(file);
  // The folder itself is not in the library (a torrent's folder under the downloads folder).
  assert.equal(await folderScans({ ...base, hostFolder: () => null }).fixAndScan('movie', '/data/.downloads/Some.Torrent'), 'outside');
  assert.equal(stamp(file), before);
  assert.deepEqual([asked, outside], [[], 1]);
  // The folder is, one file of it is not.
  const other = put(d, 'Lumen Fall (2026).he.forced.srt', PLAIN);
  assert.equal(await folderScans({ ...base, hostFolder: () => d, ours: (f) => f !== file }).fixAndScan('movie', '/data/Movies/x'), 'done');
  assert.equal(stamp(file), before);
  assert.equal(fs.readFileSync(other, 'utf8'), WRAPPED);
  assert.equal(outside, 2);
});

test('a file the subtitle engine’s own list names as another language is left alone, whatever its name looks like; and the log line of a folder’s pass names no folder', async () => {
  const { d, logs, scans } = folder();
  const d2 = tmp();
  const title = put(d2, 'What Did He.srt', `1\n${T1}\n${RLM}Hello.${RLM}\n`);
  const before = stamp(title);
  const logs2: string[] = [];
  const byIndex = folderScans({ hostFolder: () => d2, there, want: () => 'wrap', askPlex: async () => {}, notHebrew: (p) => p === '/data/Movies/What Did He (2020)/What Did He.srt', log: (l) => void logs2.push(l) });
  // Its name ends ".He.srt", which the name rule takes for Hebrew: the engine's list knows better.
  await byIndex.fixAndScan('movie', '/data/Movies/What Did He (2020)');
  assert.equal(stamp(title), before);
  put(d, NAME, PLAIN);
  await scans.fixAndScan('movie', '/data/Movies/Lumen Fall (2026)');
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs.join('\n'), /Lumen|\/data|\/tmp|ch-tidy/);
  assert.match(logs[0], /1 file\(s\) of one folder marked line by line/);
});

test('the folder’s pass tells the timing machine each file’s size to come before the write, and takes it back for a write that did not happen', async () => {
  const d = tmp();
  const told: string[] = [];
  let drop = false;
  let asks = 0;
  const scans = folderScans({
    hostFolder: () => d,
    // The disk drops off right after the size was told (the second ask of the second file).
    there: () => !(drop && ++asks > 3),
    want: () => 'wrap',
    askPlex: async () => {},
    log: () => {},
    timing: { actOut: () => false, rewritten: (p, from, to) => void told.push(`will ${path.posix.basename(p)} ${from} ${to} ${fs.readFileSync(path.join(d, path.posix.basename(p)), 'utf8') === PLAIN ? 'before' : 'AFTER'}`), notRewritten: (p, from, to) => void told.push(`not ${path.posix.basename(p)} ${from} ${to}`) },
  });
  put(d, NAME, PLAIN);
  await scans.fixAndScan('movie', '/data/Movies/x');
  assert.deepEqual(told, [`will ${NAME} ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)} before`]);
  told.length = 0;
  drop = true;
  const second = put(d, 'Other.he.srt', PLAIN);
  await scans.fixAndScan('movie', '/data/Movies/x');
  assert.equal(fs.readFileSync(second, 'utf8'), PLAIN);
  assert.deepEqual(told.map((t) => t.split(' ')[0]), ['will', 'not']);
});

test('a "not now" that comes while the temporary file is being written is seen right before the rename: nothing is renamed, the temporary file is removed, and the size told is taken back', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const before = stamp(file);
  const told: string[] = [];
  // The first question (before the temporary file) says yes; then the caller's answer changes: a stop, or the tidy's
  // own time limit passing during the write.
  let stop = false;
  const r = await tidyFile(file, 'wrap', {
    there,
    go: () => !stop,
    beforeWrite: (from, to) => {
      told.push(`will ${from} ${to}`);
      stop = true;
    },
    writeFailed: (from, to) => void told.push(`not ${from} ${to}`),
  });
  assert.equal(r.end, 'held');
  assert.equal(stamp(file), before);
  assert.deepEqual(fs.readdirSync(d), [NAME]);
  assert.deepEqual(told, [`will ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)}`, `not ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)}`]);
});

test('a time limit that passes anywhere in a tidy never leaves a file written behind a "busy": of many tidies of a big file with limits spread over the work, each one answered "busy" left the file as it was, and each file written was answered "changed"', async () => {
  const d = tmp();
  const big = `1\n${T1}\n${'שלום לכולם.\n'.repeat(120_000)}`;
  let lateWrites = 0;
  let busy = 0;
  for (let i = 0; i < 40; i++) {
    const file = put(d, `f${i}.he.srt`, big);
    const before = stamp(file);
    const takenBack: number[] = [];
    let announced = 0;
    let ended!: () => void;
    const end = new Promise<void>((res) => (ended = res));
    const r = await tidyFileInTime(file, 'wrap', { there, beforeWrite: () => void announced++, writeFailed: () => void takenBack.push(1), ended: () => ended() }, 5 + i * 4);
    // Its real end, however slow the disk (a fixed 400 ms was too short on the build machine, 2 and 3 December 2026).
    await Promise.race([end, new Promise((_, no) => setTimeout(() => no(new Error(`limit ${5 + i * 4} ms: the tidy never said it ended`)), 60_000))]);
    if (r.end === 'changed') assert.notEqual(stamp(file), before);
    if (r.end !== 'busy') continue;
    busy++;
    if (stamp(file) !== before) lateWrites++;
    // Whatever it had announced was taken back.
    assert.equal(takenBack.length, announced, `limit ${5 + i * 4} ms`);
    assert.ok(!fs.existsSync(tmpOf(file)));
  }
  // (Big files: the folder is taken away again, the build machine's disk is small.)
  fs.rmSync(d, { recursive: true, force: true });
  assert.ok(busy > 0, 'no limit was short enough to pass during the work');
  assert.equal(lateWrites, 0);
});

test('a tidy whose time limit passes while it is already renaming answers what it really did: the file is written, and the answer is "changed", not "busy"', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  // The limit is used up in the instant before the rename, after both "may I?" were answered. It is long enough
  // (2 s) that a busy test machine cannot use it up before the rename is reached, which would test something else.
  const r = await tidyFileInTime(
    file,
    'wrap',
    {
      there,
      renaming: () => {
        const until = Date.now() + 2100;
        while (Date.now() < until);
      },
    },
    2000,
  );
  assert.equal(fs.readFileSync(file, 'utf8'), WRAPPED);
  assert.equal(r.end, 'changed');
  assert.deepEqual(fs.readdirSync(d), [NAME]);
});

test('a translation that just landed is marked at once, before Plex is asked to show it: the minute’s wait is only for a writer that may not be done', async () => {
  for (const writerDone of [true, false]) {
    const d = tmp();
    const file = path.join(d, NAME);
    // Written by the engine seconds ago, as a translation's end leaves it.
    fs.writeFileSync(file, TRANSLATED);
    const shown: string[] = [];
    const busy: string[] = [];
    const scans = folderScans({
      hostFolder: () => d,
      there: () => true,
      want: () => 'wrap',
      askPlex: async () => void shown.push(fs.readFileSync(file, 'utf8')),
      busy: (_k, f) => void busy.push(f),
      log: () => {},
    });
    await scans.fixAndScan('movie', '/data/Movies/Lumen Fall (2026)', false, false, writerDone);
    if (writerDone) {
      // What Plex is asked to show is the file with its marks.
      assert.deepEqual(shown, [WRAPPED]);
      assert.deepEqual(busy, []);
    } else {
      // Any other writer: the file waits its minute (it may be half written), and is owed.
      assert.equal(fs.readFileSync(file, 'utf8'), TRANSLATED);
      assert.deepEqual(busy, ['/data/Movies/Lumen Fall (2026)']);
    }
  }
});

test('a tidy answered "busy" while its temporary file is still being written takes back what it announced once that write ends, and the caller can wait for that end instead of guessing a time (3 December 2026: a slow disk took longer than the 400 ms a test waited)', async () => {
  const d = tmp();
  const file = put(d, NAME, PLAIN);
  const before = stamp(file);
  let announced = 0;
  const takenBack: number[] = [];
  let ended!: () => void;
  const end = new Promise<void>((r) => (ended = r));
  const r = await tidyFileInTime(
    file,
    'wrap',
    {
      there,
      // The step right before the write is slow (a disk that is slow to answer): the limit passes in the middle of it,
      // and the tidy goes on writing its temporary file after "busy" was answered.
      beforeWrite: () => {
        announced++;
        const until = Date.now() + 150;
        while (Date.now() < until);
      },
      writeFailed: () => void takenBack.push(1),
      ended: () => ended(),
    },
    50,
  );
  assert.equal(r.end, 'busy');
  await Promise.race([end, new Promise((_, no) => setTimeout(() => no(new Error('the tidy never said it ended')), 30_000))]);
  assert.equal(announced, 1);
  assert.equal(takenBack.length, 1, 'what it announced is taken back once its work ended');
  assert.equal(stamp(file), before, 'the file is as it was');
  assert.ok(!fs.existsSync(tmpOf(file)), 'no temporary file is left');
});
