import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// "Wrong match" from the suspicious-matches box, over a real database and real files, with engine fakes.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-suspicious-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR, { recursive: true });

const touch = (p: string, size = 10) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, Buffer.alloc(size)));

type Handler = (p: string, body?: unknown) => unknown;
const engine = (get: Handler, post: Handler = () => ({ id: 1 })) => {
  const calls = { post: [] as { p: string; b: unknown }[], del: [] as string[] };
  return {
    calls,
    get: async (p: string) => get(p),
    post: async (p: string, b: unknown) => (calls.post.push({ p, b }), post(p, b)),
    delete: async (p: string) => void calls.del.push(p),
  };
};

let n = 0;
/** A database with one done import row (Organize moved `size` bytes from <scan root>/<file>), and the library folder. */
async function rig(row: { kind: 'movie' | 'tv'; file: string; size: number; episode?: string; title?: string }) {
  const { openDb } = await import('../src/db.ts');
  const base = path.join(tmp, `rig${++n}`);
  fs.mkdirSync(base);
  const db = openDb(path.join(base, 'cineharbor.db'));
  const lib = path.join(base, 'Main', 'CineHarbor');
  const scanRoot = path.join(base, 'Main', 'Old');
  db.prepare(
    `INSERT INTO organize_items (kind, path, size, title, year, episode, tmdb_id, tvdb_id, action, reason, selected, status) VALUES (?, ?, ?, ?, 1995, ?, 5, 1, 'import', 'meets_rules', 1, 'done')`,
  ).run(row.kind, path.join(scanRoot, row.file), row.size, row.title ?? 'Heat', row.episode ?? null);
  db.prepare(`INSERT INTO state (key, value) VALUES ('organize.roots', ?)`).run(JSON.stringify([scanRoot]));
  const id = (db.prepare(`SELECT id FROM organize_items`).get() as { id: number }).id;
  return { db, lib, scanRoot, id };
}

test('wrong match leaves alone a library file that is not the one Organize imported, and keeps a followed movie', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'movie', file: '19-2/19-2.mkv', size: 1000 });
  // Since the import the owner fetched the real movie: Radarr follows it and maps a new 5000-byte file.
  const real = path.join(lib, 'Movies', 'Heat (1995)', 'Heat (1995) Bluray-2160p.mkv');
  touch(real, 5000);
  for (const monitored of [true, false]) {
    const radarr = engine((p) =>
      p === '/movie' ? [{ id: 9, tmdbId: 5, monitored, movieFile: { path: '/data/Movies/Heat (1995)/Heat (1995) Bluray-2160p.mkv', size: 5000 } }] : { records: [] },
    );
    const stack = { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never;
    await assert.rejects(wrongMatch(db as never, stack, lib, id, 'delete'), monitored ? /followed/ : /file_replaced/);
    assert.ok(fs.existsSync(real), 'the real copy of the movie was deleted');
    assert.deepEqual(radarr.calls.del, [], 'the movie was removed from Radarr');
  }
});

test('wrong match is refused while the movie is downloading, and when the queue cannot be read', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'movie', file: '19-2/19-2.mkv', size: 1000 });
  const file = path.join(lib, 'Movies', 'Heat (1995)', 'Heat (1995).mkv');
  touch(file, 1000);
  const movies = [{ id: 9, tmdbId: 5, monitored: false, movieFile: { path: '/data/Movies/Heat (1995)/Heat (1995).mkv', size: 1000 } }];
  for (const queue of [() => ({ records: [{ movieId: 9 }] }), () => { throw new Error('fetch failed'); }]) {
    const radarr = engine((p) => (p === '/movie' ? movies : queue()));
    const stack = { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never;
    await assert.rejects(wrongMatch(db as never, stack, lib, id, 'delete'));
    assert.ok(fs.existsSync(file));
    assert.deepEqual(radarr.calls.del, []);
  }
});

test('wrong match still deletes the imported file and removes the unfollowed movie it was filed under', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'movie', file: '19-2/19-2.mkv', size: 1000 });
  const imported = path.join(lib, 'Movies', 'Heat (1995)', 'Heat (1995).mkv');
  touch(imported, 1000);
  const radarr = engine((p) =>
    p === '/movie' ? [{ id: 9, tmdbId: 5, monitored: false, movieFile: { path: '/data/Movies/Heat (1995)/Heat (1995).mkv', size: 1000 } }] : { records: [] },
  );
  const stack = { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never;
  await wrongMatch(db as never, stack, lib, id, 'delete');
  assert.equal(fs.existsSync(imported), false);
  assert.deepEqual(radarr.calls.del, ['/movie/9?deleteFiles=false&addImportExclusion=false']);
});

test('the suspicious list leaves out a followed movie, and one whose imported file was replaced', async () => {
  const { findSuspicious } = await import('../src/organize/suspicious.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const { db } = await rig({ kind: 'movie', file: 'Space.Cowboys.2000/Space.Cowboys.2000.mkv', size: 1000 });
  const list = async (m: Record<string, unknown>) => {
    const radarr = engine((p) => (p === '/movie' ? [{ id: 9, tmdbId: 5, ...m }] : []));
    return findSuspicious(db as never, { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never, new StateStore(db as never));
  };
  assert.equal((await list({ monitored: false, movieFile: { size: 1000 } })).length, 1);
  assert.equal((await list({ monitored: true, movieFile: { size: 1000 } })).length, 0);
  assert.equal((await list({ monitored: false, movieFile: { size: 5000 } })).length, 0);
});

test('a second wrong match on the same episode row leaves the show and its right episodes in Sonarr', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'tv', file: 'x/19-2 s01e01.mkv', size: 100, episode: 'S01E01' });
  touch(path.join(lib, 'TV', 'Show', 'Season 01', 'Show - S01E01 - A.mkv'), 100);
  touch(path.join(lib, 'TV', 'Show', 'Season 01', 'Show - S01E02 - B.mkv'), 200);
  const f1 = { id: 21, path: '/data/TV/Show/Season 01/Show - S01E01 - A.mkv', relativePath: 'Season 01/Show - S01E01 - A.mkv', size: 100, seasonNumber: 1 };
  const f2 = { id: 22, path: '/data/TV/Show/Season 01/Show - S01E02 - B.mkv', relativePath: 'Season 01/Show - S01E02 - B.mkv', size: 200, seasonNumber: 1 };
  let rescanned = false;
  const sonarr = engine(
    (p) => (p === '/series' ? [{ id: 3, tvdbId: 1, monitored: false }] : p.startsWith('/episodefile') ? (rescanned ? [f2] : [f1, f2]) : []),
    (p) => ((p === '/command' && (rescanned = true)), { id: 1 }),
  );
  const stack = { engines: () => ({ radarr: engine(() => []), sonarr }) } as never;
  await wrongMatch(db as never, stack, lib, id, 'unsorted'); // E01 out, Sonarr rescans
  // The answer was lost, or the list is still open on another device: the same row again.
  await assert.rejects(wrongMatch(db as never, stack, lib, id, 'unsorted'), /already_done/);
  assert.deepEqual(sonarr.calls.del, [], 'the whole show (with its right episode) was removed from Sonarr');
});

test('a wrong match on the only episode of an unfollowed show still removes the show', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'tv', file: 'x/19-2 s01e01.mkv', size: 100, episode: 'S01E01' });
  const e01 = path.join(lib, 'TV', 'Show', 'Season 01', 'Show - S01E01 - A.mkv');
  touch(e01, 100);
  const f1 = { id: 21, path: '/data/TV/Show/Season 01/Show - S01E01 - A.mkv', relativePath: 'Season 01/Show - S01E01 - A.mkv', size: 100, seasonNumber: 1 };
  const sonarr = engine((p) => (p === '/series' ? [{ id: 3, tvdbId: 1, monitored: false }] : p.startsWith('/episodefile') ? [f1] : []));
  const stack = { engines: () => ({ radarr: engine(() => []), sonarr }) } as never;
  await wrongMatch(db as never, stack, lib, id, 'unsorted');
  assert.equal(fs.existsSync(e01), false);
  assert.deepEqual(sonarr.calls.del, ['/series/3?deleteFiles=false&addImportListExclusion=false']);
});

test('a match marked right stays hidden by its file, not by a row id that a later import can get again', async () => {
  const { findSuspicious, markOk } = await import('../src/organize/suspicious.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const { db, scanRoot, id } = await rig({ kind: 'movie', file: 'Space.Cowboys.2000/Space.Cowboys.2000.mkv', size: 1000 });
  const state = new StateStore(db as never);
  const radarr = engine((p) => (p === '/movie' ? [{ id: 9, tmdbId: 5, monitored: false, movieFile: { size: 1000 } }] : []));
  const stack = { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never;
  assert.equal((await findSuspicious(db as never, stack, state)).length, 1);
  markOk(db as never, state, id);
  assert.equal((await findSuspicious(db as never, stack, state)).length, 0);
  // The row goes (removed, then wiped by a new scan) and a new import gets the same id.
  db.prepare(`DELETE FROM organize_items WHERE id = ?`).run(id);
  db.prepare(
    `INSERT INTO organize_items (id, kind, path, size, title, year, tmdb_id, action, reason, selected, status) VALUES (?, 'movie', ?, 1000, 'Heat', 1995, 5, 'import', 'meets_rules', 1, 'done')`,
  ).run(id, path.join(scanRoot, 'Dancing.Queen.1987.mkv'));
  assert.deepEqual((await findSuspicious(db as never, stack, state)).map((s) => path.basename(s.path)), ['Dancing.Queen.1987.mkv']);
});

test('matches marked right by an older version (by row id) stay hidden while their row is the same', async () => {
  const { findSuspicious } = await import('../src/organize/suspicious.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const { db, id } = await rig({ kind: 'movie', file: 'Space.Cowboys.2000/Space.Cowboys.2000.mkv', size: 1000 });
  const state = new StateStore(db as never);
  state.set('organize.okMatches', [id]);
  const radarr = engine((p) => (p === '/movie' ? [{ id: 9, tmdbId: 5, monitored: false, movieFile: { size: 1000 } }] : []));
  assert.equal((await findSuspicious(db as never, { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never, state)).length, 0);
});

test('a wrong match is not moved out while the disk of the Organize folder is not connected: nothing changes', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'movie', file: '19-2/19-2.mkv', size: 1000 });
  // The Organize folder is on a disk that is away (under /Volumes, and no disk); the title is on one that is here.
  const away = `/Volumes/ch-test-not-there/${process.pid}-${Date.now()}`;
  db.prepare(`UPDATE state SET value = ? WHERE key = 'organize.roots'`).run(JSON.stringify([`${away}/Old`]));
  const file = path.join(lib, 'Movies', 'Heat (1995)', 'Heat (1995).mkv');
  touch(file, 1000);
  const radarr = engine((p) => (p === '/movie' ? [{ id: 9, tmdbId: 5, monitored: false, movieFile: { path: '/data/Movies/Heat (1995)/Heat (1995).mkv', size: 1000 } }] : { records: [] }));
  const stack = { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never;
  await assert.rejects(wrongMatch(db as never, stack, lib, id, 'unsorted'), /disk_missing/);
  assert.equal(fs.existsSync(away), false, 'a folder was made in the place of the disk that is away');
  assert.ok(fs.existsSync(file), 'the file stays in the library');
  assert.deepEqual(radarr.calls.del, [], 'the movie stays in Radarr');
  assert.equal((db.prepare(`SELECT status FROM organize_items WHERE id = ?`).get(id) as { status: string }).status, 'done');
});

/** A show whose S01E03 was imported by Organize (1000 bytes) and has since been replaced by the real episode. */
async function replacedEpisode() {
  const { db, lib, id } = await rig({ kind: 'tv', file: 'random.clip.s01e03.mkv', size: 1000, episode: 'S01E03' });
  const real = path.join(lib, 'TV', 'Heat', 'Season 01', 'Heat - S01E03 - Real WEBDL-1080p.mkv');
  const sub = path.join(lib, 'TV', 'Heat', 'Season 01', 'Heat - S01E03 - Real WEBDL-1080p.he.srt');
  touch(real, 5000);
  touch(sub, 50);
  touch(path.join(lib, 'TV', 'Heat', 'Season 01', 'Heat - S01E01.mkv'), 4000);
  const sonarr = engine((p) =>
    p === '/series'
      ? [{ id: 3, tvdbId: 1, monitored: true }]
      : p.startsWith('/episodefile')
        ? [
            { id: 1, path: '/data/TV/Heat/Season 01/Heat - S01E01.mkv', size: 4000, seasonNumber: 1, relativePath: 'Season 01/Heat - S01E01.mkv' },
            { id: 2, path: '/data/TV/Heat/Season 01/Heat - S01E03 - Real WEBDL-1080p.mkv', size: 5000, seasonNumber: 1, relativePath: 'Season 01/Heat - S01E03 - Real WEBDL-1080p.mkv' },
          ]
        : [],
  );
  const stack = { engines: () => ({ radarr: engine(() => []), sonarr }) } as never;
  return { db, lib, id, real, sub, sonarr, stack };
}

test('wrong match on an episode never touches the real episode Sonarr got since: neither deleted nor moved out', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  for (const action of ['delete', 'unsorted'] as const) {
    const r = await replacedEpisode();
    // No file has the size Organize imported: the episode's file now is another one.
    await assert.rejects(wrongMatch(r.db as never, r.stack, r.lib, r.id, action), /file_replaced/, action);
    assert.ok(fs.existsSync(r.real), `${action}: the real S01E03 left the library`);
    assert.ok(fs.existsSync(r.sub), `${action}: the real episode's subtitle is gone`);
    assert.deepEqual(r.sonarr.calls.del, [], action);
    assert.equal((r.db.prepare(`SELECT status FROM organize_items WHERE id = ?`).get(r.id) as { status: string }).status, 'done', action);
  }
});

test('wrong match on an episode still acts on the file Organize imported (same size), whatever Sonarr renamed it to', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'tv', file: 'random.clip.s01e03.mkv', size: 1000, episode: 'S01E03' });
  const imported = path.join(lib, 'TV', 'Heat', 'Season 01', 'Heat - S01E03 - Renamed.mkv');
  touch(imported, 1000);
  touch(path.join(lib, 'TV', 'Heat', 'Season 01', 'Heat - S01E01.mkv'), 4000);
  const sonarr = engine((p) =>
    p === '/series'
      ? [{ id: 3, tvdbId: 1, monitored: false }]
      : p.startsWith('/episodefile')
        ? [
            { id: 1, path: '/data/TV/Heat/Season 01/Heat - S01E01.mkv', size: 4000, seasonNumber: 1, relativePath: 'Season 01/Heat - S01E01.mkv' },
            { id: 2, path: '/data/TV/Heat/Season 01/Heat - S01E03 - Renamed.mkv', size: 1000, seasonNumber: 1, relativePath: 'Season 01/Heat - S01E03 - Renamed.mkv' },
          ]
        : [],
  );
  const r = await wrongMatch(db as never, { engines: () => ({ radarr: engine(() => []), sonarr }) } as never, lib, id, 'delete');
  assert.match(r.moved ?? '', /deleted/);
  assert.equal(fs.existsSync(imported), false);
  assert.ok(fs.existsSync(path.join(lib, 'TV', 'Heat', 'Season 01', 'Heat - S01E01.mkv')), 'the show\'s other episode stays');
});

// ---- A wrong match taken out of the library: Recently watched and Plex are told ----

/** A stored-state fake, and Plex's scans asked through the hook the server gives. */
async function told() {
  const { setRemovalHooks } = await import('../src/plex/history.ts');
  const scans: { kind: string; folder: string }[] = [];
  setRemovalHooks({ scan: async (kind, folder) => void scans.push({ kind, folder }) });
  const m = new Map<string, unknown>();
  const state = { get: <T,>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
  const records = () => (state.get<{ kind: string; ids: string[] }[]>('watch.removed') ?? []).map((r) => [r.kind, r.ids]);
  return { scans, state, records };
}

test('a wrong match whose movie leaves the library leaves Recently watched, and Plex is asked to scan the folder the file was in', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const { db, lib, id } = await rig({ kind: 'movie', file: 'x/Pale.Orchard.mkv', size: 1000, title: 'Pale Orchard' });
  const imported = path.join(lib, 'Movies', 'Pale Orchard (1995)', 'Pale Orchard (1995).mkv');
  touch(imported, 1000);
  const radarr = engine((p) =>
    p === '/movie' ? [{ id: 9, tmdbId: 5, imdbId: 'tt0000005', monitored: false, movieFile: { path: '/data/Movies/Pale Orchard (1995)/Pale Orchard (1995).mkv', size: 1000 } }] : { records: [] },
  );
  const { scans, state, records } = await told();
  await wrongMatch(db as never, { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never, lib, id, 'unsorted', state as never);
  assert.deepEqual(records(), [['movie', ['tmdb://5', 'imdb://tt0000005']]]);
  assert.deepEqual(scans, [{ kind: 'movie', folder: path.dirname(imported) }]);
});

test('a wrong match on the only episode of a show leaves Recently watched by the show\'s ids; one episode of a show that stays only asks the scan', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  const f1 = { id: 21, path: '/data/TV/Reed Hollow/Season 01/Reed Hollow - S01E01 - A.mkv', relativePath: 'Season 01/Reed Hollow - S01E01 - A.mkv', size: 100, seasonNumber: 1 };
  const f2 = { id: 22, path: '/data/TV/Reed Hollow/Season 01/Reed Hollow - S01E02 - B.mkv', relativePath: 'Season 01/Reed Hollow - S01E02 - B.mkv', size: 200, seasonNumber: 1 };
  for (const others of [[], [f2]]) {
    const { db, lib, id } = await rig({ kind: 'tv', file: 'x/reed s01e01.mkv', size: 100, episode: 'S01E01', title: 'Reed Hollow' });
    const season = path.join(lib, 'TV', 'Reed Hollow', 'Season 01');
    touch(path.join(season, 'Reed Hollow - S01E01 - A.mkv'), 100);
    const sonarr = engine((p) => (p === '/series' ? [{ id: 3, tvdbId: 1, tmdbId: 61, imdbId: 'tt0000061', monitored: false }] : p.startsWith('/episodefile') ? [f1, ...others] : []));
    const { scans, state, records } = await told();
    await wrongMatch(db as never, { engines: () => ({ radarr: engine(() => []), sonarr }) } as never, lib, id, 'unsorted', state as never);
    if (!others.length) assert.deepEqual(records(), [['tv', ['tvdb://1', 'tmdb://61', 'imdb://tt0000061']]], 'the show left the library');
    // The show stays in the library: a record would take every episode of it out of the list.
    else assert.deepEqual(records(), [], 'the show is still in the library');
    assert.deepEqual(scans, [{ kind: 'tv', folder: season }]);
  }
});

// ---- X8: a wrong match is not taken from under a TV that plays it ----

type Seen = { player: string; name: string; ratingKey: string; page: { kind: 'movie' | 'tv'; id: number; season?: number; episode?: number } | null };
/** What plays, as the removal reads it (`playingTitles`): `null` is "could not tell". */
const playingNow = (now: () => Seen[] | null) => ({ now: async () => now(), stop: async () => {} });

/** A movie (Radarr id 9) whose file Organize imported, still in the library folder. */
async function importedMovie() {
  const { db, lib, id } = await rig({ kind: 'movie', file: 'x/Tin.Kite.mkv', size: 1000, title: 'Tin Kite' });
  const imported = path.join(lib, 'Movies', 'Tin Kite (1995)', 'Tin Kite (1995).mkv');
  touch(imported, 1000);
  const radarr = engine((p) => (p === '/movie' ? [{ id: 9, tmdbId: 5, monitored: false, movieFile: { path: '/data/Movies/Tin Kite (1995)/Tin Kite (1995).mkv', size: 1000 } }] : { records: [] }));
  const stack = { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never;
  const status = () => (db.prepare(`SELECT status FROM organize_items WHERE id = ?`).get(id) as { status: string }).status;
  return { db, lib, id, imported, radarr, stack, status };
}

test("a wrong match is refused while its movie plays on a TV, with the TV's name, and nothing changes: neither deleted nor moved out", async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  for (const action of ['delete', 'unsorted'] as const) {
    const m = await importedMovie();
    const playing = playingNow(() => [{ player: 'P-DEN', name: 'Den TV', ratingKey: '8801', page: { kind: 'movie', id: 9 } }]);
    await assert.rejects(wrongMatch(m.db as never, m.stack, m.lib, m.id, action, undefined, playing), (err: Error & { tv?: string; player?: string }) => err.message === 'playing' && err.tv === 'Den TV' && err.player === 'P-DEN');
    assert.ok(fs.existsSync(m.imported), `${action}: the file was taken from under the TV`);
    assert.deepEqual(m.radarr.calls.del, [], action);
    assert.equal(m.status(), 'done', action);
  }
});

test('a wrong match on an episode is refused while an episode of its show plays, and nothing changes', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  for (const action of ['delete', 'unsorted'] as const) {
    const { db, lib, id } = await rig({ kind: 'tv', file: 'x/reed s01e01.mkv', size: 100, episode: 'S01E01', title: 'Reed Hollow' });
    const file = path.join(lib, 'TV', 'Reed Hollow', 'Season 01', 'Reed Hollow - S01E01 - A.mkv');
    touch(file, 100);
    const f1 = { id: 21, path: '/data/TV/Reed Hollow/Season 01/Reed Hollow - S01E01 - A.mkv', relativePath: 'Season 01/Reed Hollow - S01E01 - A.mkv', size: 100, seasonNumber: 1 };
    const sonarr = engine((p) => (p === '/series' ? [{ id: 3, tvdbId: 1, monitored: false }] : p.startsWith('/episodefile') ? [f1] : []));
    const playing = playingNow(() => [{ player: 'P-STUDY', name: 'Study TV', ratingKey: '8811', page: { kind: 'tv', id: 3, season: 1, episode: 1 } }]);
    await assert.rejects(wrongMatch(db as never, { engines: () => ({ radarr: engine(() => []), sonarr }) } as never, lib, id, action, undefined, playing), /playing/);
    assert.ok(fs.existsSync(file), action);
    assert.deepEqual(sonarr.calls.del, [], action);
    assert.deepEqual(sonarr.calls.post, [], action);
  }
});

test('a wrong match goes on as today when what plays cannot be told, or when another title plays', async () => {
  const { wrongMatch } = await import('../src/organize/suspicious.ts');
  for (const now of [() => null, () => [{ player: 'P-DEN', name: 'Den TV', ratingKey: '8802', page: { kind: 'movie' as const, id: 10 } }], () => [{ player: 'P-DEN', name: 'Den TV', ratingKey: '8803', page: { kind: 'tv' as const, id: 9 } }]]) {
    const m = await importedMovie();
    await wrongMatch(m.db as never, m.stack, m.lib, m.id, 'delete', undefined, playingNow(now));
    assert.equal(fs.existsSync(m.imported), false);
    assert.deepEqual(m.radarr.calls.del, ['/movie/9?deleteFiles=false&addImportExclusion=false']);
  }
});

test("the Suspicious matches card's wrong match refused because it plays answers 409 playing with the TV's name and its player", async () => {
  const Fastify = (await import('fastify')).default;
  const { organizeRoutes } = await import('../src/routes/organize.ts');
  const app = Fastify();
  await app.register(organizeRoutes, { organizer: {} as never, wrong: async () => { throw Object.assign(new Error('playing'), { tv: 'Den TV', player: 'P-DEN' }); } });
  const res = await app.inject({ method: 'POST', url: '/api/organize/suspicious/wrong', payload: { id: 1, action: 'delete' } });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'playing', tv: 'Den TV', player: 'P-DEN' });
});
