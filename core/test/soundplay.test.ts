// English sound at the moments CineHarbor already picks subtitles: right before a playback it starts on a TV, and
// when the "Watch in Plex" link is made (both places). The sound's choice can never fail or delay them more than
// the subtitle pick can; with the switch off, Plex is sent exactly the requests of before. Plex is a small HTTP
// server on this machine (the routes make their own client: CINEHARBOR_PLEX_URL points it there). Made-up titles.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

type Req = { method: string; path: string };
const seen: Req[] = [];
/** How Plex answers the next requests (changed by each test). */
const plex = { item: 'french' as 'french' | 'fail', audioPut: 'ok' as 'ok' | 'hang' | 'fail' };
const srv = http.createServer((req, res) => {
  const path = req.url!.replace(/[?&]X-Plex-Token=[^&]*/, '');
  seen.push({ method: req.method!, path });
  res.setHeader('content-type', 'application/json');
  if (req.method === 'PUT' && /audioStreamID/.test(path)) {
    if (plex.audioPut === 'hang') return; // never answers: the client's own 10 s limit ends it
    res.statusCode = plex.audioPut === 'fail' ? 500 : 200;
    return res.end('{}');
  }
  if (req.method === 'PUT') return res.end('{}');
  if (path === '/') return res.end(JSON.stringify({ MediaContainer: { machineIdentifier: 'srv-1', friendlyName: 'x', version: '1' } }));
  if (path === '/library/sections') return res.end(JSON.stringify({ MediaContainer: { Directory: [{ key: '1', title: 'Films', type: 'movie', Location: [{ path: '/Volumes/Made Up/Movies' }] }] } }));
  if (path.startsWith('/library/sections/1/all')) return res.end(JSON.stringify({ MediaContainer: { Metadata: [{ ratingKey: '4711', title: 'Made-Up Harbour Lights', Guid: [{ id: 'tmdb://5501' }] }] } }));
  if (path.startsWith('/library/metadata/4711')) {
    if (plex.item === 'fail') {
      res.statusCode = 500;
      return res.end('{}');
    }
    return res.end(
      JSON.stringify({
        MediaContainer: {
          Metadata: [
            {
              type: 'movie',
              ratingKey: '4711',
              title: 'Made-Up Harbour Lights',
              Media: [{ Part: [{ id: 70, Stream: [{ id: 701, streamType: 2, languageCode: 'fre', selected: true }, { id: 702, streamType: 2, languageCode: 'eng' }, { id: 703, streamType: 3, languageCode: 'heb' }] }] }],
            },
          ],
        },
      }),
    );
  }
  res.end(JSON.stringify({ MediaContainer: {} }));
});
let base = '';
before(async () => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  process.env.CINEHARBOR_PLEX_URL = base;
});
after(() => srv.close());

class MemState {
  m = new Map<string, unknown>();
  failSet = false;
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    if (this.failSet && k.startsWith('plex.sound')) throw new Error('database is locked');
    this.m.set(k, v);
  }
}

const P = { id: 'P1', name: 'Plex for Made-Up TV', product: 'Plex for LG', address: '192.168.0.9' };
/** A real Plex client on the fake server, with the player side (which is not what is tested) answered here. */
async function tvPlex(played: string[]) {
  const { PlexClient } = await import('../src/plex/plex.ts');
  return Object.assign(new PlexClient('t', 'c', base), {
    players: async () => [P],
    playerTimeline: async () => null,
    playOn: async (id: string, key: string) => void played.push(`${id}:${key}`),
    resumeOffset: async () => 0,
    raw: async () => ({ MediaContainer: {} }),
    playerCommand: async () => {},
    reportTimeline: async () => {},
  });
}

async function playOnce(state: MemState) {
  const { playOnTv, stopRelay } = await import('../src/tv/tvs.ts');
  const played: string[] = [];
  const logs: string[] = [];
  seen.length = 0;
  const t0 = Date.now();
  const r = await playOnTv(state as never, (await tvPlex(played)) as never, 'plex:P1', '4711', 'srv-1', (m) => logs.push(m));
  stopRelay('P1');
  return { r, played, logs, ms: Date.now() - t0, reqs: seen.map((x) => `${x.method} ${x.path.replace(/\?.*/, '')}${/audioStreamID/.test(x.path) ? ' audio' : /subtitleStreamID/.test(x.path) ? ' subtitles' : ''}`) };
}

async function setSwitch(on: boolean) {
  const { setSoundSwitch } = await import('../src/plex/sound.ts');
  setSoundSwitch(() => on);
}

test('with the switch off, a playback on a TV sends Plex exactly the requests of before: no sound is chosen', async () => {
  await setSwitch(false);
  plex.item = 'french';
  plex.audioPut = 'ok';
  const out = await playOnce(new MemState());
  assert.deepEqual(out.played, ['P1:4711']);
  assert.deepEqual(out.reqs, ['GET /library/metadata/4711', 'PUT /library/parts/70 subtitles']);
});

test('with the switch on, a playback on a TV differs only by the English sound chosen, and says so in one line', async () => {
  await setSwitch(true);
  plex.item = 'french';
  plex.audioPut = 'ok';
  const state = new MemState();
  const out = await playOnce(state);
  assert.deepEqual(out.played, ['P1:4711']);
  assert.deepEqual([...out.reqs].sort(), ['GET /library/metadata/4711', 'PUT /library/parts/70 audio', 'PUT /library/parts/70 subtitles']);
  assert.ok(out.logs.includes('Watch on TV: English sound selected (the file would have started in fre)'), out.logs.join('\n'));
  assert.equal(state.get<{ count: number }>('plex.soundChanges')!.count, 1);
  // Started again: judged already, nothing more is written.
  const again = await playOnce(state);
  assert.deepEqual(again.reqs, ['GET /library/metadata/4711']);
  await setSwitch(false);
});

test('a playback on a TV goes on when the item cannot be read, when the sound write fails, and when the store cannot be written', async () => {
  await setSwitch(true);
  try {
    plex.item = 'fail';
    plex.audioPut = 'ok';
    const unread = await playOnce(new MemState());
    assert.deepEqual(unread.played, ['P1:4711']);
    // One read, as the subtitle pick alone makes: a read that failed is not asked a second time.
    assert.deepEqual(unread.reqs, ['GET /library/metadata/4711']);
    plex.item = 'french';
    plex.audioPut = 'fail';
    const failed = new MemState();
    assert.deepEqual((await playOnce(failed)).played, ['P1:4711']);
    assert.equal(failed.get('plex.soundJudged'), null);
    plex.audioPut = 'ok';
    const locked = new MemState();
    locked.failSet = true;
    const out = await playOnce(locked);
    assert.deepEqual(out.played, ['P1:4711']);
    assert.ok(out.reqs.includes('PUT /library/parts/70 audio'));
  } finally {
    await setSwitch(false);
    plex.item = 'french';
  }
});

test('a sound write that never answers holds a playback on a TV no longer than its 10 s limit, as a subtitle write can', async () => {
  await setSwitch(true);
  plex.audioPut = 'hang';
  try {
    const out = await playOnce(new MemState());
    assert.deepEqual(out.played, ['P1:4711']);
    assert.ok(out.ms >= 9_000 && out.ms < 14_000, `waited ${out.ms} ms`);
  } finally {
    plex.audioPut = 'ok';
    await setSwitch(false);
  }
});

async function linkApp(state: MemState) {
  await import('./nodocker.ts');
  const Fastify = (await import('fastify')).default;
  const { plexRoutes } = await import('../src/routes/plex.ts');
  const app = Fastify();
  const logs: string[] = [];
  app.log.info = ((m: string) => void logs.push(m)) as never;
  await plexRoutes(app as never, { secrets: { get: () => ({ plexToken: 't', plexClientId: 'c' }), set: () => {} } as never, settings: { get: () => ({}) } as never, stack: {} as never, state: state as never });
  return { app, logs };
}

test('"Watch in Plex" from a Plex key: with the switch off the requests of before, on: English sound as well', async () => {
  for (const on of [false, true]) {
    await setSwitch(on);
    const { app, logs } = await linkApp(new MemState());
    seen.length = 0;
    try {
      const r = await app.inject({ method: 'GET', url: '/api/plex/link?kind=movie&key=4711' });
      assert.equal(r.statusCode, 200, r.body);
      const reqs = seen.map((x) => `${x.method} ${x.path.replace(/\?.*/, '')}${/audioStreamID/.test(x.path) ? ' audio' : ''}`).sort();
      assert.deepEqual(reqs, on ? ['GET /', 'GET /library/metadata/4711', 'PUT /library/parts/70', 'PUT /library/parts/70 audio'] : ['GET /', 'GET /library/metadata/4711', 'PUT /library/parts/70']);
      assert.equal(logs.some((l) => /English sound selected/.test(String(l))), on);
    } finally {
      await app.close();
    }
  }
  await setSwitch(false);
});

test('"Watch in Plex" from the ids goes on when the sound write fails or the store cannot be written', async () => {
  await setSwitch(true);
  try {
    for (const [audio, locked] of [['fail', false], ['ok', true]] as const) {
      plex.audioPut = audio;
      const state = new MemState();
      state.failSet = locked;
      const { app } = await linkApp(state);
      try {
        const r = await app.inject({ method: 'GET', url: '/api/plex/link?kind=movie&tmdb=5501&title=Made-Up%20Harbour%20Lights' });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(JSON.parse(r.body).key, '4711');
        assert.ok(seen.some((x) => /audioStreamID/.test(x.path)));
      } finally {
        await app.close();
      }
    }
  } finally {
    plex.audioPut = 'ok';
    await setSwitch(false);
  }
});

test('with the switch off the sound is never judged, also when the item would start in French', async () => {
  await setSwitch(false);
  const { pickTracks } = await import('../src/plex/sound.ts');
  const { PlexClient } = await import('../src/plex/plex.ts');
  const state = new MemState();
  seen.length = 0;
  const mem = { get: () => null, set: () => {} };
  const r = await pickTracks(new PlexClient('t', 'c', base), state as never, '4711', mem);
  assert.equal(r.sound, null);
  assert.ok(!seen.some((x) => /audioStreamID/.test(x.path)));
  assert.equal(state.get('plex.soundJudged'), null);
});
