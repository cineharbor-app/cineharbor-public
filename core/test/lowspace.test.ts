import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiskLowSpace, LOW_KEY, PER_DISK_SPACE_KEY, lowSpaceHeld, spacePerDiskLine, type LowRecord } from '../src/system/lowspace.ts';

const TB = 1e12;
const GB = 1e9;

function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

const PUBLIC = 'udp://tracker.example.org:1337/announce';

test('resuming downloads does not start what was stopped for a full disk', () => {
  const s = store({ [LOW_KEY]: { two: { phase: 'stopped', since: 1, hashes: ['aa'] }, main: { phase: 'starting', since: 1, hashes: ['dd'] } } });
  // The start gate holds it for whoever asks (a resume, the cleaner, the stuck limit, "new only"); not one being started by its owner.
  assert.deepEqual([...lowSpaceHeld(s.get)], ['aa']);
});

test('automatic additions go on with the main disk full while another disk has room', async () => {
  const { lowSpace, setStageBRoom } = await import('../src/system/space.ts');
  const settings = { get: () => ({ libraryRoot: '/srv/does-not-exist', libraryDisks: [], newItemsDisk: 'auto' }) };
  try {
    setStageBRoom(() => true);
    assert.equal(lowSpace(settings as never), false);
    setStageBRoom(() => false);
    assert.equal(lowSpace(settings as never), true, 'no disk that takes downloads has room: paused');
  } finally {
    setStageBRoom(() => null);
  }
  // Through LibraryDisks: Main below its tenth, disk 2 with room.
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>([['placement.stage', { stage: 'b', since: 1, by: 'proofs' }]]);
  const st = { libraryRoot: '/srv/main/CineHarbor', libraryDisks: [{ slug: 'two', name: 'Two', root: '/srv/two/CineHarbor', downloads: 'on', parked: null }], newItemsDisk: 'auto', diskDownloads: true };
  const d = new LibraryDisks({ get: () => st, update: () => {} } as never, { holds: () => [], engines: () => ({}) } as never, { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) } as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  const free = { main: 1 * TB, two: 9 * TB };
  Object.assign(d as unknown as Record<string, unknown>, { mounted: () => true, space: (root: string) => ({ size: 24 * TB, free: root.includes('main') ? free.main : free.two }) });
  assert.equal(d.roomForNew(), true);
  free.two = 1 * TB;
  assert.equal(d.roomForNew(), false);
});

test('with no private site, a download whose tracker is not named yet is stopped on a full disk like any other, and nothing is counted as reserved for a site', async () => {
  const { useSitesForTest } = await import('../src/sites/index.ts');
  const back = useSitesForTest([]);
  try {
    const s = store();
    const calls: string[] = [];
    const rows = [
      { hash: 'aa', tracker: PUBLIC, save_path: '/disks/two/.disk-downloads', progress: 0.5, amount_left: 10 * GB, state: 'downloading', category: 'tv-two' },
      { hash: 'cc', tracker: '', save_path: '/disks/two/.disk-downloads', progress: 0.1, amount_left: 40 * GB, state: 'downloading', category: 'movies-two' },
    ];
    const m = new DiskLowSpace({
      state: s,
      open: () => true,
      disks: () => [{ disk: 'two', root: '/srv/two' }],
      mounted: () => true,
      space: async () => ({ size: 24 * TB, free: 150 * GB }),
      diskOf: (p: string) => (p.startsWith('/disks/two') ? 'two' : null),
      qbit: () => ({
        torrents: async () => rows as unknown[],
        stopTorrents: async (h: string[]) => void calls.push(`stop ${h.join(',')}`),
        startTorrents: async (h: string[]) => ({ done: h, held: [] }),
      }),
      seedMemory: () => null,
      log: () => {},
    } as never);
    await m.look();
    assert.deepEqual(calls, ['stop aa,cc']);
    assert.equal(s.get<{ disks: Record<string, { privateLeft: number }> }>(PER_DISK_SPACE_KEY)!.disks.two.privateLeft, 0);
  } finally {
    back();
  }
});
