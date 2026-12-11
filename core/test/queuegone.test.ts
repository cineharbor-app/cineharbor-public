import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Cancel and "another version" on Home. The owner taps twice, uses two devices, loses the connection mid-request:
// a download that is no longer there is not a failure ("gone"), nothing is deleted on a guess, and a private site's
// download that still owes its seeding always gets the hit-and-run question first.

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-queuegone-'));
const { libraryRoutes } = await import('../src/routes/library.ts');
const { HttpError } = await import('../src/engines/http.ts');

const H = 'c'.repeat(40);
const HOUR = 3600;

const memState = (init: Record<string, unknown> = {}) => {
  const mem = new Map<string, string>(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { get: <T>(k: string) => (mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null), set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)) };
};

type Rec = Record<string, unknown>;
interface Setup {
  records?: Rec[] | (() => Rec[]);
  torrents?: Rec[] | Error;
  /** Queue ids whose delete the engine answers 404 (already gone). */
  missing?: number[];
  searchFails?: boolean;
  state?: ReturnType<typeof memState>;
}

async function routes(o: Setup = {}) {
  const deleted: string[] = [];
  const searched: string[] = [];
  const qbitDeleted: string[] = [];
  const engine = {
    get: async () => ({ records: typeof o.records === 'function' ? o.records() : (o.records ?? []) }),
    delete: async (p: string) => {
      const id = Number(/\/queue\/(\d+)/.exec(p)?.[1]);
      if (o.missing?.includes(id)) throw new HttpError(404, 'Not Found', `http://sonarr/api/v3${p}`);
      deleted.push(p.split('?')[0]);
    },
    post: async (p: string, b: { name?: string; movieIds?: number[]; episodeIds?: number[] }) => {
      if (o.searchFails) throw new Error('timeout');
      searched.push(`${b?.name} ${JSON.stringify(b?.movieIds ?? b?.episodeIds ?? [])}`);
    },
  };
  const qbit = {
    torrents: async () => {
      if (o.torrents instanceof Error) throw o.torrents;
      return o.torrents ?? [];
    },
    trackers: async () => {
      throw new Error('timeout');
    },
    deleteTorrents: async (h: string[]) => void qbitDeleted.push(...h),
  };
  const stack = { engines: () => ({ sonarr: engine, radarr: engine, qbit }), status: async () => ({ phase: 'ready' }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never, state: (o.state ?? memState()) as never });
  const remove = async (payload: Rec) => {
    const res = await app.inject({ method: 'POST', url: '/api/queue/remove', payload: { kind: 'tv', queueId: 5, ...payload } });
    return { status: res.statusCode, body: res.json() as Rec };
  };
  const cancelPack = async (payload: Rec) => {
    const res = await app.inject({ method: 'POST', url: '/api/series-packs/cancel', payload });
    return { status: res.statusCode, body: res.json() as Rec };
  };
  return { app, remove, cancelPack, deleted, searched, qbitDeleted };
}

const rec = (o: Rec = {}): Rec => ({ id: 5, downloadId: H.toUpperCase(), indexer: '', title: 'Show.S01E02.1080p', size: 1000, sizeleft: 0, ...o });
const torrent = (o: Rec = {}): Rec => ({ hash: H, name: 'Show.S01E02.1080p', category: 'tv', tracker: 'udp://open.tracker/announce', progress: 1, state: 'stalledUP', size: 1e9, total_size: 1e9, ratio: 0, seeding_time: 0, ...o });
const other = (o: Rec = {}): Rec => torrent({ hash: 'd'.repeat(40), name: 'Other', ...o });

// ---------- "gone" ----------

test('a second tap on Cancel, or a cancel from the other device, for a download no longer in the queue answers "gone" and changes nothing', async () => {
  const r = await routes({ records: [] });
  for (const payload of [{}, { hash: H }]) {
    const res = await r.remove(payload);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, gone: true });
  }
  await r.app.close();
  assert.deepEqual(r.deleted, []);
  assert.deepEqual(r.searched, []);
});

test('"another version" for a download already gone answers "gone" and starts no search', async () => {
  const r = await routes({ records: [rec({ id: 9, downloadId: 'E'.repeat(40) })] });
  const res = await r.remove({ blocklist: true, episodeId: 302, hash: H });
  await r.app.close();
  assert.deepEqual(res.body, { ok: true, gone: true });
  assert.deepEqual(r.deleted, []);
  assert.deepEqual(r.searched, [], 'searched again for a download that was already gone');
});

test('a season pack whose tapped record left the queue is cancelled through another record of the same download, not called gone', async () => {
  const r = await routes({ records: [rec({ id: 6, episodeId: 12 }), rec({ id: 7, episodeId: 13 })], torrents: [torrent()] });
  const res = await r.remove({ hash: H.toLowerCase() });
  await r.app.close();
  assert.equal(res.status, 200);
  assert.equal(res.body.gone, undefined);
  assert.deepEqual(r.deleted, ['/queue/6']);
});

test('with the owner\'s yes (force), a delete the engine answers "not found" is "gone", not "couldn\'t cancel"; another record of the same download is cancelled instead', async () => {
  const gone = await routes({ records: [], missing: [5] });
  const res = await gone.remove({ force: true, hash: H, blocklist: true, episodeId: 302 });
  await gone.app.close();
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { ok: true, gone: true });
  assert.deepEqual(gone.searched, []);
  const pack = await routes({ records: [rec({ id: 6 })], missing: [5] });
  const r2 = await pack.remove({ force: true, hash: H });
  await pack.app.close();
  assert.equal(r2.status, 200);
  assert.equal(r2.body.gone, undefined);
  assert.deepEqual(pack.deleted, ['/queue/6']);
});

// ---------- "another version" says the truth about the search ----------

test('"another version" says no search started when there is nothing to search for, or when the search could not be started after the delete', async () => {
  const nothing = await routes({ records: [rec()], torrents: [torrent()] });
  const r1 = await nothing.remove({ blocklist: true });
  await nothing.app.close();
  assert.deepEqual(r1.body, { ok: true, searching: false });
  assert.deepEqual(nothing.deleted, ['/queue/5']);
  const failed = await routes({ records: [rec()], torrents: [torrent()], searchFails: true });
  const r2 = await failed.remove({ kind: 'movie', blocklist: true, movieId: 42 });
  await failed.app.close();
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.body, { ok: true, searching: false });
  const ok = await routes({ records: [rec()], torrents: [torrent()] });
  const r3 = await ok.remove({ blocklist: true, episodeIds: [301, 302] });
  await ok.app.close();
  assert.deepEqual(r3.body, { ok: true, searching: true });
  assert.deepEqual(ok.searched, ['EpisodeSearch [301,302]']);
});

// ---------- a whole-show pack ----------

const packJob = (o: Rec = {}) => ({ seriesId: 1, show: 'Show', title: 'Show.S01-S03', mode: { kind: 'all' }, at: 1, hash: H, selected: true, ...o });
const packRow = (o: Rec = {}) => torrent({ name: 'Show.S01-S03', category: 'cineharbor-packs', progress: 0.4, state: 'downloading', ...o });

test('cancelling a whole-show pack whose torrent is absent from a list that is not empty answers "gone" and changes nothing', async () => {
  const state = memState({ 'packs.series': [packJob()] });
  const r = await routes({ state, torrents: [other()] });
  for (const force of [false, true]) {
    const res = await r.cancelPack({ hash: H, force });
    assert.deepEqual(res.body, { ok: true, gone: true });
  }
  await r.app.close();
  assert.deepEqual(r.qbitDeleted, []);
  assert.equal(state.get<unknown[]>('packs.series')!.length, 1, 'the job was changed for a pack that was not there');
});

test('cancelling a whole-show pack with qBittorrent\'s list empty or not answering cannot tell: 503, nothing deleted, also with the owner\'s yes', async () => {
  for (const torrents of [[], new Error('timeout')]) {
    for (const force of [false, true]) {
      const state = memState({ 'packs.series': [packJob()] });
      const r = await routes({ state, torrents: torrents as Rec[] | Error });
      const res = await r.cancelPack({ hash: H, force });
      await r.app.close();
      assert.equal(res.status, 503, `${JSON.stringify(torrents)} force ${force}`);
      assert.deepEqual(r.qbitDeleted, []);
      assert.equal(state.get<unknown[]>('packs.series')!.length, 1);
    }
  }
});

test('a whole-show pack torrent that is there is cancelled whether or not it has a job', async () => {
  for (const jobs of [[packJob()], []]) {
    const state = memState({ 'packs.series': jobs });
    const r = await routes({ state, torrents: [packRow()] });
    const res = await r.cancelPack({ hash: H });
    await r.app.close();
    assert.deepEqual(res.body, { ok: true });
    assert.deepEqual(r.qbitDeleted, [H]);
    assert.deepEqual(state.get<unknown[]>('packs.series'), []);
  }
});
