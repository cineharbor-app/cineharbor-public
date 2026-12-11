// Sound on the phone through the real routes, over real HTTP (core/src/routes/phonesound.ts): the phone's own stop,
// its word on its player, and Plex's conversion relayed from a fake Plex that answers as Plex does: a refusal, an
// earlier conversion still held, and a master playlist, its index and a piece. Made-up devices, titles and sessions.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify from 'fastify';
import { PhoneSound, phoneSoundReport, soundSession, type SoundWay } from '../src/tv/phonesound.ts';
import { phoneSoundRoutes } from '../src/routes/phonesound.ts';
import { askDecision, StreamHandles } from '../src/tv/airplay/stream.ts';
import { PlexClient } from '../src/plex/plex.ts';

const DEV = 'c0ffee012345';
const PLAYER = `cast:${DEV}`;
const KEY = '27568';

function store() {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.has(k) ? (JSON.parse(JSON.stringify(m.get(k))) as T) : null), set: (k: string, v: unknown) => void m.set(k, v) };
}
const way: SoundWay = {
  via: 'cast',
  play: () => ({ ratingKey: KEY }),
  position: () => ({ state: 'playing', positionMs: 600_000, at: Date.now() }),
  readMuted: async () => false,
  setMuted: async () => true,
};

/** A fake Plex on a real port: its conversion's start playlist, decision, index, pieces and stop. */
async function fakePlex(o: { start: 'refuse' | 'master'; stopMs?: number | 'never'; stopStatus?: number }) {
  const seen: { path: string; client: string | undefined; token: string | undefined; at: number }[] = [];
  const stopped: { session: string; at: number }[] = [];
  const piece = Buffer.alloc(188 * 20, 0x47);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://plex');
    seen.push({ path: u.pathname, client: req.headers['x-plex-client-identifier'] as string | undefined, token: req.headers['x-plex-token'] as string | undefined, at: Date.now() });
    if (u.pathname === '/video/:/transcode/universal/stop') {
      if (o.stopMs === 'never') return; // held: never answers
      // A conversion Plex has already dropped (404), or a Plex in trouble (5xx): answered, but not a 200.
      if (o.stopStatus) return void res.writeHead(o.stopStatus, { 'content-type': 'text/html' }).end('<html>Not Found</html>');
      return void setTimeout(() => {
        stopped.push({ session: u.searchParams.get('session') ?? '', at: Date.now() });
        res.writeHead(200).end();
      }, o.stopMs ?? 0);
    }
    if (u.pathname === '/video/:/transcode/universal/decision') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ MediaContainer: { generalDecisionCode: 2000, generalDecisionText: 'Cannot start: the transcoder is busy /Users/someone/Film.mkv', transcodeDecisionCode: 4005, transcodeDecisionText: 'too many sessions' } }));
    }
    if (u.pathname === '/video/:/transcode/universal/start.m3u8') {
      if (o.start === 'refuse') return void res.writeHead(400, { 'content-type': 'text/html' }).end('<html>Bad Request</html>');
      const session = u.searchParams.get('session');
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      return void res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=416000,RESOLUTION=320x180,CODECS="avc1.42c00d,mp4a.40.2"\nsession/${session}/base/index.m3u8\n`);
    }
    if (/^\/video\/:\/transcode\/universal\/session\/[\w-]+\/base\/index\.m3u8$/.test(u.pathname)) {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      return void res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.000000,\n00000.ts?X-Plex-Token=made-up-token\n#EXTINF:4.000000,\n00001.ts\n#EXT-X-ENDLIST\n');
    }
    if (/^\/video\/:\/transcode\/universal\/session\/[\w-]+\/base\/0000[01]\.ts$/.test(u.pathname)) {
      res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(piece.length) });
      return void res.end(piece);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    seen,
    stopped,
    piece,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Core's phone-sound routes on a real port, with no ffmpeg (Plex's conversion), wired to the fake Plex as server.ts does. */
async function core(plex: { base: string }, o: { stopWaitMs?: number; sweepMs?: number } = {}) {
  const st = store();
  const lines: string[] = [];
  const s = new PhoneSound({ state: st, ways: () => [way], log: (l) => lines.push(l) });
  const app = Fastify();
  const handles = new StreamHandles();
  await app.register(phoneSoundRoutes, {
    sound: () => s,
    meta: async () => ({ duration: 3_600_000, Media: [{ Part: [{ file: '/nowhere/a.mkv', Stream: [{ id: 5, index: 1, streamType: 2, selected: true }] }] }] }) as never,
    ffmpeg: () => null,
    handles,
    plex: () => ({ base: plex.base, token: 'made-up-token', clientId: 'core' }),
    // Plex's own client, as server.ts stops a conversion (its real errors: a status that is not 2xx throws).
    stopConversion: async (session) => {
      await new PlexClient('made-up-token', 'core', plex.base).raw(`/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`);
    },
    decide: (path, client) => askDecision({ base: plex.base, token: 'made-up-token' }, path, client, 2000),
    log: (l) => lines.push(l),
    ...(o.stopWaitMs ? { stopWaitMs: o.stopWaitMs } : {}),
    ...(o.sweepMs ? { sweepMs: o.sweepMs } : {}),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const on = async () => {
    const r = await fetch(`${url}/api/phone-sound/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ player: PLAYER, ratingKey: KEY }) });
    assert.equal(r.status, 200);
    return ((await r.json()) as { id: string }).id;
  };
  const source = async (id: string) => {
    const r = await fetch(`${url}/api/phone-sound/${id}/source`);
    assert.equal(r.status, 200);
    const b = (await r.json()) as { kind: string; url: string };
    assert.equal(b.kind, 'hls');
    return `${url}${b.url}`;
  };
  return {
    s,
    st,
    url,
    lines,
    on,
    source,
    close: async () => {
      s.stopRounds();
      await app.close();
    },
  };
}

/** The request as the phone's Android sends it: a POST with no body, labelled as a form by HttpURLConnection. */
function emptyFormPost(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '0' } }, (r) => {
      r.resume();
      resolve(r.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}
const until = async (what: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("the phone's own stop, an empty POST that Android labels as a form, ends the record (it was answered 415)", async () => {
  const plex = await fakePlex({ start: 'master' });
  const c = await core(plex);
  try {
    const id = await c.on();
    assert.equal(await emptyFormPost(`${c.url}/api/phone-sound/${id}/stop`), 200);
    await until(() => c.s.record() === null);
    assert.equal(c.s.last()?.end, 'turned_off');
    // A body that is not JSON is still refused, and a broken JSON one too: only the empty one is taken whatever its type.
    const id2 = await c.on();
    const form = await fetch(`${c.url}/api/phone-sound/${id2}/stop`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'why=x' });
    assert.equal(form.status, 415);
    const bad = await fetch(`${c.url}/api/phone-sound/${id2}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    assert.equal(bad.status, 400);
    // The page's own stop (no type, no body) and the start (JSON) as before.
    assert.equal((await fetch(`${c.url}/api/phone-sound/${id2}/stop`, { method: 'POST' })).status, 200);
  } finally {
    await c.close();
    await plex.close();
  }
});

test("the app's stop with its reason ({\"why\":…} as JSON) ends it so, and the page is told why for a few minutes", async () => {
  const plex = await fakePlex({ start: 'master' });
  const c = await core(plex);
  try {
    const id = await c.on();
    const r = await fetch(`${c.url}/api/phone-sound/${id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ why: 'no_headphones' }) });
    assert.equal(r.status, 200);
    await until(() => c.s.record() === null);
    assert.equal(c.s.last()?.end, 'no_headphones');
    assert.deepEqual(c.s.viewFor(PLAYER, KEY), { state: 'off', ended: 'no_headphones' });
    assert.deepEqual(c.s.viewFor(PLAYER, '99'), { state: 'off' }, 'another title: nothing said');
    // "{}" (the app's plain stop) is the owner's off, which the page does not repeat.
    const id2 = await c.on();
    assert.equal((await fetch(`${c.url}/api/phone-sound/${id2}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    await until(() => c.s.record() === null);
    assert.deepEqual(c.s.viewFor(PLAYER, KEY), { state: 'off' });
  } finally {
    await c.close();
    await plex.close();
  }
});

test("the phone says its player on each look: Core logs each change once, in fixed words, and the page is told", async () => {
  const plex = await fakePlex({ start: 'master' });
  const c = await core(plex);
  try {
    const id = await c.on();
    const look = (q: string) => fetch(`${c.url}/api/phone-sound/${id}/position?seeks=0&${q}`).then((r) => r.status);
    assert.equal(await look('player=loading'), 200);
    assert.equal(await look('player=loading'), 200);
    assert.equal(await look('player=error%3Ahttp400'), 200);
    assert.equal(await look('player=error%3A%3Cb%3E'), 200, 'a word that is not one of the phone\'s is left out');
    assert.deepEqual(
      c.lines.filter((l) => l.includes("phone's player")),
      ["Sound on the phone: the phone's player: loading", "Sound on the phone: the phone's player: error http400"],
    );
    assert.equal(c.s.viewFor(PLAYER, KEY)?.phone, 'error');
    assert.equal(await look('player=playing'), 200);
    assert.equal(c.s.viewFor(PLAYER, KEY)?.phone, 'playing');
  } finally {
    await c.close();
    await plex.close();
  }
});

test("Plex refusing the start of the phone's conversion is said once with its decision, counted, and told to the page", async () => {
  const plex = await fakePlex({ start: 'refuse' });
  const c = await core(plex);
  try {
    const id = await c.on();
    const master = await c.source(id);
    assert.equal((await fetch(master)).status, 400, 'the phone hears the refusal at once');
    await until(() => c.lines.some((l) => l.includes('Plex refused')));
    assert.equal((await fetch(master)).status, 400);
    await new Promise((r) => setTimeout(r, 50));
    const said = c.lines.filter((l) => l.includes('Plex refused'));
    assert.equal(said.length, 1, 'once per record, not at every retry of the phone');
    assert.equal(said[0], "Sound on the phone: Plex refused to make the sound (it answered 400). Plex's decision (200): general 2000, Cannot start: the transcoder is busy; Plex's decision, conversion 4005, too many sessions");
    assert.ok(!said[0].includes('Users') && !said[0].includes('Film'), 'never a path or a title');
    // Asked as the phone's own conversion asks: its session as the client.
    const d = plex.seen.find((x) => x.path === '/video/:/transcode/universal/decision');
    assert.equal(d?.client, soundSession(id));
    assert.equal(c.s.counts().plex_refused, 1);
    assert.equal(c.s.viewFor(PLAYER, KEY)?.trouble, 'plex_refused');
    // The report's section "Sound on the phone" says it and counts it.
    const report = phoneSoundReport(c.s, null);
    assert.match(report, /\n {2}Plex refused to make the sound \(its decision is in the log\)\n/);
    assert.match(report, /counts: .*plex refused 1/);
    // The phone's player got ready once (the next try worked): cured. Plex refusing again makes the refusal true again,
    // without asking its decision or counting it a second time.
    c.s.look(id, { player: 'paused' });
    assert.equal(c.s.record()?.cured, true);
    assert.equal((await fetch(master)).status, 400);
    await until(() => c.s.record()?.cured === undefined);
    c.s.look(id, { player: 'error:http400' });
    assert.equal(c.s.viewFor(PLAYER, KEY)?.trouble, 'plex_refused');
    assert.equal(c.s.counts().plex_refused, 1);
    assert.equal(c.lines.filter((l) => l.includes('Plex refused to make the sound (')).length, 1);
    // The phone gives up and says so: the page still says why for a few minutes.
    await fetch(`${c.url}/api/phone-sound/${id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ why: 'phone_failed' }) });
    await until(() => c.s.record() === null);
    assert.deepEqual(c.s.viewFor(PLAYER, KEY), { state: 'off', ended: 'phone_failed', trouble: 'plex_refused' });
  } finally {
    await c.close();
    await plex.close();
  }
});

test("an earlier conversion is stopped, and waited for, before a new one is handed to the phone", async () => {
  const plex = await fakePlex({ start: 'master', stopMs: 300 });
  const c = await core(plex);
  try {
    const a = await c.on();
    await c.source(a);
    // The owner turns it off and at once on again (Nov 23: a new start 4 s after the end, refused by Plex for 3 min).
    assert.equal((await fetch(`${c.url}/api/phone-sound/${a}/stop`, { method: 'POST' })).status, 200);
    await until(() => c.s.record() === null);
    const b = await c.on();
    await c.source(b);
    const answeredAt = Date.now();
    assert.equal(plex.stopped.length, 1);
    assert.equal(plex.stopped[0].session, soundSession(a));
    assert.ok(plex.stopped[0].at <= answeredAt, "the new sound was given only once Plex stopped the earlier one");
    assert.ok(c.lines.includes('Sound on the phone: the earlier conversion was stopped first'));
  } finally {
    await c.close();
    await plex.close();
  }
});

test('a Plex that never confirms the stop holds the new sound back only a few seconds (rule 7)', async () => {
  const plex = await fakePlex({ start: 'master', stopMs: 'never' });
  const c = await core(plex, { stopWaitMs: 200 });
  try {
    const a = await c.on();
    await c.source(a);
    await fetch(`${c.url}/api/phone-sound/${a}/stop`, { method: 'POST' });
    await until(() => c.s.record() === null);
    const b = await c.on();
    const t0 = Date.now();
    await c.source(b);
    assert.ok(Date.now() - t0 < 2000);
    assert.ok(c.lines.includes('Sound on the phone: the earlier conversion did not stop in time: going on'));
  } finally {
    await c.close();
    await plex.close();
  }
});

test("Plex's conversion as Plex sends it (master, index, a piece) reaches the phone through the real relay, never with the token", async () => {
  const plex = await fakePlex({ start: 'master' });
  const c = await core(plex);
  try {
    const id = await c.on();
    const masterUrl = await c.source(id);
    const m = await fetch(masterUrl);
    assert.equal(m.status, 200);
    const master = await m.text();
    assert.match(master, /CODECS="avc1\.42c00d,mp4a\.40\.2"/);
    // The player resolves the relative address against the master's, as Media3 does.
    const indexUrl = new URL(master.trim().split('\n').pop()!, masterUrl).href;
    const i = await fetch(indexUrl);
    assert.equal(i.status, 200);
    const index = await i.text();
    assert.ok(!index.includes('made-up-token'), 'the token Plex wrote into the playlist is taken out');
    assert.match(index, /#EXT-X-ENDLIST/);
    const first = index.split('\n').find((l) => l && !l.startsWith('#'))!;
    const p = await fetch(new URL(first, indexUrl));
    assert.equal(p.status, 200);
    assert.equal(p.headers.get('content-type'), 'video/mp2t');
    assert.deepEqual(Buffer.from(await p.arrayBuffer()), plex.piece);
    // Plex was asked as the phone's own conversion, with the token in a header only.
    const asked = plex.seen.filter((x) => x.path.includes('/transcode/universal/'));
    assert.ok(asked.length >= 3);
    for (const x of asked) {
      assert.equal(x.client, soundSession(id));
      assert.equal(x.token, 'made-up-token');
    }
    assert.ok(!c.lines.some((l) => l.includes('Plex refused')));
  } finally {
    await c.close();
    await plex.close();
  }
});

test("taking an empty body of any type stays inside the phone's routes: the rest of Core parses as before", async () => {
  const app = Fastify();
  app.post('/elsewhere', async (req) => ({ body: req.body ?? null }));
  await app.register(phoneSoundRoutes, { sound: () => null, meta: async () => null, ffmpeg: () => null, handles: new StreamHandles(), plex: () => null });
  const json = await app.inject({ method: 'POST', url: '/elsewhere', headers: { 'content-type': 'application/json' }, payload: '{"a":1}' });
  assert.deepEqual(json.json(), { body: { a: 1 } });
  assert.equal((await app.inject({ method: 'POST', url: '/elsewhere', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' })).statusCode, 415);
  await app.close();
});

const stops = (plex: { seen: { path: string }[] }) => plex.seen.filter((x) => x.path === '/video/:/transcode/universal/stop').length;

test("a stop Plex answers with 404 (the conversion already dropped) counts as stopped: asked once, and the next sound never waits for it", async () => {
  const plex = await fakePlex({ start: 'master', stopStatus: 404 });
  const c = await core(plex, { sweepMs: 30 });
  try {
    const a = await c.on();
    await c.source(a);
    await fetch(`${c.url}/api/phone-sound/${a}/stop`, { method: 'POST' });
    await until(() => c.s.record() === null);
    await until(() => stops(plex) >= 1);
    // Many sweeps later: still the one stop (it was asked every 5 s for ever).
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(stops(plex), 1);
    const b = await c.on();
    const t0 = Date.now();
    await c.source(b);
    assert.ok(Date.now() - t0 < 1000, 'the new sound did not wait for a conversion Plex had already dropped');
    assert.ok(!c.lines.some((l) => l.includes('did not stop in time')), c.lines.join('\n'));
    assert.ok(c.lines.includes('Sound on the phone: Plex answered the stop of an earlier conversion with 404: taken as ended'));
  } finally {
    await c.close();
    await plex.close();
  }
});

test('a stop Plex keeps failing (5xx, or no answer) is tried a few times, then given up and said once (rule 7)', async () => {
  for (const o of [{ stopStatus: 503 }, { stopMs: 'never' as const }]) {
    const plex = await fakePlex({ start: 'master', ...o });
    const c = await core(plex, { sweepMs: 30, stopWaitMs: 50 });
    try {
      const a = await c.on();
      await c.source(a);
      await fetch(`${c.url}/api/phone-sound/${a}/stop`, { method: 'POST' });
      await until(() => c.s.record() === null);
      await until(() => c.lines.some((l) => l.includes('gave up')));
      const asked = stops(plex);
      assert.ok(asked >= 2 && asked <= 6, `tried ${asked} time(s)`);
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(stops(plex), asked, 'never asked again after giving up');
      assert.equal(c.lines.filter((l) => l.includes('gave up')).length, 1);
      // The next sound does not wait for it.
      const b = await c.on();
      await c.source(b);
      assert.ok(!c.lines.some((l) => l.includes('did not stop in time')), c.lines.join('\n'));
    } finally {
      await c.close();
      await plex.close();
    }
  }
});
