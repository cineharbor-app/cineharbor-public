import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HEBREW, siteSeedingDetail, smallerSize, summarize } from '../src/system/shrink.ts';

test('HEBREW protects dubbed and Israeli releases, not ordinary titles', () => {
  for (const n of ['Toy.Story.2.DVDRiP.HEBREW.DUBBED.avi', 'Shrek.DVDRip.HebDub.avi', 'Kupa.Rashit.S05.1080p.WEB-DL.H.264-HebTV', 'The Lion King.Heb.Dub.avi', 'Checkout.S04.1080p-Yehudos']) assert.ok(HEBREW.test(n), n);
  for (const n of ['Hebrews.Story.2020.mkv', 'Fight Club (1999) 2160p', 'Theban.Plays.mkv']) assert.equal(HEBREW.test(n), false, n);
});

test('smallerSize by resolution', () => {
  assert.ok(smallerSize(2160) > smallerSize(1080));
});

test('summarize lists categories with savings', () => {
  const s = summarize({ at: 'x', tookSeconds: 1, disk: null, breakdown: [], protectedCount: 2, notes: [], categories: [{ key: 'leftovers', kind: 'lossless', saving: 2e9, items: [{ title: 'junk', bytes: 2e9, saving: 2e9 }] }] });
  assert.match(s, /leftovers \[lossless\]: 1 items, frees 2\.0 GB/);
  assert.match(s, /junk/);
});

// ---- One library disk at a time (Settings → "How much space does the library need?", docs/STATE-MACHINES.md 6.9) ----

const GB = 1e9;
/**
 * Two library disks in temp folders (the main one, and "fast" at /disks/fast inside the engines), the engines' lists
 * as given, and the Mac's list of disks with `free` bytes on each. `m` is the store.
 */
async function twoDisks(o: { movies?: unknown[]; series?: unknown[]; torrents?: unknown[]; free?: Record<string, number>; stored?: [string, unknown][]; fastMounted?: boolean; plays?: unknown[] | null; mainIsFile?: boolean; fastDownloads?: 'on' } = {}) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { LibraryShrink } = await import('../src/system/shrink.ts');
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-shrink2-'));
  const main = path.join(base, 'main', 'CineHarbor');
  const fast = path.join(base, 'fast', 'CineHarbor');
  for (const r of [main, fast]) for (const f of ['Movies', 'TV', '.downloads']) fs.mkdirSync(path.join(r, f), { recursive: true });
  if (o.fastMounted === false) fs.rmSync(fast, { recursive: true, force: true });
  // A disk that cannot be read as a folder (it went away under the analysis): its root is a file.
  if (o.mainIsFile) {
    fs.rmSync(main, { recursive: true, force: true });
    fs.writeFileSync(main, '');
  }
  // Each download's folder is there, as qBittorrent lists it.
  for (const t of (o.torrents ?? []) as { name: string }[]) fs.mkdirSync(path.join(main, '.downloads', t.name), { recursive: true });
  const disks = [{ slug: 'fast', name: 'Fast SSD', root: fast, ...(o.fastDownloads ? { downloads: o.fastDownloads } : {}) }];
  registerLibraryDisks(() => disks);
  const m = new Map<string, unknown>(o.stored ?? []);
  const state = { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
  const lists: Record<string, unknown[]> = { '/movie': o.movies ?? [], '/series': o.series ?? [] };
  const arr = (p: string) => ({ get: async (q: string) => (q.startsWith('/episodefile') ? [] : (lists[q] ?? [])) });
  const stack = { engines: () => ({ qbit: { torrents: async () => o.torrents ?? [], trackers: async () => [] }, sonarr: arr('tv'), radarr: arr('movie') }) };
  const logs: string[] = [];
  const settings = { get: () => ({ libraryRoot: main, libraryDisks: disks }) };
  const shrink = new LibraryShrink(state as never, settings as never, { get: () => ({}) } as never, stack as never, (l) => logs.push(l));
  if (o.plays !== undefined) (shrink as unknown as { playingNow: () => Promise<unknown[] | null> }).playingNow = async () => o.plays ?? null;
  const free = o.free ?? {};
  (shrink as unknown as { listDisks: () => Promise<unknown[]> }).listDisks = async () => [
    { name: 'Library Disk', mountPoint: path.join(base, 'main'), external: true, sizeBytes: 16e12, usedBytes: 9e12, availableBytes: free.main ?? 7e12 },
    { name: 'Fast SSD', mountPoint: path.join(base, 'fast'), external: true, sizeBytes: 4e12, usedBytes: 1e12, availableBytes: free.fast ?? 3e12 },
  ];
  const run = async (disk?: string) => {
    shrink.start(disk);
    for (let i = 0; i < 300 && shrink.get(disk).running; i++) await new Promise((r) => setTimeout(r, 10));
    return shrink.get(disk);
  };
  const done = () => fs.rmSync(base, { recursive: true, force: true });
  return { shrink, run, m, logs, done, main, fast };
}
const movie = (id: number, title: string, where: string, gb: number, extra: Record<string, unknown> = {}) => ({
  id, title, hasFile: true, path: `${where}/Movies/${title}`, sizeOnDisk: gb * GB,
  movieFile: { relativePath: `${title}.mkv`, size: gb * GB, quality: { quality: { resolution: 1080, name: 'Bluray-1080p' } } }, ...extra,
});
const show = (id: number, title: string, where: string, gb: number) => ({ id, title, path: `${where}/TV/${title}`, statistics: { sizeOnDisk: gb * GB } });
const titlesOf = (r: { result: { categories: { key: string; items: { title: string }[] }[] } | null }, key: string) => (r.result?.categories.filter((c) => c.key === key).flatMap((c) => c.items.map((i) => i.title)) ?? []).sort();

test('each library disk keeps its own last analysis, and the main disk’s is the one from before this change', async () => {
  const before = { at: '2026-11-01T10:00:00Z', tookSeconds: 60, disk: { name: 'Library Disk', mount: '/x', sizeBytes: 1, usedBytes: 1 }, breakdown: [], categories: [], protectedCount: 0, notes: [] };
  const x = await twoDisks({ movies: [movie(2, 'Fast Big', '/disks/fast', 40)], stored: [['shrink.analysis', before]] });
  try {
    assert.equal(x.shrink.get('main').result?.at, before.at, 'the stored result of the main disk is still shown');
    assert.equal(x.shrink.get('fast').result, null);
    const fast = await x.run('fast');
    assert.equal(fast.result?.disk?.slug, 'fast');
    assert.equal(x.shrink.get('main').result?.at, before.at, 'analysing another disk does not replace it');
    assert.equal(x.shrink.get().result?.at, before.at, 'no disk named: the main one');
  } finally {
    x.done();
  }
});

test('where another library disk has room, a group says what could move there: its free space less the 30 GB margin and what running and waiting moves bring there; a title moved is not counted again', async () => {
  const x = await twoDisks({
    movies: [movie(1, 'Forty', '/data', 40), movie(2, 'Thirty', '/data', 30), movie(3, 'Waiting', '/data', 15), movie(4, 'Ten', '/data', 10)],
    free: { fast: 100 * GB },
    stored: [
      ['disks.moves', [{ id: 'm1', kind: 'tv', ids: [99], to: 'fast', bytes: 20 * GB, startedAt: 1 }]],
      // A move tapped during a viewing, written down for after it: it will bring "Waiting" (15 GB) there.
      ['viewing.after', [{ id: 'v1', job: 'move', kind: 'movie', ids: [3], to: 'fast', at: 1 }]],
    ],
  });
  try {
    const r = await x.run('main');
    const move = r.result?.categories.filter((c) => c.key === 'moveTo') ?? [];
    assert.equal(move.length, 1);
    assert.equal(move[0].kind, 'move');
    assert.deepEqual(move[0].to, { slug: 'fast', name: 'Fast SSD', roomBytes: 35 * GB });
    // 100 - 30 - 20 - 15 = 35 GB: the biggest that fit, one after the other.
    assert.deepEqual(move[0].items.map((i) => i.title), ['Thirty']);
    assert.equal(move[0].saving, 30 * GB);
    assert.deepEqual(titlesOf(r, 'oversized'), ['Forty'], 'the title that could move is not counted again as a smaller copy');
    // The order: nothing lost first (what goes, then what moves), then smaller copies, then archive.
    const kinds = (r.result?.categories ?? []).map((c) => c.kind);
    assert.ok(kinds.indexOf('move') > kinds.lastIndexOf('lossless') && kinds.indexOf('move') < kinds.indexOf('replace'), kinds.join(','));
  } finally {
    x.done();
  }
});

test('a waiting move of a title that plays counts toward the other disk too, and a disk with no room beyond the margin, or not connected, gets no group', async () => {
  const waits = [['disks.moveWaits', [{ id: 'w1', kind: 'movie', ids: [2], titles: ['Thirty'], to: 'fast', at: 1, tv: 'Den TV', clearSince: null }]]] as [string, unknown][];
  const tight = await twoDisks({ movies: [movie(1, 'Ten', '/data', 10), movie(2, 'Thirty', '/data', 30)], free: { fast: 65 * GB }, stored: waits });
  try {
    // 65 - 30 - 30 = 5 GB: not even the ten fits.
    assert.deepEqual((await tight.run('main')).result?.categories.filter((c) => c.key === 'moveTo'), []);
  } finally {
    tight.done();
  }
  const away = await twoDisks({ movies: [movie(1, 'Ten', '/data', 10)], fastMounted: false });
  try {
    assert.deepEqual((await away.run('main')).result?.categories.filter((c) => c.key === 'moveTo'), []);
  } finally {
    away.done();
  }
});

test('a Hebrew-dubbed title is never suggested to go or to be replaced; moving it loses nothing, so it may move', async () => {
  const dub = movie(1, 'Dubbed', '/data', 30, { movieFile: { relativePath: 'Dubbed.HEBREW.DUBBED.mkv', size: 30 * GB, quality: { quality: { resolution: 1080 } } } });
  const x = await twoDisks({ movies: [dub], free: { fast: 1e12 } });
  try {
    const r = await x.run('main');
    for (const key of ['oversized', 'watchedMovies', 'moviesTo1080']) assert.deepEqual(titlesOf(r, key), [], key);
    assert.deepEqual(titlesOf(r, 'moveTo'), ['Dubbed']);
  } finally {
    x.done();
  }
});

test('the log of an analysis names its disk and counts what could move, naming none of those titles', async () => {
  const x = await twoDisks({ movies: [movie(1, 'A Secret Film', '/data', 30)], free: { fast: 1e12 } });
  try {
    await x.run('main');
    const said = x.logs.find((l) => l.startsWith('Library size analysis ('));
    assert.ok(said, x.logs.join('\n'));
    assert.match(said!, /Library Disk/);
    assert.match(said!, /moveTo → Fast SSD \[move\]: 1 items, frees 30\.0 GB/);
    assert.doesNotMatch(said!, /A Secret Film/);
  } finally {
    x.done();
  }
});

test('a disk that is not connected is refused as offline, an unknown one as not found; one analysis at a time, whichever disk', async () => {
  const away = await twoDisks({ fastMounted: false });
  try {
    assert.equal((await away.run('fast')).error, 'library_offline');
    assert.equal((await away.run('nowhere')).error, 'disk_not_found');
  } finally {
    away.done();
  }
  const x = await twoDisks({ movies: [movie(1, 'Ten', '/data', 10)] });
  try {
    x.shrink.start('main');
    x.shrink.start('fast');
    assert.equal(x.shrink.get('fast').running, true, 'the running analysis is said on every disk');
    assert.equal(x.shrink.get('fast').disk, 'main', 'and which disk it is for');
    for (let i = 0; i < 300 && x.shrink.get().running; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(x.shrink.get('fast').result, null, 'the second tap started nothing');
  } finally {
    x.done();
  }
});

test('the routes take the disk to analyse and to read; with none, the main disk as before', async () => {
  const Fastify = (await import('fastify')).default;
  const { migrateRoutes } = await import('../src/routes/migrate.ts');
  const asked: string[] = [];
  const shrink = { start: (d?: string) => void asked.push(`start ${d ?? '-'}`), get: (d?: string) => (asked.push(`get ${d ?? '-'}`), { running: false, result: null }) };
  const app = Fastify();
  await app.register(migrateRoutes, { migration: {} as never, shrink: shrink as never });
  await app.inject({ method: 'POST', url: '/api/library-size/analyze', payload: { disk: 'fast' } });
  await app.inject({ method: 'POST', url: '/api/library-size/analyze' });
  await app.inject({ method: 'GET', url: '/api/library-size?disk=fast' });
  await app.inject({ method: 'GET', url: '/api/library-size' });
  await app.close();
  assert.deepEqual(asked, ['start fast', 'start main', 'get fast', 'get main']);
});

test('a title on its way to another disk, by a running move or one that waits, is left out of what could move', async () => {
  const x = await twoDisks({
    movies: [movie(1, 'Running', '/data', 30), movie(2, 'Waiting', '/data', 20), movie(3, 'Free', '/data', 10)],
    free: { fast: 1e12 },
    stored: [
      ['disks.moves', [{ id: 'm1', kind: 'movie', ids: [1], to: 'fast', bytes: 30 * GB, startedAt: 1 }]],
      ['disks.moveWaits', [{ id: 'w1', kind: 'movie', ids: [2], titles: ['Waiting'], to: 'fast', at: 1, tv: 'Den TV', clearSince: null }]],
    ],
  });
  try {
    assert.deepEqual(titlesOf(await x.run('main'), 'moveTo'), ['Free']);
  } finally {
    x.done();
  }
});

test('a title that plays now is left out of what could move (its move would wait for the viewing); when what plays cannot be read, nothing is left out and a note says so', async () => {
  const look = [{ player: 'p1', name: 'Den TV', page: { kind: 'movie', id: 1 }, item: { kind: 'movie' } }, { player: 'p2', name: 'Den TV', page: { kind: 'tv', id: 11, season: 1, episode: 2 }, item: { kind: 'episode' } }];
  const x = await twoDisks({ movies: [movie(1, 'Plays', '/data', 30), movie(2, 'Rests', '/data', 20)], series: [show(11, 'Show Plays', '/data', 40)], free: { fast: 1e12 }, plays: look });
  try {
    assert.deepEqual(titlesOf(await x.run('main'), 'moveTo'), ['Rests']);
  } finally {
    x.done();
  }
  const y = await twoDisks({ movies: [movie(1, 'Plays', '/data', 30)], free: { fast: 1e12 }, plays: null });
  try {
    const r = await y.run('main');
    assert.deepEqual(titlesOf(r, 'moveTo'), ['Plays']);
    assert.ok(r.result?.notes.some((n) => /what plays now could not be read/.test(n)), r.result?.notes.join('; '));
  } finally {
    y.done();
  }
});

test('a disk that cannot be read during its analysis fails with a plain reason and the error’s code, never a path, on the card and in the log; the last good result stays', async () => {
  const before = { at: '2026-11-01T10:00:00Z', tookSeconds: 60, disk: null, breakdown: [], categories: [], protectedCount: 0, notes: [] };
  const x = await twoDisks({ mainIsFile: true, stored: [['shrink.analysis', before]] });
  try {
    const r = await x.run('main');
    assert.equal(r.error, 'disk_unreadable: ENOTDIR');
    assert.equal(r.result?.at, before.at);
    const said = x.logs.find((l) => /failed/.test(l)) ?? '';
    assert.match(said, /the disk could not be read; it may have been disconnected \(ENOTDIR\)/);
    assert.doesNotMatch(said, /\//, 'no path in the log');
  } finally {
    x.done();
  }
});

test("space analysis never offers a file of a disk's downloads folder, and each disk counts only the downloads saved on it", async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const x = await twoDisks({
    fastDownloads: 'on',
    torrents: [
      { hash: 'A', name: 'Main.Public.2019', state: 'stalledUP', progress: 1, size: 9 * GB, tracker: 'udp://open.example/announce', save_path: '/data/.downloads', content_path: '/data/.downloads/Main.Public.2019' },
      { hash: 'B', name: 'Fast.Public.2020', state: 'stalledUP', progress: 1, size: 7 * GB, tracker: 'udp://open.example/announce', save_path: '/disks/fast/.disk-downloads', content_path: '/disks/fast/.disk-downloads/Fast.Public.2020' },
    ],
  });
  try {
    // A file no torrent names, in the disk's downloads folder and in Core's own folder; and one in Main's.
    for (const [dir, n] of [[path.join(x.fast, '.disk-downloads'), 'Orphan.On.Fast'], [path.join(x.fast, '.cineharbor'), 'mount-1'], [path.join(x.main, '.downloads'), 'Orphan.On.Main']]) {
      fs.mkdirSync(path.join(dir, n), { recursive: true });
      fs.writeFileSync(path.join(dir, n, 'f.bin'), Buffer.alloc(4096, 1));
    }
    fs.mkdirSync(path.join(x.fast, '.disk-downloads', 'Fast.Public.2020'), { recursive: true });
    const fast = await x.run('fast');
    assert.equal(fast.error, undefined);
    assert.deepEqual(titlesOf(fast, 'leftovers'), [], 'never a file of a disk downloads folder or of Core’s own');
    assert.deepEqual(titlesOf(fast, 'seedingCopies'), ['Fast.Public.2020']);
    const main = await x.run('main');
    assert.deepEqual(titlesOf(main, 'seedingCopies'), ['Main.Public.2019'], "another disk's download is not the main disk's");
    assert.deepEqual(titlesOf(main, 'leftovers'), ['Orphan.On.Main']);
  } finally {
    x.done();
    const { registerLibraryDisks } = await import('../src/notify/imports.ts');
    registerLibraryDisks(() => []);
  }
});

test("the group of a private site's downloads that must keep seeding is in the analysis only when a site is installed", async () => {
  // With no site the page had a group it has no words for: it showed the group's key.
  const { names, useSitesForTest } = await import('../src/sites/index.ts');
  const keysOf = async () => {
    const x = await twoDisks({ movies: [movie(1, 'Forty', '/data', 40)], free: { fast: 100 * GB } });
    try {
      return ((await x.run('main')).result?.categories ?? []).map((c) => c.key as string);
    } finally {
      x.done();
    }
  };
  const none = useSitesForTest([]);
  try {
    const keys = await keysOf();
    assert.ok(keys.includes('tvShows') && keys.includes('oversized'), keys.join(','));
    assert.ok(!keys.includes(names().shrinkSeeding), keys.join(','));
    assert.ok(!keys.some((k) => /private|seeding$/i.test(k) && k !== 'seedingCopies'), keys.join(','));
  } finally {
    none();
  }
  const site = { id: 'alpha', label: 'ALPHA', names: { shrinkSeeding: 'alphaSeeding' }, tracker: () => false, indexer: () => false, definition: () => false, fromSite: async () => false, remembered: () => false };
  const one = useSitesForTest([site as never]);
  try {
    assert.ok((await keysOf()).includes('alphaSeeding'), 'with a site: the group, also when it is empty, as before');
  } finally {
    one();
  }
});
