import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packroutes-'));
const { libraryRoutes } = await import('../src/routes/library.ts');
const { HttpError } = await import('../src/engines/http.ts');

// The real store hands out a fresh copy on every read. `dump` is everything stored; `onGet` is told of each read.
const copyState = () => {
  const mem = new Map<string, string>();
  const s = {
    onGet: undefined as ((k: string) => void) | undefined,
    get: <T>(k: string) => (s.onGet?.(k), mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null),
    set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)),
    dump: () => JSON.stringify([...mem].sort()),
  };
  return s;
};

async function routes(state: ReturnType<typeof copyState>, engines: Record<string, unknown>, priority: { request(kind: string, ids: unknown[]): void } = { request() {} }) {
  const app = Fastify();
  const stack = { engines: () => engines, status: async () => ({ phase: 'ready' }) };
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: priority as never, settings: { get: () => ({}) } as never, state: state as never });
  return app;
}

test('taking one episode from a pack: a grab Sonarr answers too late keeps the one-episode job; one Sonarr refused leaves the jobs as they were', async () => {
  const state = copyState();
  const before = { title: 'Show.S01.720p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: 1, hash: 'p', selected: true };
  state.set('packs.partial', [before]);
  let answer: Error = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const grabbed: unknown[] = [];
  const sonarr = {
    post: async (_p: string, b: unknown) => {
      grabbed.push(b); // Sonarr goes on and sends the pack to qBittorrent…
      throw answer; // …but answers after the 60 s client timeout, or refuses it
    },
  };
  const app = await routes(state, { sonarr });
  const take = (title: string) => app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: title, indexerId: 3, title, seriesId: 1, season: 1, episode: { id: 13, number: 3 } } });

  // The job of the pack before stays stored, with a note of the job that replaced it (`replacedBy`): its pack is
  // let go only once the new one is really there, and a refusal leaves it as it was.
  const jobs = () => state.get<{ title: string; releasing?: number; replacedBy?: string }[]>('packs.partial')!.map((j) => [j.title, !!j.releasing, j.replacedBy?.split('|')[1]]);
  const slow = await take('Show.S01.1080p');
  assert.equal(slow.statusCode, 200);
  assert.deepEqual(jobs(), [['Show.S01.720p', false, 'Show.S01.1080p'], ['Show.S01.1080p', false, undefined]]);

  answer = Object.assign(new Error('HTTP 400 /release: rejected'), { status: 400 });
  const refused = await take('Show.S01.2160p');
  await app.close();
  assert.ok(refused.statusCode >= 400);
  assert.deepEqual(jobs(), [['Show.S01.720p', false, 'Show.S01.1080p'], ['Show.S01.1080p', false, undefined]]);
  assert.equal(grabbed.length, 2);
});

// Sonarr answers each grab only when the test says so (Prowlarr slow to fetch the release).
function slowSonarr() {
  const asked: string[] = [];
  const pending: { ok: () => void; no: (e: Error) => void }[] = [];
  const sonarr = { post: (_p: string, b: { guid: string }) => new Promise<void>((ok, no) => void (asked.push(b.guid), pending.push({ ok: () => ok(), no }))) };
  return { sonarr, asked, pending };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('two taps on "only this episode" while Sonarr is slow, then Sonarr refuses: both taps say so and the job before comes back', async () => {
  const state = copyState();
  const before = { title: 'Show.S01.720p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: 1, hash: 'p', selected: true };
  state.set('packs.partial', [before]);
  const { sonarr, asked, pending } = slowSonarr();
  const app = await routes(state, { sonarr });
  const take = () => app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g1', indexerId: 3, title: 'Show.S01.1080p', seriesId: 1, season: 1, episode: { id: 13, number: 3 } } });
  const first = take();
  await tick();
  const second = take(); // the owner taps again: nothing seemed to happen
  await tick();
  for (const p of pending) p.no(new HttpError(409, 'Getting release from indexer failed', 'http://sonarr/api/v3/release'));
  const [one, two] = await Promise.all([first, second]);
  await app.close();
  assert.deepEqual([one.statusCode >= 400, two.statusCode >= 400], [true, true], `answers ${one.statusCode} ${two.statusCode} ${two.body}`);
  assert.equal(asked.length, 1, 'one grab for one pack');
  assert.deepEqual(state.get('packs.partial'), [before]);
});

test('two taps on "only this episode" while Sonarr is slow, then Sonarr takes it: one grab, both taps ok, one job', async () => {
  const state = copyState();
  const { sonarr, asked, pending } = slowSonarr();
  const app = await routes(state, { sonarr });
  const take = (id: number, n: number) => app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g1', indexerId: 3, title: 'Show.S01.1080p', seriesId: 1, season: 1, episode: { id, number: n } } });
  const first = take(13, 3);
  await tick();
  const second = take(13, 3);
  const other = take(14, 4); // another episode of the same pack, from the second device
  await tick();
  for (const p of pending) p.ok();
  const answers = await Promise.all([first, second, other]);
  await app.close();
  assert.deepEqual(answers.map((a) => a.statusCode), [200, 200, 200]);
  assert.equal(asked.length, 1);
  assert.deepEqual(state.get<{ episodeId: number }[]>('packs.partial')!.map((j) => j.episodeId).sort(), [13, 14]);
});

test('two packs picked for the same episode while Sonarr is slow, both refused: the job before comes back, not a refused one', async () => {
  const state = copyState();
  const before = { title: 'Show.S01.720p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: 1, hash: 'p', selected: true };
  state.set('packs.partial', [before]);
  const { sonarr, pending } = slowSonarr();
  const app = await routes(state, { sonarr });
  const take = (title: string) => app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: title, indexerId: 3, title, seriesId: 1, season: 1, episode: { id: 13, number: 3 } } });
  const a = take('Show.S01.1080p');
  await tick();
  const b = take('Show.S01.2160p');
  await tick();
  for (const p of pending) p.no(new HttpError(400, 'rejected', 'http://sonarr/api/v3/release'));
  await Promise.all([a, b]);
  await app.close();
  assert.deepEqual(state.get('packs.partial'), [before]);
});

test('a grab Sonarr answers with an error whose text mentions a time-out (its own indexer fetch) is a refusal, not "slow"', async () => {
  const state = copyState();
  const before = { title: 'Show.S01.720p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: 1, hash: 'p', selected: true };
  state.set('packs.partial', [before]);
  const sonarr = {
    post: async () => {
      throw new HttpError(500, '{"message":"The request was canceled due to the configured HttpClient.Timeout of 100 seconds elapsing."}', 'http://sonarr/api/v3/release');
    },
  };
  const app = await routes(state, { sonarr });
  const res = await app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g', indexerId: 3, title: 'Show.S01.1080p', seriesId: 1, season: 1, episode: { id: 13, number: 3 } } });
  await app.close();
  assert.ok(res.statusCode >= 400, `answered ${res.statusCode} ${res.body}`);
  assert.deepEqual(state.get('packs.partial'), [before]);
});

test('cancelling a public pack whose delete qBittorrent did not take answers an error and keeps the pack followed', async () => {
  const hash = 'd'.repeat(40);
  const state = copyState();
  state.set('packs.series', [{ seriesId: 2, show: 'Other', title: 'Other.S01-S03', mode: { kind: 'missing' }, hash, at: Date.now() }]);
  const qbit = {
    torrents: async () => [{ hash, name: 'Other.S01-S03', category: 'cineharbor-packs', tracker: 'udp://open.tracker/announce', progress: 0.4, size: 1e9, ratio: 0, seeding_time: 0, state: 'downloading' }],
    deleteTorrents: async () => {
      throw new Error('qBittorrent restarting');
    },
  };
  const app = await routes(state, { qbit });
  const res = await app.inject({ method: 'POST', url: '/api/series-packs/cancel', payload: { hash } });
  await app.close();
  assert.equal(res.statusCode, 502);
  assert.equal(state.get<unknown[]>('packs.series')!.length, 1);
});

// A one-episode pack job (S01E03 of pack P) whose pack is let go: at its week's end, or because its episode is
// in the library. Sonarr's queue holds P's records 5 and 6 until they are taken off. Beside it, a job of
// another pack (O) that has nothing to do with P. The hooks run inside the queue read (`onQueue`) and inside
// each delete (`onDelete`), while Sonarr has not answered yet; `onEpisode` inside the round's read of an
// episode's file, `onGrab` inside a grab (it can throw: Sonarr refuses, or answers too late). `fail` makes
// Sonarr fail the queue read or the deletes; `refuse` makes it refuse every grab; `episode: 'fail'` makes it not
// answer which file an episode has. `touched` lists every call that would stop or remove a torrent in qBittorrent;
// `arrive` puts another pack's torrent into qBittorrent's list.
type Hooks = {
  onQueue?: () => Promise<unknown>;
  onDelete?: (n: number) => Promise<unknown>;
  onEpisode?: () => Promise<unknown>;
  onGrab?: (b: { guid: string }) => Promise<unknown>;
  fail?: () => 'read' | 'delete' | null;
  refuse?: boolean;
  episode?: 'fail';
  stored?: Record<string, unknown>;
};
function releasing(state: ReturnType<typeof copyState>, how: 'week' | 'imported', o: Hooks = {}) {
  const deleted: number[] = [];
  const grabs: unknown[] = [];
  const touched: string[] = [];
  const box = { records: [{ id: 5, downloadId: 'P' }, { id: 6, downloadId: 'P' }], torrents: [] as { hash: string; name: string; added_on: number; progress: number; state: string }[] };
  const engines = {
    qbit: {
      torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor((Date.now() - 9 * 86_400_000) / 1000), progress: how === 'imported' ? 1 : 0.4, state: 'stalledDL' }, ...box.torrents],
      files: async () => [1, 2, 3].map((n) => ({ index: n - 1, name: `Show.S01.1080p/Show.S01E0${n}.mkv` })),
      setFilePriority: async (_h: string, _ids: number[], _p: number) => {},
      deleteTorrents: async (h: string[]) => void touched.push(`delete ${h.join()}`),
      stopTorrents: async (h: string[]) => void touched.push(`stop ${h.join()}`),
    },
    sonarr: {
      get: async (p: string) => {
        if (p.startsWith('/episode/')) {
          await o.onEpisode?.();
          if (o.episode === 'fail') throw new Error('timeout');
          return how === 'imported' && p === '/episode/13' ? { hasFile: true, episodeFileId: 77 } : { hasFile: false };
        }
        if (p.startsWith('/queue')) {
          await o.onQueue?.();
          if (o.fail?.() === 'read') throw new Error('timeout');
          return { records: box.records };
        }
        throw new Error(p);
      },
      delete: async (p: string) => {
        const id = Number(/\/queue\/(\d+)/.exec(p)![1]);
        await o.onDelete?.(deleted.length + 1);
        if (o.fail?.() === 'delete') throw new HttpError(500, 'Internal Server Error', 'http://sonarr/api/v3/queue');
        deleted.push(id);
        box.records = box.records.filter((r) => r.id !== id);
      },
      post: async (_p: string, b: { guid: string }) => {
        grabs.push(b);
        // The torrent is still in qBittorrent (a pack let go keeps seeding): adding it again answers 409.
        if (o.refuse) throw new HttpError(500, 'Download client failed to add torrent: Conflict', 'http://sonarr/api/v3/release');
        await o.onGrab?.(b);
      },
    },
  };
  const at = how === 'week' ? Date.now() - 7 * 86_400_000 - 60_000 : Date.now() - 86_400_000;
  state.set('packs.partial', [
    // As this version stores a job whose files it chose: `whole` answered (K17).
    { title: 'Other.S02.720p', seriesId: 2, episodeId: 21, season: 2, episode: 1, at: Date.now() - 86_400_000, hash: 'o', selected: true, whole: false, fileId: 0 },
    { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at, hash: 'p', selected: true, whole: false, fileId: 0, ...o.stored },
  ]);
  // Another pack's torrent reaches qBittorrent (Sonarr sent it): the round finds its job by the release name.
  const arrive = (name: string, hash: string) => void box.torrents.push({ hash, name, added_on: Math.floor(Date.now() / 1000), progress: 0, state: 'stalledDL' });
  return { engines, deleted, grabs, box, touched, arrive };
}
type App = Awaited<ReturnType<typeof routes>>;
const tapE01 = (app: App) => app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g1', indexerId: 3, title: 'Show.S01.1080p', seriesId: 1, season: 1, episode: { id: 11, number: 1 } } });
const round = async (state: ReturnType<typeof copyState>, engines: unknown, ms: number) => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const stop = startPartialPacks({ engines: () => engines, status: async () => ({ phase: 'ready' }) } as never, state as never, () => {}, 20);
  await new Promise((r) => setTimeout(r, ms));
  stop();
  // A round still on its way finishes before the test reads what it wrote.
  await new Promise((r) => setTimeout(r, 30));
};
// Runs the round again and again until `done` holds, at most `max` rounds and a few seconds; answers how many ran.
// The fakes answer without a timer, so a round that started is over whenever `done` is looked at; once `done` holds or
// `max` rounds ran, a round that starts finds the engines not ready and does nothing. So no test waits a fixed time.
const roundsUntil = async (state: ReturnType<typeof copyState>, engines: unknown, done: () => boolean, max = 40, limitMs = 5000, log: (m: string) => void = () => {}) => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  let n = 0;
  let over = false;
  const status = async () => (over || n >= max ? { phase: 'starting' } : (n++, { phase: 'ready' }));
  const stop = startPartialPacks({ engines: () => engines, status } as never, state as never, log, 5);
  const end = Date.now() + limitMs;
  while (!over) {
    await new Promise((r) => setTimeout(r, 5));
    over = n >= max || Date.now() > end || done();
  }
  stop();
  return n;
};
// The jobs of pack P as [episode, hash]; the job of the other pack is always left as it was.
const showJobs = (state: ReturnType<typeof copyState>) => {
  const jobs = state.get<{ episodeId: number; title: string; hash?: string }[]>('packs.partial') ?? [];
  assert.ok(jobs.some((j) => j.episodeId === 21 && j.hash === 'o'), `the other pack's job stays: ${JSON.stringify(jobs)}`);
  return jobs.filter((j) => j.title === 'Show.S01.1080p').map((j) => [j.episodeId, j.hash]);
};

test('an episode taken from a pack while the round reads Sonarr\'s queue to let the pack go follows the pack: the round sees it, nothing is taken off the queue, and Sonarr is asked for no grab', async () => {
  for (const how of ['week', 'imported'] as const) {
    const state = copyState();
    let app: App | undefined;
    let answer: number | undefined;
    const { engines, deleted, grabs } = releasing(state, how, {
      onQueue: async () => void (answer ??= (await tapE01(app!)).statusCode),
    });
    app = await routes(state, engines);
    await round(state, engines, 100);
    await app.close();
    assert.equal(answer, 200, how);
    assert.equal(grabs.length, 0, `${how}: a stored job of the pack means Sonarr still tracks it`);
    assert.deepEqual(deleted, [], `${how}: the new job needs the pack in Sonarr's queue`);
    assert.deepEqual(showJobs(state), [[11, 'p']], how);
  }
});

test('an episode taken from a pack while one of the deletes that let it go is on its way is refused at once: nothing is saved, Sonarr is asked for no grab, and the pack is let go', async () => {
  for (const how of ['week', 'imported'] as const) {
    for (const during of [1, 2]) {
      const what = `${how}, tap during delete ${during}`;
      const state = copyState();
      let app: App | undefined;
      let res: Awaited<ReturnType<typeof tapE01>> | undefined;
      const { engines, deleted, grabs } = releasing(state, how, {
        onDelete: async (n) => {
          if (n === during && !res) res = await tapE01(app!);
        },
      });
      app = await routes(state, engines);
      await round(state, engines, 100);
      await app.close();
      assert.equal(res?.statusCode, 409, what);
      assert.equal(res?.json().error, 'pack_let_go', what);
      assert.equal(grabs.length, 0, what);
      assert.deepEqual(deleted, [5, 6], `${what}: the pack is let go whole`);
      assert.deepEqual(showJobs(state), [], what);
    }
  }
});

test('an episode taken from a pack in the extra day after a delete that let it go failed is refused; the pack is let go once Sonarr takes the delete', async () => {
  for (const how of ['week', 'imported'] as const) {
    const state = copyState();
    let broken = true;
    const { engines, deleted, grabs } = releasing(state, how, { fail: () => (broken ? 'delete' : null) });
    const app = await routes(state, engines);
    await round(state, engines, 60);
    assert.deepEqual(deleted, [], how);
    assert.equal(showJobs(state).length, 1, `${how}: the job stays, its release tried again`);
    const res = await tapE01(app);
    assert.equal(res.statusCode, 409, how);
    assert.equal(res.json().error, 'pack_let_go', how);
    assert.equal(grabs.length, 0, how);
    assert.equal(showJobs(state).length, 1, `${how}: nothing saved`);
    broken = false;
    await round(state, engines, 60);
    await app.close();
    assert.deepEqual(deleted, [5, 6], how);
    assert.deepEqual(showJobs(state), [], how);
  }
});

test('an episode taken from a pack in the extra day after Sonarr\'s queue could not be read follows the pack, and the pack stays in Sonarr\'s queue for it', async () => {
  for (const how of ['week', 'imported'] as const) {
    const state = copyState();
    let broken = true;
    const { engines, deleted, grabs } = releasing(state, how, { fail: () => (broken ? 'read' : null) });
    const app = await routes(state, engines);
    await round(state, engines, 60);
    assert.equal(showJobs(state).length, 1, `${how}: the job stays, its release tried again`);
    const res = await tapE01(app);
    assert.equal(res.statusCode, 200, how);
    assert.equal(grabs.length, 0, `${how}: nothing was taken off the queue yet: Sonarr still tracks the pack`);
    broken = false;
    await round(state, engines, 60);
    await app.close();
    assert.deepEqual(deleted, [], `${how}: the pack stays for the new job`);
    // At the week's end the old job ends; an imported one stays the new job's mate, let go with it (I2).
    assert.deepEqual(showJobs(state), how === 'week' ? [[11, 'p']] : [[13, 'p'], [11, 'p']], how);
  }
});

test('a restart of CineHarbor between the mark that a pack is being let go and its delete: the taps are still refused and the next round lets the pack go', async () => {
  for (const how of ['week', 'imported'] as const) {
    const state = copyState();
    // As stored before the restart: the mark was written, no delete went out. On the imported path the round
    // had not stored that the episode is in the library, and Sonarr does not say so now either.
    const { engines, deleted, grabs } = releasing(state, how, { stored: { releasing: Date.now() - 60_000 }, episode: how === 'imported' ? 'fail' : undefined });
    const app = await routes(state, engines);
    const res = await tapE01(app);
    assert.equal(res.statusCode, 409, how);
    assert.equal(grabs.length, 0, how);
    await round(state, engines, 60);
    await app.close();
    assert.deepEqual(deleted, [5, 6], how);
    assert.deepEqual(showJobs(state), [], how);
  }
});

test('an episode taken while a pack is being let go, with a Sonarr that would refuse a grab of it, never starts a grab and never leaves the pack in Sonarr\'s queue with no job following it', async () => {
  // The checker's M1: the tap comes during the queue read of the release. Its M2: during the extra day after a
  // failed queue read (the job carries `releaseFailedAt`). Its variant: during a delete.
  for (const how of ['week', 'imported'] as const) {
    for (const when of ['queue read', 'extra day', 'delete'] as const) {
      const what = `${how}, ${when}`;
      const state = copyState();
      let app: App | undefined;
      let answer: number | undefined;
      const tap = async () => void (answer ??= (await tapE01(app!)).statusCode);
      const { engines, grabs, box } = releasing(state, how, {
        refuse: true,
        onQueue: when === 'queue read' ? tap : undefined,
        onDelete: when === 'delete' ? tap : undefined,
        stored: when === 'extra day' ? { releaseFailedAt: Date.now() - 3_600_000 } : undefined,
      });
      app = await routes(state, engines);
      if (when === 'extra day') await tap();
      await round(state, engines, 100);
      await app.close();
      assert.ok(answer, what);
      assert.equal(grabs.length, 0, `${what}: no grab can start`);
      const jobs = showJobs(state);
      assert.ok(jobs.length > 0 || box.records.length === 0, `${what}: no job follows pack P any more, yet its records ${JSON.stringify(box.records)} stay in Sonarr's queue for good`);
    }
  }
});

// The owner took S01E03 out of pack P; it is slow, so he picks the same episode from another pack.
const tapE03 = (app: App, title = 'Show.S01.720p.OTHER', guid = 'g2') => app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid, indexerId: 3, title, seriesId: 1, season: 1, episode: { id: 13, number: 3 } } });
type Job = { episodeId: number; seriesId: number; title: string; at: number; hash?: string; releasing?: number; replacedBy?: string };
const partial = (state: ReturnType<typeof copyState>) => state.get<Job[]>('packs.partial') ?? [];
const inWeek = { at: Date.now() - 3 * 86_400_000 };
const gate = () => {
  let open: (e?: Error) => void = () => {};
  const p = new Promise<void>((ok, no) => void (open = (e) => (e ? no(e) : ok())));
  return { p, open };
};
const SLOW = () => Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
const REFUSE = () => new HttpError(500, 'Download client failed to add torrent', 'http://sonarr/api/v3/release');
// The jobs of pack P as [episode, marked, the title of the job that replaced it].
const pJobs = (state: ReturnType<typeof copyState>) => partial(state).filter((j) => j.hash === 'p').map((j) => [j.episodeId, !!j.releasing, j.replacedBy?.split('|')[1]]);
// The titles of the jobs of S01E03.
const e03 = (state: ReturnType<typeof copyState>) => partial(state).filter((j) => j.episodeId === 13).map((j) => j.title);
// A job's `at` moved back: its 30 minutes to reach qBittorrent are over. It is the same job 31 minutes older, so a
// note that points at it (`episodeId|title|at`) follows.
const aged = (state: ReturnType<typeof copyState>, title: string) => {
  const at = Date.now() - 31 * 60_000;
  const list = partial(state);
  const ids = new Map(list.filter((j) => j.title === title).map((j) => [`${j.episodeId}|${j.title}|${j.at}`, `${j.episodeId}|${j.title}|${at}`]));
  state.set('packs.partial', list.map((j) => ({ ...j, ...(j.title === title ? { at } : {}), ...(j.replacedBy && ids.has(j.replacedBy) ? { replacedBy: ids.get(j.replacedBy) } : {}) })));
};
// What Home and the show page show of S01E03, from pack P and from the other pack (by its name until its torrent is
// found; Sonarr's queue has a record of it only while its job is stored).
const shownE03 = async (state: ReturnType<typeof copyState>) => {
  const { partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  const sel = partialSelection(state as never);
  const other = partial(state).some((j) => j.title === 'Show.S01.720p.OTHER') ? [{ title: 'Show.S01.720p.OTHER', episodeId: 13 }] : [];
  const records: { downloadId?: string; title?: string; episodeId: number }[] = [{ downloadId: 'P', episodeId: 13 }, ...other];
  return records.filter((r) => reallyWanted(sel, r)).map((r) => r.downloadId ?? r.title);
};

test('the same episode picked from another pack lets the first pack go: its records leave Sonarr\'s queue, its torrent is left to seed, and no job is left for it', async () => {
  // The checker's R3X: both paths; inside the week, past it, in the extra day after a failed read, and marked
  // after a failed delete. The first pack is let go once the other pack's torrent is in qBittorrent.
  for (const how of ['week', 'imported'] as const) {
    for (const stored of [inWeek, {}, { releaseFailedAt: Date.now() - 3_600_000 }, { releaseFailedAt: Date.now() - 3_600_000, releasing: Date.now() - 3_600_000 }]) {
      const what = `${how} ${JSON.stringify(stored)}`;
      const state = copyState();
      const { engines, deleted, grabs, box, touched, arrive } = releasing(state, how, { stored });
      const app = await routes(state, engines);
      const res = await tapE03(app);
      arrive('Show.S01.720p.OTHER', 'q');
      await round(state, engines, 80);
      await app.close();
      assert.equal(res.statusCode, 200, what);
      assert.equal(grabs.length, 1, `${what}: the other pack is grabbed`);
      assert.deepEqual(deleted, [5, 6], `${what}: pack P is off Sonarr's queue (still there: ${JSON.stringify(box.records)})`);
      assert.deepEqual(touched, [], `${what}: its torrent is neither stopped nor removed`);
      assert.deepEqual(showJobs(state), [], `${what}: no job is left for pack P`);
      assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], `${what}: the episode comes from the other pack`);
    }
  }
});

test('the same episode picked from another pack that Sonarr refuses: the first pack\'s job comes back unmarked, and the first pack stays followed', async () => {
  const state = copyState();
  const { engines, deleted, grabs } = releasing(state, 'week', { stored: inWeek, refuse: true });
  const app = await routes(state, engines);
  const res = await tapE03(app);
  assert.ok(res.statusCode >= 400, `answered ${res.statusCode}`);
  await round(state, engines, 60);
  assert.deepEqual(deleted, []);
  assert.deepEqual(pJobs(state), [[13, false, undefined]]);
  // Another episode of P still follows the pack, with no grab.
  assert.equal((await tapE01(app)).statusCode, 200);
  await app.close();
  assert.equal(grabs.length, 1, 'only the refused grab');
  assert.deepEqual(showJobs(state), [[13, 'p'], [11, 'p']]);
});

test('the same episode picked from another pack whose grab Sonarr answers too late lets the first pack go once that pack\'s torrent is in qBittorrent', async () => {
  const state = copyState();
  const { engines, deleted, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: SLOW });
  const app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  await round(state, engines, 60);
  assert.deepEqual(deleted, [], 'not before the other pack is there');
  assert.deepEqual(pJobs(state), [[13, false, 'Show.S01.720p.OTHER']]);
  assert.deepEqual(await shownE03(state), ['P'], 'the episode is shown once, from the first pack, until the new pack is there');
  arrive('Show.S01.720p.OTHER', 'q');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
});

test('another pack whose grab Sonarr answered too late and that never reaches qBittorrent does not cost the episode: the first pack is not let go', async () => {
  // The checker's R4a.
  const state = copyState();
  const { engines, deleted } = releasing(state, 'week', { stored: inWeek, onGrab: SLOW });
  const app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  // 31 minutes later the other pack's torrent never appeared (Sonarr failed after our time limit).
  aged(state, 'Show.S01.720p.OTHER');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [], `S01E03 comes from nowhere now: pack P taken off Sonarr's queue, jobs ${JSON.stringify(partial(state))}`);
  assert.deepEqual(pJobs(state), [[13, false, undefined]], 'the first pack\'s job is an ordinary one again');
  assert.deepEqual(await shownE03(state), ['P'], 'and the episode is shown on its way from it');
});

test('a round that lets the first pack\'s other episode go while the same episode is being picked from another pack keeps the first pack, and Sonarr\'s refusal then leaves its job following a pack still in Sonarr\'s queue', async () => {
  // The checker's R4b.
  const state = copyState();
  const g = gate();
  const { engines, deleted } = releasing(state, 'week', { stored: inWeek, onGrab: () => g.p });
  // S01E04 of pack P, past its week.
  state.set('packs.partial', [...partial(state), { title: 'Show.S01.1080p', seriesId: 1, episodeId: 14, season: 1, episode: 4, at: Date.now() - 8 * 86_400_000, hash: 'p', selected: true, whole: false, fileId: 0 }]);
  const app = await routes(state, engines);
  const t = tapE03(app);
  await tick();
  await round(state, engines, 60);
  g.open(REFUSE());
  assert.ok((await t).statusCode >= 400);
  await round(state, engines, 60);
  await app.close();
  assert.deepEqual(deleted, [], 'pack P stays in Sonarr\'s queue for S01E03');
  assert.deepEqual(pJobs(state), [[13, false, undefined]]);
});

test('the same episode picked from another pack, while another episode taken from the first pack still waits: the first pack stays followed for that one', async () => {
  const state = copyState();
  const { engines, deleted, arrive } = releasing(state, 'week', { stored: inWeek });
  state.set('packs.partial', [...partial(state), { title: 'Show.S01.1080p', seriesId: 1, episodeId: 14, season: 1, episode: 4, at: Date.now() - 86_400_000, hash: 'p', selected: true, whole: false, fileId: 0 }]);
  const app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  arrive('Show.S01.720p.OTHER', 'q');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, []);
  assert.deepEqual(pJobs(state), [[14, false, undefined]]);
});

test('the same episode picked from a pack already followed lets the first pack go at the round\'s next look, with no grab', async () => {
  const state = copyState();
  const { engines, deleted, grabs } = releasing(state, 'week', { stored: inWeek });
  state.set('packs.partial', [...partial(state), { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 17, season: 1, episode: 7, at: Date.now() - 86_400_000, hash: 'q', selected: true, fileId: 0 }]);
  const app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  await round(state, engines, 80);
  await app.close();
  assert.equal(grabs.length, 0);
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
  assert.deepEqual(e03(state), ['Show.S01.720p.OTHER']);
});

test('a third tap of the same episode while the first pack waits to be let go keeps the first pack marked, and it is let go once Sonarr takes the delete', async () => {
  const state = copyState();
  let broken = true;
  let refuse = false;
  const { engines, deleted, arrive } = releasing(state, 'week', {
    stored: inWeek,
    fail: () => (broken ? 'delete' : null),
    onGrab: async () => {
      if (refuse) throw REFUSE();
    },
  });
  const app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  arrive('Show.S01.720p.OTHER', 'q');
  await round(state, engines, 80);
  const marked = () => partial(state).filter((j) => j.hash === 'p').map((j) => [j.episodeId, !!j.releasing]);
  assert.deepEqual(marked(), [[13, true]], 'the delete failed: pack P stays marked, its release tried again');
  // The same pack again (already followed), then a pack Sonarr refuses, then a third pack.
  assert.equal((await tapE03(app)).statusCode, 200);
  refuse = true;
  assert.ok((await tapE03(app, 'Show.S01.480p.REFUSED', 'g4')).statusCode >= 400);
  refuse = false;
  assert.equal((await tapE03(app, 'Show.S01.2160p.THIRD', 'g3')).statusCode, 200);
  assert.deepEqual(marked(), [[13, true]], 'the mark survives every tap, one job of it');
  assert.deepEqual(pJobs(state), [[13, true, undefined]], 'a tap writes no note into a job being let go');
  assert.equal((await tapE01(app)).statusCode, 409, 'pack P is still refused');
  broken = false;
  arrive('Show.S01.2160p.THIRD', 't');
  await round(state, engines, 120);
  await app.close();
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
  assert.deepEqual(e03(state), ['Show.S01.2160p.THIRD']);
});

test('the same episode picked on a second device from a pack already being grabbed for another episode lets the first pack go', async () => {
  const state = copyState();
  const g = gate();
  const { engines, deleted, grabs, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: () => g.p });
  const app = await routes(state, engines);
  // The first device takes S01E05 from the other pack; Sonarr is slow to answer.
  const first = app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g2', indexerId: 3, title: 'Show.S01.720p.OTHER', seriesId: 1, season: 1, episode: { id: 15, number: 5 } } });
  await tick();
  const second = tapE03(app);
  await tick();
  g.open();
  assert.deepEqual([(await first).statusCode, (await second).statusCode], [200, 200]);
  arrive('Show.S01.720p.OTHER', 'q');
  await round(state, engines, 80);
  await app.close();
  assert.equal(grabs.length, 1, 'one grab for one pack');
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
});

test('two other packs picked for the same episode, the first refused after the second was taken: the first pack is let go once the second is there', async () => {
  const state = copyState();
  const g = gate();
  const { engines, deleted, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: (b) => (b.guid === 'g2' ? g.p : Promise.resolve()) });
  const app = await routes(state, engines);
  const first = tapE03(app);
  await tick();
  assert.equal((await tapE03(app, 'Show.S01.2160p.THIRD', 'g3')).statusCode, 200);
  g.open(REFUSE());
  assert.ok((await first).statusCode >= 400);
  // The refused job is gone; the first pack's job now waits for the second pack.
  assert.deepEqual(pJobs(state), [[13, false, 'Show.S01.2160p.THIRD']]);
  arrive('Show.S01.2160p.THIRD', 't');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
  assert.deepEqual(e03(state), ['Show.S01.2160p.THIRD']);
});

test('two episodes of a pack each picked from another pack: when one of them is refused the first pack stays followed for it, and when both are taken it is let go', async () => {
  for (const answers of [['take', 'refuse'], ['refuse', 'take'], ['take', 'take']] as ('take' | 'refuse')[][]) {
    const what = answers.join(', ');
    const state = copyState();
    const gates = { g2: gate(), g4: gate() };
    const { engines, deleted, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: (b) => gates[b.guid as 'g2' | 'g4'].p });
    state.set('packs.partial', [...partial(state), { title: 'Show.S01.1080p', seriesId: 1, episodeId: 14, season: 1, episode: 4, at: Date.now() - 86_400_000, hash: 'p', selected: true, whole: false, fileId: 0 }]);
    const app = await routes(state, engines);
    const three = tapE03(app);
    const four = app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g4', indexerId: 3, title: 'Show.S01.480p.FOURTH', seriesId: 1, season: 1, episode: { id: 14, number: 4 } } });
    await tick();
    const answer = (g: ReturnType<typeof gate>, a: 'take' | 'refuse') => g.open(a === 'take' ? undefined : REFUSE());
    // The answers come one after the other, in the order given; a pack Sonarr took reaches qBittorrent.
    answer(gates.g2, answers[0]);
    await three;
    answer(gates.g4, answers[1]);
    await four;
    if (answers[0] === 'take') arrive('Show.S01.720p.OTHER', 'q');
    if (answers[1] === 'take') arrive('Show.S01.480p.FOURTH', 'f');
    await round(state, engines, 120);
    await app.close();
    if (answers.includes('refuse')) {
      assert.deepEqual(deleted, [], what);
      const back = answers[0] === 'refuse' ? 13 : 14;
      assert.deepEqual(pJobs(state), [[back, false, undefined]], what);
    } else {
      assert.deepEqual(deleted, [5, 6], what);
      assert.deepEqual(showJobs(state), [], what);
    }
  }
});

test('a round that runs while the same episode is picked from another pack keeps the note of which job replaced the first one, and the first pack is let go once the other pack is there', async () => {
  const state = copyState();
  let app: App | undefined;
  let answer: number | undefined;
  // The tap comes while the round reads S01E03's file: the round's own copy of the first pack's job has no note.
  const { engines, deleted, arrive } = releasing(state, 'week', {
    stored: inWeek,
    onEpisode: async () => void (answer ??= (await tapE03(app!)).statusCode),
  });
  app = await routes(state, engines);
  await round(state, engines, 60);
  assert.equal(answer, 200);
  assert.deepEqual(pJobs(state), [[13, false, 'Show.S01.720p.OTHER']], 'the round\'s write kept the note');
  arrive('Show.S01.720p.OTHER', 'q');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
});

test('a pack being let go, or a job whose episode was picked from another pack, shows none of its episodes as on their way', async () => {
  const { partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  for (const how of ['marked', 'replaced'] as const) {
    const state = copyState();
    state.set('packs.partial', [
      { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: 1, hash: 'p', selected: true, ...(how === 'marked' ? { releasing: 2 } : { replacedBy: '13|Show.S01.720p.OTHER|3' }) },
      { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: 3, hash: 'q', selected: true },
    ]);
    const sel = partialSelection(state as never);
    const shown = [
      { downloadId: 'P', episodeId: 13 },
      { downloadId: 'P', episodeId: 14 },
      { downloadId: 'Q', episodeId: 13 },
      { downloadId: 'Q', episodeId: 14 },
    ].filter((r) => reallyWanted(sel, r));
    assert.deepEqual(shown, [{ downloadId: 'Q', episodeId: 13 }], how);
  }
});

test('another pack whose torrent is in qBittorrent before Sonarr answered its grab stays the episode\'s pack whatever Sonarr answers, until a pack picked after it is there', async () => {
  // 'late': Sonarr takes it only once the pack picked after it is there and the other pack is being let go: a
  // second device's tap waiting on that grab is refused then.
  for (const answer of ['take', 'refuse', 'late'] as const) {
    const state = copyState();
    const g = gate();
    let broken = false;
    const { engines, deleted, box, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: (b) => (b.guid === 'g2' ? g.p : Promise.resolve()), fail: () => (broken ? 'delete' : null) });
    box.records.push({ id: 7, downloadId: 'Q' });
    const app = await routes(state, engines);
    const first = tapE03(app);
    await tick();
    // Sonarr sent the other pack to qBittorrent before it answered: the round finds its torrent and lets P go.
    arrive('Show.S01.720p.OTHER', 'q');
    await round(state, engines, 80);
    assert.deepEqual(deleted, [5, 6], answer);
    // The second device takes S01E05 from the other pack: it waits for that pack's grab.
    const second = app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g2', indexerId: 3, title: 'Show.S01.720p.OTHER', seriesId: 1, season: 1, episode: { id: 15, number: 5 } } });
    await tick();
    // A third pack for the same episode, taken at once.
    assert.equal((await tapE03(app, 'Show.S01.2160p.THIRD', 'g3')).statusCode, 200);
    if (answer === 'late') {
      // Sonarr does not take the other pack's delete yet: it stays marked.
      broken = true;
      arrive('Show.S01.2160p.THIRD', 't');
      await round(state, engines, 80);
      assert.ok(partial(state).some((j) => j.hash === 'q' && j.releasing), 'the other pack is being let go');
    }
    g.open(answer === 'refuse' ? REFUSE() : undefined);
    assert.equal((await first).statusCode >= 400, answer === 'refuse', answer);
    const res = await second;
    assert.equal(res.statusCode, answer === 'take' ? 200 : answer === 'late' ? 409 : 500, `${answer}: answered ${res.body}`);
    assert.equal(partial(state).some((j) => j.episodeId === 15), answer === 'take', `${answer}: the second device's episode follows the other pack only when Sonarr took it in time`);
    assert.ok(partial(state).some((j) => j.hash === 'q' && j.episodeId === 13), `${answer}: the other pack's job stays, its torrent is there`);
    broken = false;
    arrive('Show.S01.2160p.THIRD', 't');
    await round(state, engines, 120);
    await app.close();
    // The other pack stays for S01E05 when it was taken; otherwise it is let go in its turn.
    assert.deepEqual(deleted, answer === 'take' ? [5, 6] : [5, 6, 7], answer);
    const left = partial(state).filter((j) => j.seriesId === 1).map((j) => `${j.title} ${j.episodeId}`).sort();
    assert.deepEqual(left, answer === 'take' ? ['Show.S01.2160p.THIRD 13', 'Show.S01.720p.OTHER 15'] : ['Show.S01.2160p.THIRD 13'], answer);
  }
});

test('another episode taken from the first pack while its episode waits for another pack follows the first pack without a grab, and keeps it in Sonarr\'s queue', async () => {
  const state = copyState();
  const { engines, deleted, grabs, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: SLOW });
  const app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  // The first pack's only job is a replaced one: it still follows the pack, which Sonarr still tracks.
  assert.equal((await tapE01(app)).statusCode, 200);
  assert.equal(grabs.length, 1, 'only the other pack is grabbed');
  arrive('Show.S01.720p.OTHER', 'q');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [], 'the first pack stays for S01E01');
  assert.deepEqual(pJobs(state), [[11, false, undefined]]);
});

test('a tap refused because its pack is being let go writes nothing at all: no job, no hand-pick record, no priority request', async () => {
  // Marked by a round (a delete that failed), and marked because the episode was picked from another pack.
  for (const how of ['round', 'other pack'] as const) {
    const state = copyState();
    const asked: unknown[] = [];
    // The other pack's case: once that pack is there the round marks P, and Sonarr does not take P's delete yet.
    const { engines, grabs, arrive } = releasing(state, 'week', how === 'round' ? { stored: { releasing: Date.now() - 60_000 } } : { stored: inWeek, fail: () => 'delete' });
    const app = await routes(state, engines, { request: (kind, ids) => void asked.push([kind, ids]) });
    if (how === 'other pack') {
      assert.equal((await tapE03(app)).statusCode, 200);
      arrive('Show.S01.720p.OTHER', 'q');
      await round(state, engines, 80);
      asked.length = 0;
    }
    const before = state.dump();
    const res = await tapE01(app);
    await app.close();
    assert.equal(res.statusCode, 409, how);
    assert.equal(res.json().error, 'pack_let_go', how);
    assert.equal(state.dump(), before, `${how}: nothing stored changed`);
    assert.deepEqual(asked, [], `${how}: no priority asked for`);
    assert.equal(grabs.length, how === 'round' ? 0 : 1, how);
  }
});

test('the grab-pack route saves its job in the same step as its look for the mark: a round that marks the pack right after the look finds the new job and lets nothing go', async () => {
  for (const how of ['week', 'imported'] as const) {
    const state = copyState();
    let app: App | undefined;
    let tap: ReturnType<typeof tapE01> | undefined;
    let savedBeforeAnyWait: boolean | undefined;
    const { engines, deleted, grabs } = releasing(state, how, {
      // The queue answer comes the moment the route has looked (`packLetGo`): if the route waited for anything
      // before saving its job, the round would mark the pack and let it go in between.
      onQueue: async () => {
        if (tap) return;
        const looked = new Promise<void>((ok) => {
          state.onGet = (k) => {
            if (k !== 'packs.partial') return;
            state.onGet = undefined;
            queueMicrotask(() => void (savedBeforeAnyWait = partial(state).some((j) => j.episodeId === 11)));
            ok();
          };
        });
        tap = tapE01(app!);
        await looked;
      },
    });
    app = await routes(state, engines);
    await round(state, engines, 100);
    const res = await tap!;
    await app.close();
    assert.equal(savedBeforeAnyWait, true, `${how}: the job is saved before anything else can run`);
    assert.equal(res.statusCode, 200, how);
    assert.equal(grabs.length, 0, `${how}: the tap follows the pack`);
    assert.deepEqual(deleted, [], `${how}: the pack stays for the new job`);
    assert.ok(showJobs(state).some(([e, h]) => e === 11 && h === 'p'), how);
  }
});

test('a restart of CineHarbor between the tap and Sonarr\'s answer keeps the replaced job: the other pack arrives and the first pack is let go; it never arrives and the first pack\'s job is the episode\'s again', async () => {
  // Sonarr's answer goes to the process that is gone, so a refusal and a grab that never reaches qBittorrent look
  // the same afterwards: no torrent comes, and the other pack's job is given up after its 30 minutes. A refusal
  // that came before the restart was stored by the route, and holds after it.
  for (const outcome of ['arrives', 'never arrives', 'refused before the restart'] as const) {
    const state = copyState();
    const g = gate();
    const { engines, deleted, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: () => g.p });
    const before = await routes(state, engines);
    const tap = tapE03(before);
    await tick();
    if (outcome === 'refused before the restart') {
      g.open(REFUSE());
      await tap;
    }
    // CineHarbor restarts: nothing the old process held in memory is left; a new route and new rounds read what is stored.
    const app = await routes(state, engines);
    if (outcome === 'arrives') arrive('Show.S01.720p.OTHER', 'q');
    await round(state, engines, 80);
    if (outcome === 'never arrives') {
      assert.deepEqual(deleted, [], `${outcome}: the first pack stays until the other is there`);
      assert.deepEqual(pJobs(state), [[13, false, 'Show.S01.720p.OTHER']], outcome);
      aged(state, 'Show.S01.720p.OTHER');
      await round(state, engines, 80);
    }
    await app.close();
    await before.close();
    g.open();
    if (outcome === 'arrives') {
      assert.deepEqual(deleted, [5, 6], outcome);
      assert.deepEqual(showJobs(state), [], outcome);
      assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], outcome);
    } else {
      assert.deepEqual(deleted, [], outcome);
      assert.deepEqual(pJobs(state), [[13, false, undefined]], outcome);
      assert.deepEqual(e03(state), ['Show.S01.1080p'], outcome);
      assert.deepEqual(await shownE03(state), ['P'], outcome);
    }
  }
});

test('the same episode picked from one other pack and then from another before either arrived: the first pack is let go only once a pack after it is there, and is the episode\'s again only when every pack after it is gone', async () => {
  const Q = 'Show.S01.720p.OTHER';
  const R = 'Show.S01.2160p.THIRD';
  const cases = [
    { what: 'Q refused, R arrives', q: 'refuse', r: 'take', there: [R], letGo: true },
    { what: 'R refused, Q arrives', q: 'take', r: 'refuse', there: [Q], letGo: true },
    { what: 'Q arrives, R still on its way', q: 'take', r: 'wait', there: [Q], letGo: true },
    { what: 'both refused', q: 'refuse', r: 'refuse', there: [], letGo: false },
    { what: 'Q refused, R taken but given up', q: 'refuse', r: 'take', there: [], letGo: false },
    { what: 'Q answered too late and given up, R arrives later', q: 'slow', r: 'take', there: [R], letGo: true },
  ] as const;
  for (const c of cases) {
    const state = copyState();
    const gates = { g2: gate(), g3: gate() };
    const { engines, deleted, arrive } = releasing(state, 'week', { stored: inWeek, onGrab: (b) => gates[b.guid as 'g2' | 'g3'].p });
    const app = await routes(state, engines);
    const q = tapE03(app);
    await tick();
    const r = tapE03(app, R, 'g3');
    await tick();
    assert.deepEqual(pJobs(state), [[13, false, Q]], `${c.what}: P points at Q`);
    if (c.q === 'slow') gates.g2.open(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    else gates.g2.open(c.q === 'take' ? undefined : REFUSE());
    await q;
    // Q refused while R is on its way: P is not the episode's job again, it waits for R.
    if (c.q === 'refuse') assert.deepEqual(pJobs(state), [[13, false, R]], `${c.what}: P points at R`);
    if (c.r !== 'wait') {
      gates.g3.open(c.r === 'take' ? undefined : REFUSE());
      await r;
    }
    const is = (want: unknown) => () => JSON.stringify(pJobs(state)) === JSON.stringify(want);
    if (c.q === 'slow') {
      // Q never reaches qBittorrent: the round gives it up while R is still on its way, and P now waits for R.
      aged(state, Q);
      await roundsUntil(state, engines, is([[13, false, R]]));
      assert.deepEqual(pJobs(state), [[13, false, R]], `${c.what}: P points at R`);
      assert.deepEqual(deleted, [], c.what);
    }
    for (const t of c.there) arrive(t, t === Q ? 'q' : 'r');
    if (c.what === 'Q refused, R taken but given up') aged(state, R);
    // Rounds until what is expected is there (a limit of seconds), and then a few more for what must not happen.
    if (c.letGo) await roundsUntil(state, engines, () => deleted.length === 2 && !pJobs(state).length);
    else {
      await roundsUntil(state, engines, () => is([[13, false, undefined]])() && !e03(state).includes(R));
      await roundsUntil(state, engines, () => false, 3);
    }
    if (c.r === 'wait') {
      // Q is there but replaced in turn: it stays for the episode until R is there or given up.
      assert.deepEqual(partial(state).filter((j) => j.title === Q).map((j) => j.replacedBy?.split('|')[1]), [R], c.what);
      gates.g3.open();
      await r;
    }
    await app.close();
    if (c.letGo) {
      assert.deepEqual(deleted, [5, 6], c.what);
      assert.deepEqual(showJobs(state), [], c.what);
    } else {
      assert.deepEqual(deleted, [], c.what);
      assert.deepEqual(pJobs(state), [[13, false, undefined]], c.what);
    }
  }
});

test('a job replaced before its own pack reached qBittorrent is marked and waits for that pack: found, the pack is let go; never found, the job is given up after its 30 minutes', async () => {
  const { packLetGo } = await import('../src/engines/partialpack.ts');
  for (const comes of [true, false]) {
    const what = comes ? 'found' : 'never found';
    const state = copyState();
    const { engines, deleted, box, arrive } = releasing(state, 'week');
    // S01E03 taken from pack P a moment ago (Sonarr has not sent it to qBittorrent yet), and an episode of a pack
    // already followed beside it.
    state.set('packs.partial', [
      ...partial(state).filter((j) => j.hash !== 'p'),
      { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() },
      { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 17, season: 1, episode: 7, at: Date.now() - 86_400_000, hash: 'q', selected: true, fileId: 0 },
    ]);
    engines.qbit.torrents = async () => box.torrents;
    const app = await routes(state, engines);
    assert.equal((await tapE03(app)).statusCode, 200);
    await round(state, engines, 60);
    // The other pack is there: decided for good (K11). P's job is marked, with no note left to lose, and waits for its
    // torrent; meanwhile an episode taken from P is refused, as for any pack being let go.
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p').map((j) => [j.hash, !!j.releasing, !!j.replacedBy]), [[undefined, true, false]], `${what}: P's job waits, marked`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), true, `${what}: P is being let go`);
    if (comes) arrive('Show.S01.1080p', 'p');
    else aged(state, 'Show.S01.1080p');
    await round(state, engines, 120);
    await app.close();
    assert.deepEqual(deleted, comes ? [5, 6] : [], what);
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p'), [], what);
    assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], what);
  }
});

test('an episode picked from a pack already followed while another episode of the first pack is being picked from a third pack: the first pack stays for that one when its grab is refused', async () => {
  // The checker's R4w1, for the stored note: a replaced job still follows its pack, so it counts as sharing it.
  const state = copyState();
  const g = gate();
  const { engines, deleted } = releasing(state, 'week', { stored: inWeek, onGrab: (b) => (b.guid === 'g4' ? g.p : Promise.resolve()) });
  state.set('packs.partial', [
    ...partial(state),
    { title: 'Show.S01.1080p', seriesId: 1, episodeId: 14, season: 1, episode: 4, at: Date.now() - 86_400_000, hash: 'p', selected: true, whole: false, fileId: 0 },
    { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 17, season: 1, episode: 7, at: Date.now() - 86_400_000, hash: 'q', selected: true, fileId: 0 },
  ]);
  const app = await routes(state, engines);
  const four = app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g4', indexerId: 3, title: 'Show.S01.480p.FOURTH', seriesId: 1, season: 1, episode: { id: 14, number: 4 } } });
  await tick();
  assert.equal((await tapE03(app)).statusCode, 200, 'the other pack is already followed');
  await round(state, engines, 60);
  g.open(REFUSE());
  assert.ok((await four).statusCode >= 400);
  await round(state, engines, 60);
  await app.close();
  assert.deepEqual(deleted, [], 'pack P stays in the queue for S01E04');
  assert.deepEqual(pJobs(state), [[14, false, undefined]]);
});

test('the same episode picked from another pack that Sonarr refuses, then from a third pack that Sonarr takes: the first pack is let go once the third is there', async () => {
  // The checker's R4w2: nothing of the refused grab is left to keep the first pack.
  const state = copyState();
  let refuse = true;
  const { engines, deleted, arrive } = releasing(state, 'week', {
    stored: inWeek,
    onGrab: async () => {
      if (refuse) throw REFUSE();
    },
  });
  const app = await routes(state, engines);
  assert.ok((await tapE03(app)).statusCode >= 400);
  refuse = false;
  assert.equal((await tapE03(app, 'Show.S01.2160p.THIRD', 'g3')).statusCode, 200);
  arrive('Show.S01.2160p.THIRD', 't');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
});

test('the same episode picked from a third pack while the round gives up the second (it never reached qBittorrent): the first pack waits for the third, and is let go once it is there', async () => {
  const state = copyState();
  let app: App | undefined;
  let answer: number | undefined;
  // The tap comes while the round reads an episode's file, before it reaches the second pack's job and gives it up:
  // the round's own copy of that job has no note of the third.
  const { engines, deleted, arrive } = releasing(state, 'week', {
    stored: inWeek,
    onGrab: (b) => (b.guid === 'g2' ? SLOW() : Promise.resolve()),
    onEpisode: async () => void (answer ??= (await tapE03(app!, 'Show.S01.2160p.THIRD', 'g3')).statusCode),
  });
  app = await routes(state, engines);
  // The second pack, answered too late; 31 minutes later it has not reached qBittorrent.
  assert.equal((await tapE03(app)).statusCode, 200);
  aged(state, 'Show.S01.720p.OTHER');
  await round(state, engines, 60);
  assert.equal(answer, 200);
  assert.deepEqual(e03(state).sort(), ['Show.S01.1080p', 'Show.S01.2160p.THIRD'], 'the second pack is given up');
  assert.deepEqual(pJobs(state), [[13, false, 'Show.S01.2160p.THIRD']], 'the first pack waits for the third');
  arrive('Show.S01.2160p.THIRD', 't');
  await round(state, engines, 80);
  await app.close();
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
});

test('replaced jobs are decided whatever their order in the stored list: a pack replaced through a job the same round drops is still let go', async () => {
  // As read back after a restart: S01E03 was picked from Q, then from R, and both are there. Q's job of S01E03
  // shares Q with S01E05, so it is dropped; P (replaced by it) is let go all the same.
  const state = copyState();
  const { engines, deleted } = releasing(state, 'week', { stored: inWeek });
  const [other, p] = partial(state);
  const q = { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 3_600_000, hash: 'q', selected: true, fileId: 0 };
  const r = { title: 'Show.S01.2160p.THIRD', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 1_800_000, hash: 'r', selected: true, fileId: 0 };
  const id = (j: { episodeId: number; title: string; at: number }) => `${j.episodeId}|${j.title}|${j.at}`;
  state.set('packs.partial', [
    other,
    { ...q, replacedBy: id(r) },
    { ...q, episodeId: 15, episode: 5 },
    { ...p, replacedBy: id(q) },
    r,
  ]);
  await round(state, engines, 80);
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(showJobs(state), []);
  assert.deepEqual(e03(state), ['Show.S01.2160p.THIRD']);
});

// The checker's R5a and R5b: a replaced job whose own pack has not reached qBittorrent yet, while a pack after it is
// there. S01E03 was taken from pack P a moment ago (Sonarr has not sent P to qBittorrent yet); packs Q and R are
// already followed for S01E07 and S01E08.
const unhashedP = (state: ReturnType<typeof copyState>, more: Job[] = []) =>
  state.set('packs.partial', [
    ...partial(state).filter((j) => j.hash !== 'p'),
    { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 2 * 60_000 },
    ...more,
  ]);
const followedQ = { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 17, season: 1, episode: 7, at: Date.now() - 86_400_000, hash: 'q', selected: true, fileId: 0 };
const followedR = { title: 'Show.S01.2160p.THIRD', seriesId: 1, episodeId: 18, season: 1, episode: 8, at: Date.now() - 86_400_000, hash: 'r', selected: true, fileId: 0 };
// Where Home and the show page show S01E03 on its way from: Sonarr's queue has a record of it for R, and for P (found
// by its name until P's hash is known) only while a job of P is stored (once it is gone, P was let go or never came).
const fromWhere = async (state: ReturnType<typeof copyState>) => {
  const { partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  const sel = partialSelection(state as never);
  const p = partial(state).some((j) => j.title === 'Show.S01.1080p') ? [{ downloadId: 'P', title: 'Show.S01.1080p', episodeId: 13 }] : [];
  const records = [...p, { downloadId: 'R', title: 'Show.S01.2160p.THIRD', episodeId: 13 }];
  return records.filter((r) => reallyWanted(sel, r)).map((r) => r.downloadId);
};

test('the same episode picked from two packs already followed while the first pack has not reached qBittorrent: the first pack is let go once its torrent arrives, and the episode is shown once, from the newest pack, also with a restart between the rounds', async () => {
  const { packLetGo } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { engines, deleted, box, arrive, touched } = releasing(state, 'week');
    unhashedP(state, [followedQ as Job, followedR as Job]);
    engines.qbit.torrents = async () => box.torrents;
    let app = await routes(state, engines);
    // CineHarbor restarts: the route's memory and the round's are gone; what is stored is read back.
    const again = async () => {
      if (!restart) return;
      await app.close();
      app = await routes(state, engines);
    };
    assert.equal((await tapE03(app)).statusCode, 200);
    assert.equal((await tapE03(app, 'Show.S01.2160p.THIRD', 'g3')).statusCode, 200);
    await again();
    await round(state, engines, 60);
    await again();
    await round(state, engines, 60);
    // R is there: decided for good. P's job is marked and waits for its torrent; Q's job of S01E03 (it shares Q with
    // S01E07) is dropped.
    assert.deepEqual(partial(state).filter((j) => j.episodeId === 13).map((j) => [j.title, j.hash, !!j.releasing, j.replacedBy?.split('|')[1]]), [['Show.S01.1080p', undefined, true, undefined], ['Show.S01.2160p.THIRD', 'r', false, undefined]], what);
    assert.deepEqual(await fromWhere(state), ['R'], `${what}: S01E03 is shown once, from R`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), true, what);
    await again();
    // Sonarr's late grab of P reaches qBittorrent.
    arrive('Show.S01.1080p', 'p');
    await round(state, engines, 120);
    await app.close();
    assert.deepEqual(deleted, [5, 6], `${what}: P is taken off Sonarr's queue`);
    assert.deepEqual(touched, [], `${what}: P's torrent is left to seed`);
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p'), [], `${what}: no job is left for P`);
    assert.deepEqual(e03(state), ['Show.S01.2160p.THIRD'], what);
    assert.deepEqual(await fromWhere(state), ['R'], `${what}: S01E03 is shown once, from R`);
  }
});

test('a replaced job without its torrent whose chain was there and whose own torrent never arrives is given up after its 30 minutes and leaves nothing behind, also with a restart between the rounds', async () => {
  const { packLetGo, packTaken } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { engines, deleted, box, touched, grabs } = releasing(state, 'week');
    unhashedP(state, [followedQ as Job, followedR as Job]);
    engines.qbit.torrents = async () => box.torrents;
    let app = await routes(state, engines);
    const again = async () => {
      if (!restart) return;
      await app.close();
      app = await routes(state, engines);
    };
    assert.equal((await tapE03(app)).statusCode, 200);
    assert.equal((await tapE03(app, 'Show.S01.2160p.THIRD', 'g3')).statusCode, 200);
    await again();
    await round(state, engines, 60);
    await again();
    await round(state, engines, 60);
    assert.deepEqual(await fromWhere(state), ['R'], `${what}: S01E03 is shown once, from R, while P's job waits`);
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p').map((j) => [!!j.releasing, j.replacedBy]), [[true, undefined]], what);
    await again();
    // P never reaches qBittorrent: 31 minutes later its job is given up.
    aged(state, 'Show.S01.1080p');
    await round(state, engines, 80);
    await app.close();
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p'), [], `${what}: no job is left for P`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, `${what}: P is no longer refused`);
    assert.equal(packTaken(state as never, 'Show.S01.1080p'), false, what);
    assert.deepEqual(deleted, [], `${what}: nothing of P was in qBittorrent to let go`);
    assert.deepEqual(touched, [], what);
    assert.equal(grabs.length, 0, what);
    assert.deepEqual(e03(state), ['Show.S01.2160p.THIRD'], what);
    assert.deepEqual(await fromWhere(state), ['R'], what);
  }
});

test('a replaced job without its torrent whose pack after it was there and is then let go (its episode is in the library) shows nothing from the first pack, and the first pack is let go once its torrent arrives', async () => {
  // The checker's R5b, the two-pack version: it held before K11 and holds now, also with a restart between the rounds.
  const { partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { engines, deleted, box, arrive, touched } = releasing(state, 'week');
    let e03file = false;
    const get = engines.sonarr.get;
    engines.sonarr.get = async (p: string) => (p === '/episode/13' ? (e03file ? { hasFile: true, episodeFileId: 90 } : { hasFile: false }) : p === '/episode/17' ? { hasFile: true, episodeFileId: 70 } : get(p));
    // Pack Q is followed for S01E07, already in the library (fileId 0: it had no file before). Its files name S01E07
    // (a pack with no file of an episode downloads whole, and stays in Sonarr's queue).
    unhashedP(state, [{ ...followedQ, imported: true } as Job]);
    box.records.push({ id: 9, downloadId: 'Q' });
    engines.qbit.files = async () => [1, 2, 3, 4, 5, 6, 7].map((n) => ({ index: n - 1, name: `Show.S01/Show.S01E0${n}.mkv` }));
    engines.qbit.torrents = async () => box.torrents;
    let app = await routes(state, engines);
    // CineHarbor restarts: the route's memory and the round's are gone; what is stored is read back.
    const again = async () => {
      if (!restart) return;
      await app.close();
      app = await routes(state, engines);
    };
    // P's episodes shown on their way (by its name: P's torrent is not found yet).
    const shownP = () => [11, 13].filter((n) => reallyWanted(partialSelection(state as never), { title: 'Show.S01.1080p', episodeId: n }));
    assert.equal((await tapE03(app)).statusCode, 200);
    await roundsUntil(state, engines, () => partial(state).some((j) => j.title === 'Show.S01.1080p' && j.releasing));
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p').map((j) => [j.hash, !!j.releasing]), [[undefined, true]], `${what}: P's job is marked while P is not there`);
    await again();
    // S01E03 comes in from Q: Q's jobs are done and Q is let go.
    e03file = true;
    await roundsUntil(state, engines, () => deleted.includes(9) && !partial(state).some((j) => j.title === 'Show.S01.720p.OTHER'));
    assert.deepEqual(deleted, [9], `${what}: Q is let go`);
    assert.deepEqual(shownP(), [], `${what}: nothing of P is shown on its way`);
    await again();
    arrive('Show.S01.1080p', 'p');
    await roundsUntil(state, engines, () => !partial(state).some((j) => j.title === 'Show.S01.1080p'));
    await app.close();
    assert.equal(partialSelection(state as never).get('p')?.has(13) ?? false, false, what);
    assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p'), [], what);
    assert.deepEqual(deleted.sort(), [5, 6, 9], what);
    assert.deepEqual(touched, [], what);
  }
});

test('a replaced job without its torrent whose pack another episode\'s job still waits for (by its name) is dropped, and that job keeps the first pack; a job of another pack without its torrent changes nothing', async () => {
  const { packLetGo } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    for (const mate of ['S01E05 from the first pack', 'an episode of another pack'] as const) {
      const what = `${mate}, ${restart ? 'with a restart between the rounds' : 'without a restart'}`;
      const state = copyState();
      const { engines, deleted, box, arrive, touched } = releasing(state, 'week');
      // Beside P's job of S01E03, a job taken a moment ago that has not found its torrent either.
      const other = mate === 'S01E05 from the first pack'
        ? { title: 'Show.S01.1080p', seriesId: 1, episodeId: 15, season: 1, episode: 5, at: Date.now() - 60_000 }
        : { title: 'Other.S03.720p', seriesId: 2, episodeId: 31, season: 3, episode: 1, at: Date.now() - 60_000 };
      unhashedP(state, [followedQ as Job, other as Job]);
      engines.qbit.torrents = async () => box.torrents;
      let app = await routes(state, engines);
      // CineHarbor restarts: the route's memory and the round's are gone; what is stored is read back.
      const again = async () => {
        if (!restart) return;
        await app.close();
        app = await routes(state, engines);
      };
      assert.equal((await tapE03(app)).statusCode, 200);
      // Decided: P's job of S01E03 is dropped or marked.
      await roundsUntil(state, engines, () => !partial(state).some((j) => j.title === 'Show.S01.1080p' && j.episodeId === 13 && !j.releasing));
      const p = partial(state).filter((j) => j.title === 'Show.S01.1080p').map((j) => [j.episodeId, !!j.releasing, j.replacedBy]);
      if (mate === 'S01E05 from the first pack') {
        assert.deepEqual(p, [[15, false, undefined]], `${what}: S01E03's job of P is dropped, S01E05's keeps P`);
        assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, what);
      } else {
        assert.deepEqual(p, [[13, true, undefined]], `${what}: P's job is marked`);
        assert.deepEqual(partial(state).filter((j) => j.title === 'Other.S03.720p').map((j) => [!!j.releasing, j.replacedBy]), [[false, undefined]], what);
      }
      await again();
      arrive('Show.S01.1080p', 'p');
      if (mate === 'S01E05 from the first pack') {
        // S01E05's job finds P and has its files chosen; then a few more rounds, in which nothing may be let go.
        await roundsUntil(state, engines, () => partial(state).some((j) => j.episodeId === 15 && j.hash === 'p' && (j as Found).selected));
        await again();
        await roundsUntil(state, engines, () => false, 3);
      } else await roundsUntil(state, engines, () => deleted.length === 2 && !partial(state).some((j) => j.title === 'Show.S01.1080p'));
      await app.close();
      assert.deepEqual(touched, [], what);
      if (mate === 'S01E05 from the first pack') {
        assert.deepEqual(deleted, [], `${what}: P stays in Sonarr's queue for S01E05`);
        assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p').map((j) => [j.episodeId, j.hash, !!j.releasing]), [[15, 'p', false]], what);
      } else {
        assert.deepEqual(deleted, [5, 6], `${what}: P is let go`);
        assert.deepEqual(partial(state).filter((j) => j.title === 'Show.S01.1080p'), [], what);
      }
    }
  }
});

type Found = Job & { foundAt?: number; selected?: boolean };
const pJob = (state: ReturnType<typeof copyState>) => (partial(state) as Found[]).filter((j) => j.title === 'Show.S01.1080p');
// P's job of S01E03 marked while P is not in qBittorrent yet (S01E03 picked from Q, already followed for S01E07). The
// test says when Sonarr lists P's records in its queue (`listed`), and when qBittorrent knows P's files (`meta`). `events`
// lists the file choices and the queue deletes in their order.
async function markedP(state: ReturnType<typeof copyState>, o: { listed?: boolean; meta?: boolean } = {}) {
  const r = releasing(state, 'week');
  const { engines, box } = r;
  unhashedP(state, [followedQ as Job]);
  const flags = { listed: o.listed ?? true, meta: o.meta ?? true };
  const events: string[] = [];
  engines.qbit.torrents = async () => box.torrents;
  const files = engines.qbit.files;
  engines.qbit.files = async () => (flags.meta ? files() : []);
  engines.qbit.setFilePriority = async (h: string, ids: number[], p: number) => void events.push(`files ${h}:${ids}:${p}`);
  const get = engines.sonarr.get;
  engines.sonarr.get = (async (p: string) => {
    const a = (await get(p)) as { records?: { id: number; downloadId?: string }[] };
    return p.startsWith('/queue') ? { records: a.records!.filter((x) => x.downloadId !== 'P' || flags.listed) } : a;
  }) as typeof get;
  const del = engines.sonarr.delete;
  engines.sonarr.delete = async (p: string) => {
    events.push(`delete ${/\/queue\/(\d+)/.exec(p)![1]}`);
    await del(p);
  };
  let app = await routes(state, engines);
  assert.equal((await tapE03(app)).statusCode, 200);
  await roundsUntil(state, engines, () => pJob(state).some((j) => j.releasing));
  assert.deepEqual(pJob(state).map((j) => [j.hash, !!j.releasing]), [[undefined, true]], 'P\'s job is marked, waiting for its torrent');
  // CineHarbor restarts: the route's memory and the round's are gone; what is stored is read back.
  const again = async (restart: boolean) => {
    if (!restart) return;
    await app.close();
    app = await routes(state, engines);
  };
  return { ...r, flags, events, again, close: () => app.close() };
}

test('a marked replaced job whose pack reaches qBittorrent before Sonarr lists it in its queue stays marked until Sonarr lists it, and is then let go, also with a restart between the rounds', async () => {
  // The checker's X1: Sonarr lists a grabbed torrent in its queue only seconds after qBittorrent has it.
  const { packLetGo, partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { deleted, box, arrive, touched, flags, engines, again, close } = await markedP(state, { listed: false });
    await again(restart);
    arrive('Show.S01.1080p', 'p');
    await roundsUntil(state, engines, () => pJob(state).every((j) => j.hash));
    assert.deepEqual(pJob(state).map((j) => [j.hash, !!j.releasing]), [['p', true]], `${what}: P's job stays, marked, while Sonarr has not listed P (its records ${JSON.stringify(box.records)}, deleted ${JSON.stringify(deleted)})`);
    await again(restart);
    // More rounds inside the two minutes: Sonarr has still not listed P, and the job waits.
    assert.equal(await roundsUntil(state, engines, () => false, 3), 3, what);
    assert.deepEqual(pJob(state).map((j) => [j.hash, !!j.releasing]), [['p', true]], what);
    assert.deepEqual(deleted, [], what);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), true, `${what}: the route refuses P meanwhile`);
    assert.equal(reallyWanted(partialSelection(state as never), { downloadId: 'P', title: 'Show.S01.1080p', episodeId: 11 }), false, `${what}: none of P's episodes is shown on its way`);
    await again(restart);
    flags.listed = true;
    await roundsUntil(state, engines, () => deleted.length === 2 && !pJob(state).length);
    await close();
    assert.deepEqual(deleted, [5, 6], `${what}: P is taken off Sonarr's queue once listed`);
    assert.deepEqual(touched, [], `${what}: P's torrent is left to seed`);
    assert.deepEqual(pJob(state), [], `${what}: no job is left for P`);
    assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], what);
  }
});

test('a marked job whose torrent Sonarr never lists in its queue is dropped two minutes after the torrent was found and leaves nothing behind, also with a restart between the rounds', async () => {
  const { packLetGo, packTaken, partialSelection } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { deleted, arrive, touched, engines, again, close, grabs } = await markedP(state, { listed: false });
    arrive('Show.S01.1080p', 'p');
    await roundsUntil(state, engines, () => pJob(state).every((j) => j.hash));
    const found = pJob(state).map((j) => j.foundAt);
    assert.equal(found.length, 1, `${what}: P's job waits for Sonarr's queue`);
    assert.ok(found[0] && Date.now() - found[0] < 60_000, `${what}: the time P's torrent was found is stored with the job (${found[0]})`);
    await again(restart);
    // Two minutes later: the stored time is moved back, not waited for.
    state.set('packs.partial', (partial(state) as Found[]).map((j) => (j.title === 'Show.S01.1080p' ? { ...j, foundAt: Date.now() - 2 * 60_000 - 1000 } : j)));
    await roundsUntil(state, engines, () => !pJob(state).length);
    await close();
    assert.deepEqual(pJob(state), [], `${what}: no job is left for P`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, `${what}: P is no longer refused`);
    assert.equal(packTaken(state as never, 'Show.S01.1080p'), false, what);
    assert.equal(partialSelection(state as never).has('p'), false, what);
    assert.deepEqual(deleted, [], `${what}: Sonarr had nothing of P to take off`);
    assert.deepEqual(touched, [], `${what}: P's torrent is left as it is`);
    assert.equal(grabs.length, 0, what);
    assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], what);
  }
});

test('a marked replaced job whose pack arrives as a magnet has its files chosen before the pack is let go, also with a restart between the rounds', async () => {
  // The checker's X2: qBittorrent knows a magnet's files only once its metadata came.
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { deleted, box, touched, flags, events, engines, again, close } = await markedP(state, { meta: false });
    box.torrents.push({ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor(Date.now() / 1000), progress: 0, state: 'metaDL' });
    await roundsUntil(state, engines, () => pJob(state).every((j) => j.hash));
    assert.deepEqual(pJob(state).map((j) => [j.hash, !!j.releasing, !!j.selected]), [['p', true, false]], `${what}: P's job stays until its files are chosen (deleted ${JSON.stringify(deleted)})`);
    await again(restart);
    assert.equal(await roundsUntil(state, engines, () => false, 3), 3, what);
    assert.deepEqual(deleted, [], `${what}: not while P's files are not known`);
    await again(restart);
    flags.meta = true;
    await roundsUntil(state, engines, () => deleted.length === 2 && !pJob(state).length);
    await close();
    assert.deepEqual(events, ['files p:0,1:0', 'files p:2:1', 'delete 5', 'delete 6'], `${what}: only S01E03 downloads from P, chosen before P is let go`);
    assert.deepEqual(touched, [], what);
    assert.deepEqual(pJob(state), [], what);
  }
});

test('a pack marked while it was let go whose files were never chosen is let go only once they are, or once its torrent is complete', async () => {
  for (const torrent of ['files known later', 'complete'] as const) {
    const state = copyState();
    let meta = false;
    const events: string[] = [];
    // As stored after a restart that came between the mark and the deletes; the pack's files were never known.
    const { engines, deleted, touched } = releasing(state, 'week', { stored: { ...inWeek, releasing: Date.now() - 60_000, selected: false } });
    const files = engines.qbit.files;
    engines.qbit.files = async () => (meta ? files() : []);
    engines.qbit.setFilePriority = async (h: string, ids: number[], p: number) => void events.push(`files ${h}:${ids}:${p}`);
    const list = engines.qbit.torrents;
    engines.qbit.torrents = async () => (await list()).map((t) => (t.hash === 'p' && torrent === 'complete' ? { ...t, progress: 1, state: 'stalledUP' } : t));
    if (torrent === 'files known later') {
      assert.equal(await roundsUntil(state, engines, () => false, 3), 3, torrent);
      assert.deepEqual(deleted, [], `${torrent}: not while the pack's files are not chosen`);
      assert.deepEqual(showJobs(state), [[13, 'p']], torrent);
      meta = true;
    }
    await roundsUntil(state, engines, () => deleted.length === 2);
    assert.deepEqual(deleted, [5, 6], torrent);
    assert.deepEqual(events.length ? events.slice(0, 2) : [], torrent === 'complete' ? [] : ['files p:0,1:0', 'files p:2:1'], torrent);
    assert.deepEqual(touched, [], torrent);
    assert.deepEqual(showJobs(state), [], torrent);
  }
});

test('a pack marked while it was let go whose records are already off Sonarr\'s queue is dropped in the first round, as before', async () => {
  const state = copyState();
  const { engines, deleted, box, touched } = releasing(state, 'week', { stored: { ...inWeek, releasing: Date.now() - 60_000 } });
  box.records = [];
  assert.equal(await roundsUntil(state, engines, () => !showJobs(state).length, 1), 1);
  assert.deepEqual(showJobs(state), [], 'nothing is left to let go: the job is dropped');
  assert.deepEqual(deleted, []);
  assert.deepEqual(touched, []);
});

test('a marked replaced job whose torrent has its files chosen and a record in Sonarr\'s queue is let go in the round that finds the torrent', async () => {
  const state = copyState();
  const { deleted, arrive, touched, events, engines, close } = await markedP(state);
  arrive('Show.S01.1080p', 'p');
  assert.equal(await roundsUntil(state, engines, () => !pJob(state).length, 1), 1);
  await close();
  assert.deepEqual(events, ['files p:0,1:0', 'files p:2:1', 'delete 5', 'delete 6']);
  assert.deepEqual(deleted, [5, 6]);
  assert.deepEqual(touched, []);
  assert.deepEqual(pJob(state), []);
});

// K13: a pack whose file names say no season and episode ("Show - 03.mkv", common for anime): no file can be chosen, so
// the whole pack downloads, as it always did, and Sonarr imports it once it is done. `anime` gives P such names.
const anime = async () => [1, 2, 3].map((n) => ({ index: n - 1, name: `Show.S01.1080p/Show - 0${n}.mkv` }));

test('a one-episode job whose pack downloads whole (its files name no episode) leaves the pack in Sonarr\'s queue at its week\'s end and sends nothing to qBittorrent, also with a restart between the rounds; a pack whose files are chosen is still taken off', async () => {
  for (const files of ['no episode in the names', 'chosen'] as const) {
    for (const restart of [false, true]) {
      const what = `${files}, ${restart ? 'with a restart between the rounds' : 'in one round'}`;
      const state = copyState();
      // The release check's case: the job is 8 days old and its pack is at 60 %. With a restart: its files are read
      // inside the week, CineHarbor restarts, and the week ends after it.
      const { engines, deleted, box, touched } = releasing(state, 'week', { stored: { at: Date.now() - (restart ? 6 : 8) * 86_400_000, selected: false } });
      const sent: string[] = [];
      if (files === 'no episode in the names') engines.qbit.files = anime;
      engines.qbit.setFilePriority = async (h: string, ids: number[], p: number) => void sent.push(`files ${h}:${ids}:${p}`);
      const list = engines.qbit.torrents;
      engines.qbit.torrents = async () => (await list()).map((t) => (t.hash === 'p' ? { ...t, progress: 0.6, state: 'downloading' } : t));
      if (restart) {
        await roundsUntil(state, engines, () => (pJob(state)[0] as Found | undefined)?.selected === true);
        assert.deepEqual(showJobs(state), [[13, 'p']], `${what}: followed inside its week`);
        // CineHarbor restarts (the round's memory is gone, what is stored is read back) and the week ends.
        state.set('packs.partial', (partial(state) as Found[]).map((j) => (j.title === 'Show.S01.1080p' ? { ...j, at: Date.now() - 8 * 86_400_000 } : j)));
      }
      await roundsUntil(state, engines, () => !pJob(state).length);
      assert.deepEqual(showJobs(state), [], `${what}: the job ends at its week's end`);
      assert.deepEqual(touched, [], `${what}: nothing stopped or removed in qBittorrent`);
      if (files === 'chosen') {
        assert.deepEqual(deleted, [5, 6], `${what}: a pack whose files are chosen is taken off Sonarr's queue at its week's end`);
        continue;
      }
      assert.deepEqual(sent, [], `${what}: nothing is sent to qBittorrent: the whole pack goes on downloading`);
      assert.deepEqual(deleted, [], `${what}: the pack that downloads whole is not taken off Sonarr's queue`);
      assert.deepEqual(box.records, [{ id: 5, downloadId: 'P' }, { id: 6, downloadId: 'P' }], `${what}: Sonarr keeps the pack and imports it when it is done`);
    }
  }
});

test('a marked replaced job whose pack downloads whole (its files name no episode) is dropped and leaves the pack in Sonarr\'s queue, sending nothing to qBittorrent, also with a restart between the rounds', async () => {
  // The seventh checker's Y1.
  const { packLetGo } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { deleted, box, arrive, touched, events, flags, engines, again, close } = await markedP(state, { meta: !restart });
    engines.qbit.files = async () => (flags.meta ? anime() : []);
    arrive('Show.S01.1080p', 'p');
    if (restart) {
      // P's torrent is found before qBittorrent knows its files; CineHarbor restarts; then the files are known.
      await roundsUntil(state, engines, () => pJob(state).every((j) => j.hash));
      await again(true);
      flags.meta = true;
    }
    await roundsUntil(state, engines, () => !pJob(state).length || deleted.length > 0);
    await close();
    assert.deepEqual(deleted, [], `${what}: P is not taken off Sonarr's queue while the whole of it downloads (events ${JSON.stringify(events)})`);
    assert.deepEqual(box.records.filter((r) => r.downloadId === 'P').map((r) => r.id), [5, 6], `${what}: Sonarr keeps P and imports it when it is done`);
    assert.deepEqual(events, [], `${what}: nothing is sent to qBittorrent`);
    assert.deepEqual(touched, [], what);
    assert.deepEqual(pJob(state), [], `${what}: P's job is dropped`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, `${what}: P is not being let go`);
    assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], what);
  }
});

test('a replaced job whose pack downloads whole (its files name no episode) is dropped, not marked, once the other pack is there, and the pack stays in Sonarr\'s queue, also with a restart between the rounds', async () => {
  const { packLetGo } = await import('../src/engines/partialpack.ts');
  for (const restart of [false, true]) {
    const what = restart ? 'with a restart between the rounds' : 'without a restart';
    const state = copyState();
    const { engines, deleted, box, touched } = releasing(state, 'week', { stored: { ...inWeek, selected: false } });
    const sent: string[] = [];
    engines.qbit.files = anime;
    engines.qbit.setFilePriority = async (h: string, ids: number[], p: number) => void sent.push(`files ${h}:${ids}:${p}`);
    // P's files are read: none can be chosen, the whole pack downloads.
    await roundsUntil(state, engines, () => (pJob(state)[0] as Found | undefined)?.selected === true);
    // S01E03 picked from Q, already followed for S01E07: the job of it has Q's torrent at once.
    state.set('packs.partial', [...partial(state), followedQ as Job]);
    let app = await routes(state, engines);
    assert.equal((await tapE03(app)).statusCode, 200);
    if (restart) {
      await app.close();
      app = await routes(state, engines);
    }
    // One round only: the round that finds Q (its job has Q's torrent already). Marked even for that one round, P would
    // refuse taps; so it is looked at right after it.
    assert.equal(await roundsUntil(state, engines, () => false, 1), 1, what);
    assert.deepEqual(pJob(state), [], `${what}: P's job is dropped, not marked, in the round that finds Q`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, `${what}: P is not being let go after that round`);
    assert.deepEqual(box.records.map((r) => r.id), [5, 6], `${what}: Sonarr's queue untouched after that round`);
    await roundsUntil(state, engines, () => deleted.length > 0, 3);
    await app.close();
    assert.deepEqual(pJob(state), [], `${what}: P's job is dropped, not marked`);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, what);
    assert.deepEqual(deleted, [], `${what}: P stays in Sonarr's queue`);
    assert.deepEqual(box.records.map((r) => r.id), [5, 6], what);
    assert.deepEqual(sent, [], `${what}: nothing is sent to qBittorrent`);
    assert.deepEqual(touched, [], what);
    assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], what);
  }
});

test('a one-episode job whose pack downloads whole (its files name no episode) ends once its episode is in the library, and the pack stays in Sonarr\'s queue', async () => {
  const state = copyState();
  // The episode had no file before the pack; Sonarr has one now.
  const { engines, deleted, box, touched } = releasing(state, 'imported', { stored: { selected: false } });
  const sent: string[] = [];
  engines.qbit.files = anime;
  engines.qbit.setFilePriority = async (h: string, ids: number[], p: number) => void sent.push(`files ${h}:${ids}:${p}`);
  await roundsUntil(state, engines, () => !pJob(state).length || deleted.length > 0);
  assert.deepEqual(deleted, [], 'the pack that downloads whole is not taken off Sonarr\'s queue');
  assert.deepEqual(box.records.map((r) => r.id), [5, 6]);
  assert.deepEqual(showJobs(state), [], 'the job ends');
  assert.deepEqual(sent, []);
  assert.deepEqual(touched, []);
});

// K14: what Home and the show page show of S01E03 while it is picked from another pack (Q). Sonarr's queue has P's
// record of it, and Q's once Q is in qBittorrent (`listed`: the worst case, before the round has found Q's torrent).
const fromPorQ = async (state: ReturnType<typeof copyState>, listed: boolean) => {
  const { partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  const sel = partialSelection(state as never);
  const p = partial(state).some((j) => j.title === 'Show.S01.1080p') ? [{ downloadId: 'P', title: 'Show.S01.1080p', episodeId: 13 }] : [];
  const q = listed ? [{ downloadId: 'Q', title: 'Show.S01.720p.OTHER', episodeId: 13 }] : [];
  return [...p, ...q].filter((r) => reallyWanted(sel, r)).map((r) => r.downloadId);
};

test('the same episode picked from another pack is shown once, from the first pack, until the newer pack is there, then once, from the newer one; a newer pack that never arrives leaves it shown from the first pack throughout, also with a restart between the rounds', async () => {
  const { addPartialJob, partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  // The words check's probe, turned round: right after the tap, the first pack's record of the episode still counts.
  const probe = copyState();
  probe.set('packs.partial', [{ title: 'Show.S01.PackA', seriesId: 1, episodeId: 105, season: 1, episode: 5, at: Date.now() - 3600_000, hash: 'aaa', selected: true }]);
  addPartialJob(probe as never, { title: 'Show.S01.PackB', seriesId: 1, episodeId: 105, season: 1, episode: 5, at: Date.now() });
  const sel = partialSelection(probe as never);
  assert.equal(reallyWanted(sel, { downloadId: 'AAA', title: 'Show.S01.PackA', episodeId: 105 }), true, 'pack A\'s record is shown after the tap');
  assert.equal(reallyWanted(sel, { downloadId: 'BBB', title: 'Show.S01.PackB', episodeId: 105 }), false, 'pack B\'s record is not shown before B is there');
  for (const newer of ['arrives', 'never arrives'] as const) {
    for (const restart of [false, true]) {
      const what = `${newer}, ${restart ? 'with a restart between the rounds' : 'without a restart'}`;
      const state = copyState();
      const { engines, deleted, arrive, touched } = releasing(state, 'week', { stored: inWeek, onGrab: SLOW });
      let app = await routes(state, engines);
      const again = async () => {
        if (!restart) return;
        await app.close();
        app = await routes(state, engines);
      };
      const listed = newer === 'arrives';
      assert.deepEqual(await fromPorQ(state, false), ['P'], `${what}: before the tap`);
      assert.equal((await tapE03(app)).statusCode, 200, what);
      assert.deepEqual(await fromPorQ(state, listed), ['P'], `${what}: right after the tap, from the first pack only`);
      await again();
      assert.equal(await roundsUntil(state, engines, () => false, 2), 2, what);
      assert.deepEqual(await fromPorQ(state, listed), ['P'], `${what}: while the newer pack is not in qBittorrent`);
      await again();
      if (newer === 'arrives') {
        arrive('Show.S01.720p.OTHER', 'q');
        await roundsUntil(state, engines, () => partial(state).some((j) => j.title === 'Show.S01.720p.OTHER' && j.hash));
        assert.deepEqual(await fromPorQ(state, true), ['Q'], `${what}: once the newer pack is there, from it only`);
        await again();
        await roundsUntil(state, engines, () => deleted.length === 2);
        assert.deepEqual(await fromPorQ(state, true), ['Q'], `${what}: the first pack let go`);
      } else {
        aged(state, 'Show.S01.720p.OTHER');
        await roundsUntil(state, engines, () => !partial(state).some((j) => j.title === 'Show.S01.720p.OTHER'));
        assert.deepEqual(await fromPorQ(state, false), ['P'], `${what}: the newer pack given up`);
        assert.deepEqual(deleted, [], what);
      }
      await app.close();
      assert.deepEqual(touched, [], what);
    }
  }
});

// A pack P of three files in qBittorrent, whose list answers each file with the priority it has now (as the real
// engine does: 0 is "do not download"), and its two records in Sonarr's queue.
function chosenPack(names: string[]) {
  const prio = new Map<number, number>(names.map((_, i) => [i, 1]));
  const touched: string[] = [];
  const deleted: number[] = [];
  let records = [{ id: 5, downloadId: 'P' }, { id: 6, downloadId: 'P' }];
  const engines = {
    qbit: {
      torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor((Date.now() - 20 * 86_400_000) / 1000), progress: 0.3, state: 'downloading' }],
      files: async () => names.map((name, index) => ({ index, name, priority: prio.get(index) })),
      setFilePriority: async (_h: string, ids: number[], p: number) => void ids.forEach((i) => prio.set(i, p)),
      deleteTorrents: async (h: string[]) => void touched.push(`delete ${h.join()}`),
      stopTorrents: async (h: string[]) => void touched.push(`stop ${h.join()}`),
    },
    sonarr: {
      get: async (p: string) => {
        if (p.startsWith('/episode/')) return { hasFile: false };
        if (p.startsWith('/queue')) return { records };
        throw new Error(p);
      },
      delete: async (p: string) => {
        const id = Number(/\/queue\/(\d+)/.exec(p)![1]);
        deleted.push(id);
        records = records.filter((r) => r.id !== id);
      },
    },
  };
  return { engines, prio, touched, deleted, left: () => records };
}

test('a pack is called whole only while none of its files is switched off: one whose files were chosen for an episode and that is then asked for an episode it does not have goes on downloading what was chosen, and leaves Sonarr\'s queue at its week\'s end; asked the other way round it downloads whole and stays', async () => {
  const { addPartialJob } = await import('../src/engines/partialpack.ts');
  const DAY = 86_400_000;
  const names = ['Show.S01.1080p/Show.S01E01.mkv', 'Show.S01.1080p/Show.S01E02.mkv', 'Show.S01.1080p/Show.S01E03.mkv'];
  type Job = { episodeId: number; selected?: boolean; whole?: boolean; at: number };
  const jobs = (state: ReturnType<typeof copyState>) => state.get<Job[]>('packs.partial') ?? [];
  const e03 = { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, hash: 'p', fileId: 0 };
  const e05 = { title: 'Show.S01.1080p', seriesId: 1, episodeId: 15, season: 1, episode: 5 };
  const aWeekOn = (state: ReturnType<typeof copyState>) => state.set('packs.partial', jobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));

  // The files chosen for S01E03 first; then S01E05, which the pack does not have (a season still airing).
  {
    const state = copyState();
    const p = chosenPack(names);
    state.set('packs.partial', [{ ...e03, at: Date.now() - 5 * DAY }]);
    await roundsUntil(state, p.engines, () => jobs(state).every((j) => j.selected));
    assert.deepEqual([...p.prio], [[0, 0], [1, 0], [2, 1]], 'only S01E03 downloads');
    addPartialJob(state as never, { ...e05, at: Date.now() - 5 * DAY });
    await roundsUntil(state, p.engines, () => jobs(state).length === 2 && jobs(state).every((j) => j.selected));
    assert.deepEqual([...p.prio], [[0, 0], [1, 0], [2, 1]], 'still only S01E03: nothing was switched on for an episode the pack does not have');
    assert.deepEqual(jobs(state).map((j) => !!j.whole), [false, false], 'the pack does not download whole, so it is not called whole');
    // A week later (a restart in between: everything is read back from what is stored).
    aWeekOn(state);
    await roundsUntil(state, p.engines, () => jobs(state).length === 0);
    assert.deepEqual(jobs(state), [], 'both jobs end with their week');
    assert.deepEqual(p.left(), [], 'the pack is taken off Sonarr\'s queue: only one episode of it downloads, so Sonarr would never import the season and its other episodes would stay blocked');
    assert.deepEqual(p.touched, [], 'nothing is stopped or removed in qBittorrent');
  }
  // The other way round: S01E05 first, on a pack nothing was chosen for: the whole pack downloads, and stays whole.
  {
    const state = copyState();
    const p = chosenPack(names);
    state.set('packs.partial', [{ ...e05, hash: 'p', fileId: 0, at: Date.now() - 5 * DAY }]);
    await roundsUntil(state, p.engines, () => jobs(state).every((j) => j.selected));
    assert.deepEqual(jobs(state).map((j) => !!j.whole), [true], 'no file could be chosen and none is switched off: the whole pack downloads');
    addPartialJob(state as never, { title: e03.title, seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 5 * DAY });
    await roundsUntil(state, p.engines, () => jobs(state).length === 2 && jobs(state).every((j) => j.selected));
    assert.deepEqual([...p.prio], [[0, 1], [1, 1], [2, 1]], 'every file still downloads');
    assert.deepEqual(jobs(state).map((j) => !!j.whole), [true, true]);
    aWeekOn(state);
    await roundsUntil(state, p.engines, () => jobs(state).length === 0);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'a pack that downloads whole stays in Sonarr\'s queue, which imports it when it is done');
    assert.deepEqual(p.deleted, []);
    assert.deepEqual(p.touched, []);
  }
});

// The round that reads a pack's files ends no job: an episode the pack does not seem to have keeps its job for its
// week, as in 0.9.232 (K21 and L2, which ended it, are taken back). The check of the tenth round, its cases brought in:
// file names of several episodes the round does not read, and a tap that lands while the round lets the other go.
const chosenJobs = (state: ReturnType<typeof copyState>) => partial(state) as (Job & { selected?: boolean; whole?: boolean })[];
test('an episode tapped on a pack whose file of two episodes, S01E05-06, was chosen for the other one keeps its job, which counts as on its way, and nothing is sent for it', async () => {
  const { addPartialJob, partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  const DAY = 86_400_000;
  const state = copyState();
  const p = pack231(['Show.S01E04.mkv', 'Show.S01E05-06.mkv', 'Show.S01E07.mkv'].map((n) => `Show.S01.1080p/${n}`));
  // S01E05 taken before: only its file downloads.
  [0, 2].forEach((i) => p.prio.set(i, 0));
  state.set('packs.partial', [{ ...job231, episodeId: 15, episode: 5, whole: false, at: Date.now() - 2 * DAY }]);
  addPartialJob(state as never, { title: 'Show.S01.1080p', seriesId: 1, episodeId: 16, season: 1, episode: 6, at: Date.now() });
  const logs: string[] = [];
  await roundsUntil(state, p.engines, () => chosenJobs(state).every((j) => j.selected), 40, 5000, (m) => void logs.push(m));
  assert.deepEqual(chosenJobs(state).map((j) => [j.episodeId, j.selected, j.whole]), [[15, true, false], [16, true, false]], JSON.stringify(logs));
  assert.deepEqual([...p.prio], [[0, 0], [1, 1], [2, 0]], 'the file of both episodes still downloads, and only it');
  assert.deepEqual(p.sent, [], 'nothing is sent to qBittorrent for it, as in 0.9.232');
  const sel = partialSelection(state as never);
  assert.equal(reallyWanted(sel, { downloadId: 'P', title: 'Show.S01.1080p', episodeId: 16 }), true, 'S01E06 counts as on its way');
  assert.equal(reallyWanted(sel, { downloadId: 'P', title: 'Show.S01.1080p', episodeId: 15 }), true);
  assert.deepEqual(p.left().map((r) => r.id), [5, 6]);
  assert.deepEqual(p.touched, []);
});

test('an episode tapped on a pack that has it in a file of several episodes named S01E01-E03, S01E01-02-03, S01E01.S01E02, S01E01 - E02 or S01E01-05 keeps its job and counts as on its way, and the pack is let go at its week\'s end as in 0.9.232', async () => {
  const { addPartialJob, partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  const DAY = 86_400_000;
  const cases = [
    { names: ['Show.S01E01-E03.mkv', 'Show.S01E04.mkv', 'Show.S01E05.mkv'], tap: 2 },
    { names: ['Show.S01E01-02-03.mkv', 'Show.S01E04.mkv', 'Show.S01E05.mkv'], tap: 3 },
    { names: ['Show.S01E01.S01E02.mkv', 'Show.S01E03.mkv', 'Show.S01E04.mkv'], tap: 2 },
    { names: ['Show.S01E01 - E02.mkv', 'Show.S01E03.mkv', 'Show.S01E04.mkv'], tap: 2 },
    { names: ['Show.S01E01-05.mkv', 'Show.S01E06.mkv', 'Show.S01E07.mkv'], tap: 4 },
  ];
  for (const c of cases) {
    const what = `${c.names[0]}, S01E0${c.tap} tapped after S01E01`;
    const state = copyState();
    const p = pack231(c.names.map((n) => `Show.S01.1080p/${n}`));
    // S01E01 taken before: only the first file downloads.
    [1, 2].forEach((i) => p.prio.set(i, 0));
    state.set('packs.partial', [{ ...job231, episodeId: 11, episode: 1, whole: false, at: Date.now() - 2 * DAY }]);
    addPartialJob(state as never, { title: 'Show.S01.1080p', seriesId: 1, episodeId: 10 + c.tap, season: 1, episode: c.tap, at: Date.now() - 2 * DAY + 1000 });
    const logs: string[] = [];
    await roundsUntil(state, p.engines, () => chosenJobs(state).length === 2 && chosenJobs(state).every((j) => j.selected), 40, 5000, (m) => void logs.push(m));
    assert.deepEqual(chosenJobs(state).map((j) => [j.episodeId, j.selected, j.whole]), [[11, true, false], [10 + c.tap, true, false]], `${what}: ${JSON.stringify(logs)}`);
    assert.equal(reallyWanted(partialSelection(state as never), { downloadId: 'P', title: 'Show.S01.1080p', episodeId: 10 + c.tap }), true, `${what}: on its way`);
    assert.deepEqual(p.sent, [], `${what}: nothing is sent to qBittorrent`);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], what);
    // A week on, with a restart between the rounds.
    state.set('packs.partial', chosenJobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));
    await restarted(state, p.engines, () => !partial(state).length);
    assert.deepEqual(partial(state), [], `${what}: both jobs end with their week`);
    assert.deepEqual(p.left(), [], `${what}: the pack is taken off Sonarr's queue, as 0.9.232 takes it off`);
    assert.deepEqual(p.touched, [], what);
  }
});

test('an episode the pack does not have, tapped while the round that finds the other episode in the library reads Sonarr\'s queue, keeps its job and its pack in Sonarr\'s queue, and the pack is let go at its week\'s end', async () => {
  const { addPartialJob, partialSelection, reallyWanted } = await import('../src/engines/partialpack.ts');
  const DAY = 86_400_000;
  const state = copyState();
  const p = pack231(['Show.S01E01.mkv', 'Show.S01E02.mkv', 'Show.S01E05.mkv'].map((n) => `Show.S01.1080p/${n}`));
  // S01E05 taken before, its file chosen; Sonarr has it in the library now.
  [0, 1].forEach((i) => p.prio.set(i, 0));
  state.set('packs.partial', [{ ...job231, episodeId: 15, episode: 5, whole: false, at: Date.now() - 2 * DAY }]);
  let tapped = false;
  const get = p.engines.sonarr.get;
  p.engines.sonarr.get = async (path: string) => {
    if (path === '/episode/15') return { hasFile: true, episodeFileId: 99 };
    // S01E06 tapped after the round read its jobs, before Sonarr's queue answered.
    if (path.startsWith('/queue') && !tapped) {
      tapped = true;
      addPartialJob(state as never, { title: 'Show.S01.1080p', seriesId: 1, episodeId: 16, season: 1, episode: 6, at: Date.now() });
    }
    return get(path);
  };
  const logs: string[] = [];
  await roundsUntil(state, p.engines, () => chosenJobs(state).length === 1 && chosenJobs(state)[0].episodeId === 16 && !!chosenJobs(state)[0].selected, 40, 5000, (m) => void logs.push(m));
  assert.deepEqual(chosenJobs(state).map((j) => [j.episodeId, j.selected, j.whole]), [[16, true, false]], `S01E05's job ends, S01E06's follows the pack: ${JSON.stringify(logs)}`);
  assert.equal(reallyWanted(partialSelection(state as never), { downloadId: 'P', title: 'Show.S01.1080p', episodeId: 16 }), true, 'S01E06 shows as on its way, as in 0.9.232');
  assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'the pack stays in Sonarr\'s queue for S01E06');
  assert.deepEqual(p.sent, []);
  // A week on, with a restart between the rounds: the job of S01E06 lets the pack go.
  state.set('packs.partial', chosenJobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));
  await restarted(state, p.engines, () => !partial(state).length);
  assert.deepEqual(partial(state), []);
  assert.deepEqual(p.left(), [], 'the pack leaves Sonarr\'s queue at the week\'s end: nobody is left following a pack still in it');
  assert.deepEqual(p.touched, []);
});

// K17: a job whose files were chosen by 0.9.231 is stored `selected` with no answer to whether its pack downloads
// whole (that version had no such field). `restarted` runs one round at a time, each a fresh start of CineHarbor: only
// what is stored carries over.
const job231 = { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, hash: 'p', selected: true, fileId: 0 };
const unnamed = ['Show.S01.1080p/Show - 01.mkv', 'Show.S01.1080p/Show - 02.mkv', 'Show.S01.1080p/Show - 03.mkv'];
const named = ['Show.S01.1080p/Show.S01E01.mkv', 'Show.S01.1080p/Show.S01E02.mkv', 'Show.S01.1080p/Show.S01E03.mkv'];
const restarted = async (state: ReturnType<typeof copyState>, engines: unknown, done: () => boolean, log: (m: string) => void = () => {}) => {
  // A round with no job stored does not start: an empty list ends the wait at once.
  for (let i = 0; i < 8 && !done() && partial(state).length; i++) await roundsUntil(state, engines, () => !partial(state).length, 1, 5000, log);
};
// P as qBittorrent shows it to a job of 0.9.231: `fails` rounds whose file list cannot be read, or the torrent gone.
function pack231(names: string[], o: { fails?: number; gone?: boolean } = {}) {
  const p = chosenPack(names);
  let fails = o.fails ?? 0;
  const reads: string[] = [];
  const sent: string[] = [];
  const files = p.engines.qbit.files;
  p.engines.qbit.files = async () => {
    reads.push('files');
    if (fails > 0) {
      fails--;
      throw new Error('qBittorrent did not answer');
    }
    return files();
  };
  const set = p.engines.qbit.setFilePriority;
  p.engines.qbit.setFilePriority = async (h: string, ids: number[], v: number) => (sent.push(`${h}:${ids}=${v}`), set(h, ids, v));
  if (o.gone) p.engines.qbit.torrents = async () => [];
  return { ...p, reads, sent, heal: () => void (fails = 0) };
}

test('a job stored by 0.9.231 on a pack whose files name no episode stays in Sonarr\'s queue at its week\'s end, with a restart of CineHarbor between the rounds; on a pack whose files were chosen for its episode it is still taken off', async () => {
  for (const kind of ['no episode in the names', 'chosen for its episode'] as const) {
    const state = copyState();
    const p = pack231(kind === 'chosen for its episode' ? named : unnamed);
    // As 0.9.231 left it: no file chosen for a pack whose names say no episode; only S01E03 for the other.
    if (kind === 'chosen for its episode') [0, 1].forEach((i) => p.prio.set(i, 0));
    const before = JSON.stringify([...p.prio]);
    state.set('packs.partial', [{ ...job231, at: Date.now() - 8 * 86_400_000 }]);
    await restarted(state, p.engines, () => !partial(state).length);
    assert.deepEqual(partial(state), [], `${kind}: the job ends at its week's end`);
    assert.deepEqual(p.sent, [], `${kind}: nothing is sent to qBittorrent`);
    assert.equal(JSON.stringify([...p.prio]), before, kind);
    assert.deepEqual(p.touched, [], kind);
    if (kind === 'chosen for its episode') assert.deepEqual(p.left(), [], `${kind}: only its episode downloads, so the pack is taken off Sonarr's queue`);
    else assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${kind}: the whole pack downloads, so it stays in Sonarr's queue, which imports it when it is done`);
  }
});

test('a job stored by 0.9.231 whose pack\'s file list cannot be read keeps its pack in Sonarr\'s queue past its week until the list is read; one still unread a day past its week ends, the pack stays, and the log says so once', async () => {
  // The list fails for some rounds, then is read: the pack downloads whole, and stays.
  {
    const state = copyState();
    const p = pack231(unnamed, { fails: 1000 });
    // Its week is over, the extra day not yet.
    state.set('packs.partial', [{ ...job231, at: Date.now() - 7.5 * 86_400_000 }]);
    await restarted(state, p.engines, () => p.reads.length >= 3);
    assert.ok(p.reads.length >= 3, 'the list is asked for every round');
    assert.equal(partial(state).length, 1, 'the job waits for its answer');
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'not taken off Sonarr\'s queue while nobody knows whether it downloads whole');
    p.heal();
    await restarted(state, p.engines, () => !partial(state).length);
    assert.deepEqual(partial(state), []);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'the whole pack downloads: it stays in Sonarr\'s queue');
    assert.deepEqual(p.sent, []);
  }
  // Never read: a day past its week the job ends, the pack stays ("could not find out" means "do not").
  {
    const state = copyState();
    const p = pack231(named, { fails: 1000 });
    const logs: string[] = [];
    state.set('packs.partial', [{ ...job231, at: Date.now() - 8 * 86_400_000 - 60_000 }]);
    await restarted(state, p.engines, () => !partial(state).length, (m) => void logs.push(m));
    assert.deepEqual(partial(state), []);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'the pack stays in Sonarr\'s queue');
    assert.deepEqual(p.sent, []);
    assert.deepEqual(p.touched, []);
    assert.equal(logs.filter((m) => /could not find out/.test(m)).length, 1, `said once: ${JSON.stringify(logs)}`);
  }
});

test('a job stored by 0.9.231 whose torrent is no longer in qBittorrent needs no answer: it ends at its week\'s end as before; a torrent list that could not be read ends nothing', async () => {
  const state = copyState();
  const p = pack231(unnamed, { gone: true });
  let broken = true;
  // The list holds the torrent of another stored job, so it was read (L3: one with none of the jobs' torrents tells nothing).
  const q = { hash: 'q', name: 'Other.S02.720p', added_on: Math.floor(Date.now() / 1000), progress: 0.2, state: 'downloading' };
  p.engines.qbit.torrents = async () => (broken ? Promise.reject(new Error('qBittorrent did not answer')) : [q]);
  const other = { title: 'Other.S02.720p', seriesId: 2, episodeId: 21, season: 2, episode: 1, at: Date.now(), hash: 'q', selected: true, whole: false, fileId: 0 };
  state.set('packs.partial', [{ ...job231, at: Date.now() - 8 * 86_400_000 }, other]);
  await restarted(state, p.engines, () => false);
  assert.equal(pJob(state).length, 1, 'a list that was not read says nothing');
  assert.deepEqual(p.left().map((r) => r.id), [5, 6]);
  broken = false;
  await restarted(state, p.engines, () => !pJob(state).length);
  assert.deepEqual(pJob(state), []);
  assert.deepEqual(partial(state).map((j) => j.title), ['Other.S02.720p'], 'the other job goes on');
  assert.deepEqual(p.reads, [], 'its files are not asked for');
  assert.deepEqual(p.left(), [], 'let go as before');
  assert.deepEqual(p.touched, []);
});

// The release gate of 0.9.233: two log lines said what is not so when the torrent is gone from qBittorrent.
test('the log says which it was when a pack\'s answer could not be found: the torrent not in the download engine\'s list, or its file list not read', async () => {
  // Not listed: qBittorrent's list holds none of the jobs' torrents, so nothing tells whether the pack is gone.
  {
    const state = copyState();
    const p = pack231(named, { gone: true });
    const logs: string[] = [];
    state.set('packs.partial', [{ ...job231, at: Date.now() - 8 * 86_400_000 - 60_000 }]);
    await restarted(state, p.engines, () => !partial(state).length, (m) => void logs.push(m));
    assert.deepEqual(partial(state), []);
    assert.deepEqual(p.reads, [], 'its file list was never asked for');
    const said = logs.filter((m) => /could not find out/.test(m));
    assert.equal(said.length, 1, JSON.stringify(logs));
    assert.match(said[0], /the torrent is not in the download engine's list/);
    assert.doesNotMatch(said[0], /file list could not be read/);
  }
  // Listed, its file list not read.
  {
    const state = copyState();
    const p = pack231(named, { fails: 1000 });
    const logs: string[] = [];
    state.set('packs.partial', [{ ...job231, at: Date.now() - 8 * 86_400_000 - 60_000 }]);
    await restarted(state, p.engines, () => !partial(state).length, (m) => void logs.push(m));
    const said = logs.filter((m) => /could not find out/.test(m));
    assert.equal(said.length, 1, JSON.stringify(logs));
    assert.match(said[0], /its file list could not be read/);
    assert.doesNotMatch(said[0], /not in the download engine's list/);
  }
});

test('at its week\'s end the log says a pack keeps seeding only when its torrent is in the download engine\'s list', async () => {
  for (const gone of [true, false]) {
    const state = copyState();
    const p = pack231(named, { gone });
    // The list holds the torrent of another stored job, so it was read.
    const q = { hash: 'q', name: 'Other.S02.720p', added_on: Math.floor(Date.now() / 1000), progress: 0.2, state: 'downloading' };
    const list = p.engines.qbit.torrents;
    p.engines.qbit.torrents = async () => [...(await list()), q];
    if (!gone) [0, 1].forEach((i) => p.prio.set(i, 0));
    const other = { title: 'Other.S02.720p', seriesId: 2, episodeId: 21, season: 2, episode: 1, at: Date.now(), hash: 'q', selected: true, whole: false, fileId: 0 };
    const logs: string[] = [];
    state.set('packs.partial', [{ ...job231, whole: false, at: Date.now() - 8 * 86_400_000 }, other]);
    await restarted(state, p.engines, () => !pJob(state).length, (m) => void logs.push(m));
    assert.deepEqual(pJob(state), [], `gone ${gone}`);
    assert.deepEqual(p.left(), [], `gone ${gone}: taken off Sonarr's queue`);
    const said = logs.filter((m) => /taken off Sonarr's queue/.test(m));
    assert.equal(said.length, 1, JSON.stringify(logs));
    if (gone) {
      assert.doesNotMatch(said[0], /keeps seeding/);
      assert.match(said[0], /its torrent is not in the download engine's list/);
    } else assert.match(said[0], /the torrent keeps seeding/);
  }
});

// The leftovers round after 0.9.235: the jobs of a pack that downloads whole end with a line that says it downloads,
// also when its torrent is no longer in qBittorrent, where nothing downloads at all. And an empty list (qBittorrent right
// after its own restart) tells nothing: the torrent may be there and downloading, so it is not said to be gone either.
test('the log says a whole pack downloads only when its torrent is in the download engine\'s list, that it is not in the list only when the list shows other followed torrents, and that it could not be seen when the list shows none of them, at its week\'s end and once its episode is imported', async () => {
  for (const how of ['week', 'imported'] as const) {
    for (const seen of ['listed', 'gone', 'empty list'] as const) {
      const state = copyState();
      const p = pack231(unnamed, { gone: seen !== 'listed' });
      // Unless the list is empty, it holds the torrent of another stored job, so it was read.
      const q = { hash: 'q', name: 'Other.S02.720p', added_on: Math.floor(Date.now() / 1000), progress: 0.2, state: 'downloading' };
      const list = p.engines.qbit.torrents;
      if (seen !== 'empty list') p.engines.qbit.torrents = async () => [...(await list()), q];
      const other = { title: 'Other.S02.720p', seriesId: 2, episodeId: 21, season: 2, episode: 1, at: Date.now(), hash: 'q', selected: true, whole: false, fileId: 0 };
      const mine = how === 'week' ? { ...job231, whole: true, at: Date.now() - 8 * 86_400_000 } : { ...job231, whole: true, imported: true, at: Date.now() - 86_400_000 };
      const logs: string[] = [];
      state.set('packs.partial', [mine, other]);
      await restarted(state, p.engines, () => !pJob(state).length, (m) => void logs.push(m));
      const c = `${how}, ${seen}`;
      assert.deepEqual(pJob(state), [], c);
      assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${c}: nothing is taken off Sonarr's queue`);
      assert.deepEqual(p.sent, [], c);
      const said = logs.filter((m) => /no longer followed/.test(m) && m.includes('Show.S01.1080p'));
      assert.equal(said.length, 1, `${c}: ${JSON.stringify(logs)}`);
      if (seen === 'listed') assert.match(said[0], /the whole pack downloads/, c);
      else assert.doesNotMatch(said[0], /whole pack downloads|imports it when it is done/, c);
      if (seen === 'gone') assert.match(said[0], /its torrent is not in the download engine's list, and nothing was taken off Sonarr's queue/, c);
      if (seen === 'empty list') {
        assert.doesNotMatch(said[0], /is not in the download engine's list/, c);
        assert.match(said[0], /its torrent could not be seen in the download engine's list right now, and nothing was taken off Sonarr's queue/, c);
      }
    }
  }
});

// L3: right after qBittorrent restarts its list can come back empty.
test('a job stored by 0.9.231 of a pack that downloads whole, at its week\'s end, through a round whose torrent list is empty and then one with the full list: the pack stays in Sonarr\'s queue after both', async () => {
  const state = copyState();
  const p = pack231(unnamed);
  const list = p.engines.qbit.torrents;
  let empty = true;
  p.engines.qbit.torrents = async () => (empty ? [] : list());
  state.set('packs.partial', [{ ...job231, at: Date.now() - 7.5 * 86_400_000 }]);
  await roundsUntil(state, p.engines, () => false, 1);
  assert.equal(partial(state).length, 1, 'a list with none of the jobs\' torrents tells nothing: the job stays');
  assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'the pack stays in Sonarr\'s queue');
  empty = false;
  await restarted(state, p.engines, () => !partial(state).length);
  assert.deepEqual(partial(state), []);
  assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'read now: the whole pack downloads, so it stays in Sonarr\'s queue');
  assert.deepEqual(p.sent, []);
  assert.deepEqual(p.touched, []);
});

test('a replaced job stored by 0.9.231 on a pack whose files name no episode is dropped, not marked, in the round that finds the newer pack; with its file list failing at first, its pack is not let go before the list is read', async () => {
  const { addPartialJob, packLetGo } = await import('../src/engines/partialpack.ts');
  for (const fails of [0, 3]) {
    const what = fails ? 'the file list failing at first' : 'the file list read at once';
    const state = copyState();
    const p = pack231(unnamed, { fails });
    const list = p.engines.qbit.torrents;
    p.engines.qbit.torrents = async () => [...(await list()), { hash: 'q', name: 'Show.S01.720p.OTHER', added_on: Math.floor(Date.now() / 1000), progress: 0.1, state: 'downloading' }];
    state.set('packs.partial', [{ ...job231, at: Date.now() - 2 * 86_400_000 }]);
    addPartialJob(state as never, { title: 'Show.S01.720p.OTHER', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() });
    if (!fails) {
      // One round only: the round that finds Q.
      await roundsUntil(state, p.engines, () => false, 1);
      assert.deepEqual(pJob(state), [], `${what}: P's job is dropped in that same round`);
      assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, what);
    } else await restarted(state, p.engines, () => !pJob(state).length);
    assert.deepEqual(pJob(state), [], what);
    assert.equal(packLetGo(state as never, 'Show.S01.1080p'), false, what);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${what}: P stays in Sonarr's queue`);
    assert.deepEqual(p.sent, [], what);
    assert.deepEqual(p.touched, [], what);
    assert.deepEqual(e03(state), ['Show.S01.720p.OTHER'], what);
  }
});

// K18: qBittorrent itself switches off files whose names are on its list never to download (`*.lnk`, `*.exe`, ...,
// provision.ts): such a file says nothing about what was chosen.
test('a pack whose files name no episode downloads whole although qBittorrent switched off a file that is not a video, or a sample, and stays in Sonarr\'s queue at its week\'s end; with a video switched off it is not whole; with no video at all every file is asked, as 0.9.232 asks', async () => {
  const DAY = 86_400_000;
  type Job = { selected?: boolean; whole?: boolean; at: number };
  const jobs = (state: ReturnType<typeof copyState>) => state.get<Job[]>('packs.partial') ?? [];
  const cases = [
    { what: 'a link file switched off by qBittorrent', names: [...unnamed, 'Show.S01.1080p/Visit.our.site.lnk'], off: [3], whole: true, says: /none of its videos is switched off/ },
    { what: 'a sample switched off', names: [...unnamed, 'Show.S01.1080p/Sample/show-sample.mkv'], off: [3], whole: true, says: /none of its videos is switched off/ },
    // It goes on downloading what was chosen; the job stays for its week, as in 0.9.232.
    { what: 'a video switched off', names: [...unnamed, 'Show.S01.1080p/Show - 04.mkv'], off: [3], whole: false, says: /goes on downloading only what was chosen before/ },
    // L1: no file CineHarbor counts as a video: every file is asked whether it is switched off, as 0.9.232 asked it.
    { what: 'no video at all', names: ['Show.S01.1080p/Show.S01.1080p.rar', 'Show.S01.1080p/Show.S01.1080p.r00'], off: [], whole: true, says: /no video file CineHarbor knows, and none of its files is switched off/ },
    { what: 'no video at all, a file switched off', names: ['Show.S01.1080p/Show.S01.1080p.rar', 'Show.S01.1080p/Show.S01.1080p.r00'], off: [1], whole: false, says: /no video file CineHarbor knows, and a file of it is switched off/ },
  ];
  for (const c of cases) {
    const state = copyState();
    const p = pack231(c.names);
    for (const i of c.off) p.prio.set(i, 0);
    const before = JSON.stringify([...p.prio]);
    const logs: string[] = [];
    state.set('packs.partial', [{ ...job231, selected: false, at: Date.now() - 5 * DAY }]);
    await roundsUntil(state, p.engines, () => jobs(state).every((j) => j.selected), 40, 5000, (m) => void logs.push(m));
    assert.deepEqual(jobs(state).map((j) => j.whole), [c.whole], `${c.what}: ${JSON.stringify(logs)}`);
    assert.ok(logs.some((m) => c.says.test(m)), `${c.what}: the log says which case it is: ${JSON.stringify(logs)}`);
    assert.deepEqual(p.sent, [], `${c.what}: nothing is sent to qBittorrent`);
    assert.equal(JSON.stringify([...p.prio]), before, c.what);
    if (!c.whole) continue;
    state.set('packs.partial', jobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));
    await roundsUntil(state, p.engines, () => jobs(state).length === 0);
    assert.deepEqual(jobs(state), [], c.what);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${c.what}: every video downloads, so the pack stays in Sonarr's queue, which imports it when it is done`);
    assert.deepEqual(p.touched, [], c.what);
  }
});

// The release gate of 0.9.233, its case brought in: with no video the code knows, every file was asked, also the ones
// qBittorrent itself never downloads (its list in provision.ts) and samples: such a pack was answered "not whole" and
// let go at its week's end while its parts went on downloading, followed by nobody.
test('a pack of .rar parts with a file the download engine never downloads (switched off by it), or a sample switched off, downloads whole and stays in Sonarr\'s queue at its week\'s end; a .rar part switched off is still asked', async () => {
  const DAY = 86_400_000;
  type Job = { selected?: boolean; whole?: boolean; at: number };
  const jobs = (state: ReturnType<typeof copyState>) => state.get<Job[]>('packs.partial') ?? [];
  const rar = ['Show.S01.1080p/Show.S01.1080p.rar', 'Show.S01.1080p/Show.S01.1080p.r00'];
  const cases = [
    { what: 'two .rar parts and a .lnk qBittorrent switched off', names: [...rar, 'Show.S01.1080p/Visit.our.site.lnk'], off: [2], whole: true },
    { what: 'two .rar parts and an .EXE qBittorrent switched off', names: [...rar, 'Show.S01.1080p/Setup.EXE'], off: [2], whole: true },
    { what: 'two .rar parts and a sample switched off', names: [...rar, 'Show.S01.1080p/Sample/show-sample.mkv'], off: [2], whole: true },
    // The release gate of 0.9.234, measured on the real engine: a file inside a folder named like a program is switched
    // off by qBittorrent too.
    { what: 'two .rar parts and a file in a folder named like a program, switched off by qBittorrent', names: [...rar, 'Show.S01.1080p/Extras/setup.exe/notes.txt'], off: [2], whole: true },
    { what: 'two .rar parts, one of them switched off, and a .lnk', names: [...rar, 'Show.S01.1080p/Visit.our.site.lnk'], off: [1, 2], whole: false },
  ];
  for (const c of cases) {
    const state = copyState();
    const p = pack231(c.names);
    for (const i of c.off) p.prio.set(i, 0);
    const logs: string[] = [];
    state.set('packs.partial', [{ ...job231, selected: false, at: Date.now() - 5 * DAY }]);
    await roundsUntil(state, p.engines, () => jobs(state).every((j) => j.selected), 40, 5000, (m) => void logs.push(m));
    assert.deepEqual(jobs(state).map((j) => j.whole), [c.whole], `${c.what}: ${JSON.stringify(logs)}`);
    assert.deepEqual(p.sent, [], `${c.what}: nothing is sent to qBittorrent`);
    if (!c.whole) continue;
    assert.ok(logs.some((m) => /no video file CineHarbor knows, and none of its files is switched off but those the download engine never downloads/.test(m)), `${c.what}: ${JSON.stringify(logs)}`);
    state.set('packs.partial', jobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));
    await roundsUntil(state, p.engines, () => jobs(state).length === 0);
    assert.deepEqual(jobs(state), [], c.what);
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${c.what}: the pack downloads whole, so it stays in Sonarr\'s queue, which imports it when it is done`);
    assert.deepEqual(p.touched, [], c.what);
  }
});

// L1: the check of the ninth round, its cases brought in: Sonarr imports episode files of these kinds, which the round
// did not count as videos.
test('a pack of .mpg files that name no episode, or of .rar parts, downloads whole and stays in Sonarr\'s queue at its week\'s end with nothing sent; a pack of .mpg files named with season and episode has its one episode chosen', async () => {
  const DAY = 86_400_000;
  type Job = { selected?: boolean; whole?: boolean; at: number };
  const jobs = (state: ReturnType<typeof copyState>) => state.get<Job[]>('packs.partial') ?? [];
  const cases = [
    { what: '.mpg files that name no episode', names: ['Show - 01.mpg', 'Show - 02.mpg', 'Show - 03.mpg'], whole: true },
    { what: '.rar parts', names: ['show.rar', 'show.r00'], whole: true },
    { what: '.mpg files named with season and episode', names: ['Show.S01E01.mpg', 'Show.S01E02.mpg', 'Show.S01E03.mpg'], whole: false },
  ];
  for (const c of cases) {
    const state = copyState();
    const p = pack231(c.names.map((n) => `Show.S01.1080p/${n}`));
    state.set('packs.partial', [{ ...job231, selected: false, at: Date.now() - 3 * DAY }]);
    await roundsUntil(state, p.engines, () => jobs(state).every((j) => j.selected));
    assert.deepEqual(jobs(state).map((j) => j.whole), [c.whole], c.what);
    if (c.whole) assert.deepEqual(p.sent, [], `${c.what}: nothing is sent to qBittorrent`);
    else assert.deepEqual([...p.prio], [[0, 0], [1, 0], [2, 1]], `${c.what}: only S01E03 downloads`);
    // A week on, with a restart between the rounds.
    state.set('packs.partial', jobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));
    await restarted(state, p.engines, () => !partial(state).length);
    assert.deepEqual(partial(state), [], `${c.what}: the job ends at its week's end`);
    assert.deepEqual(p.touched, [], c.what);
    if (c.whole) {
      assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${c.what}: every file downloads, so the pack stays in Sonarr's queue, which imports it when it is done`);
      assert.deepEqual(p.sent, [], c.what);
    } else assert.deepEqual(p.left(), [], `${c.what}: only its episode downloads, so the pack is taken off Sonarr's queue`);
  }
});

// L1 with K17: 0.9.231 did not count .mpg files as videos, so it chose none of them, named or not.
test('a job stored by 0.9.231 on a pack of .mpg files named with season and episode, none of them switched off, is answered by its read that the whole pack downloads, and stays in Sonarr\'s queue at its week\'s end', async () => {
  const state = copyState();
  const p = pack231(['Show.S01E01.mpg', 'Show.S01E02.mpg', 'Show.S01E03.mpg'].map((n) => `Show.S01.1080p/${n}`));
  state.set('packs.partial', [{ ...job231, at: Date.now() - 8 * 86_400_000 }]);
  await restarted(state, p.engines, () => !partial(state).length);
  assert.deepEqual(partial(state), []);
  assert.deepEqual(p.left().map((r) => r.id), [5, 6], 'every file downloads: the pack stays in Sonarr\'s queue, which imports it when it is done');
  assert.deepEqual(p.sent, [], 'nothing is sent to qBittorrent');
  assert.deepEqual(p.touched, []);
});

// From the release gate of 0.9.234: the line for a job of 0.9.231 on a pack with no video said "none of its videos is
// switched off", of a pack that has no videos. It says the rule's own reason.
test('a job stored by 0.9.231 on a pack of .rar parts with no video is logged with the rule\'s own reason, not "none of its videos is switched off"', async () => {
  const state = copyState();
  const p = pack231(['Show.S01.1080p/show.s01.part01.rar', 'Show.S01.1080p/show.s01.part02.rar', 'Show.S01.1080p/show.s01.nfo']);
  state.set('packs.partial', [{ ...job231, at: Date.now() - 3 * 86_400_000 }]);
  const lines: string[] = [];
  await roundsUntil(state, p.engines, () => partial(state).every((j) => (j as { whole?: boolean }).whole !== undefined), 1, 5000, (m) => lines.push(m));
  const line = lines.find((l) => l.includes('Show.S01.1080p') && /whole pack|chosen/.test(l)) ?? '';
  assert.match(line, /no video file CineHarbor knows/, lines.join('\n'));
  assert.doesNotMatch(line, /none of its videos/);
  assert.deepEqual(p.sent, [], 'nothing is sent to qBittorrent');
});

// The check of the tenth round, its case brought in: 0.9.232 could not tell .mpg files apart and stored such a pack
// whole, so its whole season has been downloading, in Sonarr's queue. A later tap of another of its episodes must not
// switch the rest off and let the pack go, as 0.9.232 would not.
test('a job stored whole by 0.9.232 on a pack of .mpg files named with season and episode, then another episode tapped: nothing is sent, both jobs stay whole, and the pack stays in Sonarr\'s queue after the week; a tap on such a pack with no job stored whole still has its episodes chosen', async () => {
  const { addPartialJob } = await import('../src/engines/partialpack.ts');
  const DAY = 86_400_000;
  const names = ['Show.S01E01.mpg', 'Show.S01E02.mpg', 'Show.S01E03.mpg', 'Show.S01E04.mpg'].map((n) => `Show.S01.1080p/${n}`);
  const e02 = { title: 'Show.S01.1080p', seriesId: 1, episodeId: 12, season: 1, episode: 2, at: Date.now() - 3 * DAY + 1000 };
  for (const stored of ['whole by 0.9.232', 'none'] as const) {
    const state = copyState();
    const p = pack231(names);
    if (stored === 'whole by 0.9.232') state.set('packs.partial', [{ ...job231, whole: true, at: Date.now() - 3 * DAY }]);
    else {
      // A fresh tap of S01E03: its file is chosen, then S01E02 is tapped.
      state.set('packs.partial', [{ ...job231, selected: false, at: Date.now() - 3 * DAY }]);
      await roundsUntil(state, p.engines, () => chosenJobs(state).every((j) => j.selected));
      assert.deepEqual([...p.prio], [[0, 0], [1, 0], [2, 1], [3, 0]], `${stored}: only S01E03 downloads`);
    }
    addPartialJob(state as never, e02);
    const logs: string[] = [];
    await roundsUntil(state, p.engines, () => chosenJobs(state).length === 2 && chosenJobs(state).every((j) => j.selected), 40, 5000, (m) => void logs.push(m));
    if (stored === 'whole by 0.9.232') {
      assert.deepEqual(chosenJobs(state).map((j) => [j.episodeId, j.selected, j.whole]), [[13, true, true], [12, true, true]], `${stored}: ${JSON.stringify(logs)}`);
      assert.deepEqual(p.sent, [], `${stored}: nothing is sent to qBittorrent: the whole season goes on downloading`);
      assert.deepEqual([...p.prio], [[0, 1], [1, 1], [2, 1], [3, 1]], stored);
    } else {
      assert.deepEqual(chosenJobs(state).map((j) => [j.episodeId, j.selected, j.whole]), [[13, true, false], [12, true, false]], `${stored}: ${JSON.stringify(logs)}`);
      assert.deepEqual([...p.prio], [[0, 0], [1, 1], [2, 1], [3, 0]], `${stored}: S01E02 and S01E03 download, and only they`);
    }
    // A week on, with a restart between the rounds.
    state.set('packs.partial', chosenJobs(state).map((j) => ({ ...j, at: Date.now() - 8 * DAY })));
    await restarted(state, p.engines, () => !partial(state).length);
    assert.deepEqual(partial(state), [], `${stored}: both jobs end with their week`);
    assert.deepEqual(p.touched, [], stored);
    if (stored === 'whole by 0.9.232') assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${stored}: the pack stays in Sonarr's queue, which imports the season when it is done`);
    else assert.deepEqual(p.left(), [], `${stored}: only the two episodes download, so the pack is taken off Sonarr's queue`);
  }
});

// K19: the words check's probe (a week's end with the files never chosen), turned round.
test('a pack whose files were never chosen is not taken off Sonarr\'s queue at its week\'s end: the job ends and says why, whether the files never came or qBittorrent refused the choice every round; a job whose files were chosen is still taken off', async () => {
  for (const how of ['no file list (a magnet without its metadata)', 'the choice refused every round', 'files chosen'] as const) {
    const state = copyState();
    const p = pack231(named);
    const logs: string[] = [];
    if (how === 'no file list (a magnet without its metadata)') p.engines.qbit.files = async () => [];
    if (how === 'the choice refused every round') p.engines.qbit.setFilePriority = async () => Promise.reject(new Error('HTTP 409'));
    const chosen = how === 'files chosen';
    if (chosen) [0, 1].forEach((i) => p.prio.set(i, 0));
    state.set('packs.partial', [{ ...job231, selected: chosen, whole: chosen ? false : undefined, at: Date.now() - 8 * 86_400_000 }]);
    await restarted(state, p.engines, () => !partial(state).length, (m) => void logs.push(m));
    assert.deepEqual(partial(state), [], `${how}: the job ends at its week's end`);
    assert.deepEqual(p.touched, [], how);
    if (chosen) {
      assert.deepEqual(p.left(), [], `${how}: only its episode downloads, so the pack is taken off Sonarr's queue`);
      continue;
    }
    assert.deepEqual(p.left().map((r) => r.id), [5, 6], `${how}: the pack stays in Sonarr's queue (its files would all download, followed by nobody)`);
    assert.ok(logs.some((m) => /after a week/.test(m) && /never chosen/.test(m) && /stays in Sonarr's queue/.test(m)), `${how}: the log says why: ${JSON.stringify(logs)}`);
  }
});

// K20: "Whole season" sends no episode; Sonarr's grab of a torrent qBittorrent already has fails, and the panel showed
// the general failure.
test('a tap on "Whole season" of a pack that is being let go is refused as a tap on "only this episode" is: 409 pack_let_go, nothing written, no grab asked of Sonarr', async () => {
  for (const tap of ['only this episode', 'Whole season'] as const) {
    const state = copyState();
    const asked: unknown[] = [];
    const { engines, grabs } = releasing(state, 'week', { stored: { releasing: Date.now() - 60_000 } });
    const app = await routes(state, engines, { request: (kind, ids) => void asked.push([kind, ids]) });
    const before = state.dump();
    const res =
      tap === 'only this episode' ? await tapE01(app) : await app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'g1', indexerId: 3, title: 'Show.S01.1080p', seriesId: 1, season: 1 } });
    await app.close();
    assert.equal(res.statusCode, 409, tap);
    assert.equal(res.json().error, 'pack_let_go', tap);
    assert.equal(grabs.length, 0, `${tap}: Sonarr is asked for no grab`);
    assert.equal(state.dump(), before, `${tap}: nothing stored changed`);
    assert.deepEqual(asked, [], `${tap}: no priority asked for`);
  }
});

// The owner's screen (Dec 5): the season packs panel (the shows engine's season search) listed a pack of seasons 1-11 with
// the engine's own objections ("Multi-season releases are not supported", "larger than maximum allowed", "Wrong season")
// and a "Whole season" button: the engine would import one season of it and may delete the rest. Names are made up.
test('the season packs list says a multi-season release holds several seasons, drops the engine\'s objections that do not apply to the whole-show way, and keeps its link', async () => {
  const sonarr = {
    get: async () => [
      { guid: 'm1', indexerId: 9, indexer: 'PublicSite (Prowlarr)', title: 'Harbor Lights (1991) S01-07 S01-S07 (1080p BluRay x265-GRP)', size: 180e9, seeders: 133, quality: { quality: { name: 'Bluray-1080p' } }, customFormatScore: 0, rejected: true, rejections: ['Multi-season releases are not supported', '180.0 GB is larger than maximum allowed 60.0 GB', 'Wrong season', 'Unknown Series'], fullSeason: true, protocol: 'torrent', magnetUrl: 'magnet:?xt=urn:btih:' + 'ab'.repeat(20) },
      { guid: 's2', indexerId: 9, indexer: 'PublicSite (Prowlarr)', title: 'Harbor.Lights.S02.1080p.BluRay-GRP', size: 20e9, seeders: 40, quality: { quality: { name: 'Bluray-1080p' } }, customFormatScore: 0, rejected: false, rejections: [], fullSeason: true, protocol: 'torrent' },
    ],
  };
  const app = await routes(copyState(), { sonarr });
  const r = await app.inject({ method: 'GET', url: '/api/releases/season?seriesId=5&season=2' });
  await app.close();
  const [multi, single] = r.json() as { guid: string; multi?: unknown; rejections: string[]; magnetUrl?: string }[];
  assert.equal(multi.guid, 'm1');
  assert.deepEqual(multi.multi, { from: 1, to: 7 });
  assert.deepEqual(multi.rejections, ['Unknown Series']);
  assert.ok(multi.magnetUrl);
  assert.equal(single.multi, null);
});

test('a multi-season release is never grabbed through the shows engine from the season packs panel', async () => {
  const posted: unknown[] = [];
  const sonarr = { get: async () => ({}), post: async (p: string, b: unknown) => void posted.push([p, b]) };
  const app = await routes(copyState(), { sonarr });
  const r = await app.inject({ method: 'POST', url: '/api/releases/grab-pack', payload: { guid: 'm1', indexerId: 9, indexer: 'PublicSite (Prowlarr)', size: 180e9, title: 'Harbor Lights (1991) S01-07 S01-S07 (1080p BluRay x265-GRP)', seriesId: 5, season: 2 } });
  await app.close();
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'multi_season');
  assert.deepEqual(posted, []);
});

test('a private site\'s multi-season pack is never taken the whole-show way (it must seed whole; that way deletes it once imported)', async () => {
  const added: string[] = [];
  const engines = {
    sonarr: { get: async () => ({ title: 'Harbor Lights' }) },
    prowlarr: { baseUrl: 'http://localhost:9696', get: async () => [{ id: 2, name: 'SecretTracker', privacy: 'private', definitionName: 'secret' }] },
    qbit: { createCategory: async () => {}, addTorrentUrl: async (u: string) => void added.push(u) },
  };
  const app = await routes(copyState(), engines);
  const release = { guid: 'm1', indexerId: 9, indexer: 'SecretTracker (Prowlarr)', title: 'Harbor.Lights.S01-S07.1080p-PRIV', size: 1, seeders: 9, seasons: { from: 1, to: 7 }, sd: false, magnetUrl: 'magnet:?xt=urn:btih:' + 'ab'.repeat(20) };
  const r = await app.inject({ method: 'POST', url: '/api/series-packs/take', payload: { seriesId: 5, release, mode: { kind: 'missing' } } });
  await app.close();
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'private_site');
  assert.deepEqual(added, []);
});
