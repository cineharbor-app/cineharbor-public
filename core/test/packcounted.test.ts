import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packcounted-'));
const { countedSeasons, forgetTorrentFiles, torrentFilesIfKnown, torrentFilesOnce } = await import('../src/engines/packcounted.ts');

// A pack that counts a two-part story as one file (Dec 9): its own files tell it; its file list is read once. Names are made up.

const H = 'd4'.repeat(20);
const TITLES = ['Homecoming (1)', 'Homecoming (2)', 'Low Tide', 'Paper Boats', 'The Ferry', 'North Wind', 'Glass Hour', 'Old Maps', 'Second Shift', 'The Orchard', 'Night Bus', 'Cold Harbor', 'Open Water', 'The Long Way', 'Signal Fire', 'Last Light'];
const EPS = TITLES.map((title, i) => ({ id: 101 + i, seasonNumber: 1, episodeNumber: i + 1, title }));
const fileName = (n: number) => `Made.Up.Show.S01E${String(n).padStart(2, '0')}.iNTERNAL.480p.WEB.x264-GRP.mkv`;
const FILES = Array.from({ length: 15 }, (_, i) => ({ name: `Made.Up.Show.S01.iNTERNAL.480p.WEB.x264-GRP/${fileName(i + 1)}`, size: i === 0 ? 2000 : 1000 + i }));

test('a pack is read as counting a two-part story as one only when its own files say so for sure', () => {
  const files = FILES.map((f) => ({ name: f.name.split('/').pop()!, size: f.size, path: f.name }));
  assert.deepEqual(countedSeasons(files, EPS), [1]);
  // The first file no longer than the rest (the pack may simply lack its last episode), or a pack of every episode: not so.
  assert.deepEqual(countedSeasons(files.map((f, i) => ({ ...f, size: 1000 + i })), EPS), []);
  assert.deepEqual(countedSeasons([...files, { name: fileName(16), size: 1016, path: fileName(16) }], EPS), []);
});

test('a torrent\'s file list is asked once; one that did not answer tells nothing and is asked again a minute later', async () => {
  forgetTorrentFiles();
  let asked = 0;
  let fail = true;
  const qbit = { files: async () => (asked++, fail ? Promise.reject(new Error('timeout')) : FILES) };
  assert.equal(await torrentFilesOnce(qbit, H, 1000), null);
  assert.equal(await torrentFilesOnce(qbit, H, 30_000), null);
  assert.equal(asked, 1, 'not asked again within the minute');
  fail = false;
  assert.equal((await torrentFilesOnce(qbit, H, 70_000))?.length, 15);
  await torrentFilesOnce(qbit, H, 500_000);
  assert.equal(asked, 2, 'a list that was read is kept');
});

test('Home never waits for a pack\'s file list, asks for each once at a time, and stops asking for ten minutes when the download program is silent', async () => {
  forgetTorrentFiles();
  let asked = 0;
  let answer: (() => Promise<unknown>) = () => new Promise(() => {});
  const qbit = { files: async () => (asked++, answer() as Promise<{ name: string; size: number }[]>) };
  const A = 'a1'.repeat(20);
  const B = 'b2'.repeat(20);
  // Not known: null at once, and asked behind; a second look while that is under way asks nothing more.
  assert.equal(torrentFilesIfKnown(qbit, A, 1000), null);
  assert.equal(torrentFilesIfKnown(qbit, A, 2000), null);
  assert.equal(torrentFilesIfKnown(qbit, B, 2000), null);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(asked, 2, 'both asked for together, each once');
  // The download program refuses: nothing is asked from here for ten minutes, for any torrent.
  forgetTorrentFiles();
  asked = 0;
  answer = () => Promise.reject(new Error('down'));
  assert.equal(torrentFilesIfKnown(qbit, A, 1000), null);
  await new Promise((r) => setTimeout(r, 5));
  for (const at of [61_000, 300_000, 599_000]) assert.equal(torrentFilesIfKnown(qbit, B, at), null);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(asked, 1);
  answer = async () => FILES;
  assert.equal(torrentFilesIfKnown(qbit, B, 602_000), null);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(torrentFilesIfKnown(qbit, B, 603_000)?.length, 15);
});

