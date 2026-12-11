import './nodocker.ts';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { subtitleRoutes } from '../src/routes/subtitles.ts';

type Job = { job_id: number; job_name: string; status: string; progress_value?: number; progress_max?: number; progress_message?: string };
const TR = 'Translating from EN to HE using Gemini';

/**
 * A fake Bazarr behind the subtitle routes: its job list, the items it knows, and every translation
 * asked of it. A new translation runs at once, or waits when another one runs (Bazarr's own queue).
 */
function fakeBazarr() {
  const bz = {
    up: true,
    jobs: [] as Job[],
    nextId: 1,
    items: new Map<string, unknown>(),
    patches: [] as Record<string, unknown>[],
    onPatch: null as null | ((params: Record<string, unknown>) => void | Promise<void>),
    failList: false,
    holds: [] as string[],
    mem: new Map<string, unknown>(),
    restarts: 0,
    /** While set, the next read of the whole job list answers only when it is let go, with what was listed when asked (a slow engine). */
    listGate: null as null | Promise<void>,
    otherPatches: [] as { p: string; params: Record<string, unknown> }[],
    /** Every GET asked of the engine, in order. */
    gets: [] as string[],
  };
  const refused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6767'), { code: 'ECONNREFUSED' });
  const client = {
    get: async (p: string) => {
      bz.gets.push(p);
      if (!bz.up) throw refused();
      if (p === '/system/jobs' && bz.listGate) {
        // A slow answer: what the engine listed when it was asked, arriving later.
        const gate = bz.listGate;
        bz.listGate = null;
        const then = bz.jobs.map((j) => ({ ...j }));
        const failed = bz.failList || !bz.up;
        await gate;
        if (failed) throw new Error('The operation was aborted due to timeout');
        return { data: then };
      }
      if (p === '/system/jobs' && bz.failList) throw new Error('The operation was aborted due to timeout');
      if (p === '/system/jobs') return { data: bz.jobs.map((j) => ({ ...j })) };
      const m = /^\/system\/jobs\?id=(\d+)$/.exec(p);
      if (m) return { data: bz.jobs.filter((j) => j.job_id === Number(m[1])).map((j) => ({ ...j })) };
      if (bz.items.has(p)) return bz.items.get(p);
      // The sites searched for a title (a film whose English tracks are pictures is searched for English): nothing found.
      if (p.startsWith('/providers/')) return { data: [] };
      throw new Error(`unexpected GET ${p}`);
    },
    patch: async (p: string, params: Record<string, unknown>) => {
      if (!bz.up) throw refused();
      // Anything but a translation (e.g. "look at the title's files again") is only written down.
      if (p !== '/subtitles') {
        bz.otherPatches.push({ p, params });
        // "Look at the title's files again": the engine lists the English file CineHarbor wrote beside the film.
        if (p === '/movies' && params.action === 'scan-disk') {
          const k = `/movies?radarrid[]=${params.radarrid}`;
          const d = bz.items.get(k) as { data: { path?: string; subtitles: { code2: string; path: string | null }[] }[] } | undefined;
          const v = d?.data[0];
          const en = v?.path?.replace(/\.[^./]*$/, '.en.srt');
          if (v && en && !v.subtitles.some((x) => x.path === en)) bz.items.set(k, { ...d, data: [{ ...v, subtitles: [...v.subtitles, { code2: 'en', path: en, forced: false, hi: false, file_size: 50_000 }] }] });
        }
        return;
      }
      bz.patches.push(params);
      if (bz.onPatch) return bz.onPatch(params);
      const busy = bz.jobs.some((j) => j.status === 'running');
      bz.jobs.push({ job_id: bz.nextId++, job_name: TR, status: busy ? 'pending' : 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path ?? '') });
    },
    post: async () => {
      if (!bz.up) throw refused();
    },
    status: async () => {
      if (!bz.up) throw refused();
    },
  };
  const stack = { bazarr: () => client, holds: () => bz.holds, configureSubtitles: async () => {}, subtitlesPending: false };
  const secrets = { get: () => ({ geminiApiKey: 'k' }), set: () => {} };
  const state = { get: <T>(k: string) => (bz.mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void bz.mem.set(k, v) };
  /** The routes' replaceable parts (a test never runs docker); `idle` is filled in by the routes. */
  const parts: { idle?: () => Promise<void>; exec?: (args: string[], limitMs: number) => Promise<string>; folderThere?: (folder: string) => boolean | null } = {};
  return { bz, stack, secrets, state, parts };
}

/** Until no translation start is out (they run in the background after the request answered). */
const idle = async (f: ReturnType<typeof fakeBazarr>) => {
  await f.parts.idle?.();
};

async function server(f: ReturnType<typeof fakeBazarr>, scanFolder?: (kind: 'movie' | 'tv', folder: string, writerDone?: boolean) => Promise<void>) {
  const app = Fastify();
  await app.register(subtitleRoutes, { stack: f.stack as never, secrets: f.secrets as never, state: f.state as never, scanFolder, parts: f.parts } as never);
  return app;
}

const movie = (extra: unknown[] = []) => ({
  data: [{ path: '/data/Movies/Tarn (2026)/Tarn.mkv', subtitles: [{ code2: 'en', path: '/data/Movies/Tarn (2026)/Tarn.en.srt', file_size: 50_000 }, ...extra] }],
});

test('while Bazarr is stopped for a library copy, the subtitle dialog is told subtitles are paused, not that there are none', async () => {
  const f = fakeBazarr();
  f.bz.up = false;
  f.bz.mem.set('migrate.bazarrStopped', true);
  const app = await server(f);
  for (const url of ['/api/subtitles/movie/12', '/api/subtitles/episode/7', '/api/subtitles/movie/12/search']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 503, url);
    assert.equal(res.json().error, 'subtitles_paused_copy', url);
  }
  const tr = await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  assert.equal(tr.json().error, 'subtitles_paused_copy');
  assert.equal(f.bz.patches.length, 0);
  // The saved settings stay reachable: they need no Bazarr.
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/accounts' })).statusCode, 200);
});

test('while the engines are held, subtitles answer "paused" and the translation restart does not start Bazarr', async () => {
  const f = fakeBazarr();
  f.bz.up = false;
  f.bz.holds = ['quiet_all'];
  const app = await server(f);
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12' })).json().error, 'subtitles_paused_held');
  const restart = await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' });
  assert.equal(restart.statusCode, 503);
  assert.equal(restart.json().error, 'subtitles_paused_held');
});

test('with nothing paused, the subtitle list is read from Bazarr as before', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', { data: [{ subtitles: [{ code2: 'en', path: '/m/a.en.srt' }], missing_subtitles: [{ code2: 'he' }] }] });
  const app = await server(f);
  const res = await app.inject({ method: 'GET', url: '/api/subtitles/movie/12' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().missing, [{ code2: 'he' }]);
});

const episode = (n: number) => ({
  data: [{ path: `/data/TV/Show/Season 01/Show - S01E0${n}.mkv`, subtitles: [{ code2: 'en', path: `/data/TV/Show/Season 01/Show - S01E0${n}.en.srt`, file_size: 50_000 }] }],
});

test('two episodes of one season (one folder) are each translated, and each dialog follows its own job', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/episodes?episodeid[]=1', episode(1));
  f.bz.items.set('/episodes?episodeid[]=2', episode(2));
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/episode/1/translate' });
  await idle(f);
  // The engine is given one translation at a time: the first one ends before the second is sent.
  f.bz.jobs[0].status = 'completed';
  f.bz.items.set('/episodes?episodeid[]=1', { data: [{ ...episode(1).data[0], subtitles: [...episode(1).data[0].subtitles, { code2: 'he', path: '/data/TV/Show/Season 01/Show - S01E01.he.srt', file_size: 40_000 }] }] });
  const second = (await app.inject({ method: 'POST', url: '/api/subtitles/episode/2/translate' })).json();
  await idle(f);
  assert.equal(second.alreadyRunning, undefined);
  assert.deepEqual(f.bz.patches.map((p) => p.id), [1, 2]);
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/episode/2/translate' })).json();
  assert.match(st.job.message, /S01E02/);
});

test('after a Core restart an episode finds its own running translation, never its neighbour’s; a tap then follows that job, told by the status and not by the tap’s answer', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/episodes?episodeid[]=1', episode(1));
  f.bz.items.set('/episodes?episodeid[]=2', episode(2));
  f.bz.jobs.push({ job_id: 9, job_name: TR, status: 'running', progress_value: 4, progress_max: 100, progress_message: '/data/TV/Show/Season 01/Show - S01E01.en.srt' });
  const app = await server(f); // fresh routes: nothing remembered
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/episode/2/translate' })).json().job, null);
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/episode/1/translate' })).json().job.progress, 4);
  // The request answers at once; its start finds the episode's own job and follows it: no second job on the file.
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/episode/1/translate' })).json().ok, true);
  await idle(f);
  assert.equal(f.bz.patches.length, 0);
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/episode/1/translate' })).json().job.progress, 4);
});

/** Runs `fn` with the clock moved forward by whatever it sets through `shift`. */
async function withClock(fn: (shift: (ms: number) => void) => Promise<void>) {
  const realNow = Date.now;
  let by = 0;
  Date.now = () => realNow() + by;
  try {
    await fn((ms) => (by = ms));
  } finally {
    Date.now = realNow;
  }
}

test('a translation that waited 25 minutes in the engine’s queue is not called stuck the moment it starts running', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  // A search of the engine's own runs (no translation: the line does not wait for it), and the translation waits behind it.
  f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: 'Searching for missing subtitles', status: 'running', progress_value: 1, progress_max: 40, progress_message: '' });
  const app = await server(f);
  await withClock(async (shift) => {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' }); // job 2 waits behind it
    await idle(f);
    assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job.status, 'pending');
    shift(25 * 60_000);
    f.bz.jobs[0].status = 'completed';
    f.bz.jobs[1].status = 'running'; // just started, nothing done yet
    assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job.stuck, false);
    shift(36 * 60_000); // 11 minutes running with no progress at all
    assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job.stuck, true);
  });
});

test('Translate never overwrites a full Hebrew subtitle that is already there; a nearly empty one can still be replaced', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 48_000, forced: false }]));
  f.bz.items.set('/movies?radarrid[]=13', { data: [{ path: '/data/Movies/Other (2020)/Other.mkv', subtitles: [{ code2: 'en', path: '/data/Movies/Other (2020)/Other.en.srt', file_size: 50_000 }, { code2: 'he', path: '/data/Movies/Other (2020)/Other.he.srt', file_size: 300, forced: false }] }] });
  const app = await server(f);
  const full = await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  assert.equal(full.statusCode, 409);
  assert.equal(full.json().error, 'hebrew_present');
  assert.equal(f.bz.patches.length, 0);
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/13/translate' })).statusCode, 200);
  await idle(f);
  assert.equal(f.bz.patches.length, 1);
});

test('after Bazarr was stopped and started (its job numbers start again), the same movie goes back into the line and is sent again by itself, never shown as a stranger’s job under its old number', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' }); // job 1, remembered
  await idle(f);
  await withClock(async (shift) => {
    // A switch, "Stop everything" or the copy timer stopped and started Bazarr: a new job list, numbered from 1.
    f.bz.jobs.length = 0;
    f.bz.jobs.push({ job_id: 1, job_name: 'Searching for missing subtitles', status: 'running', progress_value: 3, progress_max: 40, progress_message: '/data/Movies/Other (2020)/Other.mkv' });
    f.bz.nextId = 2;
    // The engine lists no job of this movie under that number any more: the stranger's search under it is never shown
    // as the translation, and a look says what the record saw last until the line has acted.
    const look = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job;
    assert.doesNotMatch(look?.message ?? '', /Searching|Other/);
    assert.notEqual(look?.status, 'failed');
    await tick(f);
    shift(25_000);
    await tick(f);
    assert.equal(f.bz.patches.length, 2, 'not sent again by itself');
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().alreadyRunning, true);
    await idle(f);
    assert.equal(f.bz.patches.length, 2);
    assert.match((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job.message, /Tarn/);
    // Restarted again: job 2 is now another title's translation, never shown as this movie's. The movie goes back into
    // the line, waits while that one runs, and is sent once the engine is free.
    f.bz.jobs.length = 0;
    f.bz.jobs.push({ job_id: 2, job_name: TR, status: 'running', progress_value: 1, progress_max: 100, progress_message: '/data/Movies/Other (2020)/Other.en.srt' });
    f.bz.nextId = 3;
    assert.doesNotMatch((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job?.message ?? '', /Other/);
    await tick(f);
    shift(50_000);
    await tick(f);
    assert.equal(record(f, 'movie:12').phase, 'queued');
    assert.equal(f.bz.patches.length, 2, 'sent while another translation runs');
    f.bz.jobs[0].status = 'completed';
    await tick(f);
  });
  assert.equal(f.bz.patches.length, 3);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('a failed translation whose reason holds a web address is still reported as failed, with its reason', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' }); // job 1, remembered
  await idle(f);
  // Gemini's quota ran out: Bazarr's reason names Google's address, not this movie's files.
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = 'Translation request failed: 429 Client Error: Too Many Requests for url: https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
  assert.equal(st.job?.status, 'failed');
  assert.match(st.job?.message, /429/);
  // Asked again: still this movie's failure, not forgotten after the first look.
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job?.status, 'failed');
});

test('a translation the engine lost when it was stopped (an empty Hebrew file left) is never said cut: it goes back into the line by itself and is sent again', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().ok, true);
  await idle(f);
  // Bazarr made the Hebrew file empty when the job started; then a switch stopped it, and it came back
  // with an empty job list.
  f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 0, forced: false }]));
  f.bz.jobs.length = 0;
  f.bz.nextId = 1;
  await withClock(async (shift) => {
    const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
    assert.notEqual(st.job?.status, 'failed');
    await tick(f);
    shift(25_000);
    await tick(f);
  });
  assert.equal(f.bz.patches.length, 2);
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job?.status, 'running');
  assert.equal((record(f, 'movie:12') as { lost?: number }).lost, 1);
});

test('a job list Bazarr could not send is not read as "the translation was cut"', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  const get = f.stack.bazarr().get;
  f.stack.bazarr().get = async (p: string) => {
    if (p.startsWith('/system/jobs')) throw new Error('The operation was aborted due to timeout');
    return get(p);
  };
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
  assert.notEqual(st.job?.message, 'translation_cut');
  f.stack.bazarr().get = get;
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json().job.status, 'running');
});

test('when Bazarr refuses the first source at once as an image, the next source (a text track) is tried; every source an image is told by the status, not by the tap’s answer', async () => {
  const { HttpError } = await import('../src/engines/http.ts');
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', { data: [{ path: '/data/Movies/Tarn (2026)/Tarn.mkv', subtitles: [{ code2: 'en', path: null, embedded_track_id: 2, id: 7 }, { code2: 'en', path: null, embedded_track_id: 3, id: 8 }] }] });
  f.bz.onPatch = (params) => {
    if (params.subtitles_id === 7) throw new HttpError(415, 'image based subtitles', 'http://bazarr/api/subtitles');
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: '/data/Movies/Tarn (2026)/Tarn.mkv' });
  };
  const app = await server(f);
  const res = await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [7, 8]);
  // Every source an image: said so.
  f.bz.onPatch = () => {
    throw new HttpError(415, 'image based subtitles', 'http://bazarr/api/subtitles');
  };
  // The first one ends (its Hebrew file is there), so the engine is free for the next title.
  f.bz.jobs[0].status = 'completed';
  f.bz.items.set('/movies?radarrid[]=12', { data: [{ path: '/data/Movies/Tarn (2026)/Tarn.mkv', subtitles: [{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }] }] });
  await tick(f);
  assert.equal(record(f, 'movie:12').phase, 'done');
  f.bz.items.set('/movies?radarrid[]=13', { data: [{ path: '/data/Movies/Other (2020)/Other.mkv', subtitles: [{ code2: 'en', path: null, embedded_track_id: 2, id: 9 }] }] });
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/13/translate' });
  await idle(f);
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/13/translate' })).json();
  assert.equal(st.job?.status, 'failed');
  // The sites were searched for an English text subtitle too, and had none.
  assert.equal(st.job?.message, 'image_no_english');
});

test('when Bazarr cannot list its jobs, a second Translate for the same movie sends nothing to the engine (the tap itself answers at once), not a second job on the same file', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.failList = true;
  // The request answers at once; its start cannot read the list and sends nothing.
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().ok, true);
  await idle(f);
  assert.equal(f.bz.patches.length, 1);
});

test('a job of another kind queued in the same seconds is not taken for this movie’s translation', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = (params) => {
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: 'Searching for missing subtitles', status: 'pending', progress_message: '' });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
  assert.match(st.job.message, /Translating/);
});

const IMG = 'Failed to extract an image-based embedded subtitles track hdmv_pgs in /data/Movies/Tarn (2026)/Tarn.mkv';
const twoTracks = (extra: unknown[] = []) => ({
  data: [{ path: '/data/Movies/Tarn (2026)/Tarn.mkv', subtitles: [{ code2: 'en', path: null, embedded_track_id: 2, id: 7 }, { code2: 'en', path: null, embedded_track_id: 3, id: 8 }, ...extra] }],
});
const pushJob = (f: ReturnType<typeof fakeBazarr>) => () => {
  f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: '/data/Movies/Tarn (2026)/Tarn.mkv' });
};

test('after an image track, a next source whose request failed on its way is sent again a minute later, not dropped', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', twoTracks());
  let calls = 0;
  f.bz.onPatch = () => {
    if (++calls === 2) throw new Error('fetch failed');
    pushJob(f)();
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = IMG;
  await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  // The engine may still be taking the failed request in: not sent again at once.
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [7, 8]);
  await withClock(async (shift) => {
    shift(61_000);
    await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
  });
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [7, 8, 8]);
});

test('after an image track, the next source is started once even when its new job cannot be found, and is followed once it can', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', twoTracks([{ code2: 'fr', path: '/data/Movies/Tarn (2026)/Tarn.fr.srt', file_size: 40_000 }]));
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = IMG;
  // Bazarr takes the next source, then cannot list its jobs for a while.
  f.bz.onPatch = () => {
    pushJob(f)();
    f.bz.failList = true;
  };
  await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 2);
  assert.equal(f.bz.jobs.filter((j) => j.status === 'running').length, 1);
  f.bz.failList = false;
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
  assert.equal(st.job.status, 'running');
  assert.equal(f.bz.patches.length, 2);
});

test('an image track whose failure names a temporary file Bazarr made still moves on to the next source', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', twoTracks());
  f.bz.onPatch = pushJob(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = 'hdmv_pgs track cannot be read: /tmp/bazarr/extract_7.sup';
  await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [7, 8]);
});

test('a subtitle downloaded by hand is announced to Plex: its folder is scanned', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/episodes?episodeid[]=1', episode(1));
  const scans: string[] = [];
  const app = await server(f, async (kind, folder) => void scans.push(`${kind} ${folder}`));
  const body = { provider: 'ktuvit', subtitle: 'x', hi: false, forced: false, originalFormat: false };
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/download', payload: body })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/episode/1/download', payload: { ...body, seriesId: 3 } })).statusCode, 200);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(scans, ['movie /data/Movies/Tarn (2026)', 'tv /data/TV/Show/Season 01']);
});

test('subtitle accounts saved while Bazarr cannot take them are kept and answered "saved, not applied yet", without the 2-minute wait while it is paused', async () => {
  const f = fakeBazarr();
  const app = await server(f);
  let sent = 0;
  f.stack.configureSubtitles = async () => {
    sent++;
    throw new Error('timeout');
  };
  const failed = (await app.inject({ method: 'POST', url: '/api/subtitles/accounts', payload: { subdlApiKey: 'x' } })).json();
  assert.deepEqual(failed, { ok: true, applied: false });
  f.bz.mem.set('migrate.bazarrStopped', true);
  const paused = (await app.inject({ method: 'POST', url: '/api/subtitles/accounts', payload: { subdlApiKey: 'y' } })).json();
  assert.deepEqual(paused, { ok: true, applied: false });
  assert.equal(sent, 1);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/subtitles/gemini', payload: { key: '' } })).json(), { ok: true, model: null, applied: false });
  f.bz.mem.set('migrate.bazarrStopped', null);
  f.stack.configureSubtitles = async () => {};
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/subtitles/accounts', payload: { subdlApiKey: 'z' } })).json(), { ok: true, applied: true });
});

test('subtitle settings that could not be sent now are marked, so they are sent by themselves once subtitles are back', async () => {
  const f = fakeBazarr();
  const app = await server(f);
  // Stopped on purpose for the library copy: nothing is sent, and the settings are owed.
  f.bz.mem.set('migrate.bazarrStopped', true);
  await app.inject({ method: 'POST', url: '/api/subtitles/accounts', payload: { subdlApiKey: 'x' } });
  assert.equal(f.stack.subtitlesPending, true, 'nothing would send them until the next start of CineHarbor');
  // Running, but it did not take them (slow to answer): owed as well.
  f.stack.subtitlesPending = false;
  f.bz.mem.set('migrate.bazarrStopped', null);
  f.stack.configureSubtitles = async () => {
    throw new Error('timeout');
  };
  await app.inject({ method: 'POST', url: '/api/subtitles/accounts', payload: { subdlApiKey: 'y' } });
  assert.equal(f.stack.subtitlesPending, true);
});

// ---- A translation that fails or starts says so (the engine cannot read the track; the start runs in the background)

/** The engine's own words when it has no reader for the subtitle format inside an MP4 (its whole job text). */
const UNREAD = 'Failed to extract an unsupported embedded subtitles codec mov_text';
const MP4 = '/data/Movies/Paper Lantern (2031)/Paper Lantern.mp4';
/** A made-up film whose only English subtitles are two text tracks inside the MP4. */
const mp4Film = (extra: unknown[] = []) => ({
  data: [{ title: 'Paper Lantern', path: MP4, subtitles: [{ code2: 'en', path: null, embedded_track_id: 1, id: 21 }, { code2: 'en', path: null, embedded_track_id: 2, id: 22 }, ...extra] }],
});
const unreadableJob = (f: ReturnType<typeof fakeBazarr>) => () => {
  f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: UNREAD, status: 'failed', progress_value: 0, progress_max: 0, progress_message: '' });
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const status = async (app: Awaited<ReturnType<typeof server>>, url = '/api/subtitles/movie/30/translate') => (await app.inject({ method: 'GET', url })).json();

test('a film whose English tracks inside the video are in a format the engine cannot read is told so, with the format, after every track was tried', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  f.bz.onPatch = unreadableJob(f);
  const app = await server(f);
  const res = await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  assert.equal(res.json().ok, true);
  await idle(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [21, 22]);
  const st = await status(app);
  assert.equal(st.job?.status, 'failed');
  assert.equal(st.job?.message, 'source_unreadable');
  assert.equal(st.job?.codec, 'mov_text');
  // Asked again (the window opened again): still said, not forgotten.
  assert.equal((await status(app)).job?.message, 'source_unreadable');
});

test('a track the engine fails to read a moment after it took the request is still this film’s failure, and the next track is tried', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  // The job is queued as a translation (naming no file yet), and fails only after the start looked at it.
  f.bz.onPatch = () => void f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 0, progress_message: '' });
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.equal((await status(app)).job?.status, 'pending');
  Object.assign(f.bz.jobs[0], { job_name: UNREAD, status: 'failed' });
  f.bz.onPatch = () => void f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 3, progress_max: 90, progress_message: '' });
  const moving = await status(app);
  assert.notEqual(moving.job, null, 'the failure of its own job is not dropped as a stranger’s');
  await idle(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [21, 22]);
  const st = await status(app);
  assert.equal(st.job?.status, 'running');
  assert.equal(st.job?.progress, 3);
});

test('another title never takes a failed track it did not ask for as its own', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  f.bz.items.set('/movies?radarrid[]=13', { data: [{ path: '/data/Movies/Other (2020)/Other.mkv', subtitles: [{ code2: 'en', path: '/data/Movies/Other (2020)/Other.en.srt', file_size: 50_000 }] }] });
  f.bz.onPatch = unreadableJob(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.equal((await status(app, '/api/subtitles/movie/13/translate')).job, null);
  // Nor after CineHarbor restarted (nothing in memory): the failed job's text names no file.
  const again = await server(f);
  assert.equal((await status(again, '/api/subtitles/movie/13/translate')).job, null);
});

test('Translate answers at once, before the engine has taken the request; meanwhile it says "starting", and a second tap starts nothing more', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  f.bz.onPatch = async (params) => {
    await gate;
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const app = await server(f);
  try {
    const first = await Promise.race([app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' }), sleep(3000).then(() => null)]);
    assert.ok(first, 'the request waited for the engine (from away it is cut at 100 seconds)');
    assert.equal(first.json().starting, true);
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'starting');
    const second = await Promise.race([app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' }), sleep(3000).then(() => null)]);
    assert.equal(second?.json().alreadyRunning, true);
  } finally {
    release();
  }
  await idle(f);
  assert.equal(f.bz.patches.length, 1);
  assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'running');
});

test('a hold that begins after Translate answered and before the engine is asked: nothing is sent; the translation waits in the line and goes on when subtitles are back', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  let release!: () => void;
  f.bz.listGate = new Promise<void>((r) => (release = r));
  const app = await server(f);
  const post = app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await sleep(50);
  f.bz.holds = ['quiet_all']; // "Stop everything" began
  release();
  await post;
  await idle(f);
  assert.equal(f.bz.patches.length, 0);
  assert.equal(record(f, 'movie:12').phase, 'queued', 'nothing is lost while subtitles are stopped');
  f.bz.holds = [];
  await tick(f);
  assert.equal(f.bz.patches.length, 1);
  assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'running');
});

test('a failure seen once is still said when the window opens after CineHarbor restarted', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = 'Translation request failed: 429 Client Error: Too Many Requests for url: https://generativelanguage.googleapis.com/v1beta/models/x:generateContent';
  await status(app, '/api/subtitles/movie/12/translate'); // the watcher or a window saw it
  const after = await server(f); // CineHarbor restarted: nothing in memory
  const st = await status(after, '/api/subtitles/movie/12/translate');
  assert.equal(st.job?.status, 'failed');
  assert.equal(st.job?.message, 'failed_reason');
  assert.match(st.job?.words ?? '', /429/);
});

// ---- The translations asked from here, as a list (Home's line)

type Row = { kind: string; id: number; title: string; page: string | null; state: string; progress?: number | null; reason?: string; codec?: string | null };
const list = async (app: Awaited<ReturnType<typeof server>>) => {
  const res = await app.inject({ method: 'GET', url: '/api/subtitles/translations' });
  assert.equal(res.statusCode, 200);
  return res.json() as Row[];
};
const film = (id: number, name: string) => ({ data: [{ title: name, path: `/data/Movies/${name} (2031)/${name}.mkv`, subtitles: [{ code2: 'en', path: `/data/Movies/${name} (2031)/${name}.en.srt`, file_size: 50_000 }] }] });

test('with no translation asked, the list is empty and the engine is not asked at all (Home asks every half minute)', async () => {
  const f = fakeBazarr();
  const app = await server(f);
  assert.deepEqual(await list(app), []);
  // Also while subtitles are stopped on purpose: an empty list, not a refusal.
  f.bz.mem.set('migrate.bazarrStopped', true);
  assert.deepEqual(await list(app), []);
  assert.deepEqual(f.bz.gets, []);
});

test('the list shows the translation with the engine first, then those waiting in the line in the order they were asked, then the ended ones newest first', async () => {
  const f = fakeBazarr();
  const names = { 41: 'Amber Coast', 42: 'Bright Harbour', 43: 'Copper Field', 45: 'Made Up Valley', 46: 'Fern Hollow' } as Record<number, string>;
  for (const [id, name] of Object.entries(names)) f.bz.items.set(`/movies?radarrid[]=${id}`, film(Number(id), name));
  const app = await server(f);
  const ask = (id: number) => app.inject({ method: 'POST', url: `/api/subtitles/movie/${id}/translate`, payload: { title: names[id], page: `/movies/${id}` } });
  await withClock(async (shift) => {
    // Two that ended earlier: one failed, then one done.
    await ask(45);
    await idle(f);
    f.bz.jobs[0].status = 'failed';
    f.bz.jobs[0].progress_message = 'Translation request failed: 500 Server Error';
    await tick(f);
    shift(60_000);
    await ask(46);
    await idle(f);
    f.bz.jobs[1].status = 'completed';
    f.bz.items.set('/movies?radarrid[]=46', { data: [{ ...film(46, names[46]).data[0], subtitles: [...film(46, names[46]).data[0].subtitles, { code2: 'he', path: '/data/Movies/Fern Hollow (2031)/Fern Hollow.he.srt', file_size: 40_000 }] }] });
    await tick(f);
    shift(2 * 60_000);
    // Three asked: 43 first goes to the engine and runs; 41 and 42, asked after it, wait in the line in their order.
    for (const id of [43, 41, 42]) {
      await ask(id);
      await idle(f);
    }
    f.bz.jobs.find((j) => j.status === 'running')!.progress_value = 40;
    const rows = await list(app);
    assert.deepEqual(rows.map((r) => [r.title, r.state]), [
      ['Copper Field', 'running'],
      ['Amber Coast', 'waiting'],
      ['Bright Harbour', 'waiting'],
      ['Fern Hollow', 'done'],
      ['Made Up Valley', 'failed'],
    ]);
    assert.equal(rows[0].progress, 40);
    assert.equal(rows[0].page, '/movies/43');
    assert.equal(rows[4].reason, 'failed_reason');
    assert.deepEqual(f.bz.patches.map((p) => p.id), [45, 46, 43]);
  });
});

test('while subtitles are stopped on purpose, the list says so in place of what it cannot know, and keeps what ended', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  const app = await server(f);
  f.bz.onPatch = unreadableJob(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  f.bz.onPatch = null;
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.mem.set('migrate.bazarrStopped', true);
  f.bz.up = false;
  const rows = await list(app);
  assert.deepEqual(rows.map((r) => [r.id, r.state, r.reason]), [
    [12, 'paused', 'subtitles_paused_copy'],
    [30, 'failed', 'source_unreadable'],
  ]);
  assert.equal(rows[1].codec, 'mov_text');
});

// ---- CineHarbor takes a text track the engine cannot read out of the video itself (inside the engine's container)

const FOLDER = '/data/Movies/Paper Lantern (2031)';
const TARGET = `${FOLDER}/Paper Lantern.en.srt`;
/** A subtitle of `n` cues, as ffmpeg writes one. */
const srt = (n: number) =>
  Array.from({ length: n }, (_, i) => {
    const t = (ms: number) => `00:${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
    return `${i + 1}\n${t(i * 3000)} --> ${t(i * 3000 + 2500)}\nA line of a made-up film, number ${i + 1}.\n`;
  }).join('\n');
type Track = { index: number; codec: string; lang: string; forced?: boolean; text: string };
/**
 * A stand-in for the subtitle engine's container: its files (the library as the engine sees it) and the commands
 * CineHarbor runs there, answered as ffprobe and ffmpeg 6.1 answered them when measured. `fail` makes one command fail.
 */
function fakeContainer(tracks: Track[], files = new Map<string, string>()) {
  const c = {
    files,
    /** Each command run: the tool's own words (`args`), and the whole line with its limit inside the container (`full`). */
    runs: [] as { args: string[]; full: string[]; limitMs: number }[],
    fail: null as null | ((args: string[]) => Error | null),
    gate: null as null | Promise<void>,
    exec: async (full: string[], limitMs: number): Promise<string> => {
      const args = full[0] === 'timeout' && full[1] === '-s' && full[2] === 'KILL' ? full.slice(4) : full;
      c.runs.push({ args, full, limitMs });
      const err = c.fail?.(args);
      const [cmd] = args;
      if (cmd === 'ffmpeg' && c.gate) await c.gate;
      if (cmd === 'ffmpeg') {
        // A cut run leaves what it wrote so far.
        const out = args[args.length - 1];
        const index = Number(args[args.indexOf('-map') + 1].split(':')[1]);
        const tr = tracks.find((t) => t.index === index);
        if (err) {
          c.files.set(out, (tr?.text ?? '').slice(0, 40));
          throw err;
        }
        if (!tr) throw new Error(`Stream map '0:${index}' matches no streams.`);
        c.files.set(out, tr.text);
        return '';
      }
      if (err) throw err;
      if (cmd === 'ffprobe') return JSON.stringify({ programs: [], streams: tracks.map((t) => ({ index: t.index, codec_name: t.codec, disposition: { forced: t.forced ? 1 : 0 }, tags: { language: t.lang } })) });
      if (cmd === 'cat') return c.files.get(args[1]) ?? '';
      if (cmd === 'rm') {
        c.files.delete(args[args.length - 1]);
        return '';
      }
      if (cmd === 'sh') {
        // The two shell steps measured: "is a file of that name there", and the rename that never writes over one.
        const [part, target] = args.slice(4);
        if (args[2].includes('mv -n')) {
          if (c.files.has(target)) throw new Error('exit 3');
          c.files.set(target, c.files.get(part)!);
          c.files.delete(part);
          return '';
        }
        return c.files.has(args[4]) ? 'there\n' : 'none\n';
      }
      throw new Error(`unexpected command ${args.join(' ')}`);
    },
  };
  return c;
}
/** The film of part 1, whose two English tracks the engine cannot read, and an engine that translates from a file. */
function unreadableFilm(tracks: Track[], files?: Map<string, string>) {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  f.bz.onPatch = (params) => {
    if (params.subtitles_id) return unreadableJob(f)();
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const box = fakeContainer(tracks, files);
  f.parts.exec = box.exec;
  f.parts.folderThere = () => true;
  return { f, box };
}
const TWO = (first = srt(40)): Track[] => [
  { index: 1, codec: 'mov_text', lang: 'eng', text: first },
  { index: 2, codec: 'mov_text', lang: 'eng', forced: true, text: srt(2) },
  { index: 3, codec: 'mov_text', lang: 'eng', text: srt(30) },
];
/**
 * How docker() (core/src/stack/docker.ts) rejects a command that exits with a code: its arguments, the code, and the
 * last lines docker wrote. The extraction's exec runs `docker exec cineharbor-bazarr <args>`.
 */
const dockerFailed = (args: string[], code: number, words: string) => new Error(`docker exec cineharbor-bazarr ${args.join(' ')} failed (${code}): ${words}`);

const ran = (box: ReturnType<typeof fakeContainer>, cmd: string) => box.runs.filter((r) => r.args[0] === cmd);
/**
 * What ran after the look at the English tracks, which comes before the first track is sent (read-only: it tells a film
 * whose every English track is a picture). Asserted to be that look.
 */
const pastLook = (box: ReturnType<typeof fakeContainer>) => {
  assert.equal(box.runs[0]?.args[0], 'ffprobe', 'the look at the tracks comes first');
  return box.runs.slice(1);
};
const partsLeft = (box: ReturnType<typeof fakeContainer>) => [...box.files.keys()].filter((k) => k !== TARGET && k.startsWith(FOLDER));

test('an English track the engine cannot read is taken out of the video by CineHarbor, and the translation starts from the new file', async () => {
  const { f, box } = unreadableFilm(TWO());
  let release!: () => void;
  box.gate = new Promise<void>((r) => (release = r));
  const scans: string[] = [];
  const app = await server(f, async (_kind, folder) => void scans.push(folder));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  // While it works the window says so (both tracks inside the video were tried first).
  for (let i = 0; i < 100 && !ran(box, 'ffmpeg').length; i++) await sleep(5);
  const during = await status(app);
  assert.equal(during.job?.status, 'starting');
  assert.equal(during.job?.message, 'extracting');
  assert.equal((f.bz.mem.get('subtitles.translations') as Record<string, { phase: string }>)['movie:30'].phase, 'extracting');
  release();
  await idle(f);
  // The look (30 s), then the first English text track that is not forced, written as SRT (5 minutes).
  assert.deepEqual(ran(box, 'ffprobe')[0].args, ['ffprobe', '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags=language:stream_disposition=forced', '-of', 'json', MP4]);
  assert.equal(ran(box, 'ffprobe')[0].limitMs, 30_000);
  const ff = ran(box, 'ffmpeg');
  assert.equal(ff.length, 1);
  assert.deepEqual(ff[0].args.slice(0, 11), ['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', MP4, '-map', '0:1', '-c:s', 'srt']);
  assert.equal(ff[0].limitMs, 300_000);
  assert.equal(box.files.get(TARGET), srt(40));
  assert.deepEqual(partsLeft(box), []);
  // The translation is started from that file as from any English file.
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal((await status(app)).job?.status, 'running');
  assert.equal((f.bz.mem.get('subtitles.translations') as Record<string, { phase: string }>)['movie:30'].phase, 'started');
  // The engine is asked to look at the title's files again, and Plex to scan the folder.
  assert.deepEqual(f.bz.otherPatches, [{ p: '/movies', params: { radarrid: 30, action: 'scan-disk' } }]);
  assert.ok(scans.includes(FOLDER));
});

test('a track that fails a moment after the engine took the request is taken out too, by the look that sees the failure', async () => {
  const { f, box } = unreadableFilm(TWO());
  f.bz.onPatch = (params) => {
    if (params.subtitles_id) return void f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 0, progress_message: '' });
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  Object.assign(f.bz.jobs[0], { job_name: UNREAD, status: 'failed' });
  await status(app); // moves on to the second track
  await idle(f);
  Object.assign(f.bz.jobs[1], { job_name: UNREAD, status: 'failed' });
  assert.equal((await status(app)).job?.status, 'starting');
  await idle(f);
  assert.equal(box.files.get(TARGET), srt(40));
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal((await status(app)).job?.status, 'running');
  // Seen again: nothing is taken out a second time.
  await status(app);
  await idle(f);
  assert.equal(ran(box, 'ffmpeg').length, 1);
});

test('a file of that name already next to the film is never written over, and is translated from (one request, with that file)', async () => {
  const { f, box } = unreadableFilm(TWO(), new Map([[TARGET, srt(40)]]));
  const scans: string[] = [];
  const app = await server(f, async (_kind, folder) => void scans.push(folder));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.equal(ran(box, 'ffmpeg').length, 0);
  assert.equal(box.files.get(TARGET), srt(40));
  assert.deepEqual(partsLeft(box), []);
  // The engine does not list it yet: it is asked to look at the files again, and the file is the first source.
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.deepEqual(f.bz.otherPatches, [{ p: '/movies', params: { radarrid: 30, action: 'scan-disk' } }]);
  assert.ok(scans.includes(FOLDER));
  assert.equal((await status(app)).job?.status, 'running');
  assert.equal(record(f).phase, 'started');
});

test('a first English track too small to be a subtitle is removed, and the next English track is taken', async () => {
  const { f, box } = unreadableFilm(TWO(srt(3)));
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.deepEqual(ran(box, 'ffmpeg').map((r) => r.args[8]), ['0:1', '0:3']);
  assert.equal(box.files.get(TARGET), srt(30));
  assert.deepEqual(partsLeft(box), []);
  assert.equal((await status(app)).job?.status, 'running');
});

test('a look or an extraction that fails or passes its limit leaves nothing behind, and the format sentence is said', async () => {
  for (const [what, fail] of [
    ['the look fails', (a: string[]) => (a[0] === 'ffprobe' ? new Error('docker exec ffprobe failed (1): No such file or directory') : null)],
    ['the look passes its limit', (a: string[]) => (a[0] === 'ffprobe' ? new Error('docker exec cineharbor-bazarr ffprobe -v timed out after 30000 ms') : null)],
    ['the extraction fails', (a: string[]) => (a[0] === 'ffmpeg' ? new Error(`docker exec cineharbor-bazarr ${a.join(' ')} failed (1): Invalid data found`) : null)],
    ['the extraction passes its limit', (a: string[]) => (a[0] === 'ffmpeg' ? new Error('docker exec cineharbor-bazarr ffmpeg -nostdin timed out after 5 minutes') : null)],
  ] as const) {
    const { f, box } = unreadableFilm(TWO());
    box.fail = fail;
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
    await idle(f);
    assert.deepEqual(partsLeft(box), [], what);
    assert.equal(box.files.has(TARGET), false, what);
    const st = await status(app);
    assert.equal(st.job?.message, 'source_unreadable', what);
    assert.equal(st.job?.codec, 'mov_text', what);
    assert.equal(f.bz.patches.length, 2, what);
    // The engine's words kept for "Details" and the report name no file of the film.
    assert.doesNotMatch(st.job?.words ?? '', /Paper Lantern/, what);
    // The window and the watcher go on looking: nothing is tried again in this start.
    await status(app);
    await idle(f);
    // The look at the tracks before the first one was sent, and the extraction's own look.
    assert.equal(ran(box, 'ffprobe').length, 2, what);
  }
});

test('nothing is run in the container while the title’s disk is away, or when that cannot be told', async () => {
  for (const there of [false, null]) {
    const { f, box } = unreadableFilm(TWO());
    f.parts.folderThere = () => there;
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
    await idle(f);
    assert.deepEqual(box.runs, [], String(there));
    assert.equal((await status(app)).job?.message, 'source_unreadable');
  }
});

test('nothing is run in the container while subtitles are stopped on purpose; once they are back the line goes on and takes the track out', async () => {
  const { f, box } = unreadableFilm(TWO());
  f.bz.onPatch = (params) => {
    // "Stop everything" begins while the second track is being tried.
    if (params.subtitles_id === 22) f.bz.holds = ['quiet_all'];
    if (params.subtitles_id) return unreadableJob(f)();
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.deepEqual(pastLook(box), []);
  await tick(f);
  assert.deepEqual(pastLook(box), [], 'ran while subtitles were stopped');
  assert.notEqual(record(f).phase, 'failed', 'a request in the line is not lost to a stop');
  f.bz.holds = [];
  await tick(f);
  assert.equal(ran(box, 'ffmpeg').length, 1);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal((await status(app)).job?.status, 'running');
});

test('two requests at once take the track out once', async () => {
  const { f, box } = unreadableFilm(TWO());
  let release!: () => void;
  box.gate = new Promise<void>((r) => (release = r));
  const app = await server(f);
  const [a, b] = await Promise.all([app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' }), app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' })]);
  for (let i = 0; i < 100 && !ran(box, 'ffmpeg').length; i++) await sleep(5);
  const c = await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  release();
  await idle(f);
  assert.deepEqual([a.json().starting, b.json().alreadyRunning, c.json().alreadyRunning], [true, true, true]);
  assert.equal(ran(box, 'ffmpeg').length, 1);
  // The look at the tracks before the first was sent, and the extraction's own: each once.
  assert.equal(ran(box, 'ffprobe').length, 2);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
});

// ---- Second pass: never two translations on one file; an engine that told nothing has told nothing; nothing stops Core

const FR = `${FOLDER}/Paper Lantern.fr.srt`;
/** The made-up MP4 with one English text track the engine cannot read, and a French subtitle file next to it. */
const mp4WithFrench = () => ({ data: [{ title: 'Paper Lantern', path: MP4, subtitles: [{ code2: 'en', path: null, embedded_track_id: 1, id: 21 }, { code2: 'fr', path: FR, file_size: 40_000 }] }] });
const withHebrew = (item: { data: { subtitles: unknown[] }[] }) => ({ data: [{ ...item.data[0], subtitles: [...item.data[0].subtitles, { code2: 'he', path: `${FOLDER}/Paper Lantern.he.srt`, file_size: 40_000 }] }] });
const record = (f: ReturnType<typeof fakeBazarr>, key = 'movie:30') => ((f.bz.mem.get('subtitles.translations') ?? {}) as Record<string, { phase: string; reason?: string; words?: string; jobId?: number | null; progress?: number | null }>)[key];
/** Lets the background work that a timer tick began run to its end (a look, a scan). */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

for (const withExtraction of [true, false]) {
  test(`a track the engine cannot read, then a French file whose job is not seen right after its request: one translation on the film, followed once seen, nothing taken out of the video, and Plex asked to scan at the end${withExtraction ? '' : ' (without the extraction)'}`, async () => {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=30', mp4WithFrench());
    f.bz.onPatch = (params) => {
      if (params.subtitles_id) return unreadableJob(f)();
      // The engine takes the French file and runs it; the job list read right after cannot be had.
      f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 5, progress_max: 100, progress_message: String(params.path) });
      f.bz.failList = true;
    };
    const box = fakeContainer([{ index: 1, codec: 'mov_text', lang: 'eng', text: srt(40) }]);
    if (withExtraction) {
      f.parts.exec = box.exec;
      f.parts.folderThere = () => true;
    }
    const scans: string[] = [];
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      const app = await server(f, async (_kind, folder) => void scans.push(folder));
      await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
      await idle(f);
      f.bz.failList = false;
      const st = await status(app);
      await idle(f);
      assert.equal(st.job?.status, 'running', 'the French translation is what runs');
      assert.equal((await status(app)).job?.status, 'running');
      await idle(f);
      assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, FR], 'one translation on the film');
      assert.deepEqual(withExtraction ? pastLook(box) : box.runs, [], 'nothing taken out of the video while a translation of the film runs');
      assert.equal(f.bz.jobs.filter((j) => j.status === 'running').length, 1);
      const rows = (await app.inject({ method: 'GET', url: '/api/subtitles/translations' })).json() as { state: string }[];
      assert.deepEqual(rows.map((r) => r.state), ['running']);
      // The French translation ends: the watcher of the start sees the Hebrew file and asks Plex to scan the folder.
      f.bz.jobs[1].status = 'completed';
      f.bz.items.set('/movies?radarrid[]=30', withHebrew(mp4WithFrench()));
      mock.timers.tick(30_000);
      await settle();
      assert.ok(scans.includes(FOLDER), 'Plex was not asked to scan the folder');
      assert.equal(record(f).phase, 'done');
    } finally {
      mock.timers.reset();
    }
  });
}

test('the request’s own job not visible while other jobs appear in the same second: none of them is taken for this film’s translation', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => {
    // A scheduled search, and another title's translation: the engine's job for this request is not listed.
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: 'Searching for missing subtitles', status: 'running', progress_value: 1, progress_max: 9, progress_message: '' });
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 7, progress_max: 100, progress_message: '/data/Movies/Other (2020)/Other.en.srt' });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  const st = await status(app, '/api/subtitles/movie/12/translate');
  assert.doesNotMatch(st.job?.message ?? '', /Searching|Other/);
  assert.notEqual(st.job?.progress, 7);
  assert.equal(record(f, 'movie:12').jobId ?? null, null);
});

test('a translation waiting in line whose job names no file is still followed after CineHarbor restarted, and a tap then starts nothing more', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  // The engine runs a search of its own; the translation waits behind it in the engine's line.
  f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: 'Searching for missing subtitles', status: 'running', progress_value: 1, progress_max: 40, progress_message: '/data/Movies/Other (2020)/Other.mkv' });
  f.bz.onPatch = (params) => {
    const busy = f.bz.jobs.some((j) => j.status === 'running');
    // A job that waits in the engine's line names no file until it runs.
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: busy ? 'pending' : 'running', progress_value: 0, progress_max: 100, progress_message: busy ? '' : String(params.path) });
  };
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'pending');
    shift(10 * 60_000);
    const after = await server(f); // CineHarbor updated itself: nothing in memory
    const st = await status(after, '/api/subtitles/movie/12/translate');
    assert.equal(st.job?.status, 'pending', 'not said to be cut');
    assert.notEqual(record(f, 'movie:12').phase, 'failed');
    const rows = (await after.inject({ method: 'GET', url: '/api/subtitles/translations' })).json() as { id: number; state: string }[];
    assert.deepEqual(rows.map((r) => [r.id, r.state]), [[12, 'waiting']]);
    // A tap from a phone: its job lives, so nothing more is sent (two jobs on one file break it).
    assert.equal((await after.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().alreadyRunning, true);
    await idle(f);
    assert.equal(f.bz.patches.length, 1);
    assert.equal((await status(after, '/api/subtitles/movie/12/translate')).job?.status, 'pending');
  });
});

test('a translation that fails on the quota after CineHarbor restarted is said with its own words, not as cut', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'running');
    shift(5 * 60_000);
    const after = await server(f);
    f.bz.jobs[0].status = 'failed';
    f.bz.jobs[0].progress_message = 'Translation request failed: 429 Client Error: Too Many Requests for url: https://generativelanguage.googleapis.com/x /data/Movies/Tarn (2026)/Tarn.en.srt';
    const st = await status(after, '/api/subtitles/movie/12/translate');
    assert.equal(st.job?.status, 'failed');
    assert.notEqual(st.job?.message, 'translation_cut');
    assert.match(st.job?.message ?? '', /429/);
    assert.equal(record(f, 'movie:12').reason, 'failed_reason');
    assert.match(record(f, 'movie:12').words ?? '', /429/);
  });
});

test('a request the engine answered but whose job it never lists is never said cut or failed while the job list cannot be read; with the list read, nothing active and no Hebrew, it is sent again after the minute given to the engine, and a tap sends nothing more', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  // The engine took the request (it answered), but no job of it is ever listed.
  f.bz.onPatch = () => {};
  await withClock(async (shift) => {
    const app = await server(f);
    f.bz.failList = true;
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal(f.bz.patches.length, 0, 'sent with the job list unread');
    f.bz.failList = false;
    await tick(f);
    assert.equal(f.bz.patches.length, 1);
    f.bz.failList = true;
    for (const at of [0, 3 * 60_000, 3 * 3_600_000]) {
      shift(at);
      const st = await status(app, '/api/subtitles/movie/12/translate');
      assert.notEqual(st.job?.status, 'failed', `${at / 60_000} minutes after the start`);
      assert.notEqual(st.job, null, 'the window would say "failed" after two minutes of nothing');
      assert.equal(st.engineSilent, true);
    }
    // Restarted meanwhile: the same.
    const after = await server(f);
    await idle(f);
    assert.notEqual((await status(after, '/api/subtitles/movie/12/translate')).job?.status, 'failed');
    assert.equal(record(f, 'movie:12').phase, 'started');
    f.bz.failList = false;
    const st = await status(after, '/api/subtitles/movie/12/translate');
    assert.notEqual(st.job?.status, 'failed');
    await idle(f);
    assert.equal(f.bz.patches.length, 2);
    assert.equal(record(f, 'movie:12').phase, 'started');
    assert.equal((await after.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().alreadyRunning, true);
    await idle(f);
  });
  assert.equal(f.bz.patches.length, 2);
});

test('with the job list unreadable right after the first request, the next look finds the failed track and tries the second one; the end is the format sentence, not "cut"', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  f.bz.onPatch = () => {
    unreadableJob(f)();
    if (f.bz.patches.length === 1) f.bz.failList = true;
  };
  const app = await server(f);
  await withClock(async (shift) => {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
    await idle(f);
    assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [21]);
    f.bz.failList = false;
    await status(app);
    await idle(f);
    assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [21, 22]);
    const st = await status(app);
    assert.equal(st.job?.status, 'failed');
    assert.equal(st.job?.message, 'source_unreadable');
    assert.equal(st.job?.codec, 'mov_text');
    shift(3 * 60_000);
    assert.equal((await status(app)).job?.message, 'source_unreadable');
  });
});

test('a translation from an English file that fails with words like "failed to extract" is a failed translation with its own words, and no other source is tried for it', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'fr', path: '/data/Movies/Tarn (2026)/Tarn.fr.srt', file_size: 40_000 }]));
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = 'Translation failed: failed to extract translated lines from Gemini response for /data/Movies/Tarn (2026)/Tarn.en.srt';
  const st = await status(app, '/api/subtitles/movie/12/translate');
  await idle(f);
  assert.equal(st.job?.status, 'failed');
  assert.notEqual(st.job?.message, 'source_unreadable');
  assert.match(st.job?.message ?? '', /translated lines/);
  assert.deepEqual(f.bz.patches.map((p) => p.path), ['/data/Movies/Tarn (2026)/Tarn.en.srt']);
  assert.equal(record(f, 'movie:12').reason, 'failed_reason');
});

test('a stranger failing with the engine’s words in the same second is never taken for a translation from a file: the request is sent again after its minute and ends as not started, never with the track’s sentence', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => void f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: UNREAD, status: 'failed', progress_value: 0, progress_max: 0, progress_message: '' });
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  const st = await status(app, '/api/subtitles/movie/12/translate');
  await idle(f);
  assert.notEqual(st.job?.message, 'source_unreadable');
  assert.notEqual(record(f, 'movie:12').reason, 'source_unreadable');
  // Nothing of the request is listed and nothing is active: after the minute given to the engine it is sent again (the
  // same thing happens each time), three times in all; never the track's sentence.
  await withClock(async (shift) => {
    for (const m of [2, 4, 6]) {
      shift(m * 60_000);
      await tick(f);
      assert.notEqual(record(f, 'movie:12').reason, 'source_unreadable');
    }
  });
  assert.equal(record(f, 'movie:12').reason, 'translation_not_started');
  assert.equal(f.bz.patches.length, 3);
});

test('a record that cannot be written in the background never stops CineHarbor: it is logged in one line, nothing is sent whose intent could not be saved, and a later status still answers', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=30', mp4Film());
  f.bz.onPatch = unreadableJob(f);
  const set = f.state.set;
  let writes = 0;
  // The request's own write goes through; every later one fails (the disk of the database is full).
  f.state.set = (k: string, v: unknown) => {
    if (k === 'subtitles.translations' && ++writes > 1) throw new Error('SQLITE_FULL: database or disk is full');
    set(k, v);
  };
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (s: string) => void lines.push(s) } } });
  await app.register(subtitleRoutes, { stack: f.stack as never, secrets: f.secrets as never, state: f.state as never, parts: f.parts } as never);
  const seen: unknown[] = [];
  const onUnhandled = (err: unknown) => void seen.push(err);
  // The test runner turns an unhandled rejection into a failure of its own; listen for it instead.
  const before = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' })).statusCode, 200);
    await idle(f);
    await sleep(50);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    for (const l of before) process.on('unhandledRejection', l as never);
  }
  assert.deepEqual(seen.map(String), [], 'an unhandled rejection stops Core');
  assert.ok(lines.some((l) => /could not be written/.test(l) && /SQLITE_FULL/.test(l)), 'the failed write is in the log');
  // Rule 1: a request whose intent could not be saved is not sent (after a restart nothing would know it was).
  assert.deepEqual(f.bz.patches, []);
  const st = await app.inject({ method: 'GET', url: '/api/subtitles/movie/30/translate' });
  assert.equal(st.statusCode, 200);
  assert.equal(st.json().job?.status, 'starting');
});

test('a hold that stops the engine while a request waits in the line behind another one: neither failed nor sent while subtitles are stopped; once they are back the one that was out is sent again and the other follows it', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/movies?radarrid[]=13', other);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  f.bz.onPatch = async (params) => {
    await gate;
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/13/translate' }); // the engine is taking its request
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' }); // waits in the line
  await sleep(20);
  // "Stop everything" begins: the engine is stopped, so every read of it fails.
  f.bz.holds = ['stop_everything'];
  f.bz.up = false;
  release();
  await idle(f);
  await tick(f);
  assert.equal(f.bz.patches.length, 1);
  assert.equal(record(f, 'movie:12').phase, 'queued');
  // Back: the engine forgot 13's job (it was stopped) before its job was seen, so 13 is sent again; 12 waits its turn.
  f.bz.holds = [];
  f.bz.up = true;
  f.bz.jobs.length = 0;
  await withClock(async (shift) => {
    shift(2 * 60_000);
    await tick(f);
    assert.notEqual(record(f, 'movie:13').phase, 'failed');
    assert.deepEqual(f.bz.patches.map((p) => p.id), [13, 13]);
    assert.equal(record(f, 'movie:12').phase, 'queued');
    f.bz.jobs[0].status = 'completed';
    f.bz.items.set('/movies?radarrid[]=13', { data: [{ ...other.data[0], subtitles: [...other.data[0].subtitles, { code2: 'he', path: '/data/Movies/Other (2020)/Other.he.srt', file_size: 40_000 }] }] });
    await tick(f);
  });
  assert.equal(record(f, 'movie:13').phase, 'done');
  assert.deepEqual(f.bz.patches.map((p) => p.id), [13, 13, 12]);
});

test('a look that began before the line moved to the next source and ends after it says the new request, and writes nothing over its record', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', twoTracks());
  f.bz.onPatch = pushJob(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(record(f, 'movie:12').jobId, 1);
  let release!: () => void;
  f.bz.listGate = new Promise<void>((r) => (release = r));
  const look = app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' }); // the window's look: its list read is slow
  await sleep(20);
  // Meanwhile the first track fails as an image, and the line sends the second one (job 2).
  f.bz.jobs[0].status = 'failed';
  f.bz.jobs[0].progress_message = IMG;
  await tick(f);
  assert.equal(record(f, 'movie:12').jobId, 2);
  const before = JSON.stringify(record(f, 'movie:12'));
  release();
  const seen = (await look).json();
  // The list it read before the move shows job 1 running and no job 2: that is no reason to say anything but the new request.
  assert.equal(seen.job?.status, 'running');
  assert.equal(JSON.stringify(record(f, 'movie:12')), before, 'the look wrote over the new request');
  assert.equal(f.bz.patches.length, 2);
});

test('the look and the extraction end at their limit inside the container: killed by timeout a little before CineHarbor stops waiting', async () => {
  const { f, box } = unreadableFilm(TWO());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  const look = ran(box, 'ffprobe')[0];
  assert.deepEqual(look.full.slice(0, 5), ['timeout', '-s', 'KILL', '25', 'ffprobe']);
  assert.equal(look.limitMs, 30_000);
  const take = ran(box, 'ffmpeg')[0];
  assert.deepEqual(take.full.slice(0, 5), ['timeout', '-s', 'KILL', '290', 'ffmpeg']);
  assert.equal(take.limitMs, 300_000);
  assert.equal(box.files.get(TARGET), srt(40));
});

test('a look or an extraction that fails passes on no part of the film’s folder or name: not to the record, the log or the report', async () => {
  const { translationsSection } = await import('../src/system/diagnostics.ts');
  const odd = '/data/Movies/Made Up’s "Odd" [Cut] (2031)';
  const video = `${odd}/Made Up's "Odd" [Cut] (2031).mp4`;
  // How GNU tools quote such a name in their own words (measured with cat and ffprobe 6.1).
  const quoted = `'/data/Movies/Made Up’s "Odd" [Cut] (2031)/Made Up'\\''s "Odd" [Cut] (2031).en.srt.cineharbor-part'`;
  for (const [what, fail] of [
    ['the look', (a: string[]) => (a[0] === 'ffprobe' ? new Error(`docker exec cineharbor-bazarr timeout -s KILL 25 ffprobe failed (1): ${video}: Invalid data found when processing input`) : null)],
    ['the extraction', (a: string[]) => (a[0] === 'ffmpeg' ? new Error(`docker exec cineharbor-bazarr timeout -s KILL 290 ffmpeg failed (1): Error opening output file ${quoted}.`) : null)],
    ['reading the result', (a: string[]) => (a[0] === 'cat' ? new Error(`docker exec cineharbor-bazarr cat failed (1): cat: ${quoted}: No such file or directory`) : null)],
    ['the limit inside the container', (a: string[]) => (a[0] === 'ffmpeg' ? new Error(`docker exec cineharbor-bazarr timeout -s KILL 290 ffmpeg failed (137): ${quoted}`) : null)],
  ] as const) {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=30', { data: [{ title: 'Odd', path: video, subtitles: [{ code2: 'en', path: null, embedded_track_id: 1, id: 21 }] }] });
    f.bz.onPatch = unreadableJob(f);
    const box = fakeContainer(TWO());
    box.fail = fail;
    f.parts.exec = box.exec;
    f.parts.folderThere = () => true;
    const lines: string[] = [];
    const app = Fastify({ logger: { level: 'info', stream: { write: (s: string) => void lines.push(s) } } });
    await app.register(subtitleRoutes, { stack: f.stack as never, secrets: f.secrets as never, state: f.state as never, parts: f.parts } as never);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
    await idle(f);
    const st = await status(app);
    assert.equal(st.job?.message, 'source_unreadable', what);
    // Every word of each log line, without the logger's own numbers: its time and a request's response time are numbers
    // whose digits can hold "2031" (0.15378300000020317) and are no part of the film's name.
    const words = (line: string) => {
      try {
        return JSON.stringify(JSON.parse(line), (_k, v) => (typeof v === 'number' ? undefined : v));
      } catch {
        return line;
      }
    };
    const said = [st.job?.words ?? '', record(f).words ?? '', ...lines.map(words), translationsSection(f.state)].join('\n');
    for (const part of ['Made Up', 'Odd', 'Cut', '2031', '/data/Movies']) assert.ok(!said.includes(part), `${what}: "${part}" passed on in ${said.split('\n').find((l) => l.includes(part))}`);
    assert.match(record(f).words ?? '', /exit code|limit/, what);
  }
});

test('a title’s folder the Mac cannot place (a disk no longer listed) is never taken as connected: "could not find out" means "do not"', async () => {
  const { folderThereOnMac, registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => [{ slug: 'fast-ssd', root: '/srv/fast-ssd/CineHarbor' }]);
  try {
    // On Linux a path outside /Volumes counts as mounted: what is said here comes from the mapping alone.
    assert.equal(folderThereOnMac('/data/Movies/Paper Lantern (2031)', '/srv/library'), true);
    assert.equal(folderThereOnMac('/disks/fast-ssd/Movies/Paper Lantern (2031)', '/srv/library'), true);
    assert.equal(folderThereOnMac('/disks/old-disk/Movies/Paper Lantern (2031)', '/srv/library'), null, 'a disk no longer in the list');
    assert.equal(folderThereOnMac('/movies/Paper Lantern (2031)', '/srv/library'), null, 'a path outside the engines’ folders');
    assert.equal(folderThereOnMac('/data/Movies/Paper Lantern (2031)', null), null, 'no library folder set');
    // A disk that is away: its path is a plain folder on the Mac's own disk.
    assert.equal(folderThereOnMac('/data/Movies/Paper Lantern (2031)', '/Volumes/Library Disk/CineHarbor'), false);
  } finally {
    registerLibraryDisks(() => []);
  }
});

// ---- Third pass: CineHarbor keeps the line itself, and the engine is given one translation at a time

/** The line's own timer, as a test makes it fire (the routes fill `tick` in), then every start it began has ended. */
const tick = async (f: ReturnType<typeof fakeBazarr>) => {
  await (f.parts as { tick?: () => Promise<void> }).tick?.();
  await idle(f);
};
/** Another title's translation the engine runs (asked in the engine's own screens, or before CineHarbor's record). */
const strangerJob = (f: ReturnType<typeof fakeBazarr>, status = 'running', message = '/data/Movies/Other (2020)/Other.en.srt') => {
  const j = { job_id: f.bz.nextId++, job_name: TR, status, progress_value: 3, progress_max: 100, progress_message: message };
  f.bz.jobs.push(j);
  return j;
};
const activeTranslations = (f: ReturnType<typeof fakeBazarr>) => f.bz.jobs.filter((j) => /translat/i.test(j.job_name) && (j.status === 'pending' || j.status === 'running'));
/** Every request sent while a translation was active in the engine (the line must never do that). */
const watchGate = (f: ReturnType<typeof fakeBazarr>) => {
  const over: string[] = [];
  const then = f.bz.onPatch;
  f.bz.onPatch = (params) => {
    // patches already holds this request: an active translation now is another one.
    if (activeTranslations(f).length) over.push(JSON.stringify(params));
    if (then) return then(params);
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path ?? '') });
  };
  return over;
};
const other = { data: [{ title: 'Other', path: '/data/Movies/Other (2020)/Other.mkv', subtitles: [{ code2: 'en', path: '/data/Movies/Other (2020)/Other.en.srt', file_size: 50_000 }] }] };

test('a request while another title’s translation is active in the engine waits in CineHarbor’s line: nothing is sent until the engine is free, then it is sent once', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  // Waiting in the engine's own line and naming no file yet: nobody can tell whose it is.
  const stranger = strangerJob(f, 'pending', '');
  const app = await server(f);
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().ok, true);
  await idle(f);
  await tick(f);
  assert.equal(f.bz.patches.length, 0, 'sent while another translation was active in the engine');
  assert.equal(record(f, 'movie:12').phase, 'queued');
  assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'queued');
  stranger.status = 'completed';
  await status(app, '/api/subtitles/movie/12/translate');
  await tick(f);
  assert.equal(f.bz.patches.length, 1);
  assert.equal(record(f, 'movie:12').phase, 'started');
  await tick(f);
  assert.equal(f.bz.patches.length, 1, 'sent twice');
});

test('two titles asked at the same moment: the engine is given one, the other waits its turn and is sent when the first has ended', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=41', film(41, 'Amber Coast'));
  f.bz.items.set('/movies?radarrid[]=42', film(42, 'Bright Harbour'));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  f.bz.onPatch = async (params) => {
    await gate;
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const app = await server(f);
  await Promise.all([41, 42].map((id) => app.inject({ method: 'POST', url: `/api/subtitles/movie/${id}/translate` })));
  for (let i = 0; i < 100 && !f.bz.patches.length; i++) await sleep(5);
  // Every way the line is woken while the first request is out: the timer, the windows of both titles.
  const extra = [tick(f), status(app, '/api/subtitles/movie/41/translate'), status(app, '/api/subtitles/movie/42/translate'), tick(f)];
  await sleep(30);
  assert.equal(f.bz.patches.length, 1, 'two requests went to the engine at once');
  release();
  await Promise.all(extra);
  await tick(f);
  assert.equal(f.bz.patches.length, 1, 'the second was sent while the first ran');
  const first = f.bz.patches[0].id as number;
  const second = first === 41 ? 42 : 41;
  assert.equal(record(f, `movie:${second}`).phase, 'queued');
  f.bz.jobs[0].status = 'completed';
  f.bz.items.set(`/movies?radarrid[]=${first}`, { data: [{ ...film(first, '').data[0], subtitles: [{ code2: 'he', path: '/x.he.srt', file_size: 40_000 }] }] });
  await tick(f);
  assert.deepEqual(f.bz.patches.map((p) => p.id), [first, second]);
  assert.equal(record(f, `movie:${first}`).phase, 'done');
});

test('a tap for a title whose translation is in the line starts nothing and says it runs already, also straight after CineHarbor restarted with no look before it', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/movies?radarrid[]=13', other);
  const stranger = strangerJob(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(record(f, 'movie:12').phase, 'queued');
  // Waiting in the line: a second tap (another phone) sends nothing.
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().alreadyRunning, true);
  await idle(f);
  assert.equal(f.bz.patches.length, 0);
  stranger.status = 'completed';
  await tick(f);
  assert.equal(f.bz.patches.length, 1);
  // Its job now waits in the engine behind a search, naming no file: CineHarbor restarts, and a window left open
  // across the restart taps at once, before anything looked.
  f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: 'Searching for missing subtitles', status: 'running', progress_value: 1, progress_max: 9, progress_message: '' });
  const mine = f.bz.jobs.find((j) => j.progress_message?.includes('Tarn'))!;
  Object.assign(mine, { status: 'pending', progress_message: '' });
  const after = await server(f);
  const tap = (await after.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json();
  await idle(f);
  assert.equal(tap.alreadyRunning, true);
  assert.equal(f.bz.patches.length, 1, 'a second translation of the film was sent');
});

test('a request the engine refused or that was cut is sent again a minute after its error, at most three times in all; then it ends with a failure of its own, with the last error’s words', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => {
    throw new Error('fetch failed');
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 1);
  assert.notEqual(record(f, 'movie:12').phase, 'failed', 'a request that may never have left is no failure yet');
  await tick(f);
  assert.equal(f.bz.patches.length, 1, 'sent again at once after its error');
  await withClock(async (shift) => {
    for (let i = 1; i <= 4; i++) {
      shift(i * 61_000);
      await tick(f);
    }
  });
  assert.equal(f.bz.patches.length, 3, 'asked a fourth time, or not again');
  assert.equal(record(f, 'movie:12').phase, 'failed');
  assert.equal(record(f, 'movie:12').reason, 'translation_not_started');
  assert.match(record(f, 'movie:12').words ?? '', /fetch failed/);
  const st = await status(app, '/api/subtitles/movie/12/translate');
  assert.equal(st.job?.message, 'translation_not_started');
  assert.match(st.job?.words ?? '', /fetch failed/);
});

test('the English track is not taken out of the video while a translation is active in the engine; it is, once the engine is free', async () => {
  const { f, box } = unreadableFilm(TWO());
  f.bz.onPatch = (params) => {
    if (params.subtitles_id === 21) return unreadableJob(f)();
    if (params.subtitles_id === 22) {
      unreadableJob(f)();
      // Another title's translation begins in the engine's own screens in the same second.
      f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 1, progress_max: 100, progress_message: '/data/Movies/Other (2020)/Other.en.srt' });
      return;
    }
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path) });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  await status(app);
  await tick(f);
  assert.deepEqual(pastLook(box), [], 'ran in the container while a translation was active');
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22]);
  assert.notEqual((await status(app)).job?.status, 'failed');
  f.bz.jobs.find((j) => j.progress_message?.includes('Other'))!.status = 'completed';
  await tick(f);
  assert.equal(ran(box, 'ffmpeg').length, 1);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
});

test('a line woken while the engine client throws at once stops nothing, and goes on when it answers again', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const bz = f.stack.bazarr;
  let calls = 0;
  (f.stack as { bazarr: unknown }).bazarr = () => {
    // The request reads the item; everything after it, in the background, meets a client that throws at once.
    if (++calls > 1) throw new Error('no client');
    return bz();
  };
  const app = await server(f);
  const seen: unknown[] = [];
  const onUnhandled = (err: unknown) => void seen.push(err);
  const before = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).statusCode, 200);
    await idle(f);
    await tick(f);
    await sleep(50);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    for (const l of before) process.on('unhandledRejection', l as never);
  }
  assert.deepEqual(seen.map(String), [], 'an unhandled rejection stops Core');
  assert.equal(record(f, 'movie:12').phase, 'queued');
  (f.stack as { bazarr: unknown }).bazarr = bz;
  await tick(f);
  assert.equal(f.bz.patches.length, 1);
});

test('a translation that waited in the line for more than twelve hours ends with a failure of its own; time while subtitles are stopped on purpose does not count', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  strangerJob(f); // a translation that never ends holds the engine
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    shift(6 * 3_600_000);
    await tick(f);
    // A library copy stops subtitles for a day: the line waits, and the engine is not asked.
    f.bz.mem.set('migrate.bazarrStopped', true);
    const gets = f.bz.gets.length;
    for (const h of [7, 20, 30]) {
      shift(h * 3_600_000);
      await tick(f);
    }
    assert.equal(f.bz.gets.length, gets, 'the engine was asked while subtitles were stopped');
    assert.equal(record(f, 'movie:12').phase, 'queued');
    f.bz.mem.set('migrate.bazarrStopped', null);
    shift(31 * 3_600_000);
    await tick(f);
    assert.equal(record(f, 'movie:12').phase, 'queued', 'the time of the copy was counted');
    shift(42.5 * 3_600_000);
    await tick(f);
    assert.equal(record(f, 'movie:12').phase, 'failed');
    assert.equal(record(f, 'movie:12').reason, 'queued_too_long');
  });
  assert.equal(f.bz.patches.length, 0);
});

test('while subtitles are stopped on purpose the line waits and the engine is not asked; when they are back it goes on by itself', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const stranger = strangerJob(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  f.bz.holds = ['stop_everything'];
  f.bz.up = false;
  stranger.status = 'completed';
  const gets = f.bz.gets.length;
  await tick(f);
  await tick(f);
  assert.equal(f.bz.gets.length, gets);
  assert.equal(record(f, 'movie:12').phase, 'queued');
  const rows = (await app.inject({ method: 'GET', url: '/api/subtitles/translations' })).json() as { state: string; reason: string }[];
  assert.deepEqual(rows.map((r) => [r.state, r.reason]), [['paused', 'subtitles_paused_held']]);
  f.bz.holds = [];
  f.bz.up = true;
  await tick(f);
  assert.equal(f.bz.patches.length, 1);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('while it waits in the line the window is told so, with its place when more than one is ahead', async () => {
  const f = fakeBazarr();
  for (const [id, name] of [[41, 'Amber Coast'], [42, 'Bright Harbour'], [43, 'Copper Field']] as const) f.bz.items.set(`/movies?radarrid[]=${id}`, film(id, name));
  strangerJob(f);
  const app = await server(f);
  for (const id of [41, 42, 43]) await app.inject({ method: 'POST', url: `/api/subtitles/movie/${id}/translate` });
  await idle(f);
  const first = (await status(app, '/api/subtitles/movie/41/translate')).job;
  assert.equal(first?.status, 'queued');
  assert.equal(first?.place, 1);
  assert.equal((await status(app, '/api/subtitles/movie/43/translate')).job?.place, 3);
  // The engine silent: the record is said, with the line that says the engine does not answer.
  f.bz.failList = true;
  const silent = await status(app, '/api/subtitles/movie/42/translate');
  assert.equal(silent.job?.status, 'queued');
  assert.equal(silent.engineSilent, true);
  assert.equal(f.bz.patches.length, 0);
});

test('a request the engine answered whose job it does not show, while the job list is read, says "not shown yet", never "not answering"; with the engine free and no Hebrew it is sent again after its minute, never said cut', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => {
    // The engine answered, then shows another title's translation and nothing of this one.
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 7, progress_max: 100, progress_message: '/data/Movies/Other (2020)/Other.en.srt' });
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  const st = await status(app, '/api/subtitles/movie/12/translate');
  assert.equal(st.engineSilent, undefined, 'said "not answering" while the engine answers');
  assert.equal(st.notShown, true);
  assert.notEqual(st.job?.status, 'failed');
  assert.notEqual(st.job?.progress, 7);
  // The other translation ends; the list read holds nothing of this one, nothing is active, no Hebrew: after the
  // minute given to the engine to show it, it never started: it is sent again.
  f.bz.jobs[0].status = 'completed';
  await withClock(async (shift) => {
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).notShown, true);
    shift(2 * 60_000);
    await status(app, '/api/subtitles/movie/12/translate');
    await tick(f);
  });
  assert.notEqual(record(f, 'movie:12').phase, 'failed');
  assert.equal(f.bz.patches.length, 2);
});

// After a restart: nothing but the stored record and the engine. Each phase a restart can find, with the engine
// answering, and with the engine silent for five minutes first.
type Phase = 'queued' | 'extracting' | 'sending, the request arrived' | 'sending, the request lost' | 'started with its number' | 'started without its number';
const phases: Phase[] = ['queued', 'extracting', 'sending, the request arrived', 'sending, the request lost', 'started with its number', 'started without its number'];
for (const silent of [false, true]) {
  for (const phase of phases) {
    test(`after a restart a record found ${phase} goes on${silent ? ', also after the engine was silent for five minutes' : ''}: never a second request while a translation is active, never a failure said while the job list is unread`, async () => {
      const { f, box } = unreadableFilm(TWO());
      f.bz.items.set('/movies?radarrid[]=12', movie());
      const never = new Promise<void>(() => {});
      let stranger: Job | null = null;
      await withClock(async (shift) => {
        const app = await server(f);
        if (phase === 'queued') stranger = strangerJob(f);
        if (phase === 'sending, the request arrived') f.bz.onPatch = () => (f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 100, progress_message: '' }), never);
        if (phase === 'sending, the request lost') f.bz.onPatch = () => never;
        if (phase === 'started without its number')
          f.bz.onPatch = () => {
            f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'running', progress_value: 5, progress_max: 100, progress_message: '' });
            f.bz.failList = true;
          };
        if (phase === 'extracting') box.gate = never;
        const id = phase === 'extracting' ? 30 : 12;
        const url = `/api/subtitles/movie/${id}/translate`;
        await app.inject({ method: 'POST', url });
        if (phase.startsWith('sending') || phase === 'extracting') {
          for (let i = 0; i < 200 && record(f, `movie:${id}`).phase !== (phase === 'extracting' ? 'extracting' : 'sending'); i++) await sleep(5);
        } else await idle(f);
        f.bz.failList = false;
        const at = record(f, `movie:${id}`).phase;
        assert.equal(at, { queued: 'queued', extracting: 'extracting', started: 'started', sending: 'sending' }[phase.split(/[ ,]/)[0]], 'the world before the restart');
        const before = f.bz.patches.length;
        f.bz.onPatch = null;
        box.gate = null;
        const over = watchGate(f);
        // CineHarbor restarts (a self-update): nothing in memory, the engine goes on.
        if (silent) f.bz.up = false;
        shift(60_000);
        const after = await server(f);
        await idle(f);
        if (silent) {
          for (const m of [1, 3, 5]) {
            shift(m * 60_000);
            const st = await status(after, url);
            assert.notEqual(st.job?.status, 'failed', `said failed ${m} minutes into the silence`);
            assert.notEqual(record(f, `movie:${id}`).phase, 'failed');
            await tick(f);
          }
          assert.equal(f.bz.patches.length, before, 'sent while the engine was silent');
          f.bz.up = true;
          shift(6 * 60_000);
        } else {
          // A request that was out when CineHarbor restarted is sent again only a minute after the restart (Y1).
          shift(2 * 60_000 + 1_000);
        }
        for (let i = 0; i < 3; i++) {
          await status(after, url);
          await tick(f);
        }
        if (stranger) {
          assert.equal(f.bz.patches.length, before);
          stranger.status = 'completed';
          await tick(f);
        }
        assert.deepEqual(over, [], 'a request was sent while a translation was active');
        const mine = activeTranslations(f).filter((j) => !j.progress_message?.includes('Other'));
        assert.ok(mine.length <= 1, `two translations of the film: ${JSON.stringify(mine)}`);
        const sent = f.bz.patches.length - before;
        if (phase === 'sending, the request arrived' || phase.startsWith('started')) assert.equal(sent, 0, 'its job lives: nothing more is sent');
        else assert.ok(sent >= 1, 'it never went on');
        assert.notEqual(record(f, `movie:${id}`).phase, 'failed', JSON.stringify(record(f, `movie:${id}`)));
      });
    });
  }
}

// ---- Fourth pass: what the line promises, it keeps (a request the engine lost goes back into the line by itself, a
// request is sent again only a minute after it may have left, the line's timer runs while anything has not ended)

/** The engine client with a hook on the item read of one title (a slow item read during which the world moves). */
const onItemRead = (f: ReturnType<typeof fakeBazarr>, path: string, hook: () => void) => {
  const client = f.stack.bazarr();
  const get = client.get;
  (client as { get: unknown }).get = async (p: string) => {
    if (p === path) hook();
    return get(p);
  };
  (f.stack as { bazarr: unknown }).bazarr = () => client;
};
const sentFor = (f: ReturnType<typeof fakeBazarr>, id: number) => f.bz.patches.filter((p) => p.id === id).length;
/** The engine lost every job (stopped, or restarted): its list starts empty. */
const engineLost = (f: ReturnType<typeof fakeBazarr>) => void (f.bz.jobs.length = 0);

test('a request whose answer did not come (Core’s limit) while the engine lists its job a moment later is never sent twice: one request, and the job is followed', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  let n = 0;
  let late: ReturnType<typeof setTimeout> | undefined;
  f.bz.onPatch = () => {
    if (++n === 1) {
      // The engine is slow to take the request in: it lists the job only after Core stopped waiting for its answer.
      late = setTimeout(() => f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 100, progress_message: '' }), 300);
      throw new Error('The operation was aborted due to timeout');
    }
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 100, progress_message: '' });
  };
  const app = await server(f);
  try {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    await tick(f);
    await sleep(400);
    await tick(f);
    await tick(f);
  } finally {
    clearTimeout(late);
  }
  assert.equal(f.bz.patches.length, 1, 'sent again while the engine was still taking the first request in');
  assert.equal(activeTranslations(f).length, 1);
  assert.equal(record(f, 'movie:12').phase, 'started');
  assert.equal(record(f, 'movie:12').jobId, 1);
});

test('a request that failed on its way and is listed nowhere is sent again only a minute after the error, not a minute after it was sent', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  await withClock(async (shift) => {
    // The request hangs nine minutes, then its connection is cut.
    f.bz.onPatch = () => {
      shift(9 * 60_000);
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    f.bz.onPatch = null;
    assert.equal(record(f, 'movie:12').phase, 'sending');
    for (const at of [9 * 60_000 + 1_000, 9 * 60_000 + 30_000, 9 * 60_000 + 55_000]) {
      shift(at);
      await tick(f);
      await status(app, '/api/subtitles/movie/12/translate');
      assert.equal(f.bz.patches.length, 1, `sent again ${(at - 9 * 60_000) / 1000} s after the error`);
    }
    shift(9 * 60_000 + 61_000);
    await tick(f);
    assert.equal(f.bz.patches.length, 2);
    assert.equal(record(f, 'movie:12').phase, 'started');
  });
});

test('a request that was out when CineHarbor restarted, whose job the engine lists only a few seconds after the restarted Core first read the list, is not sent again', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => new Promise<void>(() => {});
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    for (let i = 0; i < 200 && record(f, 'movie:12').phase !== 'sending'; i++) await sleep(5);
    void app;
    f.bz.onPatch = null;
    const after = await server(f);
    await idle(f);
    shift(5_000);
    // The engine shows the request it took before the restart only now.
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 100, progress_message: '' });
    await status(after, '/api/subtitles/movie/12/translate');
    await tick(f);
    assert.equal(f.bz.patches.length, 1, 'a second request while the first was still taken in by the engine');
  });
});

for (const [why, stop, back] of [
  ['Stop everything', (f: ReturnType<typeof fakeBazarr>) => void (f.bz.holds = ['stop_everything']), (f: ReturnType<typeof fakeBazarr>) => void (f.bz.holds = [])],
  ['a library copy', (f: ReturnType<typeof fakeBazarr>) => void f.bz.mem.set('migrate.bazarrStopped', true), (f: ReturnType<typeof fakeBazarr>) => void f.bz.mem.set('migrate.bazarrStopped', null)],
] as const) {
  test(`a translation running in the engine when subtitles are stopped on purpose (${why}) is never cut: it waits, and afterwards goes back into the line by itself and is sent once more`, async () => {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=12', movie());
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal(record(f, 'movie:12').phase, 'started');
    assert.equal(record(f, 'movie:12').jobId, 1);
    stop(f);
    f.bz.up = false;
    const code = why === 'a library copy' ? 'subtitles_paused_copy' : 'subtitles_paused_held';
    const st = await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' });
    assert.equal(st.statusCode, 503);
    assert.equal(st.json().error, code);
    assert.deepEqual((await list(app)).map((r) => [r.state, r.reason]), [['paused', code]]);
    await tick(f);
    // Back: the engine starts again with an empty list (its job died with the stop).
    back(f);
    f.bz.up = true;
    engineLost(f);
    await withClock(async (shift) => {
      for (const at of [0, 10_000, 25_000, 40_000, 90_000]) {
        shift(at);
        await status(app, '/api/subtitles/movie/12/translate');
        await tick(f);
        assert.notEqual(record(f, 'movie:12').phase, 'failed', `${at / 1000} s after the stop: ${JSON.stringify(record(f, 'movie:12'))}`);
      }
    });
    assert.equal(f.bz.patches.length, 2, 'not sent once more');
    assert.equal(record(f, 'movie:12').phase, 'started');
    assert.equal(activeTranslations(f).length, 1);
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'running');
  });
}

test('a job missing from one read of the list and back in the next is followed on, and nothing is sent', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  const job = f.bz.jobs[0];
  await withClock(async (shift) => {
    engineLost(f);
    await tick(f);
    // A look meanwhile says what the record saw last: no failure, no "not shown yet".
    const st = await status(app, '/api/subtitles/movie/12/translate');
    assert.equal(st.job?.status, 'running');
    assert.equal(st.notShown, undefined);
    assert.equal(st.engineSilent, undefined);
    f.bz.jobs.push(job);
    job.progress_value = 30;
    shift(30_000);
    await tick(f);
    shift(60_000);
    await tick(f);
  });
  assert.equal(f.bz.patches.length, 1);
  assert.equal(record(f, 'movie:12').phase, 'started');
  assert.equal(record(f, 'movie:12').progress, 30);
  assert.equal((record(f, 'movie:12') as { goneAt?: number }).goneAt, undefined);
});

test('a translation the engine loses three times ends as cut, with exactly three requests sent for it in all', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await withClock(async (shift) => {
    let at = 0;
    for (let loss = 1; loss <= 3; loss++) {
      engineLost(f);
      for (let i = 0; i < 4; i++) {
        at += 15_000;
        shift(at);
        await tick(f);
      }
      assert.equal(sentFor(f, 12), Math.min(loss + 1, 3), `after loss ${loss}`);
    }
  });
  assert.equal(record(f, 'movie:12').phase, 'failed');
  assert.equal(record(f, 'movie:12').reason, 'translation_cut');
  assert.equal(f.bz.patches.length, 3);
});

test('a request the engine answered but never listed is sent again a minute after its answer, three times in all, then ends as not started (never as cut)', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  // The engine answers, and never lists a job of it.
  f.bz.onPatch = () => {};
  const app = await server(f);
  await withClock(async (shift) => {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal(record(f, 'movie:12').phase, 'started');
    let at = 0;
    for (const want of [1, 2, 3]) {
      at += 30_000;
      shift(at);
      await tick(f);
      assert.equal(f.bz.patches.length, want, `sent again before its minute (${at / 1000} s)`);
      assert.notEqual(record(f, 'movie:12').phase, 'failed');
      at += 35_000;
      shift(at);
      await tick(f);
    }
  });
  assert.equal(f.bz.patches.length, 3);
  assert.equal(record(f, 'movie:12').phase, 'failed');
  assert.equal(record(f, 'movie:12').reason, 'translation_not_started');
});

test('after the restart of the subtitle engine a running translation goes back into the line and is sent again once; a tap right after starts nothing more', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  let restarts = 0;
  // The engine restarted (a test never runs docker): every job it had is gone.
  (f.parts as { restartEngine?: () => Promise<void> }).restartEngine = async () => {
    restarts++;
    engineLost(f);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await withClock(async (shift) => {
    const res = await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' });
    assert.equal(res.statusCode, 200);
    assert.equal(restarts, 1);
    await idle(f);
    assert.notEqual(record(f, 'movie:12').phase, 'failed', 'ended by the restart');
    // The window asks again by itself right after the restart: it follows the record.
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().alreadyRunning, true);
    for (const at of [15_000, 30_000, 45_000]) {
      shift(at);
      await tick(f);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' })).json().alreadyRunning, true);
    await idle(f);
  });
  assert.equal(f.bz.patches.length, 2);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('the line’s own timer turns every 15 s while a translation has not ended, also one the engine runs already, and stops when none is left', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal(record(f, 'movie:12').phase, 'started');
    let gets = f.bz.gets.length;
    mock.timers.tick(15_000);
    await settle();
    await idle(f);
    assert.ok(f.bz.gets.length > gets, 'nothing turned for a translation the engine runs');
    // It ends with nobody looking: the line writes it.
    f.bz.jobs[0].status = 'completed';
    f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }]));
    mock.timers.tick(15_000);
    await settle();
    await idle(f);
    assert.equal(record(f, 'movie:12').phase, 'done');
    gets = f.bz.gets.length;
    for (let i = 0; i < 4; i++) {
      mock.timers.tick(15_000);
      await settle();
    }
    assert.equal(f.bz.gets.length, gets, 'the timer turned for a line with nothing in it');
  } finally {
    mock.timers.reset();
  }
});

test('an extraction cut by a library copy that begins during it goes back into the line, not to the format sentence; once the copy ends the track is taken out again and translated', async () => {
  const { f, box } = unreadableFilm(TWO());
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const exec = box.exec;
  let cut = true;
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffmpeg') && cut) {
      await gate;
      throw new Error('Error response from daemon: container cineharbor-bazarr is not running');
    }
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  for (let i = 0; i < 200 && record(f).phase !== 'extracting'; i++) await sleep(5);
  assert.equal(record(f).phase, 'extracting');
  f.bz.mem.set('migrate.bazarrStopped', true);
  f.bz.up = false;
  release();
  await idle(f);
  assert.equal(record(f).phase, 'queued', JSON.stringify(record(f)));
  assert.deepEqual((await list(app)).map((r) => r.state), ['paused']);
  cut = false;
  f.bz.mem.set('migrate.bazarrStopped', null);
  f.bz.up = true;
  await tick(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal(record(f).phase, 'started');
});

test('the line asks Plex to scan the title’s folder once when it writes "done", also for a translation that ended while CineHarbor restarted; none while the record could not be written; the file is handed over as whole, so its marks come before Plex shows it', async () => {
  for (const how of ['plain', 'restart', 'write fails'] as const) {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=12', movie());
    const scans: string[] = [];
    const scan = async (_kind: 'movie' | 'tv', folder: string, writerDone?: boolean) => void scans.push(`${folder}${writerDone ? ' (whole)' : ''}`);
    let app = await server(f, scan);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    if (how === 'restart') app = await server(f, scan);
    if (how === 'write fails') {
      const set = f.state.set;
      f.state.set = (k: string, v: unknown) => {
        if (k === 'subtitles.translations') throw new Error('SQLITE_FULL: database or disk is full');
        set(k, v);
      };
    }
    f.bz.jobs[0].status = 'completed';
    f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }]));
    await tick(f);
    await status(app, '/api/subtitles/movie/12/translate');
    await tick(f);
    await settle();
    assert.deepEqual(scans, how === 'write fails' ? [] : ['/data/Movies/Tarn (2026) (whole)'], how);
    if (how !== 'write fails') assert.equal(record(f, 'movie:12').phase, 'done', how);
  }
});

test('while subtitles are stopped on purpose nothing of the translations asks the engine anything, for two minutes, with a waiting, a sending and a running record', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/movies?radarrid[]=13', other);
  f.bz.items.set('/movies?radarrid[]=14', film(14, 'Fern Hollow'));
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const app = await server(f, async () => {});
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal(record(f, 'movie:12').phase, 'started');
    // Two more as a restart may find them next to it: one being sent, one waiting.
    const rec = f.bz.mem.get('subtitles.translations') as Record<string, unknown>;
    const now = Date.now();
    rec['movie:13'] = { kind: 'movie', id: 13, title: 'Other', page: null, askedAt: now, phase: 'sending', phaseAt: now, src: 'track:1', sentAt: now, sends: 1, jobsBefore: [] };
    rec['movie:14'] = { kind: 'movie', id: 14, title: 'Fern Hollow', page: null, askedAt: now + 1, phase: 'queued', phaseAt: now };
    f.bz.mem.set('subtitles.translations', { ...rec });
    f.bz.mem.set('migrate.bazarrStopped', true);
    f.bz.up = false;
    const gets = f.bz.gets.length;
    for (let i = 0; i < 8; i++) {
      mock.timers.tick(15_000);
      await settle();
      await idle(f);
    }
    await list(app);
    assert.deepEqual(f.bz.gets.slice(gets), [], 'the engine was asked while subtitles were stopped');
  } finally {
    mock.timers.reset();
  }
});

test('a job the engine calls ended with no Hebrew file listed yet is given a minute: a file listed meanwhile is done; none after the minute ends with the engine’s words', async () => {
  for (const comes of [true, false]) {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=12', movie());
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    f.bz.jobs[0].status = 'completed';
    await withClock(async (shift) => {
      await tick(f);
      assert.notEqual(record(f, 'movie:12').phase, 'failed', 'failed the moment its job ended');
      // A look meanwhile shows the engine's job as it is: ended.
      assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.status, 'completed');
      shift(30_000);
      if (comes) f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }]));
      await tick(f);
      shift(70_000);
      await tick(f);
    });
    assert.equal(record(f, 'movie:12').phase, comes ? 'done' : 'failed', String(comes));
    if (!comes) assert.equal(record(f, 'movie:12').words, 'the subtitle engine ended the translation, but lists no Hebrew subtitle');
  }
});

test('a title waiting behind another title whose request is out says it waits in the line, with its place, on the status and on the list', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/movies?radarrid[]=13', other);
  // The engine is slow to answer the first request: it is out, and nothing of it is listed yet.
  f.bz.onPatch = () => new Promise<void>(() => {});
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/13/translate' });
  for (let i = 0; i < 200 && record(f, 'movie:13').phase !== 'sending'; i++) await sleep(5);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  const st = await status(app, '/api/subtitles/movie/12/translate');
  assert.equal(st.job?.status, 'queued');
  assert.equal(st.job?.place, 1);
  assert.deepEqual((await list(app)).map((r) => [r.id, r.state]), [[13, 'starting'], [12, 'waiting']]);
  assert.equal(f.bz.patches.length, 1);
});

test('"not shown yet" is said only for a request whose job was never seen, with the list and the title read; the title unread says what the record saw, as "not answering"', async () => {
  // Its job was seen, then is missing from one read: what the record saw last, no flag.
  {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=12', movie());
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    engineLost(f);
    const st = await status(app, '/api/subtitles/movie/12/translate');
    assert.equal(st.notShown, undefined);
    assert.equal(st.job?.status, 'running');
  }
  // Never seen, and the title's read fails: not "not shown yet" (nothing was asked of the title).
  {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=12', movie());
    f.bz.onPatch = () => {};
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    assert.equal(record(f, 'movie:12').phase, 'started');
    f.bz.items.delete('/movies?radarrid[]=12');
    const st = await status(app, '/api/subtitles/movie/12/translate');
    assert.equal(st.notShown, undefined);
    assert.equal(st.engineSilent, true);
    assert.notEqual(st.job?.status, 'failed');
  }
});

test('a tap while subtitles are stopped, for a title already in the line, answers "already running" before the engine is asked; a title not in the line is told the stop', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  strangerJob(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(record(f, 'movie:12').phase, 'queued');
  f.bz.mem.set('migrate.bazarrStopped', true);
  f.bz.up = false;
  const gets = f.bz.gets.length;
  const tap = await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  assert.equal(tap.statusCode, 200);
  assert.deepEqual(tap.json(), { ok: true, alreadyRunning: true, phase: 'queued' });
  assert.equal(f.bz.gets.length, gets, 'the engine was asked');
  const other13 = await app.inject({ method: 'POST', url: '/api/subtitles/movie/13/translate' });
  assert.equal(other13.statusCode, 503);
  assert.equal(other13.json().error, 'subtitles_paused_copy');
  assert.equal(f.bz.gets.length, gets);
});

test('a title waiting behind a translation that has not moved for ten minutes, whoever’s it is, is told so (stuck), so the engine can be restarted', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  strangerJob(f);
  const app = await server(f);
  await withClock(async (shift) => {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    const first = await status(app, '/api/subtitles/movie/12/translate');
    assert.equal(first.job?.status, 'queued');
    assert.equal(first.job?.stuck, false);
    shift(11 * 60_000);
    const later = await status(app, '/api/subtitles/movie/12/translate');
    assert.equal(later.job?.status, 'queued');
    assert.equal(later.job?.stuck, true);
  });
});

test('a stranger’s translation that begins while the line reads the title at its turn holds the request: the sender’s own gate', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  let once = false;
  const app = await server(f);
  onItemRead(f, '/movies?radarrid[]=12', () => {
    if (!once && f.bz.gets.filter((g) => g === '/system/jobs').length >= 1) {
      once = true;
      strangerJob(f, 'running');
    }
  });
  const over = watchGate(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.ok(once);
  assert.deepEqual(over, [], 'sent while a stranger’s translation was active');
  assert.equal(f.bz.patches.length, 0);
});

test('a job list that cannot be read at the sender’s own read sends nothing, also when the line read it a moment before', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  onItemRead(f, '/movies?radarrid[]=12', () => {
    if (f.bz.gets.filter((g) => g === '/system/jobs').length >= 1) f.bz.failList = true;
  });
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 0, 'sent on a list that could not be read');
  assert.equal(record(f, 'movie:12').phase, 'queued');
});

test('a hold that begins between the line’s read of the job list and the sender’s own read sends nothing', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  const client = f.stack.bazarr();
  const get = client.get;
  let reads = 0;
  (client as { get: unknown }).get = async (p: string) => {
    if (p === '/system/jobs' && ++reads === 2) f.bz.holds = ['stop_everything'];
    return get(p);
  };
  (f.stack as { bazarr: unknown }).bazarr = () => client;
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(reads, 2);
  assert.equal(f.bz.patches.length, 0, 'sent while subtitles were stopped on purpose');
  assert.equal(record(f, 'movie:12').phase, 'queued');
});

test('a stranger’s translation that begins while the line reads the title at the extraction’s turn: nothing is run in the container', async () => {
  const { f, box } = unreadableFilm(TWO());
  const app = await server(f);
  let once = false;
  onItemRead(f, '/movies?radarrid[]=30', () => {
    const r = record(f) as { tried?: string[]; phase: string } | undefined;
    if (!once && r && r.phase === 'queued' && (r.tried ?? []).length === 2) {
      once = true;
      strangerJob(f, 'running');
    }
  });
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  await status(app);
  await idle(f);
  assert.ok(once, 'the moment was reached');
  assert.deepEqual(pastLook(box), [], 'ran in the container while a translation was active');
});

// ---- Fifth pass: the closing list (a restart of CineHarbor counts as the last moment a request was out; an extraction the
// container did not run goes back into the line; a job the engine called ended is never "lost"; the owner's own restart
// starts the request afresh)

test('a request out five minutes when CineHarbor restarts, whose job the engine lists five seconds after the restarted Core’s first turn, is sent once in all and followed', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => new Promise<void>(() => {});
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    for (let i = 0; i < 200 && record(f, 'movie:12').phase !== 'sending'; i++) await sleep(5);
    void app;
    // Five minutes later CineHarbor restarts (a self-update) while the request is still out.
    shift(5 * 60_000);
    f.bz.onPatch = null;
    const after = await server(f);
    await idle(f);
    assert.equal(f.bz.patches.length, 1, 'sent again at the restarted Core’s first turn');
    shift(5 * 60_000 + 5_000);
    // The engine shows the request it took before the restart only now.
    f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 100, progress_message: '' });
    await status(after, '/api/subtitles/movie/12/translate');
    await tick(f);
  });
  assert.equal(f.bz.patches.length, 1);
  assert.equal(activeTranslations(f).length, 1);
  assert.equal(record(f, 'movie:12').phase, 'started');
  assert.equal(record(f, 'movie:12').jobId, 1);
});

test('a request out when CineHarbor restarts whose job is never listed is sent again a minute after the restarted Core started, not before', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => new Promise<void>(() => {});
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    for (let i = 0; i < 200 && record(f, 'movie:12').phase !== 'sending'; i++) await sleep(5);
    void app;
    shift(5 * 60_000);
    f.bz.onPatch = null;
    await server(f);
    await idle(f);
    for (const at of [30_000, 55_000]) {
      shift(5 * 60_000 + at);
      await tick(f);
      assert.equal(f.bz.patches.length, 1, `sent again ${at / 1000} s after the restart`);
    }
    shift(5 * 60_000 + 61_000);
    await tick(f);
  });
  assert.equal(f.bz.patches.length, 2);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

/**
 * A request out for minutes when CineHarbor restarts, its job never listed: the turns of the line every 15 s after the
 * LAST start of Core, up to `upTo`. Returns how many seconds after that start the request was sent again (null: never).
 */
async function sentAgainAfter(f: ReturnType<typeof fakeBazarr>, shift: (ms: number) => void, boot: number, upTo = 75_000): Promise<number | null> {
  for (let at = 15_000; at <= upTo; at += 15_000) {
    for (const s of at === 60_000 ? [59_000, 60_000] : [at]) {
      shift(boot + s);
      await tick(f);
      if (f.bz.patches.length > 1) return s / 1000;
    }
  }
  return null;
}

test('an error of a request noted before CineHarbor restarted: the request is sent again a minute after the later of the two, the restart, not a minute after the error', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  let rejectIt!: (e: Error) => void;
  f.bz.onPatch = () => new Promise<void>((_, rej) => (rejectIt = rej));
  let again: number | null = null;
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    for (let i = 0; i < 200 && record(f, 'movie:12').phase !== 'sending'; i++) await sleep(5);
    // Ten minutes later Core's own limit ends the request with an error; CineHarbor restarts 30 s after that.
    shift(10 * 60_000);
    rejectIt(new Error('The operation was aborted due to timeout'));
    for (let i = 0; i < 200 && !(record(f, 'movie:12') as { sendErrorAt?: number }).sendErrorAt; i++) await sleep(5);
    assert.ok((record(f, 'movie:12') as { sendErrorAt?: number }).sendErrorAt, 'the error was noted');
    await app.close();
    const boot = 10 * 60_000 + 30_000;
    shift(boot);
    f.bz.onPatch = null;
    await server(f);
    await idle(f);
    assert.equal(f.bz.patches.length, 1, 'sent again at the restarted Core’s first turn');
    again = await sentAgainAfter(f, shift, boot);
  });
  // A minute after the error is 30 s after the restart: not then, but at the first turn a minute after the restart.
  assert.equal(again, 60);
  assert.equal(f.bz.patches.length, 2);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('two restarts of CineHarbor one after the other while a request is out: it is sent again a minute after the second, not a minute after the first', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.onPatch = () => new Promise<void>(() => {});
  let again: number | null = null;
  await withClock(async (shift) => {
    const app = await server(f);
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    for (let i = 0; i < 200 && record(f, 'movie:12').phase !== 'sending'; i++) await sleep(5);
    await app.close();
    f.bz.onPatch = null;
    // Five minutes later CineHarbor restarts, and again 30 s after (an update, then a crash).
    shift(5 * 60_000);
    const first = await server(f);
    await idle(f);
    await first.close();
    const boot = 5 * 60_000 + 30_000;
    shift(boot);
    await server(f);
    await idle(f);
    assert.equal(f.bz.patches.length, 1, 'sent again at a restarted Core’s first turn');
    again = await sentAgainAfter(f, shift, boot);
  });
  // A minute after the first restart is 30 s after the second: not then.
  assert.equal(again, 60);
  assert.equal(f.bz.patches.length, 2);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('the subtitle engine’s container restarted while the English track is taken out of the video: back in the line, taken out again once the engine answers, then sent', async () => {
  const { f, box } = unreadableFilm(TWO());
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const exec = box.exec;
  let cut = true;
  let gone = false;
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffmpeg') && cut) {
      await gate;
      // docker's own words when the container goes away under the command, as docker() reports them: with an exit code.
      throw dockerFailed(full, 1, 'Error response from daemon: Container 4f1c9e2a is restarting, wait until the container is running');
    }
    return exec(full, limit);
  };
  // The restart button (a test never runs docker): while the container comes back the engine answers nothing.
  (f.parts as { restartEngine?: () => Promise<void> }).restartEngine = async () => {
    engineLost(f);
    f.bz.up = false;
    cut = false;
    release();
    for (let i = 0; i < 200 && record(f).phase === 'extracting'; i++) await sleep(5);
    gone = record(f).phase === 'queued';
    f.bz.up = true;
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  for (let i = 0; i < 200 && record(f).phase !== 'extracting'; i++) await sleep(5);
  assert.equal(record(f).phase, 'extracting');
  await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' });
  await idle(f);
  await tick(f);
  assert.ok(gone, 'not back in the line while the engine came back');
  assert.notEqual(record(f).phase, 'failed', JSON.stringify(record(f)));
  assert.equal(ran(box, 'ffmpeg').length, 1, 'the second run is the one that worked');
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal(record(f).phase, 'started');
});

test('an extraction the container did not run three times ends with the format sentence and today’s words', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  let runs = 0;
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffmpeg')) {
      runs++;
      throw dockerFailed(full, 1, 'Error response from daemon: container 4f1c9e2a is not running');
    }
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  for (const n of [1, 2]) {
    assert.equal(runs, n);
    assert.equal(record(f).phase, 'queued', `after run ${n}: ${JSON.stringify(record(f))}`);
    await tick(f);
  }
  assert.equal(runs, 3);
  assert.equal(record(f).phase, 'failed');
  assert.equal(record(f).reason, 'source_unreadable');
  assert.equal(record(f).words, 'extract_failed: the extraction of track 0:1 (ffmpeg): exit code 1');
  assert.equal((await status(app)).job?.message, 'source_unreadable');
  assert.equal(f.bz.patches.length, 2);
});

test('an extraction ended at its limit inside the container (exit 137) while the engine does not answer right after goes back into the line, and is taken out again once it answers', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  let cut = true;
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffmpeg') && cut) {
      cut = false;
      // The container went away under ffmpeg: killed, and the engine is not there to answer.
      f.bz.up = false;
      throw dockerFailed(full, 137, '');
    }
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.equal(record(f).phase, 'queued', JSON.stringify(record(f)));
  f.bz.up = true;
  await tick(f);
  assert.equal(ran(box, 'ffmpeg').length, 1, 'the second run is the one that worked');
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal(record(f).phase, 'started');
});

test('an extraction ended at its limit inside the container (exit 137) while the engine answers is a failed one, with today’s words', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  f.parts.exec = async (full, limit) => (full.includes('ffmpeg') ? Promise.reject(dockerFailed(full, 137, '')) : exec(full, limit));
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.equal(record(f).phase, 'failed', JSON.stringify(record(f)));
  assert.equal(record(f).reason, 'source_unreadable');
  assert.equal(record(f).words, 'extract_failed: the extraction of track 0:1 (ffmpeg): exit code 137 (ended at its limit inside the container)');
  assert.equal((await status(app)).job?.message, 'source_unreadable');
});

test('docker’s own words that the container did not run the step mark it so whatever the exit code; a tool’s words never do', async () => {
  const { extractEnglish } = await import('../src/engines/subextract.ts');
  const probe = JSON.stringify({ streams: [{ index: 1, codec_name: 'mov_text', tags: { language: 'eng' } }] });
  const outcome = async (err: Error) => {
    const exec = async (args: string[]) => {
      if (args.includes('ffprobe')) return probe;
      if (args[0] === 'sh') return 'none';
      if (args.includes('ffmpeg')) throw err;
      return '';
    };
    return extractEnglish(exec, '/data/Movies/Made Up (2026)/Made Up.mp4');
  };
  const ff = ['timeout', '-s', 'KILL', '290', 'ffmpeg'];
  for (const words of [
    'Error response from daemon: Container 4f1c9e2a is restarting, wait until the container is running',
    'Error response from daemon: container 4f1c9e2a is not running',
    'Error response from daemon: No such container: cineharbor-bazarr',
    'Error: No such container: cineharbor-bazarr',
    'Cannot connect to the Docker daemon at unix:///Users/someone/.orbstack/run/docker.sock. Is the docker daemon running?',
    'error during connect: Get "http://docker/v1.47/containers/json": dial unix: no such file',
  ]) {
    for (const code of [1, 125, 126, 137]) {
      const r = await outcome(dockerFailed(ff, code, words));
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.notRun, true, `${code}: ${words}`);
      // Nothing docker or a tool printed is passed on: only the step and its code.
      assert.equal(!r.ok && r.detail, `the extraction of track 0:1 (ffmpeg): exit code ${code}${code === 137 ? ' (ended at its limit inside the container)' : ''}`);
    }
  }
  // A tool that failed (the file, the track): its words are the tool's, after docker's command line, and mark nothing.
  for (const words of ['[mov,mp4] moov atom not found', 'Made Up.mp4: Invalid data found when processing input', 'Error response from daemon in a file name.mp4: No such file or directory']) {
    const r = await outcome(dockerFailed(ff, 1, words));
    assert.equal(!r.ok && r.notRun, undefined, words);
  }
  // A film whose name carries the daemon's words is not the daemon.
  const named = await outcome(new Error('docker exec cineharbor-bazarr ffmpeg -i /data/Movies/Error response from daemon (2026)/x.mp4 failed (1): x.mp4: Invalid data found when processing input'));
  assert.equal(!named.ok && named.notRun, undefined);
  // As before: a timeout of Core's own is not "not run", a CLI with no code is.
  assert.equal(((await outcome(new Error('docker exec cineharbor-bazarr ffmpeg timed out after 5 minutes'))) as { notRun?: true }).notRun, undefined);
  assert.equal(((await outcome(new Error('docker_not_found'))) as { notRun?: true }).notRun, true);
});

test('a stop on purpose that begins while the engine is asked about a failed extraction takes the paused way: back in the line, the run not counted', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  let cut = true;
  let asked!: () => void;
  const reading = new Promise<void>((r) => (asked = r));
  let letGo!: () => void;
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffmpeg') && cut) {
      cut = false;
      // The next read of the job list is slow: the stop begins while it is out.
      f.bz.listGate = new Promise<void>((r) => (letGo = r));
      const before = f.bz.gets.length;
      void (async () => {
        for (let i = 0; i < 400 && f.bz.gets.length === before; i++) await sleep(5);
        if (f.bz.gets.length > before) asked();
      })();
      throw dockerFailed(full, 137, '');
    }
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await Promise.race([reading, sleep(2_500)]);
  f.bz.mem.set('migrate.bazarrStopped', true);
  letGo?.();
  await idle(f);
  const r = record(f) as { phase: string; extractRuns?: number };
  assert.equal(r.phase, 'queued', JSON.stringify(r));
  assert.equal(r.extractRuns ?? 0, 0, 'the run cut by the stop is given back');
  assert.deepEqual((await list(app)).map((x) => x.state), ['paused']);
  f.bz.mem.set('migrate.bazarrStopped', null);
  await tick(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal(record(f).phase, 'started');
});

test('three extractions cut by a stop on purpose do not use up its three runs: a run the container then does not run goes back into the line, and the next one is sent', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  let mode: 'stop' | 'notRun' | 'works' = 'stop';
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffmpeg') && mode === 'stop') {
      // Subtitles stopped on purpose under ffmpeg (a library copy begins): the container went with them.
      f.bz.mem.set('migrate.bazarrStopped', true);
      throw dockerFailed(full, 137, '');
    }
    if (full.includes('ffmpeg') && mode === 'notRun') throw dockerFailed(full, 1, 'Error response from daemon: Container 4f1c9e2a is restarting, wait until the container is running');
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  for (let n = 1; n <= 3; n++) {
    const r = record(f) as { phase: string; extractRuns?: number };
    assert.equal(r.phase, 'queued', `after stop ${n}: ${JSON.stringify(r)}`);
    assert.equal(r.extractRuns ?? 0, 0, `after stop ${n}: the run is given back`);
    f.bz.mem.set('migrate.bazarrStopped', null);
    if (n === 3) mode = 'notRun';
    await tick(f);
  }
  assert.equal(record(f).phase, 'queued', `a run not run after three stops: ${JSON.stringify(record(f))}`);
  mode = 'works';
  await tick(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [21, 22, TARGET]);
  assert.equal(record(f).phase, 'started');
});

test('a job the engine called ended, lost by an engine restart inside the minute its Hebrew file is given, is never sent again: done when the file is listed, the engine’s words when the minute passes', async () => {
  for (const comes of [true, false]) {
    const f = fakeBazarr();
    f.bz.items.set('/movies?radarrid[]=12', movie());
    const scans: string[] = [];
    const app = await server(f, async (_k, folder) => void scans.push(folder));
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    f.bz.jobs[0].status = 'completed';
    await withClock(async (shift) => {
      await tick(f);
      // The engine restarts within the minute: its list starts empty, and it lists the Hebrew file only after it read the disk.
      engineLost(f);
      for (const at of [20_000, 45_000]) {
        shift(at);
        await tick(f);
        assert.equal(f.bz.patches.length, 1, `${comes}: sent again ${at / 1000} s after its job ended`);
      }
      if (comes) f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }]));
      shift(55_000);
      await tick(f);
      shift(70_000);
      await tick(f);
    });
    assert.equal(f.bz.patches.length, 1, String(comes));
    assert.equal(record(f, 'movie:12').phase, comes ? 'done' : 'failed', String(comes));
    if (comes) assert.deepEqual(scans, ['/data/Movies/Tarn (2026)']);
    else assert.equal(record(f, 'movie:12').words, 'the subtitle engine ended the translation, but lists no Hebrew subtitle');
  }
});

test('a request that went back into the line and finds a whole Hebrew file at its turn is done, with one scan and no new request', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const scans: string[] = [];
  const app = await server(f, async (_k, folder) => void scans.push(folder));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  // The engine wrote the file and lost the job before it said so: the file is listed only at the request's turn.
  onItemRead(f, '/movies?radarrid[]=12', () => {
    const r = record(f, 'movie:12') as { phase: string; lost?: number };
    if (r.phase === 'queued' && r.lost === 1) f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }]));
  });
  await withClock(async (shift) => {
    engineLost(f);
    for (const at of [15_000, 40_000]) {
      shift(at);
      await tick(f);
    }
  });
  assert.equal(f.bz.patches.length, 1);
  assert.equal(record(f, 'movie:12').phase, 'done', JSON.stringify(record(f, 'movie:12')));
  assert.deepEqual(scans, ['/data/Movies/Tarn (2026)']);
});

test('the owner’s own restart of the subtitle engine is not counted as a loss: three restarts over the same request never cut it, and each sends it once more', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  (f.parts as { restartEngine?: () => Promise<void> }).restartEngine = async () => engineLost(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await withClock(async (shift) => {
    let at = 0;
    for (const n of [1, 2, 3]) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' })).statusCode, 200);
      await idle(f);
      for (let i = 0; i < 4; i++) {
        at += 15_000;
        shift(at);
        await tick(f);
      }
      assert.notEqual(record(f, 'movie:12').phase, 'failed', `ended after restart ${n}: ${JSON.stringify(record(f, 'movie:12'))}`);
      assert.equal(sentFor(f, 12), n + 1, `after restart ${n}`);
    }
  });
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('after the restart of the subtitle engine, a job under the number and name of the stuck one is not called stuck at once', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const stranger = strangerJob(f);
  // The restarted engine runs a job again under the same number and name, at the same place (its own retry).
  (f.parts as { restartEngine?: () => Promise<void> }).restartEngine = async () => {
    engineLost(f);
    f.bz.jobs.push({ ...stranger });
  };
  const app = await server(f);
  await withClock(async (shift) => {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
    await idle(f);
    await status(app, '/api/subtitles/movie/12/translate');
    shift(11 * 60_000);
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.stuck, true);
    await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' });
    await idle(f);
    assert.equal((await status(app, '/api/subtitles/movie/12/translate')).job?.stuck, false);
  });
});

test('a job gone from the list while the title cannot be read is not judged: nothing is marked or sent until the title is read', async () => {
  const f = fakeBazarr();
  const item = movie();
  f.bz.items.set('/movies?radarrid[]=12', item);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await withClock(async (shift) => {
    engineLost(f);
    // The title's read fails (the engine busy reading the disk): its list answers, the item does not.
    f.bz.items.delete('/movies?radarrid[]=12');
    for (const at of [15_000, 30_000, 45_000, 60_000, 90_000]) {
      shift(at);
      await tick(f);
    }
    const r = record(f, 'movie:12') as { phase: string; goneAt?: number; lost?: number };
    assert.equal(r.phase, 'started', JSON.stringify(r));
    assert.equal(r.goneAt, undefined);
    assert.equal(r.lost, undefined);
    assert.equal(f.bz.patches.length, 1);
    f.bz.items.set('/movies?radarrid[]=12', item);
    for (const at of [105_000, 130_000]) {
      shift(at);
      await tick(f);
    }
  });
  assert.equal(f.bz.patches.length, 2);
  assert.equal(record(f, 'movie:12').phase, 'started');
});

test('the restart button resets the lost count only of a translation it can cost: one already back in the line keeps it, and when it finds the Hebrew file its lost job wrote it ends done, with one scan and no new request', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  f.bz.items.set('/movies?radarrid[]=40', other);
  (f.parts as { restartEngine?: () => Promise<void> }).restartEngine = async () => engineLost(f);
  const scans: string[] = [];
  const app = await server(f, async (_k, folder) => void scans.push(folder));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 1);
  await withClock(async (shift) => {
    // The engine restarts by itself: the job is lost, its Hebrew file written but not listed yet. Another translation runs first.
    engineLost(f);
    strangerJob(f);
    for (const at of [15_000, 40_000]) {
      shift(at);
      await tick(f);
    }
    const before = record(f, 'movie:12') as { phase: string; lost?: number };
    assert.deepEqual({ phase: before.phase, lost: before.lost }, { phase: 'queued', lost: 1 }, 'back in the line, one loss counted');
    // The other one hangs; the engine now lists the Hebrew file the lost job wrote; the owner taps "Restart the subtitle
    // engine" from the block ahead, and the line takes its turn at once.
    f.bz.items.set('/movies?radarrid[]=12', movie([{ code2: 'he', path: '/data/Movies/Tarn (2026)/Tarn.he.srt', file_size: 40_000 }]));
    await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' });
    await idle(f);
    assert.equal((record(f, 'movie:12') as { lost?: number }).lost, 1, 'the restart cost it nothing: its mark stays');
    shift(60_000);
    await tick(f);
  });
  assert.deepEqual({ phase: record(f, 'movie:12').phase, reason: record(f, 'movie:12').reason }, { phase: 'done', reason: undefined }, 'the file its lost job wrote is its own translation');
  assert.equal(f.bz.patches.length, 1, 'no new request');
  assert.equal(scans.length, 1);
});

test('a hold that begins while the line reads the title of a translation out at the engine: nothing is written and nothing is asked until the hold ends', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=12', movie());
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate' });
  await idle(f);
  await tick(f);
  assert.equal(record(f, 'movie:12').phase, 'started');
  // The engine loses the job, and Stop everything begins while the line reads the title at its next turn.
  engineLost(f);
  let armed = true;
  onItemRead(f, '/movies?radarrid[]=12', () => {
    if (armed) f.bz.holds = ['stop_everything'];
    armed = false;
  });
  const before = JSON.stringify(record(f, 'movie:12'));
  await withClock(async (shift) => {
    shift(15_000);
    await tick(f);
    assert.equal(f.bz.holds.length, 1, 'the hold began at the title read');
    assert.equal(JSON.stringify(record(f, 'movie:12')), before, 'written on what was read before the hold');
    const asked = f.bz.gets.length;
    for (const at of [30_000, 60_000, 120_000]) {
      shift(at);
      await tick(f);
    }
    assert.equal(f.bz.gets.length, asked, 'the engine was asked while the hold lasted');
    assert.equal(JSON.stringify(record(f, 'movie:12')), before);
    assert.equal(f.bz.patches.length, 1);
  });
});

test('a look into the video that failed while the engine was gone goes back into the line, and is done again once it answers', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  let cut = true;
  f.parts.exec = async (full, limit) => {
    if (full.includes('ffprobe') && cut) {
      cut = false;
      // The container went away under the look: killed, and the engine is not there to answer.
      f.bz.up = false;
      throw dockerFailed(full, 137, '');
    }
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.equal(record(f).phase, 'queued', JSON.stringify(record(f)));
  f.bz.up = true;
  await tick(f);
  assert.equal(ran(box, 'ffprobe').length, 1, 'the second look is the one that worked');
  assert.equal(record(f).phase, 'started');
});

test('a look that found no English track asks the engine nothing more and fails as today, also while the engine does not answer', async () => {
  const { f, box } = unreadableFilm(TWO());
  const exec = box.exec;
  let gets = -1;
  let looks = 0;
  f.parts.exec = async (full, limit) => {
    // (The first look is the one at the tracks before any is sent; the extraction's is the second.)
    if (full.includes('ffprobe') && ++looks === 2) {
      // The look found no subtitle track at all; the engine stops answering at that moment.
      f.bz.up = false;
      gets = f.bz.gets.length;
      return JSON.stringify({ programs: [], streams: [] });
    }
    return exec(full, limit);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/30/translate' });
  await idle(f);
  assert.deepEqual(f.bz.gets.slice(gets), [], 'nothing was asked of the engine after the look');
  assert.equal(record(f).phase, 'failed', JSON.stringify(record(f)));
  assert.equal(record(f).reason, 'source_unreadable');
  assert.match(record(f).words ?? '', /^no_track/);
});

// ---- A film whose English subtitles inside the video are all pictures (the case of 29 November 2026: a 2160p Blu-ray
// with 21 PGS tracks; each job ended failed in a second, and the line counted it "lost (stopped or restarted)")

const ISLE = '/data/Movies/Glass Isle (2031)/Glass Isle.mkv';
const ISLE_EN = '/data/Movies/Glass Isle (2031)/Glass Isle.en.srt';
const PGS = `Failed to extract an image-based embedded subtitles track hdmv_pgs_subtitle in ${ISLE}`;
/** A made-up Blu-ray film: three English tracks inside the video, each a picture (PGS) as far as the engine says. */
const isle = (extra: unknown[] = []) => ({ data: [{ title: 'Glass Isle', path: ISLE, subtitles: [41, 42, 43].map((id, i) => ({ code2: 'en', path: null, embedded_track_id: i + 2, id })).concat(extra as never[]) }] });
/** The engine as it really answered: the job is listed waiting under a translation's name, then renamed with its failure. */
const pgsJobs = (f: ReturnType<typeof fakeBazarr>) => () => void f.bz.jobs.push({ job_id: f.bz.nextId++, job_name: TR, status: 'pending', progress_value: 0, progress_max: 0, progress_message: '' });
const failAllAsPictures = (f: ReturnType<typeof fakeBazarr>) => {
  for (const j of f.bz.jobs) if (j.status === 'pending') Object.assign(j, { job_name: PGS, status: 'failed', progress_message: '' });
};
/** ffprobe's answer for that film: three English PGS tracks and a forced one, as the container gives it. */
const pgsProbe = JSON.stringify({ streams: [2, 3, 4, 5].map((index) => ({ index, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' }, disposition: { forced: index === 5 ? 1 : 0 } })) });
const isleRec = (f: ReturnType<typeof fakeBazarr>) => ((f.bz.mem.get('subtitles.translations') ?? {}) as Record<string, import('../src/engines/translations.ts').TranslationEntry>)['movie:50'];

test('a track whose job ended failed as a picture, renamed by the engine, is that job’s end: the next track is tried, and nothing is called "stopped or restarted"', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.bz.onPatch = pgsJobs(f);
  const logs: string[] = [];
  const app = await server(f);
  app.log.info = ((m: string) => void logs.push(String(m))) as never;
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [41]);
  await withClock(async (shift) => {
    for (let s = 1; s <= 6; s++) {
      failAllAsPictures(f);
      shift(s * 30_000);
      await tick(f);
    }
  });
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [41, 42, 43], 'each track once, never one sent again');
  assert.equal(logs.filter((l) => /lost the translation/.test(l)).length, 0);
  assert.equal(isleRec(f).lost, undefined);
  assert.notEqual(isleRec(f).reason, 'translation_cut');
});

test('a film whose every English track inside the video is a picture sends none of them: the sites are searched for an English text subtitle, it is downloaded, and the translation is made from it', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  const looks: string[][] = [];
  f.parts.exec = async (args) => {
    looks.push(args);
    if (args.includes('ffprobe')) return pgsProbe;
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const client = f.stack.bazarr();
  const get = client.get;
  const posts: { p: string; params: Record<string, unknown> }[] = [];
  client.get = async (p: string) => {
    if (p === '/providers/movies?radarrid=50')
      return { data: [
        { provider: 'subdl', subtitle: 'he-1', language: 'he', hearing_impaired: false, forced: false, score: 95, release_info: [] },
        { provider: 'opensubtitlescom', subtitle: 'en-hi', language: 'en', hearing_impaired: true, forced: false, score: 90, release_info: [] },
        { provider: 'podnapisi', subtitle: 'en-1', language: 'en', hearing_impaired: false, forced: false, score: 80, release_info: [] },
      ] };
    return get(p);
  };
  (client as { post: unknown }).post = async (p: string, params: Record<string, unknown>) => {
    posts.push({ p, params });
    f.bz.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: ISLE_EN, file_size: 60_000 }]));
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  // No track was sent; the plain English one with the best score was downloaded, and translated from.
  assert.equal(looks.filter((a) => a.includes('ffprobe')).length, 1);
  assert.deepEqual(posts.map((x) => [x.p, x.params.provider, x.params.subtitle]), [['/providers/movies', 'podnapisi', 'en-1']]);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [ISLE_EN]);
  const e = isleRec(f);
  assert.equal(e.phase, 'started');
  assert.deepEqual(e.tracks && 'image' in e.tracks ? [e.tracks.image, e.tracks.text, e.tracks.codecs] : null, [3, 0, ['hdmv_pgs_subtitle']]);
  assert.equal(e.enSearch?.state, 'got');
  assert.equal(e.enSearch?.provider, 'podnapisi');
  // The report says it: the tracks are pictures, the sites were searched for English, and what came of it.
  const { translationsSection } = await import('../src/system/diagnostics.ts');
  const text = translationsSection(f.state as never);
  assert.match(text, /all 3 English tracks inside the video are pictures \(hdmv_pgs_subtitle\), not text/);
  assert.match(text, /English searched on the sites: downloaded from podnapisi/);
});

test('a film whose English tracks are all pictures, with no English text subtitle on the sites either, says so plainly, and nothing is sent', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  f.parts.exec = async (args) => (args.includes('ffprobe') ? pgsProbe : Promise.reject(new Error('unexpected')));
  const client = f.stack.bazarr();
  const get = client.get;
  let posted = 0;
  client.get = async (p: string) =>
    p === '/providers/movies?radarrid=50' ? { data: [{ provider: 'subdl', subtitle: 'he-1', language: 'he', hearing_impaired: false, forced: false, score: 95, release_info: [] }] } : get(p);
  (client as { post: unknown }).post = async () => void posted++;
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 0);
  assert.equal(posted, 0);
  const st = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/translate' })).json();
  assert.equal(st.job?.status, 'failed');
  assert.equal(st.job?.message, 'image_no_english');
  assert.equal(isleRec(f).enSearch?.state, 'none');
  assert.equal(isleRec(f).enSearch?.found, 1);
  // Searched once for the request: the record says what came of it, and later turns do not ask the sites again.
  await tick(f);
  assert.equal(isleRec(f).enSearch?.tries, 1);
});

test('with every subtitle site resting, a film whose English tracks are pictures says the sites could not be asked today', async () => {
  const { HttpError } = await import('../src/engines/http.ts');
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  f.parts.exec = async (args) => (args.includes('ffprobe') ? pgsProbe : Promise.reject(new Error('unexpected')));
  const client = f.stack.bazarr();
  const get = client.get;
  client.get = async (p: string) => {
    if (p === '/providers/movies?radarrid=50') throw new HttpError(500, 'All providers are throttled', 'http://bazarr/api/providers/movies');
    return get(p);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 0);
  assert.equal(isleRec(f).reason, 'image_sites_resting');
});

test('when the tracks cannot be looked at, the engine’s own failures tell: each picture track once, then the sites are searched for English', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.bz.onPatch = pgsJobs(f);
  const client = f.stack.bazarr();
  const get = client.get;
  let searched = 0;
  client.get = async (p: string) => {
    if (p === '/providers/movies?radarrid=50') return void searched++, { data: [] };
    return get(p);
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  for (let i = 0; i < 4; i++) {
    failAllAsPictures(f);
    await tick(f);
  }
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id), [41, 42, 43]);
  assert.equal(searched, 1);
  assert.equal(isleRec(f).reason, 'image_no_english');
});

test('a search for English cut by a restart of CineHarbor is begun again once; a second cut ends the request with its own words', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  f.parts.exec = async (args) => (args.includes('ffprobe') ? pgsProbe : Promise.reject(new Error('unexpected')));
  const at = Date.now() - 5_000;
  const entry = { kind: 'movie', id: 50, title: 'Glass Isle', page: null, askedAt: at, phase: 'queued', phaseAt: at, tracks: { at, image: 3, text: 0, other: 0, codecs: ['hdmv_pgs_subtitle'] }, tried: ['track:41', 'track:42', 'track:43'], failedAs: { image: true, unreadable: [] }, enSearch: { state: 'out', at, tries: 1 } };
  f.bz.mem.set('subtitles.translations', { 'movie:50': entry });
  const client = f.stack.bazarr();
  const get = client.get;
  let searched = 0;
  client.get = async (p: string) => (p === '/providers/movies?radarrid=50' ? (searched++, { data: [] }) : get(p));
  await server(f);
  await idle(f);
  assert.equal(searched, 1);
  assert.equal(isleRec(f).enSearch?.tries, 2);
  assert.equal(isleRec(f).reason, 'image_no_english');
  // Cut twice: not searched a third time.
  f.bz.mem.set('subtitles.translations', { 'movie:50': { ...entry, enSearch: { state: 'out', at, tries: 2 } } });
  await server(f);
  await idle(f);
  assert.equal(searched, 1);
  assert.equal(isleRec(f).reason, 'image_search_failed');
  assert.equal(f.bz.patches.length, 0);
});

test('while the sites are searched for an English text subtitle, the window is told so, not "starting" or "lost"', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  f.parts.exec = async (args) => (args.includes('ffprobe') ? pgsProbe : Promise.reject(new Error('unexpected')));
  const client = f.stack.bazarr();
  const get = client.get;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let asked = false;
  client.get = async (p: string) => {
    if (p !== '/providers/movies?radarrid=50') return get(p);
    asked = true;
    await gate;
    return { data: [] };
  };
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  for (let i = 0; i < 100 && !asked; i++) await sleep(5);
  const during = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/translate' })).json();
  assert.equal(during.job?.status, 'starting');
  assert.equal(during.job?.message, 'searching_english');
  release();
  await idle(f);
  assert.equal(isleRec(f).reason, 'image_no_english');
});

/**
 * The case of 30 November 2026 (03:47 and 04:00 UTC): the English text subtitle was downloaded from a site, and the
 * line's very next turn read the title from the engine before it listed the new file: nothing was left to try, and the
 * request ended `source_is_image` 18 ms after the download.
 */
const downloadedNotListed = (f: ReturnType<typeof fakeBazarr>) => {
  const client = f.stack.bazarr();
  const get = client.get;
  client.get = async (p: string) =>
    p === '/providers/movies?radarrid=50' ? { data: [{ provider: 'subsource', subtitle: 'en-1', language: 'en', hearing_impaired: false, forced: false, score: 80, release_info: [] }] } : get(p);
  const posts: string[] = [];
  // The download answers; the engine does not list the file yet.
  (client as { post: unknown }).post = async (p: string) => void posts.push(p);
  return posts;
};

test('an English text subtitle downloaded from a site is translated from, also when the engine does not list it yet: it is never ended as "pictures"', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  const looks: string[][] = [];
  f.parts.exec = async (args) => {
    looks.push(args);
    if (args.includes('ffprobe')) return pgsProbe;
    // The file the download wrote, under the engine's name for an English subtitle beside the film.
    if (args[0] === 'sh' && args.at(-1) === ISLE_EN) return 'there\n';
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const posts = downloadedNotListed(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  assert.deepEqual(posts, ['/providers/movies']);
  // The downloaded file is the first source, translated from; no picture track is sent and nothing ended as pictures.
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [ISLE_EN]);
  const e = isleRec(f);
  assert.notEqual(e.phase, 'failed');
  assert.equal(e.enSearch?.state, 'got');
  assert.equal(e.fetched, true);
});

test('a downloaded English subtitle not on the disk yet nor listed: the line waits for it a little, and translates from it once the engine lists it', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  f.parts.exec = async (args) => {
    if (args.includes('ffprobe')) return pgsProbe;
    if (args[0] === 'sh') return 'none\n';
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  downloadedNotListed(f);
  const app = await server(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await idle(f);
  assert.equal(f.bz.patches.length, 0);
  assert.equal(isleRec(f).phase, 'queued');
  // The engine lists it at its next look.
  f.bz.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: ISLE_EN, file_size: 60_000 }]));
  await tick(f);
  assert.deepEqual(f.bz.patches.map((p) => p.subtitles_id ?? p.path), [ISLE_EN]);
});

test('a downloaded English subtitle that never shows ends the request after its wait, with the plain end, never at once', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  f.parts.folderThere = () => true;
  f.parts.exec = async (args) => (args.includes('ffprobe') ? pgsProbe : args[0] === 'sh' ? 'none\n' : Promise.reject(new Error('unexpected')));
  downloadedNotListed(f);
  const app = await server(f);
  await withClock(async (shift) => {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
    await idle(f);
    assert.equal(isleRec(f).phase, 'queued');
    shift(3 * 60_000);
    await tick(f);
    assert.equal(isleRec(f).phase, 'failed');
    assert.equal(isleRec(f).reason, 'image_english_not_found');
  });
});

/**
 * The case of 30 November 2026 (0.9.344): the picture subtitles were read and `<video>.en.srt` written beside the film,
 * and the translation the reading asked was sent at once with that path. The engine (Bazarr 1.6.2, api/subtitles
 * `resolve_translation_source`) looks a translate request's path up in ITS OWN list of the title's subtitles: a file it
 * has not scanned yet is refused at once with 400 "Invalid source language code", and no job is made. The line read the
 * refusal as "may have reached the engine", sent it again a minute later, three times, and ended
 * `translation_not_started` ("I asked for the translation three times…"). A tap minutes later worked: listed by then.
 */
function refusesUnlisted(f: ReturnType<typeof fakeBazarr>, o: { listAfterScans: number }) {
  const client = f.stack.bazarr();
  const patch = client.patch;
  let scans = 0;
  const listed = () => {
    const d = f.bz.items.get('/movies?radarrid[]=50') as ReturnType<typeof isle>;
    return d.data[0].subtitles.some((s: { path: string | null }) => s.path === ISLE_EN);
  };
  client.patch = async (p: string, params: Record<string, unknown>) => {
    if (p === '/movies' && params.action === 'scan-disk') {
      scans++;
      // The engine's scan finds the new file (after this many scans).
      if (scans >= o.listAfterScans) f.bz.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: ISLE_EN, file_size: 60_000 }]));
      return;
    }
    if (p === '/subtitles' && params.path === ISLE_EN && !listed()) {
      const { HttpError } = await import('../src/engines/http.ts');
      f.bz.patches.push({ ...params, refused: true });
      throw new HttpError(400, '"Invalid source language code"', 'http://bazarr/api/subtitles');
    }
    return patch(p, params);
  };
  return { scans: () => scans };
}
/** The request as the reading's hand-over writes it: back in the line, from the English file it made (not listed yet). */
const handedOver = (f: ReturnType<typeof fakeBazarr>, at = Date.now()) =>
  f.bz.mem.set('subtitles.translations', { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, askedAt: at - 60_000, phase: 'queued', phaseAt: at, waitFrom: at, made: true, extracted: true, fromOcr: at - 30_000, tried: ['track:41', 'track:42', 'track:43'], failedAs: { image: true, unreadable: [] } } });

test('the English file the reading made is translated once the engine lists it: the engine is asked to look at the film\'s files first, and nothing is sent that it would refuse', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  const r = refusesUnlisted(f, { listAfterScans: 1 });
  handedOver(f);
  const app = await server(f);
  await idle(f);
  await tick(f);
  assert.equal(r.scans(), 1);
  assert.deepEqual(f.bz.patches.map((p) => [p.path, !!p.refused]), [[ISLE_EN, false]]);
  assert.equal(isleRec(f).phase, 'started');
  await app.close();
});

test('an English file the engine is slow to list: the line waits for it (looking again), and never ends "asked three times, not started"', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  const r = refusesUnlisted(f, { listAfterScans: 3 });
  handedOver(f);
  const app = await server(f);
  await withClock(async (shift) => {
    await idle(f);
    for (let i = 1; i <= 6 && isleRec(f).phase === 'queued'; i++) {
      shift(i * 35_000);
      await tick(f);
    }
  });
  assert.ok(r.scans() >= 3);
  assert.equal(f.bz.patches.filter((p) => p.refused).length, 0, 'a path the engine does not list was sent');
  assert.equal(isleRec(f).phase, 'started');
  assert.notEqual(isleRec(f).reason, 'translation_not_started');
  await app.close();
});

test('a refusal of the source by the engine (400) is not "maybe sent": it is not sent again three times; a file never listed ends saying so', async () => {
  const f = fakeBazarr();
  f.bz.items.set('/movies?radarrid[]=50', isle());
  refusesUnlisted(f, { listAfterScans: 99 });
  handedOver(f);
  const app = await server(f);
  await withClock(async (shift) => {
    await idle(f);
    for (let i = 1; i <= 8 && isleRec(f).phase === 'queued'; i++) {
      shift(i * 35_000);
      await tick(f);
    }
  });
  assert.equal(isleRec(f).phase, 'failed');
  assert.equal(isleRec(f).reason, 'source_not_listed');
  assert.equal(f.bz.patches.filter((p) => p.refused).length, 0);
  await app.close();
});
