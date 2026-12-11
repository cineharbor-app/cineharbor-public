// The owner's 1990 show (report of Dec 3): 46 aired episodes missing across eight seasons, while a whole-series DVD pack
// ("<Show> (1990-2000 Complete Series) DVDRIP", 4:3 XviD files of about 350 MB, each named "<Show> - S10E11 - <title>.avi")
// sat downloaded whole in the download program, its import by the shows engine having brought nothing. The library's
// other episodes were 1080p web files of 3-4 GB. "Bring it from the download" found the pack's files by their titles,
// then refused every one as "too small to be the whole episode": the rule compared each file with half the middle size of
// the season's LIBRARY files, so a whole DVD episode was judged against HD ones ten times its size. And "Download all
// missing" brought from one season only, then searched every other season's missing episodes anew, though the pack held
// them. Titles and names here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bringdvd-'));
const { seasonTick, bringRefusedReport, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');
const { bringPlan, startBringSearch, bringSearchTick, bringSearchReport, BRING_SEARCH_KEY } = await import('../src/engines/bringfrom.ts');

const SHOW = 'Quayside Made Up Lane';
const SERIES = `/data/TV/${SHOW} (1990) {tvdb-9}`;
const PACK_TOP = `${SHOW} (1990-1991 Complete Series)`;
const PACK_SAVE = '/data/.downloads/packs';
const PACK_HASH = 'ab'.repeat(20);
const MB = 1024 * 1024;
const two = (n: number) => String(n).padStart(2, '0');
const TITLES: Record<number, string[]> = {
  1: ['Pilot Lights', 'Copper Rings', 'Salt Harbor', 'Glass Pier', 'Velvet Docks'],
  2: ['Tin Lanterns', 'Hollow Masts', 'Amber Tide', 'Paper Gulls', 'Cobalt Rope'],
};
const lib = (s: number, n: number) => `${SERIES}/Season ${two(s)}/${SHOW} (1990) - S${two(s)}E${two(n)} - ${TITLES[s][n - 1]} [WEBDL-1080p].mkv`;

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number; airDateUtc: string };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };
type PackFile = { name: string; size: number; hash: string; progress: number; enginePath: string; path: string };

/** A file of `size` bytes that takes no room (the sizes are real ones: GB for the library, hundreds of MB for the pack). */
function sparse(p: string, size: number) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const fd = fs.openSync(p, 'w');
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
}

/**
 * Two seasons of five episodes. The library holds 1080p web files (about 3.3 GB) for all but `missing`; the whole-series
 * DVD pack holds every episode as a 4:3 XviD file of about 350 MB (`packSize` changes one), on the show's own disk.
 */
function world(o: { missing?: string[]; packSize?: Record<string, number>; singles?: { name: string; size: number; hash: string }[]; runtime?: number; noPack?: boolean } = {}) {
  const missing = new Set(o.missing ?? ['1:3', '2:2']);
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : null);
  const eps: Ep[] = [];
  const files: File[] = [];
  const packFiles: PackFile[] = [];
  let nextId = 30;
  for (const s of [1, 2]) {
    TITLES[s].forEach((title, i) => {
      const n = i + 1;
      const e: Ep = { id: 100 * s + n, seasonNumber: s, episodeNumber: n, title, hasFile: false, episodeFileId: 0, airDateUtc: '1990-10-04T00:00:00Z' };
      eps.push(e);
      const inTorrent = `${PACK_TOP}/Season ${s}/${SHOW} - S${two(s)}E${two(n)} - ${title}.avi`;
      const size = o.packSize?.[`${s}:${n}`] ?? (340 + 7 * n + s) * MB;
      const f = { name: path.posix.basename(inTorrent), size, hash: PACK_HASH, progress: 1, path: inTorrent, enginePath: `${PACK_SAVE}/${inTorrent}` };
      packFiles.push(f);
      sparse(host(f.enginePath)!, size);
      if (missing.has(`${s}:${n}`)) return;
      // The library's own HD file of that episode (not the pack's: another download).
      const id = nextId++;
      const p = lib(s, n);
      const hd = (3300 + 37 * n + 11 * s) * MB;
      files.push({ id, seasonNumber: s, path: p, relativePath: path.posix.relative(SERIES, p), size: hd, sceneName: `${SHOW.replace(/ /g, '.')}.S${two(s)}E${two(n)}.1080p.WEB-DL.H.264-GRP`, quality: { quality: { id: 3, name: 'WEBDL-1080p' } }, languages: [{ id: 1 }] });
      sparse(host(p)!, hd);
      Object.assign(e, { hasFile: true, episodeFileId: id });
    });
  }
  const singles = (o.singles ?? []).map((x) => ({ name: x.name, size: x.size, hash: x.hash, progress: 1, path: x.name, enginePath: `/data/.downloads/${x.name}` }));
  for (const x of singles) sparse(host(x.enginePath)!, x.size);
  const all = [...(o.noPack ? [] : packFiles), ...singles];
  const asks: string[] = [];
  const puts: { p: string; body: { episodeIds?: number[]; monitored?: boolean } }[] = [];
  const posts: { name: string; importMode?: string; files?: { path: string; episodeIds: number[] }[]; episodeIds?: number[] }[] = [];
  const state = { commands: [] as { id: number; name: string; status: string; body: unknown }[] };
  const runImport = (body: { files: { path: string; episodeIds: number[] }[]; importMode?: string }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      if (first.episodeFileId) continue;
      const dest = `${SERIES}/Season ${two(first.seasonNumber)}/${SHOW} (1990) - S${two(first.seasonNumber)}E${two(first.episodeNumber)} - ${first.title} [DVD].avi`;
      fs.mkdirSync(path.dirname(host(dest)!), { recursive: true });
      if (body.importMode === 'Copy') fs.linkSync(src, host(dest)!);
      else fs.renameSync(src, host(dest)!);
      const id = nextId++;
      files.push({ id, seasonNumber: first.seasonNumber, path: dest, relativePath: path.posix.relative(SERIES, dest), size: fs.statSync(host(dest)!).size, sceneName: null, quality: null, languages: [] });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  // The shows engine's manual import by folder: the folder's video files, each "not an upgrade" or fine.
  const lookItem = (f: { enginePath: string; size: number }) => ({ path: f.enginePath, size: f.size, quality: { quality: { id: 2, name: 'DVD' } }, languages: [{ id: 1 }], releaseGroup: null, rejections: [] });
  const engine = {
    get: async (p: string) => {
      asks.push(p);
      if (p === '/series/9') return { title: SHOW, year: 1990, tvdbId: 9009, path: SERIES, runtime: o.runtime ?? 45, monitored: true, seasons: [1, 2].map((seasonNumber) => ({ seasonNumber, monitored: true })) };
      if (p === '/episode?seriesId=9') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=9') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=9')) return [];
      if (p.startsWith('/queue')) return { records: [] };
      // The pack is in the download program's own category for packs: the shows engine does not track it.
      if (p.startsWith('/manualimport?downloadId=')) return [];
      const m0 = /^\/manualimport\?folder=([^&]+)&filterExistingFiles=false$/.exec(p);
      if (m0) {
        const folder = decodeURIComponent(m0[1]);
        return all.filter((f) => f.enginePath === folder || path.posix.dirname(f.enginePath) === folder).map(lookItem);
      }
      if (p === '/command') return state.commands;
      const m = /^\/command\/(\d+)$/.exec(p);
      if (m) return state.commands.find((x) => x.id === Number(m[1]));
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      posts.push(body);
      const c = { id: 70 + state.commands.length + 1, name: (body as { name: string }).name, status: 'started', body };
      state.commands.push(c);
      return { id: c.id };
    },
    put: async (p: string, body: never) => void puts.push({ p, body }),
    delete: async () => {},
  };
  const logs: string[] = [];
  const m = new Map<string, unknown>();
  const store = { m, get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  // Plex counts like the shows engine and lists the episodes that have a file.
  const plex = async () =>
    Object.assign(
      eps.filter((e) => e.hasFile).map((e) => ({ season: e.seasonNumber, index: e.episodeNumber, title: e.title, sizes: [files.find((f) => f.id === e.episodeFileId)?.size ?? 0] })),
      { ordering: 'tvdbAiring' },
    );
  const torrents = async (show: string) => (show === SHOW ? all.filter((f) => fs.existsSync(host(f.enginePath)!)).map((f) => ({ ...f })) : []);
  const deps = { engine: engine as never, store, hostPath: host, plex, torrents, scan: async () => {}, log: (x: string) => void logs.push(x), disk: realDisk };
  const engineWorks = () => {
    for (const c of state.commands.filter((x) => x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body as never);
      c.status = 'completed';
    }
  };
  return { host, eps, files, posts, asks, puts, logs, store, deps, engineWorks, packFiles };
}
type Job = { phase: string; brought: number[]; searched?: number[] | null; after?: { placed: number[]; searched: number[] } };
const searches = (w: ReturnType<typeof world>) => w.posts.filter((x) => /Search$/.test(x.name)).map((x) => [x.name, x.episodeIds ?? null]);

test("a whole-series DVD pack's file is offered for a missing episode, though the library's other files of the season are HD and ten times larger", async () => {
  const w = world();
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok, JSON.stringify(p));
  assert.deepEqual(p.refused, [], bringRefusedReport(w.store.get));
  assert.deepEqual(p.offers.map((x) => [x.episodeId, x.number]), [[103, 3]], w.logs.join('\n'));
  assert.match(p.offers[0].name, /S01E03 - Salt Harbor\.avi$/);
});

test('a cut inside a pack is still too small: it is judged by the pack\'s own files of the season', async () => {
  const w = world({ packSize: { '1:3': 60 * MB } });
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[3, 'too_small']]);
});

test("a single standard-definition download is judged by the episode's running time, not by the HD files beside it", async () => {
  // Only one file, no pack of it: an XviD DVD rip of the missing episode (a 45-minute episode in 230 MB) is an episode...
  let w = world({ missing: ['1:3'], noPack: true, singles: [{ name: `${SHOW.replace(/ /g, '.')}.S01E03.Salt.Harbor.DVDRip.XviD-OLD.avi`, size: 230 * MB, hash: 'cd'.repeat(20) }] });
  let p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => x.number), [3], bringRefusedReport(w.store.get));
  // ...and a few minutes of it are not; nor is an HD single far smaller than the season's HD files.
  for (const single of [
    { name: `${SHOW.replace(/ /g, '.')}.S01E03.Salt.Harbor.DVDRip.XviD-OLD.avi`, size: 40 * MB, hash: 'cd'.repeat(20) },
    { name: `${SHOW.replace(/ /g, '.')}.S01E03.Salt.Harbor.1080p.WEB-DL.H.264-GRP.mkv`, size: 600 * MB, hash: 'ef'.repeat(20) },
  ]) {
    w = world({ missing: ['1:3'], noPack: true, singles: [single] });
    p = await bringPlan(w.deps, 9, 1);
    assert.ok(p.ok);
    assert.deepEqual(p.offers, [], single.name);
    assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[3, 'too_small']], single.name);
  }
});

test('Download all missing brings from every season a download has, one run after another, and searches only what none has', async () => {
  // S01E03 and S02E02 are in the pack; S02E05's pack file is a cut (too small): that one is searched.
  const w = world({ missing: ['1:3', '2:2', '2:5'], packSize: { '2:5': 30 * MB } });
  await startBringSearch(w.deps as never, 9, null).done;
  let job = w.store.get<Job[]>(BRING_SEARCH_KEY)![0];
  assert.equal(job.phase, 'waiting');
  // Both seasons' episodes are kept from the search (not followed while they are brought); only S02E05 is searched.
  assert.deepEqual([...job.brought].sort(), [103, 202]);
  assert.deepEqual(searches(w), [['EpisodeSearch', [205]]]);
  const unf = w.puts.filter((x) => x.p === '/episode/monitor' && x.body.monitored === false).flatMap((x) => x.body.episodeIds ?? []);
  assert.deepEqual(unf.sort(), [103, 202]);
  // Season 1's run first (one run per show).
  let runs = w.store.get<{ season: number; bring: { episodeIds: number[] }[] }[]>(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => [r.season, r.bring.flatMap((b) => b.episodeIds)]), [[1, [103]]]);
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  // The engine still at work (its rescan after season 1's import): season 2 waits for it, nothing is searched.
  await bringSearchTick(w.deps as never);
  assert.deepEqual(w.store.get<unknown[]>(SEASON_PLACE_KEY)!.length, 1);
  assert.deepEqual(searches(w), [['EpisodeSearch', [205]]]);
  w.engineWorks();
  await bringSearchTick(w.deps as never);
  // Then season 2's, by the same job; nothing more searched meanwhile.
  runs = w.store.get(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => [r.season, r.bring.flatMap((b) => b.episodeIds)]).sort(), [[1, [103]], [2, [202]]]);
  job = w.store.get<Job[]>(BRING_SEARCH_KEY)![0];
  assert.equal(job.phase, 'waiting');
  assert.deepEqual(searches(w), [['EpisodeSearch', [205]]]);
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  w.engineWorks();
  await bringSearchTick(w.deps as never);
  job = w.store.get<Job[]>(BRING_SEARCH_KEY)![0];
  assert.equal(job.phase, 'done');
  assert.deepEqual([...job.after!.placed].sort(), [103, 202]);
  assert.deepEqual(job.after!.searched, []);
  assert.ok(w.eps.find((e) => e.id === 103)!.hasFile && w.eps.find((e) => e.id === 202)!.hasFile);
  // Followed again, both; no second search; the pack's files are all still there (links).
  const refollow = w.puts.filter((x) => x.p === '/episode/monitor' && x.body.monitored === true).at(-1)!;
  assert.deepEqual([...refollow.body.episodeIds!].sort(), [103, 202]);
  assert.deepEqual(searches(w), [['EpisodeSearch', [205]]]);
  for (const f of w.packFiles) assert.ok(fs.existsSync(w.host(f.enginePath)!), f.name);
  assert.match(bringSearchReport(w.store.get), /brought 2 .*afterwards 2 in their episodes, 0 searched/);
});

test("a season whose turn comes but whose file can no longer be brought is searched at the end, the other season's still brought", async () => {
  const w = world({ missing: ['1:3', '2:2'] });
  await startBringSearch(w.deps as never, 9, null).done;
  assert.deepEqual(searches(w), []);
  // Season 2's file leaves the download before its turn.
  fs.rmSync(w.host(w.packFiles.find((f) => f.name.includes('S02E02'))!.enginePath)!);
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  w.engineWorks();
  await bringSearchTick(w.deps as never);
  const job = w.store.get<Job[]>(BRING_SEARCH_KEY)![0];
  assert.equal(job.phase, 'done');
  assert.deepEqual(job.after, { placed: [103], searched: [202] });
  assert.deepEqual(searches(w), [['EpisodeSearch', [202]]]);
});

test('a restart between two seasons\' runs carries on with the next season from the saved job', async () => {
  const w = world({ missing: ['1:3', '2:2'] });
  await startBringSearch(w.deps as never, 9, null).done;
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  w.engineWorks();
  // Core restarts here: only the stored job and runs remain; the next tick carries on.
  const saved = structuredClone(w.store.get<Job[]>(BRING_SEARCH_KEY));
  w.store.set(BRING_SEARCH_KEY, saved);
  await bringSearchTick(w.deps as never);
  const runs = w.store.get<{ season: number }[]>(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => r.season).sort(), [1, 2]);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'waiting');
});

test("the next season's turn waits on an engine at work only so long; then its episodes are searched", async () => {
  const w = world({ missing: ['1:3', '2:2'] });
  await startBringSearch(w.deps as never, 9, null).done;
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  // The engine stays at work (its rescan never ends here).
  await bringSearchTick(w.deps as never);
  let job = w.store.get<(Job & { turnSince?: number })[]>(BRING_SEARCH_KEY)!;
  assert.equal(job[0].phase, 'waiting');
  assert.ok(job[0].turnSince, 'the wait is saved, so a restart counts on');
  job[0].turnSince! -= 31 * 60_000;
  w.store.set(BRING_SEARCH_KEY, job);
  await bringSearchTick(w.deps as never);
  job = w.store.get(BRING_SEARCH_KEY)!;
  assert.equal(job[0].phase, 'done');
  assert.deepEqual(job[0].after, { placed: [103], searched: [202] });
  assert.deepEqual(searches(w), [['EpisodeSearch', [202]]]);
});

// ---------- the pack's own import left them out: brought from it by themselves (Dec 3) ----------

const { bringSearchLine } = await import('../src/engines/bringfrom.ts');
/** The whole-show pack job of that pack, kept after an import that left `lack` without a file. */
const keptPack = (lack: string[]) => ({ seriesId: 9, show: SHOW, title: PACK_TOP, mode: { kind: 'missing' }, at: 1, hash: PACK_HASH, selected: true, wantedEps: lack, unparsed: 1, kept: true, checkedAt: 1, told: { at: 1, have: 0, lack } });
type PackJob = Job & { pack?: string; why?: string; waitWhy?: string; phaseAt: number; at: number };

test("a kept pack's missing episodes are brought from that very pack by themselves: never searched, never unfollowed, and once only", async () => {
  // S02E04's file in the pack is a cut; another download has it whole. The pack's bring takes only the pack's own files.
  const single = { name: `${SHOW.replace(/ /g, '.')}.S02E04.Paper.Gulls.DVDRip.XviD-OLD.avi`, size: 230 * MB, hash: 'cd'.repeat(20) };
  const w = world({ missing: ['1:3', '2:2', '2:4'], packSize: { '2:4': 20 * MB }, singles: [single] });
  w.store.set('packs.series', [keptPack(['1:3', '2:2', '2:4'])]);
  await bringSearchTick(w.deps as never);
  let jobs = w.store.get<PackJob[]>(BRING_SEARCH_KEY)!;
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].pack, PACK_HASH);
  assert.equal(jobs[0].phase, 'waiting');
  let runs = w.store.get<{ season: number; bring: { hash: string; episodeIds: number[] }[] }[]>(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => [r.season, r.bring.flatMap((b) => b.episodeIds)]), [[1, [103]]]);
  for (let i = 0; i < 3; i++) {
    await seasonTick(w.deps);
    w.engineWorks();
    await seasonTick(w.deps);
    w.engineWorks();
    await bringSearchTick(w.deps as never);
  }
  runs = w.store.get(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => [r.season, r.bring.flatMap((b) => b.episodeIds)]).sort(), [[1, [103]], [2, [202]]]);
  for (const r of runs) for (const b of r.bring) assert.equal(b.hash, PACK_HASH);
  jobs = w.store.get(BRING_SEARCH_KEY)!;
  assert.equal(jobs.length, 1, 'once only');
  assert.equal(jobs[0].phase, 'done');
  assert.deepEqual([...jobs[0].after!.placed].sort(), [103, 202]);
  assert.deepEqual(jobs[0].after!.searched, []);
  // Nothing searched, nothing followed or unfollowed, the episode only another download has left alone.
  assert.deepEqual(searches(w), []);
  assert.deepEqual(w.puts, []);
  assert.ok(!w.eps.find((e) => e.id === 204)!.hasFile);
  // The pack's files are all still there (links), and the report says whose bring it was.
  for (const f of w.packFiles) assert.ok(fs.existsSync(w.host(f.enginePath)!), f.name);
  assert.match(bringSearchReport(w.store.get), /show 9: done .*from the pack abababab/);
});

test("the owner's Download all missing, tapped while a pack's bring runs, is kept and done once it ended", async () => {
  const w = world({ missing: ['1:3', '2:2'] });
  w.store.set('packs.series', [keptPack(['1:3', '2:2'])]);
  await bringSearchTick(w.deps as never);
  const a = startBringSearch(w.deps as never, 9, null);
  await a.done;
  assert.equal(a.already, true);
  let jobs = w.store.get<(PackJob & { ownerAsked?: { season: number | null } })[]>(BRING_SEARCH_KEY)!;
  assert.deepEqual(jobs[0].ownerAsked, { season: null });
  for (let i = 0; i < 3; i++) {
    await seasonTick(w.deps);
    w.engineWorks();
    await seasonTick(w.deps);
    w.engineWorks();
    await bringSearchTick(w.deps as never);
  }
  jobs = w.store.get(BRING_SEARCH_KEY)!;
  assert.equal(jobs.length, 2);
  const owner = jobs.find((j) => !j.pack)!;
  // Nothing was left to bring: the owner's job searched the show as it always did.
  assert.equal(owner.phase, 'done');
  assert.deepEqual(searches(w), [['SeriesSearch', null]]);
});

test("a pack's bring the library refuses for now (somebody watching) waits for it, a day at most, and is not marked stuck meanwhile", async () => {
  const w = world({ missing: ['1:3'] });
  let busy: string | null = 'viewing_now';
  const deps = { ...w.deps, busy: () => busy };
  w.store.set('packs.series', [keptPack(['1:3'])]);
  await bringSearchTick(deps as never);
  let jobs = w.store.get<PackJob[]>(BRING_SEARCH_KEY)!;
  assert.equal(jobs[0].phase, 'planning');
  assert.equal(jobs[0].waitWhy, 'viewing_now');
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  assert.deepEqual(bringSearchLine(w.store.get, Date.now() + 2 * 3_600_000).broken, []);
  // A day later and still refused: given up, said why; nothing searched.
  jobs[0].at -= 25 * 3_600_000;
  jobs[0].phaseAt -= 25 * 3_600_000;
  w.store.set(BRING_SEARCH_KEY, jobs);
  await bringSearchTick(deps as never);
  jobs = w.store.get<PackJob[]>(BRING_SEARCH_KEY)!;
  assert.equal(jobs[0].phase, 'done');
  assert.match(jobs[0].why ?? '', /viewing_now/);
  assert.deepEqual(searches(w), []);
  // Not started again by itself for that pack; the run of the next one is the owner's tap.
  busy = null;
  await bringSearchTick(deps as never);
  assert.equal(w.store.get<PackJob[]>(BRING_SEARCH_KEY)!.length, 1);
});

test("the card's \"Bring them from the download\": the pack's bring again, now; a second tap adds nothing; a pack not kept says gone", async () => {
  const Fastify = (await import('fastify')).default;
  const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
  const w = world({ missing: ['1:3'] });
  w.store.set('packs.series', [keptPack(['1:3'])]);
  // Its own bring by itself ended, refused for a day; the owner taps once the cause is gone.
  w.store.set(BRING_SEARCH_KEY, [{ seriesId: 9, season: null, at: Date.now() - 86_400_000, phase: 'done', phaseAt: Date.now() - 3_600_000, brought: [], pack: PACK_HASH, why: 'refused for a day: viewing_now', after: { placed: [], searched: [] } }]);
  const app = Fastify();
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: w.deps.engine }) } as never, state: w.store, season: () => w.deps });
  const bad = await app.inject({ method: 'POST', url: '/api/series-packs/bring', payload: { hash: 'x' } });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: '/api/series-packs/bring', payload: { hash: PACK_HASH.toUpperCase() } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json(), { ok: true });
  await new Promise((r) => setTimeout(r, 50));
  const runs = w.store.get<{ season: number; bring: { episodeIds: number[] }[] }[]>(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => [r.season, r.bring.flatMap((b) => b.episodeIds)]), [[1, [103]]]);
  const again = await app.inject({ method: 'POST', url: '/api/series-packs/bring', payload: { hash: PACK_HASH } });
  assert.deepEqual(again.json(), { ok: true, already: true });
  assert.equal(w.store.get<unknown[]>(BRING_SEARCH_KEY)!.length, 2);
  const gone = await app.inject({ method: 'POST', url: '/api/series-packs/bring', payload: { hash: 'cd'.repeat(20) } });
  assert.equal(gone.statusCode, 404);
  assert.deepEqual(searches(w), []);
  await app.close();
});
