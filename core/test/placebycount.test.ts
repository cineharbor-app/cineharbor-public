import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeStore } from './fakestore.ts';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-placebycount-'));
const { placeConfirm, placeProposal, PLACED_KEY } = await import('../src/engines/placebytitle.ts');
const { MANUAL_KEY } = await import('../src/engines/manualimport.ts');

// "Put each file in its own episode" for a pack whose names carry no title (Dec 9). The season has 16 episodes, the
// first two one story; the pack has 15 files, "…S01E01…" to "…S01E15…", the first twice as long: it counts the story as
// one. The season had been put right before; then the same pack came again and the shows engine imported its files
// E03-E15 by their numbers, over the right ones, and refused E01 and E02. Names are made up.

const H = 'c7'.repeat(20);
const DIR = '/data/.downloads/Made.Up.Show.S01.iNTERNAL.480p.WEB.x264-GRP';
const TITLES = ['Homecoming (1)', 'Homecoming (2)', 'Low Tide', 'Paper Boats', 'The Ferry', 'North Wind', 'Glass Hour', 'Old Maps', 'Second Shift', 'The Orchard', 'Night Bus', 'Cold Harbor', 'Open Water', 'The Long Way', 'Signal Fire', 'Last Light'];
const EPS = TITLES.map((title, i) => ({ id: 101 + i, seasonNumber: 1, episodeNumber: i + 1, title }));
const fileName = (n: number) => `Made.Up.Show.S01E${String(n).padStart(2, '0')}.iNTERNAL.480p.WEB.x264-GRP.mkv`;
// The pack's 15 files: the first holds both parts of the story.
const PACK: [string, number][] = Array.from({ length: 15 }, (_, i) => [fileName(i + 1), i === 0 ? 2000 : 1000 + i]);
const JOINED = 'Episode file on disk contains more episodes than this file contains';
// The library now: E01+E02 the joined file of the earlier, right placement (the same file as the pack's first);
// E03-E15 the pack's files of those numbers (each holds the next episode); E16 the earlier, right file (the pack's last).
const LIB = [{ id: 1, size: 2000 }, ...Array.from({ length: 13 }, (_, i) => ({ id: 3 + i, size: 1002 + i })), { id: 16, size: 1014 }];
const FILE_OF: Record<number, number> = Object.fromEntries(EPS.map((e) => [e.id, e.episodeNumber <= 2 ? 1 : e.episodeNumber]));

function engine(o: { pack?: [string, number][]; lib?: { id: number; size: number }[]; fileOf?: Record<number, number>; onPost?: () => void } = {}) {
  const posts: { name: string; importMode: string; files: { path: string; episodeIds: number[]; downloadId: string; releaseType: string }[] }[] = [];
  const fileOf = o.fileOf ?? FILE_OF;
  return {
    posts,
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: EPS.map((e) => ({ id: 900 + e.episodeNumber, downloadId: H.toUpperCase(), seriesId: 5, episodeId: e.id, trackedDownloadState: 'importBlocked', outputPath: DIR })) };
      if (p.startsWith('/manualimport')) return (o.pack ?? PACK).map(([n, size], i) => ({ path: `${DIR}/${n}`, relativePath: n, size, episodes: [], quality: { quality: { id: 8 } }, languages: [], releaseGroup: 'GRP', rejections: [{ reason: i < 2 ? JOINED : 'Episode file already imported at 12/07/2026 08:25:14' }] }));
      if (p === '/episode?seriesId=5') return EPS.map((e) => ({ ...e, hasFile: !!fileOf[e.id], episodeFileId: fileOf[e.id] }));
      if (p === '/episodefile?seriesId=5') return o.lib ?? LIB;
      if (p === '/series/5') return { title: 'Made Up Show', tvdbId: 7005, year: 1995 };
      if (p.startsWith('/history/series?seriesId=5')) return [];
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      o.onPost?.();
      posts.push(body);
      return { id: 77 };
    },
  };
}
const memory = () => new FakeStore();
const num = (f: { name: string }) => Number(/E(\d\d)/.exec(f.name)![1]);

test('a pack whose names carry no title is placed by its own count: file 1 is both parts, each later file the next episode', async () => {
  const a = await placeProposal(engine() as never, H);
  assert.ok(a.ok);
  const by = new Map(a.proposal.files.map((f) => [num(f), f]));
  // The joined story and the last episode are already the library's files: nothing to do for them.
  assert.equal(by.get(1)!.state, 'inPlace');
  assert.deepEqual(by.get(1)!.to.map((e) => e.number), [1, 2]);
  assert.equal(by.get(15)!.state, 'inPlace');
  assert.deepEqual(by.get(15)!.to.map((e) => e.number), [16]);
  // Every other file goes one number up, and says what the file there holds now: the next episode, which the plan brings.
  for (let n = 2; n <= 14; n++) {
    const f = by.get(n)!;
    assert.equal(f.state, 'send', `file ${n}`);
    assert.equal(f.byCount, true);
    assert.deepEqual(f.to.map((e) => e.number), [n + 1]);
    assert.deepEqual(f.replaces.map((r) => r.holds?.map((h) => h.number)), [[n + 2]]);
  }
});

test('the OK for a pack placed by its count saves the intent first, then sends one import, linked, with each file\'s own episode', async () => {
  const store = memory();
  let savedBefore = false;
  const e = engine({ onPost: () => (savedBefore = !!store.get<unknown[]>(MANUAL_KEY)?.length && !!store.get<unknown[]>(PLACED_KEY)?.length) });
  const a = await placeProposal(e as never, H);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  const c = await placeConfirm(e as never, store, H, paths, () => {});
  assert.deepEqual(c, { ok: true, files: 13 });
  assert.ok(savedBefore, 'the intent is saved before the engine is asked');
  assert.equal(e.posts.length, 1);
  // Copy: hard links. The download keeps every file, so it goes on sharing.
  assert.equal(e.posts[0].importMode, 'Copy');
  // The last first: each file's import deletes the library's link of the file after it, which is then already in.
  assert.deepEqual(e.posts[0].files.map((f) => [num({ name: f.path }), f.episodeIds]), Array.from({ length: 13 }, (_, i) => [14 - i, [115 - i]]));
});

test('a season with nothing in the library yet: all 15 files are sent, the first as both parts of the story', async () => {
  const e = engine({ lib: [], fileOf: {} });
  const a = await placeProposal(e as never, H);
  assert.ok(a.ok);
  assert.ok(a.proposal.files.every((f) => f.state === 'send' && f.byCount));
  const c = await placeConfirm(e as never, memory(), H, a.proposal.files.map((f) => f.path), () => {});
  assert.deepEqual(c, { ok: true, files: 15 });
  assert.deepEqual(e.posts[0].files[0].episodeIds, [101, 102]);
  assert.equal(e.posts[0].files[0].releaseType, 'multiEpisode');
  assert.deepEqual(e.posts[0].files[14].episodeIds, [116]);
});

test('a count that is not certain places nothing: each file says its name has no title and the count does not tell it', async () => {
  // The first file is no longer than the others: the pack may simply lack its last episode. Nothing is told.
  const even = PACK.map(([n], i) => [n, 1000 + i] as [string, number]);
  const a = await placeProposal(engine({ pack: even, lib: [], fileOf: {} }) as never, H);
  assert.ok(a.ok);
  assert.ok(a.proposal.files.every((f) => f.state === 'unsure' && f.noTitle && !f.to.length));
  assert.match(a.proposal.files[0].why ?? '', /no episode title/);
  // A pack of 14 files for 16 episodes: not one story counted as one. Nothing is told either.
  const short = await placeProposal(engine({ pack: PACK.slice(0, 14), lib: [], fileOf: {} }) as never, H);
  assert.ok(short.ok && short.proposal.files.every((f) => f.state === 'unsure' && f.noTitle));
});

test('the OK works with the real kind of store, whose reading needs the store itself (the owner\'s OK was answered "the engine refused")', async () => {
  // Core's store reads through `this`: a `get` handed on by itself, cut off from its store, throws. The tests' store is
  // of that kind now (fakestore.ts), and says so itself.
  const cut = new FakeStore().get;
  assert.throws(() => cut('x'), TypeError);
  const e = engine();
  const a = await placeProposal(e as never, H);
  assert.ok(a.ok);
  const c = await placeConfirm(e as never, new FakeStore(), H, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), () => {});
  assert.equal(c.ok, true);
});
