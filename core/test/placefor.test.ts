import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ESTIMATE_B, RESERVE_MS, placeFor, placeLogLine, reservedOf, type DiskIn } from '../src/system/placement.ts';

const TB = 1e12;
const GB = 1e9;
const disk = (slug: string, o: Partial<DiskIn> = {}): DiskIn => ({ slug, mounted: true, busy: null, warned: false, sizeBytes: 24 * TB, freeBytes: 8 * TB, downloads: 'on', reserved: 0, ...o });

test('a new episode goes to its show’s disk, whatever its room', () => {
  const p = placeFor({ kind: 'tv', origin: 'owner', showDisk: 'two', override: null, disks: [disk('main', { freeBytes: 9 * TB }), disk('two', { freeBytes: 1 * GB })] });
  assert.equal(p.disk, 'two');
  assert.equal(p.why, 'show');
});

test('Organize’s adds and Core’s own adds stay on the main disk', () => {
  const disks = [disk('main', { freeBytes: 3 * TB }), disk('two', { freeBytes: 20 * TB })];
  assert.equal(placeFor({ kind: 'movie', origin: 'organize', showDisk: null, override: null, disks }).disk, 'main');
  assert.equal(placeFor({ kind: 'tv', origin: 'core-own', showDisk: null, override: null, disks }).disk, 'main');
});

test('new films and new shows alike go to the disk with the most room among those that take downloads', () => {
  const disks = [disk('main', { freeBytes: 6 * TB }), disk('two', { freeBytes: 20 * TB })];
  for (const kind of ['movie', 'tv'] as const) {
    const p = placeFor({ kind, origin: 'list', showDisk: null, override: null, disks });
    assert.equal(p.disk, 'two', `${kind}: the design's "films stay on Main" is dropped (L1)`);
    assert.equal(p.why, 'most-room');
  }
  // Main with more room takes it.
  assert.equal(placeFor({ kind: 'movie', origin: 'owner', showDisk: null, override: null, disks: [disk('main', { freeBytes: 21 * TB }), disk('two', { freeBytes: 20 * TB })] }).disk, 'main');
});

test('a disk whose downloads are not on, the small fast disk, and a disk not connected or busy are never chosen', () => {
  const p = placeFor({
    kind: 'tv',
    origin: 'owner',
    showDisk: null,
    override: null,
    disks: [
      disk('main', { freeBytes: 3 * TB }),
      disk('three', { downloads: 'off', freeBytes: 23 * TB }),
      disk('closed', { downloads: 'closed', freeBytes: 23 * TB }),
      disk('drain', { downloads: 'draining', freeBytes: 23 * TB }),
      disk('fast', { sizeBytes: 4 * TB, freeBytes: 3.9 * TB }),
      disk('gone', { mounted: false, freeBytes: 23 * TB }),
      disk('moving', { busy: 'a move to it', freeBytes: 23 * TB }),
    ],
  });
  assert.equal(p.disk, 'main');
  assert.deepEqual(p.skipped.map((s) => s.why), ['downloads off', 'downloads closed', 'downloads draining', 'small fast disk', 'not connected', 'a move to it']);
});

test('his chosen disk is used while it can take it; else the most room decides', () => {
  const disks = [disk('main', { freeBytes: 3 * TB }), disk('two', { freeBytes: 20 * TB })];
  const main = placeFor({ kind: 'movie', origin: 'owner', showDisk: null, override: 'main', disks });
  assert.deepEqual([main.disk, main.why], ['main', 'override']);
  const full = placeFor({ kind: 'movie', origin: 'owner', showDisk: null, override: 'main', disks: [disk('main', { freeBytes: 2.4 * TB }), disk('two', { freeBytes: 20 * TB })] });
  assert.deepEqual([full.disk, full.why], ['two', 'most-room'], 'Main under its tenth is not eligible, whatever he chose');
});

test('no disk with room is no placement, and the disks not read means no placement, never a guess', () => {
  const full = placeFor({ kind: 'tv', origin: 'list', showDisk: null, override: null, disks: [disk('main', { freeBytes: 2.4 * TB }), disk('two', { freeBytes: 2.5 * TB })] });
  assert.deepEqual([full.disk, full.why], [null, 'no-room']);
  assert.deepEqual(placeFor({ kind: 'tv', origin: 'list', showDisk: null, override: null, disks: null }).why, 'no-disk-known');
  const unread = placeFor({ kind: 'tv', origin: 'list', showDisk: null, override: null, disks: [disk('main', { freeBytes: null }), disk('two', { sizeBytes: null })] });
  assert.deepEqual([unread.disk, unread.why], [null, 'no-disk-known']);
});

test('the bytes still to come of a disk’s torrents and its recent homes count as reserved; once queued, the torrent’s own bytes take over', () => {
  const now = 10 * RESERVE_MS;
  const diskOf = (p: string) => (p.startsWith('/data') ? 'main' : p.startsWith('/disks/two') ? 'two' : null);
  const torrents = [
    { save_path: '/disks/two/.disk-downloads', amount_left: 40 * GB, progress: 0.5 },
    { save_path: '/disks/two/.disk-downloads', amount_left: 0, progress: 1 },
    { save_path: '/data/.downloads', amount_left: 10 * GB, progress: 0.1 },
    { save_path: '/somewhere', amount_left: 99 * GB, progress: 0 },
  ];
  const homes = [
    { at: now - 60_000, slug: 'two', kind: 'tv' as const, engineId: 7 },
    { at: now - 60_000, slug: 'two', kind: 'movie' as const, engineId: 8 },
    { at: now - RESERVE_MS - 1, slug: 'main', kind: 'tv' as const, engineId: 9 },
  ];
  const r = reservedOf(torrents, diskOf, homes, { movie: new Set([8]), tv: new Set() }, now);
  assert.equal(r.get('two'), 40 * GB + ESTIMATE_B.tv, 'the queued film counts by its torrent only');
  assert.equal(r.get('main'), 10 * GB, 'a home older than six hours counts no more');
  // Queues not read: every recent home counts (more, never less).
  assert.equal(reservedOf(torrents, diskOf, homes, null, now).get('two'), 40 * GB + ESTIMATE_B.tv + ESTIMATE_B.movie);
  // A disk whose room is eaten by what is reserved is not chosen.
  const p = placeFor({ kind: 'movie', origin: 'owner', showDisk: null, override: null, disks: [disk('main', { freeBytes: 6 * TB }), disk('two', { freeBytes: 7 * TB, reserved: 4 * TB })] });
  assert.equal(p.disk, 'main');
  assert.match(placeLogLine({ at: Date.parse('2026-12-14T10:00:00Z'), kind: 'movie', origin: 'owner', disk: 'main', why: 'most-room', room: p.room, reserved: 0 }, () => 'disk 2'), /^2026-12-14T10:00Z film → Main|^2026-12-14T10:00Z film → disk 2/);
});

// --- Through LibraryDisks: the gate, the tag, the flight, the list not read.

async function rig(o: { stage?: string | null; diskDownloads?: boolean; disks?: Record<string, unknown>[]; free?: Record<string, number>; torrents?: () => Promise<unknown[]>; newItemsDisk?: string } = {}) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>(o.stage ? [['placement.stage', { stage: o.stage, since: 1, by: 'upgrade' }]] : []);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let st = {
    libraryRoot: '/srv/main/CineHarbor',
    libraryDisks: o.disks ?? [
      { slug: 'two', name: 'Two', root: '/srv/two/CineHarbor', downloads: 'on', parked: null },
      { slug: 'three', name: 'Three', root: '/srv/three/CineHarbor' },
    ],
    newItemsDisk: o.newItemsDisk ?? 'auto',
    diskDownloads: o.diskDownloads ?? true,
  };
  const settings = { get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) };
  const logs: string[] = [];
  const engines = {
    qbit: { torrents: o.torrents ?? (async () => [{ hash: 'a', save_path: '/data/.downloads', amount_left: 0, progress: 1, state: 'uploading' }]) },
    radarr: { get: async () => ({ records: [] }) },
    sonarr: { get: async () => ({ records: [] }) },
  };
  const stack = { holds: () => [], engines: () => engines };
  const d = new LibraryDisks(settings as never, stack as never, state as never, (m) => void logs.push(m), { ensure: async () => {}, scan: async () => {} });
  const slugOf = (p: string) => /^\/srv\/([^/]+)/.exec(p)?.[1] ?? '?';
  Object.assign(d as unknown as Record<string, unknown>, {
    mounted: () => true,
    exists: () => true,
    space: (root: string) => ({ size: 24 * TB, free: o.free?.[slugOf(root)] ?? 8 * TB }),
    makeDir: () => {},
  });
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => st.libraryDisks as never);
  return { d, mem, logs, settings };
}

test('with no extra disk taking downloads, Automatic behaves exactly as place-312 shipped it: no tag, no list read', async () => {
  let asked = 0;
  const torrents = async () => (asked++, []);
  const free = { main: 3 * TB, two: 9 * TB, three: 20 * TB };
  // Stage (a): disk 2 on but its clients parked.
  const a = await rig({ stage: 'a', free, torrents, disks: [{ slug: 'two', name: 'Two', root: '/srv/two/CineHarbor', downloads: 'on', parked: { since: 1, why: 'films-only', open: ['radarr'] } }, { slug: 'three', name: 'Three', root: '/srv/three/CineHarbor' }] });
  assert.deepEqual(await a.d.newItemsHome('movie', 'owner'), { root: '/disks/three/Movies', tag: null });
  // Stage (b) stored but the kill switch on.
  const off = await rig({ stage: 'b', diskDownloads: false, free, torrents });
  assert.deepEqual(await off.d.newItemsHome('tv', 'list'), { root: '/disks/three/TV', tag: null });
  // No stage at all.
  const none = await rig({ stage: null, free, torrents });
  assert.equal((await none.d.newItemsHome('tv', 'list')).tag, null);
  assert.equal(asked, 0);
});

test('in stage (b) a new title goes to the disk that takes downloads with the most room, with its tag, and two adds at once are spread', async () => {
  const r = await rig({ stage: 'b', free: { main: 6 * TB, two: 6.1 * TB, three: 20 * TB } });
  const [first, second] = await Promise.all([r.d.newItemsHome('tv', 'list'), r.d.newItemsHome('tv', 'list')]);
  assert.equal(first.root, '/disks/two/TV', 'disk 3 takes no downloads: not eligible, however much room');
  assert.equal(first.tag, 'disk-two');
  assert.equal(second.root, '/data/TV', 'the first show’s 150 GB counted on disk 2 turns the second to Main');
  assert.equal(second.tag, null);
  first.settle?.(41);
  const log = r.mem.get('placement.log') as { disk: string; engineId?: number; origin: string }[];
  assert.deepEqual(log.map((x) => [x.disk, x.engineId, x.origin]), [['two', 41, 'list'], ['main', undefined, 'list']]);
  assert.match(r.logs[0], /^Placement: show → disk 2 \(most-room; others: Main \d+ GB, disk 3 downloads off\)$/);
});

test('in stage (b) a download list that does not come uses the last one read within six hours, else no placement', async () => {
  let answer: unknown[] | null = [{ hash: 'a', save_path: '/disks/two/.disk-downloads', amount_left: 0, progress: 1, state: 'uploading' }];
  const r = await rig({ stage: 'b', torrents: async () => (answer ? answer : Promise.reject(new Error('silent'))) });
  assert.equal((await r.d.newItemsHome('movie', 'owner')).tag, 'disk-two');
  answer = null;
  assert.equal((await r.d.newItemsHome('movie', 'owner')).tag !== undefined, true, 'the list read before is used');
  const cold = await rig({ stage: 'b', torrents: async () => Promise.reject(new Error('silent')) });
  await assert.rejects(cold.d.newItemsHome('movie', 'owner'), /placement_unknown/);
  const full = await rig({ stage: 'b', free: { main: 2 * TB, two: 2 * TB, three: 20 * TB } });
  await assert.rejects(full.d.newItemsHome('tv', 'list'), /no_room/);
});

test('a new title’s POST carries its disk’s folder and tag in the same call as its search', async () => {
  const { addMovie, addShow, setNewItemsRoot } = await import('../src/engines/library.ts');
  const settled: number[] = [];
  setNewItemsRoot((kind) => Promise.resolve({ root: `/disks/two/${kind === 'movie' ? 'Movies' : 'TV'}`, tag: 'disk-two', settle: (id: number) => void settled.push(id) }));
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const arr = (list: string) => ({
    get: async (p: string) => (p === '/qualityprofile' ? [{ id: 1, name: 'CineHarbor HD' }] : p === '/tag' ? [{ id: 5, label: 'disk-two' }] : p.includes('lookup') ? [{ title: 'X', year: 2020, tags: [2] }] : []),
    post: async (p: string, b: Record<string, unknown>) => (posts.push({ path: p, body: b }), { ...b, id: 77 }),
  });
  const { PROFILE_NAME } = await import('../src/engines/provision.ts');
  const e = { radarr: arr('/movie?tmdbId='), sonarr: arr('/series') };
  (e.radarr as { get: (p: string) => Promise<unknown> }).get = ((g) => async (p: string) => (p === '/qualityprofile' ? [{ id: 1, name: PROFILE_NAME }] : g(p)))(e.radarr.get);
  (e.sonarr as { get: (p: string) => Promise<unknown> }).get = ((g) => async (p: string) => (p === '/qualityprofile' ? [{ id: 1, name: PROFILE_NAME }] : g(p)))(e.sonarr.get);
  await addMovie(e as never, 9, 'owner');
  await addShow(e as never, 42, 'all', 'list');
  assert.deepEqual(posts.map((x) => [x.path, x.body.rootFolderPath, x.body.tags, (x.body.addOptions as Record<string, unknown>).searchForMovie ?? (x.body.addOptions as Record<string, unknown>).searchForMissingEpisodes]), [
    ['/movie', '/disks/two/Movies', [2, 5], true],
    ['/series', '/disks/two/TV', [2, 5], true],
  ]);
  assert.deepEqual(settled, [77, 77]);
  setNewItemsRoot((kind) => `/data/${kind === 'movie' ? 'Movies' : 'TV'}`);
});

test('in stage (b) a disk closed to new titles leaves new titles on the main disk, never on a disk that takes no downloads', async () => {
  const r = await rig({ stage: 'b', free: { main: 6 * TB, two: 20 * TB, three: 20 * TB }, disks: [{ slug: 'two', name: 'Two', root: '/srv/two/CineHarbor', downloads: 'closed' }, { slug: 'three', name: 'Three', root: '/srv/three/CineHarbor' }] });
  assert.deepEqual((await r.d.newItemsHome('movie', 'owner')).root, '/data/Movies');
});

test('the default main reads as automatic once stage (b) turns on, and a later tap on Main is kept as his choice', async () => {
  const r = await rig({ stage: 'b', newItemsDisk: 'main' });
  r.d.migrateToAuto();
  assert.equal(r.settings.get().newItemsDisk, 'auto');
  r.d.setNewItemsDisk('main');
  r.d.migrateToAuto();
  assert.equal(r.settings.get().newItemsDisk, 'main', 'turned once only');
  // "main" tapped before stage (b) is his choice too.
  const tapped = await rig({ stage: 'b', newItemsDisk: 'auto' });
  tapped.d.setNewItemsDisk('main');
  tapped.d.migrateToAuto();
  assert.equal(tapped.settings.get().newItemsDisk, 'main');
  // A disk he chose is kept.
  const chosen = await rig({ stage: 'b', newItemsDisk: 'three' });
  chosen.d.migrateToAuto();
  assert.equal(chosen.settings.get().newItemsDisk, 'three');
});

test('re-pointed wanted titles reserve no room, so his adds still find a disk after the re-point; no record is written when no disk was found', async () => {
  const now = 10 * RESERVE_MS;
  const diskOf = () => null;
  const homes = Array.from({ length: 200 }, (_, i) => ({ at: now - 60_000, slug: 'two', kind: 'tv' as const, engineId: i, origin: 're-point' as const }));
  assert.equal(reservedOf([], diskOf, homes, { movie: new Set(), tv: new Set() }, now).get('two') ?? 0, 0);
  // Through LibraryDisks: 200 re-points onto disk 2, then his add still goes there.
  const r = await rig({ stage: 'b', free: { main: 3 * TB, two: 20 * TB, three: 20 * TB } });
  for (let i = 0; i < 200; i++) await r.d.newItemsHome('tv', 're-point');
  assert.equal((await r.d.newItemsHome('tv', 'owner')).root, '/disks/two/TV');
  // No disk can take it: refused, and nothing written to the record (it would reserve nothing, and say nothing true).
  const full = await rig({ stage: 'b', free: { main: 2 * TB, two: 2 * TB, three: 20 * TB } });
  await assert.rejects(full.d.newItemsHome('tv', 'list'), /no_room/);
  assert.equal(full.mem.get('placement.log'), undefined);
});

test('stage (b)’s turn-on keeps a choice made before taps were recorded: Automatic stays, a fixed disk stays', async () => {
  for (const mode of ['auto', 'three', 'two']) {
    const r = await rig({ stage: 'b', newItemsDisk: mode });
    r.d.migrateToAuto();
    assert.equal(r.settings.get().newItemsDisk, mode);
  }
});
