// A show the owner reported: he took two season packs from the private site by hand, "only the
// missing episodes": season 2 (five files) and season 4 (five files), each named like "<Show>.S04E01.1080p.WEB-DL…mkv",
// with no episode title in the name, while the shows engine knows every episode of those seasons only as "TBA". The folder
// import brought four of season 2 (its first file the engine called a "Sample") and none of season 4 ("completed,
// successful"; its look found no reason against any file). Then the pack's own bring said "none of the missing episodes
// can be brought from the pack's files": it matches a file only by the TITLE in its name, and a season with no file in
// the library was never planned at all. Show names, titles and files here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bringnum-'));
const { seasonTick, bringRefusedReport, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');
const { bringPlan, bringSearchTick, BRING_SEARCH_KEY } = await import('../src/engines/bringfrom.ts');

const SHOW = 'Lantern Quay Tonight';
const DOTS = SHOW.replace(/ /g, '.');
const SERIES = `/data/TV/${SHOW} (2004) {tvdb-9}`;
const PACK_SAVE = '/data/.downloads/packs';
const MB = 1024 * 1024;
const two = (n: number) => String(n).padStart(2, '0');
const hashOf = (s: number) => `a${s}`.repeat(20);
const packTop = (s: number, year = '') => `${DOTS}${year}.S${two(s)}.1080p.WEB-DL.AAC2.0.H.264-GRP`;
const packName = (s: number, n: number) => `${DOTS}.S${two(s)}E${two(n)}.1080p.WEB-DL.AAC2.0.H.264-GRP.mkv`;

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number; airDateUtc: string };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };
type PackFile = { name: string; size: number; hash: string; progress: number; enginePath: string; path: string };

function sparse(p: string, size: number) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const fd = fs.openSync(p, 'w');
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
}

/**
 * Season 1 has titles and every file (Plex shows it under the same titles at the same numbers: it counts the show as the
 * engine does). Seasons 2 and 4 are "TBA" all through. Season 2's pack was imported but for E01; season 4's not at all.
 * Each season pack is followed by a kept whole-show pack job of this show (the owner's hand pick, the private site).
 */
function world(o: {
  titles4?: string[];
  pack4Names?: string[];
  sizes?: Record<string, number>;
  reject?: Record<string, string>;
  plex?: 'same' | 'silent' | 'moved';
  noJob?: boolean;
  packYear?: string;
} = {}) {
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : null);
  const eps: Ep[] = [];
  const files: File[] = [];
  const packFiles: PackFile[] = [];
  let nextId = 30;
  const addLib = (e: Ep, p: string, size: number, link?: string) => {
    const id = nextId++;
    files.push({ id, seasonNumber: e.seasonNumber, path: p, relativePath: path.posix.relative(SERIES, p), size, sceneName: null, quality: { quality: { id: 3, name: 'WEBDL-1080p' } }, languages: [{ id: 1 }] });
    if (link) {
      fs.mkdirSync(path.dirname(host(p)!), { recursive: true });
      fs.linkSync(link, host(p)!);
    } else sparse(host(p)!, size);
    Object.assign(e, { hasFile: true, episodeFileId: id });
  };
  ['Copper Bells', 'Quiet Pier', 'Tin Kites'].forEach((title, i) => {
    const e: Ep = { id: 101 + i, seasonNumber: 1, episodeNumber: i + 1, title, hasFile: false, episodeFileId: 0, airDateUtc: '2004-10-04T00:00:00Z' };
    eps.push(e);
    addLib(e, `${SERIES}/Season 01/${SHOW} (2004) - S01E${two(i + 1)} - ${title} [WEBDL-1080p].mkv`, (2000 + i) * MB);
  });
  for (const s of [2, 4]) {
    const top = packTop(s, s === 4 ? (o.packYear ?? '') : '');
    const names = s === 4 && o.pack4Names ? o.pack4Names : [1, 2, 3, 4, 5].map((n) => packName(s, n));
    names.forEach((name, i) => {
      // Each pack's own sizes (a library file of the same size is that very file: the library has it).
      const size = o.sizes?.[name] ?? ((s === 4 ? 1100 : 1000) + 7 * i) * MB;
      const f = { name, size, hash: hashOf(s), progress: 1, path: `${top}/${name}`, enginePath: `${PACK_SAVE}/${top}/${name}` };
      packFiles.push(f);
      sparse(host(f.enginePath)!, size);
    });
    [1, 2, 3, 4, 5].forEach((n) => {
      const title = s === 4 ? (o.titles4?.[n - 1] ?? 'TBA') : 'TBA';
      const e: Ep = { id: 100 * s + n, seasonNumber: s, episodeNumber: n, title, hasFile: false, episodeFileId: 0, airDateUtc: '2005-10-04T00:00:00Z' };
      eps.push(e);
      // Season 2's import brought E02-E05 (links of the pack's files: the same sizes).
      if (s === 2 && n > 1) {
        const f = packFiles.find((x) => x.name === packName(2, n))!;
        addLib(e, `${SERIES}/Season 02/${SHOW} (2004) - S02E${two(n)} - TBA [WEBDL-1080p].mkv`, f.size, host(f.enginePath)!);
      }
    });
  }
  const asks: string[] = [];
  const puts: { p: string; body: unknown }[] = [];
  const posts: { name: string; importMode?: string; files?: { path: string; episodeIds: number[] }[]; episodeIds?: number[] }[] = [];
  const state = { commands: [] as { id: number; name: string; status: string; body: unknown }[] };
  const runImport = (body: { files: { path: string; episodeIds: number[] }[]; importMode?: string }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      if (first.episodeFileId) continue;
      const dest = `${SERIES}/Season ${two(first.seasonNumber)}/${SHOW} (2004) - S${two(first.seasonNumber)}E${two(first.episodeNumber)} - TBA [WEBDL-1080p].mkv`;
      fs.mkdirSync(path.dirname(host(dest)!), { recursive: true });
      if (body.importMode === 'Copy') fs.linkSync(src, host(dest)!);
      else fs.renameSync(src, host(dest)!);
      const id = nextId++;
      files.push({ id, seasonNumber: first.seasonNumber, path: dest, relativePath: path.posix.relative(SERIES, dest), size: fs.statSync(host(dest)!).size, sceneName: null, quality: null, languages: [] });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  // The shows engine's manual import by folder: the pack's video files, each with its reasons (none unless `reject`).
  const lookItem = (f: PackFile) => ({ path: f.enginePath, size: f.size, quality: { quality: { id: 3, name: 'WEBDL-1080p' } }, languages: [{ id: 1 }], releaseGroup: 'GRP', rejections: o.reject?.[f.name] ? [{ reason: o.reject[f.name], type: 'permanent' }] : [] });
  const engine = {
    get: async (p: string) => {
      asks.push(p);
      if (p === '/series/9') return { title: SHOW, year: 2004, tvdbId: 9009, path: SERIES, runtime: 45, monitored: true, seasons: [1, 2, 4].map((seasonNumber) => ({ seasonNumber, monitored: true })) };
      if (p === '/episode?seriesId=9') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=9') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=9')) return [];
      if (p.startsWith('/queue')) return { records: [] };
      if (p.startsWith('/manualimport?downloadId=')) return [];
      const m0 = /^\/manualimport\?folder=([^&]+)&filterExistingFiles=false$/.exec(p);
      if (m0) {
        const folder = decodeURIComponent(m0[1]);
        return packFiles.filter((f) => f.enginePath === folder || path.posix.dirname(f.enginePath) === folder).map(lookItem);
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
  // Plex lists the episodes that have a file: season 1 under the engine's titles (or, `moved`, two of them swapped);
  // season 2 under titles of its own (the engine has none to compare).
  const plex = async () => {
    if (o.plex === 'silent') return null;
    const swap = (n: number) => (o.plex === 'moved' && n <= 2 ? 3 - n : n);
    return Object.assign(
      eps.filter((e) => e.hasFile).map((e) => ({ season: e.seasonNumber, index: e.seasonNumber === 1 ? swap(e.episodeNumber) : e.episodeNumber, title: e.seasonNumber === 1 ? e.title : `Evening ${e.episodeNumber}`, sizes: [files.find((f) => f.id === e.episodeFileId)?.size ?? 0] })),
      { ordering: 'tvdbAiring' },
    );
  };
  const torrents = async (show: string) => (show === SHOW ? packFiles.filter((f) => fs.existsSync(host(f.enginePath)!)).map((f) => ({ ...f })) : []);
  const deps = { engine: engine as never, store, hostPath: host, plex, torrents, scan: async () => {}, log: (x: string) => void logs.push(x), disk: realDisk };
  const engineWorks = () => {
    for (const c of state.commands.filter((x) => x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body as never);
      c.status = 'completed';
    }
  };
  // The kept pack jobs (the owner's hand picks): their imports left these episodes out.
  if (!o.noJob)
    store.set('packs.series', [
      { seriesId: 9, show: SHOW, title: packTop(2), mode: { kind: 'missing' }, at: 1, hash: hashOf(2), seed: true, selected: true, wantedEps: ['2:1', '2:2', '2:3', '2:4', '2:5'], unparsed: 0, kept: true, checkedAt: 1, told: { at: 1, have: 4, lack: ['2:1'] } },
      { seriesId: 9, show: SHOW, title: packTop(4, o.packYear ?? ''), mode: { kind: 'missing' }, at: 1, hash: hashOf(4), seed: true, selected: true, wantedEps: ['4:1', '4:2', '4:3', '4:4', '4:5'], unparsed: 0, kept: true, checkedAt: 1, told: { at: 1, have: 0, lack: ['4:1', '4:2', '4:3', '4:4', '4:5'] } },
    ]);
  return { host, eps, files, posts, asks, puts, logs, store, deps, engineWorks, packFiles };
}
const offered = async (w: ReturnType<typeof world>, season: number) => {
  const p = await bringPlan(w.deps, 9, season);
  assert.ok(p.ok, JSON.stringify(p));
  return p;
};

test('a season pack whose names carry no title brings its episodes by their numbers while the season has no titles yet, also into a season with no file at all', async () => {
  const w = world();
  const p = await offered(w, 4);
  assert.deepEqual(p.offers.map((x) => x.number), [1, 2, 3, 4, 5], w.logs.join('\n'));
  assert.equal(p.offers[0].name, packName(4, 1));
  assert.ok(w.logs.some((l) => /S04E01\.1080p.*S04E01 by the number in its name/.test(l)), w.logs.join('\n'));
});

test("the pack's own bring brings them by itself: a link of each file into its episode, nothing searched, nothing followed, the pack untouched", async () => {
  const w = world();
  w.store.set('packs.series', w.store.get<{ hash: string }[]>('packs.series')!.filter((j) => j.hash === hashOf(4)));
  for (let i = 0; i < 3; i++) {
    await bringSearchTick(w.deps as never);
    await seasonTick(w.deps);
    w.engineWorks();
    await seasonTick(w.deps);
    w.engineWorks();
  }
  await bringSearchTick(w.deps as never);
  for (const n of [1, 2, 3, 4, 5]) assert.ok(w.eps.find((e) => e.id === 400 + n)!.hasFile, `S04E0${n}: ${w.logs.join('\n')}`);
  const imports = w.posts.filter((x) => x.name === 'ManualImport');
  assert.ok(imports.length >= 1 && imports.every((x) => x.importMode === 'Copy'), JSON.stringify(imports));
  assert.deepEqual(imports.flatMap((x) => x.files!.map((f) => [path.posix.basename(f.path), f.episodeIds])).sort(), [1, 2, 3, 4, 5].map((n) => [packName(4, n), [400 + n]]));
  assert.deepEqual(w.posts.filter((x) => /Search$/.test(x.name)), []);
  assert.deepEqual(w.puts, []);
  for (const f of w.packFiles) assert.ok(fs.existsSync(w.host(f.enginePath)!), f.name);
  const job = w.store.get<{ pack?: string; phase: string; after?: { placed: number[] } }[]>(BRING_SEARCH_KEY)!.find((j) => j.pack === hashOf(4))!;
  assert.equal(job.phase, 'done');
  assert.deepEqual([...job.after!.placed].sort(), [401, 402, 403, 404, 405]);
});

test('a name with no title is never brought by its number while the season has titles: the title rule stands', async () => {
  const w = world({ titles4: ['Amber Rope', 'TBA', 'TBA', 'TBA', 'TBA'] });
  const p = await bringPlan(w.deps, 9, 4);
  assert.ok(!p.ok || !p.offers.length, JSON.stringify(p));
});

test('by its number only from a pack of this very show: not from a namesake of another year, nor from a download no pack job of the show follows', async () => {
  let w = world({ packYear: '.2019' });
  let p = await bringPlan(w.deps, 9, 4);
  assert.ok(!p.ok || !p.offers.length, `another year: another show ${JSON.stringify(p)}`);
  w = world({ noJob: true });
  p = await bringPlan(w.deps, 9, 4);
  assert.ok(!p.ok || !p.offers.length, `no pack job of the show follows it ${JSON.stringify(p)}`);
});

test('by its number only where Plex is known to count the show as the shows engine: Plex silent, or counting otherwise, brings nothing and says why', async () => {
  for (const plex of ['silent', 'moved'] as const) {
    const w = world({ plex });
    const p = await offered(w, 4);
    assert.deepEqual(p.offers, [], plex);
    assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [1, 2, 3, 4, 5].map((n) => [n, 'number_unsure']), plex);
    assert.match(bringRefusedReport(w.store.get), /S04E01: .*S04E01\.1080p.* — its name carries the episode's number but no title/);
  }
});

test("a pack whose videos of the season do not each name one episode brings nothing of it by number", async () => {
  // One file is two episodes joined (E04E05): the pack's count cannot be trusted file by file.
  let w = world({ pack4Names: [packName(4, 1), packName(4, 2), packName(4, 3), `${DOTS}.S04E04E05.1080p.WEB-DL.AAC2.0.H.264-GRP.mkv`] });
  let p = await offered(w, 4);
  assert.deepEqual(p.offers, []);
  // Two files say the same number.
  w = world({ pack4Names: [packName(4, 1), packName(4, 2), packName(4, 2).replace('GRP.mkv', 'GRP.REPACK.mkv'), packName(4, 3)] });
  p = await offered(w, 4);
  assert.deepEqual(p.offers, []);
});

test("a full-size file the shows engine calls a sample is offered all the same; a short one stays refused, and the report says its size beside the pack's other files", async () => {
  // E01 is as large as its pack's other files: the engine's "Sample" (its reading of the running time) is not believed.
  let w = world({ reject: { [packName(2, 1)]: 'Sample' } });
  let p = await offered(w, 2);
  assert.deepEqual(p.offers.map((x) => x.number), [1], bringRefusedReport(w.store.get));
  assert.ok(w.logs.some((l) => /calls \S*S02E01\S* a sample, but its size \(0\.98 GB\) is within its pack's other files \(0\.98-1\.00 GB\)/.test(l)), w.logs.join('\n'));
  // At 60 % of the others it is no whole episode by its size either: refused, with the sizes said.
  w = world({ reject: { [packName(2, 1)]: 'Sample' }, sizes: { [packName(2, 1)]: 610 * MB } });
  p = await offered(w, 2);
  assert.deepEqual(p.offers, []);
  assert.deepEqual(p.refused.map((x) => [x.number, x.why]), [[1, 'not_episode']]);
  assert.match(bringRefusedReport(w.store.get), /S02E01: .* — the shows engine calls it a sample or an unfinished file \(its size 0\.60 GB; the pack's other files 0\.98-1\.00 GB\)/);
});

test('a pack whose own bring found nothing under the title rule alone is tried once more under the number rule', async () => {
  const w = world();
  w.store.set('packs.series', w.store.get<{ hash: string }[]>('packs.series')!.filter((j) => j.hash === hashOf(4)));
  const old = { seriesId: 9, season: null, at: Date.now() - 3_600_000, phase: 'done', phaseAt: Date.now() - 3_600_000, brought: [], pack: hashOf(4), why: 'nothing_ready', after: { placed: [], searched: [] } };
  w.store.set(BRING_SEARCH_KEY, [old]);
  await bringSearchTick(w.deps as never);
  let jobs = w.store.get<{ pack?: string; phase: string; at: number }[]>(BRING_SEARCH_KEY)!;
  assert.equal(jobs.length, 2, 'tried once more');
  assert.equal(jobs.find((j) => j.at !== old.at)!.phase, 'waiting');
  const runs = w.store.get<{ season: number; bring: { episodeIds: number[] }[] }[]>(SEASON_PLACE_KEY)!;
  assert.deepEqual(runs.map((r) => [r.season, r.bring.flatMap((b) => b.episodeIds).sort()]), [[4, [401, 402, 403, 404, 405]]]);
  // Once only: a later tick starts nothing more for it.
  for (let i = 0; i < 2; i++) {
    await seasonTick(w.deps);
    w.engineWorks();
  }
  await bringSearchTick(w.deps as never);
  jobs = w.store.get(BRING_SEARCH_KEY)!;
  assert.equal(jobs.length, 2);
});
