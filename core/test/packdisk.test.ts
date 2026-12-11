// 7 December 2026, the owner's Mac: a show placed on disk 3; from its page's the private site list he took season packs with "only the
// missing episodes". The first (42 GB) was taken; the next (58 GB, freeleech), three seconds later, was refused: "Not taken:
// Shelf1 has too little room" — with 5 TB free on the main disk, and nobody could tell why (the refusal's why was neither
// shown nor logged). Every pack also landed on the main disk, 79 % full, though the show's own disk takes downloads and
// has 22 TB free: its import was then a copy across disks.
//  - Room: a torrent added a moment ago is no "list still loading"; a refusal always says why, in the log and on the screen.
//  - A pack CineHarbor takes downloads onto the show's own disk when that disk takes downloads (Main otherwise, as before),
//    in the same packs category, so its import is a link and the room check asks that disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packdisk-'));
const Fastify = (await import('fastify')).default;
const { stackRoutes } = await import('../src/routes/stack.ts');
const { setRoomCheck } = await import('../src/engines/roomcheck.ts');
const { setDiskTakesTitles } = await import('../src/engines/disklist.ts');
const { registerLibraryDisks } = await import('../src/notify/imports.ts');
const { takeSeriesPack, packCopyWaits, PACKS_CATEGORY, PACKS_PATH } = await import('../src/engines/seriespacks.ts');

const GB = 1e9;
const mkState = () => {
  const mem = new Map<string, unknown>();
  return { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
};
const missingEps = [1, 2, 3].map((n) => ({ seasonNumber: 5, episodeNumber: n, hasFile: false, airDateUtc: '2020-01-01T00:00:00Z' }));

/** A show on disk `three` (or Main), the download program, and the private site's file. */
function world(showPath: string) {
  const added: { name: string; category: string; savepath: string }[] = [];
  const sonarr = {
    get: async (p: string) => {
      if (p.startsWith('/series/')) return { title: 'Harbor Lights', path: showPath };
      if (p.startsWith('/episode?')) return missingEps;
      return [];
    },
  };
  const qbit = {
    torrents: async () => [],
    createCategory: async () => {},
    addTorrentFile: async (_f: Buffer, name: string, o: { category: string; savepath: string }) => void added.push({ name, category: o.category, savepath: o.savepath }),
    addTorrentUrl: async (u: string, o: { category: string; savepath: string }) => void added.push({ name: u, category: o.category, savepath: o.savepath }),
  };
  const arr = { get: async () => [] };
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit, sonarr, radarr: arr, prowlarr: { ...arr, baseUrl: 'http://127.0.0.1:9696' } }) };
  return { stack, added };
}

async function withDisks<T>(takes: string[], fn: () => Promise<T>): Promise<T> {
  registerLibraryDisks(() => ['three', 'four'].map((slug) => ({ slug, root: `/Volumes/${slug}/CineHarbor`, downloads: takes.includes(slug) ? 'on' : 'off' })));
  setDiskTakesTitles((s) => takes.includes(s));
  try {
    return await fn();
  } finally {
    registerLibraryDisks(() => []);
    setDiskTakesTitles(() => false);
  }
}

test('a public whole-show pack for a show on a disk that takes downloads lands on that disk too; its import there waits for no viewing', async () => {
  const { stack, added } = world('/disks/three/TV/Harbor Lights (2015)');
  const asked: [string, number][] = [];
  setRoomCheck(async (d, bytes) => (asked.push([d, bytes]), { ok: true }));
  try {
    await withDisks(['three'], () => takeSeriesPack(stack as never, mkState() as never, { title: 'Harbor Lights S01-S05 1080p', size: 300 * GB, magnetUrl: `magnet:?xt=urn:btih:${'a'.repeat(40)}` } as never, 7, 'Harbor Lights', { kind: 'missing' }));
  } finally {
    setRoomCheck(async () => ({ ok: true }), () => false);
  }
  assert.deepEqual(asked, [['three', 300 * GB]]);
  assert.deepEqual(added.map((a) => [a.category, a.savepath]), [[PACKS_CATEGORY, '/disks/three/.disk-downloads']]);
  // Somebody watching (no reading says nobody): a pack on the show's own disk is imported as a link, so it does not wait;
  // one on Main does.
  const state = mkState();
  const e = { sonarr: { get: async () => ({ path: '/disks/three/TV/Harbor Lights (2015)' }) } } as never;
  await withDisks(['three'], async () => {
    assert.equal(await packCopyWaits(e, state as never, 7, '/disks/three/.disk-downloads/Harbor Lights S01-S05 1080p'), false);
    assert.equal(await packCopyWaits(e, state as never, 7, '/data/.downloads/packs/Harbor Lights S01-S05 1080p'), true);
  });
});

test('State now names the last refusals for room, with why, so a refusal is never a mystery again', async () => {
  const { noteRoomRefusal, roomLine, ROOM_REFUSALS_KEY } = await import('../src/engines/roomcheck.ts');
  const state = mkState();
  const now = Date.parse('2026-12-07T05:10:00Z');
  assert.match(roomLine(state.get, now).state, /no refusal in 24 h/);
  noteRoomRefusal(state as never, { ok: false, disk: 'Shelf1', why: 'the download list could not be read', code: 'list_unread' }, 58 * GB, Date.parse('2026-12-07T05:06:23Z'));
  for (let i = 0; i < 30; i++) noteRoomRefusal(state as never, { ok: false, disk: 'Shelf3', why: '150 GB free after what is still to come, 258 GB needed', code: 'too_little' }, GB, now - 1000);
  assert.ok((state.get<unknown[]>(ROOM_REFUSALS_KEY) ?? []).length <= 50, 'kept short');
  const line = roomLine(state.get, now);
  assert.equal(line.broken.length, 0);
  assert.match(line.state, /31 in 24 h; the last 05:09 UTC: Shelf3, 150 GB free after what is still to come, 258 GB needed \(1 GB asked\)/);
});

test('a freeleech pack of the private site still downloading is kept at the top of the download queue, ahead of every other queued download; other packs and finished ones are not moved', async () => {
  const { startSeriesPacks } = await import('../src/engines/seriespacks.ts');
  const state = mkState();
  const at = Date.now();
  const job = (hash: string, title: string, o: Record<string, unknown> = {}) => ({ seriesId: 7, show: 'Harbor Lights', title, mode: { kind: 'missing' }, at, hash, seed: true, selected: true, wantedEps: ['5:1'], ...o });
  state.set('packs.series', [job('a'.repeat(40), 'Harbor.Lights.S05.2160p-GRP', { free: true }), job('b'.repeat(40), 'Harbor.Lights.S04.2160p-GRP'), job('c'.repeat(40), 'Harbor.Lights.S03.2160p-GRP', { free: true })]);
  let rows = [
    { hash: 'd'.repeat(40), name: 'Other.Show.S01E01', category: 'tv', added_on: 1, progress: 0, state: 'downloading', priority: 1 },
    { hash: 'e'.repeat(40), name: 'Other.Film.2024', category: 'movies', added_on: 1, progress: 0, state: 'queuedDL', priority: 2 },
    { hash: 'a'.repeat(40), name: 'Harbor.Lights.S05.2160p-GRP', category: PACKS_CATEGORY, added_on: 1, progress: 0.1, state: 'queuedDL', priority: 3 },
    { hash: 'b'.repeat(40), name: 'Harbor.Lights.S04.2160p-GRP', category: PACKS_CATEGORY, added_on: 1, progress: 0.1, state: 'queuedDL', priority: 4 },
    { hash: 'c'.repeat(40), name: 'Harbor.Lights.S03.2160p-GRP', category: PACKS_CATEGORY, added_on: 1, progress: 1, state: 'stalledUP', priority: 0 },
  ];
  const moves: [string[], string][] = [];
  const qbit = {
    torrents: async () => rows.map((r) => ({ ...r })),
    files: async () => [],
    move: async (h: string | string[], where: string) => void moves.push([Array.isArray(h) ? h : [h], where]),
  };
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit, sonarr: { get: async () => [] } }) };
  const logs: string[] = [];
  const stop = startSeriesPacks(stack as never, state as never, (m) => void logs.push(m), 5);
  try {
    for (const end = Date.now() + 2000; !logs.length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(moves[0], [['a'.repeat(40)], 'top']);
    assert.ok(logs.some((l) => /freeleech.*top of the download queue.*Harbor\.Lights\.S05/i.test(l)), logs.join('\n'));
    // Once it is first, nothing is moved again.
    rows = rows.map((r) => (r.hash === 'a'.repeat(40) ? { ...r, priority: 1 } : r.hash === 'd'.repeat(40) ? { ...r, priority: 2 } : r.hash === 'e'.repeat(40) ? { ...r, priority: 3 } : r));
    const n = moves.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(moves.length, n);
  } finally {
    stop();
  }
});

