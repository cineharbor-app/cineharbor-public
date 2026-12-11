import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PlexClient } from '../src/plex/plex.ts';

test('playOn: makes a play queue, then sends playMedia to the player through the server', async () => {
  const seen: { method: string; url: string; target?: string }[] = [];
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method!, url: req.url!, target: req.headers['x-plex-target-client-identifier'] as string | undefined });
    res.setHeader('content-type', 'application/json');
    if (req.url!.startsWith('/clients'))
      return res.end(JSON.stringify({ MediaContainer: { Server: [{ name: 'LG OLED55C45LA.AAAAAA', product: 'Plex for LG', machineIdentifier: 'tv1', protocolCapabilities: 'timeline,playback', address: '192.168.1.10' }, { name: 'x', machineIdentifier: 'y', protocolCapabilities: 'timeline' }] } }));
    if (req.url!.startsWith('/playQueues')) return res.end(JSON.stringify({ MediaContainer: { playQueueID: 77 } }));
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as { port: number }).port;
  try {
    const c = new PlexClient('tok', 'cid', `http://127.0.0.1:${port}`);
    const players = await c.players();
    assert.deepEqual(players.map((p) => p.id), ['tv1']);
    await c.playOn('tv1', '27568', { id: 'srv', address: '192.168.1.10', port: 32400 }, 15_000, 1_234_567);
    assert.equal(seen[1].method, 'POST');
    assert.match(decodeURIComponent(seen[1].url), /^\/playQueues\?type=video&uri=server:\/\/srv\/com\.plexapp\.plugins\.library\/library\/metadata\/27568/);
    const play = seen[2];
    assert.equal(play.target, 'tv1');
    const u = new URL(play.url, 'http://x');
    assert.equal(u.pathname, '/player/playback/playMedia');
    assert.equal(u.searchParams.get('key'), '/library/metadata/27568');
    assert.equal(u.searchParams.get('address'), '192.168.1.10');
    assert.equal(u.searchParams.get('offset'), '1234567');
    assert.equal(u.searchParams.get('containerKey'), '/playQueues/77?own=1&window=200');
  } finally {
    srv.close();
  }
});

import { choosePreferredSubtitle } from '../src/plex/plex.ts';
test('subtitles: built-in tracks before external files, Hebrew then English, full before forced', () => {
  const extHe = { id: 1, languageCode: 'heb', key: '/library/streams/1' };
  const inEnForced = { id: 2, languageCode: 'eng', index: 3, forced: true };
  const inEn = { id: 3, languageCode: 'eng', index: 4 };
  const inHe = { id: 4, languageCode: 'heb', index: 5 };
  const fr = { id: 5, languageCode: 'fre', index: 6 };
  assert.equal(choosePreferredSubtitle([extHe, inEn, inEnForced])!.stream.id, 3); // built-in English beats external Hebrew
  assert.equal(choosePreferredSubtitle([extHe, inEn, inHe])!.stream.id, 4);
  assert.deepEqual(choosePreferredSubtitle([extHe, fr])!.embedded, false);
  assert.equal(choosePreferredSubtitle([fr]), null);
});

test('subtitles: never override the viewer', async () => {
  const http = await import('node:http');
  let streams: { id: number; streamType: number; languageCode: string; index?: number; selected?: boolean }[] = [];
  const puts: string[] = [];
  const srv = http.createServer((req, res) => {
    if (req.method === 'PUT') puts.push(req.url!);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ MediaContainer: { Metadata: [{ Media: [{ Part: [{ id: 9, Stream: streams }] }] }] } }));
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const c = new PlexClient('t', 'c', `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  const mem = new Map<number, number>();
  const memory = { get: (p: number) => mem.get(p) ?? null, set: (p: number, s: number) => void mem.set(p, s) };
  try {
    streams = [{ id: 1, streamType: 3, languageCode: 'eng', index: 2 }, { id: 2, streamType: 3, languageCode: 'heb', index: 3 }];
    assert.deepEqual(await c.preferSubtitles('1', memory), { lang: 'he', embedded: true });
    assert.equal(puts.length, 1);
    // The viewer switched to English: leave it.
    streams = [{ id: 1, streamType: 3, languageCode: 'eng', index: 2, selected: true }, { id: 2, streamType: 3, languageCode: 'heb', index: 3 }];
    assert.equal(await c.preferSubtitles('1', memory), null);
    // The viewer turned subtitles off after we picked: leave it.
    streams = [{ id: 1, streamType: 3, languageCode: 'eng', index: 2 }, { id: 2, streamType: 3, languageCode: 'heb', index: 3 }];
    assert.equal(await c.preferSubtitles('1', memory), null);
    assert.equal(puts.length, 1);
  } finally {
    srv.close();
  }
});
