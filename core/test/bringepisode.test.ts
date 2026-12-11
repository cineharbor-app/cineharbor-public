// "Bring it from the download" where the owner taps (Nov 29, 0.9.338, the owner's 1993 show, season 1): three episodes
// "Missing", their files inside a whole-season pack from the private site that is seeding in the download program (it
// must go on seeding). The pack numbers the episodes otherwise (its E05 is the engine's E06: the two-part first story is
// one file there), each of its file names carries the episode's title. The shows engine had imported the pack's other
// files and let the pack go. Why it never offered these three: Sonarr 4.0.20's manual import by the download's id reads
// `trackedDownload.ImportItem.OutputPath`, and `ImportItem` is set only while a download is "downloading" or "import
// blocked" (`CompletedDownloadService.Check`); a download whose history says imported (or let go), tracked again after
// the engine restarted, has none, and the engine answers 500 (a NullReferenceException). Asked by the folder the file
// lies in, it lists the files. The owner's taps (the pack's "Download" that answered "already there", "Download all
// missing", the missing episode's row) now bring the episode from there by a link. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bring-'));
const { seasonTick, seasonPlaceLine, seasonPlaceReport, bringRefusedReport, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');
const { bringPlan, bringEpisodes, startBringSearch, bringSearchTick, bringSearchLine, bringSearchReport, noteOwnerFollow, BRING_SEARCH_KEY } = await import('../src/engines/bringfrom.ts');
const { HttpError } = await import('../src/engines/http.ts');
const { torrentFilesOf } = await import('../src/engines/placebytitle.ts');
const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
const { libraryRoutes } = await import('../src/routes/library.ts');

const SHOW = 'Harbor Of Made Up Stars';
const SERIES = `/data/TV/${SHOW} (1993) {tvdb-9}`;
const SEASON_DIR = `${SERIES}/Season 01`;
const two = (n: number) => String(n).padStart(2, '0');
const lib = (n: number, title: string) => `${SEASON_DIR}/${SHOW} (1993) - S01E${two(n)} - ${title} [WEBDL-480p].mkv`;
const PACK_TOP = 'Harbor.Of.Made.Up.Stars.S01.NF.WEB-DL.DDP2.0.x264-GRP';
const PACK_HASH = 'cd'.repeat(20);

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number; airDateUtc: string };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };

/**
 * The season: the engine counts the first story as two episodes; the pack as one, so its E0n is the engine's E0(n+1)
 * from its E02 on. The library has every episode from the pack (links, the same sizes) but those in `missing`.
 */
function world(o: { titles?: string[]; packTitles?: (string | null)[]; missing?: number[]; plexMoved?: boolean; plexSilent?: boolean; downloadIdAnswer?: 'error500' | 'list'; packDisk?: string } = {}) {
  // The pack's folder as the engines see it: on the show's own disk (`/data`), or on another library disk.
  const PACK_DIR = `${o.packDisk ?? '/data'}/.downloads/${PACK_TOP}`;
  const titles = o.titles ?? ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine', 'Tin Harbor'];
  const packTitles = o.packTitles ?? ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine', 'Tin Harbor'];
  const missing = new Set(o.missing ?? [6]);
  const packName = (i: number) => `Harbor.Of.Made.Up.Stars.S01E${two(i + 1)}${packTitles[i] ? `.${packTitles[i]!.replace(/ /g, '.')}` : ''}.NF.WEB-DL.DDP2.0.x264-GRP.mkv`;
  const packSize = (i: number) => 300 + i;
  const packFiles = packTitles.map((_, i) => ({ name: `${PACK_TOP}/${packName(i)}`, size: packSize(i), hash: PACK_HASH, progress: 1, enginePath: `${PACK_DIR}/${packName(i)}` }));
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : p.startsWith('/disks/') ? path.join(root, 'other-disks', p.slice('/disks/'.length)) : null);
  const eps: Ep[] = titles.map((t, i) => ({ id: 200 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: false, episodeFileId: 0, airDateUtc: '1993-01-01T00:00:00Z' }));
  const files: File[] = [];
  // The pack on the disk, seeding.
  fs.mkdirSync(host(PACK_DIR)!, { recursive: true });
  packFiles.forEach((f, i) => fs.writeFileSync(host(f.enginePath)!, Buffer.alloc(packSize(i), i + 1)));
  // The library: each engine episode's file a link of the pack's file of that story (the joined first story in E01+E02).
  const engineToPack = (n: number) => (n <= 2 ? 0 : n - 2);
  let nextId = 30;
  for (const e of eps) {
    if (missing.has(e.episodeNumber) || e.episodeNumber === 2) continue;
    const i = engineToPack(e.episodeNumber);
    const p = lib(e.episodeNumber, e.episodeNumber === 1 ? 'Lantern Gate' : e.title);
    const id = nextId++;
    files.push({ id, seasonNumber: 1, path: p, relativePath: path.posix.relative(SERIES, p), size: packSize(i), sceneName: packName(i).replace(/\.mkv$/, ''), quality: { quality: { id: 8, name: 'WEBDL-480p' } }, languages: [{ id: 1 }] });
    fs.mkdirSync(path.dirname(host(p)!), { recursive: true });
    fs.linkSync(host(packFiles[i].enginePath)!, host(p)!);
    Object.assign(e, { hasFile: true, episodeFileId: id });
    if (e.episodeNumber === 1) Object.assign(eps[1], { hasFile: true, episodeFileId: id });
  }
  const asks: string[] = [];
  const puts: { p: string; body: { episodeIds?: number[]; monitored?: boolean } }[] = [];
  const posts: { name: string; importMode?: string; files?: { path: string; episodeIds: number[]; downloadId?: string }[]; episodeIds?: number[] }[] = [];
  const state = { commands: [] as { id: number; name: string; status: string; body: unknown }[] };
  const runImport = (body: { files: { path: string; episodeIds: number[] }[]; importMode?: string }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      if (first.episodeFileId) continue;
      const dest = lib(first.episodeNumber, first.title);
      // Copy, as the engine does with hard links on: a second name, the download keeps its file.
      if (body.importMode === 'Copy') fs.linkSync(src, host(dest)!);
      else fs.renameSync(src, host(dest)!);
      const id = nextId++;
      files.push({ id, seasonNumber: 1, path: dest, relativePath: path.posix.relative(SERIES, dest), size: fs.statSync(host(dest)!).size, sceneName: null, quality: null, languages: [] });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  const lookItem = (i: number) => ({ path: packFiles[i].enginePath, size: packSize(i), quality: { quality: { id: 8, name: 'WEBDL-480p' } }, languages: [{ id: 1 }], releaseGroup: 'GRP', rejections: [{ reason: 'Not an upgrade for existing episode file(s)' }] });
  const engine = {
    get: async (p: string) => {
      asks.push(p);
      if (p === '/series/9') return { title: SHOW, year: 1993, tvdbId: 9009, path: SERIES, monitored: false, seasons: [{ seasonNumber: 1, monitored: false }] };
      if (p === '/episode?seriesId=9') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=9') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=9')) return [];
      if (p.startsWith('/queue')) return { records: [] };
      // Sonarr 4.0.20's GET /manualimport: given a series id it answers that show's files ALREADY IN THE LIBRARY, whatever
      // folder or download is named (ManualImportController.GetMediaFiles). The owner's report of Nov 29, 0.9.339.
      if (p.startsWith('/manualimport') && /[?&]seriesId=/.test(p)) return files.map((f) => ({ path: f.path, size: f.size, rejections: [] }));
      if (p.startsWith('/manualimport?downloadId=')) {
        // The engine's answer for a download it already imported, tracked again after its restart (no import path kept).
        if ((o.downloadIdAnswer ?? 'error500') === 'error500') throw new HttpError(500, 'Object reference not set to an instance of an object.', `http://sonarr/api/v3${p}`);
        return packFiles.map((_, i) => lookItem(i));
      }
      if (p === `/manualimport?folder=${encodeURIComponent(PACK_DIR)}&filterExistingFiles=false`) return packFiles.map((_, i) => lookItem(i));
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
  // Plex counts like the shows engine (the owner switched it), and lists only the episodes that have a file.
  const plex = async () => o.plexSilent ? null :
    Object.assign(
      eps.filter((e) => e.hasFile && e.episodeNumber !== 2).map((e) => ({ season: 1, index: o.plexMoved && e.episodeNumber > 2 ? e.episodeNumber - 1 : e.episodeNumber, title: e.episodeNumber === 1 ? 'Lantern Gate' : e.title, sizes: [files.find((f) => f.id === e.episodeFileId)?.size ?? 0] })),
      { ordering: o.plexMoved ? 'tmdbAiring' : 'tvdbAiring' },
    );
  const torrents = async (show: string) => (show === SHOW ? packFiles.map((f) => ({ ...f })) : []);
  const deps = { engine: engine as never, store, hostPath: host, plex, torrents, scan: async () => {}, log: (x: string) => void logs.push(x), disk: realDisk };
  const engineWorks = () => {
    for (const c of state.commands.filter((x) => x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body as never);
      c.status = 'completed';
    }
  };
  return { host, eps, files, posts, asks, puts, logs, store, deps, engineWorks, packFiles, state, PACK_DIR };
}

test("a missing episode whose file is in a pack already in the download program is offered by its title, also when the shows engine answers 500 for that download", async () => {
  const w = world();
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok, JSON.stringify(p));
  assert.deepEqual(p.offers.map((x) => [x.episodeId, x.number]), [[206, 6]], w.logs.join('\n'));
  assert.match(p.offers[0].name, /S01E05\.Velvet\.Ash/);
  assert.equal(p.offers[0].download, PACK_TOP);
  assert.equal(p.placeFirst, false);
  // Asked by the folder the file lies in, once the download's id gave nothing; and the log says why.
  assert.ok(w.asks.some((a) => a.startsWith('/manualimport?folder=')));
  assert.ok(w.logs.some((l) => /HTTP 500/.test(l) && /folder asked instead/.test(l)), w.logs.join('\n'));
  assert.ok(!w.logs.some((l) => /does not list it/.test(l)), w.logs.join('\n'));
});

// Nov 29, 16:08, 0.9.339 on the owner's Mac: still nothing offered. Sonarr 4.0.20's GET /manualimport with a series id
// answers the show's files already in the library, whatever folder or download it names: the download's file was never in
// the answer. Asked without it, the download's own files come.
test("the download's files are asked without the series' id (with it the shows engine answers the library's own files)", async () => {
  const w = world();
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => x.number), [6]);
  const looks = w.asks.filter((x) => x.startsWith('/manualimport'));
  assert.ok(looks.length >= 1);
  assert.ok(looks.every((x) => !/seriesId=/.test(x)), looks.join('\n'));
});

test('titles written joined, or with an article left out, still match: "KGate" for "K-Gate", "of Wardens" for "of the Wardens"', async () => {
  let w = world({ titles: ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'K-Gate', 'Hollow Pine', 'Tin Harbor'], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'KGate', 'Hollow Pine', 'Tin Harbor'] });
  let p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => x.number), [6], w.logs.join('\n'));
  w = world({ titles: ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'In the Hands of the Wardens', 'Hollow Pine', 'Tin Harbor'], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'in the Hands of Wardens', 'Hollow Pine', 'Tin Harbor'] });
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => x.number), [6], w.logs.join('\n'));
  // Still never a part of another title: "KGate" is not "K-Gate Rising".
  w = world({ titles: ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'K-Gate Rising', 'Hollow Pine', 'Tin Harbor'], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'KGate', 'Hollow Pine', 'Tin Harbor'] });
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
});

test('a file a download has for a missing episode but that is not offered says why, on the season and in the report', async () => {
  // Not listed by the shows engine (no folder known, and its download not looked at).
  let w = world();
  for (const f of w.packFiles) delete (f as { enginePath?: string }).enginePath;
  let p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[6, 'not_known']]);
  assert.match(bringRefusedReport(w.store.get), /S01E06: .*Velvet\.Ash.* — the shows engine's manual import does not list it/);
  // On another disk.
  w = world({ packDisk: '/disks/other' });
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[6, 'other_disk']]);
  // Not downloaded whole yet.
  w = world();
  w.packFiles[4].progress = 0.4;
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[6, 'not_whole']]);
  // Plex counting otherwise.
  w = world({ plexMoved: true });
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[6, 'plex_other']]);
});

test("one tap brings it by a link into its own episode; the pack's file is never moved or renamed, and the report says it", async () => {
  const w = world();
  const packFile = w.host(w.packFiles[4].enginePath)!;
  const before = fs.statSync(packFile).ino;
  const a = await bringEpisodes(w.deps, 9, 1, [206], 'episode');
  assert.deepEqual(a, { ok: true, brought: [206] });
  // The intent is saved before anything is sent (rule 1).
  const run = w.store.get<{ phase: string; bring: { episodeIds: number[]; via?: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'sent');
  assert.deepEqual(run.bring.map((b) => [b.episodeIds, b.via]), [[[206], 'episode']]);
  await seasonTick(w.deps);
  const imp = w.posts.filter((x) => x.name === 'ManualImport');
  assert.equal(imp.length, 1);
  assert.equal(imp[0].importMode, 'Copy');
  // The episode named outright, and not as the download's own import (nothing counts the torrent as handled).
  assert.deepEqual(imp[0].files!.map((f) => [f.path, f.episodeIds]), [[w.packFiles[4].enginePath, [206]]]);
  assert.ok(imp[0].files!.every((f) => !('downloadId' in f)));
  w.engineWorks();
  await seasonTick(w.deps);
  const done = w.store.get<{ phase: string; bring: { end?: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(done.phase, 'done');
  assert.equal(done.bring[0].end, 'placed');
  assert.ok(fs.existsSync(packFile));
  assert.equal(fs.statSync(packFile).ino, before);
  assert.equal(fs.statSync(w.host(lib(6, 'Velvet Ash'))!).ino, before);
  assert.deepEqual(fs.readdirSync(w.host(w.PACK_DIR)!).sort(), w.packFiles.map((f) => path.posix.basename(f.enginePath)).sort());
  assert.match(seasonPlaceReport(w.store.get), /download → S01E06: .*Velvet\.Ash.* — placed \(asked from the episode's row\)/);
});

test('a second tap while the bring is on its way sends nothing more; another episode of that season waits for it', async () => {
  const w = world({ missing: [6, 7] });
  assert.deepEqual(await bringEpisodes(w.deps, 9, 1, [206], 'episode'), { ok: true, brought: [206] });
  assert.deepEqual(await bringEpisodes(w.deps, 9, 1, [206], 'episode'), { ok: true, brought: [206], already: true });
  assert.deepEqual(await bringEpisodes(w.deps, 9, 1, [207], 'episode'), { ok: false, why: 'busy' });
  // Two taps at the same moment: one run.
  const w2 = world({ missing: [6, 7] });
  const both = await Promise.all([bringEpisodes(w2.deps, 9, 1, [206, 207], 'downloadAll'), bringEpisodes(w2.deps, 9, 1, [206, 207], 'downloadAll')]);
  assert.equal(both.filter((x) => x.ok && !('already' in x && x.already)).length, 1, JSON.stringify(both));
  assert.equal(w2.store.get<unknown[]>(SEASON_PLACE_KEY)!.length, 1);
  // The plan says which episodes are on their way.
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.onTheWay, [206]);
});

test('a file whose name only maybe holds the episode is never brought', async () => {
  // The pack's file of that story carries no title, only its own number (which is another episode's in the engine).
  const w = world({ packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', null, 'Hollow Pine', 'Tin Harbor'] });
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
  assert.deepEqual(await bringEpisodes(w.deps, 9, 1, [206], 'episode'), { ok: false, why: 'none' });
  assert.equal(w.posts.length, 0);
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
});

test('a title written another way still matches; another title does not', async () => {
  // The engine's title has a leading "The" and a censored word; the pack's name has neither.
  let w = world({ titles: ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'The D*mned Velvet Ash', 'Hollow Pine', 'Tin Harbor'], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Damned Velvet Ash', 'Hollow Pine', 'Tin Harbor'] });
  let p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => x.number), [6], w.logs.join('\n'));
  w = world({ titles: ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Dust', 'Hollow Pine', 'Tin Harbor'] });
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
});

test('Plex counting the season otherwise than the shows engine: nothing is brought (it would show under another story)', async () => {
  const w = world({ plexMoved: true });
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
  assert.ok(w.logs.some((l) => /Plex counts .* otherwise/.test(l)), w.logs.join('\n'));
});

test('State now marks a bring that has not ended long after it was sent', async () => {
  const w = world();
  await bringEpisodes(w.deps, 9, 1, [206], 'episode');
  await seasonTick(w.deps);
  // The engine never ends the import.
  const later = Date.now() + 3 * 3_600_000;
  const line = seasonPlaceLine(w.store.get, later);
  assert.ok(line.broken.some((b) => /brought from a download/.test(b) && /S01/.test(b)), JSON.stringify(line.broken));
  // While it is fresh, nothing is marked.
  assert.deepEqual(seasonPlaceLine(w.store.get, Date.now()).broken, []);
});

test('the routes: the season says what can be brought, and the tap brings it', async () => {
  const w = world();
  const app = Fastify();
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: w.deps.engine }) } as never, state: w.store, season: () => w.deps });
  const g = await app.inject({ method: 'GET', url: '/api/show/9/bring?season=1' });
  assert.equal(g.statusCode, 200);
  assert.deepEqual(g.json().offers.map((x: { episodeId: number }) => x.episodeId), [206]);
  const bad = await app.inject({ method: 'POST', url: '/api/show/9/bring', payload: { season: 1, episodeIds: ['x'] } });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: '/api/show/9/bring', payload: { season: 1, episodeIds: [206], via: 'already' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json(), { ok: true, brought: [206] });
  const none = await app.inject({ method: 'POST', url: '/api/show/9/bring', payload: { season: 1, episodeIds: [203] } });
  assert.equal(none.statusCode, 409);
  await app.close();
});

// Review of Nov 29 (M3): a name with two stories, two numbers, or a title that only starts like the episode's.
test('a pack file that joins two stories is never brought as the first of them alone', async () => {
  // The pack's fifth file holds two stories in one ("Velvet Ash" and "Hollow Pine"); E06 is missing.
  const w = world({ packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash and Hollow Pine', 'Hollow Pine', 'Tin Harbor'] });
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => [x.number, x.name]), []);
});

test('a name with two episode numbers, or a title that only starts like the episode\'s, is never brought', async () => {
  // "S01E01E02.Iron.Gate.Seven.Lanterns": a joined file; the missing E01 is "Iron Gate" (the title starts the name's).
  let w = world({ titles: ['Iron Gate', 'Seven Lanterns', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine', 'Tin Harbor'], missing: [1] });
  w.packFiles[0].name = `${PACK_TOP}/Harbor.Of.Made.Up.Stars.S01E01E02.Iron.Gate.Seven.Lanterns.NF.WEB-DL.DDP2.0.x264-GRP.mkv`;
  let p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
  // "S01E03.Homecoming" against the engine's "Homecoming Day": another title, not the same one written otherwise.
  w = world({ titles: ['Lantern Gate (1)', 'Lantern Gate (2)', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Homecoming Day', 'Hollow Pine', 'Tin Harbor'], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Homecoming', 'Hollow Pine', 'Tin Harbor'] });
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
});

// Review (M2): Copy from another disk is a whole copy (no link), with no room check: not offered.
test("a download on another disk than the show's is not offered (it would be copied whole, not linked)", async () => {
  const w = world({ packDisk: '/disks/other' });
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
  assert.ok(w.logs.some((l) => /another disk/.test(l)), w.logs.join('\n'));
});

// Review (low): a torrent's file inside the show's own folder is never sent as if downloaded.
test("a download's file inside the show's own folder is never offered, by its download id either", async () => {
  const w = world({ downloadIdAnswer: 'list' });
  for (const f of w.packFiles) f.enginePath = `${SERIES}/extra/${path.posix.basename(f.enginePath)}`;
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
});

test('Plex not answering: the sheet says the bring was not checked with Plex', async () => {
  const w = world({ plexSilent: true });
  const { seasonProposal } = await import('../src/engines/placeseason.ts');
  const a = await seasonProposal(w.deps, 9, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.equal(a.proposal.bring.length, 1);
  assert.equal(a.proposal.bringPlexUnknown, true);
});

// Review (M1, M4): "Download all missing" answers at once; bring, then search the rest, in the background behind a
// saved phase; the episodes being brought are not followed (no other copy grabbed meanwhile) and never searched; once
// the bring ends, they are followed again, and those it could not bring are searched.
type Job = { phase: string; brought: number[]; searched?: number[] };
const searches = (w: ReturnType<typeof world>) => w.posts.filter((x) => /Search$/.test(x.name)).map((x) => [x.name, x.episodeIds ?? null]);
test('Download all missing saves its intent first, answers at once, brings, and searches only the rest', async () => {
  const w = world({ missing: [6, 8], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine'] });
  const a = startBringSearch(w.deps as never, 9, null);
  assert.equal(a.started, true);
  // Saved before anything else happens (rule 1).
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'planning');
  await a.done;
  const job = w.store.get<Job[]>(BRING_SEARCH_KEY)![0];
  assert.equal(job.phase, 'waiting');
  assert.deepEqual(job.brought, [206]);
  assert.deepEqual(job.searched, [208]);
  // E06 is not followed while it is brought; the others are.
  const mon = w.puts.filter((x) => x.p === '/episode/monitor').map((x) => [x.body.episodeIds, x.body.monitored]);
  assert.ok(mon.some(([ids, m]) => m === false && JSON.stringify(ids) === '[206]'), JSON.stringify(mon));
  assert.ok(!mon.some(([ids, m]) => m === true && (ids as number[]).includes(206)), JSON.stringify(mon));
  assert.deepEqual(searches(w), [['EpisodeSearch', [208]]]);
  const run = w.store.get<{ bring: { via?: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.bring[0].via, 'downloadAll');
  // The bring ends placed: E06 followed again, not searched; the job is done.
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  await bringSearchTick(w.deps as never);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'done');
  assert.deepEqual(w.puts.at(-1), { p: '/episode/monitor', body: { episodeIds: [206], monitored: true } });
  assert.deepEqual(searches(w), [['EpisodeSearch', [208]]]);
  assert.match(bringSearchReport(w.store.get), /brought 1 .*searched 1/);
});

test('a bring that could not bring the episode follows it again and searches it', async () => {
  const w = world({ missing: [6] });
  const a = startBringSearch(w.deps as never, 9, 1);
  await a.done;
  assert.deepEqual(searches(w), []);
  // The download loses the file before the import: the import ends without it.
  fs.rmSync(w.host(w.packFiles[4].enginePath)!);
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  await bringSearchTick(w.deps as never);
  const job = w.store.get<Job[]>(BRING_SEARCH_KEY)![0];
  assert.equal(job.phase, 'done');
  assert.deepEqual(w.puts.at(-1), { p: '/episode/monitor', body: { episodeIds: [206], monitored: true } });
  assert.deepEqual(searches(w), [['EpisodeSearch', [206]]]);
});

test('a second tap while it runs starts nothing more; while a bring of the show is on its way nothing is planned or searched', async () => {
  const w = world({ missing: [6, 8], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine'] });
  // The row's tap brings E06 first.
  assert.deepEqual(await bringEpisodes(w.deps, 9, 1, [206], 'episode'), { ok: true, brought: [206] });
  const a = startBringSearch(w.deps as never, 9, null);
  const b = startBringSearch(w.deps as never, 9, null);
  assert.equal(b.already, true);
  await a.done;
  await b.done;
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)!.length, 1);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'planning');
  assert.deepEqual(searches(w), []);
  // Waiting on that run is not "stuck".
  assert.deepEqual(bringSearchLine(w.store.get, Date.now() + 3_600_000).broken, []);
  // The run ends (E06 brought): then planned, and only E08 searched.
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  await bringSearchTick(w.deps as never);
  assert.equal(w.store.get<unknown[]>(SEASON_PLACE_KEY)!.length, 1);
  assert.deepEqual(searches(w), [['SeriesSearch', null]]);
});

// Review (N): the season's own run moving files (no episode to bring) is open: the episodes it imports look missing.
test('Download season while a library run of that season is moving its files does not search the whole season meanwhile', async () => {
  const w = world();
  // The season's sheet moved files of S01 a moment ago: their import is on its way (no episode to bring).
  w.store.set(SEASON_PLACE_KEY, [{ seriesId: 9, season: 1, show: SHOW, at: 1, phase: 'sent', phaseAt: Date.now(), hold: '/x', showFolder: '/y', files: [], commandId: 5 }]);
  await startBringSearch(w.deps as never, 9, 1).done;
  assert.deepEqual(searches(w), [], 'searched while the season run is open');
  // The engine silent for long while that run is open: still nothing searched.
  const jobsNow = w.store.get<(Job & { phaseAt: number })[]>(BRING_SEARCH_KEY)!;
  jobsNow[0].phaseAt -= 3_600_000;
  w.store.set(BRING_SEARCH_KEY, jobsNow);
  await bringSearchTick(w.deps as never);
  assert.deepEqual(searches(w), []);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'planning');
});

test('an episode the bring did not bring but that got a file another way is followed again and not searched', async () => {
  const w = world({ missing: [6] });
  await startBringSearch(w.deps as never, 9, 1).done;
  // A download of E06 came in by itself before the bring's import: the bring ends "taken".
  w.files.push({ id: 99, seasonNumber: 1, path: lib(6, 'Velvet Ash'), relativePath: 'x', size: 999, sceneName: null, quality: null, languages: [] });
  Object.assign(w.eps[5], { hasFile: true, episodeFileId: 99 });
  await seasonTick(w.deps);
  await bringSearchTick(w.deps as never);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'done');
  assert.deepEqual(w.puts.at(-1), { p: '/episode/monitor', body: { episodeIds: [206], monitored: true } });
  assert.deepEqual(searches(w), []);
});

test("the owner's own Stop looking tapped meanwhile is kept: the episode is not followed again, nor searched", async () => {
  const w = world({ missing: [6] });
  await startBringSearch(w.deps as never, 9, 1).done;
  // The owner taps "Stop looking for this episode" on E06 while it is being brought (routes/library.ts notes it).
  noteOwnerFollow(w.store, [206]);
  fs.rmSync(w.host(w.packFiles[4].enginePath)!);
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  const before = w.puts.length;
  await bringSearchTick(w.deps as never);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'done');
  assert.equal(w.puts.length, before);
  assert.deepEqual(searches(w), []);
});

test('nothing to bring: the search is the whole one, as before', async () => {
  const w = world({ missing: [8], packTitles: ['Lantern Gate Parts 1 and 2', 'Copper Road', 'Salt Lantern', 'Glass Orchard', 'Velvet Ash', 'Hollow Pine'] });
  await startBringSearch(w.deps as never, 9, null).done;
  assert.deepEqual(searches(w), [['SeriesSearch', null]]);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'done');
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
});

test('a restart in the middle carries on from the saved phase, and State now marks a job stuck in it', async () => {
  const w = world({ missing: [6] });
  const at = Date.now() - 3 * 3_600_000;
  w.store.set(BRING_SEARCH_KEY, [{ seriesId: 9, season: 1, at, phase: 'planning', phaseAt: at, brought: [] }]);
  assert.ok(bringSearchLine(w.store.get, Date.now()).broken.length === 1);
  await bringSearchTick(w.deps as never);
  assert.equal(w.store.get<Job[]>(BRING_SEARCH_KEY)![0].phase, 'waiting');
  assert.deepEqual(bringSearchLine(w.store.get, Date.now()).broken, []);
});

test('Search now for a show answers at once and leaves the bring and the search to the background', async () => {
  const sent: string[] = [];
  const engine = { get: async () => ({}), post: async (p: string) => void sent.push(p), put: async (p: string) => void sent.push(p) };
  const started: [number, number | null][] = [];
  const app = Fastify();
  const state = new Map<string, unknown>();
  await libraryRoutes(app as never, { stack: { engines: () => ({ sonarr: engine, radarr: engine }) } as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never, state: { get: (k: string) => state.get(k) ?? null, set: (k: string, v: unknown) => void state.set(k, v) } as never, bringSearch: (seriesId: number, season: number | null) => (started.push([seriesId, season]), { started: true }) });
  const r = await app.inject({ method: 'POST', url: '/api/search-now', payload: { kind: 'tv', seriesId: 9, seasonNumber: 1 } });
  await app.close();
  assert.deepEqual(r.json(), { ok: true, bringing: true });
  assert.deepEqual(started, [[9, 1]]);
  assert.deepEqual(sent, []);
});

// Review (O): a spin-off's torrent starts with this show's name, and the looks no longer name the series.
test("a spin-off's file with the same episode title is never brought into this show's episode; this show's own pack still is", async () => {
  const w = world();
  // A spin-off ("… Beyond") seeds too; its torrent name starts with this show's name. Its S01E06 is also "Velvet Ash", bigger.
  const OTHER = 'ef'.repeat(20);
  const name = 'Harbor.Of.Made.Up.Stars.Beyond.S01E06.Velvet.Ash.1080p.WEB-DL.DDP5.1.x264-GRP.mkv';
  const enginePath = `/data/.downloads/Harbor.Of.Made.Up.Stars.Beyond.S01/${name}`;
  w.packFiles.push({ name: `Harbor.Of.Made.Up.Stars.Beyond.S01/${name}`, size: 900, hash: OTHER, progress: 1, enginePath } as never);
  const engine = w.deps.engine as unknown as { get: (p: string) => Promise<unknown> };
  const get = engine.get;
  // The shows engine's look names the series each file belongs to: the spin-off's, not this one.
  engine.get = async (p: string) =>
    p.startsWith(`/manualimport?downloadId=${OTHER.toUpperCase()}`)
      ? [{ path: enginePath, size: 900, quality: { quality: { id: 3, name: 'WEBDL-1080p' } }, languages: [{ id: 1 }], releaseGroup: 'GRP', series: { id: 77, title: 'Harbor Of Made Up Stars Beyond' }, rejections: [] }]
      : get(p);
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.ok(!p.offers.some((o) => /Beyond/.test(o.name)), JSON.stringify(p.offers));
  // This show's own pack (<Show>.S01.NF.WEB-DL…, files <Show>.S01E06.<Title>…) is offered instead.
  assert.deepEqual(p.offers.map((o) => [o.number, o.name]), [[6, path.posix.basename(w.packFiles[4].enginePath)]]);
});

test("the download program's torrents count as the show's only when its name is followed by a season or episode mark, or a year", async () => {
  const rows = ['Harbor.Of.Made.Up.Stars.S01.NF.WEB-DL.DDP2.0.x264-GRP', 'Harbor.Of.Made.Up.Stars.Beyond.S01.1080p.WEB-DL-GRP', 'Harbor.Of.Made.Up.Stars.1993.S02.720p-GRP', 'Harbor Of Made Up Stars S03E04 Some Title 1080p', 'Harbor.Of.Made.Up.Stars.Collection.1080p', 'Harbor.Of.Made.Up.Stars.1x05.Title.HDTV']
    .map((name, i) => ({ hash: String(i).repeat(40), name, save_path: '/data/.downloads/' }));
  const q = { torrents: async () => rows, files: async (h: string) => [{ name: `${rows.find((r) => r.hash === h)!.name}/x.mkv`, size: 10, progress: 1 }] };
  const files = await torrentFilesOf(q, 'Harbor Of Made Up Stars (1993)');
  assert.deepEqual([...new Set(files!.map((f) => f.path!.split('/')[0]))], [rows[0].name, rows[2].name, rows[3].name, rows[5].name]);
});

test('a file whose download progress is not known says so, not "not downloaded whole"', async () => {
  const w = world();
  delete (w.packFiles[4] as { progress?: number }).progress;
  const p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[6, 'progress_unknown']]);
});

// Nov 29, 18:13 (0.9.340): E16's bring was on its way; E07 and E20 of the same season, also in the pack, showed nothing
// (one run per show: no offer and no reason) until it ended. Now they say they wait for the bring before them.
test('while a bring of the show is on its way, another missing episode in a download says it waits for it, then is offered', async () => {
  const w = world({ missing: [6, 7] });
  assert.deepEqual(await bringEpisodes(w.deps, 9, 1, [206], 'episode'), { ok: true, brought: [206] });
  let p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers, []);
  assert.deepEqual(p.onTheWay, [206]);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[7, 'waiting_run']]);
  assert.match(bringRefusedReport(w.store.get), /S01E07: .*Hollow\.Pine.* — waits for the bring before it/);
  // The run ends: E07 is offered at once.
  await seasonTick(w.deps);
  w.engineWorks();
  await seasonTick(w.deps);
  p = await bringPlan(w.deps, 9, 1);
  assert.ok(p.ok);
  assert.deepEqual(p.offers.map((x) => x.number), [7]);
  assert.deepEqual(p.refused, []);
});
