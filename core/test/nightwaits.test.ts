import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// The night of Nov 16: the engines' host answered nobody in stretches, and these page-loading answers waited half
// a minute to five minutes each. Every one of them answers within its page's limit with what is known, and says
// what is not. What each waited on is written at its test.

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-nightwaits-'));
process.env.DOCKER_HOST = 'unix:///nonexistent.sock';
const { SilentEngines } = await import('../src/engines/quick.ts');
const { stackRoutes } = await import('../src/routes/stack.ts');
const { libraryRoutes } = await import('../src/routes/library.ts');
const { diskRoutes } = await import('../src/routes/disks.ts');
const { openDb } = await import('../src/db.ts');
const { buildHealth, forgetHealth } = await import('../src/system/health.ts');
const { QuietAll } = await import('../src/system/quietall.ts');
const { LibraryDisks } = await import('../src/system/librarydisks.ts');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A call that never answers until the limit it was given passes (as `fetch` with its time limit does). */
const hang = (limitMs = 30_000) =>
  new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), limitMs));
const never = () => new Promise<never>(() => {});
/** No answer for longer than any wait here (and something the test's process still waits on, unlike `never`). */
const stuck = () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('too late')), 1200));
const took = async <V>(work: () => Promise<V>): Promise<[V, number]> => {
  const t = Date.now();
  return [await work(), Date.now() - t];
};

function quietRig(o: { torrents: () => Promise<unknown>; status?: () => Promise<unknown>; phase?: string }) {
  const mem = new Map<string, unknown>([['quiet.all', { phase: o.phase ?? 'idle' }]]);
  let reads = 0;
  const stack = { holds: () => [], status: o.status ?? (async () => ({ phase: 'ready' })), engines: () => ({ qbit: { torrents: () => (reads++, o.torrents()) } }) };
  const q = new QuietAll(stack as never, { get: () => ({}) } as never, { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) } as never, () => {}, () => null);
  Object.assign(q as unknown as Record<string, unknown>, { cardWaitMs: 80 });
  return { q, reads: () => reads };
}

test("Stop everything's card with a download program that does not answer: the card is answered within its own short wait, says the list is not known, and does not refuse the stop for it; the looks that come meanwhile share one read of the list", async () => {
  const { q, reads } = quietRig({ torrents: never });
  const [s, ms] = await took(() => q.status());
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.equal(s.phase, 'idle');
  assert.equal(s.listNotKnown, true);
  assert.equal(s.blocked, undefined, 'a list nobody answered about is not "the engines are not ready": the stop itself reads and refuses');
  assert.deepEqual(s.owing, []);
  assert.equal(s.short, undefined, 'no promise of a short break from a list that was not read');
  await Promise.all([q.status(), q.status()]);
  assert.equal(reads(), 1);
});

test("Stop everything's card with an engines' host that does not answer: the same, and nothing is asked of the download program", async () => {
  const { q, reads } = quietRig({ torrents: async () => [], status: never });
  const [s, ms] = await took(() => q.status());
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.deepEqual([s.listNotKnown, s.blocked], [true, undefined]);
  assert.equal(reads(), 0);
});

test("Stop everything's card says the engines are not ready only when they said so: stopped engines, or a download program that refused", async () => {
  for (const o of [{ torrents: async () => [], status: async () => ({ phase: 'idle' }) }, { torrents: () => Promise.reject(new Error('connect ECONNREFUSED')) }]) {
    const { q } = quietRig(o);
    const s = await q.status();
    assert.deepEqual([s.blocked, s.listNotKnown], ['engines_not_ready', undefined]);
  }
});

test("Stop everything's card with engines that answer is as before: the list is read and nothing is said to be blocked", async () => {
  const { q } = quietRig({ torrents: async () => [] });
  const s = await q.status();
  assert.equal(s.blocked, undefined);
});

// --- The library disks. The list asked both engines for everything in the library with a limit of 120 seconds
// (system/librarydisks.ts `items`); the list of disks that are plugged in and not mounted asks the Mac one
// question per partition.

function disksRig(o: { items?: (kind: string) => Promise<unknown[]>; partitions?: () => Promise<unknown[]> }) {
  const mem = new Map<string, unknown>();
  const state = { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const settings = { get: () => ({ libraryRoot: '/srv/library/CineHarbor', libraryDisks: [] }) };
  const stack = { holds: () => [], refusesLibraryDisk: () => false, rememberedDisks: () => [], diskWait: () => null };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  let partReads = 0;
  Object.assign(d as unknown as Record<string, unknown>, {
    items: (kind: string) => (o.items ?? (async () => []))(kind),
    listDisks: async () => [{ mountPoint: '/srv/library', name: 'library', availableBytes: 1e12, sizeBytes: 2e12, external: false }],
    hardlinks: () => null,
    listWaitMs: 80,
    unmountedWaitMs: 80,
    partitions: () => (partReads++, (o.partitions ?? (async () => []))()),
    mounted: () => true,
  });
  return { d, partReads: () => partReads };
}
const film = (id: number) => ({ id, title: `Film ${id}`, path: `/data/Movies/Film ${id}`, sizeOnDisk: 1e9 });

test("the library disks' list with engines that do not answer: within the list's own wait, counted from what the engines last said and marked with when that was; with nothing seen yet the counts are said to be not known", async () => {
  let silent = true;
  const { d } = disksRig({ items: (kind) => (silent ? stuck() : Promise.resolve(kind === 'movie' ? [film(1), film(2)] : [])) });
  const [first, ms] = await took(() => d.list());
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.deepEqual([first.itemsNotKnown, first.itemsSeenAt], [true, null]);
  assert.equal(first.disks[0].movies, 0);
  silent = false;
  // One read at a time (since Nov 19): the one still out ends first (the stand-in gives up after 1.2 s).
  await wait(1_300);
  const before = Date.now();
  const seen = await d.list();
  assert.equal(seen.itemsNotKnown, undefined);
  assert.equal(seen.disks[0].movies, 2);
  silent = true;
  const [after, ms2] = await took(() => d.list());
  assert.ok(ms2 < 1000, `took ${ms2} ms`);
  assert.equal(after.disks[0].movies, 2, 'the count from before, not a zero that means nothing');
  assert.equal(after.itemsNotKnown, true);
  assert.ok(Date.parse(after.itemsSeenAt!) >= before - 5 && Date.parse(after.itemsSeenAt!) <= Date.now());
});

test("the route of the library disks' list says \"not known\" in the header every page's answer uses", async () => {
  const { d } = disksRig({ items: stuck });
  const app = Fastify();
  await app.register(diskRoutes, { disks: d as never, state: { get: () => null, set: () => {} } as never });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/library-disks' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-cineharbor-not-known'], 'items');
    assert.equal(res.json().itemsNotKnown, true);
  } finally {
    await app.close();
  }
});

test('a move still asks the engines itself and refuses when they do not answer: the counts kept for the list are never what a move acts on', async () => {
  let silent = false;
  const { d } = disksRig({ items: () => (silent ? Promise.reject(new Error('engines_unavailable')) : Promise.resolve([film(1)])) });
  await d.list();
  silent = true;
  await assert.rejects(() => d.move('movie', [1], 'main'));
});

const unmountedPart = (uuid: string) => ({ device: 'disk8s2', name: 'Spare', uuid, mountPoint: null, sizeBytes: 1e12, fsType: 'exfat', fsName: 'ExFAT', content: 'Microsoft Basic Data', apfsStore: false });

test('the disks that are plugged in and not mounted, for the page: the last answer at once, and a read of the Mac that is slow is waited for by nobody', async () => {
  let slow = false;
  let list = [unmountedPart('V-ONE')];
  const { d, partReads } = disksRig({ partitions: async () => (slow && (await wait(300)), list) });
  assert.deepEqual((await d.unmountedForPage()).map((x) => x.uuid), ['V-ONE']);
  // Within the half minute nothing is read again.
  await d.unmountedForPage();
  assert.equal(partReads(), 1);
  // Older than that (made so here): the answer from before at once, and one read in the background for the next look.
  const inner = d as unknown as { unmountedLast: { at: number }; unmountedRead: { at: number } };
  inner.unmountedLast.at -= 31_000;
  inner.unmountedRead.at -= 31_000;
  slow = true;
  list = [unmountedPart('V-TWO')];
  const [old, ms] = await took(() => d.unmountedForPage());
  assert.ok(ms < 100, `took ${ms} ms`);
  assert.deepEqual(old.map((x) => x.uuid), ['V-ONE']);
  await d.unmountedForPage();
  assert.equal(partReads(), 2, 'one read is out, not one per look');
  await wait(350);
  assert.deepEqual((await d.unmountedForPage()).map((x) => x.uuid), ['V-TWO']);
});

test('the first look at the disks that are not mounted, with a Mac that does not answer: "none for now" within the wait, and the answer that comes late is the next look\'s', async () => {
  const { d } = disksRig({ partitions: async () => (await wait(250), [unmountedPart('V-ONE')]) });
  const [first, ms] = await took(() => d.unmountedForPage());
  assert.ok(ms < 200, `took ${ms} ms`);
  assert.deepEqual(first, []);
  await wait(250);
  assert.deepEqual((await d.unmountedForPage()).map((x) => x.uuid), ['V-ONE']);
});

// --- Home's list. With both queues silent it then asked the engines' host: a second wait after the first.

test("Home's list with both engines and the engines' host silent: one wait, not one after another, and the list is said to be not known", async () => {
  const LIMIT = 300;
  const stack = {
    engines: () => ({ radarr: { get: (_p: string, ms?: number) => hang(ms) }, sonarr: { get: (_p: string, ms?: number) => hang(ms) }, qbit: { transferInfo: (ms?: number) => hang(ms), torrents: (ms?: number) => hang(ms) } }),
    bazarr: () => ({ get: async () => ({ data: [] }) }),
    holds: () => [],
    status: never,
  };
  const app = Fastify();
  const db = openDb(':memory:');
  await app.register(libraryRoutes, { stack: stack as never, discovery: { tmdb: () => null } as never, db, priority: { request: () => {} } as never, settings: { get: () => ({ contentLanguage: 'en', libraryRoot: null }) } as never, silent: new SilentEngines(Date.now, LIMIT) });
  try {
    const [res, ms] = await took(() => app.inject({ method: 'GET', url: '/api/activity' }));
    assert.equal(res.statusCode, 200);
    assert.ok(ms < LIMIT * 1.5 + 250, `took ${ms} ms: the host was asked only after the queues gave up`);
    assert.deepEqual(res.json().sources, { movies: false, tv: false, torrents: false });
    assert.equal(res.json().engines, 'down');
  } finally {
    await app.close();
    db.close();
  }
});
