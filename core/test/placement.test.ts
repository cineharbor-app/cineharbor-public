import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickDisk, placementSaid, type PlaceDisk } from '../src/system/placement.ts';

const TB = 1e12;
const GB = 1e9;
const disk = (slug: string, o: Partial<PlaceDisk> = {}): PlaceDisk => ({ slug, mounted: true, busy: null, warned: false, sizeBytes: 16 * TB, freeBytes: 4 * TB, ...o });

test('a new title goes to the library disk with the most free room', () => {
  const p = pickDisk([disk('main', { freeBytes: 3 * TB }), disk('big', { freeBytes: 9 * TB }), disk('other', { freeBytes: 5 * TB })], 'movie');
  assert.equal(p.slug, 'big');
  assert.equal(p.fallback, undefined);
});

test('a disk that is not connected is never chosen, however much room its empty folder shows', () => {
  const p = pickDisk([disk('main', { freeBytes: 2 * TB }), disk('big', { mounted: false, freeBytes: 400 * TB })], 'tv');
  assert.equal(p.slug, 'main');
  assert.deepEqual(p.skipped, [{ slug: 'big', why: 'not connected' }]);
});

test('a disk below the room kept free (a tenth, at least 200 GB) is skipped', () => {
  // 16 TB keeps 1.6 TB free: 1.65 TB less a 60 GB show is under it.
  const p = pickDisk([disk('main', { freeBytes: 1.65 * TB }), disk('next', { freeBytes: 0.85 * TB, sizeBytes: 8 * TB })], 'tv');
  assert.equal(p.slug, 'main', 'with a fallback, not by being chosen');
  assert.equal(p.fallback, 'no disk can take it');
  assert.deepEqual(p.skipped.map((s) => s.why), ['below the room kept free', 'below the room kept free']);
  // A small main disk keeps its 200 GB.
  assert.equal(pickDisk([disk('main', { sizeBytes: 1 * TB, freeBytes: 230 * GB })], 'movie').fallback, undefined);
});

test('a small fast disk (an extra disk under 8 TB) is not filled automatically, even with the most room', () => {
  const p = pickDisk([disk('main', { freeBytes: 2 * TB }), disk('fast-ssd', { sizeBytes: 4 * TB, freeBytes: 3.9 * TB })], 'movie');
  assert.equal(p.slug, 'main');
  assert.equal(p.fallback, undefined);
  assert.deepEqual(p.skipped, [{ slug: 'fast-ssd', why: 'small fast disk' }]);
  // An 8 TB hard disk, whose volume is a little under 8e12 bytes, is not taken for one.
  assert.equal(pickDisk([disk('main', { freeBytes: 2 * TB }), disk('eight', { sizeBytes: 7.9 * TB, freeBytes: 6 * TB })], 'movie').slug, 'eight');
});

test('a disk that is busy (disconnected on purpose, renamed, moved) or warned about is skipped; none left means Main, as before', () => {
  const p = pickDisk(
    [disk('main', { mounted: false }), disk('a', { busy: 'disconnected', freeBytes: 9 * TB }), disk('b', { busy: 'being renamed' }), disk('c', { warned: true }), disk('d', { freeBytes: null })],
    'movie',
  );
  assert.equal(p.slug, 'main');
  assert.equal(p.fallback, 'no disk can take it');
  assert.deepEqual(p.skipped.map((s) => s.why), ['not connected', 'disconnected', 'being renamed', 'health warning', 'space not read']);
  assert.match(placementSaid('movie', p), /^New title: film placed on main \(no disk can take it; others: main not connected, a disconnected/);
});

test('a tie goes to Main, then to the first disk in the stored order', () => {
  assert.equal(pickDisk([disk('main'), disk('a'), disk('b')], 'movie').slug, 'main');
  assert.equal(pickDisk([disk('main', { freeBytes: 2 * TB }), disk('a'), disk('b')], 'movie').slug, 'a');
});

test('what recent adds are counted for is taken off a disk’s free room', () => {
  const tally = new Map([['big', 3 * TB]]);
  assert.equal(pickDisk([disk('main', { freeBytes: 5 * TB }), disk('big', { freeBytes: 6 * TB })], 'movie', tally).slug, 'main');
});

test('the log line names disks by slug and their free room, never a title', () => {
  const p = pickDisk([disk('main', { freeBytes: 3 * TB }), disk('big', { freeBytes: 9 * TB }), disk('gone', { mounted: false })], 'tv');
  assert.equal(placementSaid('tv', p), 'New title: show placed on big (most free: 9000 GB; others: main 3000 GB, gone not connected)');
});

// --- Through LibraryDisks: the setting, the reads right before, the tally, the folder, the record.

async function rig(o: { newItemsDisk?: string; free?: Record<string, number>; size?: Record<string, number>; mounted?: (p: string) => boolean; exists?: (p: string) => boolean; state?: Record<string, unknown>; makeFails?: string[] } = {}) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>(Object.entries(o.state ?? {}));
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let st = {
    libraryRoot: '/srv/main/CineHarbor',
    libraryDisks: [
      { slug: 'big', name: 'Big', root: '/srv/big/CineHarbor' },
      { slug: 'other', name: 'Other', root: '/srv/other/CineHarbor' },
    ],
    newItemsDisk: o.newItemsDisk ?? 'auto',
  };
  const settings = { get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) };
  const logs: string[] = [];
  const made: string[] = [];
  const stack = { holds: () => [], engines: () => ({}) };
  const d = new LibraryDisks(settings as never, stack as never, state as never, (m) => void logs.push(m), { ensure: async () => {}, scan: async () => {} });
  const slugOf = (p: string) => /^\/srv\/([^/]+)/.exec(p)?.[1] ?? '?';
  const reads: string[] = [];
  Object.assign(d as unknown as Record<string, unknown>, {
    mounted: o.mounted ?? (() => true),
    exists: o.exists ?? (() => true),
    space: (root: string) => {
      reads.push(slugOf(root));
      const s = slugOf(root);
      return { size: o.size?.[s] ?? 16 * TB, free: o.free?.[s] ?? 4 * TB };
    },
    makeDir: (dir: string) => {
      if (o.makeFails?.includes(slugOf(dir))) throw new Error('disk_missing');
      made.push(dir);
    },
  });
  return { d, mem, logs, made, reads, settings };
}

test('Automatic puts a new film on the disk with the most room, logs why, and keeps the choice for State now', async () => {
  const r = await rig({ free: { main: 3 * TB, big: 9 * TB, other: 5 * TB } });
  assert.equal(r.d.newItemsFolder('movie'), '/disks/big/Movies');
  assert.deepEqual(r.logs, ['New title: film placed on big (most free: 9000 GB; others: main 3000 GB, other 5000 GB)']);
  const rec = r.mem.get('disks.placement') as { last: { slug: string; kind: string; mode: string }[] };
  assert.deepEqual(rec.last.map((x) => [x.kind, x.slug, x.mode]), [['movie', 'big', 'auto']]);
});

test('free room is read afresh at each add, not kept from the one before', async () => {
  const free = { main: 3 * TB, big: 9 * TB, other: 5 * TB };
  const r = await rig({ free });
  r.d.newItemsFolder('movie');
  const after = r.reads.length;
  free.big = 1 * TB;
  assert.equal(r.d.newItemsFolder('movie'), '/disks/other/Movies');
  assert.ok(r.reads.length > after);
});

test('two adds in a row are spread by what the first is counted for, not piled on one disk', async () => {
  // 'big' is 40 GB ahead of 'other': one show (60 GB counted) is enough to turn the next one to 'other'.
  const r = await rig({ free: { main: 3 * TB, big: 5.04 * TB, other: 5 * TB } });
  assert.equal(r.d.newItemsFolder('tv'), '/disks/big/TV');
  assert.equal(r.d.newItemsFolder('tv'), '/disks/other/TV');
});

test('Automatic skips a disk that is not connected, and with none that can take it goes to Main', async () => {
  const r = await rig({ free: { main: 3 * TB, big: 9 * TB, other: 5 * TB }, mounted: (p) => !p.includes('/big') });
  assert.equal(r.d.newItemsFolder('movie'), '/disks/other/Movies');
  const none = await rig({ free: { main: 100 * GB, big: 100 * GB, other: 100 * GB } });
  assert.equal(none.d.newItemsFolder('movie'), '/data/Movies');
  assert.match(none.logs[0], /^New title: film placed on main \(no disk can take it; /);
});

test('Automatic skips a disk disconnected on purpose, one being renamed, and one a move is filling', async () => {
  const free = { main: 3 * TB, big: 9 * TB, other: 5 * TB };
  const away = await rig({ free, state: { 'disks.disconnected': { slug: 'big', name: 'Big', at: 1, stage: 'stopped' } } });
  assert.equal(away.d.newItemsFolder('movie'), '/disks/other/Movies');
  const renaming = await rig({ free, state: { 'disks.rename': { phase: 'renaming', which: 'big' } } });
  assert.equal(renaming.d.newItemsFolder('movie'), '/disks/other/Movies');
  const renamed = await rig({ free, state: { 'disks.rename': { phase: 'done', which: 'big' } } });
  assert.equal(renamed.d.newItemsFolder('movie'), '/disks/big/Movies', 'a rename that ended does not hold the disk back');
  const moving = await rig({ free, state: { 'disks.moves': [{ id: 'm', kind: 'movie', ids: [1], to: 'big', startedAt: 1 }] } });
  assert.equal(moving.d.newItemsFolder('movie'), '/disks/other/Movies');
});

test('a missing Movies folder on the chosen disk is made by the disk-aware way, and a disk where it cannot be made is passed over', async () => {
  const r = await rig({ free: { main: 3 * TB, big: 9 * TB, other: 5 * TB }, exists: () => false, makeFails: ['big'] });
  assert.equal(r.d.newItemsFolder('movie'), '/disks/other/Movies');
  assert.deepEqual(r.made, ['/srv/other/CineHarbor/Movies']);
});

test('Main and a chosen disk put new titles where they did before, with no read of any disk', async () => {
  const main = await rig({ newItemsDisk: 'main', free: { big: 9 * TB } });
  assert.equal(main.d.newItemsFolder('movie'), '/data/Movies');
  assert.equal(main.d.newItemsFolder('tv'), '/data/TV');
  const fixed = await rig({ newItemsDisk: 'other', free: { big: 9 * TB } });
  assert.equal(fixed.d.newItemsFolder('tv'), '/disks/other/TV');
  const dangling = await rig({ newItemsDisk: 'gone' });
  assert.equal(dangling.d.newItemsFolder('movie'), '/data/Movies');
  assert.deepEqual([...main.reads, ...fixed.reads, ...dangling.reads], []);
  assert.deepEqual([...main.logs, ...fixed.logs], []);
});

test('"Automatic" can be chosen, and a disk taken out leaves it as it is', async () => {
  const r = await rig({ newItemsDisk: 'main' });
  r.d.setNewItemsDisk('auto');
  assert.equal(r.settings.get().newItemsDisk, 'auto');
  assert.throws(() => r.d.setNewItemsDisk('nope'), /disk_not_found/);
});

test('an episode or a new season of a show already in the library never asks where to put it: the show keeps its own folder', async () => {
  const { addShow, addMovie, setNewItemsRoot } = await import('../src/engines/library.ts');
  let asked = 0;
  setNewItemsRoot((kind) => (asked++, `/disks/big/${kind === 'movie' ? 'Movies' : 'TV'}`));
  const posts: unknown[] = [];
  const e = {
    sonarr: { get: async (p: string) => (p === '/series' ? [{ id: 7, title: 'S', year: 2020, tvdbId: 42, path: '/data/TV/S' }] : []), post: async (_p: string, b: unknown) => (posts.push(b), b) },
    radarr: { get: async (p: string) => (p.startsWith('/movie?tmdbId=') ? [{ id: 3, title: 'M', year: 2020, tmdbId: 9, path: '/data/Movies/M' }] : []), post: async (_p: string, b: unknown) => (posts.push(b), b) },
  };
  const s = await addShow(e as never, 42, 'latestSeason');
  assert.equal(s.path, '/data/TV/S');
  const m = await addMovie(e as never, 9);
  assert.equal(m.path, '/data/Movies/M');
  assert.equal(asked, 0);
  assert.deepEqual(posts, []);
  setNewItemsRoot((kind) => `/data/${kind === 'movie' ? 'Movies' : 'TV'}`);
});

test('State now says where new titles go and, in Automatic, the last choice with its time', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const now = Date.parse('2026-11-26T12:00:00Z');
  const mem = new Map<string, unknown>([['disks.placement', { last: [{ at: now - 5 * 60_000, kind: 'tv', slug: 'big', mode: 'auto', free: 9e12 }] }]]);
  const lines = stateNow({ now, get: <T>(k: string) => (mem.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, newItemsDisk: { mode: 'auto', slugs: ['big'] } });
  const l = lines.find((x) => x.machine === 'Placement')!;
  assert.equal(l.state, 'automatic (the disk with the most room)');
  assert.equal(l.since, new Date(now - 5 * 60_000).toISOString());
  assert.equal(l.detail, 'last: show on big 5 min ago (most free: 9000 GB)');
  assert.deepEqual(l.broken, []);
  // A chosen disk that is no longer a library disk is marked: new titles go to Main without anybody choosing it.
  const gone = stateNow({ now, get: () => null, holds: [], engines: { phase: 'ready' }, newItemsDisk: { mode: 'old', slugs: ['big'] } }).find((x) => x.machine === 'Placement')!;
  assert.equal(gone.broken!.length, 1);
});

test('the report lists the last automatic choices with what was skipped and why, by disk slug only', async () => {
  const { placementSection } = await import('../src/system/placement.ts');
  const at = Date.parse('2026-11-26T12:00:00Z');
  const text = placementSection('auto', { last: [{ at, kind: 'movie', slug: 'main', mode: 'auto', free: null, fallback: 'no disk can take it', skipped: [{ slug: 'big', why: 'not connected' }] }] });
  assert.equal(text, 'new titles: automatic (the disk with the most room)\n  2026-11-26T12:00:00.000Z film → main (no disk can take it); skipped: big not connected');
  assert.match(placementSection('main', null), /no title placed automatically yet/);
});
