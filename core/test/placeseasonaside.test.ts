// "Put each file in its own episode" from the show's page, on a season shaped like the owner's (Nov 28, 0.9.333 sent
// nothing): a 480p pack numbered with the two-part first story as ONE file, imported one episode early from E02 on; one
// episode in the middle holds a file of another release (HDTV-1080p, its only name the library's own, which names its
// own place); one file carries no name but the library's, and is told only by its size, the same as a file of the pack
// still seeding in the download program. Two files whose content could not be told blocked the whole chain. Now the
// size tells one, and the owner may set the other aside (kept on the disk in a side folder, never deleted).
// The stand-in shows engine does what Sonarr 4.0.20 does with a file sent from outside the series' folder (see
// placeseason.test.ts). The disk is a temporary folder. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-placeaside-'));
const { seasonConfirm, seasonProposal, seasonTick, seasonPlaceLine, seasonPlaceReport, seasonPutBack, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');

/** The refusal's reason (an engine at work also says what it is at work on, engines/seasonwait.ts). */
const busyWhy = (a: { ok: boolean; why?: string }) => (a.ok ? 'ok' : a.why);
const { torrentFilesOf } = await import('../src/engines/placebytitle.ts');
const { readShow } = await import('../src/engines/shiftedseasons.ts');

const SHOW = 'Other Made Up Show';
const SERIES = `/data/TV/${SHOW} (2001) {tvdb-8}`;
const SEASON_DIR = `${SERIES}/Season 01`;
const TITLES = ['Stone Meridian (1)', 'Stone Meridian (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine', 'Tin Harbor', 'Quiet Kiln', 'Amber Sluice'];
const two = (n: number) => String(n).padStart(2, '0');
const lib = (n: number, title: string, q = 'WEBDL-480p') => `${SEASON_DIR}/${SHOW} (2001) - S01E${two(n)} - ${title} [${q}].mkv`;
/** The pack's files: its own numbers, one lower than the engine's from the third episode on. */
const packName = (n: number, t: string) => `Other.Made.Up.Show.S01E${two(n)}.${t.replace(/ /g, '.')}.480p.WEB-DL.x264-GRP`;
const PACK = [packName(1, 'Stone Meridian Parts 1 and 2'), ...TITLES.slice(2).map((t, i) => packName(i + 2, t))];
const PACK_SIZE = (i: number) => 201 + i; // pack file i (0-based)
const PACK_HASH = 'ab'.repeat(20);
const PACK_DIR = '/data/.downloads/Other.Made.Up.Show.S01.480p.WEB-DL.x264-GRP';
const PACK_FILES = PACK.map((n, i) => ({ name: `Other.Made.Up.Show.S01.480p.WEB-DL.x264-GRP/${n}.mkv`, size: PACK_SIZE(i), hash: PACK_HASH, progress: 1 }));

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };
type Run = { phase: string; why?: string; hold: string; at: number; files: { fileId: number; from: string; held: string; end?: string; aside?: boolean; returning?: number; episodeIds: number[]; subs: unknown[]; subsLeft?: number; name?: string; size?: number; atIds?: number[]; line?: string; engineFrom?: string; engineHeld?: string; trashing?: number; trash?: unknown }[] };

function world(o: { released?: boolean; torrents?: 'none' | 'silent'; plex?: (files: File[], eps: Ep[]) => import('../src/engines/placebytitle.ts').PlexEpisode[] & { ordering?: string } } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : null);
  const eps: Ep[] = TITLES.map((t, i) => ({ id: 200 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: false, episodeFileId: 0 }));
  const files: File[] = [];
  const history: unknown[] = [];
  const add = (id: number, at: number, size: number, sceneName: string | null, q = 'WEBDL-480p') => {
    const p = lib(at, TITLES[at - 1], q);
    files.push({ id, seasonNumber: 1, path: p, relativePath: path.posix.relative(SERIES, p), size, sceneName, quality: { quality: { id: 9, name: q } }, languages: [{ id: 1 }] });
    Object.assign(eps[at - 1], { hasFile: true, episodeFileId: id });
    fs.mkdirSync(path.dirname(host(p)!), { recursive: true });
    fs.writeFileSync(host(p)!, Buffer.alloc(size, id));
  };
  // E01: the pack's joined first story (both parts in one file), in E01 only.
  add(21, 1, PACK_SIZE(0), PACK[0]);
  // E02..E04: the pack's next files, each one early.
  add(22, 2, PACK_SIZE(1), PACK[1]);
  add(23, 3, PACK_SIZE(2), PACK[2]);
  add(24, 4, PACK_SIZE(3), PACK[3]);
  // E05: another release of E05, its only name the library's own (which names its own place).
  add(25, 5, 555, null, 'HDTV-1080p');
  // (The pack's "Velvet Ash" was refused by the engine: it is only in the pack.)
  // E06: no scene name; its import record says the pack's "Hollow Pine".
  add(26, 6, PACK_SIZE(5), null);
  history.push({ eventType: 'downloadFolderImported', sourceTitle: 'Other.Made.Up.Show.S01.480p.WEB-DL.x264-GRP', data: { fileId: '26', droppedPath: `/data/.downloads/x/${PACK[5]}.mkv` } });
  add(27, 7, PACK_SIZE(6), PACK[6]);
  add(28, 8, PACK_SIZE(7), PACK[7]);
  // E09: no name but the library's; its size is the pack's "Amber Sluice".
  add(29, 9, PACK_SIZE(8), null);
  // The pack's "Velvet Ash" on the disk, in the download's folder (only there: the engine refused it).
  fs.mkdirSync(host(PACK_DIR)!, { recursive: true });
  fs.writeFileSync(host(`${PACK_DIR}/${PACK[4]}.mkv`)!, Buffer.alloc(PACK_SIZE(4), 77));
  // A subtitle beside the other release's file: it belongs to that file.
  fs.writeFileSync(`${host(lib(5, TITLES[4], 'HDTV-1080p'))!.replace(/\.mkv$/, '')}.en.srt`, 'subs');

  const folderAsks: string[] = [];
  const posts: { name: string; importMode?: string; seriesId?: number; files?: { path: string; episodeIds: number[] }[] }[] = [];
  const state = { silent: false, commands: [] as { id: number; name: string; status: string; body: unknown }[], deletedByEngine: [] as string[] };
  let nextFile = 50;
  const runImport = (body: { importMode?: string; files: { path: string; episodeIds: number[] }[] }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      for (const id of f.episodeIds) {
        const e = eps.find((x) => x.id === id)!;
        const old = files.find((x) => x.id === e.episodeFileId);
        if (old) {
          if (fs.existsSync(host(old.path)!)) {
            fs.rmSync(host(old.path)!);
            state.deletedByEngine.push(old.path);
          }
          files.splice(files.indexOf(old), 1);
          for (const x of eps.filter((y) => y.episodeFileId === old.id)) Object.assign(x, { hasFile: false, episodeFileId: 0 });
        }
      }
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      const dest = lib(first.episodeNumber, first.title);
      if (fs.existsSync(host(dest)!)) continue;
      const size = fs.statSync(src).size;
      // Copy, as the engine does with hard links on: a second name, the download keeps its file.
      if ((body as { importMode?: string }).importMode === 'Copy') fs.linkSync(src, host(dest)!);
      else fs.renameSync(src, host(dest)!);
      const id = nextFile++;
      files.push({ id, seasonNumber: 1, path: dest, relativePath: path.posix.relative(SERIES, dest), size, sceneName: null, quality: null, languages: [] });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  const engine = {
    get: async (p: string) => {
      if (state.silent) throw new Error('timeout');
      if (p === '/series/8') return { title: SHOW, year: 2001, tvdbId: 8008, path: SERIES };
      if (p === '/episode?seriesId=8') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=8') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=8')) return history;
      if (p.startsWith('/queue')) return { records: [] };
      // The pack still seeding in the download program, as the engine's manual import knows it. Let go by the engine's
      // queue (`released`), Sonarr 4.0.20 gives nothing for that id (here an empty list; on the owner's Mac an HTTP 500, see
      // bringepisode.test.ts); asked by the folder,
      // it lists what lies there.
      folderAsks.push(p);
      // Sonarr 4.0.20: a look with a series id answers that show's library files, whatever folder or download it names.
      if (p.startsWith('/manualimport') && /[?&]seriesId=/.test(p)) return files.map((f) => ({ path: f.path, size: f.size, rejections: [] }));
      if (o.released && p.startsWith('/manualimport?downloadId=')) return [];
      if (o.released && p === `/manualimport?folder=${encodeURIComponent(PACK_DIR)}&filterExistingFiles=false`) return PACK.map((n, i) => ({ path: `${PACK_DIR}/${n}.mkv`, size: PACK_SIZE(i), quality: { quality: { id: 8, name: 'WEBDL-480p' } }, languages: [{ id: 1 }], releaseGroup: 'GRP', rejections: [{ reason: 'Not an upgrade for existing episode file(s)' }] }));
      if (p.startsWith(`/manualimport?downloadId=${PACK_HASH.toUpperCase()}`)) return PACK.map((n, i) => ({ path: `${PACK_DIR}/${n}.mkv`, size: PACK_SIZE(i), quality: { quality: { id: 8, name: 'WEBDL-480p' } }, languages: [{ id: 1 }], releaseGroup: 'GRP' }));
      if (p === '/command') return state.commands;
      const m = /^\/command\/(\d+)$/.exec(p);
      if (m) return state.commands.find((x) => x.id === Number(m[1]));
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      if (state.silent) throw new Error('timeout');
      posts.push(body);
      const c = { id: 60 + state.commands.length + 1, name: (body as { name: string }).name, status: 'started', body };
      state.commands.push(c);
      return { id: c.id };
    },
    delete: async () => {},
  };
  const logs: string[] = [];
  const scans: string[] = [];
  const m = new Map<string, unknown>();
  const store = { m, get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  // Plex shows each library file where the shows engine has it (shifted, as the report said of the owner's season).
  const plex = o.plex ? async () => o.plex!(files, eps) : async () => TITLES.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [files.find((f) => f.id === eps[i].episodeFileId)?.size ?? 0] }));
  const torrents = async (show: string) => (o.torrents === 'silent' ? null : o.torrents === 'none' || show !== SHOW ? [] : PACK_FILES);
  const deps = { engine: engine as never, store, hostPath: host, plex, torrents, scan: async (f: string) => void scans.push(f), log: (x: string) => void logs.push(x), disk: realDisk };
  const engineWorks = () => {
    for (const c of state.commands.filter((x) => x.status === 'queued' || x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body as never);
      c.status = 'completed';
    }
  };
  return { root, host, eps, files, posts, state, engine, logs, scans, store, deps, engineWorks, folderAsks };
}
const HDTV = lib(5, TITLES[4], 'HDTV-1080p');
const byAt = (files: { at: { number: number }[] }[]) => Object.fromEntries(files.map((f) => [f.at.map((e) => e.number).join('+'), f])) as Record<string, Awaited<ReturnType<typeof seasonProposal>> extends infer A ? A extends { ok: true; source: 'library'; proposal: { files: (infer F)[] } } ? F : never : never>;

test("the owner's season: the size tells the file with no name, the chain behind the other release moves, and that release is offered to be set aside", async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  const by = byAt(a.proposal.files);
  // E09's file is told only by its size: the pack's "Amber Sluice" (E10).
  assert.deepEqual([by['9'].state, by['9'].to.map((e) => e.number), by['9'].bySize], ['send', [10], true]);
  assert.match(by['9'].told!, /Amber\.Sluice/);
  // The chain from E06 on moves: E06's file to E07 … E09's to the empty E10. E06 is left with no file (only in the pack).
  for (const [at, to] of [['6', 7], ['7', 8], ['8', 9]] as const) assert.deepEqual([by[at].state, by[at].to.map((e) => e.number)], ['send', [to]], at);
  assert.deepEqual(by['6'].leaves.map((e) => e.number), [6]);
  // E04's file holds E05's title, and the file in E05 is another release of that same episode: not sent, said so.
  assert.equal(by['4'].state, 'kept');
  assert.deepEqual(by['4'].same, { quality: 'HDTV-1080p' });
  // So the chain before it cannot move (each target's file would be deleted), and the joined first story stays in place.
  assert.equal(by['3'].state, 'kept');
  assert.equal(by['2'].state, 'kept');
  assert.equal(by['1'].state, 'inPlace');
  // The other release: not told, offered to be set aside.
  assert.deepEqual([by['5'].state, by['5'].told, by['5'].asideOffer, by['5'].aside], ['unsure', null, true, undefined]);
  assert.ok(w.logs.some((l) => /4 to move, 1 in place, 1 unsure, 3 held back/.test(l)), w.logs.join('\n'));
});

test('set aside, the other release lets the whole chain move: the joined first story fills both its episodes', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  const by = byAt(a.proposal.files);
  assert.deepEqual([by['5'].aside, by['5'].asideOffer], [true, true]);
  assert.deepEqual(by['1'].to.map((e) => e.number), [1, 2]);
  assert.equal(by['1'].state, 'send');
  for (const [at, to] of [['2', 3], ['3', 4], ['4', 5], ['6', 7], ['7', 8], ['8', 9], ['9', 10]] as const) assert.deepEqual([by[at].state, by[at].to.map((e) => e.number)], ['send', [to]], at);
  assert.deepEqual(by['4'].replaces.map((r) => r.aside), [true]);
  // Not ticked at the OK: the plan differs, nothing moves.
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  assert.deepEqual(await seasonConfirm(w.deps, 8, 1, paths), { ok: false, why: 'changed' });
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);

  const c = await seasonConfirm(w.deps, 8, 1, paths, [HDTV]);
  assert.deepEqual(c, { ok: true, files: 8 });
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  const aside = run.files.find((f) => f.aside)!;
  assert.equal(aside.from, w.host(HDTV));
  assert.ok(aside.held.startsWith(path.join(run.hold, 'set aside')));
  assert.ok(fs.existsSync(aside.held));
  // Never imported: the command carries the eight files, not the one set aside.
  assert.equal(w.posts[0].files!.length, 8);
  assert.ok(!w.posts[0].files!.some((f) => f.path.includes('set aside')));
  w.engineWorks();
  await seasonTick(w.deps);
  const done = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.equal(done.phase, 'done');
  assert.equal(done.files.find((f) => f.aside)!.end, 'aside');
  assert.ok(done.files.filter((f) => !f.aside).every((f) => f.end === 'placed'));
  assert.deepEqual(w.state.deletedByEngine, []);
  // Kept on the disk, with its subtitle, in the side folder; E05 now holds the pack's "Glass Orchard".
  assert.ok(fs.existsSync(aside.held));
  assert.ok(fs.readdirSync(path.dirname(aside.held)).some((n) => n.endsWith('.en.srt')));
  assert.equal(fs.readFileSync(w.host(lib(5, TITLES[4]))!)[0], 24);
  // State now: a plain count (no !!); the report names it.
  const line = seasonPlaceLine(w.store.get, Date.now());
  assert.match(line.state, /1 file\(s\) set aside/);
  assert.deepEqual(line.broken, []);
  assert.match(seasonPlaceReport(w.store.get), /S01E05 → set aside: .*HDTV-1080p.* — aside/);
});

test('a file set aside is put back only into a free place: while its episode has a file it stays, once free it goes back', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  w.engineWorks();
  await seasonTick(w.deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  const aside = run.files.find((f) => f.aside)!;
  // E05 holds the file that came in: not free, it stays set aside.
  assert.deepEqual(await seasonPutBack(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'not_free' });
  assert.ok(fs.existsSync(aside.held));
  // Somebody watching: refused, nothing moved.
  assert.deepEqual(await seasonPutBack({ ...w.deps, busy: () => 'viewing_now' }, 8, 1, run.at, aside.fileId), { ok: false, why: 'viewing_now' });
  // The owner takes the incoming file out of E05 (in the engine): the place is free, it goes back.
  const e5 = w.eps[4];
  const inE5 = w.files.find((f) => f.id === e5.episodeFileId)!;
  fs.renameSync(w.host(inE5.path)!, path.join(w.root, 'elsewhere.mkv'));
  w.files.splice(w.files.indexOf(inE5), 1);
  Object.assign(e5, { hasFile: false, episodeFileId: 0 });
  // While the engine rescans the show, nothing moves; once it has ended, the file goes back.
  assert.deepEqual(await seasonPutBack(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'engine_busy' });
  w.engineWorks();
  w.posts.length = 0;
  assert.deepEqual(await seasonPutBack(w.deps, 8, 1, run.at, aside.fileId), { ok: true });
  assert.ok(fs.existsSync(w.host(HDTV)!));
  assert.ok(fs.existsSync(`${w.host(HDTV)!.replace(/\.mkv$/, '')}.en.srt`));
  assert.ok(!fs.existsSync(aside.held));
  assert.equal(w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((f) => f.aside)!.end, 'putBack');
  assert.ok(w.posts.some((p) => p.name === 'RescanSeries' && p.seriesId === 8));
  assert.doesNotMatch(seasonPlaceLine(w.store.get, Date.now()).state, /set aside/);
  // A second tap (the other device): nothing more.
  assert.deepEqual(await seasonPutBack(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'gone' });
});

test('an import that did not go ahead puts the file set aside back too', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  w.state.commands[0].status = 'failed';
  await seasonTick(w.deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'done');
  assert.ok(run.files.every((f) => f.end === 'putBack'), JSON.stringify(run.files.map((f) => f.end)));
  assert.ok(fs.existsSync(w.host(HDTV)!));
  assert.deepEqual(w.state.deletedByEngine, []);
});

test('a restart in the middle of the move puts back every file, the one set aside too', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  let moved = 0;
  let snapshot: unknown = null;
  let firstMoved: { from: string; held: string } | null = null;
  const cut = { ...w.deps, disk: { ...realDisk, rename: async (x: string, y: string) => {
    await realDisk.rename(x, y);
    if (++moved === 1) {
      firstMoved = { from: x, held: y };
      snapshot = structuredClone(w.store.get(SEASON_PLACE_KEY));
      throw new Error('cut');
    }
  } } };
  await seasonConfirm(cut, 8, 1, paths, [HDTV]);
  // The file set aside goes first.
  assert.equal(firstMoved!.from, w.host(HDTV));
  const run = (snapshot as Run[])[0];
  assert.equal(run.phase, 'moving');
  fs.mkdirSync(path.dirname(firstMoved!.held), { recursive: true });
  fs.renameSync(firstMoved!.from, firstMoved!.held);
  w.store.set(SEASON_PLACE_KEY, snapshot);
  await seasonTick(w.deps);
  const after = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([after.phase, after.why], ['putBack', 'interrupted']);
  assert.ok(after.files.every((f) => f.end === 'putBack'));
  assert.ok(fs.existsSync(w.host(HDTV)!));
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.equal(w.posts.length, 0);
});

test('while the engine is at work, nothing is set aside and nothing moves', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  w.state.commands.push({ id: 7, name: 'DownloadedEpisodesScan', status: 'queued', body: {} });
  assert.equal(busyWhy(await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV])), 'engine_busy');
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  assert.ok(fs.existsSync(w.host(HDTV)!));
});

test('only a file that cannot be told, standing in the way of a file sent, can be set aside', async () => {
  const w = world();
  // E07's file is told (it moves on): asking to set it aside changes nothing, and the OK refuses such a list.
  const a = await seasonProposal(w.deps, 8, 1, [lib(7, TITLES[6])]);
  assert.ok(a.ok && a.source === 'library');
  assert.equal(a.proposal.files.filter((f) => f.aside).length, 0);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  assert.deepEqual(await seasonConfirm(w.deps, 8, 1, paths, [lib(7, TITLES[6])]), { ok: false, why: 'changed' });
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
});

test('the download program not answering takes away only the size: the file with no name is not told, and its place is not sent to', async () => {
  const w = world({ torrents: 'silent' });
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  const by = byAt(a.proposal.files);
  assert.deepEqual([by['9'].state, by['9'].told], ['unsure', null]);
  // E08's file holds "Quiet Kiln", and the library's name of E09's file says that same episode.
  assert.equal(by['8'].state, 'kept');
  assert.ok(by['8'].same);
});

test("the download program's files of a show: by the show's name, read whole or not at all", async () => {
  const rows = [{ hash: 'a', name: 'Other.Made.Up.Show.S01.480p.WEB-DL.x264-GRP', save_path: '/data/.downloads' }, { hash: 'b', name: 'Unrelated.Thing.S01.1080p' }, { hash: 'c', name: 'Other Made Up Show S02 720p' }];
  const asked: string[] = [];
  const q = { torrents: async () => rows, files: async (h: string) => (asked.push(h), h === 'a' ? [{ name: 'dir/one.mkv', size: 5 }] : [{ name: 'two.mkv', size: 6 }]) };
  assert.deepEqual(await torrentFilesOf(q, `${SHOW} (2001)`), [{ name: 'one.mkv', size: 5, hash: 'a', path: 'dir/one.mkv', enginePath: '/data/.downloads/dir/one.mkv' }, { name: 'two.mkv', size: 6, hash: 'c', path: 'two.mkv' }]);
  assert.deepEqual(asked.sort(), ['a', 'c']);
  // One torrent's list not answered: a size alone could then look single when it is not. Nothing.
  const failing = { ...q, files: async (h: string) => (h === 'c' ? Promise.reject(new Error('timeout')) : q.files(h)) };
  assert.equal(await torrentFilesOf(failing, SHOW), null);
  assert.equal(await torrentFilesOf({ ...q, torrents: async () => Promise.reject(new Error('timeout')) }, SHOW), null);
});

test("the report's reading counts a file told by its size; two files of that size with different titles tell nothing", () => {
  const eps = TITLES.map((t, i) => ({ id: 200 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, episodeFileId: i === 8 ? 29 : 0 }));
  const f = { id: 29, relativePath: `Season 01/${SHOW} (2001) - S01E09 - Quiet Kiln [WEBDL-480p].mkv`, size: PACK_SIZE(8), sceneName: null };
  const sizes = new Map([[PACK_SIZE(8), [`${PACK[8]}.mkv`]]]);
  const [s] = readShow(eps, [f], new Map(), sizes);
  assert.deepEqual([s.told, s.other.length, s.other[0].holds.map((e) => e.episodeNumber)], [1, 1, [10]]);
  const torn = new Map([[PACK_SIZE(8), [`${PACK[8]}.mkv`, `${PACK[7]}.mkv`]]]);
  assert.deepEqual([readShow(eps, [f], new Map(), torn)[0].told, readShow(eps, [f], new Map())[0].told], [0, 0]);
});

test('a put-back cut by a restart is settled by the disk: the file where it ended, never two copies counted', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  w.engineWorks();
  await seasonTick(w.deps);
  w.engineWorks();
  // E05 made free; then the move back times out, and ends on the disk afterwards.
  const e5 = w.eps[4];
  const inE5 = w.files.find((f) => f.id === e5.episodeFileId)!;
  fs.renameSync(w.host(inE5.path)!, path.join(w.root, 'elsewhere.mkv'));
  w.files.splice(w.files.indexOf(inE5), 1);
  Object.assign(e5, { hasFile: false, episodeFileId: 0 });
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  const aside = run.files.find((f) => f.aside)!;
  let clock = Date.now();
  const slow = { ...w.deps, now: () => clock, disk: { ...realDisk, rename: async () => { throw new Error('the disk did not answer within 30 s'); } } };
  assert.deepEqual(await seasonPutBack(slow, 8, 1, run.at, aside.fileId), { ok: false, why: 'move_failed' });
  fs.renameSync(aside.held, w.host(HDTV)!); // ...it went through after all
  const deps = { ...w.deps, now: () => clock };
  await seasonTick(deps);
  assert.ok(w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((f) => f.aside)!.returning); // not decided yet
  clock += 3 * 60_000;
  await seasonTick(deps);
  const f = w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((x) => x.aside)!;
  assert.deepEqual([f.end, f.returning], ['putBack', undefined]);
  assert.deepEqual(seasonPlaceLine(w.store.get, clock).broken, []);
});

test("the routes: the sheet asked again with a file ticked, the OK with it, and the season's line names the file set aside", async () => {
  const Fastify = (await import('fastify')).default;
  const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
  const w = world();
  const app = Fastify();
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: w.engine, radarr: w.engine }) } as never, state: w.store, season: () => w.deps });
  const look = (await app.inject({ method: 'GET', url: `/api/show/8/place?season=1&aside=${encodeURIComponent(HDTV)}` })).json();
  const paths = look.proposal.files.filter((f: { state: string }) => f.state === 'send').map((f: { path: string }) => f.path);
  assert.equal(paths.length, 8);
  const ok = await app.inject({ method: 'POST', url: '/api/show/8/place', payload: { season: 1, paths, aside: [HDTV] } });
  assert.deepEqual(ok.json(), { ok: true, files: 8 });
  w.engineWorks();
  await seasonTick(w.deps);
  const shifted = (await app.inject({ method: 'GET', url: '/api/show/8/shifted' })).json();
  const run = shifted.runs.find((r: { season: number }) => r.season === 1);
  assert.deepEqual([run.files, run.placed, run.aside.map((x: { name: string }) => x.name)], [8, 8, [path.posix.basename(HDTV)]]);
  const refused = await app.inject({ method: 'POST', url: '/api/show/8/aside', payload: { season: 1, at: run.at, fileId: run.aside[0].fileId } });
  assert.deepEqual([refused.statusCode, refused.json().error], [409, 'not_free']);
  assert.equal((await app.inject({ method: 'POST', url: '/api/show/8/aside', payload: { season: 1, at: 'x', fileId: 1 } })).statusCode, 400);
  await app.close();
});

// From the review of the first version (Nov 28).
test('a joined first story is not widened into an episode that two other files of the season also say they hold', async () => {
  const w = world();
  // Two other files (in E07 and E08) both carry the title of the story's second part: neither is sure (two to one).
  const part2 = 'Other.Made.Up.Show.S01E02.Stone.Meridian.Part.2.480p.WEB-DL.x264-GRP';
  w.files.find((f) => f.id === 27)!.sceneName = part2;
  w.files.find((f) => f.id === 28)!.sceneName = `${part2}.REPACK`;
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  const by = byAt(a.proposal.files);
  assert.deepEqual([by['7'].state, by['8'].state], ['unsure', 'unsure']);
  assert.notDeepEqual([by['1'].state, by['1'].to.map((e) => e.number)], ['send', [1, 2]]);
});

test('the offer to set a file aside says when it is, by its name, the same episode in another quality', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(byAt(a.proposal.files)['5'].asideSame, { quality: 'HDTV-1080p', incoming: 'WEBDL-480p' });
});

test('a file set aside is not returned while the engine is at work: it waits for a later tick', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  w.state.commands[0].status = 'failed';
  w.state.commands.push({ id: 5, name: 'DownloadedEpisodesScan', status: 'started', body: {} });
  await seasonTick(w.deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'sent');
  assert.ok(!fs.existsSync(w.host(HDTV)!));
  w.state.commands[1].status = 'completed';
  await seasonTick(w.deps);
  const after = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.equal(after.phase, 'done');
  assert.equal(after.files.find((f) => f.aside)!.end, 'putBack');
  assert.ok(fs.existsSync(w.host(HDTV)!));
});

test('a put-back whose second name was made but the first not let go is settled from the disk, and said', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  w.engineWorks();
  await seasonTick(w.deps);
  w.engineWorks();
  const e5 = w.eps[4];
  const inE5 = w.files.find((f) => f.id === e5.episodeFileId)!;
  fs.renameSync(w.host(inE5.path)!, path.join(w.root, 'elsewhere.mkv'));
  w.files.splice(w.files.indexOf(inE5), 1);
  Object.assign(e5, { hasFile: false, episodeFileId: 0 });
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  const aside = run.files.find((f) => f.aside)!;
  const halfway = { ...w.deps, disk: { ...realDisk, rename: async (x: string, y: string) => { fs.linkSync(x, y); throw Object.assign(new Error('EPERM: unlink'), { code: 'EPERM' }); } } };
  const r = await seasonPutBack(halfway, 8, 1, run.at, aside.fileId);
  assert.deepEqual(r, { ok: false, why: 'two_names' });
  const f = w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((x) => x.aside)!;
  assert.ok(f.returning);
  // Named in State now once it has stayed so for 30 minutes (a tick meanwhile leaves both names as they are).
  await seasonTick(w.deps);
  assert.ok(w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((x) => x.aside)!.returning);
  assert.ok(seasonPlaceLine(w.store.get, Date.now() + 31 * 60_000).broken.some((b) => /both its old place and the holding folder/.test(b)));
});

test('a subtitle of the file set aside goes with it; one of the same episode under another name stays and is counted', async () => {
  const w = world();
  const dir = path.dirname(w.host(HDTV)!);
  fs.writeFileSync(path.join(dir, `${SHOW} (2001) - S01E05 - Glass Orchard [HDTV-1080p].he.forced.srt`), 's');
  fs.writeFileSync(path.join(dir, `${SHOW} (2001) - S01E05 - Glass Orchard.he.srt`), 's');
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  const aside = run.files.find((f) => f.aside)!;
  assert.equal(aside.subs.length, 2);
  assert.equal(aside.subsLeft, 1);
  assert.ok(fs.existsSync(path.join(dir, `${SHOW} (2001) - S01E05 - Glass Orchard.he.srt`)));
  assert.match(seasonPlaceReport(w.store.get), /1 subtitle file\(s\) of the same episode left beside/);
});

test("a torrent counts as the show's only when its name starts with the show's name", async () => {
  const rows = [{ hash: 'a', name: 'Other.Made.Up.Show.S01.480p' }, { hash: 'b', name: 'The.Other.Made.Up.Show.S02.720p' }, { hash: 'c', name: 'Not.Other.Made.Up.Show.S01.1080p' }];
  const asked: string[] = [];
  const q = { torrents: async () => rows, files: async (h: string) => (asked.push(h), [{ name: `${h}.mkv`, size: 1 }]) };
  await torrentFilesOf(q, SHOW);
  assert.deepEqual(asked.sort(), ['a', 'b']);
});

// Nov 29: Plex counted the season like the pack (TheMovieDB: the two-part first story as one), so it showed every file
// rightly and the season was held back. Once the owner had Plex count like the shows engine ("Count them the same way",
// engines/showorder.ts), the check must compare with the NEW order: never hold back because Plex matched the old one.
const TMDB_TITLES = ['Stone Meridian', ...TITLES.slice(2)];
const tmdbPlex = (ordering: string) => (files: File[], eps: Ep[]) => Object.assign(TMDB_TITLES.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [files.find((f) => f.id === eps[i].episodeFileId)?.size ?? 0] })), { ordering });
test('a season Plex shows rightly in its own (other) order is held back, as before', async () => {
  const w = world({ plex: tmdbPlex('tmdbAiring') });
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(a.proposal.plexHeld, [1]);
});
test('Plex set to count like the shows engine but not renumbered yet: nothing held back for the old order, and nothing moves until it has', async () => {
  const w = world({ plex: tmdbPlex('aired') });
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(a.proposal.plexHeld, []);
  assert.equal(a.proposal.plexRenumbering, true);
  assert.equal(a.proposal.plexUnknown, true);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  assert.ok(paths.length > 0);
  assert.deepEqual(await seasonConfirm(w.deps, 8, 1, paths), { ok: false, why: 'plex_unknown' });
});
test("Plex renumbered like the shows engine: the season's files are planned to move, none held back", async () => {
  const w = world({ plex: (files, eps) => Object.assign(TITLES.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [files.find((f) => f.id === eps[i].episodeFileId)?.size ?? 0] })), { ordering: 'aired' }) });
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(a.proposal.plexHeld, []);
  assert.equal(a.proposal.plexUnknown, undefined);
  assert.ok(a.proposal.files.some((f) => f.state === 'send'));
});

// Nov 29, the owner's 1993 season: one story is in the library twice (the pack's copy, and an HDTV-1080p copy that came
// separately and sits in the next episode's place), and the next story is not in the library at all: only in the season
// pack, still seeding in the download program. The season's sheet now offers to bring it from the download, matched by
// its TITLE (the pack calls it S01E05; it is the engine's E06), imported as a link: the torrent keeps its file.
test('an episode only in the download is offered by its title, and comes in by a link once the files have moved; the download keeps its file', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  const offers = a.proposal.bring;
  assert.equal(offers.length, 1, JSON.stringify(offers));
  assert.equal(offers[0].episode.number, 6);
  assert.match(offers[0].name, /S01E05\.Velvet\.Ash/);
  assert.equal(offers[0].ready, true);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  // A tick that is not offered: the plan differs, nothing moves.
  assert.deepEqual(await seasonConfirm(w.deps, 8, 1, paths, [HDTV], [`${PACK_HASH}/nothing.mkv`]), { ok: false, why: 'changed' });
  const c = await seasonConfirm(w.deps, 8, 1, paths, [HDTV], [offers[0].key]);
  assert.deepEqual(c, { ok: true, files: 8 });
  // The files' import first; the one from the download only once it ended.
  assert.equal(w.posts.filter((x) => x.name === 'ManualImport').length, 1);
  w.engineWorks();
  await seasonTick(w.deps);
  const second = w.posts.filter((x) => x.name === 'ManualImport')[1];
  assert.equal(second.importMode, 'Copy');
  // Not as the download's own import: the download program must not count the torrent as handled (and remove it).
  assert.ok(second.files!.every((f) => !('downloadId' in f)));
  assert.deepEqual(second.files!.map((f) => [f.path, f.episodeIds]), [[`${PACK_DIR}/${PACK[4]}.mkv`, [206]]]);
  w.engineWorks();
  await seasonTick(w.deps);
  const run = w.store.get<(Run & { bring: { end?: string }[] })[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'done');
  assert.equal(run.bring[0].end, 'placed');
  assert.equal(run.files.find((f) => f.aside)!.end, 'aside');
  // The download still has its file, and the library's E06 is the same bytes (a link).
  const packFile = w.host(`${PACK_DIR}/${PACK[4]}.mkv`)!;
  assert.ok(fs.existsSync(packFile));
  assert.equal(fs.statSync(w.host(lib(6, TITLES[5]))!).ino, fs.statSync(packFile).ino);
  assert.deepEqual(w.state.deletedByEngine, []);
  assert.match(seasonPlaceReport(w.store.get), /download → S01E06: .*Velvet\.Ash.* — placed/);
});

test('an episode to bring that got a file meanwhile is not brought: nothing is put over it', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV], [a.proposal.bring[0].key]);
  w.engineWorks();
  // A download of E06 came in by itself before the second import.
  w.files.push({ id: 99, seasonNumber: 1, path: lib(6, TITLES[5], 'WEBDL-1080p'), relativePath: 'x', size: 999, sceneName: null, quality: null, languages: [] });
  Object.assign(w.eps[5], { hasFile: true, episodeFileId: 99 });
  await seasonTick(w.deps);
  const run = w.store.get<(Run & { bring: { end?: string }[] })[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.bring[0].end, 'taken');
  assert.equal(w.posts.filter((x) => x.name === 'ManualImport').length, 1);
});

test('an episode that ends with no file is offered to bring; one whose story the library already has, by size, is not', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1);
  assert.ok(a.ok && a.source === 'library');
  // Without the HDTV copy set aside, E06 still ends with no file (its file moves to E07): offered, ready.
  assert.deepEqual(a.proposal.bring.map((b) => [b.episode.number, b.ready]), [[6, true]]);
  // Nothing offered for an episode the library has by size (E05's story is E04's file, a link of the pack's).
  assert.ok(!a.proposal.bring.some((b) => b.episode.number === 5));
});

test('a file of the download not yet downloaded whole, or too small to be an episode, is not offered to bring', async () => {
  PACK_FILES[4].progress = 0.5;
  try {
    const w = world();
    const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
    assert.ok(a.ok && a.source === 'library');
    assert.deepEqual(a.proposal.bring, []);
  } finally {
    PACK_FILES[4].progress = 1;
  }
  const size = PACK_FILES[4].size;
  PACK_FILES[4].size = 90; // under half the season's usual file (about 205)
  try {
    const w = world();
    const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
    assert.ok(a.ok && a.source === 'library');
    assert.deepEqual(a.proposal.bring, []);
  } finally {
    PACK_FILES[4].size = size;
  }
});

// Nov 29, the owner's report: the season pack still seeding, but the shows engine had already let it go from its queue
// (it imported what it could), so its manual import knew no download of that id, and "Bring it from the download" was
// refused ("not known to the shows engine in its download"). Now the engine is asked by the folder the file lies in.
test('a pack still seeding but let go by the shows engine is looked at by its folder, and the episode is brought by a link', async () => {
  const saved = PACK_FILES.map((f) => ({ ...f }));
  for (const f of PACK_FILES) Object.assign(f, { enginePath: `/data/.downloads/${f.name}` });
  try {
    const w = world({ released: true });
    const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
    assert.ok(a.ok && a.source === 'library');
    assert.deepEqual(a.proposal.bring.map((b) => [b.episode.number, b.ready]), [[6, true]], w.logs.join('\n'));
    assert.ok(!w.logs.some((l) => /does not list it/.test(l)), w.logs.join('\n'));
    const c = await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV], [a.proposal.bring[0].key]);
    assert.deepEqual(c, { ok: true, files: 8 });
    w.engineWorks();
    await seasonTick(w.deps);
    const second = w.posts.filter((x) => x.name === 'ManualImport')[1];
    // A link, never a move, and never as the download's own import.
    assert.equal(second.importMode, 'Copy');
    assert.ok(second.files!.every((f) => !('downloadId' in f)));
    assert.deepEqual(second.files!.map((f) => [f.path, f.episodeIds]), [[`${PACK_DIR}/${PACK[4]}.mkv`, [206]]]);
    w.engineWorks();
    await seasonTick(w.deps);
    const packFile = w.host(`${PACK_DIR}/${PACK[4]}.mkv`)!;
    assert.ok(fs.existsSync(packFile));
    assert.equal(fs.statSync(w.host(lib(6, TITLES[5]))!).ino, fs.statSync(packFile).ino);
  } finally {
    PACK_FILES.splice(0, PACK_FILES.length, ...saved);
  }
});

test('a pack let go by the shows engine, with no folder known or a folder inside the show, offers nothing', async () => {
  // No folder known (the download program did not say where it keeps the torrent): refused as before.
  let w = world({ released: true });
  let a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(a.proposal.bring, []);
  assert.ok(w.logs.some((l) => /does not list it/.test(l)));
  assert.ok(!w.folderAsks.some((p) => p.startsWith('/manualimport?folder=')));
  // A torrent kept inside the show's own folder: the engine would take its file for a library file, never asked.
  const saved = PACK_FILES.map((f) => ({ ...f }));
  for (const f of PACK_FILES) Object.assign(f, { enginePath: `${SERIES}/${f.name}` });
  try {
    w = world({ released: true });
    a = await seasonProposal(w.deps, 8, 1, [HDTV]);
    assert.ok(a.ok && a.source === 'library');
    assert.deepEqual(a.proposal.bring, []);
    assert.ok(!w.folderAsks.some((p) => p.startsWith('/manualimport?folder=')));
  } finally {
    PACK_FILES.splice(0, PACK_FILES.length, ...saved);
  }
});

// Review of Nov 29 (kept last: it changes the pack's names for good). A sample, a trailer or an extra is never an episode.
test('a sample file in the download is never offered to bring as the episode', async () => {
  // The pack has only a sample of "Velvet Ash" (E06): a short clip under the release's name.
  PACK[4] = `${PACK[4]}-sample`;
  PACK_FILES[4].name = `Other.Made.Up.Show.S01.480p.WEB-DL.x264-GRP/Sample/${PACK[4]}.mkv`;
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(a.proposal.bring.map((b) => b.name), []);
});

// Nov 29, the owner: three files of one season set aside in two holding folders. Every file set aside is listed with a
// hint, can be deleted in one tap (to a trash on the same disk, Undo, gone after 7 days), and one that is a better copy
// of an episode the library has can be used instead of that episode's file (a swap by the same run machinery).
const { asideList, asideDelete, asideUndo, asideSwap, asideTrashTick, trashDirOf, TRASH_KEEP_MS } = await import('../src/engines/asidetrash.ts');
const { seasonSwap } = await import('../src/engines/placeseason.ts');

/** The owner's season after the chain moved: the HDTV-1080p copy of E05 set aside, E05 holding the pack's 480p file. */
async function afterChain() {
  const w = world();
  const a = await seasonProposal(w.deps, 8, 1, [HDTV]);
  assert.ok(a.ok && a.source === 'library');
  await seasonConfirm(w.deps, 8, 1, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), [HDTV]);
  w.engineWorks();
  await seasonTick(w.deps);
  // The rescan the run asked for has ended too.
  w.engineWorks();
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  return { w, run, aside: run.files.find((f) => f.aside)! };
}
const epsOf = (w: ReturnType<typeof world>) => ({ eps: w.eps.map((e) => ({ ...e })), files: w.files.map((f) => ({ ...f })) });

test('every file set aside in the season is listed, from every run, with its size, quality, episode and what to do with it', async () => {
  const { w, run } = await afterChain();
  // An older run of the same season left one more file set aside, in its own holding folder.
  const oldHold = path.join(path.dirname(run.hold), '8-s1-1000');
  const oldFile = path.join(oldHold, 'set aside', `${SHOW} (2001) - S01E03 - Copper Road [WEBDL-480p].mkv`);
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.writeFileSync(oldFile, Buffer.alloc(77, 1));
  const runs = w.store.get<Run[]>(SEASON_PLACE_KEY)!;
  w.store.set(SEASON_PLACE_KEY, [...runs, { ...structuredClone(runs[0]), at: 1000, hold: oldHold, files: [{ from: lib(3, TITLES[2]), held: oldFile, engineFrom: lib(3, TITLES[2]), engineHeld: oldFile, name: path.basename(oldFile), size: 77, fileId: 91, atIds: [203], episodeIds: [], line: 'S01E03 → set aside', aside: true, subs: [], end: 'aside' }] }]);
  const list = asideList(w.store, epsOf(w), 8, 1, Date.now());
  // Neither file was ever told by anything but its library name: never "a copy of an episode the library has".
  assert.deepEqual(list.map((x) => [x.number, x.size, x.quality, x.hint, x.state]), [
    [3, 77, 'WEBDL-480p', { has: true, number: 3, told: false }, 'aside'],
    [5, 555, 'HDTV-1080p', { has: true, number: 5, told: false }, 'aside'],
  ]);
  // The HDTV-1080p copy names E05, which has another quality now: it may be used instead, said as not told; the 480p copy
  // of E03 may not.
  assert.deepEqual(list.map((x) => x.swap ?? null), [null, { number: 5, quality: 'HDTV-1080p', unsure: true }]);
});

test('Delete moves the file set aside and its subtitles to a trash on the same disk at once; Undo puts them back', async () => {
  const { w, run, aside } = await afterChain();
  const sub = fs.readdirSync(path.dirname(aside.held)).find((n) => n.endsWith('.en.srt'))!;
  const a = await asideDelete(w.deps, 8, 1, run.at, aside.fileId);
  assert.ok(a.ok);
  const trash = trashDirOf(run);
  assert.ok(trash.startsWith(path.join(w.root, '.cineharbor', 'trash')));
  assert.ok(fs.existsSync(path.join(trash, path.basename(aside.held))));
  assert.ok(fs.existsSync(path.join(trash, sub)));
  assert.ok(!fs.existsSync(aside.held));
  assert.equal(asideList(w.store, epsOf(w), 8, 1, Date.now())[0].state, 'trashed');
  // A second tap: nothing more.
  assert.deepEqual(await asideDelete(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'gone' });
  assert.deepEqual(await asideUndo(w.deps, 8, 1, run.at, aside.fileId), { ok: true });
  assert.ok(fs.existsSync(aside.held));
  assert.ok(fs.existsSync(path.join(path.dirname(aside.held), sub)));
  assert.equal(asideList(w.store, epsOf(w), 8, 1, Date.now())[0].state, 'aside');
});

test('a file outside its run\'s set-aside folder, or a link, is never deleted; nor while a run of the show is open', async () => {
  const { w, run, aside } = await afterChain();
  // The record says a file elsewhere (a library file): refused, nothing moved.
  const runs = w.store.get<Run[]>(SEASON_PLACE_KEY)!;
  const libFile = w.host(lib(5, TITLES[4]))!;
  runs[0].files.find((f) => f.aside)!.held = libFile;
  w.store.set(SEASON_PLACE_KEY, runs);
  assert.deepEqual(await asideDelete(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'not_aside' });
  assert.ok(fs.existsSync(libFile));
  // A link in the set-aside folder that points at a library file: refused.
  const link = path.join(path.dirname(aside.held), 'link.mkv');
  fs.symlinkSync(libFile, link);
  runs[0].files.find((f) => f.aside)!.held = link;
  w.store.set(SEASON_PLACE_KEY, runs);
  assert.deepEqual(await asideDelete(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'not_aside' });
  assert.ok(fs.existsSync(libFile));
  // A run of the show open: refused.
  runs[0].files.find((f) => f.aside)!.held = aside.held;
  w.store.set(SEASON_PLACE_KEY, [...runs, { ...structuredClone(runs[0]), at: run.at + 1, phase: 'sent', files: [] }]);
  assert.deepEqual(await asideDelete(w.deps, 8, 1, run.at, aside.fileId), { ok: false, why: 'busy' });
  assert.ok(fs.existsSync(aside.held));
});

test('a delete cut by a restart is settled by the disk; the trash is emptied after 7 days; State now marks what is late or stuck', async () => {
  const { w, run, aside } = await afterChain();
  // Saved as on its way, the file already in the trash (the restart came before the record was finished).
  const runs = w.store.get<Run[]>(SEASON_PLACE_KEY)!;
  const trash = trashDirOf(run);
  fs.mkdirSync(trash, { recursive: true });
  const inTrash = path.join(trash, path.basename(aside.held));
  fs.renameSync(aside.held, inTrash);
  const long = Date.now() - 3_600_000;
  Object.assign(runs[0].files.find((f) => f.aside)!, { trashing: long, trash: { dir: trash, file: inTrash, subs: [], at: long } });
  w.store.set(SEASON_PLACE_KEY, runs);
  assert.ok(seasonPlaceLine(w.store.get, Date.now()).broken.some((b) => /stopped halfway/.test(b)));
  await asideTrashTick(w.deps);
  let f = w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((x) => x.aside)!;
  assert.equal(f.end, 'trashed');
  assert.deepEqual(seasonPlaceLine(w.store.get, Date.now()).broken, []);
  // Eight days on and not emptied: State now says so; the tick empties it (only that file, in the trash).
  const later = Date.now() + TRASH_KEEP_MS + 86_400_000 + 60_000;
  assert.ok(seasonPlaceLine(w.store.get, later).broken.some((b) => /in the trash/.test(b)));
  await asideTrashTick({ ...w.deps, now: () => later });
  f = w.store.get<Run[]>(SEASON_PLACE_KEY)![0].files.find((x) => x.aside)!;
  assert.equal(f.end, 'deleted');
  assert.ok(!fs.existsSync(inTrash));
  assert.ok(fs.existsSync(w.host(lib(5, TITLES[4]))!));
  assert.match(seasonPlaceReport(w.store.get), /deleted/);
});

test('"Use this one instead": the better copy set aside goes into its episode, and the file there is set aside in its place', async () => {
  const { w, run, aside } = await afterChain();
  const before = w.files.find((f) => f.id === w.eps[4].episodeFileId)!;
  // Nothing but its library name says what it holds: only with the owner's "I know it is episode 5".
  const a = await asideSwap(w.deps, 8, 1, run.at, aside.fileId, true);
  assert.deepEqual(a, { ok: true, files: 1 });
  const swap = w.store.get<Run[]>(SEASON_PLACE_KEY)!.find((r) => r.at !== run.at)!;
  // The current file is set aside first, with its subtitles; the better copy sent with E05 named, by Move on the disk.
  const imp = w.posts.filter((p) => p.name === 'ManualImport').at(-1)!;
  assert.equal(imp.importMode, 'Move');
  assert.deepEqual(imp.files!.map((f) => f.episodeIds), [[205]]);
  w.engineWorks();
  await seasonTick(w.deps);
  await seasonTick(w.deps);
  const done = w.store.get<Run[]>(SEASON_PLACE_KEY)!.find((r) => r.at === swap.at)!;
  assert.equal(done.phase, 'done');
  assert.equal(w.files.find((f) => f.id === w.eps[4].episodeFileId)!.size, 555);
  // The 480p file is now set aside (listed, can be deleted); the HDTV copy is no longer listed as set aside.
  const list = asideList(w.store, epsOf(w), 8, 1, Date.now());
  assert.deepEqual(list.map((x) => [x.size, x.state]), [[before.size, 'aside']]);
  // The file now in E05 was not checked: the one it replaced says so, and can still be deleted.
  assert.deepEqual(list[0].hint, { has: true, number: 5, told: true, unchecked: true });
  assert.deepEqual(w.state.deletedByEngine, []);
  assert.match(seasonPlaceReport(w.store.get), /used instead/);
});

// Review (P): in a shifted season the library name is the engine's old guess, the very thing that was wrong.
test('"Use this one instead" never rests on the file\'s own library name alone; with a download\'s file of its size naming the episode it goes ahead', async () => {
  let { w, run, aside } = await afterChain();
  // The download program no longer has the pack (seeded out and removed): nothing but the library name "S01E05 - Glass Orchard" says what it holds.
  let a = await seasonSwap({ ...w.deps, torrents: async () => [] }, 8, 1, run.at, aside.fileId);
  assert.notDeepEqual(a, { ok: true, files: 1 }, 'swapped on the library name alone');
  assert.deepEqual(a, { ok: false, why: 'not_told' });
  assert.ok(fs.existsSync(aside.held));
  // A download's file of exactly its size whose name says E05's title: evidence, no "I know" needed.
  ({ w, run, aside } = await afterChain());
  const torrents = async () => [...PACK_FILES, { name: 'Other.Made.Up.Show.S01E05.Glass.Orchard.1080p.HDTV.x264-GRP/Other.Made.Up.Show.S01E05.Glass.Orchard.1080p.HDTV.x264-GRP.mkv', size: 555, hash: 'cd'.repeat(20), progress: 1 }];
  a = await asideSwap({ ...w.deps, torrents }, 8, 1, run.at, aside.fileId);
  assert.deepEqual(a, { ok: true, files: 1 });
  w.engineWorks();
  await seasonTick(w.deps);
  await seasonTick(w.deps);
  const list = asideList(w.store, epsOf(w), 8, 1, Date.now());
  assert.equal(list[0].hint?.unchecked, undefined);
});

// Review (low): two devices: one tap of the show at a time, and each write reads the record again first.
test('Delete and "Use this one instead" of one show never run at once; a write keeps what changed in the record meanwhile', async () => {
  const { w, run, aside } = await afterChain();
  const both = await Promise.all([asideDelete(w.deps, 8, 1, run.at, aside.fileId), asideSwap(w.deps, 8, 1, run.at, aside.fileId, true)]);
  assert.equal(both.filter((x) => x.ok).length, 1, JSON.stringify(both));
  assert.ok(both.some((x) => !x.ok && x.why === 'busy'), JSON.stringify(both));
  // The delete went first: its trash record is whole.
  const f = w.store.get<Run[]>(SEASON_PLACE_KEY)!.find((r) => r.at === run.at)!.files.find((x) => x.aside)! as { end?: string; trash?: { file: string } };
  assert.equal(f.end, 'trashed');
  assert.ok(f.trash && fs.existsSync(f.trash.file));
  // Undo while something else of the run changes during the move (another file of the run marked): kept.
  const disk = { ...realDisk, rename: async (a2: string, b2: string) => {
    const runs = w.store.get<Run[]>(SEASON_PLACE_KEY)!;
    runs.find((r) => r.at === run.at)!.files.find((x) => !x.aside)!.subsLeft = 9;
    w.store.set(SEASON_PLACE_KEY, runs);
    return realDisk.rename(a2, b2);
  } };
  assert.deepEqual(await asideUndo({ ...w.deps, disk }, 8, 1, run.at, aside.fileId), { ok: true });
  const after = w.store.get<Run[]>(SEASON_PLACE_KEY)!.find((r) => r.at === run.at)!;
  assert.equal(after.files.find((x) => !x.aside)!.subsLeft, 9);
  assert.equal(after.files.find((x) => x.aside)!.end, 'aside');
});

test('"Use this one instead" is refused when Plex counts the season otherwise, the title names no single episode, or the import fails; both files stay on the disk', async () => {
  // Plex shifted: refused, nothing moved.
  let { w, run, aside } = await afterChain();
  const plexShifted = async () => Object.assign(TITLES.map((t, i) => ({ season: 1, index: i + 2, title: t, sizes: [] as number[] })), { ordering: 'tmdbAiring' });
  assert.deepEqual(await seasonSwap({ ...w.deps, plex: plexShifted }, 8, 1, run.at, aside.fileId), { ok: false, why: 'plex_other' });
  assert.ok(fs.existsSync(aside.held));
  // The import refused by the engine: everything back where it was.
  ({ w, run, aside } = await afterChain());
  const inE5 = w.host(w.files.find((f) => f.id === w.eps[4].episodeFileId)!.path)!;
  const post = w.engine.post;
  w.engine.post = async (p: string, body: never) => ((body as { name: string }).name === 'ManualImport' ? Promise.reject(new Error('HTTP 400 bad')) : post(p, body));
  await asideSwap(w.deps, 8, 1, run.at, aside.fileId, true);
  await seasonTick(w.deps);
  w.engine.post = post;
  assert.ok(fs.existsSync(aside.held));
  assert.ok(fs.existsSync(inE5));
});
