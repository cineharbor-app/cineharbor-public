// Removing what plays. A removal that takes the files is refused while the title plays (B1), and "stop and
// remove" (POST /api/library/stop-remove, B2) stops every player that plays the title, sees that they stopped,
// and only then removes it. The item removed is the one Core itself finds playing on the named player, compared
// with what the page asked for (B4). Plex's sessions, the stop and the engines are stand-ins; the titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-stopremove-'));
process.env.CINEHARBOR_DATA_DIR = data;
const Fastify = (await import('fastify')).default;
const { libraryRoutes } = await import('../src/routes/library.ts');
const { HttpError } = await import('../src/engines/http.ts');
(await import('../src/organize/cleanup.ts')).recheck.delayMs = 1;

type Page = { kind: 'movie' | 'tv'; id: number; season?: number; episode?: number };
/** Plex's own word about the item a player plays (null: Plex said nothing about it). */
type Item = { kind: 'movie' | 'episode'; showKey: string | null; season: number | null; episode: number | null };
type Entry = { player: string; name: string; ratingKey: string; page: Page | null; item?: Item | null };

function memState() {
  const m = new Map<string, unknown>();
  return { m, get: <T,>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}

/**
 * What plays, as Core reads it, and the stop the controls use. `world`: player → what it plays. A stop takes the
 * player's entry away (the TV obeys), unless the player is `stubborn`. `down`: Plex does not answer (a number:
 * from that look on). `silentLooks`: these looks get no answer; `hangLooks`: these never end. `trace`: every look,
 * in order, among the engines' requests.
 */
function fakePlaying(entries: Entry[], o: { stubborn?: string[]; downFrom?: number; silentLooks?: number[]; hangLooks?: number[]; afterStop?: (player: string) => void; trace?: string[] } = {}) {
  const world = new Map(entries.map((e) => [e.player, e]));
  const events: string[] = [];
  let looks = 0;
  return {
    world,
    events,
    source: {
      waitMs: 300,
      everyMs: 5,
      lookMs: 60,
      now: async () => {
        looks++;
        o.trace?.push('look');
        if (o.hangLooks?.includes(looks)) return new Promise<never>(() => {});
        if (o.downFrom !== undefined && looks >= o.downFrom) return null;
        if (o.silentLooks?.includes(looks)) return null;
        return [...world.values()].map((e) => structuredClone(e));
      },
      stop: async (player: string) => {
        events.push(`stop ${player}`);
        if (!o.stubborn?.includes(player)) world.delete(player);
        o.afterStop?.(player);
      },
    },
  };
}

/**
 * The film and show engines: what each is asked, in order, in `events` (shared with the stops); every request,
 * reads too, in `requests`. `shared`: episodes 1 and 2 are one file (a double episode). `noFile`: the engine knows
 * no file for episode 1. `ignoresUnfollow`: the engine answers the unfollow but goes on following that episode.
 * `down`: these reads fail (not a 404). `onRequest`: called before each request is answered, with the request and
 * how many times it was made (a test changes the world in the middle of the engines' work). `unfollowLost`: the
 * engine takes the unfollow, and its answer never arrives.
 */
function fakeEngines(
  events: string[],
  o: { queue?: Record<string, unknown>[] | null; queueAfterStop?: Record<string, unknown>[]; monitorFails?: boolean; shared?: boolean; noFile?: boolean; ignoresUnfollow?: number; down?: string[]; afterUnfollow?: () => void; noMonitored?: boolean; downAfterUnfollow?: boolean; onRequest?: (line: string, nth: number) => void; unfollowLost?: boolean; trace?: string[] } = {},
) {
  let queue = o.queue === undefined ? [] : o.queue;
  const episodes: Record<number, { id: number; seriesId: number; seasonNumber: number; episodeNumber: number; episodeFileId: number; monitored: boolean }> = {
    501: { id: 501, seriesId: 7, seasonNumber: 1, episodeNumber: 1, episodeFileId: o.noFile ? 0 : 9001, monitored: true },
    502: { id: 502, seriesId: 7, seasonNumber: 1, episodeNumber: 2, episodeFileId: o.shared ? 9001 : 9002, monitored: true },
    503: { id: 503, seriesId: 7, seasonNumber: 1, episodeNumber: 3, episodeFileId: 9003, monitored: true },
    504: { id: 504, seriesId: 7, seasonNumber: 0, episodeNumber: 1, episodeFileId: 9004, monitored: false },
  };
  const files = new Set([9001, 9002, 9003, 9004]);
  const removed: string[] = [];
  const requests: string[] = [];
  let unfollowed = false;
  // The unfollow was asked for (whether or not the engine took it).
  let tried = false;
  const made = new Map<string, number>();
  const asked = (line: string) => {
    requests.push(line);
    o.trace?.push(line);
    made.set(line, (made.get(line) ?? 0) + 1);
    o.onRequest?.(line, made.get(line)!);
  };
  // `noMonitored`: the engine's list leaves out whether each episode is followed.
  const asFound = (e: (typeof episodes)[number]) => {
    const { monitored, ...rest } = e;
    return { ...rest, ...(o.noMonitored ? {} : { monitored }), hasFile: files.has(e.episodeFileId), episodeFileId: files.has(e.episodeFileId) ? e.episodeFileId : 0 };
  };
  const make = (name: string) => ({
    get: async (p: string) => {
      asked(`${name} GET ${p}`);
      if (o.down?.includes(p)) throw new Error('The operation was aborted due to timeout');
      if (p.startsWith('/queue')) {
        if (queue === null) throw new Error('The operation was aborted due to timeout');
        return { records: queue };
      }
      if (p === '/movie/5') {
        if (removed.includes('movie')) throw new HttpError(404, 'not found', '/api/v3');
        return { id: 5, path: '/data/movies/Paper Lanterns (2021)', title: 'Paper Lanterns', tmdbId: 9405, imdbId: 'tt9940500', hasFile: true };
      }
      if (p === '/series/7') {
        if (removed.includes('series')) throw new HttpError(404, 'not found', '/api/v3');
        return { id: 7, path: '/data/tv/Salt Marsh', title: 'Salt Marsh', tvdbId: 9407, tmdbId: 9417, statistics: { episodeFileCount: 2 }, seasons: [{ seasonNumber: 0, monitored: false }, { seasonNumber: 1, monitored: true }] };
      }
      if (p === '/episodefile?seriesId=7') return [...files].map((id) => ({ id, size: 1, quality: { quality: { name: 'WEBDL-1080p' } }, relativePath: `${id}.mkv` }));
      if (p === '/episode?seriesId=7' && (unfollowed || tried) && o.downAfterUnfollow) throw new Error('The operation was aborted due to timeout');
      if (p === '/episode?seriesId=7') return Object.values(episodes).filter((e) => e.seriesId === 7).map(asFound);
      const ep = /^\/episode\/(\d+)$/.exec(p);
      if (ep) {
        const e = episodes[Number(ep[1])];
        if (!e) throw new HttpError(404, 'not found', '/api/v3');
        return asFound(e);
      }
      const ef = /^\/episodefile\/(\d+)$/.exec(p);
      if (ef) {
        if (!files.has(Number(ef[1]))) throw new HttpError(404, 'not found', '/api/v3');
        return { id: Number(ef[1]), path: `/data/tv/Salt Marsh/Season 01/Salt.Marsh.${ef[1]}.mkv` };
      }
      if (p === '/movie' || p === '/series') return [];
      throw new Error(`unexpected ${name} GET ${p}`);
    },
    put: async (p: string, body: { episodeIds?: number[]; monitored?: boolean }) => {
      asked(`${name} PUT ${p}`);
      events.push(`${name} PUT ${p} ${JSON.stringify(body)}`);
      tried = true;
      if (o.monitorFails) throw new HttpError(500, 'engine error', '/api/v3/episode/monitor');
      if (p === '/episode/monitor') for (const id of body.episodeIds ?? []) if (id !== o.ignoresUnfollow) episodes[id].monitored = !!body.monitored;
      unfollowed = true;
      o.afterUnfollow?.();
      if (o.unfollowLost) throw new Error('The operation was aborted due to timeout');
      return {};
    },
    post: async (p: string) => {
      asked(`${name} POST ${p}`);
      events.push(`${name} POST ${p}`);
      return {};
    },
    delete: async (p: string) => {
      asked(`${name} DELETE ${p}`);
      events.push(`${name} DELETE ${p}`);
      if (p.startsWith('/movie/5')) removed.push('movie');
      if (p.startsWith('/series/7')) removed.push('series');
      const ef = /^\/episodefile\/(\d+)$/.exec(p);
      if (ef) files.delete(Number(ef[1]));
    },
  });
  return {
    episodes,
    files,
    requests,
    afterStop: () => {
      if (o.queueAfterStop) queue = o.queueAfterStop;
    },
    radarr: make('radarr'),
    sonarr: make('sonarr'),
  };
}

async function setup(entries: Entry[], o: Parameters<typeof fakePlaying>[1] & Parameters<typeof fakeEngines>[1] & { state?: ReturnType<typeof memState>; noPlaying?: boolean } = {}) {
  const events: string[] = [];
  const trace: string[] = [];
  const engines = fakeEngines(events, { ...o, trace });
  const playing = fakePlaying(entries, { ...o, trace, afterStop: (p) => (o.afterStop?.(p), engines.afterStop()) });
  playing.events.push = (...x: string[]) => events.push(...x);
  const state = o.state ?? memState();
  const logs: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (s: string) => void logs.push(JSON.parse(s).msg) } } });
  const db = { prepare: () => ({ get: () => undefined, run: () => ({}) }) };
  const stack = { engines: () => ({ radarr: engines.radarr, sonarr: engines.sonarr, qbit: {} }), status: async () => ({ phase: 'ready' }) };
  const root = fs.mkdtempSync(path.join(data, 'lib-'));
  await libraryRoutes(app as never, {
    stack: stack as never,
    discovery: { tmdb: () => null } as never,
    db: db as never,
    priority: { request() {} } as never,
    settings: { get: () => ({ libraryRoot: root }) } as never,
    state: state as never,
    ...(o.noPlaying ? {} : { playing: playing.source }),
  });
  const get = (url: string) => app.inject({ method: 'GET', url });
  // "Only this episode" carries how many episodes the question showed for its file (X4): the page's count, unless the
  // test says otherwise.
  const stopRemove = (body: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/library/stop-remove', payload: body.episodeId != null && !('fileEpisodes' in body) ? { ...body, fileEpisodes: o.shared ? 2 : 1 } : body });
  const remove = (kind: 'movie' | 'tv', id: number, files: 'unsorted' | 'delete' | 'keep') => app.inject({ method: 'POST', url: '/api/library/remove', payload: { kind, id, files } });
  return { app, events, trace, engines, playing, state, logs, root, stopRemove, remove, get };
}

const FILM_ITEM: Item = { kind: 'movie', showKey: null, season: null, episode: null };
const FILM: Entry = { player: 'P-LIVING', name: 'Study TV', ratingKey: '8405', page: { kind: 'movie', id: 5 }, item: FILM_ITEM };
const EP1: Entry = { player: 'P-LIVING', name: 'Study TV', ratingKey: '8501', page: { kind: 'tv', id: 7, season: 1, episode: 1 }, item: { kind: 'episode', showKey: '8500', season: 1, episode: 1 } };
const EP2_KIDS: Entry = { player: 'P-KIDS', name: 'Den TV', ratingKey: '8502', page: { kind: 'tv', id: 7, season: 1, episode: 2 }, item: { kind: 'episode', showKey: '8500', season: 1, episode: 2 } };
/** The den's TV on an episode of the same show whose page in this app could not be told: only Plex's own word. */
const denNoPage = (episode: number, o: Partial<Item> = {}): Entry => ({ player: 'P-KIDS', name: 'Den TV', ratingKey: `850${episode}`, page: null, item: { kind: 'episode', showKey: '8500', season: 1, episode, ...o } });
const OTHER: Entry = { player: 'P-LIVING', name: 'Study TV', ratingKey: '8999', page: { kind: 'movie', id: 99 } };

const deletes = (events: string[]) => events.filter((e) => / DELETE | PUT /.test(e));

// ---------- B1: the plain removal ----------

/** The plain removal with these files while the film plays: refused with the TV's name, nothing changed. */
async function refusedWhilePlaying(files: 'delete' | 'unsorted') {
  const { app, events, remove } = await setup([FILM]);
  const res = await remove('movie', 5, files);
  await app.close();
  assert.equal(res.statusCode, 409);
  // The player too: the page offers "stop and remove" only for a TV it can stop (V6).
  assert.deepEqual(res.json(), { error: 'playing', tv: 'Study TV', player: 'P-LIVING' });
  assert.deepEqual(deletes(events), []);
}

test("a removal that deletes the files is refused while the film plays, with the TV's name, and nothing changes", () => refusedWhilePlaying('delete'));

test("a removal that moves the files to Organize is refused while the film plays, with the TV's name, and nothing changes", () => refusedWhilePlaying('unsorted'));

test('a removal of a show with its files is refused while any of its episodes plays', async () => {
  const { app, events, remove } = await setup([EP2_KIDS]);
  const res = await remove('tv', 7, 'delete');
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().tv, 'Den TV');
  assert.deepEqual(deletes(events), []);
});

test('a removal that keeps the files goes on while the film plays, as today', async () => {
  const { app, events, remove } = await setup([FILM]);
  const res = await remove('movie', 5, 'keep');
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(deletes(events), ['radarr DELETE /movie/5?deleteFiles=false&addImportExclusion=false']);
});

test('a removal with the files when what plays cannot be told goes on as today', async () => {
  const { app, events, remove } = await setup([FILM], { downFrom: 1 });
  const res = await remove('movie', 5, 'delete');
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(deletes(events), ['radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
});

test('a removal with the files of a film that does not play goes on while another title plays', async () => {
  const { app, events, remove } = await setup([OTHER]);
  const res = await remove('movie', 5, 'delete');
  await app.close();
  assert.equal(res.statusCode, 200);
  assert.equal(deletes(events).length, 1);
});

// ---------- B2: stop and remove ----------

test('stop and remove a film: the intent is saved, the player stopped and seen stopped, then the film is removed with its files', async () => {
  const state = memState();
  const seenAtStop: unknown[] = [];
  const { app, events, stopRemove } = await setup([FILM], { state, afterStop: () => seenAtStop.push(state.get('library.stopRemove')) });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().ok, true);
  assert.deepEqual(events, ['stop P-LIVING', 'radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
  // Saved before the stop (rule 1), cleared once done.
  assert.equal((seenAtStop[0] as { phase: string }).phase, 'stopping');
  assert.equal(state.get('library.stopRemove'), null);
  // Recently watched is told, as by the plain removal.
  const rec = state.get<{ kind: string; ids: string[] }[]>('watch.removed');
  assert.equal(rec?.[0].kind, 'movie');
  assert.ok(rec?.[0].ids.includes('tmdb://9405'));
});

test('stop and remove: the named player plays another title — nothing is stopped and nothing removed (changed)', async () => {
  const { app, events, stopRemove } = await setup([OTHER]);
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'changed', tv: 'Study TV' });
  assert.deepEqual(events, []);
});

test('stop and remove: another TV plays the film while the named player plays something else — nothing is stopped and nothing removed', async () => {
  const { app, events, stopRemove } = await setup([OTHER, { ...FILM, player: 'P-KIDS', name: 'Den TV' }]);
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'changed', tv: 'Study TV' });
  assert.deepEqual(events, []);
});

test('stop and remove: the named player plays nothing any more — nothing is stopped and nothing removed (changed)', async () => {
  const { app, events, stopRemove } = await setup([]);
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'changed');
  assert.deepEqual(events, []);
});

test('stop and remove one episode: the next episode began between the question and the tap — nothing is stopped and nothing removed', async () => {
  // Asked about episode 1 (501); the TV moved on by itself to episode 2.
  const { app, events, stopRemove } = await setup([{ ...EP2_KIDS, player: 'P-LIVING', name: 'Study TV' }]);
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'changed');
  assert.deepEqual(events, []);
});

test('stop and remove: the page of what plays cannot be told on the named player — nothing is done (503)', async () => {
  const { app, events, stopRemove } = await setup([{ ...FILM, page: null }]);
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, 'playing_unknown');
  assert.deepEqual(events, []);
});

test('stop and remove: Plex does not answer at the first look — nothing is stopped and nothing removed (503)', async () => {
  const { app, events, stopRemove } = await setup([FILM], { downFrom: 1 });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, 'playing_unknown');
  assert.deepEqual(events, []);
});

test('stop and remove: Plex stops answering after the stop — nothing is removed, and it is said that the stop could not be checked (stop_unknown)', async () => {
  const state = memState();
  const { app, events, stopRemove } = await setup([FILM], { downFrom: 3, state });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { error: 'stop_unknown', tv: 'Study TV' });
  assert.deepEqual(events, ['stop P-LIVING']);
  assert.equal(state.get('library.stopRemove'), null);
});

test('stop and remove: a queue that cannot be read refuses before anything is stopped, and the viewing goes on', async () => {
  const { app, events, stopRemove } = await setup([FILM], { queue: null });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, 'queue_unavailable');
  assert.deepEqual(events, []);
});

test('stop and remove: a download of this film in the queue refuses before anything is stopped', async () => {
  const { app, events, stopRemove } = await setup([FILM], { queue: [{ movieId: 5 }] });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'in_queue');
  assert.deepEqual(events, []);
});

test('stop and remove one episode: a download of that episode refuses before the stop; a download of another episode does not', async () => {
  const a = await setup([EP1], { queue: [{ seriesId: 7, episodeId: 501 }] });
  const ra = await a.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await a.app.close();
  assert.equal(ra.statusCode, 409);
  assert.equal(ra.json().error, 'in_queue');
  assert.deepEqual(a.events, []);
  const b = await setup([EP1], { queue: [{ seriesId: 7, episodeId: 502 }] });
  const rb = await b.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await b.app.close();
  assert.equal(rb.statusCode, 200, rb.body);
});

test('stop and remove: a player that does not stop leaves everything in place (not_stopped, with its name)', async () => {
  const state = memState();
  const { app, events, stopRemove } = await setup([FILM], { stubborn: ['P-LIVING'], state });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'not_stopped', tv: 'Study TV' });
  assert.deepEqual(events, ['stop P-LIVING']);
  assert.equal(state.get('library.stopRemove'), null);
});

test('stop and remove the whole show: every TV that plays one of its episodes is stopped, then the show goes with its files', async () => {
  const { app, events, stopRemove } = await setup([EP1, EP2_KIDS]);
  const res = await stopRemove({ kind: 'tv', id: 7, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(events, ['stop P-LIVING', 'stop P-KIDS', 'sonarr DELETE /series/7?deleteFiles=true&addImportListExclusion=false']);
});

test('stop and remove only this episode with two TVs on two episodes: only that TV is stopped and only its episode removed', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1, EP2_KIDS]);
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  // The engine stops following the episode first, then its file goes.
  assert.deepEqual(events, ['stop P-LIVING', 'sonarr PUT /episode/monitor {"episodeIds":[501],"monitored":false}', 'sonarr DELETE /episodefile/9001']);
  assert.equal(engines.episodes[501].monitored, false);
  assert.equal(engines.episodes[502].monitored, true);
  assert.ok(engines.files.has(9002));
});

test('stop and remove one episode: when the engine does not stop following it, its file is not deleted', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { monitorFails: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.notEqual(res.statusCode, 200);
  assert.equal(res.json().stopped, true);
  assert.ok(engines.files.has(9001));
  assert.ok(!events.some((e) => e.includes('DELETE')));
});

// ---------- V1: the file is the unit ----------

/** What a test may see the show engine asked after the episode was chosen: no search, no other file. */
const searches = (requests: string[]) => requests.filter((r) => / POST /.test(r));

test('only this episode on a file that holds two episodes: both stop being followed, then the one file is deleted, and neither is searched again', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { shared: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().episodes, 2);
  assert.deepEqual(events, ['stop P-LIVING', 'sonarr PUT /episode/monitor {"episodeIds":[501,502],"monitored":false}', 'sonarr DELETE /episodefile/9001']);
  assert.equal(engines.episodes[501].monitored, false);
  assert.equal(engines.episodes[502].monitored, false);
  assert.equal(engines.episodes[503].monitored, true);
  assert.deepEqual([...engines.files].sort(), [9002, 9003, 9004]);
  assert.deepEqual(searches(engines.requests), []);
});

test('only this episode on a file of its own unfollows that episode alone and says one', async () => {
  const { app, events, stopRemove } = await setup([EP1]);
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().episodes, 1);
  assert.deepEqual(events, ['stop P-LIVING', 'sonarr PUT /episode/monitor {"episodeIds":[501],"monitored":false}', 'sonarr DELETE /episodefile/9001']);
});

test('only this episode on a file of two: when the engine goes on following the second episode, no file is deleted', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { shared: true, ignoresUnfollow: 502 });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.notEqual(res.statusCode, 200);
  assert.equal(res.json().stopped, true);
  assert.ok(engines.files.has(9001));
  assert.ok(!events.some((e) => e.includes('DELETE')), events.join('\n'));
  assert.deepEqual(searches(engines.requests), []);
});

test("only this episode: an episode whose file the engine does not know is refused before anything is stopped (no_file)", async () => {
  const { app, events, stopRemove } = await setup([EP1], { noFile: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'no_file' });
  assert.deepEqual(events, []);
});

test('only this episode on a file of two: a download of the other episode of that file refuses before anything is stopped', async () => {
  const { app, events, stopRemove } = await setup([EP1], { shared: true, queue: [{ seriesId: 7, episodeId: 502 }] });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'in_queue');
  assert.deepEqual(events, []);
});

test("the show's page says each episode's file and lists the specials, so the question can find any episode and how many episodes its file holds", async () => {
  const { app, events, get } = await setup([], { shared: true });
  const res = await get('/api/show/7');
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  const show = res.json() as { seasons: { number: number; episodes: { id: number; fileId: number | null }[] }[]; specials: { id: number; number: number; fileId: number | null }[] };
  // The seasons the page shows stay as they were: no season 0 among them.
  assert.deepEqual(show.seasons.map((x) => x.number), [1]);
  assert.deepEqual(show.seasons[0].episodes.map((e) => [e.id, e.fileId]), [[501, 9001], [502, 9001], [503, 9003]]);
  assert.deepEqual(show.specials, [{ id: 504, number: 1, fileId: 9004 }]);
  assert.deepEqual(events, []);
});

// ---------- V9: a read of the title that failed ----------

/** One episode asked about while `down` cannot be read: `not_read`, and nothing stopped. */
async function notRead(down: string) {
  const { app, events, stopRemove } = await setup([EP1], { down: [down] });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { error: 'not_read' });
  assert.deepEqual(events, []);
}

test('stop and remove: the episode that cannot be read is said as such (not_read), before anything is stopped', () => notRead('/episode/501'));

test("stop and remove: the show's episodes that cannot be read are said as such (not_read), before anything is stopped", () => notRead('/episode?seriesId=7'));

test('stop and remove: the show that cannot be read is said as such (not_read), before anything is stopped', () => notRead('/series/7'));

test('stop and remove: a film that cannot be read is said as such (not_read), before anything is stopped', async () => {
  const { app, events, stopRemove } = await setup([FILM], { down: ['/movie/5'] });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { error: 'not_read' });
  assert.deepEqual(events, []);
});

test('stop and remove: a second request while one is out is refused (busy)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { app, stopRemove, playing } = await setup([FILM]);
  const stop = playing.source.stop;
  playing.source.stop = async (p: string) => {
    await gate;
    return stop(p);
  };
  const first = stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await new Promise((r) => setTimeout(r, 30));
  const second = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  release();
  const one = await first;
  await app.close();
  assert.equal(second.statusCode, 409);
  assert.equal(second.json().error, 'busy');
  assert.equal(one.statusCode, 200, one.body);
});

test('stop and remove: a store that cannot save the intent stops nothing and removes nothing', async () => {
  const state = memState();
  state.set = () => {
    throw new Error('disk full');
  };
  const { app, events, stopRemove } = await setup([FILM], { state });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().error, 'not_saved');
  assert.deepEqual(events, []);
});

test('stop and remove: the removal refused after the stop (a download began meanwhile) says the viewing was stopped', async () => {
  const state = memState();
  const { app, events, stopRemove } = await setup([FILM], { state, queueAfterStop: [{ movieId: 5 }] });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'in_queue', stopped: true });
  assert.deepEqual(events, ['stop P-LIVING']);
  assert.equal(state.get('library.stopRemove'), null);
});

test('stop and remove: an intent found when Core starts is cleared with one log line, and nothing more is done', async () => {
  const state = memState();
  state.set('library.stopRemove', { phase: 'stopping', kind: 'movie', id: 5, title: 'Paper Lanterns', players: ['Study TV'], at: Date.now() - 60_000 });
  const { app, events, logs } = await setup([FILM], { state });
  await app.close();
  assert.equal(state.get('library.stopRemove'), null);
  assert.equal(logs.filter((l) => /Stop and remove/.test(l)).length, 1, logs.join('\n'));
  assert.deepEqual(events, []);
});

test('stop and remove: a request that names no player, or an episode of a film, is refused as bad', async () => {
  const { app, events, stopRemove } = await setup([FILM]);
  assert.equal((await stopRemove({ kind: 'movie', id: 5 })).statusCode, 400);
  assert.equal((await stopRemove({ kind: 'movie', id: 5, episodeId: 501, player: 'P-LIVING' })).statusCode, 400);
  assert.equal((await stopRemove({ kind: 'tv', id: 8, episodeId: 501, player: 'P-LIVING' })).statusCode, 400);
  await app.close();
  assert.deepEqual(events, []);
});

test('stop and remove without a way to tell what plays (Plex not connected) does nothing (503)', async () => {
  const { app, events, stopRemove } = await setup([FILM], { noPlaying: true });
  const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 503);
  assert.deepEqual(events, []);
});

// ---------- V10: a test for every guard the checks found untested ----------

test('stop and remove: another TV that starts the same film during the wait, its page not yet known, keeps everything in place — and is not said as a TV that could not be stopped', async () => {
  let world: Map<string, Entry> | null = null;
  // The film starts on the den's TV while the study's TV stops: same item, page not told yet.
  const s = await setup([FILM], { afterStop: () => world?.set('P-KIDS', { player: 'P-KIDS', name: 'Den TV', ratingKey: FILM.ratingKey, page: null }) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409);
  // The den's TV was never sent a stop: the study's viewing was stopped, and the film began there meanwhile (Z3).
  assert.deepEqual(res.json(), { error: 'began_playing', tv: 'Den TV', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
});

test('stop and remove: a stopped TV that now plays something whose page cannot be told has not been seen stopped', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([FILM], { afterStop: () => world?.set('P-LIVING', { ...FILM, ratingKey: '8406', page: null }) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'not_stopped');
  assert.deepEqual(deletes(s.events), []);
});

test("only this episode: when the engine gives the episode another file after the unfollow, no file is deleted", async () => {
  let engines: ReturnType<typeof fakeEngines> | null = null;
  const s = await setup([EP1], { afterUnfollow: () => engines && (engines.episodes[501].episodeFileId = 9003) });
  engines = s.engines;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().stopped, true);
  assert.ok(!s.events.some((e) => e.includes('DELETE')), s.events.join('\n'));
  assert.ok(s.engines.files.has(9001) && s.engines.files.has(9003));
});

test('only this episode: when the file holds an episode that was not asked about by the time it is deleted, no file is deleted', async () => {
  let engines: ReturnType<typeof fakeEngines> | null = null;
  const s = await setup([EP1], { afterUnfollow: () => engines && (engines.episodes[503].episodeFileId = 9001) });
  engines = s.engines;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409);
  assert.ok(!s.events.some((e) => e.includes('DELETE')), s.events.join('\n'));
  assert.ok(s.engines.files.has(9001));
});

test('only this episode: a download of that episode that began during the stop refuses the removal after the stop, and the file stays', async () => {
  const s = await setup([EP1], { queueAfterStop: [{ seriesId: 7, episodeId: 501 }] });
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.json(), { error: 'in_queue', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
  assert.ok(s.engines.files.has(9001));
});

test('a film and a show with the same id are never taken for each other: neither the plain removal nor stop and remove', async () => {
  // Episode 1 of show 7 plays; film 7 is asked about.
  const s = await setup([EP1]);
  const plain = await s.remove('movie', 7, 'delete');
  const stop = await s.stopRemove({ kind: 'movie', id: 7, player: 'P-LIVING' });
  await s.app.close();
  assert.notEqual(plain.json().error, 'playing');
  assert.equal(stop.statusCode, 409);
  assert.deepEqual(stop.json(), { error: 'changed', tv: 'Study TV' });
  assert.deepEqual(s.events.filter((e) => e.startsWith('stop')), []);
});

// ---------- X1: "only this episode" — nobody else is watching the file ----------

test('only this episode on a file of two, while another TV plays the other half of the file: nothing is stopped, nothing deleted, and the TV and its episode are named', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1, EP2_KIDS], { shared: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'file_playing', tv: 'Den TV', other: 'S01E02' });
  assert.deepEqual(events, []);
  assert.equal(engines.episodes[501].monitored, true);
  assert.equal(engines.episodes[502].monitored, true);
  assert.ok(engines.files.has(9001));
});

test('only this episode on a file of two: another TV that begins the other half of the file during the wait keeps its file, and is said as a TV where it began playing, never as one that could not be stopped', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([EP1], { shared: true, afterStop: () => world?.set('P-KIDS', EP2_KIDS) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'began_playing', tv: 'Den TV', other: 'S01E02', stopped: true });
  // Only the study's TV was sent a stop.
  assert.deepEqual(s.events, ['stop P-LIVING']);
  assert.ok(s.engines.files.has(9001));
});

test('only this episode on a file of two: the same TV that goes on to the other half of the file during the wait has not stopped, and nothing is removed', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([EP1], { shared: true, afterStop: () => world?.set('P-LIVING', { ...EP1, ratingKey: '8502', page: { kind: 'tv', id: 7, season: 1, episode: 2 } }) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'not_stopped', tv: 'Study TV' });
  assert.deepEqual(deletes(s.events), []);
});

// ---------- X2: a missing "followed" mark counts as followed ----------

test('only this episode on a file of two: when the engine no longer says whether an episode is followed, the file is not deleted', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { shared: true, ignoresUnfollow: 502, noMonitored: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 502, res.body);
  assert.deepEqual(res.json(), { error: 'not_unfollowed', stopped: true });
  assert.ok(engines.files.has(9001));
  assert.ok(!events.some((e) => e.includes('DELETE')), events.join('\n'));
});

// ---------- X3: after the unfollow, an answer of its own ----------

test('only this episode: a file that changed after its episodes stopped being followed is kept, and the answer says so (unfollowed_kept)', async () => {
  let engines: ReturnType<typeof fakeEngines> | null = null;
  const s = await setup([EP1], { afterUnfollow: () => engines && (engines.episodes[501].episodeFileId = 9003) });
  engines = s.engines;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'unfollowed_kept', stopped: true });
  assert.equal(s.engines.episodes[501].monitored, false);
  assert.ok(!s.events.some((e) => e.includes('DELETE')), s.events.join('\n'));
});

test('only this episode: a read after the unfollow that gets no answer keeps the file, and the answer says the episodes are no longer followed (unfollowed_kept)', async () => {
  const s = await setup([EP1], { downAfterUnfollow: true });
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 503, res.body);
  assert.deepEqual(res.json(), { error: 'unfollowed_kept', stopped: true });
  assert.ok(s.engines.files.has(9001));
  assert.ok(!s.events.some((e) => e.includes('DELETE')), s.events.join('\n'));
});

test('stop and remove: the plain removal refused after the stop of a film keeps its own code, never the episode\'s (no unfollowed_kept for a film)', async () => {
  const s = await setup([FILM], { queueAfterStop: [{ movieId: 5 }] });
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.deepEqual(res.json(), { error: 'in_queue', stopped: true });
});

// ---------- X4: the page sends what the owner was asked ----------

test('only this episode: the question showed another number of episodes for the file than Core reads — nothing is stopped and nothing removed (changed)', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { shared: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING', fileEpisodes: 1 });
  await app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'changed', tv: 'Study TV' });
  assert.deepEqual(events, []);
  assert.equal(engines.episodes[501].monitored, true);
  assert.ok(engines.files.has(9001));
});

test('only this episode without the number of episodes the question showed is refused as bad, and nothing is done', async () => {
  const { app, events, stopRemove } = await setup([EP1]);
  for (const fileEpisodes of [undefined, 0, 'two']) {
    const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING', fileEpisodes });
    assert.equal(res.statusCode, 400, `${fileEpisodes}: ${res.body}`);
  }
  await app.close();
  assert.deepEqual(events, []);
});

// ---------- X10: the guards the second checks found green ----------

test('stop and remove: a look that got no answer during the wait, followed by one that answers with the player stopped, goes on to the removal', async () => {
  // Look 1 is the first check, look 2 the one right before the stop; look 3, the first of the wait, gets no answer;
  // look 4 sees the TV stopped.
  const s = await setup([FILM], { silentLooks: [3] });
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(s.events, ['stop P-LIVING', 'radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
});

test("only this episode: when the engine's list of the show says, after the unfollow, that the episode belongs to another show, no file is deleted", async () => {
  const s = await setup([EP1]);
  const read = s.engines.sonarr.get;
  // The engine answers the show's list with the asked episode under another show once it was unfollowed.
  s.engines.sonarr.get = async (p: string) => {
    const r = await read(p);
    if (p === '/episode?seriesId=7' && s.engines.episodes[501].monitored === false) for (const e of r as { id: number; seriesId: number }[]) if (e.id === 501) e.seriesId = 8;
    return r;
  };
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.deepEqual(res.json(), { error: 'unfollowed_kept', stopped: true });
  assert.ok(s.engines.files.has(9001));
  assert.ok(!s.events.some((e) => e.includes('DELETE')), s.events.join('\n'));
});

// ---------- Z1: one more look right before the files are taken ----------

const QUEUE = ' GET /queue?pageSize=2000';

test('only this episode on a file of two: another TV that begins the other half while the engine is still asked about downloads, after the wait, keeps its file — nothing is unfollowed, nothing deleted, and that TV and its episode are named', async () => {
  let world: Map<string, Entry> | null = null;
  // The first read of the queue is the one before the stop; the second is the removal's own, after the wait.
  const s = await setup([EP1], { shared: true, onRequest: (line, nth) => void (line === `sonarr${QUEUE}` && nth === 2 && world?.set('P-KIDS', EP2_KIDS)) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'began_playing', tv: 'Den TV', other: 'S01E02', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
  assert.equal(s.engines.episodes[501].monitored, true);
  assert.equal(s.engines.episodes[502].monitored, true);
  assert.ok(s.engines.files.has(9001));
  assert.equal(s.state.get('library.stopRemove'), null);
});

test('only this episode on a file of two: another TV that begins the other half right after the episodes stopped being followed keeps its file, and the answer says they are no longer followed', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([EP1], { shared: true, afterUnfollow: () => world?.set('P-KIDS', EP2_KIDS) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.deepEqual(res.json(), { error: 'unfollowed_kept', stopped: true });
  assert.ok(s.engines.files.has(9001));
  assert.ok(!s.events.some((e) => e.includes('DELETE')), s.events.join('\n'));
  assert.equal(s.engines.episodes[501].monitored, false);
});

test('stop and remove a film: another TV that begins the film while the engine is still asked about downloads, after the wait, keeps its file — nothing is removed, and that TV is named', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([FILM], { onRequest: (line, nth) => void (line === `radarr${QUEUE}` && nth === 2 && world?.set('P-KIDS', { ...FILM, player: 'P-KIDS', name: 'Den TV' })) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'began_playing', tv: 'Den TV', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
  assert.equal(s.state.get('library.stopRemove'), null);
});

test('stop and remove a film: when the look right before the files are taken gets no answer, or does not end in its time, nothing is removed, and it is said that the stop could not be checked', async () => {
  // Looks 1 and 2 are the checks before the stop, look 3 sees the TV stopped, look 4 is the one right before the delete.
  for (const o of [{ silentLooks: [4] }, { hangLooks: [4] }]) {
    const s = await setup([FILM], o);
    const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
    await s.app.close();
    assert.equal(res.statusCode, 503, res.body);
    assert.deepEqual(res.json(), { error: 'stop_unknown', tv: 'Study TV', stopped: true });
    assert.deepEqual(s.events, ['stop P-LIVING']);
  }
});

test('only this episode: a look that gets no answer right before the unfollow changes nothing (the stop could not be checked); one right before the delete keeps the file, and says its episodes are no longer followed', async () => {
  const before = await setup([EP1], { silentLooks: [4] });
  const a = await before.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await before.app.close();
  assert.deepEqual(a.json(), { error: 'stop_unknown', tv: 'Study TV', stopped: true });
  assert.deepEqual(before.events, ['stop P-LIVING']);
  assert.equal(before.engines.episodes[501].monitored, true);
  const after = await setup([EP1], { silentLooks: [5] });
  const b = await after.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await after.app.close();
  assert.deepEqual(b.json(), { error: 'unfollowed_kept', stopped: true });
  assert.ok(after.engines.files.has(9001));
  assert.ok(!after.events.some((e) => e.includes('DELETE')), after.events.join('\n'));
});

test('a removal with the files: a TV that begins the film while the engine is asked about downloads does not lose its file — refused as playing, with its name, and nothing is removed', async () => {
  for (const files of ['delete', 'unsorted'] as const) {
    let world: Map<string, Entry> | null = null;
    const s = await setup([], { onRequest: (line) => void (line === `radarr${QUEUE}` && world?.set('P-KIDS', { ...FILM, player: 'P-KIDS', name: 'Den TV' })) });
    world = s.playing.world;
    // The film's folder, where the engine says it is.
    const file = path.join(s.root, 'movies', 'Paper Lanterns (2021)', 'Paper Lanterns.mkv');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    const res = await s.remove('movie', 5, files);
    await s.app.close();
    assert.equal(res.statusCode, 409, `${files}: ${res.body}`);
    assert.deepEqual(res.json(), { error: 'playing', tv: 'Den TV', player: 'P-KIDS' });
    assert.ok(fs.existsSync(file), `${files}: the file was taken`);
    assert.deepEqual(deletes(s.events), [], files);
    assert.equal(s.state.get('watch.removed'), null);
  }
});

test('a removal with the files whose look right before the files are taken cannot tell what plays goes on, as its first look does', async () => {
  for (const o of [{ silentLooks: [2] }, { hangLooks: [2] }]) {
    const s = await setup([], o);
    const res = await s.remove('movie', 5, 'delete');
    await s.app.close();
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(deletes(s.events), ['radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
  }
});

test('with nothing of the title playing any more, the engines are asked what they were asked before, in the same order, and what plays is looked at right before the files are taken, with nothing in between', async () => {
  const film = await setup([FILM]);
  assert.equal((await film.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' })).statusCode, 200);
  await film.app.close();
  assert.deepEqual(film.trace, ['look', `radarr${QUEUE}`, 'radarr GET /movie/5', 'look', 'look', `radarr${QUEUE}`, 'radarr GET /movie/5', 'look', 'radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
  const one = await setup([EP1], { shared: true });
  assert.equal((await one.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' })).statusCode, 200);
  await one.app.close();
  assert.deepEqual(one.trace, [
    'sonarr GET /episode/501',
    'look',
    'sonarr GET /episode?seriesId=7',
    `sonarr${QUEUE}`,
    'sonarr GET /series/7',
    // Right before the stop, then the wait's.
    'look',
    'look',
    `sonarr${QUEUE}`,
    'look',
    'sonarr PUT /episode/monitor',
    'sonarr GET /episode?seriesId=7',
    'sonarr GET /episodefile/9001',
    'look',
    'sonarr DELETE /episodefile/9001',
  ]);
  const plain = await setup([]);
  assert.equal((await plain.remove('tv', 7, 'delete')).statusCode, 200);
  await plain.app.close();
  assert.deepEqual(plain.trace, ['look', `sonarr${QUEUE}`, 'sonarr GET /series/7', 'look', 'sonarr DELETE /series/7?deleteFiles=true&addImportListExclusion=false']);
  // Files kept: nothing is taken from under a player, and nothing is looked at.
  const keep = await setup([FILM]);
  assert.equal((await keep.remove('movie', 5, 'keep')).statusCode, 200);
  await keep.app.close();
  assert.deepEqual(keep.trace, [`radarr${QUEUE}`, 'radarr GET /movie/5', 'radarr DELETE /movie/5?deleteFiles=false&addImportExclusion=false']);
});

// ---------- Z2: a player whose page cannot be told is judged by what Plex itself says ----------

test("only this episode on a file of two, while another TV whose page cannot be told plays the other half by Plex's own numbers: nothing is stopped, nothing deleted, and the TV and its episode are named", async () => {
  const { app, events, engines, stopRemove } = await setup([EP1, denNoPage(2)], { shared: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'file_playing', tv: 'Den TV', other: 'S01E02' });
  assert.deepEqual(events, []);
  assert.equal(engines.episodes[502].monitored, true);
  assert.ok(engines.files.has(9001));
});

test("stop and remove the whole show: a second TV on another episode, whose page cannot be told and whose show is this one by Plex's own key, is stopped too", async () => {
  const { app, events, stopRemove } = await setup([EP1, denNoPage(3)]);
  const res = await stopRemove({ kind: 'tv', id: 7, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(events, ['stop P-LIVING', 'stop P-KIDS', 'sonarr DELETE /series/7?deleteFiles=true&addImportListExclusion=false']);
  assert.deepEqual(res.json().stopped, ['Study TV', 'Den TV']);
});

test('stop and remove a show, or one episode of it: another player about whose item Plex said nothing, or an episode of this show with no numbers, cannot be told — nothing is stopped and nothing removed', async () => {
  const silent: Entry = { player: 'P-KIDS', name: 'Den TV', ratingKey: '8777', page: null, item: null };
  for (const [other, body] of [
    [silent, { kind: 'tv', id: 7, player: 'P-LIVING' }],
    [silent, { kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' }],
    [denNoPage(2, { season: null, episode: null }), { kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' }],
    // An episode whose show Plex did not name.
    [denNoPage(2, { showKey: null }), { kind: 'tv', id: 7, player: 'P-LIVING' }],
  ] as const) {
    const { app, events, stopRemove } = await setup([EP1, other], { shared: true });
    const res = await stopRemove(body);
    await app.close();
    assert.equal(res.statusCode, 503, res.body);
    assert.deepEqual(res.json(), { error: 'playing_unknown' });
    assert.deepEqual(events, []);
  }
});

test('stop and remove a film: another TV on another item, whose page cannot be told, does not play the film — the removal goes on and that TV is left alone', async () => {
  for (const item of [null, { kind: 'episode', showKey: '8500', season: 1, episode: 2 }] as const) {
    const { app, events, stopRemove } = await setup([FILM, { player: 'P-KIDS', name: 'Den TV', ratingKey: '8777', page: null, item }]);
    const res = await stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
    await app.close();
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(events, ['stop P-LIVING', 'radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
  }
});

test('only this episode: another TV whose page cannot be told, on an episode that is not on the file, or on another show or a film by Plex\'s own word, does not play the file — only the named TV is stopped and the file goes', async () => {
  for (const other of [denNoPage(3), denNoPage(2, { showKey: '8600' }), { ...denNoPage(2), item: FILM_ITEM }]) {
    const { app, events, engines, stopRemove } = await setup([EP1, other], { shared: true });
    const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
    await app.close();
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(events.filter((e) => e.startsWith('stop ')), ['stop P-LIVING']);
    assert.ok(!engines.files.has(9001));
  }
});

test('stop and remove: a player that cannot be told, appearing during the wait, is never seen as stopped — the wait runs to its end, nothing is removed, and it is said that the stop could not be checked', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([EP1], { afterStop: () => world?.set('P-KIDS', { player: 'P-KIDS', name: 'Den TV', ratingKey: '8777', page: null, item: null }) });
  world = s.playing.world;
  const started = Date.now();
  const res = await s.stopRemove({ kind: 'tv', id: 7, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 503, res.body);
  assert.deepEqual(res.json(), { error: 'stop_unknown', tv: 'Study TV' });
  assert.ok(Date.now() - started >= 290, 'the wait ended early');
  assert.deepEqual(s.events, ['stop P-LIVING']);
});

test('stop and remove a show: a player that cannot be told, appearing while the engine is asked about downloads, after the wait, keeps the files — nothing is removed, and it is said that the stop could not be checked', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([EP1], { onRequest: (line, nth) => void (line === `sonarr${QUEUE}` && nth === 2 && world?.set('P-KIDS', { player: 'P-KIDS', name: 'Den TV', ratingKey: '8777', page: null, item: null })) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'tv', id: 7, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 503, res.body);
  assert.deepEqual(res.json(), { error: 'stop_unknown', tv: 'Study TV', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
});

// ---------- Z3: a TV that was never sent a stop is not said as "could not stop" ----------

test('stop and remove a film: another TV that begins it during the wait was never sent a stop — the answer says it began playing there, after the viewing was stopped, and nothing is removed', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([FILM], { afterStop: () => world?.set('P-KIDS', { ...FILM, player: 'P-KIDS', name: 'Den TV' }) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'began_playing', tv: 'Den TV', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
});

test('stop and remove: when a TV that was sent a stop still plays next to one that began meanwhile, it is the one that could not be stopped that is named', async () => {
  let world: Map<string, Entry> | null = null;
  // The TV that began meanwhile is listed first.
  const s = await setup([FILM], { stubborn: ['P-LIVING'], afterStop: () => (world?.delete('P-LIVING'), world?.set('P-KIDS', { ...FILM, player: 'P-KIDS', name: 'Den TV' }), world?.set('P-LIVING', FILM)) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.deepEqual(res.json(), { error: 'not_stopped', tv: 'Study TV' });
});

// ---------- Z4: an unfollow whose answer was lost is decided by the re-read ----------

test('only this episode on a file of two: an unfollow whose answer was lost, and that the engine took, is seen in the re-read — the file is deleted and the answer is a plain success', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { shared: true, unfollowLost: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { ok: true, episodes: 2, stopped: ['Study TV'] });
  assert.equal(events.at(-1), 'sonarr DELETE /episodefile/9001');
  assert.ok(!engines.files.has(9001));
});

test('only this episode: an unfollow that failed, and that the engine did not take, keeps the file and answers with the engine\'s own failure, as before', async () => {
  for (const o of [{ monitorFails: true }, { monitorFails: true, downAfterUnfollow: true }]) {
    const { app, events, engines, stopRemove } = await setup([EP1], o);
    const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
    await app.close();
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(res.json().stopped, true);
    assert.match(res.json().error, /engine error|500/);
    assert.ok(engines.files.has(9001));
    assert.ok(!events.some((e) => e.includes('DELETE')));
  }
});

// ---------- Z6: the page's count is compared both ways ----------

test('only this episode: a question that showed more episodes for the file than Core reads is refused like one that showed fewer — nothing is stopped and nothing removed', async () => {
  const { app, events, engines, stopRemove } = await setup([EP1], { shared: true });
  const res = await stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING', fileEpisodes: 3 });
  await app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'changed', tv: 'Study TV' });
  assert.deepEqual(events, []);
  assert.ok(engines.files.has(9001));
});

// ---------- pass 5, M1: the stop goes out on a fresh look, never on the one from before the engines were asked ----------

const NEXT_EP: Entry = { player: 'P-LIVING', name: 'Study TV', ratingKey: '8502', page: { kind: 'tv', id: 7, season: 1, episode: 2 }, item: { kind: 'episode', showKey: '8500', season: 1, episode: 2 } };

test('stop and remove a film: the named TV began another film while the engine was asked about downloads — nothing is stopped and nothing removed (changed)', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([FILM], { onRequest: (line, nth) => void (line === `radarr${QUEUE}` && nth === 1 && world?.set('P-LIVING', OTHER)) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'changed', tv: 'Study TV' });
  assert.deepEqual(s.events, []);
  assert.equal(s.state.get('library.stopRemove'), null);
});

test('stop and remove a film on two TVs: the second TV went on to another film while the engine was asked — only the TV still on the film is stopped', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([FILM, { ...FILM, player: 'P-KIDS', name: 'Den TV' }], { onRequest: (line, nth) => void (line === `radarr${QUEUE}` && nth === 1 && world?.set('P-KIDS', { ...OTHER, player: 'P-KIDS', name: 'Den TV' })) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().stopped, ['Study TV']);
  assert.deepEqual(s.events, ['stop P-LIVING', 'radarr DELETE /movie/5?deleteFiles=true&addImportExclusion=false']);
});

test('only this episode: the TV rolled on to the next episode while the engine was asked (about downloads, or about the show) — nothing is stopped, nothing unfollowed, nothing deleted', async () => {
  for (const during of [`sonarr${QUEUE}`, 'sonarr GET /series/7']) {
    let world: Map<string, Entry> | null = null;
    const s = await setup([EP1], { onRequest: (line, nth) => void (line === during && nth === 1 && world?.set('P-LIVING', NEXT_EP)) });
    world = s.playing.world;
    const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
    await s.app.close();
    assert.equal(res.statusCode, 409, `${during}: ${res.body}`);
    assert.deepEqual(res.json(), { error: 'changed', tv: 'Study TV' });
    assert.deepEqual(s.events, [], during);
    assert.equal(s.engines.episodes[501].monitored, true);
    assert.ok(s.engines.files.has(9001));
  }
});

test('stop and remove: the named TV stopped by itself while the engine was asked — nothing is stopped and nothing removed (changed)', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([FILM], { onRequest: (line, nth) => void (line === `radarr${QUEUE}` && nth === 1 && world?.delete('P-LIVING')) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.deepEqual(res.json(), { error: 'changed', tv: '' });
  assert.deepEqual(s.events, []);
});

test('stop and remove: when the look right before the stop gets no answer, or does not end in its time, nothing is stopped and nothing removed (what plays cannot be told)', async () => {
  for (const o of [{ silentLooks: [2] }, { hangLooks: [2] }]) {
    const s = await setup([FILM], o);
    const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
    await s.app.close();
    assert.equal(res.statusCode, 503, res.body);
    assert.deepEqual(res.json(), { error: 'playing_unknown' });
    assert.deepEqual(s.events, []);
    assert.equal(s.state.get('library.stopRemove'), null);
  }
});

test('only this episode on a file of two: another TV that begins the other half while the engine is asked, before the stop, refuses — nothing is stopped, and that TV and its episode are named', async () => {
  let world: Map<string, Entry> | null = null;
  const s = await setup([EP1], { shared: true, onRequest: (line, nth) => void (line === `sonarr${QUEUE}` && nth === 1 && world?.set('P-KIDS', EP2_KIDS)) });
  world = s.playing.world;
  const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await s.app.close();
  assert.deepEqual(res.json(), { error: 'file_playing', tv: 'Den TV', other: 'S01E02' });
  assert.deepEqual(s.events, []);
});

test('the look right before the stop is the last thing before the first stop: the intent is saved and the stop goes out with nothing asked in between', async () => {
  const s = await setup([FILM]);
  const stop = s.playing.source.stop;
  s.playing.source.stop = async (player: string) => (s.trace.push(`stop ${player}`), stop(player));
  assert.equal((await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' })).statusCode, 200);
  await s.app.close();
  assert.deepEqual(s.trace.slice(0, 5), ['look', `radarr${QUEUE}`, 'radarr GET /movie/5', 'look', 'stop P-LIVING']);
});

// ---------- pass 5, L1: a page of the show that names no episode ----------

test("only this episode on a file of two: another TV whose page names the show and no episode is judged by Plex's own numbers — on the other half it refuses, and with no word from Plex it cannot be told; nothing is stopped", async () => {
  const bare = (item: Item | null): Entry => ({ player: 'P-KIDS', name: 'Den TV', ratingKey: '8502', page: { kind: 'tv', id: 7 }, item });
  const half = await setup([EP1, bare({ kind: 'episode', showKey: '8500', season: 1, episode: 2 })], { shared: true });
  const a = await half.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
  await half.app.close();
  assert.deepEqual(a.json(), { error: 'file_playing', tv: 'Den TV', other: 'S01E02' });
  assert.deepEqual(half.events, []);
  // No word from Plex, no numbers, or a word that does not fit the page (a film): cannot tell.
  for (const item of [null, { kind: 'episode', showKey: null, season: null, episode: null }, FILM_ITEM] as const) {
    const s = await setup([EP1, bare(item)], { shared: true });
    const res = await s.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' });
    await s.app.close();
    assert.equal(res.statusCode, 503, res.body);
    assert.deepEqual(res.json(), { error: 'playing_unknown' });
    assert.deepEqual(s.events, []);
    assert.ok(s.engines.files.has(9001));
  }
  // An episode that is not on the file: it does not play the file.
  const off = await setup([EP1, bare({ kind: 'episode', showKey: null, season: 1, episode: 3 })], { shared: true });
  assert.equal((await off.stopRemove({ kind: 'tv', id: 7, episodeId: 501, player: 'P-LIVING' })).statusCode, 200);
  await off.app.close();
  assert.deepEqual(off.events.filter((e) => e.startsWith('stop ')), ['stop P-LIVING']);
});

// ---------- pass 5, L3: the title removed meanwhile from another device ----------

test('stop and remove: a title another device removed during the wait is answered as no longer in the library, after the stop — never as a removal that did not work', async () => {
  let gone = false;
  const s = await setup([FILM], { afterStop: () => (gone = true) });
  const read = s.engines.radarr.get;
  s.engines.radarr.get = async (p: string) => {
    if (gone && p === '/movie/5') throw new HttpError(404, 'not found', '/api/v3');
    return read(p);
  };
  const res = await s.stopRemove({ kind: 'movie', id: 5, player: 'P-LIVING' });
  await s.app.close();
  assert.equal(res.statusCode, 404, res.body);
  assert.deepEqual(res.json(), { error: 'not_found', stopped: true });
  assert.deepEqual(s.events, ['stop P-LIVING']);
  assert.equal(s.state.get('library.stopRemove'), null);
});
