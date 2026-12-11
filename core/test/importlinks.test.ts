import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'importlinks-'));
const { openDb } = await import('../src/db.ts');
const { ImportLinks, importsLine, importsSection, CAUSE } = await import('../src/notify/importlinks.ts');
const { ImportWatcher } = await import('../src/notify/imports.ts');
type ImportEvent = import('../src/notify/imports.ts').ImportEvent;

const t0 = Date.parse('2026-11-27T20:00:00Z');

/** A library on a temp folder (Main), and a second library disk on another, each with a file of 1 MB to import. */
function world() {
  const base = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'il-'));
  const main = path.join(base, 'Big Shelf');
  const other = path.join(base, 'Quiet Box');
  for (const d of [path.join(main, '.downloads', 'movies'), path.join(main, 'Movies', 'Film (2001)'), path.join(main, 'TV', 'Show', 'Season 01'), path.join(other, 'Movies', 'Other (2002)')]) fs.mkdirSync(d, { recursive: true });
  const roots = { main, extra: [{ slug: 'quiet-box', root: other }] };
  const db = openDb(':memory:');
  const mem = new Map<string, unknown>();
  const links = new ImportLinks({ db, state: { get: <T>(k: string) => (mem.get(k) as T) ?? null }, roots: () => roots, now: () => t0, log: () => {} });
  const download = (name: string) => {
    const p = path.join(main, '.downloads', 'movies', name);
    fs.writeFileSync(p, Buffer.alloc(1_000_000, 1));
    return p;
  };
  const event = (kind: 'movie' | 'tv', library: string, dl: string | null): ImportEvent => ({ kind, folder: path.dirname(library), title: 'Made Up', year: 2001, episode: null, quality: null, imdbId: null, tmdbId: null, tvdbId: null, poster: null, libraryId: 1, files: { library, download: dl } });
  return { main, other, roots, db, links, download, event };
}

test("Main's imports are read as linked or copied by stat (real: two temp files, one hard-linked, one copied)", async () => {
  const w = world();
  const a = w.download('Film.2001.mkv');
  const linkedTo = path.join(w.main, 'Movies', 'Film (2001)', 'Film.mkv');
  fs.linkSync(a, linkedTo);
  const b = w.download('Show.S01E01.mkv');
  const copiedTo = path.join(w.main, 'TV', 'Show', 'Season 01', 'Show - S01E01.mkv');
  fs.copyFileSync(b, copiedTo);
  await w.links.record([w.event('movie', linkedTo, a), w.event('tv', copiedTo, b)]);
  const p = w.links.summary(t0);
  assert.deepEqual(p.rows.map((r) => [r.kind, r.lib_disk, r.src_disk, r.result, r.bytes, r.cause]), [
    ['movie', 'main', 'main', 'linked', null, null],
    ['tv', 'main', 'main', 'copied', 1_000_000, CAUSE.unnamed],
  ]);
  const line = importsLine(p)!;
  assert.equal(line.state, '7 d: linked 1, copied 1');
  assert.match(line.detail!, /Main: linked 1, copied 1/);
  // A copy on Main is what must be known before anything changes: marked.
  assert.deepEqual(line.broken, ['1 import(s) copied on one disk, where the engines should link']);
  assert.match(importsSection(p), /film Main ← Main: linked \(inode equal, links 2 or more\), during a viewing: no/);
  assert.match(importsSection(p), /episode Main ← Main: copied 0\.0 GB \(unnamed\)/);
});

test('an import onto another disk from a download on Main is a copy with its cause', async () => {
  const w = world();
  const a = w.download('Other.2002.mkv');
  const to = path.join(w.other, 'Movies', 'Other (2002)', 'Other.mkv');
  fs.copyFileSync(a, to);
  // Core's own pack, imported by copy on Main.
  fs.mkdirSync(path.join(w.main, '.downloads', 'packs'), { recursive: true });
  const pack = path.join(w.main, '.downloads', 'packs', 'Show.S01E02.mkv');
  fs.writeFileSync(pack, 'x');
  const packTo = path.join(w.main, 'TV', 'Show', 'Season 01', 'Show - S01E02.mkv');
  fs.copyFileSync(pack, packTo);
  await w.links.record([w.event('movie', to, a), w.event('tv', packTo, pack)]);
  const p = w.links.summary(t0);
  assert.deepEqual(p.rows.map((r) => [r.lib_disk, r.src_disk, r.result, r.cause]), [
    ['quiet-box', 'main', 'copied', CAUSE.downloadsOff],
    ['main', 'main', 'copied', CAUSE.coreOwn],
  ]);
  const line = importsLine(p)!;
  assert.deepEqual(line.broken, [], 'named copies are not marked');
  assert.match(line.detail!, /disk 2: linked 0, copied 1/);
  assert.match(line.detail!, /downloads off on the title's disk 1, Core's own 1/);
  assert.doesNotMatch(JSON.stringify(line), /Quiet Box|quiet-box/, 'a disk is said by its label, never its name');
  assert.match(importsSection(p), /film disk 2 ← Main: copied 0\.0 GB \(downloads off on the title's disk\)/);
});

test('an import whose download is gone is not known, never linked', async () => {
  const w = world();
  const a = w.download('Film.2001.mkv');
  const to = path.join(w.main, 'Movies', 'Film (2001)', 'Film.mkv');
  fs.linkSync(a, to);
  fs.rmSync(a);
  // The library file alone now has one link, the download is gone; and an import with no download path at all.
  await w.links.record([w.event('movie', to, a), w.event('movie', to, null)]);
  const p = w.links.summary(t0);
  assert.deepEqual(p.rows.map((r) => [r.result, r.why]), [
    ['unknown', 'download gone'],
    ['unknown', 'no download path in the history'],
  ]);
  assert.equal(importsLine(p)!.state, '7 d: linked 0, copied 0, not known 2');
  assert.deepEqual(importsLine(p)!.broken, []);
});

test("the history poller hands on each import's file and its download as the Mac names them", async () => {
  const mem = new Map<string, unknown>([['imports.lastRadarr', 1], ['imports.lastSonarr', 1]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const records = [{ id: 2, eventType: 'downloadFolderImported', movieId: 7, downloadId: 'ABC123', data: { importedPath: '/data/Movies/Film (2001)/Film.mkv', droppedPath: '/data/.downloads/movies/Film.2001.mkv' } }];
  const engines = { radarr: { get: async () => ({ records }) }, sonarr: { get: async () => ({ records: [] }) } };
  const w = new ImportWatcher({ status: async () => ({ phase: 'ready' }), engines: () => engines } as never, { get: () => ({ libraryRoot: '/Volumes/Big Shelf' }) } as never, state as never);
  const events = await w.tick();
  assert.deepEqual(events[0].files, { library: '/Volumes/Big Shelf/Movies/Film (2001)/Film.mkv', download: '/Volumes/Big Shelf/.downloads/movies/Film.2001.mkv', downloadId: 'ABC123' });
});

test('once a disk takes downloads with its clients open, a copy onto it from Main has no known cause and is marked', async () => {
  const { copyCause, CAUSE } = await import('../src/notify/importlinks.ts');
  const roots = { main: '/Users/someone/Main', extra: [{ slug: 'two', root: '/Users/someone/Two' }] };
  assert.equal(copyCause('two', 'main', '/Users/someone/Main/.downloads/x.mkv', roots), CAUSE.downloadsOff);
  assert.equal(copyCause('two', 'main', '/Users/someone/Main/.downloads/x.mkv', roots, (d) => d === 'two'), CAUSE.unnamed);
  assert.equal(copyCause('two', 'main', '/Users/someone/Main/.downloads/packs/x.mkv', roots, (d) => d === 'two'), CAUSE.coreOwn);
});

test('a film grabbed on Main a few seconds before its disk took downloads, imported after, is a copy with its cause and not marked', async () => {
  const w = world();
  // The sequence seen on a Mac: the old "Automatic" homed a film on another disk and its download was grabbed on Main at
  // 16:41:00; stage (b) opened that disk at 16:41:30; the film was imported (copied) at 19:21, with stage (b) on.
  const grabbed = Date.parse('2026-11-27T16:41:00Z');
  const opened = Date.parse('2026-11-27T16:41:30Z');
  const imported = Date.parse('2026-11-27T19:21:00Z');
  const asked: string[] = [];
  const links = new ImportLinks({
    db: w.db,
    state: { get: () => null },
    roots: () => w.roots,
    now: () => imported,
    log: () => {},
    takesDownloads: (d) => d === 'quiet-box',
    tookDownloadsAt: (d) => (d === 'quiet-box' ? opened : null),
    grabbedAt: async (kind, id) => (asked.push(`${kind} ${id}`), id === 'EARLY' ? grabbed : id === 'LATE' ? opened + 60_000 : null),
  });
  const copyOnto = (name: string) => {
    const a = w.download(`${name}.mkv`);
    const to = path.join(w.other, 'Movies', 'Other (2002)', `${name}.mkv`);
    fs.copyFileSync(a, to);
    return { to, a };
  };
  const early = copyOnto('Early');
  const late = copyOnto('Late');
  const unknown = copyOnto('Unknown');
  // An import onto the disk linked after it took downloads: from then on a copy is not read as an older grab by its time
  // alone (the rule for rows stored before the grab was asked), so the grab time read here is what names it.
  w.db.prepare("INSERT INTO import_links (at, kind, lib_disk, src_disk, result, bytes, cause, viewing, why) VALUES (?, 'movie', 'quiet-box', 'quiet-box', 'linked', NULL, NULL, 0, NULL)").run(opened + 30 * 60_000);
  const ev = (f: { to: string; a: string }, id: string) => ({ ...w.event('movie', f.to, f.a), files: { library: f.to, download: f.a, downloadId: id } });
  await links.record([ev(early, 'EARLY'), ev(late, 'LATE'), ev(unknown, 'NOT-IN-HISTORY')]);
  const p = links.summary(imported);
  assert.deepEqual(p.rows.map((r) => r.cause), [null, CAUSE.grabbedBefore, CAUSE.unnamed, CAUSE.unnamed]);
  assert.deepEqual(asked, ['movie EARLY', 'movie LATE', 'movie NOT-IN-HISTORY']);
  // Grabbed after the disk took downloads, or a grab time not known: no cause, still marked ("could not find out").
  assert.deepEqual(importsLine(p)!.broken, ['2 import(s) copied across disks with no known cause']);
  assert.match(importsSection(p), /film disk 2 ← Main: copied 0\.0 GB \(downloaded before this disk took downloads\)/);
  const { diskGate } = await import('../src/system/stagec.ts');
  const g = diskGate({ slug: 'quiet-box', kind: 'first', anchor: opened, lastBroken: null, now: imported, rows: { log: [], imports: p.rows.slice(0, 2) } });
  assert.doesNotMatch(g.missing.join('; '), /no known cause/, "an import grabbed before the disk took downloads does not hold the next disk");
});

test('a disk took downloads when its stage (b) or (c) turn-on was done, and not before', async () => {
  const { diskTookDownloadsAt } = await import('../src/system/placementstage.ts');
  const mem = new Map<string, unknown>([
    ['placement.stageB', { slug: 'two', phase: 'done', since: 100 }],
    ['placement.stageC', { three: { phase: 'done', since: 300, asked: 200, joinedAt: 250 }, four: { phase: 'opening', since: 400, asked: 350 } }],
  ]);
  const get = <T,>(k: string) => (mem.get(k) as T) ?? null;
  assert.equal(diskTookDownloadsAt('two', get), 100);
  assert.equal(diskTookDownloadsAt('three', get), 250);
  assert.equal(diskTookDownloadsAt('four', get), null);
  assert.equal(diskTookDownloadsAt('main', get), null);
  mem.set('placement.stageB', { slug: 'two', phase: 'applying', since: 100 });
  assert.equal(diskTookDownloadsAt('two', get), null);
});

test('a copy onto a disk in its first day of downloads, before any import onto it linked, reads as downloaded before; later ones stay marked', async () => {
  const { diskGate } = await import('../src/system/stagec.ts');
  const db = openDb(':memory:');
  const roots = { main: '/Users/someone/Main', extra: [{ slug: 'two', root: '/Users/someone/Two' }] };
  const opened = Date.parse('2026-11-27T16:41:30Z');
  const links = new ImportLinks({ db, state: { get: () => null }, roots: () => roots, now: () => opened + 5 * 3_600_000, log: () => {}, tookDownloadsAt: (d) => (d === 'two' ? opened : null) });
  const row = (at: number, result: string, cause: string | null, src = 'main') =>
    db.prepare('INSERT INTO import_links (at, kind, lib_disk, src_disk, result, bytes, cause, viewing, why) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)').run(at, 'movie', 'two', src, result, result === 'copied' ? 1 : null, cause);
  // A row stored before the grab's read existed: the 19:21 copy, 2 h 40 min after the disk took downloads, nothing linked yet.
  // (The canary linked before the disk took downloads does not count as its first link.)
  row(opened - 70_000, 'linked', null, 'two');
  row(Date.parse('2026-11-27T19:21:00Z'), 'copied', CAUSE.unnamed);
  let p = links.summary();
  assert.deepEqual(p.rows.map((r) => r.cause), [null, CAUSE.grabbedBefore]);
  assert.deepEqual(importsLine(p)!.broken, []);
  let g = diskGate({ slug: 'two', kind: 'first', anchor: opened, lastBroken: null, now: opened + 5 * 3_600_000, rows: { log: [], imports: links.rowsSince(opened) } });
  assert.doesNotMatch(g.missing.join('; '), /no known cause/);
  // Once an import onto it linked, a copy after it has no known cause; and one more than a day after it opened, neither.
  row(opened + 4 * 3_600_000, 'linked', null, 'two');
  row(opened + 4.5 * 3_600_000, 'copied', CAUSE.unnamed);
  row(opened + 25 * 3_600_000, 'copied', CAUSE.unnamed);
  p = links.summary(opened + 26 * 3_600_000);
  assert.deepEqual(p.rows.map((r) => r.cause), [null, CAUSE.grabbedBefore, null, CAUSE.unnamed, CAUSE.unnamed]);
  assert.deepEqual(importsLine(p)!.broken, ['2 import(s) copied across disks with no known cause']);
  g = diskGate({ slug: 'two', kind: 'first', anchor: opened, lastBroken: null, now: opened + 26 * 3_600_000, rows: { log: [], imports: links.rowsSince(opened) } });
  assert.match(g.missing.join('; '), /2 imports onto it copied with no known cause/);
});
