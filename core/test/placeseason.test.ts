// "Put each file in its own episode" from the show's page, with the library's own files (engines/placeseason.ts). A
// season imported one episode early, with no pack left in the queue: the files are moved on their own disk into a
// holding folder, then sent to the shows engine by their titles. The stand-in engine below does what Sonarr 4.0.20 does
// with a file sent from outside the series' folder: it deletes the target episode's old file only if it is still on
// the disk, then moves the new one in under the library's name. The disk is a temporary folder. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-placeseason-'));
const { seasonConfirm, seasonProposal, seasonTick, seasonPlaceLine, seasonPlaceReport, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');

/** The refusal's reason (an engine at work also says what it is at work on, engines/seasonwait.ts). */
const busyWhy = (a: { ok: boolean; why?: string }) => (a.ok ? 'ok' : a.why);
const { HttpError } = await import('../src/engines/http.ts');

const PACK_ID = 'c3'.repeat(20);
const SERIES = '/data/TV/Made Up Show (1993) {tvdb-7}';
const SEASON_DIR = `${SERIES}/Season 01`;
const lib = (n: number, title: string) => `${SEASON_DIR}/Made Up Show (1993) - S01E${String(n).padStart(2, '0')} - ${title} [WEBDL-1080p].mkv`;
const TITLES = ['First Light (1)', 'First Light (2)', 'Second Dawn', 'Iron Gate', 'Cold Harbor', 'Last Ferry', 'Night Tide', 'Grey Water'];
const scene = (n: number, t: string) => `Made.Up.Show.S01E${String(n).padStart(2, '0')}.${t.replace(/ /g, '.')}.NF.WEB-DL.DDP2.0.x264-GRP`;

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };

/**
 * The library as the report found it: E01 holds the pack's joined first story (its name says only E01: no single title);
 * E02 holds "Second Dawn" (E03's), E03 holds "Iron Gate" (E04's), E04 holds "Cold Harbor" (E05's) and E05 has no file:
 * a chain of three. E06 is right. E07 holds "Grey Water" (E08's), but E08's file carries no title: it stays, so E07's
 * file is held back.
 */
function world(o: { plexRight?: boolean; plexSilent?: boolean; pack?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : null);
  const eps: Ep[] = TITLES.map((t, i) => ({ id: 100 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: false, episodeFileId: 0 }));
  const files: File[] = [];
  const add = (id: number, at: number, holds: string | null, size: number) => {
    const p = lib(at, TITLES[at - 1]);
    files.push({ id, seasonNumber: 1, path: p, relativePath: path.posix.relative(SERIES, p), size, sceneName: holds, quality: { quality: { id: 3, name: 'WEBDL-1080p' } }, languages: [{ id: 1 }] });
    const e = eps[at - 1];
    Object.assign(e, { hasFile: true, episodeFileId: id });
    fs.mkdirSync(path.dirname(host(p)!), { recursive: true });
    fs.writeFileSync(host(p)!, Buffer.alloc(size, id));
  };
  add(11, 1, 'Made.Up.Show.S01E01.NF.WEB-DL.DDP2.0.x264-GRP', 11);
  add(12, 2, scene(2, 'Second Dawn'), 12);
  add(13, 3, scene(3, 'Iron Gate'), 13);
  add(14, 4, scene(4, 'Cold Harbor'), 14);
  add(16, 6, scene(6, 'Last Ferry'), 16);
  add(17, 7, scene(7, 'Grey Water'), 17);
  add(18, 8, 'Made.Up.Show.S01E08.NF.WEB-DL.DDP2.0.x264-GRP', 18);
  // A subtitle beside E03's file (fetched for E03's number; the file holds E04).
  fs.writeFileSync(`${host(lib(3, TITLES[2]))!.replace(/\.mkv$/, '')}.he.srt`, 'subs');

  const posts: { name: string; importMode?: string; seriesId?: number; files?: { path: string; episodeIds: number[]; quality: unknown }[] }[] = [];
  const state = { silent: false, commands: [] as { id: number; name: string; status: string; body: unknown }[], postFails: false, queueStalls: false, deletedByEngine: [] as string[] };
  let nextFile = 50;
  /** The stand-in shows engine, doing what UpgradeEpisodeFile and the Move do. */
  const runImport = (body: { files: { path: string; episodeIds: number[] }[] }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      for (const id of f.episodeIds) {
        const e = eps.find((x) => x.id === id)!;
        const old = files.find((x) => x.id === e.episodeFileId);
        if (old) {
          if (fs.existsSync(host(old.path)!)) {
            fs.rmSync(host(old.path)!); // the engine's delete of a file still there: what must never happen here
            state.deletedByEngine.push(old.path);
          }
          files.splice(files.indexOf(old), 1);
          for (const x of eps.filter((y) => y.episodeFileId === old.id)) Object.assign(x, { hasFile: false, episodeFileId: 0 });
        }
      }
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      const dest = lib(first.episodeNumber, first.title);
      if (fs.existsSync(host(dest)!)) continue; // "Destination already exists": left where it was
      const size = fs.statSync(src).size;
      fs.renameSync(src, host(dest)!);
      const id = nextFile++;
      files.push({ id, seasonNumber: 1, path: dest, relativePath: path.posix.relative(SERIES, dest), size, sceneName: null, quality: null, languages: [] });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  const engine = {
    get: async (p: string) => {
      if (state.silent) throw new Error('timeout');
      if (p === '/series/7') return { title: 'Made Up Show', year: 1993, tvdbId: 7007, path: SERIES };
      if (p === '/episode?seriesId=7') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=7') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=7')) return [];
      if (p.startsWith('/queue')) return { records: o.pack ? [3, 4, 5].map((n) => ({ id: 900 + n, downloadId: PACK_ID.toUpperCase(), seriesId: 7, seasonNumber: 1, episodeId: 100 + n, outputPath: '/data/.downloads/Made.Up.Show.S01' })) : [] };
      if (p.startsWith('/manualimport')) return [{ path: `/data/.downloads/Made.Up.Show.S01/${scene(3, 'Iron Gate')}.mkv`, relativePath: `${scene(3, 'Iron Gate')}.mkv`, size: 13, episodes: [], quality: {}, languages: [], rejections: [] }];
      if (p === '/command') return state.commands;
      const m = /^\/command\/(\d+)$/.exec(p);
      if (m) {
        const c = state.commands.find((x) => x.id === Number(m[1]));
        if (!c) throw new HttpError(404, 'not found', p);
        return c;
      }
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      if (state.silent || state.postFails) throw new Error('timeout');
      posts.push(body);
      // An import starts at once unless the engine's queue is stalled (`queueStalls`); it runs at `engineWorks`.
      const c = { id: 40 + state.commands.length + 1, name: (body as { name: string }).name, status: state.queueStalls ? 'queued' : 'started', body };
      state.commands.push(c);
      return { id: c.id };
    },
    // The engine cancels a command only while it is queued.
    delete: async (p: string) => {
      const c = state.commands.find((x) => `/command/${x.id}` === p);
      if (c?.status === 'queued') c.status = 'cancelled';
    },
  };
  const scans: string[] = [];
  const logs: string[] = [];
  const m = new Map<string, unknown>();
  const store = { m, get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  // Plex by default shows the files where the shows engine has them (shifted); `plexRight`: each under its own title.
  const plex = o.plexSilent
    ? async () => null
    : o.plexRight
      ? async () => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ season: 1, index: i, title: TITLES[i - 1], sizes: i === 3 ? [12] : i === 4 ? [13] : i === 5 ? [14] : i === 8 ? [17] : [] }))
      : async () => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ season: 1, index: i, title: TITLES[i - 1], sizes: [10 + i] }));
  const deps = { engine: engine as never, store, hostPath: host, plex, scan: async (f: string) => void scans.push(f), log: (x: string) => void logs.push(x), disk: realDisk };
  /** The engine carries out every queued import, as its command queue would. */
  const engineWorks = () => {
    for (const c of state.commands.filter((x) => x.status === 'queued' || x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body as never);
      c.status = 'completed';
    }
  };
  return { root, host, eps, files, posts, state, engine, scans, logs, store, deps, engineWorks };
}
const names = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

test('the sheet reads each library file by its title: a chain of three is moved, the right one stays, the untitled ones are shown and not sent', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok && a.source === 'library');
  const by = Object.fromEntries(a.proposal.files.map((f) => [f.at.map((e) => e.number).join('+'), f]));
  assert.equal(by['1'].state, 'unsure');
  assert.equal(by['8'].state, 'unsure');
  assert.deepEqual([by['2'].state, by['2'].to.map((e) => e.number)], ['send', [3]]);
  assert.deepEqual([by['3'].state, by['3'].to.map((e) => e.number)], ['send', [4]]);
  assert.deepEqual([by['4'].state, by['4'].to.map((e) => e.number)], ['send', [5]]);
  assert.equal(by['6'].state, 'inPlace');
  // E03's file moves on with the chain, so what E02's file replaces there is known; E05 has no file.
  assert.deepEqual(by['2'].replaces.map((r) => r.holds?.map((h) => h.number)), [[4]]);
  assert.deepEqual(by['4'].replaces.map((r) => r.holds), [[]]);
  assert.deepEqual(by['2'].leaves.map((e) => e.number), [2]);
  // E07's file would replace E08's, which stays (no title): the engine would delete it. Held back.
  assert.equal(by['7'].state, 'kept');
  assert.equal(by['7'].stays, true);
  assert.ok(w.logs.some((l) => /3 to move, 1 in place, 2 unsure, 1 held back/.test(l)));
});

test('the OK moves the chain to a holding folder on the same disk before the engine is asked, and nothing is ever deleted', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok && a.source === 'library');
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  const seasonHost = w.host(SEASON_DIR)!;
  const c = await seasonConfirm(w.deps, 7, 1, paths);
  assert.deepEqual(c, { ok: true, files: 3 });
  // When the command is sent, the three files are already out of the library, under the names that carry their titles.
  const run = w.store.get<{ phase: string; hold: string; commandId: number }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'sent');
  assert.ok(run.hold.startsWith(path.join(w.root, '.cineharbor', 'placing')));
  assert.deepEqual(names(run.hold).filter((n) => n.endsWith('.mkv')), [`${scene(2, 'Second Dawn')}.mkv`, `${scene(3, 'Iron Gate')}.mkv`, `${scene(4, 'Cold Harbor')}.mkv`]);
  assert.deepEqual(names(path.join(run.hold, 'subtitles')), [`2 Made Up Show (1993) - S01E03 - Second Dawn [WEBDL-1080p].he.srt`]);
  assert.equal(names(seasonHost).length, 4);
  const cmd = w.posts[0];
  assert.equal(cmd.name, 'ManualImport');
  assert.equal(cmd.importMode, 'Move');
  assert.deepEqual(cmd.files!.map((f) => f.episodeIds), [[103], [104], [105]]);
  assert.ok(cmd.files!.every((f) => f.path.startsWith('/data/.cineharbor/placing/') && f.quality));
  // Not yet ended: the tick waits and moves nothing back.
  await seasonTick(w.deps);
  assert.equal(w.store.get<{ phase: string }[]>(SEASON_PLACE_KEY)![0].phase, 'sent');
  w.engineWorks();
  await seasonTick(w.deps);
  const done = w.store.get<{ phase: string; files: { end: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(done.phase, 'done');
  assert.deepEqual(done.files.map((f) => f.end), ['placed', 'placed', 'placed']);
  assert.deepEqual(w.state.deletedByEngine, []);
  // Each content now sits in the episode its title names, under that episode's name; the bytes are the same files.
  assert.equal(fs.readFileSync(w.host(lib(3, 'Second Dawn'))!)[0], 12);
  assert.equal(fs.readFileSync(w.host(lib(4, 'Iron Gate'))!)[0], 13);
  assert.equal(fs.readFileSync(w.host(lib(5, 'Cold Harbor'))!)[0], 14);
  assert.ok(!fs.existsSync(w.host(lib(2, 'First Light (2)'))!));
  // The engine rescans the show (the old records), and Plex is asked to scan the show's folder.
  assert.ok(w.posts.some((p) => p.name === 'RescanSeries' && p.seriesId === 7));
  assert.deepEqual(w.scans, [w.host(SERIES)]);
  // A second OK (the other device) moves nothing more.
  assert.ok(/done/.test(seasonPlaceReport(w.store.get)));
});

test('a plan that changed since the sheet, a disk that cannot be read, or an engine that does not answer moves nothing', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  const before = names(w.host(SEASON_DIR)!);
  assert.deepEqual(await seasonConfirm(w.deps, 7, 1, paths.slice(1)), { ok: false, why: 'changed' });
  w.state.silent = true;
  assert.deepEqual(await seasonConfirm(w.deps, 7, 1, paths), { ok: false, why: 'unknown' });
  w.state.silent = false;
  const unread = { ...w.deps, disk: { ...realDisk, list: async () => Promise.reject(new Error('the disk did not answer within 30 s')) } };
  assert.deepEqual(await seasonConfirm(unread, 7, 1, paths), { ok: false, why: 'disk_unread' });
  assert.deepEqual(await seasonConfirm({ ...w.deps, busy: () => 'viewing_now' }, 7, 1, paths), { ok: false, why: 'viewing_now' });
  assert.deepEqual(names(w.host(SEASON_DIR)!), before);
  assert.equal(w.posts.length, 0);
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
});

test('Plex already shows the season rightly: nothing is moved', async () => {
  const w = world({ plexRight: true });
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok && a.source === 'library');
  assert.deepEqual(a.proposal.plexHeld, [1]);
  assert.equal(a.proposal.files.filter((f) => f.state === 'send').length, 0);
  assert.ok(a.proposal.files.filter((f) => f.to.length && f.state === 'kept').every((f) => f.plexRight || f.stays));
});

test('a restart while the files were moving puts every one back where it was', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  // Cut in the middle: the record says `moving`, the first file is already held, the others not.
  let moved = 0;
  let snapshot: unknown = null;
  const cut = { ...w.deps, disk: { ...realDisk, rename: async (x: string, y: string) => {
    await realDisk.rename(x, y);
    if (++moved === 1) {
      snapshot = structuredClone(w.store.get(SEASON_PLACE_KEY));
      throw new Error('cut');
    }
  } } };
  await seasonConfirm(cut, 7, 1, paths);
  // The moment of the cut, as a restart finds it: the record and the disk as they were then.
  const run = (snapshot as { hold: string; files: { from: string; held: string }[]; phase: string }[])[0];
  assert.equal(run.phase, 'moving');
  // (The failed OK put its file back and took the empty folder away: the disk is set as the cut left it.)
  fs.mkdirSync(run.hold, { recursive: true });
  fs.renameSync(run.files[0].from, run.files[0].held);
  w.store.set(SEASON_PLACE_KEY, snapshot);
  await seasonTick(w.deps);
  const after = w.store.get<{ phase: string; why: string; files: { end: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([after.phase, after.why], ['putBack', 'interrupted']);
  assert.deepEqual(after.files.map((f) => f.end), ['putBack', 'putBack', 'putBack']);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.equal(w.posts.length, 0);
});

test('an import whose sending was cut: the engine silent changes nothing; once it answers without it, the files go back', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  w.state.postFails = true;
  // The post is not answered, and neither is the engine's command list: it stays `sending`, the files held.
  const realGet = w.engine.get;
  const realPost = w.engine.post;
  let posted = false;
  w.engine.post = async (p: string, b: never) => {
    posted = true;
    return realPost(p, b);
  };
  w.engine.get = async (p: string) => (p === '/command' && posted ? Promise.reject(new Error('timeout')) : realGet(p));
  const c = await seasonConfirm(w.deps, 7, 1, paths);
  assert.deepEqual(c, { ok: true, files: 3 });
  assert.equal(w.store.get<{ phase: string }[]>(SEASON_PLACE_KEY)![0].phase, 'sending');
  await seasonTick(w.deps);
  assert.equal(w.store.get<{ phase: string }[]>(SEASON_PLACE_KEY)![0].phase, 'sending');
  assert.ok(paths.every((p) => !fs.existsSync(w.host(p)!)));
  const line = seasonPlaceLine(w.store.get, Date.now() + 31 * 60_000);
  assert.ok(line.broken.some((b) => /still sending/.test(b)));
  // The engine answers again, with no such import: everything is put back, the subtitle too.
  w.engine.get = realGet;
  await seasonTick(w.deps);
  const after = w.store.get<{ phase: string; why: string }[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([after.phase, after.why], ['putBack', 'not_sent']);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.ok(fs.existsSync(`${w.host(lib(3, TITLES[2]))!.replace(/\.mkv$/, '')}.he.srt`));
});

test('a command that ended with files left in the holding folder: they go back when their place is free, else stay and State now says so', async () => {
  const w = world();
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  await seasonConfirm(w.deps, 7, 1, paths);
  // The engine failed the import without touching a file; meanwhile something took E04's old place.
  w.state.commands[0].status = 'failed';
  fs.writeFileSync(w.host(paths[2])!, 'another');
  await seasonTick(w.deps);
  const run = w.store.get<{ phase: string; files: { end: string }[] }[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'done');
  assert.deepEqual(run.files.map((f) => f.end), ['putBack', 'putBack', 'held']);
  assert.equal(fs.readFileSync(w.host(paths[2])!, 'utf8'), 'another');
  const line = seasonPlaceLine(w.store.get, Date.now());
  assert.equal(line.broken.length, 1);
  assert.match(line.broken[0], /1 file\(s\) left in the holding folder/);
  assert.deepEqual(seasonPlaceLine(() => null, Date.now()), { machine: 'Seasons put in their own episodes (library)', state: 'none in 30 d', broken: [] });
});

test("the season's pack still in the shows engine's queue: the pack's own sheet is offered, and the library is not touched", async () => {
  const w = world({ pack: true });
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok && a.source === 'pack');
  assert.equal(a.hash, PACK_ID);
  assert.deepEqual(a.proposal.files.map((f) => f.to.map((e) => e.number)), [[4]]);
});

test("the routes: the show's page learns which season is shifted, opens its sheet, and a viewing refuses the OK", async () => {
  const Fastify = (await import('fastify')).default;
  const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
  const w = world();
  const app = Fastify();
  let busy: string | null = 'viewing_now';
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: w.engine, radarr: w.engine }) } as never, state: w.store, season: () => ({ ...w.deps, busy: () => busy }) });
  const shifted = (await app.inject({ method: 'GET', url: '/api/show/7/shifted' })).json();
  assert.deepEqual(shifted.seasons.map((x: { season: number }) => x.season), [1]);
  assert.equal(shifted.unknown, false);
  assert.equal((await app.inject({ method: 'GET', url: '/api/show/7/place?season=x' })).statusCode, 400);
  const look = (await app.inject({ method: 'GET', url: '/api/show/7/place?season=1' })).json();
  assert.equal(look.source, 'library');
  const paths = look.proposal.files.filter((f: { state: string }) => f.state === 'send').map((f: { path: string }) => f.path);
  const refused = await app.inject({ method: 'POST', url: '/api/show/7/place', payload: { season: 1, paths } });
  assert.deepEqual([refused.statusCode, refused.json().error], [409, 'viewing_now']);
  busy = null;
  const ok = await app.inject({ method: 'POST', url: '/api/show/7/place', payload: { season: 1, paths } });
  assert.deepEqual(ok.json(), { ok: true, files: 3 });
  const after = (await app.inject({ method: 'GET', url: '/api/show/7/shifted' })).json();
  assert.equal(after.runs[0].phase, 'sent');
  w.state.silent = true;
  assert.equal((await app.inject({ method: 'GET', url: '/api/show/7/shifted' })).json().unknown, true);
  await app.close();
});

// From the safety review of the first version (Nov 28).
const sendPaths = async (w: ReturnType<typeof world>) => {
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok && a.source === 'library');
  return a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
};
type Run = { phase: string; why?: string; hold: string; files: { from: string; held: string; end?: string }[] };

test('a disk that drops off in the middle of the move leaves the run open, and the files go back once it is there again', async () => {
  const w = world();
  const paths = await sendPaths(w);
  let away = false;
  const inDisk = (p: string) => p.startsWith(w.root);
  const disk = {
    ...realDisk,
    mounted: () => !away,
    stat: async (p: string) => (away && inDisk(p) ? null : realDisk.stat(p)),
    rename: async (x: string, y: string) => {
      if (away) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      await realDisk.rename(x, y);
      away = true; // the USB disk drops off right after the first file went into the holding folder
    },
    removeEmptyDir: async (d: string) => (away ? undefined : realDisk.removeEmptyDir(d)),
  };
  assert.deepEqual(await seasonConfirm({ ...w.deps, disk }, 7, 1, paths), { ok: false, why: 'move_failed' });
  // Not closed on a guess: still `moving`, to be put back.
  assert.deepEqual(['moving', 'move_failed'], [w.store.get<Run[]>(SEASON_PLACE_KEY)![0].phase, w.store.get<Run[]>(SEASON_PLACE_KEY)![0].why]);
  await seasonTick({ ...w.deps, disk }); // still away: nothing decided
  assert.equal(w.store.get<Run[]>(SEASON_PLACE_KEY)![0].phase, 'moving');
  away = false; // the disk is back
  await seasonTick(w.deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([run.phase, run.why], ['putBack', 'move_failed']);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.deepEqual(seasonPlaceLine(w.store.get, Date.now()).broken, []);
});

test('an import that does not start at once is cancelled and the files go back: a download that comes into one of its episodes is never deleted by it', async () => {
  const w = world();
  const paths = await sendPaths(w);
  w.state.queueStalls = true;
  assert.equal(busyWhy(await seasonConfirm(w.deps, 7, 1, paths)), 'engine_busy');
  assert.equal(w.state.commands[0].status, 'cancelled');
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([run.phase, run.why], ['putBack', 'not_started']);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  // A download for E05 comes in; the engine's queue moves on: the cancelled import does nothing.
  const p5 = `${SEASON_DIR}/Made Up Show (1993) - S01E05 - Cold Harbor [HDTV-720p].mkv`;
  fs.writeFileSync(w.host(p5)!, Buffer.alloc(55, 99));
  w.files.push({ id: 99, seasonNumber: 1, path: p5, relativePath: path.posix.relative(SERIES, p5), size: 55, sceneName: null, quality: null, languages: [] });
  Object.assign(w.eps[4], { hasFile: true, episodeFileId: 99 });
  w.engineWorks();
  await seasonTick(w.deps);
  assert.deepEqual(w.state.deletedByEngine, []);
  assert.ok(fs.existsSync(w.host(p5)!));
});

test('a file that came into one of the episodes between the sheet and the import: nothing is sent, everything goes back', async () => {
  const w = world();
  const paths = await sendPaths(w);
  const realGet = w.engine.get;
  let reads = 0;
  w.engine.get = async (p: string) => {
    // The second read of the episodes (right before the import) finds a new file in E05.
    if (p === '/episode?seriesId=7' && ++reads === 2) Object.assign(w.eps[4], { hasFile: true, episodeFileId: 98 });
    return realGet(p);
  };
  assert.deepEqual(await seasonConfirm(w.deps, 7, 1, paths), { ok: false, why: 'changed' });
  assert.equal(w.posts.length, 0);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.equal(w.store.get<Run[]>(SEASON_PLACE_KEY)![0].why, 'changed');
});

test('after an import that left files, they are put back before the series is rescanned', async () => {
  const w = world();
  const paths = await sendPaths(w);
  await seasonConfirm(w.deps, 7, 1, paths);
  w.state.commands[0].status = 'failed';
  const order: string[] = [];
  const post = w.engine.post;
  w.engine.post = async (p: string, b: never) => {
    order.push(`post ${(b as { name: string }).name}`);
    return post(p, b);
  };
  const disk = { ...realDisk, rename: async (x: string, y: string) => { order.push('put back'); return realDisk.rename(x, y); } };
  await seasonTick({ ...w.deps, disk });
  assert.ok(order.indexOf('post RescanSeries') > order.lastIndexOf('put back'), order.join(' | '));
});

test('a run cut in `sending` whose import the engine already did, and dropped from its list, is settled as done, not put back', async () => {
  const w = world();
  const paths = await sendPaths(w);
  await seasonConfirm(w.deps, 7, 1, paths);
  // The answer to the POST was lost (Core restarted), the engine ran the import, and its list was trimmed since.
  const runs = w.store.get<(Run & { commandId: number | null })[]>(SEASON_PLACE_KEY)!;
  runs[0].phase = 'sending';
  runs[0].commandId = null;
  w.store.set(SEASON_PLACE_KEY, runs);
  w.engineWorks();
  w.state.commands.length = 0;
  await seasonTick(w.deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'done');
  assert.deepEqual(run.files.map((f) => f.end), ['placed', 'placed', 'placed']);
  assert.deepEqual(w.scans.length, 1);
});

test('an import that stopped part-way: a left file whose episode got another file meanwhile stays held, never a second file there', async () => {
  const w = world();
  const paths = await sendPaths(w);
  await seasonConfirm(w.deps, 7, 1, paths);
  // The engine imported only the first file (E02's, into E03), then failed. E03's own old file waits in the holding
  // folder: its episode now has a file (the one just imported), so it is not put back beside it.
  const cmd = w.state.commands[0] as { status: string; body: { files: unknown[] } };
  const body = structuredClone(cmd.body);
  cmd.body.files = body.files.slice(0, 1);
  w.engineWorks();
  cmd.status = 'failed';
  cmd.body = body;
  await seasonTick(w.deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual(run.files.map((f) => f.end), ['placed', 'held', 'putBack']);
  assert.equal(names(w.host(SEASON_DIR)!).filter((n) => n.includes('S01E03') && n.endsWith('.mkv')).length, 1);

  // Nothing imported, but E03 got another file meanwhile: E03's old file stays held, and State now says so.
  const w2 = world();
  const paths2 = await sendPaths(w2);
  await seasonConfirm(w2.deps, 7, 1, paths2);
  w2.state.commands[0].status = 'failed';
  Object.assign(w2.eps[2], { hasFile: true, episodeFileId: 96 });
  await seasonTick(w2.deps);
  const run2 = w2.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual(run2.files.map((f) => f.end), ['putBack', 'held', 'putBack']);
  assert.ok(seasonPlaceLine(w2.store.get, Date.now()).broken.some((b) => /1 file\(s\) left in the holding folder/.test(b)));
});

test('Plex that cannot be asked: the sheet says so, and the OK moves nothing', async () => {
  const w = world({ plexSilent: true });
  const a = await seasonProposal(w.deps, 7, 1);
  assert.ok(a.ok && a.proposal.plexUnknown);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  assert.deepEqual(await seasonConfirm(w.deps, 7, 1, paths), { ok: false, why: 'plex_unknown' });
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
});

test('a run that still holds files is never forgotten, also after 30 days', async () => {
  const w = world();
  const old = { seriesId: 9, season: 2, show: 'Other Made Up Show', at: Date.now() - 40 * 86_400_000, phase: 'done', phaseAt: Date.now() - 40 * 86_400_000, endedAt: Date.now() - 40 * 86_400_000, hold: '/x', showFolder: '/y', files: [{ end: 'held', subs: [] }] };
  const gone = { ...old, seriesId: 10, files: [{ end: 'placed', subs: [] }] };
  w.store.set(SEASON_PLACE_KEY, [old, gone]);
  const paths = await sendPaths(w);
  await seasonConfirm(w.deps, 7, 1, paths);
  const kept = w.store.get<{ seriesId: number }[]>(SEASON_PLACE_KEY)!.map((r) => r.seriesId);
  assert.deepEqual(kept.sort(), [7, 9]);
});

test('while a season run is open, the same show\'s other season, a pack placement of the show, and a move of all are refused', async () => {
  const { seasonPlaceOpen } = await import('../src/engines/seasonopen.ts');
  const w = world();
  const paths = await sendPaths(w);
  await seasonConfirm(w.deps, 7, 1, paths);
  assert.equal(seasonPlaceOpen(w.store.get), true);
  assert.equal(seasonPlaceOpen(w.store.get, 7), true);
  assert.equal(seasonPlaceOpen(w.store.get, 8), false);
  assert.deepEqual(await seasonConfirm(w.deps, 7, 2, ['x']), { ok: false, why: 'busy' });
  w.engineWorks();
  await seasonTick(w.deps);
  assert.equal(seasonPlaceOpen(w.store.get), false);
});

// From the second review (Nov 28).
test('a move that times out but ends on the disk afterwards is decided only later: never closed as put back while the file sits in the holding folder', async () => {
  const w = world();
  const paths = await sendPaths(w);
  let pending: (() => Promise<void>) | null = null;
  let clock = Date.now();
  const disk = {
    ...realDisk,
    rename: async (x: string, y: string) => {
      // The disk is slow: Core's 30 s limit fires, but the move still goes through a moment later.
      if (!pending) {
        pending = () => realDisk.rename(x, y);
        throw new Error('the disk did not answer within 30 s');
      }
      return realDisk.rename(x, y);
    },
  };
  const deps = { ...w.deps, disk, now: () => clock };
  assert.deepEqual(await seasonConfirm(deps, 7, 1, paths), { ok: false, why: 'move_failed' });
  await pending!(); // ...and now it ended: the file is in the holding folder
  await seasonTick(deps);
  const run = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.equal(run.phase, 'moving'); // not decided yet
  assert.ok(!fs.existsSync(w.host(paths[0])!));
  clock += 3 * 60_000;
  await seasonTick(deps);
  const after = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([after.phase, after.why], ['putBack', 'move_failed']);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.deepEqual(seasonPlaceLine(w.store.get, clock).broken, []);
});

test('an import found waiting in the queue at the first look is cancelled at once: a download that comes in meanwhile is not deleted', async () => {
  const w = world();
  const paths = await sendPaths(w);
  w.state.queueStalls = true;
  assert.equal(busyWhy(await seasonConfirm(w.deps, 7, 1, paths)), 'engine_busy');
  // The engine's own download handling imports E05, then its queue moves on: our import was cancelled before.
  const p5 = `${SEASON_DIR}/Made Up Show (1993) - S01E05 - Cold Harbor [HDTV-720p].mkv`;
  fs.writeFileSync(w.host(p5)!, Buffer.alloc(55, 99));
  w.files.push({ id: 99, seasonNumber: 1, path: p5, relativePath: path.posix.relative(SERIES, p5), size: 55, sceneName: null, quality: null, languages: [] });
  Object.assign(w.eps[4], { hasFile: true, episodeFileId: 99 });
  w.engineWorks();
  assert.deepEqual(w.state.deletedByEngine, []);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
});

test('while the engine imports downloads, or one of the target episodes is downloading, nothing moves', async () => {
  const w = world();
  const paths = await sendPaths(w);
  w.state.commands.push({ id: 7, name: 'ProcessMonitoredDownloads', status: 'started', body: {} });
  assert.equal(busyWhy(await seasonConfirm(w.deps, 7, 1, paths)), 'engine_busy');
  w.state.commands[0].status = 'completed';
  const realGet = w.engine.get;
  w.engine.get = (async (p: string) => (p.startsWith('/queue') ? { records: [{ id: 1, seriesId: 7, episodeId: 105, downloadId: 'X' }] } : realGet(p))) as typeof realGet;
  assert.equal(busyWhy(await seasonConfirm(w.deps, 7, 1, paths)), 'engine_busy');
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
});

test('a cancel the engine does not confirm keeps the run open and is asked again; State now says so', async () => {
  const w = world();
  const paths = await sendPaths(w);
  w.state.queueStalls = true;
  const del = w.engine.delete;
  w.engine.delete = async () => { throw new Error('timeout'); };
  assert.equal(busyWhy(await seasonConfirm(w.deps, 7, 1, paths)), 'engine_busy');
  const run = w.store.get<(Run & { cancelWanted?: boolean })[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([run.phase, run.cancelWanted], ['sent', true]);
  assert.ok(seasonPlaceLine(w.store.get, Date.now()).broken.some((b) => /cancel is not confirmed/.test(b)));
  assert.ok(paths.every((p) => !fs.existsSync(w.host(p)!))); // held while the import may still run
  w.engine.delete = del;
  await seasonTick(w.deps); // cancelled now
  await seasonTick(w.deps); // ended: put back
  const after = w.store.get<Run[]>(SEASON_PLACE_KEY)![0];
  assert.deepEqual([after.phase, after.why], ['done', 'not_started']);
  for (const p of paths) assert.ok(fs.existsSync(w.host(p)!), p);
  assert.deepEqual(seasonPlaceLine(w.store.get, Date.now()).broken, []);
});
