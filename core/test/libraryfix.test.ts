import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The library repair pass (bonus files Organize imported as movies/episodes), over real folders and engine fakes.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-libraryfix-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR, { recursive: true });

const touch = (p: string, size = 10) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, Buffer.alloc(size)));
const engine = (get: (p: string) => unknown) => ({ get: async (p: string) => get(p), post: async () => ({ id: 1 }), delete: async () => undefined });

let n = 0;
async function rig() {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const base = path.join(tmp, `rig${++n}`);
  fs.mkdirSync(base);
  const db = openDb(path.join(base, 'cineharbor.db'));
  const settings = new SettingsStore(db);
  const lib = path.join(base, 'Main', 'CineHarbor');
  fs.mkdirSync(lib, { recursive: true });
  settings.update({ libraryRoot: lib } as never);
  return { base, db, settings, lib };
}

test("the repair pass leaves a show's own short episodes alone, and still moves a promo Organize imported", async () => {
  const { fixLibraryExtras } = await import('../src/organize/libraryfix.ts');
  const { db, settings, lib } = await rig();
  const season = path.join(lib, 'TV', 'Shorts', 'Season 01');
  const own = path.join(season, 'Shorts - S01E03 - Three WEBDL-1080p.mkv');
  const promo = path.join(season, 'Shorts - S01E04 - Four WEBDL-1080p.mkv');
  touch(path.join(season, 'Shorts - S01E01 - One WEBDL-1080p.mkv'), 400);
  touch(own, 300);
  touch(promo, 301);
  // Only the promo came in through Organize (a done tv row of this show with its size).
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, tvdb_id, episode, action, reason, selected, status) VALUES ('tv', '/Old/promo.mkv', 301, 'Shorts', 77, 'S01E04', 'import', 'meets_rules', 1, 'done')`).run();
  const file = (name: string, run: string) => ({ path: `/data/TV/Shorts/Season 01/${name}`, mediaInfo: { runTime: run } });
  const sonarr = engine((p) =>
    p === '/series' ? [{ id: 1, title: 'Shorts', tvdbId: 77, path: '/data/TV/Shorts', runtime: 45, monitored: true }]
    : p.startsWith('/episodefile') ? [file('Shorts - S01E01 - One WEBDL-1080p.mkv', '44:10'), file('Shorts - S01E03 - Three WEBDL-1080p.mkv', '11:30'), file('Shorts - S01E04 - Four WEBDL-1080p.mkv', '2:10')]
    : [],
  );
  await fixLibraryExtras(db, { engines: () => ({ radarr: engine(() => []), sonarr }) } as never, settings, () => {});
  assert.ok(fs.existsSync(own), 'a Sonarr-downloaded episode was moved out of its season folder');
  assert.ok(fs.existsSync(path.join(lib, 'TV', 'Shorts', 'Featurettes', path.basename(promo))), 'the imported promo was not moved to extras');
});

test('the repair pass goes on with the next titles when one file cannot be put back where it came from', async () => {
  const { fixLibraryExtras } = await import('../src/organize/libraryfix.ts');
  const { base, db, settings, lib } = await rig();
  // Alpha: a different movie Organize filed here, whose origin folder cannot be made (a gone disk, another disk).
  touch(path.join(lib, 'Movies', 'Alpha (2000)', 'Alpha (2000).mkv'), 1000);
  touch(path.join(lib, 'Movies', 'Alpha (2000)', 'Zzz.Other.Film.mkv'), 200);
  const blocker = path.join(base, 'Gone');
  touch(blocker, 1); // a file where the origin's parent folder should be: making the folder fails
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected, status) VALUES ('movie', ?, 200, 'Alpha', 2000, 1, 'import', 'meets_rules', 1, 'done')`).run(path.join(blocker, 'Old', 'Zzz.Other.Film.mkv'));
  // Beta, later in the list: a small bonus file next to the movie.
  touch(path.join(lib, 'Movies', 'Beta (2001)', 'Beta (2001).mkv'), 1000);
  touch(path.join(lib, 'Movies', 'Beta (2001)', 'qqq.mkv'), 100);
  const radarr = engine((p) => (p === '/movie' ? [{ id: 1, title: 'Alpha', tmdbId: 1, path: '/data/Movies/Alpha (2000)' }, { id: 2, title: 'Beta', tmdbId: 2, path: '/data/Movies/Beta (2001)' }] : []));
  await fixLibraryExtras(db, { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never, settings, () => {});
  assert.ok(fs.existsSync(path.join(lib, 'Movies', 'Alpha (2000)', 'Zzz.Other.Film.mkv')), 'Alpha stays as it was');
  assert.equal(fs.existsSync(path.join(lib, 'Movies', 'Beta (2001)', 'qqq.mkv')), false, 'Beta was never repaired: the pass ended at Alpha');
});

test('a file whose origin is on a disk that is not connected stays in the library, and its row stays done', async () => {
  const { fixLibraryExtras } = await import('../src/organize/libraryfix.ts');
  const { db, settings, lib } = await rig();
  touch(path.join(lib, 'Movies', 'Alpha (2000)', 'Alpha (2000).mkv'), 1000);
  const other = path.join(lib, 'Movies', 'Alpha (2000)', 'Zzz.Other.Film.mkv');
  touch(other, 200);
  // Under /Volumes on a disk that is away (on Linux nothing under /Volumes counts as connected).
  db.prepare(`INSERT INTO organize_items (kind, path, size, title, year, tmdb_id, action, reason, selected, status) VALUES ('movie', '/Volumes/Old Disk/Films/Zzz.Other.Film.mkv', 200, 'Alpha', 2000, 1, 'import', 'meets_rules', 1, 'done')`).run();
  const radarr = engine((p) => (p === '/movie' ? [{ id: 1, title: 'Alpha', tmdbId: 1, path: '/data/Movies/Alpha (2000)' }] : []));
  await fixLibraryExtras(db, { engines: () => ({ radarr, sonarr: engine(() => []) }) } as never, settings, () => {});
  assert.ok(fs.existsSync(other));
  assert.equal((db.prepare(`SELECT status FROM organize_items`).get() as { status: string }).status, 'done');
});
