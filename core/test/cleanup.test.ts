import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from '../src/engines/http.ts';

// Folders taken out of a library that is not under /Volumes go to the home Trash: a temp one here.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-cleanup-'));
process.env.HOME = path.join(tmp, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });

test('cleanup suggests long-ago watched / never watched titles, skips continuing shows and recent ones', async () => {
  const now = Date.parse('2026-11-03T00:00:00Z');
  const sec = (d: string) => Math.floor(Date.parse(d) / 1000);
  const plexMovies = [
    { title: 'Old Watched', viewCount: 1, lastViewedAt: sec('2026-05-01'), Guid: [{ id: 'tmdb://1' }] },
    { title: 'Recently Watched', viewCount: 2, lastViewedAt: sec('2026-10-20'), Guid: [{ id: 'tmdb://2' }] },
    { title: 'Never Watched Old', viewCount: 0, Guid: [{ id: 'tmdb://3' }] },
    { title: 'Never Watched New', viewCount: 0, Guid: [{ id: 'tmdb://4' }] },
  ];
  const plexShows = [
    { title: 'Ended Done', leafCount: 10, viewedLeafCount: 10, lastViewedAt: sec('2026-01-01'), Guid: [{ id: 'tvdb://10' }] },
    { title: 'Continuing Done', leafCount: 8, viewedLeafCount: 8, lastViewedAt: sec('2026-01-01'), Guid: [{ id: 'tvdb://11' }] },
    { title: 'Half Watched', leafCount: 8, viewedLeafCount: 4, lastViewedAt: sec('2026-01-01'), Guid: [{ id: 'tvdb://12' }] },
  ];
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/library/sections') return res.end(JSON.stringify({ MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie' }, { key: '2', title: 'TV', type: 'show' }] } }));
    if (u.pathname === '/library/sections/1/all') return res.end(JSON.stringify({ MediaContainer: { Metadata: plexMovies } }));
    if (u.pathname === '/library/sections/2/all') return res.end(JSON.stringify({ MediaContainer: { Metadata: plexShows } }));
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, r));
  process.env.CINEHARBOR_PLEX_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { cleanupSuggestions } = await import('../src/organize/cleanup.ts');
  const movie = (id: number, added: string) => ({ id, title: `M${id}`, year: 2020, tmdbId: id, path: `/data/Movies/M${id}`, added, sizeOnDisk: id * 1e9 });
  const show = (id: number, status: string) => ({ id, title: `S${id}`, year: 2020, tvdbId: id, path: `/data/TV/S${id}`, added: '2025-01-01', status, statistics: { sizeOnDisk: 5e9 } });
  const stack = {
    engines: () => ({
      radarr: { get: async () => [movie(1, '2025-01-01'), movie(2, '2025-01-01'), movie(3, '2025-06-01'), movie(4, '2026-09-01')] },
      sonarr: { get: async () => [show(10, 'ended'), show(11, 'continuing'), show(12, 'ended')] },
    }),
  };
  const secrets = { get: () => ({ plexToken: 't', plexClientId: 'c' }) };
  const s = await cleanupSuggestions(stack as never, secrets as never, now);
  assert.deepEqual(s.map((x) => [x.kind, x.id, x.reason]).sort(), [
    ['movie', 1, 'watched_long_ago'],
    ['movie', 3, 'never_watched'],
    ['tv', 10, 'watched_long_ago'],
  ].sort());
  server.close();
});

test('almost done: only extras missing (sample, nfo) are skipped; never when the video itself is short', async () => {
  const { onlyExtrasMissing } = await import('../src/engines/stalled.ts');
  const f = (index: number, name: string, progress: number, priority = 1) => ({ index, name, progress, priority });
  assert.deepEqual(onlyExtrasMissing([f(0, 'Show.S08E24/Show.S08E24.mkv', 1), f(1, 'Show.S08E24/Show.S08E24.nfo', 0), f(2, 'Show.S08E24/Sample/sample.mkv', 0.2)]), [1, 2]);
  assert.equal(onlyExtrasMissing([f(0, 'Show.S08E24.mkv', 0.998), f(1, 'Show.nfo', 0)]), null);
  assert.equal(onlyExtrasMissing([f(0, 'Show.S08E24.mkv', 1), f(1, 'Show.nfo', 1)]), null);
  assert.equal(onlyExtrasMissing([f(0, 'readme.txt', 0)]), null);
  // Already skipped extras are not asked again.
  assert.equal(onlyExtrasMissing([f(0, 'a.mkv', 1), f(1, 'a.nfo', 0, 0)]), null);
});

/** A library on two disks (main + an extra one called "ssd"), each with one movie folder. */
async function twoDisks() {
  const base = fs.mkdtempSync(path.join(tmp, 'lib-'));
  const main = path.join(base, 'main', 'CineHarbor');
  const ssd = path.join(base, 'ssd', 'CineHarbor');
  for (const root of [main, ssd]) {
    fs.mkdirSync(path.join(root, 'Movies', 'X (2001)'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Movies', 'X (2001)', 'x.mkv'), 'data');
  }
  const libraryDisks = [{ slug: 'ssd', name: 'SSD', root: ssd }];
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => libraryDisks);
  const settings = { get: () => ({ libraryRoot: main, libraryDisks }) };
  return { main, ssd, settings: settings as never };
}

/** Radarr with one movie at `enginePath`; `deleteFails` makes its delete answer with an error (the title stays). */
function fakeRadarr(enginePath: string, deleteFails = false) {
  const deleted: string[] = [];
  const radarr = {
    get: async () => ({ id: 7, title: 'X', year: 2001, path: enginePath }),
    delete: async (p: string) => {
      if (deleteFails) throw new HttpError(500, 'database is locked', '/api/v3/movie/7');
      deleted.push(p);
    },
  };
  return { stack: { engines: () => ({ radarr, sonarr: radarr }) } as never, deleted };
}

test('cleanup removes a movie that lives on an extra library disk: folder to the Trash, gone from Radarr', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { ssd, settings } = await twoDisks();
  const { stack, deleted } = fakeRadarr('/disks/ssd/Movies/X (2001)');
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: true }]);
  assert.equal(deleted.length, 1);
  assert.equal(fs.existsSync(path.join(ssd, 'Movies', 'X (2001)')), false);
});

test('cleanup still refuses a folder outside every library disk, and a disk\'s own top folders', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { settings } = await twoDisks();
  for (const p of ['/elsewhere/X (2001)', '/disks/ssd/Movies', '/data/Movies', '/disks/ssd']) {
    const { stack, deleted } = fakeRadarr(p);
    const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
    assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'outside_library' }], p);
    assert.equal(deleted.length, 0, p);
  }
});

test('a title whose folder is not where Radarr says stays in Radarr, and the row says why', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { settings } = await twoDisks();
  const { stack, deleted } = fakeRadarr('/disks/ssd/Movies/Y (2002)');
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'folder_not_found' }]);
  assert.equal(deleted.length, 0, 'removing it from Radarr would leave its files behind for good');
});

test('when Radarr refuses the delete, the folder stays in the library (the title is still wanted there)', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const { stack } = fakeRadarr('/data/Movies/X (2001)', true);
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'HTTP 500 /api/v3/movie/7: database is locked' }]);
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)', 'x.mkv')), true, 'its files must not be in the Trash while Radarr still wants the movie');
});

test('a folder that cannot go to the Trash after the title left Radarr is reported, not called removed', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const home = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(tmp, 'home-'));
  fs.writeFileSync(path.join(process.env.HOME, '.Trash'), 'not a folder');
  try {
    const { stack, deleted } = fakeRadarr('/data/Movies/X (2001)');
    const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
    assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'folder_not_moved' }]);
    assert.equal(deleted.length, 1);
    assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)', 'x.mkv')), true);
  } finally {
    process.env.HOME = home;
  }
});

test('nothing is removed while a move between library disks runs (its files may still be on the old disk)', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const { stack, deleted } = fakeRadarr('/data/Movies/X (2001)');
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }], () => true);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'move_running' }]);
  assert.equal(deleted.length, 0);
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)', 'x.mkv')), true);
});

/** Radarr whose delete takes effect but whose answer never arrives (the 30 s timeout), like a big title or a locked database. */
function lateRadarr(stillThereFor = 0) {
  let present = true;
  let asksAfterDelete = 0;
  const radarr = {
    get: async () => {
      if (!present && asksAfterDelete++ >= stillThereFor) throw new HttpError(404, 'NotFound', '/api/v3/movie/7');
      return { id: 7, title: 'X', year: 2001, path: '/data/Movies/X (2001)' };
    },
    delete: async () => {
      present = false;
      throw new Error('The operation was aborted due to timeout');
    },
  };
  return { stack: { engines: () => ({ radarr, sonarr: radarr }) } as never };
}

test('a delete Radarr applied but answered too late still ends with the folder in the Trash', async () => {
  const { applyCleanup, recheck } = await import('../src/organize/cleanup.ts');
  recheck.delayMs = 1;
  const { main, settings } = await twoDisks();
  const { stack } = lateRadarr();
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: true }]);
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)')), false, 'nothing points at the folder any more: left in the library it would stay for good');
});

test('a late delete that Radarr finishes a few seconds after the timeout is still followed by the Trash', async () => {
  const { applyCleanup, recheck } = await import('../src/organize/cleanup.ts');
  recheck.delayMs = 1;
  const { main, settings } = await twoDisks();
  const { stack } = lateRadarr(1);
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: true }]);
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)')), false);
});

test('a delete Radarr never answered, with the title still there, is reported as not confirmed and the files stay', async () => {
  const { applyCleanup, recheck } = await import('../src/organize/cleanup.ts');
  recheck.delayMs = 1;
  const { main, settings } = await twoDisks();
  const { stack } = lateRadarr(99);
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'delete_unconfirmed' }]);
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)', 'x.mkv')), true, 'Radarr may still want it: its files must not go to the Trash');
});

test('the same removal sent twice at once moves the folder once and reports both as done', async () => {
  const { applyCleanup, recheck } = await import('../src/organize/cleanup.ts');
  recheck.delayMs = 1;
  const { main, settings } = await twoDisks();
  let present = true;
  const radarr = {
    get: async () => {
      await new Promise((r) => setTimeout(r, 5));
      if (!present) throw new HttpError(404, 'NotFound', '/api/v3/movie/7');
      return { id: 7, title: 'X', year: 2001, path: '/data/Movies/X (2001)' };
    },
    delete: async () => {
      await new Promise((r) => setTimeout(r, 20));
      present = false;
    },
  };
  const stack = { engines: () => ({ radarr, sonarr: radarr }) } as never;
  const both = await Promise.all([applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }]), applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }])]);
  assert.deepEqual(both.map((x) => x.results), [[{ kind: 'movie', id: 7, ok: true }], [{ kind: 'movie', id: 7, ok: true }]], 'the folder is already in the Trash: "delete it by hand" would be false');
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)')), false);
});

/** A stored-state fake (key -> value), like StateStore. */
function memState() {
  const m = new Map<string, unknown>();
  return { get: <T,>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)), m };
}
const MIN = 60_000;

test('a removal is written down before the engine is asked, and the note is gone once the folder is in the Trash', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const state = memState();
  let notedAtDelete: unknown = null;
  const radarr = {
    get: async () => ({ id: 7, title: 'X', year: 2001, path: '/data/Movies/X (2001)' }),
    delete: async () => {
      notedAtDelete = state.get('cleanup.pending');
    },
  };
  const r = await applyCleanup({ engines: () => ({ radarr, sonarr: radarr }) } as never, settings, [{ kind: 'movie', id: 7 }], () => false, state);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: true }]);
  assert.equal((notedAtDelete as { dir: string }[] | null)?.[0]?.dir, path.join(main, 'Movies', 'X (2001)'), 'a restart right after the delete must find what was being removed');
  assert.deepEqual(state.get('cleanup.pending'), []);
});

test('a removal cut off after the engine let go is finished later: the folder goes to the Trash', async () => {
  const { finishCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const dir = path.join(main, 'Movies', 'X (2001)');
  const state = memState();
  const now = Date.now();
  // What a Core restart between the engine's delete and the Trash step leaves behind.
  state.set('cleanup.pending', [{ kind: 'movie', id: 7, dir, at: now - 5 * MIN }]);
  const radarr = { get: async (p: string) => { if (p === '/movie') return []; throw new HttpError(404, 'NotFound', '/api/v3/movie/7'); } };
  const n = await finishCleanup({ engines: () => ({ radarr, sonarr: radarr }) } as never, settings, state, () => false, now);
  assert.equal(n, 1);
  assert.equal(fs.existsSync(dir), false, 'nothing points at the folder any more: it would stay in the library for good');
  assert.deepEqual(state.get('cleanup.pending'), []);
});

test('a cut-off removal the engine never applied is dropped and its folder stays', async () => {
  const { finishCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const dir = path.join(main, 'Movies', 'X (2001)');
  const state = memState();
  const now = Date.now();
  state.set('cleanup.pending', [{ kind: 'movie', id: 7, dir, at: now - 5 * MIN }]);
  const { stack } = fakeRadarr('/data/Movies/X (2001)');
  assert.equal(await finishCleanup(stack, settings, state, () => false, now), 0);
  assert.equal(fs.existsSync(path.join(dir, 'x.mkv')), true, 'the engine still has the title: its files stay');
  assert.deepEqual(state.get('cleanup.pending'), [], 'the title shows in the suggestions again; nothing is left to finish');
});

test('a cut-off removal waits while nothing can be told: engine silent, disk moves running, or the removal still young', async () => {
  const { finishCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const dir = path.join(main, 'Movies', 'X (2001)');
  const now = Date.now();
  const gone = { get: async (p: string) => { if (p === '/movie') return []; throw new HttpError(404, 'NotFound', '/api/v3/movie/7'); } };
  const silent = { get: async () => { throw new Error('fetch failed'); } };
  const cases: [string, unknown, () => boolean, number][] = [
    ['the engine does not answer', silent, () => false, 5 * MIN],
    ['titles are being moved between disks', gone, () => true, 5 * MIN],
    ['the removal that wrote it may still be running', gone, () => false, 1 * MIN],
  ];
  for (const [why, radarr, moves, age] of cases) {
    const state = memState();
    const rec = [{ kind: 'movie', id: 7, dir, at: now - age }];
    state.set('cleanup.pending', rec);
    assert.equal(await finishCleanup({ engines: () => ({ radarr, sonarr: radarr }) } as never, settings, state, moves, now), 0, why);
    assert.equal(fs.existsSync(path.join(dir, 'x.mkv')), true, why);
    assert.deepEqual(state.get('cleanup.pending'), rec, why);
  }
});

test('a cut-off removal is never finished a day later, nor for a folder that is not a title\'s own folder in the library', async () => {
  const { finishCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const dir = path.join(main, 'Movies', 'X (2001)');
  const now = Date.now();
  const gone = { get: async (p: string) => { if (p === '/movie') return []; throw new HttpError(404, 'NotFound', '/api/v3/movie/7'); } };
  const stack = { engines: () => ({ radarr: gone, sonarr: gone }) } as never;
  const state = memState();
  state.set('cleanup.pending', [
    { kind: 'movie', id: 7, dir, at: now - 25 * 60 * MIN },
    { kind: 'movie', id: 8, dir: path.join(main, 'Movies'), at: now - 5 * MIN },
    { kind: 'movie', id: 9, dir: main, at: now - 5 * MIN },
    { kind: 'movie', id: 10, dir: path.dirname(path.dirname(main)), at: now - 5 * MIN },
  ]);
  assert.equal(await finishCleanup(stack, settings, state, () => false, now), 0);
  assert.equal(fs.existsSync(path.join(dir, 'x.mkv')), true);
  assert.equal(fs.existsSync(path.join(main, 'Movies')), true);
  assert.deepEqual(state.get('cleanup.pending'), [], 'old or impossible notes are dropped, not acted on');
});

test('a delete that got no answer is kept on the list, and its folder goes to the Trash once the engine says the title is gone', async () => {
  const { applyCleanup, finishCleanup, recheck } = await import('../src/organize/cleanup.ts');
  recheck.delayMs = 1;
  const { main, settings } = await twoDisks();
  const dir = path.join(main, 'Movies', 'X (2001)');
  const state = memState();
  // The delete lands in the engine only after every re-check of this removal has given up.
  let present = true;
  const radarr = {
    get: async (p: string) => {
      if (p === '/movie') return [];
      if (!present) throw new HttpError(404, 'NotFound', '/api/v3/movie/7');
      return { id: 7, title: 'X', year: 2001, path: '/data/Movies/X (2001)' };
    },
    delete: async () => {
      throw new Error('The operation was aborted due to timeout');
    },
  };
  const stack = { engines: () => ({ radarr, sonarr: radarr }) } as never;
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }], () => false, state);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: false, error: 'delete_unconfirmed' }]);
  assert.equal(state.get<unknown[]>('cleanup.pending')?.length, 1);
  present = false;
  assert.equal(await finishCleanup(stack, settings, state, () => false, Date.now() + 5 * MIN), 1);
  assert.equal(fs.existsSync(dir), false);
});

test('a refused delete leaves nothing to finish', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { settings } = await twoDisks();
  const state = memState();
  const { stack } = fakeRadarr('/data/Movies/X (2001)', true);
  const r = await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }], () => false, state);
  assert.equal(r.results[0].ok, false);
  assert.deepEqual(state.get('cleanup.pending'), [], 'the engine still has the title: a later round must not move its folder');
});

test('nothing is sent to the Trash of a disk that is not connected, and no folder is made in its place', async () => {
  const { moveToTrash } = await import('../src/organize/cleanup.ts');
  // The disk dropped off while the engine was answering. Its path is under /Volumes and is no disk (true on
  // any machine). Making its Trash folder now would put a folder in the disk's place on the Mac's own disk,
  // and the real disk would come back as "<name> 1".
  const away = `/Volumes/ch-test-trash-${process.pid}-${Date.now()}`;
  assert.throws(() => moveToTrash(`${away}/CineHarbor/Movies/X (2001)`), /disk_not_connected/);
  assert.equal(fs.existsSync(away), false);
});

test('a cut-off removal is never finished for a folder that belongs to a title again (removed, then added back)', async () => {
  const { finishCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const dir = path.join(main, 'Movies', 'X (2001)');
  const now = Date.now();
  // The delete of movie 7 landed late; the owner saw it gone and added the movie back. Radarr gave it a
  // new id and the same folder, with its files still there.
  const readded = {
    get: async (p: string) => {
      if (p === '/movie') return [{ id: 8, title: 'X', year: 2001, path: '/data/Movies/X (2001)' }];
      if (p === '/movie/8') return { id: 8, title: 'X', year: 2001, path: '/data/Movies/X (2001)' };
      throw new HttpError(404, 'NotFound', '/api/v3/movie/7');
    },
  };
  const state = memState();
  state.set('cleanup.pending', [{ kind: 'movie', id: 7, dir, at: now - 5 * MIN }]);
  assert.equal(await finishCleanup({ engines: () => ({ radarr: readded, sonarr: readded }) } as never, settings, state, () => false, now), 0);
  assert.equal(fs.existsSync(path.join(dir, 'x.mkv')), true, 'the folder now belongs to the movie the owner added back');
  assert.deepEqual(state.get('cleanup.pending'), [], 'nothing is left to finish');

  // The list of titles did not come: nothing can be told, so the folder stays and the question is asked again.
  const noList = {
    get: async (p: string) => {
      if (p === '/movie') throw new Error('The operation was aborted due to timeout');
      throw new HttpError(404, 'NotFound', '/api/v3/movie/7');
    },
  };
  const rec = [{ kind: 'movie', id: 7, dir, at: now - 5 * MIN }];
  state.set('cleanup.pending', rec);
  assert.equal(await finishCleanup({ engines: () => ({ radarr: noList, sonarr: noList }) } as never, settings, state, () => false, now), 0);
  assert.equal(fs.existsSync(path.join(dir, 'x.mkv')), true);
  assert.deepEqual(state.get('cleanup.pending'), rec);
});

test('cleanup tapped while someone watches moves nothing to the Trash until the viewing is over', async () => {
  const { default: Fastify } = await import('fastify');
  const { cleanupRoutes } = await import('../src/routes/organize.ts');
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { viewingJobs, jobStarters } = await import('../src/system/viewingjobs.ts');
  const { ssd, settings } = await twoDisks();
  const { stack, deleted } = fakeRadarr('/disks/ssd/Movies/X (2001)');
  const folder = path.join(ssd, 'Movies', 'X (2001)');
  const mem = new Map<string, unknown>([['viewing.state', { on: true, since: Date.now() - 60_000 }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const viewingSettings = { get: () => ({ ...(settings as unknown as { get: () => object }).get() }) };
  const jobs = viewingJobs({
    state,
    settings: viewingSettings as never,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => Date.now(),
    log: () => {},
    movesRunning: () => false,
    starters: jobStarters({ organizer: { apply: () => assert.fail() }, disks: { move: async () => assert.fail() }, cleanup: (items) => applyCleanup(stack, settings, items) }),
  });
  const { viewingHold } = await import('../src/system/viewing.ts');
  const app = Fastify();
  await app.register(cleanupRoutes, { stack, secrets: {} as never, settings, viewingHold: () => viewingHold(state, viewingSettings as never), holdForViewing: (e) => jobs.hold(e) });
  const tap = () => app.inject({ method: 'POST', url: '/api/cleanup/apply', payload: { items: [{ kind: 'movie', id: 7 }] } });
  const res = await tap();
  assert.equal(res.statusCode, 200);
  const { id } = res.json().waiting;
  assert.ok(id);
  assert.equal(res.json().results, undefined, 'no per-title results: nothing was tried');
  assert.ok(fs.existsSync(folder), 'still in the library');
  assert.deepEqual(deleted, [], 'Radarr was not asked');
  // A second device's tap: the same entry.
  assert.equal((await tap()).json().waiting.id, id);
  // The viewing ends: the runner moves it to the Trash, and says how many went.
  mem.set('viewing.state', { on: false, since: null, endedAt: Date.now() - 60_000 });
  await jobs.run(Date.now());
  await jobs.settled();
  assert.equal(fs.existsSync(folder), false);
  assert.equal(deleted.length, 1);
  assert.deepEqual(jobs.lists().done.map((d) => [d.id, d.outcome, d.summary]), [[id, 'started', { ok: 1, failed: 0 }]]);
  // Nobody watching now: a tap moves to the Trash at once, as before.
  const now = await app.inject({ method: 'POST', url: '/api/cleanup/apply', payload: { items: [{ kind: 'movie', id: 7 }] } });
  assert.ok(Array.isArray(now.json().results));
  await app.close();
});

test('a move and a cleanup tapped during one film: the move starts after it, and the cleanup waits until the move has ended, then moves its title to the Trash', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { viewingJobs, jobStarters, holdForLater } = await import('../src/system/viewingjobs.ts');
  const { ssd, settings } = await twoDisks();
  const { stack, deleted } = fakeRadarr('/disks/ssd/Movies/X (2001)');
  const folder = path.join(ssd, 'Movies', 'X (2001)');
  let t = Date.parse('2026-11-10T21:00:00Z');
  const mem = new Map<string, unknown>([['viewing.state', { on: true, since: t - 60 * MIN }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const viewingSettings = { get: () => ({ viewing: { enabled: true, up: 512000, down: 2097152 } }) };
  // Tapped during the film, in this order: a move of some other show to the SSD, then cleanup of X.
  holdForLater(state, { job: 'move', kind: 'tv', ids: [3], to: 'ssd' }, t - 30 * MIN);
  const c = holdForLater(state, { job: 'cleanup', items: [{ kind: 'movie', id: 7 }] }, t - 20 * MIN);
  // A started move is saved as running (as LibraryDisks.move does) until the engine has copied it.
  let moveRunning = false;
  const jobs = viewingJobs({
    state,
    settings: viewingSettings as never,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => moveRunning,
    starters: jobStarters({
      organizer: { apply: () => assert.fail() },
      disks: { move: async () => void (moveRunning = true) },
      cleanup: (items) => applyCleanup(stack, settings, items, () => moveRunning, state),
    }),
  });
  mem.set('viewing.state', { on: false, since: null, endedAt: t });
  const round = async () => {
    await jobs.run(t);
    await jobs.settled();
  };
  await round();
  for (let k = 0; k < 5; k++) {
    t += 2 * MIN + 1000;
    await round();
  }
  assert.ok(fs.existsSync(folder), 'not touched while the move runs');
  assert.deepEqual(deleted, []);
  assert.deepEqual((state.get<{ id: string }[]>('viewing.after') ?? []).map((e) => e.id), [c.id], 'still waiting');
  // The engine has copied it: the move is over.
  moveRunning = false;
  t += 2 * MIN + 1000;
  await round();
  assert.equal(fs.existsSync(folder), false);
  assert.equal(deleted.length, 1);
  assert.deepEqual(jobs.lists().done.map((d) => [d.job, d.outcome, d.summary ?? null]), [['move', 'started', null], ['cleanup', 'started', { ok: 1, failed: 0 }]]);
});

test('the starters run each job with "anyway", and count what cleanup moved', async () => {
  const { jobStarters } = await import('../src/system/viewingjobs.ts');
  const asked: unknown[] = [];
  const s = jobStarters({
    organizer: { apply: (...a: unknown[]) => void asked.push(['apply', ...a]) },
    disks: { move: async (...a: unknown[]) => void asked.push(['move', ...a]) },
    cleanup: async (items) => (asked.push(['cleanup', items]), { results: [{ ok: true }, { ok: false }, { ok: true }] }),
  });
  s.organize({ id: '1', at: 1, job: 'organize', gen: 4, ids: [1] });
  await s.move({ id: '2', at: 1, job: 'move', kind: 'tv', ids: [3], to: 'fast' });
  const r = await s.cleanup({ id: '3', at: 1, job: 'cleanup', items: [{ kind: 'movie', id: 9 }] });
  assert.deepEqual(asked, [
    ['apply', 4, [1], { anyway: true }],
    ['move', 'tv', [3], 'fast', { anyway: true }],
    ['cleanup', [{ kind: 'movie', id: 9 }]],
  ]);
  assert.deepEqual(r, { summary: { ok: 2, failed: 1 } });
});

// ---- A title cleaned up leaves Recently watched at once, and Plex is asked to forget it ----

/** What the removal tells afterwards: Plex's scans asked, through the hook the server gives. */
async function told() {
  const { setRemovalHooks } = await import('../src/plex/history.ts');
  const scans: { kind: string; folder: string }[] = [];
  setRemovalHooks({ scan: async (kind, folder) => void scans.push({ kind, folder }) });
  return scans;
}
const recordsOf = (state: { get: <T>(k: string) => T | null }) => (state.get<{ kind: string; ids: string[] }[]>('watch.removed') ?? []).map((r) => [r.kind, r.ids]);

test('a title cleaned up leaves Recently watched (every id written down) and Plex is asked to scan its folder', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const scans = await told();
  const state = memState();
  const radarr = { get: async () => ({ id: 7, title: 'X', year: 2001, tmdbId: 4701, imdbId: 'tt0004701', path: '/data/Movies/X (2001)' }), delete: async () => {} };
  const r = await applyCleanup({ engines: () => ({ radarr, sonarr: radarr }) } as never, settings, [{ kind: 'movie', id: 7 }], () => false, state);
  assert.deepEqual(r.results, [{ kind: 'movie', id: 7, ok: true }]);
  assert.deepEqual(recordsOf(state), [['movie', ['tmdb://4701', 'imdb://tt0004701']]]);
  assert.deepEqual(scans, [{ kind: 'movie', folder: path.join(main, 'Movies', 'X (2001)') }]);
});

test('a clean-up whose folder did not reach the Trash, or that the engine refused, tells nothing', async () => {
  const { applyCleanup } = await import('../src/organize/cleanup.ts');
  const { settings } = await twoDisks();
  const scans = await told();
  const state = memState();
  const { stack } = fakeRadarr('/data/Movies/X (2001)', true);
  await applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }], () => false, state);
  assert.deepEqual(recordsOf(state), []);
  assert.deepEqual(scans, []);
});

test('a clean-up cut off and finished later tells Recently watched by the ids written down with it, and asks the scan', async () => {
  const { applyCleanup, finishCleanup } = await import('../src/organize/cleanup.ts');
  const { main, settings } = await twoDisks();
  const scans = await told();
  const state = memState();
  // The delete gets no answer and the engine still lists the title: the note stays, with the title's ids.
  const radarr = {
    get: async () => ({ id: 7, title: 'X', year: 2001, tmdbId: 4702, path: '/data/Movies/X (2001)' }),
    delete: async () => {
      throw new Error('The operation was aborted due to timeout');
    },
  };
  const { recheck } = await import('../src/organize/cleanup.ts');
  const delay = recheck.delayMs;
  recheck.delayMs = 1;
  try {
    await applyCleanup({ engines: () => ({ radarr, sonarr: radarr }) } as never, settings, [{ kind: 'movie', id: 7 }], () => false, state);
  } finally {
    recheck.delayMs = delay;
  }
  assert.deepEqual(recordsOf(state), [], 'the files are still in the library: nothing to tell yet');
  // Later the engine says the title is gone: the folder goes to the Trash, and the list is told.
  const gone = { get: async (p: string) => { if (p === '/movie') return []; throw new HttpError(404, 'NotFound', '/api/v3/movie/7'); } };
  const n = await finishCleanup({ engines: () => ({ radarr: gone, sonarr: gone }) } as never, settings, state, () => false, Date.now() + 5 * MIN);
  assert.equal(n, 1);
  assert.deepEqual(recordsOf(state), [['movie', ['tmdb://4702']]]);
  assert.deepEqual(scans, [{ kind: 'movie', folder: path.join(main, 'Movies', 'X (2001)') }]);
});

test('the same clean-up sent twice at once tells Recently watched once, and asks Plex for one scan', async () => {
  const { applyCleanup, recheck } = await import('../src/organize/cleanup.ts');
  recheck.delayMs = 1;
  const { main, settings } = await twoDisks();
  const scans = await told();
  const state = memState();
  let present = true;
  const radarr = {
    get: async () => {
      await new Promise((r) => setTimeout(r, 5));
      if (!present) throw new HttpError(404, 'NotFound', '/api/v3/movie/7');
      return { id: 7, title: 'X', year: 2001, tmdbId: 4703, path: '/data/Movies/X (2001)' };
    },
    delete: async () => {
      await new Promise((r) => setTimeout(r, 20));
      present = false;
    },
  };
  const stack = { engines: () => ({ radarr, sonarr: radarr }) } as never;
  const both = await Promise.all([
    applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }], () => false, state),
    applyCleanup(stack, settings, [{ kind: 'movie', id: 7 }], () => false, state),
  ]);
  assert.deepEqual(both.map((x) => x.results), [[{ kind: 'movie', id: 7, ok: true }], [{ kind: 'movie', id: 7, ok: true }]]);
  // The second finds the folder already gone: the first has told the list and asked the scan, once.
  assert.deepEqual(recordsOf(state), [['movie', ['tmdb://4703']]]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(scans, [{ kind: 'movie', folder: path.join(main, 'Movies', 'X (2001)') }]);
});

test('a folder whose name is already taken in the Trash, more than once, still goes there under a free name and never over another (2 December 2026: the name came from the clock alone)', async () => {
  const { moveToTrash } = await import('../src/organize/cleanup.ts');
  const { main } = await twoDisks();
  const trash = path.join(process.env.HOME!, '.Trash');
  fs.rmSync(trash, { recursive: true, force: true });
  fs.mkdirSync(trash, { recursive: true });
  // The clock gives the same millisecond twice: the name "<ms>-X (2001)" is taken by the one before.
  const ms = 1_796_000_000_000;
  for (const taken of ['X (2001)', `${ms}-X (2001)`]) {
    fs.mkdirSync(path.join(trash, taken));
    fs.writeFileSync(path.join(trash, taken, 'kept.mkv'), 'another');
  }
  const realNow = Date.now;
  Date.now = () => ms;
  try {
    moveToTrash(path.join(main, 'Movies', 'X (2001)'));
  } finally {
    Date.now = realNow;
  }
  assert.equal(fs.existsSync(path.join(main, 'Movies', 'X (2001)')), false, 'the folder left the library');
  for (const taken of ['X (2001)', `${ms}-X (2001)`]) assert.equal(fs.readFileSync(path.join(trash, taken, 'kept.mkv'), 'utf8'), 'another', 'what was in the Trash stays as it was');
  const ours = fs.readdirSync(trash).filter((n) => n.includes('X (2001)') && n !== 'X (2001)' && n !== `${ms}-X (2001)`);
  assert.equal(ours.length, 1);
  assert.equal(fs.readFileSync(path.join(trash, ours[0], 'x.mkv'), 'utf8'), 'data');
});

test('a file moved where its name is taken gets the next free name before its extension, and the file that was there stays (2 December 2026: it was renamed over)', async () => {
  const { freeName } = await import('../src/organize/freename.ts');
  const dir = fs.mkdtempSync(path.join(tmp, 'free-'));
  for (const n of ['x.mkv', 'x 2.mkv']) fs.writeFileSync(path.join(dir, n), n);
  assert.equal(freeName(dir, 'x.mkv', true), path.join(dir, 'x 3.mkv'));
  assert.equal(freeName(dir, 'y.mkv', true), path.join(dir, 'y.mkv'));
  fs.mkdirSync(path.join(dir, 'Z (2001)'));
  assert.equal(freeName(dir, 'Z (2001)', false), path.join(dir, 'Z (2001) 2'), 'a folder has no extension: "(2001)" is part of its name');
});
