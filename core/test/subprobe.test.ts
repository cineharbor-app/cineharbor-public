// The report's probe of a subtitle as Plex hands it on (`PlexClient.sidecarText`, `streamText`): against a stand-in
// Plex on this machine. The answers are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlexClient } from '../src/plex/plex.ts';

type Seen = { path: string; client?: string; product?: string };
async function fakePlex(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url ?? '', client: req.headers['x-plex-client-identifier'] as string, product: req.headers['x-plex-product'] as string });
    if ((req.url ?? '').startsWith('/video/:/transcode/universal/stop')) return void res.end();
    answer(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, plex: new PlexClient('made-up-token', 'core-own-id', base), close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

/** The probe's one client id of this install (stored by the report). */
const PROBE = 'cineharbor-subcheck-made-up-0001';
const stopsOf = (seen: Seen[]) => seen.filter((s) => s.path.startsWith('/video/:/transcode/universal/stop'));

test('the sidecar probe asks as the one probe client of the install, like the TV app, with a new session each time; its stop names only that session', async () => {
  const f = await fakePlex((_req, res) => {
    res.setHeader('content-type', 'text/srt');
    res.end('1\n00:00:01,000 --> 00:00:02,000\nשלום\n');
  });
  try {
    const got = await f.plex.sidecarText('123', PROBE, 2000);
    assert.ok(got && 'text' in got && got.text.includes('-->'));
    await f.plex.sidecarText('123', PROBE, 2000);
    const asks = f.seen.filter((s) => s.path.startsWith('/subtitles/'));
    const sessions = asks.map((a) => new URLSearchParams(a.path.split('?')[1]).get('session')!);
    // One client id for every probe (one row in Plex's devices), never Core's own; a new session each time.
    assert.deepEqual(asks.map((a) => a.client), [PROBE, PROBE]);
    assert.equal(asks[0].product, 'Plex for LG');
    assert.ok(sessions.every((x) => x.startsWith('cineharbor-subcheck-') && x !== PROBE));
    assert.notEqual(sessions[0], sessions[1]);
    const stops = stopsOf(f.seen);
    assert.deepEqual(stops.map((s) => new URLSearchParams(s.path.split('?')[1]).get('session')), sessions);
    assert.ok(stops.every((s) => s.client === PROBE));
    // A client id that is not a probe's is refused: the probe never asks as Core or as a player.
    assert.deepEqual(await f.plex.sidecarText('123', 'core-own-id', 2000), { refused: true });
  } finally {
    await f.close();
  }
});

test('the probe can never be taken for a player: Plex’s players and sessions are read without any probe client', async () => {
  const f = await fakePlex((req, res) => {
    res.setHeader('content-type', 'application/json');
    if ((req.url ?? '').startsWith('/clients'))
      return void res.end(JSON.stringify({ MediaContainer: { Server: [{ machineIdentifier: PROBE, product: 'Plex for LG', protocolCapabilities: 'playback' }, { machineIdentifier: 'den-tv', name: 'Den TV', product: 'Plex for LG', protocolCapabilities: 'timeline,playback' }] } }));
    if ((req.url ?? '').startsWith('/status/sessions'))
      return void res.end(JSON.stringify({ MediaContainer: { size: 2, Metadata: [{ ratingKey: '1', Player: { machineIdentifier: PROBE } }, { ratingKey: '1', Player: { machineIdentifier: 'den-tv' } }] } }));
    res.end('{}');
  });
  try {
    assert.deepEqual((await f.plex.players()).map((p) => p.id), ['den-tv']);
    const s = await f.plex.raw<{ MediaContainer: { size: number; Metadata: { Player: { machineIdentifier: string } }[] } }>('/status/sessions');
    assert.deepEqual(s.MediaContainer.Metadata.map((m) => m.Player.machineIdentifier), ['den-tv']);
    assert.equal(s.MediaContainer.size, 1);
  } finally {
    await f.close();
  }
});

test('the sidecar probe sends its stop also when Plex refuses, and when Plex does not answer in time; each is said as such', async () => {
  const refused = await fakePlex((_req, res) => {
    res.statusCode = 500;
    res.end('no');
  });
  try {
    assert.deepEqual(await refused.plex.sidecarText('123', PROBE, 2000), { refused: true });
    assert.equal(stopsOf(refused.seen).length, 1);
  } finally {
    await refused.close();
  }
  const silent = await fakePlex(() => {
    /* never answers */
  });
  try {
    assert.deepEqual(await silent.plex.sidecarText('123', PROBE, 300), { late: true });
    assert.equal(stopsOf(silent.seen).length, 1);
  } finally {
    await silent.close();
  }
});

test('an answer over 5 MB is cut while it streams in, without waiting for its end, also with no length said', async () => {
  let written = 0;
  const f = await fakePlex((_req, res) => {
    // No content-length: chunks until the client stops reading; the stand-in would go on for 50 MB.
    const chunk = Buffer.alloc(256 * 1024, 0x61);
    let sent = 0;
    const more = () => {
      while (sent < 200) {
        sent++;
        written++;
        if (!res.write(chunk)) return void res.once('drain', more);
      }
      res.end();
    };
    res.on('close', () => (sent = 1e9));
    more();
  });
  try {
    assert.deepEqual(await f.plex.streamText('/library/streams/5', 5000), { tooBig: true });
    // Stopped soon after 5 MB (20 chunks of 256 KB), far from the 200 the stand-in would send.
    assert.ok(written < 120, `written ${written}`);
  } finally {
    await f.close();
  }
});
