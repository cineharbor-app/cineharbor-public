import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { QbitClient, setQbitLog } from '../src/engines/qbittorrent.ts';

/**
 * A fake qBittorrent that knows some categories already: creating one of them is answered 409, as qBittorrent does
 * ("Unable to create category"), and its save path stays as it was. Every request is noted.
 */
async function fakeQbit(categories: Record<string, string>, o: { createStatus?: number; listStatus?: number } = {}) {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      asked.push(`${req.method} ${req.url} ${body}`);
      if (req.url === '/api/v2/torrents/createCategory') {
        const p = new URLSearchParams(body);
        const name = p.get('category') ?? '';
        if (o.createStatus) return res.writeHead(o.createStatus).end('Failed');
        if (name in categories) return res.writeHead(409).end('Unable to create category');
        categories[name] = p.get('savePath') ?? '';
        return res.writeHead(200).end('Ok.');
      }
      if (req.url === '/api/v2/torrents/categories') {
        if (o.listStatus) return res.writeHead(o.listStatus).end('Failed');
        const out = Object.fromEntries(Object.entries(categories).map(([name, savePath]) => [name, { name, savePath }]));
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      }
      res.writeHead(404).end('Not Found');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Every connection goes with the server: one left open would keep the test process alive.
  const close = () => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections()));
  return { url, asked, categories, close };
}

/** One fake qBittorrent for `fn`, closed in a `finally`: a test that fails must fail, never hang on a server left listening. */
async function withQbit(categories: Record<string, string>, o: { createStatus?: number; listStatus?: number }, fn: (q: Awaited<ReturnType<typeof fakeQbit>>) => Promise<void>) {
  const q = await fakeQbit(categories, o);
  try {
    await fn(q);
  } finally {
    await q.close();
  }
}

test('a category that already exists with another save path keeps it, and the log says so once per run of Core, naming the category and both paths', async () => {
  const logs: string[] = [];
  setQbitLog((m) => void logs.push(m));
  try {
    await withQbit({ 'cineharbor-packs': '/downloads/old-packs/' }, {}, async (q) => {
      const c = new QbitClient(q.url);
      // The pack code asks before every pack.
      await c.createCategory('cineharbor-packs', '/downloads/packs');
      await c.createCategory('cineharbor-packs', '/downloads/packs');
      await c.createCategory('cineharbor-packs', '/downloads/packs');
      assert.equal(logs.length, 1, JSON.stringify(logs));
      assert.match(logs[0], /cineharbor-packs/);
      assert.ok(logs[0].includes('/downloads/old-packs/') && logs[0].includes('/downloads/packs'), logs[0]);
      assert.equal(q.categories['cineharbor-packs'], '/downloads/old-packs/', 'the path is not changed by itself');
      assert.deepEqual(
        q.asked.filter((a) => !/\/torrents\/(createCategory|categories) /.test(a)),
        [],
        'nothing but the create and the read back is sent',
      );
    });
  } finally {
    setQbitLog(() => {});
  }
});

test('a category that already exists with an empty save path is said to be in qBittorrent\'s default folder', async () => {
  const logs: string[] = [];
  setQbitLog((m) => void logs.push(m));
  try {
    await withQbit({ 'cineharbor-own': '' }, {}, async (q) => {
      await new QbitClient(q.url).createCategory('cineharbor-own', '/downloads/own');
      assert.equal(logs.length, 1, JSON.stringify(logs));
      assert.match(logs[0], /"cineharbor-own" already exists with the save path \(qBittorrent's default folder\), not \/downloads\/own/);
      assert.equal(q.categories['cineharbor-own'], '', 'the path is not changed by itself');
    });
  } finally {
    setQbitLog(() => {});
  }
});

test('a category created now, or one that exists with the path asked for, says nothing; neither does one whose path could not be read back, and none of them throws', async () => {
  const logs: string[] = [];
  setQbitLog((m) => void logs.push(m));
  try {
    // New: created, nothing read back.
    await withQbit({}, {}, async (q) => {
      await new QbitClient(q.url).createCategory('cineharbor-more', '/downloads/more');
      assert.equal(q.categories['cineharbor-more'], '/downloads/more');
      assert.equal(q.asked.filter((a) => a.startsWith('GET /api/v2/torrents/categories')).length, 0);
    });
    // There already, with that path (written with or without the closing slash).
    await withQbit({ a: '/downloads/a', b: '/downloads/b/' }, {}, async (q) => {
      await new QbitClient(q.url).createCategory('a', '/downloads/a/');
      await new QbitClient(q.url).createCategory('b', '/downloads/b');
    });
    // There already, and the list of categories does not answer: "could not find out" says nothing.
    await withQbit({ a: '/elsewhere' }, { listStatus: 500 }, async (q) => {
      await new QbitClient(q.url).createCategory('a', '/downloads/a');
    });
    // Any other failure of the create is swallowed as before (the add that follows says what went wrong).
    await withQbit({ a: '/elsewhere' }, { createStatus: 500 }, async (q) => {
      await new QbitClient(q.url).createCategory('a', '/downloads/a');
    });
    assert.deepEqual(logs, []);
  } finally {
    setQbitLog(() => {});
  }
});
