import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { QbitClient, setStartGate } from '../src/engines/qbittorrent.ts';
import { diskOfContainerPath, registerLibraryDisks, startHoldOf } from '../src/notify/imports.ts';
import { GATE_KEY, noteGate, startGateLine } from '../src/engines/startgate.ts';

/** A fake qBittorrent: its list (by hash), and every start and recheck it was asked for. */
async function fakeQbit(rows: { hash: string; save_path: string }[], o: { listFails?: boolean } = {}) {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/api/v2/torrents/info') {
        if (o.listFails) return res.writeHead(500).end('Failed');
        const want = (url.searchParams.get('hashes') ?? '').split('|');
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(rows.filter((r) => want.includes(r.hash))));
      }
      if (url.pathname === '/api/v2/torrents/start' || url.pathname === '/api/v2/torrents/recheck') {
        asked.push(`${url.pathname.split('/').pop()} ${new URLSearchParams(body).get('hashes')}`);
        return res.writeHead(200).end('Ok.');
      }
      res.writeHead(404).end('Not Found');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections()));
  return { q: new QbitClient(url), asked, close };
}

test('the start gate holds a start or a recheck whose save path is on no library disk, on a disk that takes no downloads or on a disk not there, and holds every one when the list does not come', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-gate-'));
  const main = path.join(base, 'Main', 'CineHarbor');
  const birch = path.join(base, 'Birch', 'CineHarbor');
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(birch, { recursive: true });
  const disks = [
    { slug: 'birch-disk', root: birch, downloads: 'on' as const },
    { slug: 'alder-disk', root: path.join(base, 'Alder', 'CineHarbor'), downloads: 'on' as const }, // not there
    { slug: 'elm-disk', root: birch, downloads: 'off' as const },
  ];
  registerLibraryDisks(() => disks);
  setStartGate({ hold: (row) => startHoldOf(row.save_path, main) });
  const f = await fakeQbit([
    { hash: 'a1', save_path: '/data/.downloads' },
    { hash: 'b1', save_path: '/disks/birch-disk/.disk-downloads' },
    { hash: 'c1', save_path: '/disks/alder-disk/.disk-downloads' },
    { hash: 'd1', save_path: '/downloads' },
    { hash: 'e1', save_path: '/disks/elm-disk/.disk-downloads' },
    { hash: 'f1', save_path: '/disks/gone-disk/.disk-downloads' },
    { hash: 'g1', save_path: '/data/../etc' },
  ]);
  try {
    const r = await f.q.startTorrents(['a1', 'b1', 'c1', 'd1', 'e1', 'f1', 'g1', 'z9']);
    assert.deepEqual(r.done, ['a1', 'b1']);
    assert.deepEqual(r.held, [
      { hash: 'c1', why: 'disk-away' },
      { hash: 'd1', why: 'unknown-disk' },
      { hash: 'e1', why: 'unknown-disk' },
      { hash: 'f1', why: 'unknown-disk' },
      { hash: 'g1', why: 'unknown-disk' },
      { hash: 'z9', why: 'unknown' },
    ]);
    assert.deepEqual(f.asked, ['start a1|b1'], 'only what the gate let through reached qBittorrent');
    const k = await f.q.recheck(['d1', 'b1']);
    assert.deepEqual([k.done, k.held.map((x) => x.why)], [['b1'], ['unknown-disk']]);
    assert.deepEqual(f.asked.at(-1), 'recheck b1');
    // Nothing let through: nothing is asked at all.
    await f.q.startTorrents(['d1']);
    assert.equal(f.asked.length, 2);
  } finally {
    await f.close();
  }
  const silent = await fakeQbit([{ hash: 'a1', save_path: '/data/.downloads' }], { listFails: true });
  try {
    const r = await silent.q.startTorrents(['a1']);
    assert.deepEqual([r.done, r.held], [[], [{ hash: 'a1', why: 'unknown' }]], 'no list: nothing started (fails closed)');
    assert.deepEqual(silent.asked, []);
  } finally {
    await silent.close();
    setStartGate(null);
    registerLibraryDisks(() => []);
    fs.rmSync(base, { recursive: true, force: true });
  }
  assert.equal(diskOfContainerPath('/data'), 'main');
  assert.equal(diskOfContainerPath('relative/data'), null);
});

test('State now names what the start gate held lately, and marks a torrent saved on no library disk', () => {
  const m = new Map<string, unknown>();
  const st = { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
  const T0 = Date.parse('2026-11-26T10:00:00Z');
  assert.equal(startGateLine(st.get, T0), null, 'nothing held: no line');
  noteGate(st, { done: [], held: [{ hash: 'abcdef0123', why: 'unknown-disk' }, { hash: 'bbbb', why: 'disk-away' }] }, 'start', T0);
  let line = startGateLine(st.get, T0 + 1000)!;
  assert.equal(line.state, 'held lately: 1 disk-away, 1 unknown-disk');
  assert.equal(line.broken.length, 1);
  assert.match(line.broken[0], /abcdef01/);
  // Started later: it leaves the record.
  noteGate(st, { done: ['ABCDEF0123'], held: [] }, 'start', T0 + 2000);
  line = startGateLine(st.get, T0 + 3000)!;
  assert.deepEqual(line.broken, []);
  // A week on, the rest is forgotten.
  noteGate(st, { done: [], held: [] }, 'start', T0 + 8 * 24 * 3_600_000);
  assert.deepEqual(m.get(GATE_KEY), {});
});

test('State now names the starts held for low space on their disk', async () => {
  const { startGateLine, GATE_KEY } = await import('../src/engines/startgate.ts');
  const now = Date.now();
  const mem = new Map<string, unknown>([[GATE_KEY, { aa: { why: 'low-space', at: now - 1000, what: 'start' } }]]);
  const l = startGateLine(<T>(k: string) => (mem.get(k) as T) ?? null, now)!;
  assert.equal(l.state, 'held lately: 1 low-space');
  assert.deepEqual(l.broken, []);
});

test('a copy onto a disk is called unnamed only while stage (b) is on there; with the kill switch it is "downloads off"', async () => {
  const { diskTakesDownloadsNow } = await import('../src/system/placementstage.ts');
  assert.equal(diskTakesDownloadsNow({ downloads: 'on', parked: null }, true), true);
  assert.equal(diskTakesDownloadsNow({ downloads: 'on', parked: null }, false), false);
  assert.equal(diskTakesDownloadsNow({ downloads: 'on', parked: { since: 1, why: 'films-only', open: ['radarr'] } }, true), false);
  assert.equal(diskTakesDownloadsNow({ downloads: 'closed', parked: null }, true), false);
});
