// The rename of a library disk: every path Core keeps moves to the new mount in one step, on a real SQLite file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-renpaths-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');

const { openDb, inTransaction } = await import('../src/db.ts');
const { StateStore } = await import('../src/discovery/candidates.ts');
const { SettingsStore } = await import('../src/settings.ts');
const { rewritePaths, storedPathCounts, mapIdentityFiles, mapPath, PathCollision, emptyKept } = await import('../src/system/renamepaths.ts');

const FROM = '/Volumes/Main';
const TO = '/Volumes/Alder';

function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(tmp, 'db-')), 'c.db');
  return openDb(file);
}

function fill(db: ReturnType<typeof openDb>) {
  const settings = new SettingsStore(db);
  const state = new StateStore(db);
  settings.update({ libraryRoot: `${FROM}/CineHarbor`, libraryDisks: [{ slug: 'second', name: 'Second', root: '/Volumes/Second/CineHarbor' }] } as never);
  state.set('stack.diskLooks', { [`${FROM}/CineHarbor`]: { dev: 1 }, '/Volumes/Main 1/CineHarbor': { dev: 2 }, '/Volumes/Second/CineHarbor': { dev: 3 } });
  state.set('some.list', [`${FROM}/CineHarbor/Movies/A (2001)/a.mkv`, `${FROM} 1/x`, '/Volumes/main/x', '/Volumes/Ma_n/x', '/Volumes/MainStreet/x']);
  state.set('migrate', { phase: 'done', source: `${FROM}`, target: `${FROM} 2` });
  state.set('disks.rename', { phase: 'restarting', fromMount: FROM, toMount: TO });
  state.set('a.message', `moved ${FROM}/CineHarbor/x to the trash`);
  state.set('a.url', `http://x/?path=${encodeURIComponent(`${FROM}/CineHarbor/x`)}`);
  db.prepare("INSERT INTO organize_items (kind, path, size, subtitles, action) VALUES ('movie', ?, 1, ?, 'import')").run(`${FROM}/CineHarbor/.downloads/a.mkv`, JSON.stringify([`${FROM}/CineHarbor/.downloads/a.he.srt`]));
  db.prepare("INSERT INTO translations (kind, tmdb_id, title_he, overview_he) VALUES ('movie', 1, ?, 'x')").run(`${FROM}/odd`);
  db.prepare("INSERT INTO secrets (key, value) VALUES ('k', ?)").run(JSON.stringify(`${FROM}/secret`));
  return { settings, state };
}

test('every settings value, state value and key, and Organize path under the old mount moves to the new one, and nothing under "<old> 1" or elsewhere does', () => {
  const db = freshDb();
  const { settings, state } = fill(db);
  const r = inTransaction(db, () => rewritePaths(db, FROM, TO));
  assert.ok(r.changed >= 6);
  assert.equal(settings.get().libraryRoot, `${TO}/CineHarbor`);
  assert.deepEqual(Object.keys(state.get<Record<string, unknown>>('stack.diskLooks')!).sort(), [`${TO}/CineHarbor`, '/Volumes/Main 1/CineHarbor', '/Volumes/Second/CineHarbor'].sort());
  assert.deepEqual(state.get('some.list'), [`${TO}/CineHarbor/Movies/A (2001)/a.mkv`, `${FROM} 1/x`, '/Volumes/main/x', '/Volumes/Ma_n/x', '/Volumes/MainStreet/x']);
  const row = db.prepare('SELECT path, subtitles FROM organize_items').get() as { path: string; subtitles: string };
  assert.equal(row.path, `${TO}/CineHarbor/.downloads/a.mkv`);
  assert.deepEqual(JSON.parse(row.subtitles), [`${TO}/CineHarbor/.downloads/a.he.srt`]);
  assert.equal((db.prepare('SELECT title_he FROM translations').get() as { title_he: string }).title_he, `${TO}/odd`);
  // Left as they were: the move's record, the rename's own record, the secrets.
  assert.equal(state.get<{ source: string }>('migrate')!.source, FROM);
  assert.equal(state.get<{ fromMount: string }>('disks.rename')!.fromMount, FROM);
  assert.equal(JSON.parse((db.prepare('SELECT value FROM secrets').get() as { value: string }).value), `${FROM}/secret`);
  // A path only CONTAINED in a longer text is not changed (counted for the report instead).
  assert.equal(state.get('a.message'), `moved ${FROM}/CineHarbor/x to the trash`);
});

test('a throw in the middle of the rewrite leaves every value as it was, and the phase unchanged (rollback)', () => {
  const db = freshDb();
  const { settings, state } = fill(db);
  assert.throws(() =>
    inTransaction(db, () => {
      rewritePaths(db, FROM, TO);
      state.set('disks.rename', { phase: 'starting' });
      throw new Error('cut');
    }),
  );
  assert.equal(settings.get().libraryRoot, `${FROM}/CineHarbor`);
  assert.equal(state.get<{ phase: string }>('disks.rename')!.phase, 'restarting');
  assert.equal((db.prepare('SELECT path FROM organize_items').get() as { path: string }).path, `${FROM}/CineHarbor/.downloads/a.mkv`);
});

test('after the rewrite the report counts no stored path that begins with the old mount', () => {
  const db = freshDb();
  fill(db);
  assert.ok(storedPathCounts(db, FROM).some((x) => x.starts > 0));
  inTransaction(db, () => rewritePaths(db, FROM, TO));
  assert.equal(storedPathCounts(db, FROM).reduce((n, x) => n + x.starts, 0), 0);
  // What only contains the mount is counted as "contains", in plain and in URL form.
  const c = storedPathCounts(db, FROM);
  assert.ok(c.find((x) => x.where === 'state:a.message')!.contains >= 1);
  assert.ok(c.find((x) => x.where === 'state:a.url')!.contains >= 1);
  // Counts only: no path in the answer.
  assert.ok(!JSON.stringify(c).includes('CineHarbor/'));
});

test('a column added later, and a value that only contains the mount, are covered: swept and counted', () => {
  const db = freshDb();
  fill(db);
  db.exec('CREATE TABLE later_feature (id INTEGER PRIMARY KEY, folder TEXT)');
  db.prepare('INSERT INTO later_feature (folder) VALUES (?)').run(`${FROM}/CineHarbor/TV`);
  db.prepare('INSERT INTO later_feature (folder) VALUES (?)').run(`file://${FROM}/CineHarbor/TV`);
  inTransaction(db, () => rewritePaths(db, FROM, TO));
  const rows = (db.prepare('SELECT folder FROM later_feature ORDER BY id').all() as { folder: string }[]).map((r) => r.folder);
  assert.deepEqual(rows, [`${TO}/CineHarbor/TV`, `file://${FROM}/CineHarbor/TV`]);
  assert.ok(storedPathCounts(db, FROM).find((x) => x.where === 'later_feature.folder')!.contains >= 1);
});

test('a stale key under the new mount is found by the dry run, and the sweep throws on a collision and rolls back', () => {
  const db = freshDb();
  const { state, settings } = fill(db);
  // A record of a disk that once bore the new name.
  state.set('other.byFolder', { [`${FROM}/CineHarbor`]: { dev: 1 }, [`${TO}/CineHarbor`]: { dev: 9 } });
  assert.throws(() => rewritePaths(db, FROM, TO, { dryRun: true }), PathCollision);
  // The dry run changed nothing.
  assert.equal(settings.get().libraryRoot, `${FROM}/CineHarbor`);
  assert.throws(() => inTransaction(db, () => rewritePaths(db, FROM, TO)), PathCollision);
  assert.equal(settings.get().libraryRoot, `${FROM}/CineHarbor`);
  // Whichever key comes first: the stale one before the one to move.
  state.set('other.byFolder', { [`${TO}/CineHarbor`]: { dev: 9 }, [`${FROM}/CineHarbor`]: { dev: 1 } });
  assert.throws(() => inTransaction(db, () => rewritePaths(db, FROM, TO)), PathCollision);
  assert.deepEqual(state.get('other.byFolder'), { [`${TO}/CineHarbor`]: { dev: 9 }, [`${FROM}/CineHarbor`]: { dev: 1 } });
  // A stale value (not a key) under the new mount: no collision, but counted, so the tap refuses `name_taken`.
  const db2 = freshDb();
  const f2 = fill(db2);
  f2.state.set('old.thing', `${TO}/CineHarbor/x`);
  assert.equal(rewritePaths(db2, FROM, TO, { dryRun: true }).alreadyThere, 1);
  assert.equal(f2.settings.get().libraryRoot, `${FROM}/CineHarbor`);
  // An Organize row already at the new path names no file (no disk bears the new name): it is dropped, not a
  // collision, and the real row moves onto its path (the owner's "Shelf1", Nov 26).
  const db3 = freshDb();
  fill(db3);
  db3.prepare("INSERT INTO organize_items (kind, path, size, action) VALUES ('movie', ?, 1, 'import')").run(`${TO}/CineHarbor/.downloads/a.mkv`);
  assert.equal(rewritePaths(db3, FROM, TO, { dryRun: true }).alreadyThere, 0);
  const n = (db3.prepare('SELECT count(*) AS n FROM organize_items').get() as { n: number }).n;
  assert.equal(n, 2, 'the dry run dropped nothing for good');
  inTransaction(db3, () => rewritePaths(db3, FROM, TO));
  assert.deepEqual((db3.prepare('SELECT path FROM organize_items ORDER BY path').all() as { path: string }[]).map((r) => r.path), [`${TO}/CineHarbor/.downloads/a.mkv`]);
});

test('only what is under the mount moves: case, "%" and "_" in a name are not patterns', () => {
  assert.equal(mapPath('/Volumes/main/x', FROM, TO), '/Volumes/main/x');
  assert.equal(mapPath('/Volumes/Ma_n/x', '/Volumes/Ma_n', TO), `${TO}/x`);
  assert.equal(mapPath('/Volumes/Main/x', '/Volumes/Ma_n', TO), '/Volumes/Main/x');
  assert.equal(mapPath('/Volumes/Main 1/x', FROM, TO), '/Volumes/Main 1/x');
  assert.equal(mapPath(FROM, FROM, TO), TO);
  const db = freshDb();
  fill(db);
  inTransaction(db, () => rewritePaths(db, '/Volumes/Ma_n', TO));
  assert.deepEqual(new StateStore(db).get<string[]>('some.list')!.slice(1), [`${FROM} 1/x`, '/Volumes/main/x', `${TO}/x`, '/Volumes/MainStreet/x']);
});

test('the sweep is idempotent: run again (a crash after it, a second start) it changes nothing more', () => {
  const db = freshDb();
  fill(db);
  inTransaction(db, () => rewritePaths(db, FROM, TO));
  assert.equal(inTransaction(db, () => rewritePaths(db, FROM, TO)).changed, 0);
});

test('the two identity files keep the volume id under the new root', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'stack-'));
  fs.writeFileSync(path.join(dir, 'library-disk.json'), JSON.stringify({ root: `${FROM}/CineHarbor`, uuid: 'U-MAIN' }));
  fs.writeFileSync(path.join(dir, 'extra-disks.json'), JSON.stringify({ '/Volumes/Second/CineHarbor': 'U-2' }));
  assert.equal(mapIdentityFiles(dir, FROM, TO), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'library-disk.json'), 'utf8')), { root: `${TO}/CineHarbor`, uuid: 'U-MAIN' });
  assert.equal(mapIdentityFiles(dir, FROM, TO), false);
  assert.equal(mapIdentityFiles(dir, '/Volumes/Second', '/Volumes/Cedar'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'extra-disks.json'), 'utf8')), { '/Volumes/Cedar/CineHarbor': 'U-2' });
  // No temp file is left behind.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['extra-disks.json', 'library-disk.json']);
});

test('the kept page answers are emptied (a cache)', () => {
  const d = fs.mkdtempSync(path.join(tmp, 'data-'));
  fs.mkdirSync(path.join(d, 'kept'));
  fs.writeFileSync(path.join(d, 'kept', 'a.json'), '{}');
  emptyKept(d);
  assert.deepEqual(fs.readdirSync(path.join(d, 'kept')), []);
  emptyKept(path.join(d, 'none'));
});

test('the report lists stored values under a /Volumes name no library disk has now, by name and place', async () => {
  const { storedOtherMounts } = await import('../src/system/renamepaths.ts');
  const db = freshDb();
  const { state } = fill(db);
  state.set('old.thing', [`${TO}/CineHarbor/x`, `${TO}/y`]);
  const got = storedOtherMounts(db, [FROM, '/Volumes/Second']);
  assert.deepEqual(got.find((x) => x.name === 'Alder' && x.where === 'state:old.thing'), { name: 'Alder', where: 'state:old.thing', n: 2 });
  assert.ok(!got.some((x) => x.name === 'Main' || x.name === 'Second'), JSON.stringify(got));
  // History the sweep leaves alone is left out here too.
  assert.ok(!got.some((x) => x.where === 'state:migrate'), JSON.stringify(got));
});
