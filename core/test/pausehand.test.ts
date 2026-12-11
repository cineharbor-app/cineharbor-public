import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { cancelAddedWhilePaused, pickedByHand } from '../src/engines/pause.ts';
import { libraryRoutes } from '../src/routes/library.ts';

// While paused, what the owner does by hand must either work or say plainly why not: a version picked on the
// releases page answered "ok" and was cancelled by the pause guard a minute later.

const AT = '2026-11-09T00:00:00Z';
const T0 = Date.parse(AT) / 1000;
const memState = (init: [string, unknown][] = []) => {
  const mem = new Map<string, unknown>([['downloads.paused', { at: AT, hashes: [] }], ...init]);
  return { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
};

function guardStack(torrents: unknown[], radarr: unknown[], del: string[]) {
  return {
    engines: () => ({
      qbit: { torrents: async () => torrents, trackers: async () => ['udp://tracker.example:1337/announce'], deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`) },
      radarr: { get: async () => ({ records: radarr }), delete: async (p: string) => void del.push(`radarr:${p.split('?')[0]}`) },
      sonarr: { get: async () => ({ records: [] }), delete: async () => {} },
    }),
  } as never;
}

test('while paused, a version picked by hand stays (stopped until the resume); what Sonarr/Radarr grab on their own is still cancelled', async () => {
  const state = memState();
  pickedByHand(state as never, 'movie', 42);
  const del: string[] = [];
  const torrents = [
    { hash: 'P', name: 'Chosen.Movie.2160p', state: 'stoppedDL', progress: 0, added_on: T0 + 600, category: 'movies', tracker: 'udp://open' },
    { hash: 'A', name: 'Grabbed.On.Its.Own', state: 'stoppedDL', progress: 0, added_on: T0 + 600, category: 'movies', tracker: 'udp://open' },
  ];
  const queue = [
    { id: 9, downloadId: 'P', movieId: 42, indexer: 'Knaben (Prowlarr)' },
    { id: 7, downloadId: 'A', movieId: 7, indexer: 'Knaben (Prowlarr)' },
  ];
  assert.equal(await cancelAddedWhilePaused(guardStack(torrents, queue, del), state as never), 1);
  assert.deepEqual(del, ['radarr:/queue/7'], 'the version picked by hand was cancelled by the pause guard');
});

test('while paused, a version picked by hand that the queue does not list yet is not cancelled either', async () => {
  const state = memState();
  pickedByHand(state as never, 'movie', 42);
  const del: string[] = [];
  const torrents = [{ hash: 'P', name: 'Chosen.Movie.2160p', state: 'stoppedDL', progress: 0, added_on: Math.floor(Date.now() / 1000), category: 'movies', tracker: '' }];
  assert.equal(await cancelAddedWhilePaused(guardStack(torrents, [], del), state as never), 0);
  assert.deepEqual(del, []);
});

async function routes(state: ReturnType<typeof memState>) {
  const sent: string[] = [];
  const engine = {
    get: async () => ({ records: [{ id: 5, downloadId: 'x'.repeat(40), indexer: 'Public', size: 10, sizeleft: 10 }] }),
    post: async (p: string, b: { name?: string }) => void sent.push(`post ${p} ${b?.name ?? ''}`.trim()),
    put: async (p: string) => void sent.push(`put ${p}`),
    delete: async (p: string) => void sent.push(`delete ${p.split('?')[0]}`),
  };
  const stack = { engines: () => ({ sonarr: engine, radarr: engine, qbit: { torrents: async () => [] } }), status: async () => ({ phase: 'ready' }) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never, state: state as never });
  return { app, sent };
}

test('while paused: a version picked by hand is taken and the answer says it starts on resume; Search now and Replace are refused with the reason', async () => {
  const state = memState();
  const { app, sent } = await routes(state);
  const grab = await app.inject({ method: 'POST', url: '/api/releases/grab', payload: { kind: 'movie', guid: 'g', indexerId: 1, movieId: 42 } });
  assert.deepEqual(grab.json(), { ok: true, paused: true });
  assert.deepEqual(state.get<{ kind: string; id: number }[]>('downloads.pickedByHand')?.map((x) => [x.kind, x.id]), [['movie', 42]]);
  const search = await app.inject({ method: 'POST', url: '/api/search-now', payload: { kind: 'movie', movieId: 42 } });
  assert.equal(search.statusCode, 409);
  assert.equal(search.json().error, 'downloads_paused');
  const replace = await app.inject({ method: 'POST', url: '/api/queue/remove', payload: { kind: 'movie', queueId: 5, blocklist: true, movieId: 42 } });
  assert.equal(replace.statusCode, 409);
  assert.equal(replace.json().error, 'downloads_paused');
  const cancel = await app.inject({ method: 'POST', url: '/api/queue/remove', payload: { kind: 'movie', queueId: 5 } });
  assert.equal(cancel.statusCode, 200, 'a plain cancel still works while paused');
  await app.close();
  assert.deepEqual(sent, ['post /release', 'delete /queue/5']);
});

test('not paused: Search now and Replace work as before, and a grab answers paused: false', async () => {
  const state = memState([['downloads.paused', null]]);
  const { app, sent } = await routes(state);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/releases/grab', payload: { kind: 'movie', guid: 'g', indexerId: 1, movieId: 42 } })).json(), { ok: true, paused: false });
  assert.equal((await app.inject({ method: 'POST', url: '/api/search-now', payload: { kind: 'movie', movieId: 42 } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/queue/remove', payload: { kind: 'movie', queueId: 5, blocklist: true, movieId: 42 } })).statusCode, 200);
  await app.close();
  assert.deepEqual(sent, ['post /release', 'post /command MoviesSearch', 'delete /queue/5', 'post /command MoviesSearch']);
});

test('while paused, a season pack picked by hand is kept (stopped until the resume) and the answer says so', async () => {
  const state = memState();
  const { app, sent } = await routes(state);
  const res = await app.inject({
    method: 'POST',
    url: '/api/releases/grab-pack',
    payload: { guid: 'p', indexerId: 1, title: 'Show.S02.1080p', seriesId: 11, season: 2, episode: { id: 205, number: 5 } },
  });
  await app.close();
  assert.deepEqual(res.json(), { ok: true, paused: true });
  assert.deepEqual(sent, ['post /release']);
  // A minute later the guard finds the pack's torrent, listed by Sonarr once per episode in it.
  const del: string[] = [];
  const torrents = [{ hash: 'S', name: 'Show.S02.1080p', state: 'stoppedDL', progress: 0, added_on: Math.floor(Date.now() / 1000), category: 'tv', tracker: 'udp://open' }];
  const queue = [204, 205, 206].map((ep) => ({ id: ep, downloadId: 'S', seriesId: 11, episodeId: ep, indexer: 'Knaben (Prowlarr)' }));
  const stack = {
    engines: () => ({
      qbit: { torrents: async () => torrents, trackers: async () => ['udp://tracker.example:1337/announce'], deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`) },
      radarr: { get: async () => ({ records: [] }), delete: async () => {} },
      sonarr: { get: async () => ({ records: queue }), delete: async (p: string) => void del.push(`sonarr:${p.split('?')[0]}`) },
    }),
  } as never;
  assert.equal(await cancelAddedWhilePaused(stack, state as never), 0);
  assert.deepEqual(del, [], 'the season pack picked by hand was cancelled by the pause guard');
});

test('while paused, a whole season pack picked by hand is kept too', async () => {
  const state = memState();
  const { app } = await routes(state);
  const res = await app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'p', indexerId: 1, title: 'Show.S03.1080p', seriesId: 12, season: 3 } });
  await app.close();
  assert.deepEqual(res.json(), { ok: true, paused: true });
  const del: string[] = [];
  const torrents = [{ hash: 'W', name: 'Show.S03.1080p', state: 'stoppedDL', progress: 0, added_on: Math.floor(Date.now() / 1000), category: 'tv', tracker: 'udp://open' }];
  const stack = {
    engines: () => ({
      qbit: { torrents: async () => torrents, trackers: async () => ['udp://tracker.example:1337/announce'], deleteTorrents: async (h: string[]) => void del.push(`qbit:${h.join()}`) },
      radarr: { get: async () => ({ records: [] }), delete: async () => {} },
      sonarr: { get: async () => ({ records: [{ id: 3, downloadId: 'W', seriesId: 12, episodeId: 301, indexer: 'Public' }] }), delete: async (p: string) => void del.push(`sonarr:${p.split('?')[0]}`) },
    }),
  } as never;
  assert.equal(await cancelAddedWhilePaused(stack, state as never), 0);
  assert.deepEqual(del, [], 'the whole season pack picked by hand was cancelled by the pause guard');
});
