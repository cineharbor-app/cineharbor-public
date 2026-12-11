import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { OFFLINE_KEY, OfflineCopies, PIECE_MAX, type OfflineDeps, type OfflineRecord } from '../src/offline/offline.ts';
import { offlineRoutes } from '../src/routes/offline.ts';

const PHONE = 'phone-aaaaaaaa';
const OTHER = 'phone-cccccccc';

/** A fast disk in a temp folder with one prepared copy of a made-up film on it, held by the phone. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-offline-'));
  const lib = path.join(root, 'lib');
  fs.mkdirSync(path.join(root, '.cineharbor', 'offline'), { recursive: true });
  fs.mkdirSync(lib);
  const size = PIECE_MAX + 1000;
  const body = Buffer.alloc(size, 7);
  body[PIECE_MAX] = 9;
  fs.writeFileSync(path.join(root, '.cineharbor', 'offline', '0123456789abcdef.ts'), body);
  fs.writeFileSync(path.join(lib, 'Film.he.srt'), '1\n00:00:01,000 --> 00:00:02,000\nשלום\n');
  const rec: OfflineRecord = {
    ssd: { uuid: 'SSD-1', root },
    copies: [
      {
        id: '0123456789abcdef',
        ratingKey: '10',
        kind: 'movie',
        askedAt: 1,
        phase: 'prepared',
        progress: 1,
        tries: 1,
        preparedAt: 2,
        sizeBytes: size,
        ssd: 'SSD-1',
        meta: { kind: 'movie', title: 'The Paper Lighthouse', durationSec: 7200, file: path.join(lib, 'Film.mkv'), thumb: '/library/metadata/10/thumb/1' },
        subs: [{ lang: 'he', name: 'Film.he.srt' }],
      },
    ],
    items: [{ id: 'aaaaaaaaaaaaaaaa', deviceId: PHONE, copyId: '0123456789abcdef', askedAt: 1 }],
  };
  const mem = new Map<string, unknown>([[OFFLINE_KEY, rec]]);
  const d = {
    get: <T,>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null),
    set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)),
    version: 'test',
    held: () => 'viewing' as const,
    ssd: async () => ({ here: false as const, uuid: null, root: null }),
    ssdQuick: () => ({ connected: true, freeBytes: 500e9 }),
    meta: async () => null,
    log: () => {},
  } as unknown as OfflineDeps;
  return { copies: new OfflineCopies(d), mem, body, size };
}

async function app(copies: OfflineCopies, optimize?: (rk: string) => Promise<unknown>) {
  const a = Fastify();
  await a.register(offlineRoutes, { copies, optimize: optimize ?? (async () => ({ ok: false, pass: false, why: 'no_pass' })), poster: async () => null, choices: async () => ({ known: false }) });
  return a;
}

test("the list is the asking phone's own, and asking or deleting needs the phone's id", async () => {
  const { copies } = setup();
  const a = await app(copies);
  const mine = (await a.inject({ url: '/api/offline', headers: { 'x-cineharbor-device': PHONE } })).json();
  assert.equal(mine.items.length, 1);
  assert.deepEqual(mine.device, { id: PHONE });
  assert.deepEqual(mine.ssd, { connected: true, freeBytes: 500e9 });
  assert.equal((await a.inject({ url: '/api/offline', headers: { 'x-cineharbor-device': OTHER } })).json().items.length, 0);
  assert.equal((await a.inject({ method: 'POST', url: '/api/offline', payload: { items: [{ kind: 'movie', ratingKey: '10' }] } })).statusCode, 400, 'no device');
  assert.equal((await a.inject({ method: 'POST', url: '/api/offline', headers: { 'x-cineharbor-device': PHONE }, payload: { items: [{ kind: 'film', ratingKey: '10' }] } })).statusCode, 400);
  assert.equal((await a.inject({ method: 'DELETE', url: '/api/offline/aaaaaaaaaaaaaaaa', headers: { 'x-cineharbor-device': OTHER } })).statusCode, 404, "another phone's item");
  const st = await a.inject({ method: 'POST', url: '/api/offline/aaaaaaaaaaaaaaaa/state', headers: { 'x-cineharbor-device': PHONE }, payload: { onDevice: true } });
  assert.equal(st.statusCode, 200);
  assert.equal(copies.list(PHONE).items[0].phase, 'on_device');
  assert.equal((await a.inject({ method: 'DELETE', url: '/api/offline/aaaaaaaaaaaaaaaa', headers: { 'x-cineharbor-device': PHONE } })).statusCode, 200);
  assert.equal(copies.list(PHONE).items.length, 0);
  await a.close();
});

test('the copy comes in pieces of 32 MB at most with Range, with its whole size, a tag, and the library subtitle as it is', async () => {
  const { copies, body, size } = setup();
  const a = await app(copies);
  const first = await a.inject({ url: '/api/offline/aaaaaaaaaaaaaaaa/file', headers: { range: 'bytes=0-' } });
  assert.equal(first.statusCode, 206);
  assert.equal(Number(first.headers['content-length']), PIECE_MAX);
  assert.equal(first.headers['content-range'], `bytes 0-${PIECE_MAX - 1}/${size}`);
  assert.ok(first.headers.etag);
  const rest = await a.inject({ url: '/api/offline/aaaaaaaaaaaaaaaa/file', headers: { range: `bytes=${PIECE_MAX}-` } });
  assert.equal(rest.statusCode, 206);
  assert.equal(rest.rawPayload.length, 1000);
  assert.equal(rest.rawPayload[0], body[PIECE_MAX]);
  assert.equal((await a.inject({ url: '/api/offline/aaaaaaaaaaaaaaaa/file', headers: { range: `bytes=${size}-` } })).statusCode, 416);
  assert.equal((await a.inject({ url: '/api/offline/bbbbbbbbbbbbbbbb/file' })).statusCode, 404);
  const sub = await a.inject({ url: '/api/offline/aaaaaaaaaaaaaaaa/sub/he.srt' });
  assert.equal(sub.statusCode, 200);
  assert.match(sub.body, /שלום/);
  assert.equal((await a.inject({ url: '/api/offline/aaaaaaaaaaaaaaaa/sub/en.srt' })).statusCode, 404);
  await a.close();
});

test("Plex's own Downloads answers whether Plex Pass is there, and a ratingKey that is not one is refused", async () => {
  const { copies } = setup();
  const asked: string[] = [];
  const a = await app(copies, async (rk) => (asked.push(rk), { ok: true, pass: true }));
  assert.deepEqual((await a.inject({ method: 'POST', url: '/api/offline/plex', payload: { ratingKey: '10' } })).json(), { ok: true, pass: true });
  assert.equal((await a.inject({ method: 'POST', url: '/api/offline/plex', payload: { ratingKey: '../x' } })).statusCode, 400);
  assert.deepEqual(asked, ['10']);
  await a.close();
});

test('a whole long season is taken in one ask (up to 200 titles at once), and more than that is refused plainly', async () => {
  const { copies } = setup();
  const a = await app(copies);
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'episode', ratingKey: String(1000 + i) }));
  const season = await a.inject({ method: 'POST', url: '/api/offline', headers: { 'x-cineharbor-device': PHONE }, payload: { items: many(150) } });
  assert.equal(season.statusCode, 200);
  const over = await a.inject({ method: 'POST', url: '/api/offline', headers: { 'x-cineharbor-device': PHONE }, payload: { items: many(201) } });
  assert.equal(over.statusCode, 400);
  assert.deepEqual(over.json(), { error: 'too_many', max: 200 });
  await a.close();
});

test("a phone's delete with a form content type and no body is carried out, not refused as an unsupported type", async () => {
  // Android's HttpURLConnection names a form content type on a DELETE that sends nothing: 154 deletes were answered 415.
  const { copies } = setup();
  const a = await app(copies);
  const form = { 'x-cineharbor-device': PHONE, 'content-type': 'application/x-www-form-urlencoded' };
  const res = await a.inject({ method: 'DELETE', url: '/api/offline/aaaaaaaaaaaaaaaa', headers: form });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().items.length, 0);
  // The other requests a phone or the page sends with no body: whatever type they name.
  for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'application/octet-stream']) {
    const r = await a.inject({ method: 'POST', url: '/api/offline/delete-watched', headers: { 'x-cineharbor-device': PHONE, 'content-type': type } });
    assert.equal(r.statusCode, 200, `${type}: ${r.body}`);
    assert.equal((await a.inject({ method: 'DELETE', url: '/api/offline/bbbbbbbbbbbbbbbb', headers: { 'x-cineharbor-device': PHONE, 'content-type': type } })).statusCode, 404, type);
  }
  // A body of a type Core does not read is still refused: nothing is guessed from it.
  const odd = await a.inject({ method: 'POST', url: '/api/offline/aaaaaaaaaaaaaaaa/state', headers: form, payload: 'watched=true' });
  assert.equal(odd.statusCode, 415);
  // And JSON is read as before.
  const { copies: c2 } = setup();
  const b = await app(c2);
  assert.equal((await b.inject({ method: 'POST', url: '/api/offline/aaaaaaaaaaaaaaaa/state', headers: { 'x-cineharbor-device': PHONE }, payload: { onDevice: true } })).statusCode, 200);
});
