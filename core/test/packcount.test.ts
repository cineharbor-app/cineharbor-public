// The owner's season (Nov 29, 0.9.336): a show switched in Plex to the shows engine's order, its first season imported
// one episode early from E02 on by a 480p season pack still seeding. The pack counts the two-part first story as ONE file
// (15 files for the engine's 16 episodes) and its file names carry no titles at all ("Show.S01E02.iNTERNAL.MULTi.480p.WEB…",
// as the report's "files in torrent" lists for the same group's other seasons). The library's files are hard links to
// the pack's files (the same sizes), renamed by the engine after the episodes it put them in. Every way of telling read a
// name, so "Check every episode" said "cannot tell" for all 15 and nothing offered the repair. Now the pack's own count
// tells: 15 files numbered 1-15 for a season of 16 with one two-part story, the file at that story's number twice the
// length of the others, so it is the joined story and every later file is one number early. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packcount-'));
const { checkShow, checkOf, recheckChanged } = await import('../src/engines/episodecheck.ts');
const { torrentFilesOf, sizeIndex, titleBySize } = await import('../src/engines/placebytitle.ts');
const { seasonConfirm, seasonProposal, seasonTick, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');
const { shiftedOfShow } = await import('../src/engines/shiftedseasons.ts');

// "Some Show: X" against "Some.Show.X.S01…": the show's name carries a colon, the torrents' names dots or spaces.
const SHOW = 'Made Up: Voyage';
const SERIES = '/data/TV/Made Up - Voyage (1995) {tvdb-9}';
const TITLES = ['Stone Gate (1)', 'Stone Gate (2)', 'Parallel Lane', 'Time Again', 'Green Phage', 'Cloud Shore', 'Eye of the Needle', 'Ex Post Facto', 'Emanate', 'Prime Factor', 'State of Flux', 'Heroes All', 'Cathexis', 'Faces', 'Jet Rel', 'Learning Bend'];
const two = (n: number) => String(n).padStart(2, '0');
const GROUP = 'iNTERNAL.MULTi.480p.WEB.x264-GRPX';
const PACK_TOP = `Made.Up.Voyage.S01.${GROUP}`;
const HASH = 'cd'.repeat(20);
/** The pack's own numbers 1..15, no titles; its first file, the joined two-part story, twice as long. */
const packSize = (n: number, firstLong = true) => (n === 1 && firstLong ? 14_800 : 7_000 + n * 13);
function packFiles(o: { firstLong?: boolean; titled?: Record<number, string> } = {}) {
  const out: { name: string; size: number; progress: number }[] = [];
  for (let n = 1; n <= 15; n++) {
    const base = `Made.Up.Voyage.S01E${two(n)}.${o.titled?.[n] ? `${o.titled[n]}.` : ''}${GROUP}`;
    out.push({ name: `${PACK_TOP}/${base}.mkv`, size: packSize(n, o.firstLong ?? true), progress: 1 });
    out.push({ name: `${PACK_TOP}/${base}.srt`, size: 400 + n, progress: 1 });
  }
  return out;
}
const lib = (n: number) => `${SERIES}/Season 01/Made Up - Voyage (1995) - S01E${two(n)} - ${TITLES[n - 1].replace(/[()]/g, '')} [WEBDL-480p].mkv`;

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };

function world(o: { firstLong?: boolean; titled?: Record<number, string> } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : null);
  const eps: Ep[] = TITLES.map((t, i) => ({ id: 900 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: false, episodeFileId: 0 }));
  const files: File[] = [];
  const history: unknown[] = [];
  // E01..E15: the pack's files 1..15, where the engine put them by the pack's numbers. E16 has none.
  for (let n = 1; n <= 15; n++) {
    const id = 100 + n;
    const p = lib(n);
    const size = packSize(n, o.firstLong ?? true);
    files.push({ id, seasonNumber: 1, path: p, relativePath: path.posix.relative(SERIES, p), size, sceneName: `Made.Up.Voyage.S01E${two(n)}.${GROUP}`, quality: { quality: { id: 8, name: 'WEBDL-480p' } }, languages: [{ id: 1 }] });
    Object.assign(eps[n - 1], { hasFile: true, episodeFileId: id });
    history.push({ eventType: 'downloadFolderImported', sourceTitle: PACK_TOP, data: { fileId: String(id), droppedPath: `/data/.downloads/${PACK_TOP}/Made.Up.Voyage.S01E${two(n)}.${GROUP}.mkv` } });
    fs.mkdirSync(path.dirname(host(p)!), { recursive: true });
    fs.writeFileSync(host(p)!, Buffer.alloc(size, n));
  }
  const posts: { files?: { path: string; episodeIds: number[] }[] }[] = [];
  const commands: { id: number; name: string; status: string; body: { files: { path: string; episodeIds: number[] }[] } }[] = [];
  let nextFile = 300;
  const runImport = (body: { files: { path: string; episodeIds: number[] }[] }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      const size = fs.statSync(src).size;
      for (const id of f.episodeIds) {
        const e = eps.find((x) => x.id === id)!;
        const old = files.find((x) => x.id === e.episodeFileId);
        if (old) {
          if (fs.existsSync(host(old.path)!)) fs.rmSync(host(old.path)!);
          files.splice(files.indexOf(old), 1);
          for (const x of eps.filter((y) => y.episodeFileId === old.id)) Object.assign(x, { hasFile: false, episodeFileId: 0 });
        }
      }
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      const dest = lib(first.episodeNumber);
      fs.renameSync(src, host(dest)!);
      const id = nextFile++;
      files.push({ id, seasonNumber: 1, path: dest, relativePath: path.posix.relative(SERIES, dest), size, sceneName: null, quality: null, languages: [] });
      history.push({ eventType: 'downloadFolderImported', sourceTitle: path.posix.basename(f.path), data: { fileId: String(id), droppedPath: f.path } });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  const engine = {
    get: async (p: string) => {
      if (p === '/series/9') return { title: SHOW, year: 1995, tvdbId: 9009, path: SERIES, statistics: { episodeFileCount: files.length, sizeOnDisk: 1 } };
      if (p === '/episode?seriesId=9') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=9') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=9')) return history;
      if (p.startsWith('/queue')) return { records: [] };
      if (p.startsWith('/manualimport?')) return [];
      if (p === '/command') return commands;
      const m = /^\/command\/(\d+)$/.exec(p);
      if (m) return commands.find((x) => x.id === Number(m[1]));
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      posts.push(body);
      const c = { id: 70 + commands.length + 1, name: (body as { name: string }).name, status: 'started', body };
      commands.push(c);
      return { id: c.id };
    },
    delete: async () => {},
  };
  // The download program, as Core reads it: the season pack, another season's pack and a single episode of the show,
  // and a show whose name merely contains these words.
  const qbit = {
    torrents: async () => [
      { hash: HASH, name: PACK_TOP, save_path: '/data/.downloads' },
      { hash: 'ef'.repeat(20), name: `Made.Up.Voyage.S05.${GROUP}`, save_path: '/data/.downloads' },
      { hash: '12'.repeat(20), name: 'Made Up Voyage S05E04 iNTERNAL MULTi 1080p WEB x264-GRPX', save_path: '/data/.downloads' },
      { hash: '34'.repeat(20), name: 'Not.Made.Up.Voyage.S01.720p', save_path: '/data/.downloads' },
    ],
    files: async (h: string) =>
      h === HASH ? packFiles(o) : h === 'ef'.repeat(20) ? [{ name: `Made.Up.Voyage.S05/Made.Up.Voyage.S05E01.${GROUP}.mkv`, size: 6_900, progress: 1 }] : h === '12'.repeat(20) ? [{ name: 'Made Up Voyage S05E04.mkv', size: 10_000, progress: 0.86 }] : [{ name: 'x/Not.Made.Up.Voyage.S01E02.mkv', size: packSize(2), progress: 1 }],
  };
  const torrents = (show: string) => torrentFilesOf(qbit, show, 2_000);
  const m = new Map<string, unknown>();
  const store = { m, get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  // Plex already counts like the shows engine ("Count them the same way") and reads the engine's names: each library
  // file at its library number, under the engine's title there.
  const plex = async () => Object.assign(TITLES.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: files.filter((f) => f.id === eps[i].episodeFileId).map((f) => f.size) })), { ordering: 'tvdbAiring' });
  const logs: string[] = [];
  const deps = { engine: engine as never, store, hostPath: host, plex, torrents, scan: async () => {}, log: (x: string) => void logs.push(x), disk: realDisk };
  const engineWorks = () => {
    for (const c of commands.filter((x) => x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body);
      c.status = 'completed';
    }
  };
  return { root, host, eps, files, posts, store, deps, logs, engineWorks, qbit, torrents, engine, plex };
}

test("the owner's season: a pack with no titles is read by its own count, and every later file is said to hold the next story", async () => {
  const w = world();
  const c = await checkShow(w.engine.get as never, w.plex as never, 9, { torrents: w.torrents });
  assert.ok(c);
  const [s] = c.seasons;
  // E01 holds the joined first story (it is in one of its parts); E02..E15 each the story one number later.
  assert.equal(s.unknown, 0, JSON.stringify(s));
  assert.equal(s.wrong, 14, JSON.stringify(s));
  const wrong = s.items.filter((x) => x.state === 'wrong');
  assert.deepEqual(wrong.map((x) => [x.number, x.holds]), TITLES.slice(2).map((t, i) => [i + 2, t]));
  assert.match(wrong[0].evidence!, /size of Made\.Up\.Voyage\.S01E02\./);
  assert.ok(!s.items.some((x) => x.number === 1 && x.state === 'wrong'));
});

test('a pack read by its count shows the season on the show page as one whose files may sit in the wrong episodes', async () => {
  const w = world();
  const named = await shiftedOfShow(w.engine.get as never, 9, 2_000, w.torrents, null);
  assert.deepEqual(named?.map((x) => [x.season, x.other]), [[1, 14]]);
});

test("the sheet puts each file in its own episode: the joined first story fills both its parts, the chain moves up to the empty last episode", async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 9, 1);
  assert.ok(a.ok && a.source === 'library', JSON.stringify(a));
  const by = Object.fromEntries(a.proposal.files.map((f) => [f.at.map((e) => e.number).join('+'), f]));
  assert.deepEqual([by['1'].state, by['1'].to.map((e) => e.number), by['1'].byCount], ['send', [1, 2], true]);
  for (let n = 2; n <= 15; n++) assert.deepEqual([by[String(n)].state, by[String(n)].to.map((e) => e.number)], ['send', [n + 1]], String(n));
  assert.ok(!a.proposal.files.some((f) => f.state === 'unsure' || f.state === 'kept'));
  const c = await seasonConfirm(w.deps, 9, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path));
  assert.deepEqual(c, { ok: true, files: 15 });
  // Each file is held under a name that carries what it holds (its import record then says so), never the pack's number.
  const held = w.posts[0].files!.map((f) => path.posix.basename(f.path));
  assert.ok(held.some((n) => /S01E01E02 - Stone Gate\.mkv$/.test(n)), held.join('\n'));
  assert.ok(held.some((n) => /S01E03 - Parallel Lane\.mkv$/.test(n)), held.join('\n'));
  w.engineWorks();
  await seasonTick(w.deps);
  const run = w.store.get<{ phase: string; files: { end?: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'done');
  // Every episode now has its file: the joined story in E01 and E02, and the pack's 15th file in E16.
  assert.ok(w.eps.every((e) => e.hasFile), JSON.stringify(w.eps.filter((e) => !e.hasFile)));
  assert.equal(w.eps[0].episodeFileId, w.eps[1].episodeFileId);
  // Checked again afterwards: every episode told right, by the names they were sent under.
  const after = await checkShow(w.engine.get as never, null, 9, { torrents: w.torrents });
  assert.deepEqual([after!.seasons[0].wrong, after!.seasons[0].unknown], [0, 0], JSON.stringify(after!.seasons[0]));
});

test('a pack of 15 numbered files whose first is not twice as long tells nothing: it may be split another way, its last episode simply missing', async () => {
  const w = world({ firstLong: false });
  const c = await checkShow(w.engine.get as never, null, 9, { torrents: w.torrents });
  assert.deepEqual([c!.seasons[0].wrong, c!.seasons[0].unknown], [0, 15]);
  const a = await seasonProposal(w.deps, 9, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.ok(!a.proposal.files.some((f) => f.state === 'send'));
});

test("a pack whose own title in one name disagrees with its count tells nothing by its count", () => {
  // Its 5th file is named after the engine's 5th episode: so the pack is not one early from the joined story on.
  const files = packFiles({ titled: { 5: 'Green.Phage' } }).map((f) => ({ ...f, hash: HASH }));
  const eps = TITLES.map((t, i) => ({ id: 900 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t }));
  const sizes = sizeIndex(files, eps as never);
  assert.equal(titleBySize(packSize(3), sizes, eps as never), null);
  // A pack whose titled file agrees with the count is read by it.
  const ok = sizeIndex(packFiles({ titled: { 5: 'Cloud.Shore' } }).map((f) => ({ ...f, hash: HASH })), eps as never);
  assert.deepEqual(titleBySize(packSize(3), ok, eps as never)?.holds.map((e) => e.episodeNumber), [4]);
  assert.deepEqual(titleBySize(packSize(1), ok, eps as never)?.holds.map((e) => e.episodeNumber), [1, 2]);
});

test("the report's check of a show CineHarbor changed asks the torrents' sizes too, and keeps what they tell for the show's page", async () => {
  const w = world();
  w.store.set('plex.showOrder', [{ seriesId: 9, at: Date.now() - 60_000 }]);
  const lines = await recheckChanged(w.store, w.engine.get as never, null, w.torrents);
  assert.deepEqual(lines, ['Checked again now (changed by CineHarbor in 30 days): 1 show(s)']);
  const kept = checkOf(w.store, 9)!;
  assert.deepEqual([kept.seasons[0].wrong, kept.seasons[0].unknown], [14, 0]);
});
