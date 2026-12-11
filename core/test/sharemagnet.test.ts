import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { buildMagnet, keyedTracker, publicTracker, shareTorrent, shareFirstListed } from '../src/engines/sharemagnet.ts';
import { shareRoutes } from '../src/routes/share.ts';
import { QbitClient } from '../src/engines/qbittorrent.ts';

// "Share" on a title's page gives the title and a magnet of its torrent. A private torrent (a private site's, or any torrent
// flagged private) is never shared, and no tracker address that carries a key ever goes into a magnet: the owner's
// passkey is in the private site's address, and a magnet handed around with it can cost the account.

const H = 'ab'.repeat(20);
const KEY = 'z'.repeat(32);
const OPEN = 'udp://tracker.example.org:1337/announce';
const OPEN2 = 'https://open.example.net/announce';
type Row = { hash: string; name?: string; tracker?: string; infohash_v1?: string; infohash_v2?: string; private?: boolean };
const qbit = (o: { rows?: Row[] | null; trackers?: string[] | null; props?: { is_private?: boolean } | null } = {}) => {
  const asked: string[] = [];
  const no = () => Promise.reject(new Error('no answer'));
  return {
    asked,
    torrent: async (h: string) => (asked.push(`torrent ${h}`), o.rows === null ? no() : (o.rows ?? [{ hash: H, name: 'Alder.Road.2024.1080p.WEB-DL', tracker: OPEN, infohash_v1: H, infohash_v2: '', private: false }])),
    trackers: async (h: string) => (asked.push(`trackers ${h}`), o.trackers === null ? no() : (o.trackers ?? [OPEN, OPEN2])),
    properties: async (h: string) => (asked.push(`properties ${h}`), o.props === null ? no() : (o.props ?? { is_private: false })),
  };
};

test('a public torrent gives the title and the shortest magnet that works: its info-hash only (no name, no trackers)', async () => {
  const a = await shareTorrent(qbit() as never, H, 'Alder Road (2024)');
  assert.ok(a.ok);
  assert.equal(a.magnet, `magnet:?xt=urn:btih:${H}`);
  assert.equal(a.text, `Alder Road (2024)\n${a.magnet}`);
});

test('a torrent flagged private is never shared, whether the list or its properties say so', async () => {
  assert.deepEqual(await shareTorrent(qbit({ rows: [{ hash: H, name: 'x', tracker: OPEN, private: true }] }) as never, H, 't'), { ok: false, why: 'private' });
  // qBittorrent 4.x has no `private` in the list: its properties tell.
  assert.deepEqual(await shareTorrent(qbit({ rows: [{ hash: H, name: 'x', tracker: OPEN }], props: { is_private: true } }) as never, H, 't'), { ok: false, why: 'private' });
});

test('a passkey in a tracker address is never put in a magnet: such a torrent is from a private site and is not shared', async () => {
  for (const keyed of [`https://t.example.org/${KEY}/announce`, `https://t.example.org/announce?passkey=${KEY}`, `http://t.example.org/announce.php?torrent_pass=${KEY}`, `https://t.example.org/announce/${KEY}`, `https://u:${KEY}@t.example.org/announce`]) {
    assert.equal(publicTracker(keyed), false, keyed);
    const a = await shareTorrent(qbit({ trackers: [OPEN, keyed] }) as never, H, 't');
    assert.deepEqual(a, { ok: false, why: 'private' }, keyed);
    // And the magnet itself never takes it, whatever asks for one.
    assert.ok(!buildMagnet({ hash: H, name: 'x' }, [OPEN, keyed])!.includes(KEY), keyed);
  }
  for (const plain of [OPEN, OPEN2, 'http://t.example.org:6969/announce', 'udp://t.example.org:80']) assert.equal(publicTracker(plain), true, plain);
});

test('whether a torrent is private cannot be told: nothing is shared', async () => {
  // qBittorrent did not answer, at any of its three questions.
  assert.deepEqual(await shareTorrent(qbit({ rows: null }) as never, H, 't'), { ok: false, why: 'unknown' });
  assert.deepEqual(await shareTorrent(qbit({ trackers: null }) as never, H, 't'), { ok: false, why: 'unknown' });
  assert.deepEqual(await shareTorrent(qbit({ rows: [{ hash: H, name: 'x', tracker: OPEN }], props: null }) as never, H, 't'), { ok: false, why: 'unknown' });
  // Neither the list nor the properties carry the flag (an old qBittorrent): not known.
  assert.deepEqual(await shareTorrent(qbit({ rows: [{ hash: H, name: 'x', tracker: OPEN }], props: {} }) as never, H, 't'), { ok: false, why: 'unknown' });
});

test('a torrent no longer in the download program has nothing to share; the first one still there is shared', async () => {
  const q = qbit({ rows: [] });
  assert.deepEqual(await shareFirstListed(q as never, [H], 't'), { ok: false, why: 'gone' });
  const other = 'cd'.repeat(20);
  const two = { ...qbit(), torrent: async (h: string) => (h === other ? [{ hash: other, name: 'y', tracker: OPEN, infohash_v1: other, private: false }] : []) };
  const a = await shareFirstListed(two as never, [H, other], 't');
  assert.ok(a.ok && a.magnet.includes(other));
});

test('a v2-only torrent gets its v2 info-hash in the magnet', () => {
  const v2 = 'ef'.repeat(32);
  assert.equal(buildMagnet({ hash: v2.slice(0, 40), name: 'n', infohash_v1: '', infohash_v2: v2 }, []), `magnet:?xt=urn:btmh:1220${v2}`);
});

/** A local stand-in for qBittorrent's Web API, answered by the real QbitClient: the requests it really makes. */
async function fakeQbit(o: { isPrivate: boolean; trackers: string[] }) {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url!);
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/api/v2/torrents/info') return res.end(JSON.stringify(u.searchParams.get('hashes') === H ? [{ hash: H, name: 'Birch S01E02', tracker: o.trackers[0] ?? '', infohash_v1: H, infohash_v2: '', magnet_uri: `magnet:?xt=urn:btih:${H}&tr=${o.trackers.join('&tr=')}` }] : []));
    if (u.pathname === '/api/v2/torrents/trackers') return res.end(JSON.stringify([{ url: '** [DHT] **' }, ...o.trackers.map((url) => ({ url }))]));
    if (u.pathname === '/api/v2/torrents/properties') return res.end(JSON.stringify({ is_private: o.isPrivate }));
    res.statusCode = 404;
    res.end('');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { asked, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** The route as the page asks it, with the engines faked and the real QbitClient against a local qBittorrent. */
async function route(q: QbitClient, o: { queue?: unknown[]; history?: unknown[] } = {}) {
  const sonarr = {
    get: async (p: string) => {
      if (p === '/series/7') return { title: 'Birch Lane' };
      if (p === '/episode/70') return { seriesId: 7, seasonNumber: 1, episodeNumber: 2, title: 'Low Tide' };
      if (p.startsWith('/queue')) return { records: o.queue ?? [] };
      if (p.startsWith('/history')) return { records: o.history ?? [{ episodeId: 70, downloadId: H.toUpperCase(), date: '2026-11-01T00:00:00Z' }] };
      throw new Error(`unexpected ${p}`);
    },
  };
  const app = Fastify();
  await app.register(shareRoutes, { stack: { engines: () => ({ sonarr, radarr: sonarr, qbit: q }) } as never });
  const res = await app.inject({ method: 'GET', url: '/api/share?kind=tv&id=7&episodeId=70' });
  await app.close();
  return res;
}

test('the real qBittorrent client: an episode in the library is shared from its import\'s torrent, by its info-hash only', async () => {
  const keyed = `https://t.example.org/announce?passkey=${KEY}`;
  const f = await fakeQbit({ isPrivate: false, trackers: [OPEN, OPEN2] });
  try {
    const res = await route(new QbitClient(f.base));
    assert.equal(res.statusCode, 200);
    const a = res.json();
    assert.equal(a.text, `Birch Lane S01E02 · Low Tide\nmagnet:?xt=urn:btih:${H}`);
    // The requests qBittorrent really got: the torrent by its hash, its trackers, its private flag.
    assert.deepEqual(f.asked, [`/api/v2/torrents/info?hashes=${H}`, `/api/v2/torrents/trackers?hash=${H}`, `/api/v2/torrents/properties?hash=${H}`]);
  } finally {
    await f.close();
  }
  const p = await fakeQbit({ isPrivate: false, trackers: [keyed] });
  try {
    const res = await route(new QbitClient(p.base));
    assert.deepEqual(res.json(), { ok: false, why: 'private' });
    assert.ok(!res.body.includes(KEY));
  } finally {
    await p.close();
  }
  const priv = await fakeQbit({ isPrivate: true, trackers: [OPEN] });
  try {
    assert.deepEqual((await route(new QbitClient(priv.base))).json(), { ok: false, why: 'private' });
  } finally {
    await priv.close();
  }
});

test('an episode with no torrent known says there is nothing to share; an engine that did not answer says not known', async () => {
  const f = await fakeQbit({ isPrivate: false, trackers: [OPEN] });
  try {
    assert.deepEqual((await route(new QbitClient(f.base), { history: [] })).json(), { ok: false, why: 'gone' });
    // Its import's torrent is no longer in qBittorrent.
    assert.deepEqual((await route(new QbitClient(f.base), { history: [{ episodeId: 70, downloadId: 'cd'.repeat(20) }] })).json(), { ok: false, why: 'gone' });
  } finally {
    await f.close();
  }
  // qBittorrent is not there at all (nothing listens): not known, never "gone".
  assert.deepEqual((await route(new QbitClient('http://127.0.0.1:9'))).json(), { ok: false, why: 'unknown' });
});

// --- The page's side (web/src/share.ts).
const { shareOut, shareSaid, shareOffered } = await import('../../web/src/share.ts');
const dicts = [(await import('../../web/src/i18n/he.ts')).default, (await import('../../web/src/i18n/en.ts')).default] as unknown as Record<string, Record<string, unknown>>[];

test('a key hidden behind a folder step, a backslash or in the host name never goes into a magnet, and marks the torrent as from a private site', async () => {
  const hidden = [
    `http://t.example/${KEY}/../announce`,
    `http://t.example\\${KEY}\\..\\announce`,
    `http://t.example/${KEY}/%2e%2e/announce`,
    `http://a1b2c3d4e5f6a7b8c9d0e1f2.t.example/announce`,
  ];
  for (const u of hidden) {
    assert.equal(publicTracker(u), false, u);
    assert.equal(keyedTracker(u), true, u);
    const m = buildMagnet({ hash: H }, [u, OPEN]) ?? '';
    assert.ok(!m.includes(KEY) && !m.includes('a1b2c3d4e5f6'), m);
  }
  const a = await shareTorrent(qbit({ rows: [{ hash: H, name: "Alder", private: false }], trackers: [OPEN, hidden[0]] }) as never, H, "Alder");
  assert.deepEqual(a, { ok: false, why: 'private' });
});
