import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Home's list (GET /api/activity) says who answered, where each download comes from and what Core knows
// of it, without guessing: a queue or a torrent list that did not answer is "not known", never "empty".

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-activity-'));
const { libraryRoutes } = await import('../src/routes/library.ts');
const { packPhase } = await import('../src/engines/verdict.ts');

const LIB = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-activity-lib-'));
const h = (c: string) => c.repeat(40);
const PACKS = 'cineharbor-packs';

const memState = (init: Record<string, unknown> = {}) => {
  const mem = new Map<string, string>(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { get: <T>(k: string) => (mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null), set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)) };
};

type Rec = Record<string, unknown>;
interface Setup {
  movies?: Rec[] | Error;
  tv?: Rec[] | Error;
  torrents?: Rec[] | Error;
  transfer?: Rec | Error;
  status?: Rec;
  holds?: string[];
  state?: ReturnType<typeof memState>;
}
const tvRec = (o: Rec = {}): Rec => ({ id: 2, seriesId: 20, episodeId: 201, downloadId: h('b'), title: 'Show.S01E01.1080p', size: 100, sizeleft: 50, status: 'downloading', trackedDownloadState: 'downloading', indexer: '', series: { title: 'Show', year: 2020 }, episode: { seasonNumber: 1, episodeNumber: 1, title: 'One' }, ...o });
const row = (hash: string, o: Rec = {}): Rec => ({ hash, name: 'x', state: 'downloading', progress: 0.5, dlspeed: 0, num_seeds: 3, num_complete: 3, priority: 1, tracker: '', category: 'tv', ...o });

test('a whole-show pack\'s phase is read from its stored job', () => {
  const job = { seriesId: 1, show: 'Show', title: 'Show.S01-S03', mode: { kind: 'all' as const }, at: 1, hash: h('f') };
  assert.equal(packPhase(undefined), 'orphan');
  assert.equal(packPhase(job), 'choosing', 'its files are not chosen yet');
  assert.equal(packPhase({ ...job, selected: true }), 'downloading');
  assert.equal(packPhase({ ...job, selected: true, commandId: 7, scanAt: 2 }), 'importing');
  assert.equal(packPhase({ ...job, selected: true, dvdWaitAt: 5 }), 'dvdWait');
  // The wait is never cleared once the show takes DVD quality: the import that follows is an import.
  assert.equal(packPhase({ ...job, selected: true, dvdWaitAt: 5, sdReady: true, commandId: 8 }), 'importing');
  assert.equal(packPhase({ ...job, selected: true, dvdWaitAt: 5, sdReady: true }), 'downloading');
  assert.equal(packPhase({ ...job, selected: true, commandId: 7, kept: true, wantedEps: ['1:1', '1:2'], unparsed: 0 }), 'kept');
  assert.equal(packPhase({ ...job, selected: true, commandId: 7, kept: true, wantedEps: ['1:1'], unparsed: 2 }), 'keptUnchecked', 'some videos name no episode');
  assert.equal(packPhase({ ...job, selected: true, commandId: 7, kept: true, wantedEps: [] }), 'keptUnchecked', 'no episode was told from its files');
});

// ---------- the verdict on each item (the table itself: verdict.test.ts) ----------

const msgs = (...m: string[]) => [{ title: 'x', messages: m }];

test('Core says what the cleaner waits for: the library disk when it is away and downloads run, the resume when paused (paused wins)', async () => {
  const fake = tvRec({ trackedDownloadState: 'importBlocked', status: 'completed', sizeleft: 0, statusMessages: msgs("Caution: Found executable file with extension: '.exe'") });
  const torrents = [row(h('b'), { state: 'stalledUP', progress: 1, tracker: 'udp://open' })];
  const away = path.join(LIB, 'not-there');
  const run = async (paused: boolean) => {
    const arr = (records: Rec[]) => ({ get: async () => ({ records }) });
    const qbit = { torrents: async () => torrents, transferInfo: async () => ({ dl_info_speed: 1, up_info_speed: 1 }), trackers: async () => [] };
    const stack = { engines: () => ({ radarr: arr([]), sonarr: arr([fake]), qbit }), status: async () => ({ phase: 'ready', containers: [] }), holds: () => [] };
    const app = Fastify();
    await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({ libraryRoot: away }) } as never, state: memState(paused ? { 'downloads.paused': { at: '2026-11-11T00:00:00Z' } } : {}) as never });
    const res = await app.inject({ method: 'GET', url: '/api/activity' });
    await app.close();
    return res.json().items[0].verdict;
  };
  assert.deepEqual(await run(false), { note: 'fakeRemoves', waits: 'disk' });
  assert.deepEqual(await run(true), { note: 'fakeRemoves', waits: 'resume' });
});

// 6 December 2026, the owner's Home: the whole-show packs of a show had no poster (a pack is not in the shows engine's
// queue, so its row was built with none).
test("a whole-show pack's row on Home has its show's poster", async () => {
  const job = { seriesId: 1, show: 'Show One', title: 'Show.One.S01-S03', mode: { kind: 'missing' }, at: 1, hash: h('1'), selected: true };
  const asked: string[] = [];
  const sonarr = {
    get: async (p: string) => {
      asked.push(p);
      if (p.startsWith('/series/1')) return { id: 1, title: 'Show One', images: [{ coverType: 'poster', remoteUrl: 'https://img.example/show-one.jpg' }] };
      return { records: [] };
    },
  };
  const qbit = { torrents: async () => [row(h('1'), { category: 'cineharbor-packs', progress: 0.2 })], transferInfo: async () => ({ dl_info_speed: 1, up_info_speed: 1 }), trackers: async () => [] };
  const stack = { engines: () => ({ radarr: { get: async () => ({ records: [] }) }, sonarr, qbit }), status: async () => ({ phase: 'ready', containers: [] }), holds: () => [] };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({ libraryRoot: LIB }) } as never, state: memState({ 'packs.series': [job] }) as never });
  const first = (await app.inject({ method: 'GET', url: '/api/activity' })).json();
  assert.ok(first.items.some((i: { id: string }) => i.id === `pack-${h('1')}`));
  // The show's poster is read once in the background (the list answers at once), and is there from the next answer on.
  await new Promise((r) => setTimeout(r, 20));
  const next = (await app.inject({ method: 'GET', url: '/api/activity' })).json();
  await app.close();
  assert.equal(next.items.find((i: { id: string }) => i.id === `pack-${h('1')}`)?.poster, 'https://img.example/show-one.jpg');
  assert.equal(asked.filter((p) => p.startsWith('/series/1')).length, 1, 'asked once, then kept');
});

// ---------- what a pack's card says it is, and its time left ----------

