import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Organize over a real database and real folders, with hand-written Radarr/Sonarr fakes.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-organizer-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR, { recursive: true });
// Off a /Volumes disk the Trash is the home folder's: keep it in the temp folder too.
process.env.HOME = tmp;

const touch = (p: string, size = 10) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, Buffer.alloc(size)));

type Handler = (p: string, body?: unknown) => unknown;
/** An engine that answers GETs with `get`, POSTs with `post`, and records every call. */
const engine = (get: Handler, post: Handler = () => ({ id: 1 })) => {
  const calls = { get: [] as string[], post: [] as { p: string; b: unknown }[], del: [] as string[] };
  return {
    calls,
    status: async () => ({}),
    get: async (p: string) => (calls.get.push(p), p.startsWith('/command/') ? { status: 'completed' } : get(p)),
    post: async (p: string, b: unknown) => (calls.post.push({ p, b }), post(p, b)),
    delete: async (p: string) => void calls.del.push(p),
  };
};
const profiles: Handler = (p) => (p === '/qualityprofile' ? [{ id: 1, name: 'CineHarbor' }] : []);

let n = 0;
/** A fresh database, a main library folder on disk, and an Organizer over the given engines. */
async function rig(radarrGet: Handler = profiles, sonarrGet: Handler = profiles, opts: { radarrPost?: Handler; sonarrPost?: Handler } = {}) {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { Organizer } = await import('../src/organize/organizer.ts');
  const base = path.join(tmp, `rig${++n}`);
  fs.mkdirSync(base);
  const db = openDb(path.join(base, 'cineharbor.db'));
  const settings = new SettingsStore(db);
  const lib = path.join(base, 'Main', 'CineHarbor');
  fs.mkdirSync(lib, { recursive: true });
  settings.update({ libraryRoot: lib } as never);
  const radarr = engine(radarrGet, opts.radarrPost);
  const sonarr = engine(sonarrGet, opts.sonarrPost);
  const stack = { engines: () => ({ radarr, sonarr }), status: async () => ({ phase: 'ready' }), holds: () => [] } as never;
  return { base, db, settings, lib, radarr, sonarr, stack, org: new Organizer(db, settings, stack) };
}

test('a scan never lists the library files of an extra library disk, so it cannot tick them for the Trash', async () => {
  // Radarr's search knows the movie (its library id). Its file fields are never read: only the library's own record
  // (/movie/7) would say, and this fake answers that with nothing, so the file outside ends "not identified". What
  // is checked here is only which paths the scan lists.
  const radarrGet: Handler = (p) => {
    if (p.startsWith('/parse')) return { parsedMovieInfo: { movieTitles: ['Heat'], year: 1995, quality: { quality: { name: 'Bluray-1080p' } } } };
    if (p.startsWith('/movie/lookup')) return [{ id: 7, title: 'Heat', year: 1995, tmdbId: 949, hasFile: true, movieFile: { quality: { quality: { name: 'Bluray-1080p' } } } }];
    return profiles(p);
  };
  const { base, org, settings } = await rig(radarrGet);
  const disk = path.join(base, 'Extra SSD');
  const extraRoot = path.join(disk, 'CineHarbor');
  settings.update({ libraryDisks: [{ slug: 'extra-ssd', name: 'Extra SSD', root: extraRoot }] } as never);
  const libFile = path.join(extraRoot, 'Movies', 'Heat (1995)', 'Heat (1995) Bluray-1080p.mkv');
  const other = path.join(disk, 'Old stuff', 'Heat.1995.720p.mkv');
  touch(libFile);
  touch(other);

  // The folder browser does not offer the extra disk's library folder.
  assert.ok(!org.browse(disk).folders.some((f) => f.path === extraRoot));
  // Scanning the whole disk lists what is outside the library folder only.
  org.scan([disk]);
  await org.wait();
  assert.deepEqual(org.items().map((i) => i.path), [other]);
  // Scanning the library folder itself (or a folder in it) is refused before anything is changed.
  assert.throws(() => org.scan([path.join(extraRoot, 'Movies')]), /library_folder/);
  assert.throws(() => org.scan([extraRoot]), /library_folder/);
  assert.deepEqual(org.items().map((i) => i.path), [other]);
  assert.deepEqual(org.status().roots, [disk]);
});

test('a scan never walks into the disk a library copy is writing to', async () => {
  const { base, db, org } = await rig();
  const target = path.join(base, 'Library 2');
  touch(path.join(target, 'CineHarbor', 'Movies', 'Heat (1995)', 'Heat (1995).mkv'));
  db.prepare(`INSERT INTO state (key, value) VALUES ('migrate', ?)`).run(JSON.stringify({ phase: 'copying', source: path.join(base, 'Main'), target }));
  assert.throws(() => org.scan([target]), /library_folder/);
  org.scan([base]);
  await org.wait();
  assert.deepEqual(org.items().filter((i) => i.path.startsWith(`${target}/`)), []);
});

test('a library file ticked by a review made before the library folders were left out is never trashed', async () => {
  const { base, db, org, settings } = await rig();
  const extraRoot = path.join(base, 'Extra SSD', 'CineHarbor');
  settings.update({ libraryDisks: [{ slug: 'extra-ssd', name: 'Extra SSD', root: extraRoot }] } as never);
  const libFile = path.join(extraRoot, 'Movies', 'Heat (1995)', 'Heat (1995).mkv');
  touch(libFile);
  db.prepare(`INSERT INTO organize_items (kind, path, size, action, reason, selected) VALUES ('movie', ?, 10, 'delete', 'already_in_library', 1)`).run(libFile);
  org.apply();
  await org.wait();
  assert.ok(fs.existsSync(libFile));
  assert.equal(org.items()[0].status, 'error');
});

test('a review left open by a version before 0.9.233 loses the ticks it gave copies of films already in CineHarbor, once; a tick the owner makes afterwards stays', async () => {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { Organizer } = await import('../src/organize/organizer.ts');
  const base = path.join(tmp, `old-review-${++n}`);
  fs.mkdirSync(base);
  // The database as 0.9.232 left it: a film copy decided "already in CineHarbor" and ticked by that version, next
  // to rows whose ticks are right (junk, a duplicate, an import) and an episode copy the owner ticked himself.
  const db = openDb(path.join(base, 'cineharbor.db'));
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: path.join(base, 'Main', 'CineHarbor') } as never);
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, title, action, reason, selected) VALUES (?, ?, 10, ?, ?, ?, ?)`);
  add.run('movie', '/x/Heat.1995.1080p.mkv', 'Heat', 'delete', 'already_in_library', 1);
  add.run('movie', '/x/Heat.1995.720p.mkv', 'Heat', 'delete', 'duplicate_lower_quality', 1);
  add.run('movie', '/x/Ronin.1998.1080p.mkv', 'Ronin', 'import', 'meets_rules', 1);
  add.run('junk', '/x/RARBG.txt', null, 'delete', 'junk_file', 1);
  add.run('tv', '/x/Show.S01E01.mkv', 'Show', 'delete', 'already_in_library', 1);
  const ticked = (org: { items: () => { path: string; selected: boolean }[] }) => org.items().filter((i) => i.selected).map((i) => path.basename(i.path)).sort();
  const stack = { engines: () => ({}), status: async () => ({ phase: 'ready' }), holds: () => [] } as never;

  // Core starts with this version: the film copy's tick goes; every other tick stays.
  const first = new Organizer(db, settings, stack);
  assert.deepEqual(ticked(first), ['Heat.1995.720p.mkv', 'RARBG.txt', 'Ronin.1998.1080p.mkv', 'Show.S01E01.mkv']);
  assert.equal(first.status().phase, 'ready');

  // The owner looked at it and ticks it himself; the next restart (an update) leaves his tick.
  const id = first.items().find((i) => i.path === '/x/Heat.1995.1080p.mkv')!.id;
  first.select([id], true, first.status().gen);
  const second = new Organizer(db, settings, stack);
  assert.ok(second.items().find((i) => i.id === id)!.selected);
});

test('ticks and Apply sent from a page that still shows an earlier review never reach the files of the new one', async () => {
  const { base, org } = await rig();
  touch(path.join(base, 'X', 'Old.Film.1990.mkv'));
  touch(path.join(base, 'X', 'Other.Film.1991.mkv'));
  org.scan([path.join(base, 'X')]);
  await org.wait();
  // The laptop's page holds the review of X, then sleeps.
  const stale = { gen: org.status().gen, ids: org.items().map((i) => i.id) };
  // On the phone: "start over" and a scan of Y. SQLite gives Y's rows the ids X had.
  org.reset();
  touch(path.join(base, 'Y', 'Keep.Me.2001.mkv'));
  touch(path.join(base, 'Y', 'Keep.Me.Too.2002.mkv'));
  org.scan([path.join(base, 'Y')]);
  await org.wait();
  assert.notEqual(org.status().gen, stale.gen);
  // The laptop wakes and the owner taps "select all", then Apply.
  assert.throws(() => org.select(stale.ids, true, stale.gen), /changed/);
  assert.throws(() => org.apply(stale.gen), /changed/);
  assert.deepEqual(org.items().filter((i) => i.selected).map((i) => i.path), []);
  // A page with the current review is served as before.
  org.select(org.items().map((i) => i.id), true, org.status().gen);
  assert.equal(org.items().filter((i) => i.selected).length, 2);
});

test('Apply does only what the page asked about: ticks made on another device since are refused as changed', async () => {
  const { base, db, org } = await rig();
  const a = path.join(base, 'X', 'a.nfo');
  const b = path.join(base, 'X', 'b.nfo');
  touch(a);
  touch(b);
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, action, reason, selected) VALUES ('junk', ?, 10, 'delete', 'junk_file', ?)`);
  const idA = Number(add.run(a, 1).lastInsertRowid);
  const idB = Number(add.run(b, 0).lastInsertRowid);
  const gen = org.status().gen;
  // The phone's page counted A only; meanwhile the laptop ticked B too.
  org.select([idB], true, gen);
  assert.throws(() => org.apply(gen, [idA]), /changed/);
  await org.wait();
  assert.ok(fs.existsSync(a) && fs.existsSync(b), 'nothing went to the Trash');
  // Asked again with what is ticked now: both go.
  org.apply(gen, [idA, idB]);
  await org.wait();
  assert.deepEqual(org.items().map((i) => i.status), ['done', 'done']);
});

/** Two pending import rows (Alpha, Beta) in a scan folder of the rig, and a Radarr that knows both movies. */
function twoImports(r: Awaited<ReturnType<typeof rig>>) {
  const src = path.join(r.base, 'Main', 'Old');
  const a = path.join(src, 'Alpha.2000.1080p.mkv');
  const b = path.join(src, 'Beta.2001.1080p.mkv');
  touch(a);
  touch(b);
  const add = r.db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, ?, ?, ?, 'import', 'meets_rules', 1)`);
  add.run(a, 'Alpha', 2000, 1);
  add.run(b, 'Beta', 2001, 2);
  r.db.prepare(`INSERT INTO state (key, value) VALUES ('organize.roots', ?)`).run(JSON.stringify([src]));
  const movies: Handler = (p) =>
    p === '/movie?tmdbId=1' ? [{ id: 11, title: 'Alpha', path: '/data/Movies/Alpha (2000)' }]
    : p === '/movie?tmdbId=2' ? [{ id: 12, title: 'Beta', path: '/data/Movies/Beta (2001)' }]
    : profiles(p);
  return { a, b, movies, alphaIn: path.join(r.lib, 'Movies', 'Alpha (2000)', 'Alpha.2000.1080p.mkv') };
}
const rescans = (radarr: ReturnType<typeof engine>) => radarr.calls.post.filter((c) => (c.b as { name?: string }).name === 'RescanMovie').map((c) => (c.b as { movieId: number }).movieId);

test('a title moved in by an Apply that was cut off still gets its rescan and rename at the next Apply', async () => {
  const r = await rig();
  const { movies, alphaIn } = twoImports(r);
  const { Organizer } = await import('../src/organize/organizer.ts');
  // First life of Core: Alpha is moved in, then Core stops while Beta's engine call is under way.
  const r1 = engine((p) => (p === '/movie?tmdbId=2' ? new Promise(() => {}) : movies(p)));
  const org1 = new Organizer(r.db, r.settings, { engines: () => ({ radarr: r1, sonarr: engine(profiles) }), holds: () => [] } as never);
  org1.apply();
  for (let i = 0; i < 100 && !fs.existsSync(alphaIn); i++) await new Promise((res) => setTimeout(res, 10));
  assert.ok(fs.existsSync(alphaIn), 'precondition: Alpha moved in');
  // After the restart the owner presses Apply again for what is left.
  const r2 = engine(movies);
  const org2 = new Organizer(r.db, r.settings, { engines: () => ({ radarr: r2, sonarr: engine(profiles) }), holds: () => [] } as never);
  assert.equal(org2.status().phase, 'ready');
  org2.apply();
  await org2.wait();
  assert.deepEqual(rescans(r2).sort(), [11, 12]);
  assert.equal(r.db.prepare(`SELECT value FROM state WHERE key = 'organize.touched'`).get(), undefined);
});

test('an Apply stops between files when the engines are held, and keeps what it moved for the next one', async () => {
  const r = await rig();
  const { b, movies } = twoImports(r);
  const { Organizer } = await import('../src/organize/organizer.ts');
  let held: string[] = [];
  const radarr = engine((p) => {
    // A disk drops while Alpha is being imported: from now on the engines are held stopped.
    if (p === '/movie?tmdbId=1') held = ['disk_disconnected:extra-ssd'];
    return movies(p);
  });
  const org = new Organizer(r.db, r.settings, { engines: () => ({ radarr, sonarr: engine(profiles) }), holds: () => held } as never);
  org.apply();
  await org.wait();
  assert.deepEqual(org.items().map((i) => i.status), ['done', 'pending']);
  assert.ok(fs.existsSync(b), 'Beta was not touched');
  assert.equal(org.status().phase, 'ready');
  assert.equal(org.status().error, 'engines_held');
  assert.deepEqual(rescans(radarr), [], 'no rescan sent to held engines');
  // Once the disk is back, the next Apply moves Beta and finishes both.
  held = [];
  const radarr2 = engine(movies);
  const org2 = new Organizer(r.db, r.settings, { engines: () => ({ radarr: radarr2, sonarr: engine(profiles) }), holds: () => held } as never);
  org2.apply();
  await org2.wait();
  assert.deepEqual(rescans(radarr2).sort(), [11, 12]);
});

test('an Apply pressed while the engines are already held says so in plain words, and asks the engines nothing', async () => {
  const r = await rig();
  twoImports(r);
  const { Organizer } = await import('../src/organize/organizer.ts');
  let asked = 0;
  const silent = engine(() => {
    asked++;
    throw new Error('fetch failed');
  });
  const org = new Organizer(r.db, r.settings, { engines: () => ({ radarr: silent, sonarr: silent }), holds: () => ['stop_everything'] } as never);
  org.apply();
  await org.wait();
  assert.equal(org.status().error, 'engines_held', 'not "fetch failed"');
  assert.equal(org.status().phase, 'ready');
  assert.equal(asked, 0);
  assert.deepEqual(org.items().map((i) => i.status), ['pending', 'pending']);
});

test('a ticked file that is missing during Apply stays out of "done": once its disk is back, the next scan lists it again', async () => {
  const { base, db, org } = await rig();
  const scanRoot = path.join(base, 'Other', 'Old');
  const junk = path.join(scanRoot, 'Some.Film', 'info.nfo');
  touch(junk);
  org.scan([scanRoot]);
  await org.wait();
  assert.equal(org.items()[0].selected, true);
  fs.renameSync(scanRoot, `${scanRoot}-away`); // the disk drops off the bus
  org.apply();
  await org.wait();
  assert.deepEqual(org.items().map((i) => [i.status, i.error]), [['error', 'file_missing']]);
  fs.renameSync(`${scanRoot}-away`, scanRoot); // back under the same name
  org.scan([scanRoot]);
  await org.wait();
  assert.deepEqual(db.prepare(`SELECT status FROM organize_items WHERE path = ?`).all(junk).map((r) => (r as { status: string }).status), ['pending']);
});

test('Apply leaves a copy ticked for import where it is when the film has a file in the library by now, changes nothing in the engine, and handles the next row', async () => {
  const r = await rig();
  const { a, b, movies } = twoImports(r);
  // A review made before this version, or while Alpha was still downloading: Alpha has its file by now.
  const radarr = engine((p) =>
    p === '/movie?tmdbId=1' ? [{ id: 11, title: 'Alpha', hasFile: true, path: '/data/Movies/Alpha (2000)', movieFile: { id: 5, path: '/data/Movies/Alpha (2000)/Alpha (2000).mkv' } }] : movies(p),
  );
  // The library's file is on its disk.
  const alphaFolder = path.join(r.lib, 'Movies', 'Alpha (2000)');
  touch(path.join(alphaFolder, 'Alpha (2000).mkv'), 100);
  const { Organizer } = await import('../src/organize/organizer.ts');
  const org = new Organizer(r.db, r.settings, { engines: () => ({ radarr, sonarr: engine(profiles) }), holds: () => [] } as never);
  org.apply();
  await org.wait();
  const alpha = org.items().find((i) => i.path === a)!;
  assert.deepEqual([alpha.status, alpha.error], ['error', 'already_in_library']);
  assert.ok(fs.existsSync(a), 'the copy stayed where it was');
  assert.deepEqual(fs.readdirSync(alphaFolder), ['Alpha (2000).mkv'], "nothing went into the film's folder");
  assert.deepEqual(radarr.calls.post.filter((c) => c.p === '/movie'), []);
  assert.deepEqual(radarr.calls.del, []);
  assert.deepEqual(rescans(radarr), [12], 'only Beta, which received its file');
  assert.equal(org.items().find((i) => i.path === b)!.status, 'done');
  assert.ok(!fs.existsSync(b));
});

test('a film the engine has without a file (wanted, not downloaded yet) still takes the copy at Apply', async () => {
  const r = await rig();
  const { a, movies, alphaIn } = twoImports(r);
  const radarr = engine((p) => (p === '/movie?tmdbId=1' ? [{ id: 11, title: 'Alpha', hasFile: false, movieFileId: 0, path: '/data/Movies/Alpha (2000)' }] : movies(p)));
  const { Organizer } = await import('../src/organize/organizer.ts');
  const org = new Organizer(r.db, r.settings, { engines: () => ({ radarr, sonarr: engine(profiles) }), holds: () => [] } as never);
  org.apply();
  await org.wait();
  assert.equal(org.items().find((i) => i.path === a)!.status, 'done');
  assert.ok(fs.existsSync(alphaIn));
});

test('Apply leaves a copy of an episode ticked for import where it is when the library has that episode by now, reading the show once', async () => {
  const sonarrGet: Handler = (p) => {
    if (p === '/series') return [{ id: 3, title: 'Dark', tvdbId: 334824, path: '/data/TV/Dark' }];
    // The library got S01E01 since the review was made; S01E02 is still missing.
    if (p === '/episode?seriesId=3') return [{ seasonNumber: 1, episodeNumber: 1, hasFile: true, episodeFileId: 77 }, { seasonNumber: 1, episodeNumber: 2, hasFile: false, episodeFileId: 0 }, { seasonNumber: 1, episodeNumber: 3, hasFile: true, episodeFileId: 78 }];
    if (p === '/episodefile?seriesId=3') return [];
    return profiles(p);
  };
  const { base, db, lib, org, sonarr } = await rig(profiles, sonarrGet);
  const season = path.join(lib, 'TV', 'Dark', 'Season 01');
  touch(path.join(season, 'Dark - S01E01 - Secrets WEBDL-1080p.mkv'), 100);
  touch(path.join(season, 'Dark - S01E03 - Past and Present WEBDL-1080p.mkv'), 100);
  const src = path.join(base, 'Old disk', 'Dark');
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, episode, tvdb_id, action, reason, selected) VALUES ('tv', ?, 10, 'Dark', 2017, ?, 334824, 'import', 'meets_rules', 1)`);
  const files = ['Dark.S01E01.1080p.WEB.mkv', 'Dark.S01E02.1080p.WEB.mkv', 'Dark.S01E03.1080p.WEB.mkv'];
  files.forEach((f, i) => (touch(path.join(src, f)), add.run(path.join(src, f), `S01E0${i + 1}`)));
  org.apply();
  await org.wait();
  const row = (f: string) => org.items().find((i) => i.path.endsWith(f))!;
  assert.deepEqual([row(files[0]).status, row(files[0]).error], ['error', 'already_in_library']);
  assert.deepEqual([row(files[2]).status, row(files[2]).error], ['error', 'already_in_library']);
  assert.ok(fs.existsSync(path.join(src, files[0])) && fs.existsSync(path.join(src, files[2])), 'the copies stayed where they were');
  assert.equal(row(files[1]).status, 'done', 'the missing episode is moved in');
  assert.deepEqual(fs.readdirSync(season).sort(), ['Dark - S01E01 - Secrets WEBDL-1080p.mkv', 'Dark - S01E03 - Past and Present WEBDL-1080p.mkv', files[1]].sort());
  assert.equal(sonarr.calls.get.filter((p) => p === '/episode?seriesId=3').length, 1, 'the show is read once');
});

test('two copies of one film ticked for import in one Apply put one file into its folder; the other stays where it is', async () => {
  let added = false;
  const radarrGet: Handler = (p) => {
    // The record does not know of the first file yet: the rescan comes at the end of the Apply.
    if (p === '/movie?tmdbId=949') return added ? [{ id: 7, title: 'Heat', tmdbId: 949, hasFile: false, movieFileId: 0, path: '/data/Movies/Heat (1995)' }] : [];
    if (p.startsWith('/movie/lookup/tmdb')) return { title: 'Heat', year: 1995, tmdbId: 949 };
    return profiles(p);
  };
  const { base, db, lib, org } = await rig(radarrGet, profiles, { radarrPost: (p) => (p === '/movie' ? ((added = true), { id: 7, path: '/data/Movies/Heat (1995)' }) : { id: 1 }) });
  const src = path.join(base, 'Old');
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, 'Heat', 1995, 949, 'import', ?, 1)`);
  // A suggested copy, and one the owner ticked himself (a genre not downloaded on its own).
  const [best, other] = [path.join(src, 'Heat.1995.1080p.mkv'), path.join(src, 'Heat.1995.720p.mkv')];
  touch(best);
  touch(other);
  add.run(best, 'meets_rules');
  add.run(other, 'excluded_genre');
  org.apply();
  await org.wait();
  assert.deepEqual(fs.readdirSync(path.join(lib, 'Movies', 'Heat (1995)')), ['Heat.1995.1080p.mkv']);
  const row = org.items().find((i) => i.path === other)!;
  assert.deepEqual([row.status, row.error], ['error', 'already_in_library']);
  assert.ok(fs.existsSync(other));
});

test('two copies of one episode ticked for import in one Apply put one file into its season folder', async () => {
  const sonarrGet: Handler = (p) => {
    if (p === '/series') return [{ id: 3, title: 'Dark', tvdbId: 334824, path: '/data/TV/Dark' }];
    if (p === '/episode?seriesId=3') return [{ seasonNumber: 1, episodeNumber: 2, hasFile: false, episodeFileId: 0 }];
    return profiles(p);
  };
  const { base, db, lib, org } = await rig(profiles, sonarrGet);
  const src = path.join(base, 'Old disk', 'Dark');
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, episode, tvdb_id, action, reason, selected) VALUES ('tv', ?, 10, 'Dark', 2017, 'S01E02', 334824, 'import', 'meets_rules', 1)`);
  const copies = ['Dark.S01E02.1080p.WEB.mkv', 'Dark.S01E02.720p.HDTV.mkv'].map((f) => path.join(src, f));
  copies.forEach((c) => (touch(c), add.run(c)));
  org.apply();
  await org.wait();
  assert.equal(fs.readdirSync(path.join(lib, 'TV', 'Dark', 'Season 01')).length, 1);
  assert.deepEqual(org.items().map((i) => [i.status, i.error]).sort(), [['done', null], ['error', 'already_in_library']]);
});

test('a film that received a file in an Apply cut off by a restart takes no second one at the next Apply', async () => {
  const radarrGet: Handler = (p) => (p === '/movie?tmdbId=949' ? [{ id: 7, title: 'Heat', tmdbId: 949, hasFile: false, movieFileId: 0, path: '/data/Movies/Heat (1995)' }] : profiles(p));
  const { base, db, lib, org, radarr } = await rig(radarrGet);
  // The first Apply moved Heat.1995.1080p.mkv in and was cut before its rescan.
  touch(path.join(lib, 'Movies', 'Heat (1995)', 'Heat.1995.1080p.mkv'));
  db.prepare(`INSERT INTO state (key, value) VALUES ('organize.touched', ?)`).run(JSON.stringify({ movies: [7], series: [], dirs: [] }));
  const other = path.join(base, 'Old', 'Heat.1995.720p.mkv');
  touch(other);
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, 'Heat', 1995, 949, 'import', 'excluded_genre', 1)`).run(other);
  org.apply();
  await org.wait();
  assert.deepEqual([org.items()[0].status, org.items()[0].error], ['error', 'already_in_library']);
  assert.deepEqual(fs.readdirSync(path.join(lib, 'Movies', 'Heat (1995)')), ['Heat.1995.1080p.mkv']);
  assert.deepEqual(rescans(radarr), [7], 'the cut Apply is still finished');
});

test('an episode that received a file in an Apply cut off by a restart takes no second one at the next Apply', async () => {
  const sonarrGet: Handler = (p) => {
    if (p === '/series') return [{ id: 3, title: 'Dark', tvdbId: 334824, path: '/data/TV/Dark' }];
    // Sonarr does not know of the file the cut Apply moved in: its rescan never ran.
    if (p === '/episode?seriesId=3') return [{ seasonNumber: 1, episodeNumber: 2, hasFile: false, episodeFileId: 0 }];
    return profiles(p);
  };
  const { base, db, lib, org, sonarr } = await rig(profiles, sonarrGet);
  const season = path.join(lib, 'TV', 'Dark', 'Season 01');
  touch(path.join(season, 'Dark.S01E02.1080p.WEB.mkv'));
  db.prepare(`INSERT INTO state (key, value) VALUES ('organize.touched', ?)`).run(JSON.stringify({ movies: [], series: [3], dirs: [] }));
  const other = path.join(base, 'Old', 'Dark.S01E02.720p.HDTV.mkv');
  touch(other);
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, episode, tvdb_id, action, reason, selected) VALUES ('tv', ?, 10, 'Dark', 2017, 'S01E02', 334824, 'import', 'meets_rules', 1)`).run(other);
  org.apply();
  await org.wait();
  assert.deepEqual(fs.readdirSync(season), ['Dark.S01E02.1080p.WEB.mkv']);
  assert.deepEqual([org.items()[0].status, org.items()[0].error], ['error', 'already_in_library']);
  assert.ok(fs.existsSync(other), 'the copy stayed where it was');
  assert.ok(sonarr.calls.post.some((c) => (c.b as { name?: string }).name === 'RescanSeries'), 'the cut Apply is still finished');
});

test('an import whose source file is missing adds no empty title to Radarr', async () => {
  const radarrGet: Handler = (p) => (p.startsWith('/movie?tmdbId=') ? [] : p.startsWith('/movie/lookup/tmdb') ? { title: 'Heat', year: 1995, tmdbId: 949 } : profiles(p));
  const { base, db, org, radarr } = await rig(radarrGet, profiles, { radarrPost: (p) => (p === '/movie' ? { id: 5, path: '/data/Movies/Heat (1995)' } : { id: 1 }) });
  const file = path.join(base, 'Other', 'Old', 'Heat.1995.1080p.mkv');
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, 'Heat', 1995, 949, 'import', 'meets_rules', 1)`).run(file);
  org.apply(); // the file's disk is not connected
  await org.wait();
  assert.equal(org.items()[0].status, 'error');
  assert.deepEqual(radarr.calls.post.filter((c) => c.p === '/movie'), []);
});

test('an episode the library already has is not ticked for import, and Apply puts no second copy in its season folder', async () => {
  const name = 'Dark - S01E01 - Secrets WEBDL-1080p.mkv';
  const sonarrGet: Handler = (p) => {
    if (p.startsWith('/parse')) return { parsedEpisodeInfo: { seriesTitle: 'Dark', seasonNumber: 1, episodeNumbers: [1], quality: { quality: { name: 'WEBDL-1080p' } } } };
    // Sonarr has the show: its lookup answers with the library's show (with its id).
    if (p.startsWith('/series/lookup')) return [{ id: 3, title: 'Dark', year: 2017, tvdbId: 334824, imdbId: 'tt5753856', path: '/data/TV/Dark' }];
    if (p === '/series') return [{ id: 3, title: 'Dark', tvdbId: 334824, path: '/data/TV/Dark' }];
    if (p === '/episode?seriesId=3') return [{ seasonNumber: 1, episodeNumber: 1, hasFile: true, episodeFileId: 77 }];
    if (p === '/episodefile?seriesId=3') return [{ id: 77, seasonNumber: 1, path: `/data/TV/Dark/Season 01/${name}`, size: 100, quality: { quality: { name: 'WEBDL-1080p' } } }];
    return profiles(p);
  };
  const { base, db, lib, org, sonarr } = await rig(profiles, sonarrGet);
  db.prepare(`INSERT INTO imdb_ratings (tconst, rating, votes) VALUES ('tt5753856', 8.7, 400000)`).run();
  touch(path.join(lib, 'TV', 'Dark', 'Season 01', name), 100);
  const oldDisk = path.join(base, 'Old disk');
  touch(path.join(oldDisk, 'Shows', 'Dark', 'Season 01', name), 100);
  org.scan([oldDisk]);
  await org.wait();
  const row = org.items()[0];
  assert.deepEqual([row.action, row.reason, row.selected], ['delete', 'already_in_library', false]);
  assert.ok(!sonarr.calls.post.length, 'identifying changed nothing in Sonarr');
  org.apply();
  await org.wait();
  assert.deepEqual(fs.readdirSync(path.join(lib, 'TV', 'Dark', 'Season 01')), [name]);
});

// ---------- a film the library already has ----------
// Shaped like Radarr 6.4.4: the search (/movie/lookup) answers a library film with its id but without `hasFile`;
// only the library's own record (/movie/<id>) says whether it has a file, where it is and in what quality.
// /parse gives "Unknown" as the quality of a name without one (measured on Radarr 6.4.4: "Heat (1995)"); it also
// sends an edition and languages, which Organize does not read.

const heatLookup = { id: 7, title: 'Heat', year: 1995, tmdbId: 949, imdbId: 'tt0113277', genres: ['Crime'] };
const heatFolder = '/data/Movies/Heat (1995)';
const english = [{ id: 1, name: 'English' }];
/** The library's record of Heat: with its file (name and quality, as Radarr 6.4.4 sends it), or without one. */
const heatRecord = (file: string | null, quality = 'Bluray-1080p', where = heatFolder, more: Record<string, unknown> = {}) => ({
  id: 7, title: 'Heat', year: 1995, tmdbId: 949, imdbId: 'tt0113277', hasFile: !!file, path: where,
  ...(file ? { movieFileId: 70, movieFile: { id: 70, movieId: 7, path: `${where}/${file}`, relativePath: file, quality: { quality: { name: quality } }, edition: '', languages: english, ...more } } : { movieFileId: 0 }),
});
/** Qualities Radarr 6.4.4 on the rig read for names the rough rule below would read otherwise (measured by the second check). */
const MEASURED: Record<string, string> = {
  'Heat.1995.1080p.BluRay': 'BR-DISK', // the .iso of a full disc
  'Heat.1995.2160p.UHD.BluRay.BDMV-AAA': 'BR-DISK',
  'Heat.1995.1080i.HDTV.MPEG2-AAA': 'Raw-HD',
};
/** The quality Radarr reads from a name (the kinds these tests use). */
const qualityOf = (name: string) => {
  if (MEASURED[name]) return MEASURED[name];
  const res = ['2160p', '1080p', '720p', '576p'].find((r) => name.includes(r));
  if (res) return /remux/i.test(name) ? `Remux-${res}` : /\bweb/i.test(name) ? `WEBDL-${res}` : `Bluray-${res}`;
  return /dvdrip/i.test(name) ? 'DVD' : /\bcam\b/i.test(name) ? 'CAM' : 'Unknown';
};
/**
 * A Radarr that knows Heat (in the library, id 7) and Ronin (not in it); `record` answers /movie/7, `lookup` (when
 * given) the search. `/parse` reads the year, quality, edition and languages of the name as Radarr 6.4.4 does.
 */
const filmRadarr = (record: (p: string) => unknown, lookup?: (p: string) => unknown): Handler => (p) => {
  if (p.startsWith('/parse')) {
    const name = decodeURIComponent(p.split('title=')[1]);
    const year = name.match(/\b(19|20)\d{2}\b/)?.[0];
    const title = /ronin/i.test(name) ? 'Ronin' : 'Heat';
    const edition = /directors\.cut/i.test(name) ? 'Directors Cut' : '';
    const languages = /hebrew/i.test(name) ? [{ id: 23, name: 'Hebrew' }] : [{ id: 0, name: 'Unknown' }];
    return { parsedMovieInfo: { movieTitles: [title], year: year ? Number(year) : 0, edition, languages, quality: { quality: { name: qualityOf(name) } } } };
  }
  if (p.startsWith('/movie/lookup')) return lookup ? lookup(p) : /ronin/i.test(decodeURIComponent(p)) ? [{ title: 'Ronin', year: 1998, tmdbId: 8195, imdbId: 'tt0122690' }] : [heatLookup];
  if (p === '/movie/7') return record(p);
  // Apply looks the film up by its TMDB id.
  if (p === '/movie?tmdbId=949') return [record(p)];
  return profiles(p);
};
const libraryReads = (radarr: ReturnType<typeof engine>) => radarr.calls.get.filter((p) => /^\/movie\/\d+$/.test(p));

/** A rig whose Radarr has Heat; its library file is put on the main library disk when `libFile` is given. */
async function heatRig(record: (p: string) => unknown, libFile: string | null, lookup?: (p: string) => unknown) {
  const r = await rig(filmRadarr(record, lookup));
  r.db.prepare(`INSERT INTO imdb_ratings (tconst, rating, votes) VALUES ('tt0113277', 8.3, 700000), ('tt0122690', 7.2, 250000)`).run();
  const libFolder = path.join(r.lib, 'Movies', 'Heat (1995)');
  if (libFile) touch(path.join(libFolder, libFile), 100);
  const logs: string[] = [];
  r.org.log = (m: string) => void logs.push(m);
  return { ...r, libFolder, logs, root: path.join(r.base, 'Old') };
}
const rowOf = (org: { items(): { path: string; action: string; reason: string; selected: boolean; status: string; error: string | null; tmdbId: number | null }[] }, q: string) => org.items().find((i) => i.path.includes(q))!;
const suggestion = (i: { action: string; reason: string; selected: boolean }) => [i.action, i.reason, i.selected];
const offeredNotTicked = ['delete', 'already_in_library', false];

test("a copy of a film the library has in the same quality, named with its year, is offered for the Trash without a tick; ticked by the owner, Apply puts it in the Trash and the film's folder holds its one file", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), libFile);
  const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
  touch(copy);
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), offeredNotTicked);
  x.org.select([(rowOf(x.org, 'AAA') as unknown as { id: number }).id], true);
  x.org.apply();
  await x.org.wait();
  assert.equal(rowOf(x.org, 'AAA').status, 'done');
  assert.ok(!fs.existsSync(copy));
  assert.ok(fs.existsSync(path.join(tmp, '.Trash', path.basename(copy))), 'the copy is in the Trash');
  assert.deepEqual(fs.readdirSync(x.libFolder), [libFile]);
  assert.deepEqual(x.radarr.calls.post.filter((c) => c.p === '/movie'), [], 'nothing added to Radarr');
});

test("the library's record of a film that cannot be read (an error, or no answer in time) leaves its copy not identified and nothing ticked; trying again with the engine answering decides it", async () => {
  for (const failure of ['error', 'late'] as const) {
    let answering = false;
    const libFile = 'Heat (1995) Bluray-1080p.mkv';
    const x = await heatRig(() => {
      if (answering) return heatRecord(libFile);
      if (failure === 'late') return new Promise(() => {}); // Radarr busy: never answers
      throw Object.assign(new Error('HTTP 400 /movie/7: bad request'), { status: 400 });
    }, libFile);
    (x.org as unknown as { recordReadMs: number }).recordReadMs = 50;
    const copy = path.join(x.root, `Heat.1995.1080p.BluRay.x264-${failure}.mkv`);
    touch(copy);
    x.org.scan([x.root]);
    await x.org.wait();
    const row = rowOf(x.org, failure);
    assert.deepEqual(suggestion(row), ['keep', 'unidentified', false], failure);
    assert.match(row.error ?? '', failure === 'late' ? /timeout/ : /HTTP 400/);
    assert.deepEqual(x.sonarr.calls.get, [], 'not tried as an episode');
    answering = true;
    x.org.reidentify();
    await x.org.wait();
    assert.deepEqual(suggestion(rowOf(x.org, failure)), offeredNotTicked, failure);
  }
});

test('a film that left the library since the search (the engine says 404) is suggested as a new title', async () => {
  const { HttpError } = await import('../src/engines/http.ts');
  const x = await heatRig(() => {
    throw new HttpError(404, 'NotFound', '/movie/7');
  }, null);
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['import', 'meets_rules', true]);
});

test("a library record that answers another film is not taken for this film's: the copy is not identified", async () => {
  const x = await heatRig(() => ({ ...heatRecord('Ronin (1998).mkv'), id: 8, title: 'Ronin', tmdbId: 8195 }), null);
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['keep', 'unidentified', false]);
});

test("the library's record of a film is read once per film and run, and never for a film the library does not have", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), libFile);
  touch(path.join(x.root, 'Heat.1995.720p.BluRay.x264-AAA.mkv'));
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-BBB.mkv'));
  touch(path.join(x.root, 'Ronin.1998.1080p.BluRay.x264-CCC.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(libraryReads(x.radarr), ['/movie/7']);
  assert.deepEqual(suggestion(rowOf(x.org, 'CCC')), ['import', 'meets_rules', true]);
});

test("a copy of a film the library has in better quality (2160p) is offered for the Trash, not ticked; a copy better than the library's file is left, not ticked, and Apply moves nothing", async () => {
  {
    const libFile = 'Heat (1995) Bluray-2160p.mkv';
    const x = await heatRig(() => heatRecord(libFile, 'Bluray-2160p'), libFile);
    touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
    x.org.scan([x.root]);
    await x.org.wait();
    assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), offeredNotTicked);
  }
  {
    const libFile = 'Heat (1995) Bluray-720p.mkv';
    const x = await heatRig(() => heatRecord(libFile, 'Bluray-720p'), libFile);
    const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-BBB.mkv');
    touch(copy);
    x.org.scan([x.root]);
    await x.org.wait();
    assert.deepEqual(suggestion(rowOf(x.org, 'BBB')), ['keep', 'already_in_library', false]);
    x.org.apply();
    await x.org.wait();
    assert.ok(fs.existsSync(copy));
    assert.deepEqual(fs.readdirSync(x.libFolder), [libFile]);
  }
});

test('a copy of a film the library has whose name tells no quality is offered for the Trash, not ticked', async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), libFile);
  touch(path.join(x.root, 'Heat (1995).mkv')); // Radarr reads the quality of "Heat (1995)" as Unknown
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'Heat (1995)')), ['delete', 'already_in_library', false]);
});

test('a copy of a film the library has whose name has no year, or that was found only by its title without the year, is offered for the Trash, not ticked', async () => {
  const libFile = 'Heat (1995) Bluray-2160p.mkv';
  const x = await heatRig(() => heatRecord(libFile, 'Bluray-2160p'), libFile);
  touch(path.join(x.root, 'Heat.1080p.BluRay.x264-AAA.mkv'));
  touch(path.join(x.root, 'Heat.1986.1080p.BluRay.x264-BBB.mkv')); // another "Heat": its year is not the film's
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['delete', 'already_in_library', false]);
  assert.deepEqual(suggestion(rowOf(x.org, 'BBB')), ['delete', 'already_in_library', false]);
});

test("a copy of a film whose library file is not on its connected disk is suggested as a new title, as before, and the log says so once", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), null); // the record names a file the disk does not hold
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  touch(path.join(x.root, 'Heat.1995.720p.BluRay.x264-BBB.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['import', 'meets_rules', true]);
  assert.deepEqual(suggestion(rowOf(x.org, 'BBB')), ['delete', 'duplicate_lower_quality', true]);
  const said = x.logs.filter((l) => /not on its disk/.test(l));
  assert.equal(said.length, 1, x.logs.join('\n'));
  assert.ok(!said[0].includes(libFile) && !said[0].includes('AAA'), 'no file name in the log');
});

test("a copy of a film whose library record names a file that is not on its connected disk goes into the film's folder at Apply", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), null); // the record names a file the disk does not hold
  const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
  touch(copy);
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['import', 'meets_rules', true]);
  x.org.apply();
  await x.org.wait();
  assert.deepEqual([rowOf(x.org, 'AAA').status, rowOf(x.org, 'AAA').error], ['done', null]);
  assert.deepEqual(fs.readdirSync(x.libFolder), [path.basename(copy)]);
  assert.deepEqual(x.radarr.calls.post.filter((c) => c.p === '/movie'), [], 'the film was in Radarr already');
});

test("a ticked import of a film whose library file's place cannot be told stays where it is at Apply", async () => {
  // The record's file is on a disk Organize does not know: whether the library holds it cannot be told.
  const x = await heatRig(() => heatRecord('Heat (1995) Bluray-1080p.mkv', 'Bluray-1080p', '/elsewhere/Heat (1995)'), null);
  const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
  touch(copy);
  x.db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, 'Heat', 1995, 949, 'import', 'meets_rules', 1)`).run(copy);
  x.org.apply();
  await x.org.wait();
  assert.deepEqual([rowOf(x.org, 'AAA').status, rowOf(x.org, 'AAA').error], ['error', 'already_in_library']);
  assert.ok(fs.existsSync(copy));
  assert.ok(!fs.existsSync(x.libFolder));
});

test("a copy of a film whose library disk is not connected (or whose file's place cannot be told) is offered for the Trash, not ticked", async () => {
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  // An extra library disk that is away (on Linux a path under /Volumes counts as not connected).
  registerLibraryDisks(() => [{ slug: 'gone-ssd', root: '/Volumes/Gone SSD/CineHarbor' }]);
  try {
    for (const where of ['/disks/gone-ssd/Movies/Heat (1995)', '/elsewhere/Heat (1995)']) {
      const x = await heatRig(() => heatRecord('Heat (1995) Bluray-1080p.mkv', 'Bluray-1080p', where), null);
      touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
      x.org.scan([x.root]);
      await x.org.wait();
      assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['delete', 'already_in_library', false], where);
    }
  } finally {
    registerLibraryDisks(() => []);
  }
});

// ---------- a copy of a film the library has is never ticked for the Trash: the owner ticks what he looked at ----------

/** One copy of Heat scanned against the library's Heat (its file `libQ` on disk); the copy's row. */
async function heatCopy(copyRel: string, libQ = 'Bluray-1080p', more: Record<string, unknown> = {}, lookup?: (p: string) => unknown) {
  const libFile = `Heat (1995) ${libQ}.mkv`;
  const x = await heatRig(() => heatRecord(libFile, libQ, heatFolder, more), libFile, lookup);
  touch(path.join(x.root, copyRel));
  x.org.scan([x.root]);
  await x.org.wait();
  return { ...x, row: rowOf(x.org, path.basename(copyRel)) };
}

test('a copy whose film the engine finds only one year off is offered for the Trash, not ticked; the film of the exact year comes first', async () => {
  // The library has "Heat" (1996, id 7); the search for "Heat 1995" lists it first, and another "Heat" (1995) second.
  const lib1996 = { ...heatLookup, year: 1996 };
  const other1995 = { title: 'Heat', year: 1995, tmdbId: 5555, imdbId: 'tt0113277', genres: ['Drama'] };
  const both = await heatCopy('Heat.1995.1080p.BluRay.x264-AAA.mkv', 'Bluray-1080p', {}, () => [lib1996, other1995]);
  assert.equal(both.row.tmdbId, 5555, 'the film of the exact year');
  assert.notEqual(both.row.reason, 'already_in_library');
  // Only the 1996 film is found: still identified as it, offered, not ticked.
  const alone = await heatCopy('Heat.1995.1080p.BluRay.x264-BBB.mkv', 'Bluray-1080p', {}, () => [lib1996]);
  assert.deepEqual(suggestion(alone.row), offeredNotTicked);
});

test('a copy named as a dub in Hebrew letters is offered for the Trash, not ticked', async () => {
  const x = await heatCopy('Heat.1995.1080p.BluRay.x264.מדובב-AAA.mkv');
  assert.deepEqual(suggestion(x.row), offeredNotTicked);
});

test("a copy in a folder named as a dub or as a director's cut is offered for the Trash, not ticked", async () => {
  for (const folder of ['Heat (1995) Hebrew Dub', "Heat (1995) Director's Cut"]) {
    const x = await heatCopy(path.join(folder, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
    assert.deepEqual(suggestion(x.row), offeredNotTicked, folder);
  }
});

test('a 3D, colourised, alternate cut or audio-described copy is offered for the Trash, not ticked', async () => {
  for (const v of ['Heat.1995.1080p.3D.HSBS.BluRay.x264-AAA', 'Heat.1995.Colorized.1080p.BluRay.x264-AAA', 'Heat.1995.1080p.BluRay.Alternate.Cut.x264-AAA', 'Heat.1995.1080p.BluRay.Audio.Description-AAA']) {
    const x = await heatCopy(`${v}.mkv`);
    assert.deepEqual(suggestion(x.row), offeredNotTicked, v);
  }
});

test('a full disc or raw HD copy is offered for the Trash, not ticked', async () => {
  for (const [copy, libQ] of [['Heat.1995.1080p.BluRay.iso', 'WEBDL-720p'], ['Heat.1995.2160p.UHD.BluRay.BDMV-AAA.m2ts', 'Bluray-1080p'], ['Heat.1995.1080i.HDTV.MPEG2-AAA.ts', 'Bluray-720p']]) {
    const x = await heatCopy(copy, libQ);
    assert.deepEqual(suggestion(x.row), offeredNotTicked, copy);
  }
});

test('one part of a two-part copy (CD2) is offered for the Trash, not ticked', async () => {
  const x = await heatCopy('Heat.1995.DVDRip.XviD.CD2.avi', 'DVD');
  assert.deepEqual(suggestion(x.row), offeredNotTicked);
});

test('a copy far larger than the library file of the same quality name is offered for the Trash, not ticked', async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile, 'Bluray-1080p', heatFolder, { size: 100 }), libFile);
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'), 5000);
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), offeredNotTicked);
});

test('no copy of a film the library has comes out of a scan ticked for the Trash, whatever its name, quality and year and whatever the library holds', async () => {
  const copies = [
    'Heat.1995.1080p.BluRay.x264-A01.mkv',
    'Heat.1995.2160p.UHD.BluRay.REMUX-A02.mkv',
    'Heat.1995.720p.WEB-DL-A03.mkv',
    'Heat.1995.DVDRip.x264-A04.mkv',
    'Heat.1995.576p.BluRay-A05.mkv',
    'Heat.1995.CAM-A06.mkv',
    'Heat (1995).mkv',
    'Heat.1080p.BluRay.x264-A07.mkv',
    'Heat.1996.1080p.BluRay-A08.mkv',
    'Heat.1995.Directors.Cut.HEBREW.1080p.BluRay.x264-A09.mkv',
    'Heat.1995.MULTI.1080p.BluRay-A10.mkv',
    'Heat.1995.HEBREW.1080p.BluRay-A14.mkv',
    'Heat.1995.Heb.Dub.1080p.BluRay-A15.mkv',
    'Heat.1995.1080p.BluRay.x264.מדובב-A11.mkv',
    'Heat.1995.1080p.BluRay.iso',
    path.join('Ronin (1998) 1080p BluRay', 'Heat.1995.1080p.BluRay.x264-A12.mkv'),
    path.join('Heat (1995) Directors Cut', 'Heat.1995.2160p.BluRay.x264-A13.mkv'),
    path.join('Heat (1995) 1080p BluRay', 'Ronin.mkv'),
  ];
  const libraries: [string, Record<string, unknown>, ((p: string) => unknown) | undefined][] = [];
  for (const libQ of ['Bluray-2160p', 'WEBDL-2160p', 'Bluray-1080p', 'WEBDL-720p', 'DVD', 'CAM', 'Unknown']) {
    libraries.push([libQ, {}, undefined]);
    // The same cut and every language the names name; the engine listing another "Heat" a year off first.
    libraries.push([libQ, { edition: 'Directors Cut', languages: [...english, { id: 23, name: 'Hebrew' }] }, () => [{ ...heatLookup, id: undefined, year: 1996, tmdbId: 5556 }, heatLookup]]);
  }
  libraries.push(['no quality', { quality: undefined }, undefined]);
  for (const [libQ, more, lookup] of libraries) {
    const libFile = `Heat (1995) ${libQ}.mkv`;
    const x = await heatRig(() => heatRecord(libFile, libQ, heatFolder, more), libFile, lookup);
    copies.forEach((c, i) => touch(path.join(x.root, c), 10 + i * 1000));
    x.org.scan([x.root]);
    await x.org.wait();
    const rows = x.org.items();
    assert.ok(rows.filter((r) => r.reason === 'already_in_library').length >= copies.length - 2, `${libQ}: ${JSON.stringify(rows.map((r) => [path.basename(r.path), r.reason]))}`);
    assert.deepEqual(rows.filter((r) => r.reason === 'already_in_library' && r.selected).map((r) => path.basename(r.path)), [], libQ);
  }
});

test('a library disk that drops off right while its film\'s file is looked for counts as away: the copy is offered for the Trash, not suggested as a new title', async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), null); // the file is not found: the disk went
  let asked = 0;
  (x.org as unknown as { mounted: (p: string) => boolean }).mounted = (p) => !p.includes('Heat (1995)') || ++asked === 1;
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), offeredNotTicked);
  assert.equal(asked, 2, 'asked again before taking the file for missing');
});

test("a library record of the same id but another film's TMDB id is not taken for this film's: the copy is not identified", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => ({ ...heatRecord(libFile), tmdbId: 8195 }), libFile);
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), ['keep', 'unidentified', false]);
});

// ---------- a library folder reached through a link (E6) ----------

test("a library folder set through a link is left out of a scan of the real folder above it, and its film's file stays", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), libFile);
  const link = path.join(x.base, 'LibLink');
  fs.symlinkSync(x.lib, link);
  x.settings.update({ libraryRoot: link } as never);
  const real = path.join(x.libFolder, libFile);
  // A scan through the link into the library is refused, as one of the library folder itself.
  assert.throws(() => x.org.scan([path.join(link, 'Movies')]), /library_folder/);
  touch(path.join(x.base, 'Main', 'Old', 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  x.org.scan([path.join(x.base, 'Main')]);
  await x.org.wait();
  assert.deepEqual(x.org.items().map((i) => path.basename(i.path)), ['Heat.1995.1080p.BluRay.x264-AAA.mkv'], 'only the file outside the library');
  // A row of a review made before (its path through the link) is refused at Apply.
  x.db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 100, 'Heat', 1995, 949, 'delete', 'already_in_library', 1)`).run(real);
  x.org.select(x.org.items().map((i) => i.id), false);
  x.org.select([x.org.items().find((i) => i.path === real)!.id], true);
  x.org.apply();
  await x.org.wait();
  assert.ok(fs.existsSync(real), "the library's own file is still there");
  assert.deepEqual(x.org.items().filter((i) => i.path === real).map((i) => [i.status, i.error]), [['error', 'library_folder']]);
});

test('a scan of a folder that is itself a link into the library is refused, as one of the library folder', async () => {
  const { base, lib, org } = await rig();
  fs.mkdirSync(path.join(lib, 'Movies'));
  const shortcut = path.join(base, 'Shortcut');
  fs.symlinkSync(path.join(lib, 'Movies'), shortcut);
  assert.throws(() => org.scan([shortcut]), /library_folder/);
  assert.equal(org.status().phase, 'idle');
});

test('a ticked row whose path reaches a library folder through a link is refused at Apply, and the library file stays', async () => {
  const { base, db, lib, org } = await rig();
  const own = path.join(lib, 'Movies', 'Heat (1995)', 'Heat (1995) Bluray-1080p.mkv');
  touch(own, 100);
  // A folder link somewhere else (not a library root) that points into the library.
  const shortcut = path.join(base, 'Shortcut');
  fs.symlinkSync(path.join(lib, 'Movies'), shortcut);
  const through = path.join(shortcut, 'Heat (1995)', 'Heat (1995) Bluray-1080p.mkv');
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 100, 'Heat', 1995, 949, 'delete', 'below_rules', 1)`).run(through);
  org.apply();
  await org.wait();
  assert.deepEqual([org.items()[0].status, org.items()[0].error], ['error', 'library_folder']);
  assert.ok(fs.existsSync(own), "the library's file is still there");
});

test("a file that is the library record's own file is never ticked, and Apply never puts it in the Trash", async () => {
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile, 'Bluray-1080p', '/disks/shelf/Movies/Heat (1995)'), null);
  // A library disk the engine knows (its paths are brought to the Mac's) whose folder lies inside the scanned one.
  const shelf = path.join(x.root, 'Shelf');
  registerLibraryDisks(() => [{ slug: 'shelf', root: shelf }]);
  try {
    const own = path.join(shelf, 'Movies', 'Heat (1995)', libFile);
    touch(own, 100);
    x.org.scan([x.root]);
    await x.org.wait();
    const row = rowOf(x.org, libFile);
    assert.equal(row.selected, false, 'not ticked');
    x.org.select([(row as unknown as { id: number }).id], true); // ticked by hand
    x.org.apply();
    await x.org.wait();
    assert.ok(fs.existsSync(own), 'still there');
    assert.deepEqual([rowOf(x.org, libFile).status, rowOf(x.org, libFile).error], ['error', 'library_folder']);
  } finally {
    registerLibraryDisks(() => []);
  }
});

// ---------- a copy the owner ticked "already in CineHarbor" is looked at once more at Apply (E3) ----------

/** The owner ticks the rows whose path holds `q`. */
const tickBy = (org: { items(): { id: number; path: string }[]; select(ids: number[], on: boolean): void }, q: string) => org.select(org.items().filter((i) => i.path.includes(q)).map((i) => i.id), true);

test('a copy the owner ticked for the Trash stays where it is at Apply when the library no longer has the film or its file', async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  for (const since of ['file gone from its disk', 'no file', 'film left'] as const) {
    let reviewed = false;
    const x = await heatRig(() => (reviewed && since === 'no file' ? heatRecord(null) : heatRecord(libFile)), libFile);
    // The film left: the engine lists no film of its TMDB id.
    const radarrGet = x.radarr.get;
    x.radarr.get = async (p: string) => (since === 'film left' && reviewed && p === '/movie?tmdbId=949' ? (x.radarr.calls.get.push(p), []) : radarrGet(p));
    const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
    touch(copy);
    x.org.scan([x.root]);
    await x.org.wait();
    assert.deepEqual(suggestion(rowOf(x.org, 'AAA')), offeredNotTicked, since);
    tickBy(x.org, 'AAA');
    // Days later: the film's file is gone, or the film itself.
    reviewed = true;
    if (since === 'file gone from its disk') fs.rmSync(path.join(x.libFolder, libFile));
    x.org.apply();
    await x.org.wait();
    assert.deepEqual([rowOf(x.org, 'AAA').status, rowOf(x.org, 'AAA').error], ['error', 'not_in_library_now'], since);
    assert.ok(fs.existsSync(copy), `the copy stayed where it was (${since})`);
  }
});

test('a copy the owner ticked for the Trash stays where it is at Apply when the library cannot be asked, and the other rows go on', async () => {
  for (const failure of ['error', 'late'] as const) {
    const libFile = 'Heat (1995) Bluray-1080p.mkv';
    let reviewed = false;
    const x = await heatRig(() => heatRecord(libFile), libFile);
    const radarrGet = x.radarr.get;
    x.radarr.get = async (p: string) => {
      if (reviewed && p === '/movie?tmdbId=949') {
        x.radarr.calls.get.push(p);
        if (failure === 'late') return new Promise(() => {}); // Radarr busy: never answers
        throw new Error('fetch failed');
      }
      return radarrGet(p);
    };
    (x.org as unknown as { recordReadMs: number }).recordReadMs = 50;
    const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
    const junk = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.nfo');
    touch(copy);
    touch(junk);
    x.org.scan([x.root]);
    await x.org.wait();
    tickBy(x.org, 'AAA.mkv');
    reviewed = true;
    x.org.apply();
    await x.org.wait();
    assert.deepEqual([rowOf(x.org, 'AAA.mkv').status, rowOf(x.org, 'AAA.mkv').error], ['error', 'library_not_checked'], failure);
    assert.ok(fs.existsSync(copy), failure);
    assert.equal(rowOf(x.org, 'AAA.nfo').status, 'done', 'the junk file still went');
  }
});

test('copies the owner ticked for the Trash of a film the library still has go to the Trash, its record read once per Apply', async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  const x = await heatRig(() => heatRecord(libFile), libFile);
  touch(path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv'));
  touch(path.join(x.root, 'Heat.1995.720p.BluRay.x264-BBB.mkv'));
  x.org.scan([x.root]);
  await x.org.wait();
  assert.deepEqual([rowOf(x.org, 'AAA').selected, rowOf(x.org, 'BBB').selected], [false, false]);
  tickBy(x.org, 'Heat.1995');
  x.org.apply();
  await x.org.wait();
  assert.deepEqual(x.org.items().map((i) => [i.status, i.error]), [['done', null], ['done', null]]);
  assert.equal(x.radarr.calls.get.filter((p) => p === '/movie?tmdbId=949').length, 1);
  assert.deepEqual(fs.readdirSync(x.libFolder), [libFile]);
});

test("a copy the owner ticked for the Trash stays where it is at Apply when the library's list for its TMDB id names another film", async () => {
  const libFile = 'Heat (1995) Bluray-1080p.mkv';
  let reviewed = false;
  const x = await heatRig(() => heatRecord(libFile), libFile);
  const radarrGet = x.radarr.get;
  // An answer that is not about this film tells nothing: it is not "the film left the library".
  x.radarr.get = async (p: string) => (reviewed && p === '/movie?tmdbId=949' ? (x.radarr.calls.get.push(p), [{ ...heatRecord('Ronin (1998).mkv'), id: 8, title: 'Ronin', tmdbId: 8195 }]) : radarrGet(p));
  const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
  touch(copy);
  x.org.scan([x.root]);
  await x.org.wait();
  tickBy(x.org, 'AAA');
  reviewed = true;
  x.org.apply();
  await x.org.wait();
  assert.deepEqual([rowOf(x.org, 'AAA').status, rowOf(x.org, 'AAA').error], ['error', 'library_not_checked']);
  assert.ok(fs.existsSync(copy));
});

test("a copy the owner ticked for the Trash stays where it is at Apply when the library's file is on a disk that is away, or its place cannot be told", async () => {
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  // An extra library disk that is away (on Linux a path under /Volumes counts as not connected).
  registerLibraryDisks(() => [{ slug: 'gone-ssd', root: '/Volumes/Gone SSD/CineHarbor' }]);
  try {
    for (const where of ['/disks/gone-ssd/Movies/Heat (1995)', '/elsewhere/Heat (1995)']) {
      const x = await heatRig(() => heatRecord('Heat (1995) Bluray-1080p.mkv', 'Bluray-1080p', where), null);
      const copy = path.join(x.root, 'Heat.1995.1080p.BluRay.x264-AAA.mkv');
      touch(copy);
      x.org.scan([x.root]);
      await x.org.wait();
      tickBy(x.org, 'AAA');
      x.org.apply();
      await x.org.wait();
      assert.deepEqual([rowOf(x.org, 'AAA').status, rowOf(x.org, 'AAA').error], ['error', 'library_not_checked'], where);
      assert.ok(fs.existsSync(copy), where);
    }
  } finally {
    registerLibraryDisks(() => []);
  }
});

test("an episode copy the owner ticked for the Trash stays where it is at Apply when the library answers an empty list of shows or of the show's episodes", async () => {
  for (const empty of ['/series', '/episode?seriesId=3'] as const) {
    const sonarrGet: Handler = (p) => {
      if (p === empty) return [];
      if (p === '/series') return [{ id: 3, title: 'Dark', tvdbId: 334824, path: '/data/TV/Dark' }];
      if (p === '/episode?seriesId=3') return [{ seasonNumber: 1, episodeNumber: 1, hasFile: true, episodeFileId: 71 }];
      if (p === '/episodefile?seriesId=3') return [{ id: 71, seasonNumber: 1, path: '/data/TV/Dark/Season 01/Dark - S01E01.mkv' }];
      return profiles(p);
    };
    const { base, db, lib, org } = await rig(profiles, sonarrGet);
    touch(path.join(lib, 'TV', 'Dark', 'Season 01', 'Dark - S01E01.mkv'), 100);
    // The row as identify left it (offered, not ticked), and then ticked by the owner.
    const copy = path.join(base, 'Old disk', 'Dark.S01E01.1080p.WEB.mkv');
    touch(copy);
    db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, episode, tvdb_id, quality, action, reason, selected) VALUES ('tv', ?, 10, 'Dark', 2017, 'S01E01', 334824, 'WEBDL-1080p', 'delete', 'already_in_library', 1)`).run(copy);
    org.apply();
    await org.wait();
    assert.deepEqual([org.items()[0].status, org.items()[0].error], ['error', 'library_not_checked'], empty);
    assert.ok(fs.existsSync(copy), empty);
  }
});

test('an episode copy the owner ticked for the Trash goes there only while the library still has that episode on its disk', async () => {
  const lib = (e: number) => `Dark - S01E0${e} - WEBDL-1080p.mkv`;
  const sonarrGet: Handler = (p) => {
    if (p.startsWith('/parse')) {
      const e = Number(/E0(\d)/.exec(decodeURIComponent(p))![1]);
      return { parsedEpisodeInfo: { seriesTitle: 'Dark', seasonNumber: 1, episodeNumbers: [e], quality: { quality: { name: 'WEBDL-1080p' } } } };
    }
    if (p.startsWith('/series/lookup')) return [{ id: 3, title: 'Dark', year: 2017, tvdbId: 334824, imdbId: 'tt5753856', path: '/data/TV/Dark' }];
    if (p === '/series') return [{ id: 3, title: 'Dark', tvdbId: 334824, path: '/data/TV/Dark' }];
    if (p === '/episode?seriesId=3') return [1, 2].map((e) => ({ seasonNumber: 1, episodeNumber: e, hasFile: true, episodeFileId: 70 + e }));
    if (p === '/episodefile?seriesId=3') return [1, 2].map((e) => ({ id: 70 + e, seasonNumber: 1, path: `/data/TV/Dark/Season 01/${lib(e)}`, quality: { quality: { name: 'WEBDL-1080p' } } }));
    return profiles(p);
  };
  const { base, lib: root, org, sonarr } = await rig(profiles, sonarrGet);
  const season = path.join(root, 'TV', 'Dark', 'Season 01');
  touch(path.join(season, lib(1)), 100);
  touch(path.join(season, lib(2)), 100);
  const old = path.join(base, 'Old disk', 'Dark');
  const copies = [1, 2].map((e) => path.join(old, `Dark.S01E0${e}.1080p.WEB.mkv`));
  copies.forEach((c) => touch(c));
  org.scan([old]);
  await org.wait();
  const row = (e: number) => org.items().find((i) => i.path === copies[e - 1])!;
  assert.deepEqual([row(1).selected, row(2).selected], [false, false], 'episodes are offered, never ticked');
  org.select([row(1).id, row(2).id], true); // the owner ticks both
  fs.rmSync(path.join(season, lib(2))); // E02's library file is gone since
  const reads = () => sonarr.calls.get.filter((p) => p === '/episode?seriesId=3').length;
  const before = reads();
  org.apply();
  await org.wait();
  assert.deepEqual([row(1).status, row(1).error], ['done', null]);
  assert.ok(!fs.existsSync(copies[0]), 'E01 went to the Trash');
  assert.deepEqual([row(2).status, row(2).error], ['error', 'not_in_library_now']);
  assert.ok(fs.existsSync(copies[1]), 'E02 stayed where it was');
  assert.equal(reads() - before, 1, 'the show is read once at Apply');
});

test('re-identifying a better copy of a title leaves only one copy ticked for import, and trashes nothing new', async () => {
  let failB = true;
  const radarrGet: Handler = (p) => {
    if (p.startsWith('/parse')) {
      const name = decodeURIComponent(p.split('title=')[1]);
      if (name.includes('1080p') && failB) throw Object.assign(new Error('Radarr answered 400'), { status: 400 });
      return { parsedMovieInfo: { movieTitles: ['Heat'], year: 1995, quality: { quality: { name: name.includes('1080p') ? 'Bluray-1080p' : 'Bluray-720p' } } } };
    }
    if (p.startsWith('/movie/lookup')) return [{ title: 'Heat', year: 1995, tmdbId: 949, imdbId: 'tt0113277' }];
    return profiles(p);
  };
  const { base, db, org } = await rig(radarrGet);
  db.prepare(`INSERT INTO imdb_ratings (tconst, rating, votes) VALUES ('tt0113277', 8.3, 700000)`).run();
  const root = path.join(base, 'Old');
  touch(path.join(root, 'Heat.1995.720p.BluRay.x264-AAA.mkv'));
  touch(path.join(root, 'Heat.1995.1080p.BluRay.x264-BBB.mkv'));
  org.scan([root]);
  await org.wait();
  const row = (q: string) => org.items().find((i) => i.path.includes(q))!;
  assert.equal(row('1080p').reason, 'unidentified', 'precondition: the better copy failed the first time');
  assert.equal(row('720p').selected, true, 'precondition: the 720p copy ticked for import');
  failB = false;
  org.reidentify();
  await org.wait();
  assert.deepEqual([row('1080p').action, row('1080p').selected], ['import', true]);
  assert.deepEqual([row('720p').action, row('720p').reason, row('720p').selected], ['delete', 'duplicate_lower_quality', false]);
});

test('the one-time untick moves the review\'s number when it changed a row, so a page left open reloads the review; a start that unticks nothing keeps the number', async () => {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { Organizer } = await import('../src/organize/organizer.ts');
  const stack = { engines: () => ({}), status: async () => ({ phase: 'ready' }), holds: () => [] } as never;
  const setup = (oldTick: boolean) => {
    const base = path.join(tmp, `old-gen-${++n}`);
    fs.mkdirSync(base);
    const db = openDb(path.join(base, 'cineharbor.db'));
    const settings = new SettingsStore(db);
    settings.update({ libraryRoot: path.join(base, 'Main', 'CineHarbor') } as never);
    // A review a page is showing as number 4 (the page sends it with every tick and with Apply).
    db.prepare(`INSERT INTO state (key, value) VALUES ('organize.gen', ?)`).run(JSON.stringify(4));
    const add = db.prepare(`INSERT INTO organize_items (kind, path, size, title, action, reason, selected) VALUES (?, ?, 10, ?, ?, ?, ?)`);
    add.run('movie', '/x/Heat.1995.1080p.mkv', 'Heat', 'delete', 'already_in_library', oldTick ? 1 : 0);
    add.run('junk', '/x/RARBG.txt', null, 'delete', 'junk_file', 1);
    return { db, settings };
  };
  // A tick of the older version went: the page, still on number 4, sees a new number and loads the review
  // again, instead of showing a tick that is not there any more until Apply is refused as "changed".
  {
    const { db, settings } = setup(true);
    const org = new Organizer(db, settings, stack);
    assert.equal(org.status().gen, 5);
    assert.equal(new Organizer(db, settings, stack).status().gen, 5, 'once: a later start does not move it again');
  }
  // Nothing to untick: the number stays, and a page left open goes on as it was.
  {
    const { db, settings } = setup(false);
    const org = new Organizer(db, settings, stack);
    assert.equal(org.status().gen, 4);
    const id = org.items().find((i) => i.path === '/x/RARBG.txt')!.id;
    org.select([id], false, 4);
  }
});

test('a copy the owner ticked or unticked himself keeps his choice when the identification is tried again', async () => {
  let failB = true;
  const radarrGet: Handler = (p) => {
    if (p.startsWith('/parse')) {
      const name = decodeURIComponent(p.split('title=')[1]);
      if (name.includes('1080p') && failB) throw Object.assign(new Error('Radarr answered 400'), { status: 400 });
      return { parsedMovieInfo: { movieTitles: ['Heat'], year: 1995, quality: { quality: { name: name.includes('1080p') ? 'Bluray-1080p' : 'Bluray-720p' } } } };
    }
    if (p.startsWith('/movie/lookup')) return [{ title: 'Heat', year: 1995, tmdbId: 949, imdbId: 'tt0113277' }];
    return profiles(p);
  };
  const { base, db, org } = await rig(radarrGet);
  db.prepare(`INSERT INTO imdb_ratings (tconst, rating, votes) VALUES ('tt0113277', 8.3, 700000)`).run();
  const root = path.join(base, 'Old');
  touch(path.join(root, 'Heat.1995.720p.BluRay.x264-AAA.mkv'));
  touch(path.join(root, 'Heat.1995.1080p.BluRay.x264-BBB.mkv'));
  org.scan([root]);
  await org.wait();
  const row = (q: string) => org.items().find((i) => i.path.includes(q))!;
  org.select([row('720p').id], false); // and does not want the 720p copy imported
  failB = false;
  org.reidentify();
  await org.wait();
  assert.deepEqual([row('720p').action, row('720p').selected], ['import', false]);
});

test("trying the identification again keeps the owner's untick on a junk file", async () => {
  const { base, org } = await rig();
  const root = path.join(base, 'Old');
  const notes = path.join(root, 'Film', 'notes.txt');
  touch(notes);
  touch(path.join(root, 'Film', 'unknown-thing.mkv'));
  org.scan([root]);
  await org.wait();
  const row = () => org.items().find((i) => i.path === notes)!;
  assert.equal(row().selected, true, 'junk is ticked for the Trash after the scan');
  org.select([row().id], false); // the owner keeps his notes
  org.reidentify();
  await org.wait();
  assert.equal(row().selected, false, 'the untick was undone: the file is ticked for the Trash again');
});

test('an Apply that fails before touching any file keeps the review open, with its ticks, and says why', async () => {
  const { db, org, radarr } = await rig();
  radarr.get = async () => {
    throw new Error('fetch failed'); // Radarr is restarting
  };
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, action, reason, selected) VALUES ('movie', ?, 1, ?, ?, 1)`);
  add.run('/Old/a.mkv', 'import', 'meets_rules');
  add.run('/Old/b.mkv', 'delete', 'below_rules');
  org.apply();
  await org.wait();
  assert.equal(org.status().phase, 'ready');
  assert.equal(org.status().error, 'fetch failed');
  assert.deepEqual(org.items().map((i) => [i.status, i.selected]), [['pending', true], ['pending', true]]);
});

test('a scan of a folder that is not there (an ejected or renamed disk) is refused and keeps the open review', async () => {
  const { base, org } = await rig();
  const root = path.join(base, 'Disk', 'Old');
  touch(path.join(root, 'Film', 'info.nfo'));
  org.scan([root]);
  await org.wait();
  assert.equal(org.items().length, 1);
  for (const gone of [path.join(base, 'Gone', 'Old'), '/Volumes/Gone/Old', path.join(root, 'Film', 'info.nfo')]) assert.throws(() => org.scan([gone]), /folder_not_found/);
  assert.equal(org.items().length, 1);
  assert.deepEqual(org.status().roots, [root]);
});

test('an import that cannot move its file takes back the title it had just added, and never one that was there before', async () => {
  // The title taken back never had a file in the library: Recently watched and Plex are told nothing.
  const { setRemovalHooks } = await import('../src/plex/history.ts');
  const scans: string[] = [];
  setRemovalHooks({ scan: async (_kind, folder) => void scans.push(folder) });
  for (const existed of [false, true]) {
    const radarrGet: Handler = (p) =>
      p.startsWith('/movie?tmdbId=') ? (existed ? [{ id: 5, title: 'Heat', path: '/data/Movies/Heat (1995)' }] : [])
      : p.startsWith('/movie/lookup/tmdb') ? { title: 'Heat', year: 1995, tmdbId: 949 }
      : profiles(p);
    const { base, db, lib, org, radarr } = await rig(radarrGet, profiles, { radarrPost: (p) => (p === '/movie' ? { id: 5, path: '/data/Movies/Heat (1995)' } : { id: 1 }) });
    const file = path.join(base, 'Old', 'Heat.1995.1080p.mkv');
    touch(file);
    // The destination cannot be made (here a file sits where the Movies folder should be; on the Mac: disk full).
    fs.writeFileSync(path.join(lib, 'Movies'), 'x');
    db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, 'Heat', 1995, 949, 'import', 'meets_rules', 1)`).run(file);
    org.apply();
    await org.wait();
    assert.equal(org.items()[0].status, 'error');
    assert.ok(fs.existsSync(file));
    assert.deepEqual(radarr.calls.del, existed ? [] : ['/movie/5?deleteFiles=false&addImportExclusion=false']);
  }
  assert.deepEqual(scans, [], 'a title that never had a file asked Plex for a scan');
});

test('a review whose identifying was cut off by a restart is decided when Core comes back, not shown with half-done reasons', async () => {
  const { db, settings, stack } = await rig();
  const { Organizer } = await import('../src/organize/organizer.ts');
  db.prepare(`INSERT INTO imdb_ratings (tconst, rating, votes) VALUES ('tt0113277', 8.3, 700000)`).run();
  db.prepare(
    `INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, imdb_id, imdb_rating, imdb_votes, action, reason, selected) VALUES ('movie', '/Old/Heat.1995.mkv', 10, 'Heat', 1995, 949, 'tt0113277', 8.3, 700000, 'keep', 'genres:["Drama"]', 0)`,
  ).run();
  const org = new Organizer(db, settings, stack);
  assert.equal(org.status().phase, 'ready');
  assert.deepEqual([org.items()[0].action, org.items()[0].reason, org.items()[0].selected], ['import', 'meets_rules', true]);
});

// ---------- viewing mode: an Apply tapped while someone watches waits for the viewing to end ----------

/** Two junk rows ticked for the Trash, the Apply route over the rig's Organizer, and the waiting list. */
async function viewingRig() {
  const r = await rig();
  const { default: Fastify } = await import('fastify');
  const { organizeRoutes } = await import('../src/routes/organize.ts');
  const { viewingHold } = await import('../src/system/viewing.ts');
  const { viewingJobs, jobStarters } = await import('../src/system/viewingjobs.ts');
  const a = path.join(r.base, 'X', 'a.nfo');
  const b = path.join(r.base, 'X', 'b.nfo');
  touch(a);
  touch(b);
  const add = r.db.prepare(`INSERT INTO organize_items (kind, path, size, action, reason, selected) VALUES ('junk', ?, 10, 'delete', 'junk_file', ?)`);
  const idA = Number(add.run(a, 1).lastInsertRowid);
  const idB = Number(add.run(b, 0).lastInsertRowid);
  const mem = new Map<string, unknown>([['viewing.state', { on: true, since: Date.now() - 60_000 }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const logs: string[] = [];
  const jobs = viewingJobs({
    state,
    settings: r.settings,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => Date.now(),
    log: (m) => void logs.push(m),
    movesRunning: () => false,
    starters: jobStarters({ organizer: r.org, disks: { move: async () => assert.fail('no move') }, cleanup: async () => assert.fail('no cleanup') }),
  });
  // As server.ts sets it: the same question the runner asks.
  r.org.viewingHold = () => viewingHold(state, r.settings);
  const app = Fastify();
  await app.register(organizeRoutes, { organizer: r.org, holdForViewing: (e) => jobs.hold(e), startedDirectly: (job) => jobs.startedDirectly(job) });
  const apply = (body: unknown) => app.inject({ method: 'POST', url: '/api/organize/apply', payload: body as object });
  const viewingEnds = () => mem.set('viewing.state', { on: false, since: null, endedAt: Date.now() - 60_000 });
  /** One round of the runner, and the Apply it started, finished. */
  const round = async () => {
    await jobs.run(Date.now());
    await jobs.settled();
    await r.org.wait();
  };
  return { ...r, a, b, idA, idB, mem, jobs, app, apply, viewingEnds, round, logs };
}

test('Organize Apply tapped while someone watches waits, and starts by itself after the viewing', async () => {
  const x = await viewingRig();
  const gen = x.org.status().gen;
  const res = await x.apply({ gen, ids: [x.idA] });
  assert.equal(res.statusCode, 200);
  const { id } = res.json().waiting;
  assert.deepEqual(res.json(), { ok: true, waiting: { id } });
  // Nothing runs, nothing moved: Stop everything, the switch and the updater see no Apply.
  assert.notEqual(x.org.status().phase, 'applying');
  await x.org.wait();
  assert.ok(fs.existsSync(x.a));
  // The same tap from a second device gets the same entry.
  assert.equal((await x.apply({ gen, ids: [x.idA] })).json().waiting.id, id);
  // The viewing ends: the next round starts it, and the file goes to the Trash.
  await x.round();
  assert.ok(fs.existsSync(x.a), 'not while the viewing is on');
  x.viewingEnds();
  await x.round();
  assert.ok(!fs.existsSync(x.a), 'applied after the viewing');
  assert.ok(fs.existsSync(x.b), 'only what was ticked');
  assert.deepEqual(x.jobs.lists().done.map((d) => [d.id, d.outcome]), [[id, 'started']]);
  await x.app.close();
});

test('a stale Organize page is refused as changed at once, not put on the list', async () => {
  const x = await viewingRig();
  const gen = x.org.status().gen;
  // Another device ticked B since this page counted A.
  x.org.select([x.idB], true, gen);
  const changed = await x.apply({ gen, ids: [x.idA] });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().error, 'changed');
  // A page showing an earlier review: refused the same way.
  assert.equal((await x.apply({ gen: gen + 5 })).json().error, 'changed');
  assert.deepEqual(x.jobs.lists().waiting, []);
  // Organize already busy (the owner scans on another device): busy, as before, not put on the list.
  (x.org as unknown as { running: Promise<void> | null }).running = new Promise(() => {});
  assert.equal((await x.apply({ gen, ids: [x.idA, x.idB] })).json().error, 'busy');
  assert.deepEqual(x.jobs.lists().waiting, []);
  (x.org as unknown as { running: Promise<void> | null }).running = null;
  await x.app.close();
});

test('an Organize whose ticks changed while it waited is not started, and says why', async () => {
  const x = await viewingRig();
  const gen = x.org.status().gen;
  const { id } = (await x.apply({ gen, ids: [x.idA] })).json().waiting;
  x.org.select([x.idB], true, gen);
  x.viewingEnds();
  await x.round();
  assert.ok(fs.existsSync(x.a) && fs.existsSync(x.b), 'nothing went to the Trash');
  assert.deepEqual(x.jobs.lists().done.map((d) => [d.id, d.outcome, d.error]), [[id, 'failed', 'changed']]);
  assert.deepEqual(x.jobs.lists().waiting, []);
  await x.app.close();
});

test('Organize busy at the runner\'s start puts the entry back, and it starts once Organize is free', async () => {
  const x = await viewingRig();
  const gen = x.org.status().gen;
  const { id } = (await x.apply({ gen, ids: [x.idA] })).json().waiting;
  x.viewingEnds();
  // The owner scans another folder right then.
  (x.org as unknown as { running: Promise<void> | null }).running = new Promise(() => {});
  await x.jobs.run(Date.now());
  await x.jobs.settled();
  assert.deepEqual(x.jobs.lists().waiting.map((w) => w.id), [id]);
  assert.deepEqual(x.jobs.lists().done, []);
  (x.org as unknown as { running: Promise<void> | null }).running = null;
  // Two minutes later (the runner waits that long after a start).
  const real = Date.now;
  Date.now = () => real() + 2 * 60_000;
  try {
    await x.round();
  } finally {
    Date.now = real;
  }
  assert.ok(!fs.existsSync(x.a));
  assert.deepEqual(x.jobs.lists().done.map((d) => [d.id, d.outcome]), [[id, 'started']]);
  await x.app.close();
});

test('"start now anyway" during a viewing runs the Apply, which still refuses a changed list', async () => {
  const x = await viewingRig();
  const gen = x.org.status().gen;
  const { id } = (await x.apply({ gen, ids: [x.idA] })).json().waiting;
  assert.equal(await x.jobs.startNow(id), true);
  await x.jobs.settled();
  await x.org.wait();
  assert.ok(!fs.existsSync(x.a), 'started although someone watches');
  assert.match(x.logs.join('\n'), /Organize started anyway during a viewing/);
  // A second one, whose list changed meanwhile: "anyway" skips only the viewing check.
  const c = path.join(x.base, 'X', 'c.nfo');
  touch(c);
  const idC = Number(x.db.prepare(`INSERT INTO organize_items (kind, path, size, action, reason, selected) VALUES ('junk', ?, 10, 'delete', 'junk_file', 1)`).run(c).lastInsertRowid);
  x.org.select([x.idB], true, gen);
  const w = (await x.apply({ gen, ids: [x.idB, idC] })).json().waiting;
  assert.ok(w, 'held');
  x.org.select([idC], false, gen);
  await x.jobs.startNow(w.id);
  await x.jobs.settled();
  assert.ok(fs.existsSync(c));
  assert.deepEqual(x.jobs.lists().done.find((d) => d.id === w.id)?.error, 'changed');
  await x.app.close();
});

test('an Apply tapped after the film, while the one tapped during it still waits, takes that one off the list as started', async () => {
  const x = await viewingRig();
  const gen = x.org.status().gen;
  const { id } = (await x.apply({ gen, ids: [x.idA] })).json().waiting;
  x.viewingEnds();
  // Before the list's next round, the owner taps Apply again: it starts at once.
  const res = await x.apply({ gen, ids: [x.idA] });
  assert.deepEqual(res.json(), { ok: true });
  await x.org.wait();
  assert.ok(!fs.existsSync(x.a));
  // The waiting one is that very job: started, not later refused as "changed" and shown as "did not start".
  assert.deepEqual(x.jobs.lists().waiting, []);
  assert.deepEqual(x.jobs.lists().done.map((d) => [d.id, d.outcome]), [[id, 'started']]);
  await x.round();
  assert.deepEqual(x.jobs.lists().done.map((d) => [d.id, d.outcome]), [[id, 'started']]);
  assert.ok(!x.logs.some((l) => /did not start/.test(l)), x.logs.join('\n'));
  await x.app.close();
});

test('an Apply row stored inside a copy of a library before the guard ends "library_copy", and nothing in the copy is moved or sent to the Trash', async () => {
  const { base, org, db } = await rig();
  const volumes = path.join(base, 'Volumes');
  (org as unknown as { volumes: string }).volumes = volumes;
  const copy = path.join(volumes, 'Library old', 'CineHarbor');
  const film = path.join(copy, 'Movies', 'Heat (1995)', 'Heat (1995).mkv');
  const nfo = path.join(copy, 'Movies', 'Heat (1995)', 'Heat.nfo');
  const episode = path.join(copy, '.downloads', 'tv', 'A.Show.S01E02.mkv');
  touch(film);
  touch(nfo);
  touch(episode);
  const add = db.prepare(`INSERT INTO organize_items (kind, path, size, subtitles, action, reason, selected) VALUES (?, ?, 10, '[]', ?, ?, 1)`);
  add.run('junk', nfo, 'delete', 'junk_file');
  add.run('movie', film, 'delete', 'already_in_library');
  add.run('tv', episode, 'import', 'meets_rules');
  org.apply();
  await org.wait();
  const rows = org.items().filter((i) => i.path.startsWith(copy));
  assert.equal(rows.length, 3);
  for (const r of rows) assert.equal(r.error, 'library_copy', JSON.stringify(r));
  for (const f of [film, nfo, episode]) assert.ok(fs.existsSync(f), `${f} was moved or sent to the Trash`);
});

test('Organize never works inside a copy of a library on another disk (the old disk of a library move), whatever its name', async () => {
  const { base, org } = await rig();
  const volumes = path.join(base, 'Volumes');
  (org as unknown as { volumes: string }).volumes = volumes;
  const disk = path.join(volumes, 'Library old');
  const copy = path.join(disk, 'CineHarbor');
  const film = path.join(copy, 'Movies', 'Heat (1995)', 'Heat (1995).mkv');
  touch(film);
  fs.mkdirSync(path.join(copy, '.downloads'), { recursive: true });
  const outside = path.join(disk, 'Old stuff', 'Heat.1995.720p.mkv');
  touch(outside);
  // A disk whose CineHarbor folder has Movies but no downloads folder is not a library copy: it is left to the owner.
  const plain = path.join(volumes, 'Spare', 'CineHarbor', 'Movies', 'Ronin (1998)', 'Ronin (1998).mkv');
  touch(plain);

  // The folder browser does not offer it, as it does not offer a library folder.
  assert.ok(!org.browse(disk).folders.some((f) => f.path === copy));
  // A scan of it, or of anything in it, is refused before anything changes.
  assert.throws(() => org.scan([copy]), /library_copy/);
  assert.throws(() => org.scan([path.join(copy, 'Movies')]), /library_copy/);
  // A scan of the whole disk lists only what is outside the copy.
  org.scan([disk, path.join(volumes, 'Spare')]);
  await org.wait();
  assert.deepEqual(org.items().map((i) => i.path).sort(), [outside, plain].sort());
  // The library's own folder keeps its own refusal.
  assert.throws(() => org.scan([path.join(base, 'Main', 'CineHarbor')]), /library_folder/);
});

test('after the file-name fix of an Apply, the folders whose subtitle files it renamed are handed on (for the tidy of their direction marks): the film’s folder and each season’s, by the path the engines see', async () => {
  const radarrGet: Handler = (p) => {
    if (p === '/movie?tmdbId=949') return [{ id: 7, title: 'Heat', tmdbId: 949, hasFile: false, movieFileId: 0, path: '/data/Movies/Heat (1995)' }];
    if (p === '/movie/7') return { id: 7, title: 'Heat', path: '/data/Movies/Heat (1995)' };
    return profiles(p);
  };
  const sonarrGet: Handler = (p) => (p === '/series/3' ? { id: 3, title: 'Dark', path: '/data/TV/Dark' } : profiles(p));
  const { base, db, lib, org } = await rig(radarrGet, sonarrGet);
  // A film and a show an earlier Apply moved in, each with a Hebrew subtitle file still under its old name.
  touch(path.join(lib, 'Movies', 'Heat (1995)', 'Heat (1995) Bluray-1080p.mkv'));
  touch(path.join(lib, 'Movies', 'Heat (1995)', 'Heat.1995.1080p.heb.srt'));
  touch(path.join(lib, 'TV', 'Dark', 'Season 01', 'Dark - S01E02.mkv'));
  touch(path.join(lib, 'TV', 'Dark', 'Season 01', 'Dark.S01E02.1080p.WEB.he.srt'));
  touch(path.join(lib, 'TV', 'Dark', 'Season 02', 'Dark - S02E01.mkv'));
  db.prepare(`INSERT INTO state (key, value) VALUES ('organize.touched', ?)`).run(JSON.stringify({ movies: [7], series: [3], dirs: [] }));
  const other = path.join(base, 'Old', 'Heat.1995.720p.mkv');
  touch(other);
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected) VALUES ('movie', ?, 10, 'Heat', 1995, 949, 'import', 'excluded_genre', 1)`).run(other);
  const handed: string[] = [];
  // What it sees at that moment: the subtitle file already bears the video's name.
  org.afterNames = (kind, folder) => void handed.push(`${kind} ${folder} ${fs.readdirSync(path.join(lib, folder.slice('/data/'.length))).filter((n) => n.endsWith('.srt')).join(',')}`);
  org.apply();
  await org.wait();
  assert.deepEqual(handed, ['movie /data/Movies/Heat (1995) Heat (1995) Bluray-1080p.he.srt', 'tv /data/TV/Dark/Season 01 Dark - S01E02.he.srt', 'tv /data/TV/Dark/Season 02 ']);
});
