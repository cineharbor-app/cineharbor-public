import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

// "Remove from library, move its files to Organize" (a wrong match): the title must not leave the library
// unless its files really went to the Organize folder. Otherwise they stay in the library folder, followed
// by nothing, and Plex keeps showing them under the wrong name.

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-libraryremove-'));
process.env.CINEHARBOR_DATA_DIR = data;
const Fastify = (await import('fastify')).default;
const { libraryRoutes } = await import('../src/routes/library.ts');
const { HttpError } = await import('../src/engines/http.ts');
// The waits between "did the engine let go after all?" questions are seconds long in the app.
(await import('../src/organize/cleanup.ts')).recheck.delayMs = 1;

/** `engine`: replaces parts of the fake Radarr. `organizeRoot`: where "Organize media" works (the default: next to the library). */
async function setup(movie: Record<string, unknown>, engine: { get?: (p: string) => Promise<unknown>; delete?: (p: string) => Promise<void> } = {}, organizeRoot?: string, state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void } = memState()) {
  // Its own folder for every test: the Organize folder is made next to the library.
  const root = path.join(fs.mkdtempSync(path.join(data, 'lib-')), 'CineHarbor');
  fs.mkdirSync(root);
  const deleted: string[] = [];
  const radarr = {
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: [] };
      if (p === '/movie/5') return { path: '/data/movies/Wrong Match (2020)', title: 'Wrong Match', tmdbId: 77, ...movie };
      if (p === '/series/5') return { path: '/data/tv/Tin Harbour', title: 'Tin Harbour', tvdbId: 88, tmdbId: 99, imdbId: 'tt0000088', statistics: { episodeFileCount: 0 }, ...movie };
      // The whole library, as Recently watched reads it: the title until the engine let go of it.
      if (p === '/movie') return deleted.length ? [] : [{ id: 5, tmdbId: 77, imdbId: 'tt0000077' }];
      if (p === '/series') return [];
      throw new Error(`unexpected ${p}`);
    },
    delete: async (p: string) => void deleted.push(p),
    ...engine,
  };
  const db = { prepare: (sql: string) => ({ get: () => (organizeRoot && sql.includes('organize.roots') ? { value: JSON.stringify([organizeRoot]) } : undefined), run: () => ({}) }) };
  const stack = { engines: () => ({ radarr, sonarr: radarr, qbit: {} }), status: async () => ({ phase: 'ready' }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: db as never, priority: { request() {} } as never, settings: { get: () => ({ libraryRoot: root }) } as never, state: state as never });
  const remove = (files: 'unsorted' | 'delete' | 'keep' = 'unsorted', kind: 'movie' | 'tv' = 'movie') => app.inject({ method: 'POST', url: '/api/library/remove', payload: { kind, id: 5, files } });
  return { app, root, deleted, remove, state, engines: stack.engines() };
}

/** A stored-state fake (key -> value), like StateStore. */
function memState() {
  const m = new Map<string, unknown>();
  return { get: <T,>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}

/** The movie's folder in the library, with one file in it. */
function withFile(root: string) {
  const folder = path.join(root, 'movies', 'Wrong Match (2020)');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'Wrong.Match.2020.mkv'), 'x');
  return folder;
}

test('a title with files whose folder is not found is not removed as if its files were moved to Organize', async () => {
  const { app, deleted, remove } = await setup({ hasFile: true }); // its disk is away: no folder where Core looks
  const res = await remove();
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'folder_not_found');
  assert.deepEqual(deleted, []);
});

test('a title with files whose folder is there but empty is not removed either', async () => {
  const { app, root, deleted, remove } = await setup({ hasFile: true });
  fs.mkdirSync(path.join(root, 'movies', 'Wrong Match (2020)'), { recursive: true });
  const res = await remove();
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(deleted, []);
});

test('a title with no files is removed as before, with nothing to move', async () => {
  const { app, deleted, remove } = await setup({ hasFile: false });
  const res = await remove();
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().moved, 0);
  assert.equal(deleted.length, 1);
});

test('a title whose files are found is moved to the Organize folder and then removed', async () => {
  const { app, root, deleted, remove } = await setup({ hasFile: true });
  const folder = path.join(root, 'movies', 'Wrong Match (2020)');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'Wrong.Match.2020.mkv'), 'x');
  const res = await remove();
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().moved, 1);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.readdirSync(path.join(path.dirname(root), 'unsorted')).length, 1);
  assert.equal(deleted.length, 1);
});

test('a title on another disk than the Organize folder is refused in plain words and stays in the library', async () => {
  const { app, root, deleted, remove } = await setup({ hasFile: true });
  const folder = withFile(root);
  const unsorted = path.join(path.dirname(root), 'unsorted');
  // The Organize folder is on another disk than the title: that is what the system says about the two folders.
  const realStat = fs.statSync;
  const stat = mock.method(fs, 'statSync', (p: fs.PathLike, ...rest: never[]) => {
    const st = (realStat as (p: fs.PathLike, ...r: never[]) => fs.Stats)(p, ...rest);
    return String(p) === unsorted ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 }) : st;
  });
  syncBuiltinESMExports();
  try {
    const res = await remove();
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'other_disk');
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
    await app.close();
  }
  assert.deepEqual(deleted, [], 'asked before the engine lets go: a title removed first would leave its folder behind');
  assert.equal(fs.existsSync(path.join(folder, 'Wrong.Match.2020.mkv')), true);
});

test('nothing is removed when the queue cannot be read: a download for the title may be running', async () => {
  for (const files of ['delete', 'keep', 'unsorted'] as const) {
    const { app, root, deleted, remove } = await setup(
      { hasFile: true },
      {
        get: async (p: string) => {
          if (p.startsWith('/queue')) throw new Error('The operation was aborted due to timeout'); // the engine is busy
          return { path: '/data/movies/Wrong Match (2020)', title: 'Wrong Match', tmdbId: 77, hasFile: true };
        },
      },
    );
    const folder = withFile(root);
    const res = await remove(files);
    await app.close();
    assert.equal(res.statusCode, 503, files);
    assert.equal(res.json().error, 'queue_unavailable', files);
    assert.deepEqual(deleted, [], `${files}: removed although nobody could say whether it is downloading`);
    assert.ok(fs.existsSync(path.join(folder, 'Wrong.Match.2020.mkv')), files);
  }
});

test('move to Organize: the engine lets go of the title first; when it does not, its files stay in the library', async () => {
  // With the files moved out first, a title the engine kept would show as missing, and a followed one
  // would be downloaded again.
  const cases: [string, () => Error, number, string][] = [
    ['no answer, and the engine still has the title', () => new Error('The operation was aborted due to timeout'), 503, 'delete_unconfirmed'],
    ['the engine refuses', () => new HttpError(500, 'database is locked', '/api/v3/movie/5'), 500, 'HTTP 500 /api/v3/movie/5: database is locked'],
  ];
  for (const [why, error, status, code] of cases) {
    let folderAtDelete = false;
    let folder = '';
    const { app, root, remove } = await setup(
      { hasFile: true },
      {
        delete: async () => {
          folderAtDelete = fs.existsSync(path.join(folder, 'Wrong.Match.2020.mkv'));
          throw error();
        },
      },
    );
    folder = withFile(root);
    const res = await remove();
    await app.close();
    assert.equal(res.statusCode, status, why);
    // (The app's own error handler answers the engine's words as `error`; this bare server as `message`.)
    assert.equal(res.json().message ?? res.json().error, code, why);
    assert.ok(folderAtDelete, `${why}: the files were moved before the engine was asked`);
    assert.ok(fs.existsSync(path.join(folder, 'Wrong.Match.2020.mkv')), `${why}: the engine still has the title, but its files were moved out of the library`);
    assert.equal(fs.existsSync(path.join(path.dirname(root), 'unsorted', path.basename(folder))), false, why);
  }
});

test('move to Organize: a delete the engine applied but answered too late is still followed by the move', async () => {
  let present = true;
  const { app, root, remove } = await setup(
    { hasFile: true },
    {
      get: async (p: string) => {
        if (p.startsWith('/queue')) return { records: [] };
        if (!present) throw new HttpError(404, 'NotFound', '/api/v3/movie/5');
        return { path: '/data/movies/Wrong Match (2020)', title: 'Wrong Match', tmdbId: 77, hasFile: true };
      },
      delete: async () => {
        present = false;
        throw new Error('The operation was aborted due to timeout');
      },
    },
  );
  const folder = withFile(root);
  const res = await remove();
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().moved, 1);
  assert.equal(fs.existsSync(folder), false, 'the title is gone from the engine: left in the library its folder would be followed by nothing');
});

test('move to Organize: the Organize folder is never made on a disk that is not connected, and nothing is removed', async () => {
  // A path under /Volumes that is no disk (true on any machine): what a disk that is away looks like.
  const away = `/Volumes/ch-test-not-there/${process.pid}-${Date.now()}`;
  const { app, root, deleted, remove } = await setup({ hasFile: true }, {}, `${away}/Old`);
  const folder = withFile(root);
  const res = await remove();
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'disk_missing');
  assert.equal(fs.existsSync(away), false, 'a folder was made in the place of the disk that is away');
  assert.deepEqual(deleted, []);
  assert.ok(fs.existsSync(path.join(folder, 'Wrong.Match.2020.mkv')));
});

test('the same title moved to Organize twice in a day gets a folder of its own each time', async () => {
  const { app, root, remove } = await setup({ hasFile: true });
  for (const n of [1, 2]) {
    withFile(root);
    const res = await remove();
    assert.equal(res.statusCode, 200, `time ${n}: ${res.body}`);
  }
  await app.close();
  assert.equal(fs.readdirSync(path.join(path.dirname(root), 'unsorted')).length, 2, 'the second move stumbled over the first one\'s folder');
});

// ---- What a removal tells afterwards: Recently watched, and Plex ----

const { forgetLibrary, recentlyWatched, setRemovalHooks } = await import('../src/plex/history.ts');
/** Plex's scans asked after a removal, by the hook the server gives (the owed-scans path). */
const scans: { kind: string; folder: string }[] = [];
const logged: string[] = [];
setRemovalHooks({ scan: async (kind, folder) => void scans.push({ kind, folder }), log: (m) => void logged.push(m) });
/** Plex as it is right after the removal: it still lists the film it has not scanned again. */
const plexStill = (key: string) => ({
  sections: async () => [],
  raw: async (p: string) => {
    if (p.startsWith('/status/sessions/history')) return { MediaContainer: { Metadata: [{ type: 'movie', ratingKey: key, title: 'Wrong Match', viewedAt: Math.floor(Date.now() / 1000) - 60 }] } };
    if (p === `/library/metadata/${key}?includeGuids=1`) return { MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://77' }, { id: 'imdb://tt0000077' }] }] } };
    if (p === `/library/metadata/${key}`) return { MediaContainer: { Metadata: [{}] } };
    return { MediaContainer: {} };
  },
});
const records = (state: { get: <T>(k: string) => T | null }) => state.get<{ kind: string; ids: string[] }[]>('watch.removed') ?? [];

test('the owner\'s case: a film watched a minute ago and removed with its files is gone from Recently watched at the next read', async () => {
  const { app, root, remove, state, engines } = await setup({ hasFile: true, imdbId: 'tt0000077' });
  withFile(root);
  const plex = plexStill('5501');
  forgetLibrary(); // the list's memory of the library, from the test before
  // Read once: the film is the first row, and Plex is remembered as having it.
  assert.deepEqual((await recentlyWatched(plex as never, engines as never, state as never)).map((x) => [x.title, x.href]), [['Wrong Match', '/movies/5']]);
  const res = await remove('delete');
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await recentlyWatched(plex as never, engines as never, state as never), [], 'the removed film is still the first row, with its "Continue on" buttons');
});

test('a removal with its files kept leaves the row, but it no longer links to the title\'s page', async () => {
  const { app, root, remove, state, engines } = await setup({ hasFile: true });
  withFile(root);
  const plex = plexStill('5502');
  forgetLibrary(); // the list's memory of the library, from the test before
  assert.deepEqual((await recentlyWatched(plex as never, engines as never, state as never)).map((x) => x.href), ['/movies/5']);
  scans.length = 0;
  const res = await remove('keep');
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.deepEqual((await recentlyWatched(plex as never, engines as never, state as never)).map((x) => [x.title, x.href]), [['Wrong Match', null]]);
  assert.deepEqual(records(state), [], 'files kept: Plex still plays them, the row stays');
  assert.deepEqual(scans, [], 'files kept: no scan');
});

test('a removal whose files went away writes down every id of the title and asks Plex to scan the folder they were in', async () => {
  const film = ['tmdb://77', 'imdb://tt0000077'];
  // Deleted with its files.
  {
    scans.length = 0;
    const { app, root, remove, state } = await setup({ hasFile: true, imdbId: 'tt0000077' });
    const folder = withFile(root);
    assert.equal((await remove('delete')).statusCode, 200);
    await app.close();
    assert.deepEqual(records(state).map((r) => [r.kind, r.ids]), [['movie', film]]);
    assert.deepEqual(scans, [{ kind: 'movie', folder }]);
  }
  // Moved to the Organize folder.
  {
    scans.length = 0;
    const { app, root, remove, state } = await setup({ hasFile: true, imdbId: 'tt0000077' });
    const folder = withFile(root);
    const res = await remove('unsorted');
    await app.close();
    assert.equal(res.json().moved, 1);
    assert.deepEqual(records(state).map((r) => [r.kind, r.ids]), [['movie', film]]);
    assert.deepEqual(scans, [{ kind: 'movie', folder }]);
  }
  // A title with no files: nothing moved, nothing for Plex to scan, the record all the same.
  {
    scans.length = 0;
    const { app, remove, state } = await setup({ hasFile: false, imdbId: 'tt0000077' });
    assert.equal((await remove('unsorted')).statusCode, 200);
    await app.close();
    assert.deepEqual(records(state).map((r) => [r.kind, r.ids]), [['movie', film]]);
    assert.deepEqual(scans, []);
  }
  // A show: its TVDB, TMDB and IMDb ids.
  {
    scans.length = 0;
    const { app, root, remove, state } = await setup({});
    const folder = path.join(root, 'tv', 'Tin Harbour');
    fs.mkdirSync(folder, { recursive: true });
    assert.equal((await remove('delete', 'tv')).statusCode, 200);
    await app.close();
    assert.deepEqual(records(state).map((r) => [r.kind, r.ids]), [['tv', ['tvdb://88', 'tmdb://99', 'imdb://tt0000088']]]);
    assert.deepEqual(scans, [{ kind: 'tv', folder }]);
  }
});

test('a removal that is refused or fails writes nothing down and asks Plex for nothing', async () => {
  scans.length = 0;
  const cases: [string, Parameters<typeof setup>[1], 'unsorted' | 'delete', boolean, string][] = [
    ['in_queue', { get: async (p: string) => (p.startsWith('/queue') ? { records: [{ movieId: 5 }] } : { path: '/data/movies/Wrong Match (2020)', title: 'Wrong Match', tmdbId: 77 }) }, 'delete', true, 'in_queue'],
    ['folder_not_found', {}, 'unsorted', false, 'folder_not_found'],
    [
      'delete_unconfirmed',
      {
        delete: async () => {
          throw new Error('The operation was aborted due to timeout');
        },
      },
      'delete',
      true,
      'delete_unconfirmed',
    ],
  ];
  for (const [why, engine, files, withFiles, code] of cases) {
    const { app, root, remove, state } = await setup({ hasFile: true }, engine);
    if (withFiles) withFile(root);
    const res = await remove(files);
    await app.close();
    assert.equal(res.json().error, code, why);
    assert.deepEqual(records(state), [], why);
  }
  // The engine let go, but the files could not be moved: they are still in the library, and Plex still plays them.
  const { app, root, remove, state } = await setup({ hasFile: true });
  withFile(root);
  const rename = mock.method(fs, 'renameSync', () => {
    throw new Error('EPERM: operation not permitted');
  });
  syncBuiltinESMExports();
  try {
    const res = await remove('unsorted');
    assert.equal(res.json().error, 'removed_not_moved');
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
    await app.close();
  }
  assert.deepEqual(records(state), []);
  assert.deepEqual(scans, []);
});

test('a state store that cannot be written does not fail the removal; the log says it in one line', async () => {
  logged.length = 0;
  const broken = {
    get: () => null,
    set: () => {
      throw new Error('SQLITE_FULL: database or disk is full');
    },
  };
  const { app, root, remove, deleted } = await setup({ hasFile: true }, {}, undefined, broken);
  withFile(root);
  const res = await remove('delete');
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(deleted.length, 1);
  assert.equal(logged.filter((l) => l.includes('could not be written down')).length, 1, logged.join('\n'));
});

test('a Plex that never answers the scan does not hold the removal\'s answer', async () => {
  setRemovalHooks({ scan: () => new Promise(() => {}) });
  try {
    const { app, root, remove } = await setup({ hasFile: true });
    withFile(root);
    const t0 = Date.now();
    const res = await remove('delete');
    await app.close();
    assert.equal(res.statusCode, 200);
    assert.ok(Date.now() - t0 < 1000, `the answer took ${Date.now() - t0} ms`);
  } finally {
    setRemovalHooks({ scan: async (kind, folder) => void scans.push({ kind, folder }) });
  }
});

test('moved to Organize, but the engine names no folder for the title: its files stay where they are, so nothing is written down and Plex is asked for nothing', async () => {
  scans.length = 0;
  const { app, root, remove, state } = await setup({ hasFile: true, path: undefined });
  const folder = withFile(root);
  const res = await remove('unsorted');
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.equal(fs.existsSync(path.join(folder, 'Wrong.Match.2020.mkv')), true, 'nothing was moved');
  assert.deepEqual(records(state), [], 'the files are still in the library and Plex still plays them: the row stays');
  assert.deepEqual(scans, []);
});
