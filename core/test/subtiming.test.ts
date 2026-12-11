import './nodocker.ts';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { subtitleRoutes } from '../src/routes/subtitles.ts';
import { HttpError } from '../src/engines/http.ts';
import { fileKey, parseRetime, TIMING_KEY, TIMING_LOG_KEY } from '../src/engines/subtiming.ts';

type Job = { job_id: number; job_name: string; status: string; progress_value?: number; progress_max?: number };
type File = { code2: string; size: number; moved: number };
const VIDEO = '/data/Movies/Lumen Fall (2026)/Lumen Fall.mkv';
const HE = '/data/Movies/Lumen Fall (2026)/Lumen Fall.he.srt';
const EN = '/data/Movies/Lumen Fall (2026)/Lumen Fall.en.srt';
const SUP = '/data/Movies/Lumen Fall (2026)/Lumen Fall.fr.sup';
/** An episode of a made-up show (episode 9 of the engine), listed and answered at its own addresses. */
const TV = '/data/TV/Made Up Harbour/Season 02/';
const EP_VIDEO = `${TV}Made Up Harbour - S02E05.mkv`;
const EP_HE = `${TV}Made Up Harbour - S02E05.he.srt`;
const ofEpisode = (path: string) => path.startsWith(TV);

/**
 * One history entry exactly as the engine sends it (engine-src bazarr/api/movies/history.py: `data_model`, marshalled,
 * so no `id`, and `path` null since the route deletes it before marshal; `timestamp` made pretty, `parsed_timestamp` its time as `strftime('%x %X')`, here the C locale).
 * Action 5 is a re-time (subtitles/tools/subsyncer.py writes it with its sentence).
 */
type Hist = { action: number; title: string; timestamp: string; description: string; radarrId: number; monitored: boolean; path: null; language: { name: string; code2: string; code3: string; forced: boolean; hi: boolean }; tags: string[]; score: string | null; subs_id: string | null; provider: string | null; subtitles_path: string; upgradable: boolean; parsed_timestamp: string; blacklisted: boolean; matches: string[]; dont_matches: string[] };
const two = (n: number) => String(n).padStart(2, '0');
const cTime = (at: number) => {
  const d = new Date(at);
  return `${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())}/${two(d.getUTCFullYear() % 100)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
};
function histOf(path: string, description: string, at = Date.now(), action = 5): { at: number; h: Hist } {
  return { at, h: { action, title: 'Lumen Fall', timestamp: 'just now', description, radarrId: 7, monitored: true, path: null, language: { name: 'Hebrew', code2: 'he', code3: 'heb', forced: false, hi: false }, tags: [], score: null, subs_id: null, provider: null, subtitles_path: path, upgradable: false, parsed_timestamp: cTime(at), blacklisted: false, matches: [], dont_matches: [] } };
}

/**
 * A fake subtitle engine for the timing: its files (how far each was really moved), its job list, its history, and every
 * PATCH asked of it. A shift is done inside the request; a re-time is queued as "Syncing <path>" and ended by the test.
 */
function fakeEngine() {
  const en = {
    up: true,
    files: new Map<string, File>([
      [HE, { code2: 'he', size: 40_000, moved: 0 }],
      [EN, { code2: 'en', size: 50_000, moved: 0 }],
      [SUP, { code2: 'fr', size: 9_000, moved: 0 }],
    ]),
    /**
     * Files beside the video that the engine does not list (its match takes off only a tag of two or three letters, so
     * "….Hebrew.srt" is not in its list); it moves and re-times them by their path all the same. `folderDown`: the
     * folder cannot be read on the Mac.
     */
    unlisted: new Map<string, File>(),
    folderDown: false,
    /** How many times the folder was read, the film's video as the engine names it, and a name as the Mac's disk gives it. */
    folderReads: 0,
    video: VIDEO,
    nameOnDisk: (name: string) => name,
    jobs: [] as Job[],
    nextJob: 1,
    /** The history, newest first when read, as the engine sends it (`at` is the fake's own clock, never sent). */
    history: [] as { at: number; h: Hist }[],
    patches: [] as Record<string, unknown>[],
    /** Every GET and PATCH with the limit Core gave it (ms), and every download and delete asked of the engine. */
    gets: [] as { p: string; limit: number | undefined }[],
    patchLimits: [] as (number | undefined)[],
    posts: [] as { p: string; body: unknown }[],
    dels: [] as { p: string; params: unknown }[],
    /** What the next GET of the title's list does instead of answering (a restart of the engine under a step). */
    onList: null as null | (() => void),
    /** What the next PATCH does instead of its work: throw, or wait for a gate. */
    onPatch: null as null | ((p: Record<string, unknown>) => Promise<void> | void),
    failHistory: false,
    failJobs: false,
    /** What happens at the next read of the job list, or of the history, before it answers (a stop on purpose meanwhile). */
    onJobs: null as null | (() => void),
    onHistory: null as null | (() => void | Promise<void>),
    mem: new Map<string, unknown>(),
    holds: [] as string[],
    watching: false as boolean | null,
    scans: [] as string[],
    translationJobs: [] as Job[],
    /** What a download waits for before it answers (a slow subtitle site). */
    onPost: null as null | (() => Promise<void>),
    /**
     * `whole`: every call takes its whole limit, counted on `clock` (calls asked side by side overlap); `hangAt`: that
     * call (`list`, `jobs`, `history`, `ask`) never answers, and fails once its limit passed (scaled to a thousandth).
     */
    whole: false,
    clock: 0,
    hangAt: null as null | 'list' | 'jobs' | 'history' | 'ask',
  };
  /** The time a call takes, as `whole` and `hangAt` say. */
  const takes = async (name: string, limit: number | undefined) => {
    if (en.hangAt === name)
      await new Promise<void>((_ok, fail) => {
        if (limit != null) setTimeout(() => fail(new Error('The operation was aborted due to timeout')), limit / 1000);
      });
    if (!en.whole) return;
    const from = en.clock;
    await new Promise((r) => setImmediate(r));
    en.clock = Math.max(en.clock, from + (limit ?? Infinity));
  };
  const refused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6767'), { code: 'ECONNREFUSED' });
  const client = {
    get: async (p: string, limit?: number) => {
      en.gets.push({ p, limit });
      await takes(p === '/system/jobs' ? 'jobs' : /^\/(movies|episodes)\/history/.test(p) ? 'history' : 'list', limit);
      if (!en.up) throw refused();
      if (p === '/system/jobs') {
        if (en.onJobs) {
          const on = en.onJobs;
          en.onJobs = null;
          on();
        }
        if (en.failJobs) throw new Error('The operation was aborted due to timeout');
        // api/system/jobs.py: every field of its model, marshalled (a field the job lacks is null).
        return { data: [...en.jobs, ...en.translationJobs].map((j) => ({ last_run_time: null, is_progress: true, is_signalr: false, progress_value: null, progress_max: null, progress_message: null, ...j })) };
      }
      if (p.startsWith('/movies/history') || p === '/episodes/history?episodeid=9') {
        if (en.onHistory) {
          const on = en.onHistory;
          en.onHistory = null;
          await on();
        }
        if (en.failHistory) throw new Error('The operation was aborted due to timeout');
        const episode = p.startsWith('/episodes');
        const mine = en.history.filter((x) => ofEpisode(x.h.subtitles_path) === episode);
        // api/movies/history.py: ordered by its time, newest first, marshalled to `data_model` (no entry number).
        if (!episode) return { data: [...mine].sort((a, b) => b.at - a.at).map((x) => ({ ...x.h })), total: mine.length };
        // api/episodes/history.py: its own `data_model` (no `path` field, no entry number), the same order.
        return {
          data: [...mine]
            .sort((a, b) => b.at - a.at)
            .map(({ h }) => ({ seriesTitle: 'Made Up Harbour', monitored: true, episode_number: '2x05', episodeTitle: 'Low Tide', timestamp: h.timestamp, subs_id: h.subs_id, description: h.description, sonarrSeriesId: 4, language: h.language, score: h.score, tags: h.tags, action: h.action, subtitles_path: h.subtitles_path, sonarrEpisodeId: 9, provider: h.provider, upgradable: h.upgradable, parsed_timestamp: h.parsed_timestamp, blacklisted: h.blacklisted, matches: h.matches, dont_matches: h.dont_matches })),
          total: mine.length,
        };
      }
      if (p === '/movies?radarrid[]=7' || p === '/episodes?episodeid[]=9') {
        if (en.onList) {
          const on = en.onList;
          en.onList = null;
          on();
          if (!en.up) throw refused();
        }
        const episode = p.startsWith('/episodes');
        const subtitles = [...en.files].filter(([path]) => ofEpisode(path) === episode).map(([path, f]) => ({ code2: f.code2, path, forced: false, hi: false, file_size: f.size }));
        return { data: [episode ? { path: EP_VIDEO, title: 'Low Tide', sonarrSeriesId: 4, subtitles } : { path: en.video, title: 'Lumen Fall', subtitles }] };
      }
      throw new Error(`unexpected GET ${p}`);
    },
    patch: async (p: string, params: Record<string, unknown>, limit?: number) => {
      en.patchLimits.push(limit);
      if (params.action === 'sync') await takes('ask', limit);
      if (!en.up) throw refused();
      if (p !== '/subtitles') return;
      en.patches.push(params);
      if (en.onPatch) return en.onPatch(params);
      const f = en.files.get(String(params.path)) ?? en.unlisted.get(String(params.path));
      if (!f) throw new HttpError(500, 'Subtitles file not found. Path mapping issue?', 'http://bazarr/api/subtitles');
      const m = /^shift_offset\(h=0,m=0,s=0,ms=(-?\d+)\)$/.exec(String(params.action));
      if (m) f.moved += Number(m[1]);
      else if (params.action === 'sync') en.jobs.push({ job_id: en.nextJob++, job_name: `Syncing ${params.path}`, status: 'pending', progress_value: 0, progress_max: 100 });
      else if (params.action === 'translate') en.translationJobs.push({ job_id: en.nextJob++, job_name: 'Translating from EN to HE using Gemini', status: 'running' });
    },
    post: async (p: string, body: unknown) => {
      en.posts.push({ p, body });
      if (en.onPost) await en.onPost();
    },
    del: async (p: string, params: unknown) => void en.dels.push({ p, params }),
    status: async () => {},
  };
  /** The engine ends the re-time of `path`: it moved X seconds at a speed Y (no file: only a log line). */
  const endSync = (path: string, x: number | null, y = 1, text?: string) => {
    const j = en.jobs.find((jj) => jj.job_name === `Syncing ${path}`)!;
    j.job_name = `Synced ${path}`;
    j.status = 'completed';
    if (x == null) return;
    const file = en.files.get(path) ?? en.unlisted.get(path)!;
    file.moved += Math.round(x * 1000);
    file.size += 7;
    en.history.push(histOf(path, text ?? `Hebrew subtitles synchronization ended with an offset of ${x} seconds and a framerate scale factor of ${y.toFixed(2)}.`));
  };
  const stack = { bazarr: () => client, holds: () => en.holds, configureSubtitles: async () => {}, subtitlesPending: false };
  const secrets = { get: () => ({ geminiApiKey: 'k' }), set: () => {} };
  const state = { get: <T>(k: string) => (en.mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void en.mem.set(k, v) };
  const parts: { idle?: () => Promise<void>; tick?: () => Promise<void>; watching?: () => boolean | null; folderThere?: () => boolean; beside?: (video: string) => Promise<{ name: string; lang: 'he' | 'en'; size: number; phone?: true }[] | null> } = {
    watching: () => en.watching,
    // The folder on the Mac holds every file, the engine's listed ones too (Core leaves those out itself).
    beside: async (video) => {
      en.folderReads++;
      if (en.folderDown) return null;
      const dir = video.replace(/\/[^/]*$/, '');
      const found = [...en.files, ...en.unlisted]
        .filter(([p, f]) => p.startsWith(`${dir}/`) && p.endsWith('.srt') && (f.code2 === 'he' || f.code2 === 'en'))
        .map(([p, f]) => ({ name: en.nameOnDisk(p.slice(dir.length + 1)), lang: f.code2 as 'he' | 'en', size: f.size }));
      // As `readBeside` marks it: the first name of each language is the one a copy for the phone takes.
      const first = (l: string) => found.filter((x) => x.lang === l).map((x) => x.name).sort()[0];
      return found.map((x) => (x.name === first(x.lang) ? { ...x, phone: true as const } : x));
    },
  };
  return { en, endSync, stack, secrets, state, parts };
}

/** A Core: a new one over the same record is CineHarbor after a restart. */
async function core(f: ReturnType<typeof fakeEngine>) {
  const app = Fastify();
  await app.register(subtitleRoutes, { stack: f.stack as never, secrets: f.secrets as never, state: f.state as never, scanFolder: async (_k: string, folder: string) => void f.en.scans.push(folder), parts: f.parts } as never);
  await app.ready();
  return app;
}
const look = async (app: Awaited<ReturnType<typeof core>>, path = HE) => {
  const r = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' });
  assert.equal(r.statusCode, 200, r.body);
  return (r.json().files as { path: string; total: number; known: boolean; why: string | null; origin: number; act: string | null; progress: number | null; last: { what: string; ms: number | null } | null }[]).find((x) => x.path === path)!;
};
const move = (app: Awaited<ReturnType<typeof core>>, total: number, origin: number, path = HE) => app.inject({ method: 'POST', url: '/api/subtitles/movie/7/timing', payload: { path, total, origin } });
const retime = (app: Awaited<ReturnType<typeof core>>, path = HE) => app.inject({ method: 'POST', url: '/api/subtitles/movie/7/timing/retime', payload: { path } });
const shifts = (f: ReturnType<typeof fakeEngine>) => f.en.patches.filter((p) => String(p.action).startsWith('shift_offset')).map((p) => String(p.action));
const syncs = (f: ReturnType<typeof fakeEngine>) => f.en.patches.filter((p) => p.action === 'sync');

async function withClock(fn: (shift: (ms: number) => void) => Promise<void>) {
  const realNow = Date.now;
  let by = 0;
  Date.now = () => realNow() + by;
  try {
    await fn((ms) => (by += ms));
  } finally {
    Date.now = realNow;
  }
}

test('a step asks the engine for the difference to the total, and the same total sent twice moves the file once', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  assert.deepEqual([t0.total, t0.known, t0.act], [0, true, null]);
  assert.equal((await move(app, -500, t0.origin)).statusCode, 200);
  // The answer was lost; the second device or a second tap sends the same total.
  const again = await move(app, -500, t0.origin);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(shifts(f), ['shift_offset(h=0,m=0,s=0,ms=-500)']);
  assert.equal(f.en.files.get(HE)!.moved, -500);
  const r = await move(app, -1000, t0.origin);
  assert.equal(r.json().timing.total, -1000);
  assert.equal(f.en.files.get(HE)!.moved, -1000);
  assert.deepEqual(f.en.patches.at(-1), { action: 'shift_offset(h=0,m=0,s=0,ms=-500)', language: 'he', path: HE, type: 'movie', id: 7, forced: 'False', hi: 'False' });
  assert.ok(f.en.scans.length >= 2, 'Plex is asked to scan the folder after every change');
});

test('back to the original timing asks for exactly the opposite of the total held', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, 1500, t0.origin);
  await move(app, 0, t0.origin);
  assert.deepEqual(shifts(f), ['shift_offset(h=0,m=0,s=0,ms=1500)', 'shift_offset(h=0,m=0,s=0,ms=-1500)']);
  assert.equal(f.en.files.get(HE)!.moved, 0);
  assert.equal((await look(app)).last?.what, 'moved');
});

test('two requests for one file at once: one moves it, the other is refused as busy', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  let let1!: () => void;
  let out!: () => void;
  const reached = new Promise<void>((r) => (out = r));
  f.en.onPatch = (p) =>
    new Promise<void>((res) => {
      let1 = () => {
        f.en.files.get(HE)!.moved += Number(/ms=(-?\d+)/.exec(String(p.action))![1]);
        res();
      };
      out();
    });
  const a = move(app, -500, t0.origin);
  // Until the first request is out with the engine (not a length of time: a busy machine takes as long as it takes).
  await reached;
  const b = await move(app, -1000, t0.origin);
  assert.equal(b.statusCode, 409);
  assert.equal(b.json().error, 'busy');
  let1();
  assert.equal((await a).statusCode, 200);
  assert.equal(f.en.files.get(HE)!.moved, -500);
});

test('a tap made from a count that began again moves nothing, and the window is given the new count', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  const r = await move(app, -500, t0.origin - 1);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'changed');
  assert.equal(r.json().timing.origin, t0.origin);
  assert.equal(f.en.patches.length, 0);
});

test('every file of a title has its own count: a tap that names another file’s count moves nothing', async () => {
  // A clock that moves on at every reading, as a busy machine's does between the two files of one look.
  const realNow = Date.now;
  let by = 0;
  Date.now = () => realNow() + by++;
  try {
    const f = fakeEngine();
    const app = await core(f);
    const he = await look(app);
    const en = await look(app, EN);
    assert.notEqual(he.origin, en.origin);
    const r = await move(app, -500, he.origin, EN);
    assert.deepEqual([r.statusCode, r.json().error, r.json().timing.origin], [409, 'changed', en.origin]);
    assert.equal(f.en.patches.length, 0);
    assert.equal((await move(app, -500, en.origin, EN)).statusCode, 200);
    assert.deepEqual([f.en.files.get(EN)!.moved, f.en.files.get(HE)!.moved, (await look(app)).total], [-500, 0, 0]);
    await app.close();
  } finally {
    Date.now = realNow;
  }
});

test('a move is refused for a file that is not .srt, one no longer listed, a title being translated, and while subtitles are stopped', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  assert.equal((await move(app, 500, 0, SUP)).json().error, 'not_srt');
  assert.equal((await move(app, 500, 0, '/data/Movies/Lumen Fall (2026)/Other.he.srt')).json().error, 'gone');
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: Date.now(), phase: 'queued', phaseAt: Date.now() } });
  assert.equal((await move(app, 500, t0.origin)).json().error, 'translating');
  f.en.mem.delete('subtitles.translations');
  f.en.holds = ['quiet_all'];
  const held = await move(app, 500, t0.origin);
  assert.equal(held.statusCode, 503);
  assert.equal(held.json().error, 'subtitles_paused_held');
  assert.equal(f.en.patches.length, 0);
});

test('the engine refuses a move: nothing changes and its words are kept for Details; a file it cannot find is "gone"', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  f.en.onPatch = () => {
    throw new HttpError(409, 'Unable to take action on subtitles file. Check logs.', 'http://bazarr/api/subtitles');
  };
  const r = await move(app, -500, t0.origin);
  assert.equal(r.json().error, 'refused');
  assert.match(r.json().words, /409: Unable to take action/);
  const t = await look(app);
  assert.deepEqual([t.total, t.known, t.act], [0, true, null]);
  f.en.onPatch = () => {
    throw new HttpError(500, 'Subtitles file not found. Path mapping issue?', 'http://bazarr/api/subtitles');
  };
  assert.equal((await move(app, -500, t0.origin)).json().error, 'gone');
});

test('a move that got no answer leaves the total not known, and nothing is offered as "back"', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  f.en.onPatch = () => {
    throw new Error('The operation was aborted due to timeout');
  };
  const r = await move(app, -500, t0.origin);
  assert.equal(r.statusCode, 504);
  assert.equal(r.json().error, 'no_answer');
  const t = await look(app);
  assert.equal(t.known, false);
  assert.notEqual(t.origin, t0.origin);
});

test('a restart of CineHarbor at each point of a step leaves the total not known, never "original", never moved again', async () => {
  for (const point of ['before the request', 'while it is out', 'after the answer, before the record']) {
    const f = fakeEngine();
    const app1 = await core(f);
    const t0 = await look(app1);
    await move(app1, -1000, t0.origin);
    // The record of a step out, as a stop of CineHarbor leaves it (the engine applied it or not).
    const rec = f.en.mem.get(TIMING_KEY) as Record<string, { act?: unknown; total: number }>;
    rec[fileKey(HE)] = { ...rec[fileKey(HE)], act: { kind: 'step', at: Date.now(), by: 'hand', target: -1500, delta: -500 } };
    if (point !== 'before the request') f.en.files.get(HE)!.moved -= 500;
    if (point === 'after the answer, before the record') f.en.files.get(HE)!.size += 3;
    const patchesBefore = f.en.patches.length;
    const app2 = await core(f);
    const t = await look(app2);
    assert.equal(t.known, false, point);
    assert.equal(t.act, null, point);
    assert.equal(f.en.patches.length, patchesBefore, `${point}: nothing asked again by itself`);
    // The size listed after the restart is taken as the file's: the next look does not call it another file.
    assert.equal((await look(app2)).known, false, point);
    // A move from here counts from where the file stands now.
    await move(app2, 500, t.origin);
    assert.equal(shifts(f).at(-1), 'shift_offset(h=0,m=0,s=0,ms=500)', point);
  }
});

test('a file listed with another size is another file: its record starts anew', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -1500, t0.origin);
  f.en.files.set(HE, { code2: 'he', size: 41_234, moved: 0 });
  const t = await look(app);
  assert.deepEqual([t.total, t.known], [0, true]);
  assert.notEqual(t.origin, t0.origin);
});

test('a re-time is refused while somebody watches, and when that cannot be told; the steps still work', async () => {
  const f = fakeEngine();
  const app = await core(f);
  f.en.watching = true;
  const r = await retime(app);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'watching');
  f.en.watching = null;
  assert.equal((await retime(app)).json().error, 'watching');
  assert.equal(syncs(f).length, 0);
  const t0 = await look(app);
  assert.equal((await move(app, 500, t0.origin)).statusCode, 200);
});

test('a re-time is asked as one shift, followed by its job, and its offset from the history is added to the total', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  f.en.history.push(histOf(HE, 'Hebrew subtitles synchronization ended with an offset of 9 seconds and a framerate scale factor of 1.00.', Date.now() - 3_600_000));
  assert.equal((await retime(app)).statusCode, 200);
  assert.deepEqual(syncs(f), [{ action: 'sync', language: 'he', path: HE, type: 'movie', id: 7, forced: 'False', hi: 'False', max_offset_seconds: 30, no_fix_framerate: 'True' }]);
  // One re-time at a time for the whole install, and no step on the file while it runs.
  assert.equal((await retime(app, EN)).json().error, 'retime_busy');
  assert.equal((await move(app, -1000, t0.origin)).json().error, 'busy');
  f.en.jobs[0].status = 'running';
  f.en.jobs[0].progress_value = 40;
  const running = await look(app);
  assert.deepEqual([running.act, running.progress], ['retime', 40]);
  f.endSync(HE, -1.234);
  const t = await look(app);
  assert.deepEqual([t.act, t.total, t.known, t.last?.what, t.last?.ms], [null, -1734, true, 'retimed', -1234]);
  // The undo of all of it is one request of the opposite.
  await move(app, 0, t.origin);
  assert.equal(shifts(f).at(-1), 'shift_offset(h=0,m=0,s=0,ms=1734)');
  assert.equal(f.en.files.get(HE)!.moved, 0);
});

test('a re-time that changed the speed, or whose text is not the expected one, leaves the total not known', async () => {
  for (const [y, text] of [
    [1.04, undefined],
    [1, 'Hebrew subtitles were synchronized somehow.'],
  ] as const) {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.endSync(HE, 2.5, y, text);
    const t = await look(app);
    assert.deepEqual([t.known, t.last?.what, t.act], [false, 'unknown', null], String(text));
  }
});

test('a re-time that made no file changes nothing and says so; an offset under a tenth of a second is "already in time"', async () => {
  const f = fakeEngine();
  // An entry of an earlier re-time of the same file is in the history: never read as this one's result.
  f.en.history.push(histOf(HE, 'Hebrew subtitles synchronization ended with an offset of 3 seconds and a framerate scale factor of 1.00.', Date.now() - 3_600_000));
  const app = await core(f);
  await retime(app);
  f.endSync(HE, null);
  const t = await look(app);
  assert.deepEqual([t.total, t.known, t.last?.what], [0, true, 'noResult']);
  await retime(app);
  f.endSync(HE, 0.04);
  assert.equal((await look(app)).last?.what, 'same');
});

test('the history that cannot be read is waited for, never read as "no result"', async () => {
  const f = fakeEngine();
  const app = await core(f);
  f.en.failHistory = true;
  // Unread before the ask: nothing is asked (its result could not be told from an older one).
  assert.equal((await retime(app)).json().error, 'refused');
  assert.equal(syncs(f).length, 0);
  f.en.failHistory = false;
  await retime(app);
  f.en.failHistory = true;
  f.endSync(HE, 1.5);
  assert.equal((await look(app)).act, 'retime');
  f.en.failHistory = false;
  assert.deepEqual([(await look(app)).total, (await look(app)).last?.what], [1500, 'retimed']);
});

test('a re-time job the engine lost is asked again once; lost twice, the total is not known', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.en.jobs[0].status = 'running';
    await look(app);
    f.en.jobs = [];
    await look(app);
    shift(25_000);
    await look(app);
    assert.equal(syncs(f).length, 2, 'asked again once');
    f.en.jobs[0].status = 'running';
    await look(app);
    f.en.jobs = [];
    await look(app);
    shift(25_000);
    const t = await look(app);
    assert.equal(syncs(f).length, 2);
    // Core stopped following it: an end of its own, never said as a re-time that ended (U11).
    assert.deepEqual([t.act, t.known, t.why, t.last?.what], [null, false, 'gaveup', 'gaveUp']);
  });
});

test('a restart of CineHarbor at each point of a re-time never asks it twice and never loses its result', async () => {
  await withClock(async (shift) => {
    // Before the request: the intent saved, nothing sent. A minute later it is asked (once).
    const f = fakeEngine();
    const app1 = await core(f);
    // The request is out with the engine and never answered: waited for until it is out, not for a length of time.
    let out!: () => void;
    const reached = new Promise<void>((r) => (out = r));
    f.en.onPatch = () => new Promise(() => out());
    void retime(app1);
    await reached;
    f.en.onPatch = null;
    f.en.patches.length = 0;
    // The old Core held the request open for five minutes before it stopped: its minute counts from the new start.
    shift(5 * 60_000);
    const app2 = await core(f);
    await look(app2);
    assert.equal(syncs(f).length, 0, 'not at once');
    shift(61_000);
    await look(app2);
    assert.equal(syncs(f).length, 1);
    // While the job runs, and after it ended before its result was read: the new Core follows it to its end.
    f.en.jobs[0].status = 'running';
    const app3 = await core(f);
    assert.equal((await look(app3)).act, 'retime');
    f.endSync(HE, 0.8);
    const app4 = await core(f);
    const t = await look(app4);
    assert.deepEqual([t.total, t.last?.what], [800, 'retimed']);
    assert.equal(syncs(f).length, 1);
  });
});

test('a re-time while subtitles are stopped on purpose asks nothing, and its time does not count', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.en.jobs[0].status = 'running';
    await look(app);
    // Stopped on purpose (the engine with it): every look is refused, nothing is asked.
    f.en.holds = ['quiet_all'];
    f.en.jobs = [];
    f.en.up = false;
    await f.parts.tick!();
    shift(40 * 60_000);
    await f.parts.tick!();
    assert.equal(syncs(f).length, 1);
    f.en.holds = [];
    f.en.up = true;
    await look(app);
    shift(25_000);
    await look(app);
    assert.equal(syncs(f).length, 2, 'lost with the engine: asked again once it is back');
  });
});

test('a re-time not seen ended within 30 minutes ends as "not known"', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.en.jobs[0].status = 'running';
    await look(app);
    shift(31 * 60_000);
    const t = await look(app);
    assert.deepEqual([t.act, t.known, t.why, t.last?.what], [null, false, 'gaveup', 'gaveUp']);
  });
});

test('a translation made from an English file owes a re-time of the new Hebrew file, asked by the line with ten seconds at most', async () => {
  const f = fakeEngine();
  f.en.files.delete(HE);
  const app = await core(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/translate' });
  await f.parts.idle!();
  f.en.translationJobs[0].status = 'completed';
  f.en.files.set(HE, { code2: 'he', size: 40_000, moved: 0 });
  f.en.watching = true;
  await f.parts.tick!();
  await f.parts.idle!();
  const rec = () => (f.en.mem.get('subtitles.translations') as Record<string, { phase: string; retime?: { state: string } }>)['movie:7'];
  assert.equal(rec().phase, 'done');
  assert.equal(rec().retime?.state, 'owed');
  assert.equal(syncs(f).length, 0, 'not while somebody watches');
  const owed = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/translate' });
  assert.equal(owed.json().retime.state, 'owed');
  f.en.watching = false;
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 1);
  assert.equal(syncs(f)[0].max_offset_seconds, 10);
  assert.equal(syncs(f)[0].path, HE);
  f.endSync(HE, -1.1);
  await f.parts.tick!();
  await f.parts.idle!();
  const done = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/translate' });
  assert.deepEqual(done.json().retime, { state: 'done', end: 'retimed', ms: -1100, progress: null });
  const rows = await app.inject({ method: 'GET', url: '/api/subtitles/translations' });
  assert.equal(rows.json()[0].retime.end, 'retimed');
  // Asked once only.
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 1);
  const log = f.en.mem.get(TIMING_LOG_KEY) as { by: string; how: string }[];
  assert.deepEqual([log[0].how, log[0].by], ['retime', 'auto']);
});

test('a translation from a track inside the video owes no re-time', async () => {
  const f = fakeEngine();
  f.en.files.clear();
  const app = await core(f);
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: Date.now(), phase: 'started', phaseAt: Date.now(), src: 'track:3', track: true, jobId: null, jobsBefore: [] } });
  f.en.files.set(HE, { code2: 'he', size: 40_000, moved: 0 });
  await f.parts.tick!();
  await f.parts.idle!();
  const rec = (f.en.mem.get('subtitles.translations') as Record<string, { phase: string; retime?: unknown }>)['movie:7'];
  assert.equal(rec.phase, 'done');
  assert.equal(rec.retime, undefined);
  assert.equal(syncs(f).length, 0);
});

test('the engine\'s re-time sentence is read for its offset and speed, and nothing else is', () => {
  assert.deepEqual(parseRetime('Hebrew subtitles synchronization ended with an offset of -1.25 seconds and a framerate scale factor of 1.00.'), { x: -1.25, y: 1 });
  assert.deepEqual(parseRetime('English subtitles synchronization ended with an offset of 0 seconds and a framerate scale factor of 0.96.'), { x: 0, y: 0.96 });
  assert.equal(parseRetime('Hebrew subtitles downloaded from opensubtitles.'), null);
  assert.equal(parseRetime(null), null);
});

test('a translation from the English file CineHarbor took out of the video owes no re-time (it is in time with the video by nature)', async () => {
  const f = fakeEngine();
  f.en.files.clear();
  const app = await core(f);
  const made = fileKey(VIDEO.replace(/\.[^./]*$/, '.en.srt'));
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: Date.now(), phase: 'started', phaseAt: Date.now(), src: made, made: true, track: false, jobId: null, jobsBefore: [] } });
  f.en.files.set(HE, { code2: 'he', size: 40_000, moved: 0 });
  await f.parts.tick!();
  await f.parts.idle!();
  const rec = (f.en.mem.get('subtitles.translations') as Record<string, { phase: string; retime?: unknown }>)['movie:7'];
  assert.equal(rec.phase, 'done');
  assert.equal(rec.retime, undefined);
  assert.equal(syncs(f).length, 0);
  await app.close();
});

test('a look at the timing while the engine does not answer is the plain "engines unavailable", and nothing is written', async () => {
  const f = fakeEngine();
  const app = await core(f);
  f.en.up = false;
  const r = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.json(), { error: 'engines_unavailable' });
  assert.equal(f.en.mem.get(TIMING_KEY), undefined);
  await app.close();
});

test('a re-time’s result is the newest entry of this file only when their count grew or its time is later than the one noted before the ask', async () => {
  const f = fakeEngine();
  // An earlier re-time of this file, and one of another file, both before the ask.
  f.en.history.push(histOf(HE, 'Hebrew subtitles synchronization ended with an offset of 3 seconds and a framerate scale factor of 1.00.', Date.now() - 3_600_000));
  f.en.history.push(histOf(EN, 'English subtitles synchronization ended with an offset of 2 seconds and a framerate scale factor of 1.00.', Date.now() - 60_000));
  const app = await core(f);
  await retime(app);
  // It made no file: the count of this file's entries did not grow and the newest is the one noted.
  f.endSync(HE, null);
  const none = await look(app);
  assert.deepEqual([none.total, none.known, none.last?.what], [0, true, 'noResult']);
  await retime(app);
  f.endSync(HE, -1.2);
  const one = await look(app);
  assert.deepEqual([one.total, one.known, one.last?.what, one.last?.ms], [-1200, true, 'retimed', -1200]);
  // The engine's own clean-up took the oldest entry away as the new one came: the count is the same, its time is later.
  await retime(app);
  await withClock(async (shift) => {
    shift(5_000);
    f.endSync(HE, 0.5);
    f.en.history.splice(f.en.history.findIndex((x) => x.h.description.includes('of 3 seconds')), 1);
    const two = await look(app);
    assert.deepEqual([two.total, two.last?.what, two.last?.ms], [-700, 'retimed', 500]);
  });
});

test('every end of a re-time reads the file’s listed size again, "no result" included, so the next look does not call it another file', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await retime(app);
  f.endSync(HE, -0.8);
  f.en.gets.length = 0;
  const t = await look(app);
  assert.deepEqual([t.total, t.known], [-800, true]);
  assert.equal((await look(app)).total, -800, 'the size after the re-time is the record’s');
  await retime(app);
  f.endSync(HE, null);
  const n = await look(app);
  assert.deepEqual([n.total, n.known, n.last?.what], [-800, true, 'noResult']);
  assert.ok(f.en.gets.filter((g) => g.p === '/movies?radarrid[]=7').length >= 3, 'the list is read again at the end');
});

test('while a file’s re-time is out, a download of its language, a delete of it and a translation are refused, and nothing is asked of the engine', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await retime(app);
  const dl = (language?: string) => app.inject({ method: 'POST', url: '/api/subtitles/movie/7/download', payload: { provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, ...(language ? { language } : {}) } });
  const he = await dl('he');
  assert.equal(he.statusCode, 409);
  assert.equal(he.json().error, 'retiming');
  // A page from before sends no language: which file it replaces cannot be told, so it is refused too.
  assert.equal((await dl()).json().error, 'retiming');
  const del = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: HE } });
  assert.equal(del.statusCode, 409);
  assert.equal(del.json().error, 'retiming');
  const tr = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/translate', payload: { title: 'Lumen Fall' } });
  assert.equal(tr.statusCode, 409);
  assert.equal(tr.json().error, 'retiming');
  assert.equal(f.en.posts.length + f.en.dels.length, 0, 'nothing asked of the engine');
  assert.equal(f.en.mem.get('subtitles.translations'), undefined, 'no translation taken into the line');
  // Another language, and another file, are not held.
  assert.equal((await dl('en')).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: EN } })).statusCode, 200);
  // Once it ended, the download goes through.
  f.endSync(HE, 1);
  await look(app);
  assert.equal((await dl('he')).statusCode, 200);
});

test('a file the engine itself replaced under a running re-time (its listed size changed with no new entry) ends not known, with the cause "gone"', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  await retime(app);
  f.en.jobs[0].status = 'running';
  await look(app);
  // The engine's own search put another file in its place while the job runs.
  f.en.files.get(HE)!.size = 43_210;
  assert.equal((await look(app)).act, 'retime');
  // The job then puts the old file, re-timed, in the new one's place (subsyncer.py) and writes its entry.
  f.endSync(HE, 1.5);
  const t = await look(app);
  assert.deepEqual([t.act, t.known, t.why, t.last?.what], [null, false, 'gone', 'gone']);
  assert.equal((await look(app)).known, false, 'the size after the end is taken as the file’s');
});

test('a re-time’s own end (its entry written, the file listed anew) while the job is still listed as running is not taken for a replaced file', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await retime(app);
  f.en.jobs[0].status = 'running';
  await look(app);
  // The engine wrote the file, its history entry and indexed the file; its job is renamed "Synced" only after that.
  f.en.files.get(HE)!.moved += 900;
  f.en.files.get(HE)!.size += 7;
  f.en.history.push(histOf(HE, 'Hebrew subtitles synchronization ended with an offset of 0.9 seconds and a framerate scale factor of 1.00.'));
  assert.equal((await look(app)).act, 'retime');
  f.en.jobs[0].job_name = `Synced ${HE}`;
  f.en.jobs[0].status = 'completed';
  const t = await look(app);
  assert.deepEqual([t.total, t.known, t.last?.what], [900, true, 'retimed']);
});

test('a re-time owed after a translation is dropped on the stored record after a day, also while subtitles are stopped on purpose, and is never asked after it', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const app = await core(f);
    const at = Date.now();
    f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } } });
    f.en.holds = ['quiet_all'];
    shift(24 * 3_600_000 + 60_000);
    await f.parts.tick!();
    await f.parts.idle!();
    const raw = () => (f.en.mem.get('subtitles.translations') as Record<string, { retime?: { state: string } }>)['movie:7'];
    assert.equal(raw()?.retime?.state, 'dropped');
    f.en.holds = [];
    await f.parts.tick!();
    await f.parts.idle!();
    assert.equal(syncs(f).length, 0);
    await app.close();
  });
});

test('a re-time owed from before a restart and older than a day is dropped by the restarted Core at its first turn, with nothing asked', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const at = Date.now();
    f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } } });
    shift(24 * 3_600_000 + 60_000);
    const app = await core(f);
    await f.parts.idle!();
    assert.equal((f.en.mem.get('subtitles.translations') as Record<string, { retime?: { state: string } }>)['movie:7']?.retime?.state, 'dropped');
    assert.equal(syncs(f).length, 0);
    await app.close();
  });
});

test('a file ending in .SRT in capitals has no timing and Core answers not_srt for steps and re-time alike (the engine moves only ".srt")', async () => {
  const f = fakeEngine();
  const CAPS = '/data/Movies/Lumen Fall (2026)/Lumen Fall.es.SRT';
  f.en.files.set(CAPS, { code2: 'es', size: 30_000, moved: 0 });
  const app = await core(f);
  const r = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' });
  assert.deepEqual((r.json().files as { path: string }[]).map((x) => x.path).sort(), [EN, HE].sort());
  assert.equal((await move(app, 500, 0, CAPS)).json().error, 'not_srt');
  assert.equal((await retime(app, CAPS)).json().error, 'not_srt');
  assert.equal(f.en.patches.length, 0);
});

test('a step’s whole request ends within 85 seconds: the list read at 10 s, the step at 60 s, the size at 10 s, one try each', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  f.en.gets.length = 0;
  // The size read after the step does not answer: it is not read a second time.
  f.en.onPatch = (p) => {
    f.en.files.get(HE)!.moved += Number(/ms=(-?\d+)/.exec(String(p.action))![1]);
    f.en.onList = () => void (f.en.up = false);
  };
  f.en.onList = null;
  const r = await move(app, -500, t0.origin);
  f.en.up = true;
  assert.equal(r.statusCode, 200);
  const lists = f.en.gets.filter((g) => g.p === '/movies?radarrid[]=7');
  assert.deepEqual(lists.map((g) => g.limit), [10_000, 10_000], 'one read before, one after');
  assert.deepEqual(f.en.patchLimits, [60_000]);
  const sum = lists.reduce((a, g) => a + (g.limit ?? 30_000), 0) + f.en.patchLimits.reduce((a: number, l) => a + (l ?? 30_000), 0);
  assert.ok(sum <= 85_000, `${sum} ms`);
  // The size was not read: the next size listed is taken as the file’s, the total stays known.
  const t = await look(app);
  assert.deepEqual([t.total, t.known], [-500, true]);
});

test('the subtitle engine restarted (not on purpose) at each point of a step: never moved twice, never said "original" when it may have moved', async () => {
  // Before the request: the list cannot be read, nothing is written or asked.
  {
    const f = fakeEngine();
    const app = await core(f);
    const t0 = await look(app);
    f.en.up = false;
    const r = await move(app, -500, t0.origin);
    assert.equal(r.statusCode, 502);
    f.en.up = true;
    const t = await look(app);
    assert.deepEqual([t.total, t.known, t.act, t.origin], [0, true, null, t0.origin]);
    assert.equal(shifts(f).length, 0);
  }
  // While it is out: the connection is cut, whether it moved is not known.
  for (const moved of [false, true]) {
    const f = fakeEngine();
    const app = await core(f);
    const t0 = await look(app);
    f.en.onPatch = (p) => {
      if (moved) f.en.files.get(HE)!.moved += Number(/ms=(-?\d+)/.exec(String(p.action))![1]);
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    };
    const r = await move(app, -500, t0.origin);
    assert.deepEqual([r.statusCode, r.json().error], [504, 'no_answer']);
    f.en.onPatch = null;
    const t = await look(app);
    assert.deepEqual([t.known, t.why, t.act], [false, 'no_answer', null], String(moved));
    // A tap from the old count moves nothing; one from the new count moves once.
    assert.equal((await move(app, -500, t0.origin)).json().error, 'changed');
    await move(app, 500, t.origin);
    assert.equal(shifts(f).length, 2);
  }
  // After its answer, before the size: the engine went away; the move counts, the next size listed is taken.
  {
    const f = fakeEngine();
    const app = await core(f);
    const t0 = await look(app);
    f.en.onPatch = (p) => {
      f.en.files.get(HE)!.moved += Number(/ms=(-?\d+)/.exec(String(p.action))![1]);
      f.en.files.get(HE)!.size += 3;
      f.en.up = false;
    };
    const r = await move(app, -500, t0.origin);
    assert.equal(r.statusCode, 200);
    f.en.up = true;
    f.en.onPatch = null;
    const t = await look(app);
    assert.deepEqual([t.total, t.known], [-500, true]);
    assert.equal(f.en.files.get(HE)!.moved, -500);
  }
});

test('a duty whose re-time record is gone ends as given up, never as a re-time that ended', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'out', owedAt: at, file: fileKey(HE) } } });
  await f.parts.tick!();
  await f.parts.idle!();
  const st = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/translate' });
  assert.deepEqual(st.json().retime, { state: 'done', end: 'gaveUp', ms: null, progress: null });
  await app.close();
});

// One test for every guard the checks of pass 1 found untested (their mutants X2-X18), each named by what it guards.

test('a re-time the engine lost is not asked again while somebody watches; it is asked once nobody does', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.en.jobs[0].status = 'running';
    await look(app);
    // The engine lost it (restarted); then somebody starts watching.
    f.en.jobs = [];
    await look(app);
    f.en.watching = true;
    shift(25_000);
    await look(app);
    assert.equal(syncs(f).length, 1, 'not asked again while somebody watches: it reads the whole video');
    f.en.watching = false;
    await look(app);
    assert.equal(syncs(f).length, 2, 'asked again once nobody watches');
  });
});

test('subtitles stopped on purpose while a re-time reads the job list and the history: nothing is asked and nothing is written', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  f.en.onHistory = () => void (f.en.holds = ['quiet_all']);
  const r = await retime(app);
  assert.deepEqual([r.statusCode, r.json().error], [503, 'subtitles_paused_held']);
  assert.equal(syncs(f).length, 0);
  f.en.holds = [];
  const t = await look(app);
  assert.deepEqual([t.act, t.total, t.origin], [null, 0, t0.origin]);
});

test('subtitles stopped on purpose while a step reads the title’s list: the step is refused and nothing is moved', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  f.en.onList = () => (f.en.holds = ['quiet_all']);
  const r = await move(app, -500, t0.origin);
  assert.deepEqual([r.statusCode, r.json().error], [503, 'subtitles_paused_held']);
  assert.equal(shifts(f).length, 0);
  f.en.holds = [];
  assert.deepEqual([(await look(app)).total, f.en.files.get(HE)!.moved], [0, 0]);
});

test('a look that finds subtitles stopped after its read writes nothing to the record', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  const before = JSON.stringify(f.en.mem.get(TIMING_KEY));
  // Another size listed (it would start the count anew) just as subtitles are stopped: nothing is judged meanwhile.
  f.en.files.get(HE)!.size += 10;
  f.en.onList = () => (f.en.holds = ['quiet_all']);
  const r = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' });
  assert.equal(r.statusCode, 200);
  assert.equal((r.json().files as { path: string; total: number }[]).find((x) => x.path === HE)!.total, -500);
  assert.equal(JSON.stringify(f.en.mem.get(TIMING_KEY)), before);
});

test('a translation that ends starts the count of the title’s Hebrew file anew, even when the new file has the old one’s size', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  // The English file's own mark: the two files' marks are each the clock's reading when its count began.
  assert.equal((await move(app, -500, (await look(app, EN)).origin, EN)).statusCode, 200);
  // The Hebrew file goes (a bad one deleted in the engine's own screens), a translation from the English file is asked.
  f.en.files.delete(HE);
  f.en.watching = true;
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/translate' });
  await f.parts.idle!();
  f.en.translationJobs[0].status = 'completed';
  f.en.files.set(HE, { code2: 'he', size: 40_000, moved: 0 });
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal((f.en.mem.get('subtitles.translations') as Record<string, { phase: string }>)['movie:7'].phase, 'done');
  const he = await look(app);
  assert.deepEqual([he.total, he.known], [0, true]);
  assert.notEqual(he.origin, t0.origin);
  // The English file was not replaced: its count stays.
  assert.equal((await look(app, EN)).total, -500);
  await app.close();
});

test('a download through CineHarbor starts anew the counts of that language’s files of the title (a film and an episode), and only those', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  assert.equal((await move(app, 1000, (await look(app, EN)).origin, EN)).statusCode, 200);
  const dl = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/download', payload: { provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, language: 'he' } });
  assert.equal(dl.statusCode, 200);
  const keys = () => Object.keys((f.en.mem.get(TIMING_KEY) as Record<string, unknown>) ?? {});
  assert.ok(!keys().includes(fileKey(HE)), 'the Hebrew file’s record is dropped');
  assert.ok(keys().includes(fileKey(EN)), 'the English file’s record stays');
  assert.deepEqual([(await look(app)).total, (await look(app, EN)).total], [0, 1000]);
  // An episode: its Hebrew file's record is dropped, its English one and another episode's stay.
  const ep = (id: number, lang: string, n: number) => ({ kind: 'episode', id, lang, total: -500, known: true, origin: 1, size: n });
  f.en.mem.set(TIMING_KEY, { 'file:e1he': ep(9, 'he', 1), 'file:e1en': ep(9, 'en', 2), 'file:e2he': ep(10, 'he', 3) });
  const edl = await app.inject({ method: 'POST', url: '/api/subtitles/episode/9/download', payload: { seriesId: 4, provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, language: 'he' } });
  assert.equal(edl.statusCode, 200);
  assert.deepEqual(keys().sort(), ['file:e1en', 'file:e2he']);
});

test('a delete through CineHarbor drops that file’s count, and only that file’s', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  assert.equal((await move(app, 1000, (await look(app, EN)).origin, EN)).statusCode, 200);
  const del = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: HE } });
  assert.equal(del.statusCode, 200);
  const rec = f.en.mem.get(TIMING_KEY) as Record<string, unknown>;
  assert.ok(!(fileKey(HE) in rec));
  assert.ok(fileKey(EN) in rec);
});

test('the re-time owed after a translation is not asked while a translation runs in the engine, ours or anybody’s', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } } });
  // A translation begun in the engine's own screens: it reads the same disk and the same engine.
  f.en.translationJobs.push({ job_id: 90, job_name: 'Translating from EN to HE using Gemini', status: 'running' });
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 0);
  f.en.translationJobs[0].status = 'completed';
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 1);
  await app.close();
});

test('the re-time owed after a translation is not asked while another translation of the line is out with the engine', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', {
    'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } },
    // Its request is out (the line saved it before sending, and the answer has not come): the engine does not list it yet.
    'movie:8': { kind: 'movie', id: 8, title: 'Paper Lantern', page: null, askedAt: at - 30_000, phase: 'sending', phaseAt: at, sends: 1 },
  });
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 0);
  await app.close();
});

test('subtitles stopped on purpose while the owed re-time reads the job list: nothing more is asked of the engine', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } } });
  f.en.onJobs = () => (f.en.holds = ['quiet_all']);
  f.en.gets.length = 0;
  await f.parts.tick!();
  await f.parts.idle!();
  assert.deepEqual(f.en.gets.map((g) => g.p), ['/system/jobs'], 'the title’s list is not read after the stop');
  assert.equal(syncs(f).length, 0);
  assert.equal((f.en.mem.get('subtitles.translations') as Record<string, { retime: { state: string } }>)['movie:7'].retime.state, 'owed');
  f.en.holds = [];
  await app.close();
});

test('a file no longer listed during its re-time leaves its total not known, also when a file of the same size comes back', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  await retime(app);
  // Renamed or deleted in the engine's own screens while the job runs.
  const was = f.en.files.get(HE)!;
  f.en.files.delete(HE);
  await look(app, EN);
  f.en.files.set(HE, was);
  const t = await look(app);
  assert.deepEqual([t.act, t.known, t.why, t.last?.what], [null, false, 'gone', 'gone']);
  assert.notEqual(t.origin, t0.origin);
});

test('two re-times asked at once for two files of the install: one is asked, the other is refused as another re-time out', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await look(app);
  // The first is held in its read of the history (past the route's own check) while the second is asked whole.
  let release: (() => void) | null = null;
  f.en.onHistory = () => new Promise<void>((r) => (release = r));
  const first = retime(app, HE);
  for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(release, 'the first re-time reads the history');
  const second = await retime(app, EN);
  assert.equal(second.statusCode, 200);
  release!();
  const a = await first;
  assert.deepEqual([a.statusCode, a.json().error], [409, 'retime_busy']);
  assert.deepEqual(syncs(f).map((x) => x.path), [EN]);
});

test('a re-time whose job dropped out of the engine’s list of ended jobs before its end was seen takes its result from the history, and is not asked again', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.en.jobs[0].status = 'running';
    await look(app);
    // It ended, and ten other jobs ended after it: the engine keeps only the last ten ended (app/jobs_queue.py).
    f.endSync(HE, -0.6);
    f.en.jobs = [];
    await look(app);
    shift(25_000);
    const t = await look(app);
    assert.deepEqual([t.act, t.total, t.known, t.last?.what], [null, -600, true, 'retimed']);
    assert.equal(syncs(f).length, 1);
  });
});

test('while an episode’s subtitle file is being re-timed, a download of its language for that episode is refused, and another language goes through', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const now = Date.now();
  // The record as the machine writes it while a re-time of the episode's Hebrew file is out.
  f.en.mem.set(TIMING_KEY, { 'file:e9he': { kind: 'episode', id: 9, lang: 'he', total: 0, known: true, origin: 1, size: 30_000, act: { kind: 'retime', at: now, waitFrom: now, by: 'hand', maxOffset: 30, jobsBefore: [], histBefore: { n: 0, at: null, text: null }, jobId: null, progress: null, asks: 1 } } });
  const dl = (language: string) => app.inject({ method: 'POST', url: '/api/subtitles/episode/9/download', payload: { seriesId: 4, provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, language } });
  const he = await dl('he');
  assert.deepEqual([he.statusCode, he.json().error], [409, 'retiming']);
  assert.equal(f.en.posts.length, 0, 'nothing asked of the engine');
  assert.equal((await dl('en')).statusCode, 200);
  await app.close();
});

test('a listed size that changed under the running re-time while the history cannot be read concludes nothing: the end is read once the history answers', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await retime(app);
  f.en.jobs[0].status = 'running';
  await look(app);
  // The job's own end wrote the file and its entry; the job is still listed as running, and the history does not answer.
  f.en.files.get(HE)!.moved -= 700;
  f.en.files.get(HE)!.size += 7;
  f.en.history.push(histOf(HE, 'Hebrew subtitles synchronization ended with an offset of -0.7 seconds and a framerate scale factor of 1.00.'));
  f.en.failHistory = true;
  assert.equal((await look(app)).act, 'retime');
  f.en.failHistory = false;
  f.en.jobs[0].job_name = `Synced ${HE}`;
  f.en.jobs[0].status = 'completed';
  const t = await look(app);
  assert.deepEqual([t.act, t.total, t.known, t.last?.what], [null, -700, true, 'retimed']);
});

test('a re-time that ended with no entry while the file’s listed size changed ends not known (the file changed), never "no result"', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -500, t0.origin);
  await retime(app);
  // No result written, and another file in its place by the time the end is read.
  f.endSync(HE, null);
  f.en.files.get(HE)!.size += 50;
  const t = await look(app);
  assert.deepEqual([t.act, t.known, t.why, t.last?.what], [null, false, 'gone', 'gone']);
});

/** A download of `language` through CineHarbor, for the film. */
const download = (app: Awaited<ReturnType<typeof core>>, language?: string) =>
  app.inject({ method: 'POST', url: '/api/subtitles/movie/7/download', payload: { provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, ...(language ? { language } : {}) } });
/** Until `ok` holds (a request that runs in the background has reached its point). */
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(ok(), 'reached');
};

test('a re-time by hand is refused while a download of that file’s language through CineHarbor has not answered, with nothing asked of the engine; once it answered, the re-time goes', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await look(app);
  let answer!: () => void;
  f.en.onPost = () => new Promise<void>((r) => (answer = r));
  const dl = download(app, 'he');
  await until(() => f.en.posts.length === 1);
  f.en.gets.length = 0;
  const r = await retime(app);
  assert.deepEqual([r.statusCode, r.json().error], [409, 'busy']);
  assert.equal(syncs(f).length, 0, 'no re-time asked');
  assert.deepEqual(f.en.gets.filter((g) => g.p === '/system/jobs' || g.p.startsWith('/movies/history')), [], 'neither the job list nor the history read');
  assert.equal((await look(app)).act, null, 'nothing written as out');
  f.en.onPost = null;
  answer();
  assert.equal((await dl).statusCode, 200);
  // The download answered: the mark is gone, the re-time goes.
  const again = await retime(app);
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(syncs(f).length, 1);
});

test('a download with no language (a page of before) holds the re-time of any of the title’s files; one of another language holds none', async () => {
  for (const [language, held] of [[undefined, true], ['en', false]] as const) {
    const f = fakeEngine();
    const app = await core(f);
    await look(app);
    let answer!: () => void;
    f.en.onPost = () => new Promise<void>((r) => (answer = r));
    const dl = download(app, language);
    await until(() => f.en.posts.length === 1);
    const r = await retime(app);
    assert.equal(r.statusCode, held ? 409 : 200, String(language));
    assert.equal(syncs(f).length, held ? 0 : 1, String(language));
    answer();
    await dl;
  }
});

test('a download that failed lets the re-time go again: the mark ends with its request, whatever its answer', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await look(app);
  f.en.onPost = async () => {
    throw new HttpError(500, 'the site refused', 'http://bazarr/api/providers/movies');
  };
  const dl = await download(app, 'he');
  assert.equal(dl.statusCode >= 400, true);
  f.en.onPost = null;
  assert.equal((await retime(app)).statusCode, 200);
});

test('a download that begins while the re-time reads the job list and the history holds the ask: nothing is asked, and nothing is written as out', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await look(app);
  let answer!: () => void;
  let dl!: ReturnType<typeof download>;
  f.en.onHistory = async () => {
    f.en.onPost = () => new Promise<void>((r) => (answer = r));
    dl = download(app, 'he');
    await until(() => f.en.posts.length === 1);
  };
  const r = await retime(app);
  assert.deepEqual([r.statusCode, r.json().error], [409, 'busy']);
  assert.equal(syncs(f).length, 0);
  assert.equal((await look(app)).act, null);
  answer();
  await dl;
});

test('the re-time owed after a translation is not asked while a download of Hebrew for that title has not answered; it is asked at the line’s next turn after', async () => {
  const f = fakeEngine();
  f.en.files.delete(HE);
  const app = await core(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/translate' });
  await f.parts.idle!();
  f.en.translationJobs[0].status = 'completed';
  f.en.files.set(HE, { code2: 'he', size: 40_000, moved: 0 });
  f.en.watching = true;
  await f.parts.tick!();
  await f.parts.idle!();
  const rec = () => (f.en.mem.get('subtitles.translations') as Record<string, { retime?: { state: string } }>)['movie:7'];
  assert.equal(rec().retime?.state, 'owed');
  let answer!: () => void;
  f.en.onPost = () => new Promise<void>((r) => (answer = r));
  const dl = download(app, 'he');
  await until(() => f.en.posts.length === 1);
  f.en.watching = false;
  f.en.gets.length = 0;
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 0, 'not asked while the download is out');
  assert.ok(!f.en.gets.some((g) => g.p.startsWith('/movies/history')), 'its history not even read');
  assert.equal(rec().retime?.state, 'owed', 'still owed');
  assert.equal(Object.values((f.en.mem.get(TIMING_KEY) ?? {}) as Record<string, { act?: unknown }>).filter((e) => e.act).length, 0, 'nothing written as out');
  f.en.onPost = null;
  answer();
  await dl;
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 1, 'asked once the download answered');
});

test('a re-time’s own request ends within 85 seconds with an engine that takes its whole limit at every call: the list 10 s, the job list and the history 10 s each, the ask 60 s, one try each', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await look(app);
  f.en.gets.length = 0;
  f.en.patchLimits.length = 0;
  f.en.whole = true;
  f.en.clock = 0;
  const r = await retime(app);
  f.en.whole = false;
  assert.equal(r.statusCode, 200, r.body);
  const of = (p: (x: string) => boolean) => f.en.gets.filter((g) => p(g.p)).map((g) => g.limit);
  assert.deepEqual(of((x) => x === '/movies?radarrid[]=7'), [10_000], 'the list: once, 10 s');
  assert.deepEqual(of((x) => x === '/system/jobs'), [10_000], 'the job list: once, 10 s');
  assert.deepEqual(of((x) => x.startsWith('/movies/history')), [10_000], 'the history: once, 10 s');
  assert.deepEqual(f.en.patchLimits, [60_000], 'the ask: once, 60 s');
  assert.ok(f.en.clock <= 85_000, `the whole request took ${f.en.clock} ms`);
});

test('a re-time’s own request ends with an engine that never answers at each of its reads: a read refuses it with nothing asked, a cut ask is followed by its job', { timeout: 30_000 }, async () => {
  for (const at of ['list', 'jobs', 'history', 'ask'] as const) {
    const f = fakeEngine();
    const app = await core(f);
    await look(app);
    f.en.hangAt = at;
    const r = await retime(app);
    f.en.hangAt = null;
    if (at === 'ask') {
      // It may have reached the engine: written as out, and followed by its job (never asked twice at once).
      assert.equal(r.statusCode, 200, at);
      assert.equal((await look(app)).act, 'retime', at);
    } else {
      assert.deepEqual([r.statusCode, r.json().error], [502, 'refused'], at);
      assert.equal(syncs(f).length, 0, at);
      assert.equal((await look(app)).act, null, at);
    }
  }
});

test('while a re-time that makes no file runs, a newer entry of another file of the title (the English one, a second Hebrew one) or of a download of the same file ends it as "no result"', async () => {
  const cases = [
    ['the English file', histOf(EN, 'English subtitles synchronization ended with an offset of -1.5 seconds and a framerate scale factor of 1.00.')],
    ['a second Hebrew file', histOf('/data/Movies/Lumen Fall (2026)/Lumen Fall.he.hi.srt', 'Hebrew subtitles synchronization ended with an offset of 2.0 seconds and a framerate scale factor of 1.00.')],
    ['a download of the same file', histOf(HE, 'Hebrew subtitles downloaded from a made-up site with a score of 90%.', Date.now(), 1)],
  ] as const;
  for (const [what, entry] of cases) {
    const f = fakeEngine();
    const app = await core(f);
    await retime(app);
    f.en.history.push({ ...entry, at: Date.now() + 1_000 });
    // The job ends with no file made (a log line only).
    f.endSync(HE, null);
    const t = await look(app);
    assert.deepEqual([t.act, t.total, t.known, t.last?.what], [null, 0, true, 'noResult'], what);
  }
});

test('a translation is refused when a re-time of the title’s Hebrew file began while it read the engine’s list, and nothing is taken into the line', async () => {
  const f = fakeEngine();
  // A Hebrew file cut short (a translation that stopped early): a translation may replace it.
  f.en.files.set(HE, { code2: 'he', size: 600, moved: 0 });
  const app = await core(f);
  const now = Date.now();
  // The re-time's intent is written while the translation waits for the engine's list (from the other device).
  f.en.onList = () => f.en.mem.set(TIMING_KEY, { [fileKey(HE)]: { kind: 'movie', id: 7, lang: 'he', total: 0, known: true, origin: 1, size: 600, act: { kind: 'retime', at: now, waitFrom: now, by: 'hand', maxOffset: 30, jobsBefore: [], histBefore: { n: 0, at: null, text: null }, jobId: null, progress: null, asks: 1 } } });
  const tr = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/translate', payload: { title: 'Lumen Fall' } });
  assert.deepEqual([tr.statusCode, tr.json().error], [409, 'retiming']);
  assert.equal(f.en.mem.get('subtitles.translations'), undefined, 'nothing taken into the line');
  assert.equal(f.en.patches.length, 0);
});

test('a re-time of a film’s file holds nothing of the episode with the same number: its download of that language goes through', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const now = Date.now();
  f.en.mem.set(TIMING_KEY, { [fileKey(HE)]: { kind: 'movie', id: 9, lang: 'he', total: 0, known: true, origin: 1, size: 40_000, act: { kind: 'retime', at: now, waitFrom: now, by: 'hand', maxOffset: 30, jobsBefore: [], histBefore: { n: 0, at: null, text: null }, jobId: null, progress: null, asks: 1 } } });
  const dl = await app.inject({ method: 'POST', url: '/api/subtitles/episode/9/download', payload: { seriesId: 4, provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, language: 'he' } });
  assert.equal(dl.statusCode, 200, dl.body);
  assert.equal(f.en.posts.length, 1);
  // The film's own download of that language is held.
  const film = await app.inject({ method: 'POST', url: '/api/subtitles/movie/9/download', payload: { provider: 'site', subtitle: 'x', hi: false, forced: false, originalFormat: false, language: 'he' } });
  assert.deepEqual([film.statusCode, film.json().error], [409, 'retiming']);
});

test('the line’s timer goes on while a re-time is owed as stored, also when its record leaves the line in the middle of a turn: the next turn drops it', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    await withClock(async (shift) => {
      const f = fakeEngine();
      const app = await core(f);
      await f.parts.idle!();
      const at = Date.now();
      f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } } });
      // Somebody else's translation runs in the engine: the duty waits its turn.
      f.en.translationJobs.push({ job_id: 99, job_name: 'Translating from EN to HE using Gemini', status: 'running' });
      shift(24 * 3_600_000 - 1_000);
      // The turn's read of the job list takes two seconds: the day passes in the middle of the turn, so the record is
      // hidden from the line when the turn ends, while the duty is still owed as stored.
      f.en.onJobs = () => shift(2_000);
      await f.parts.tick!();
      await f.parts.idle!();
      const raw = () => (f.en.mem.get('subtitles.translations') as Record<string, { retime?: { state: string } }>)['movie:7'];
      assert.equal(raw().retime?.state, 'owed');
      // The line's own timer, 15 s later: its turn drops the duty.
      mock.timers.tick(15_000);
      await f.parts.idle!();
      assert.equal(raw().retime?.state, 'dropped');
      assert.equal(syncs(f).length, 0);
      await app.close();
    });
  } finally {
    mock.timers.reset();
  }
});

test('the re-time owed after a translation whose file is no longer listed ends "the file changed" on the translation, also when the file’s record is cleared before the line’s next turn', async () => {
  const f = fakeEngine();
  f.en.files.delete(HE);
  const app = await core(f);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/translate' });
  await f.parts.idle!();
  f.en.translationJobs[0].status = 'completed';
  f.en.files.set(HE, { code2: 'he', size: 40_000, moved: 0 });
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(syncs(f).length, 1, 'the owed re-time was asked');
  // The engine itself removed the file under the job; the window's look ends the re-time.
  f.en.files.delete(HE);
  await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' });
  // A new Hebrew file downloaded through CineHarbor before the line's next turn: its records start anew.
  assert.equal((await download(app, 'he')).statusCode, 200);
  await f.parts.tick!();
  await f.parts.idle!();
  const st = await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/translate' });
  assert.equal(st.json().retime?.end, 'gone');
});

test('a re-time of an episode’s file, end to end: its own list and history addresses, its offset added to the total', async () => {
  const f = fakeEngine();
  f.en.files.set(EP_HE, { code2: 'he', size: 30_000, moved: 0 });
  const app = await core(f);
  const view = async () => {
    const r = await app.inject({ method: 'GET', url: '/api/subtitles/episode/9/timing' });
    assert.equal(r.statusCode, 200, r.body);
    return (r.json().files as { path: string; total: number; known: boolean; act: string | null; last: { what: string; ms: number | null } | null }[]).find((x) => x.path === EP_HE)!;
  };
  assert.deepEqual((await view()).total, 0);
  f.en.gets.length = 0;
  const r = await app.inject({ method: 'POST', url: '/api/subtitles/episode/9/timing/retime', payload: { path: EP_HE } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(syncs(f).map((p) => [p.type, p.id, p.path, p.language]), [['episode', 9, EP_HE, 'he']]);
  assert.ok(f.en.gets.some((g) => g.p === '/episodes?episodeid[]=9'), 'the episode’s list');
  assert.ok(f.en.gets.some((g) => g.p === '/episodes/history?episodeid=9'), 'the episode’s history');
  assert.ok(!f.en.gets.some((g) => g.p.startsWith('/movies')), 'nothing of the film');
  // A newer entry of the film's own Hebrew file does not count for the episode.
  f.en.history.push({ ...histOf(HE, 'Hebrew subtitles synchronization ended with an offset of 3.0 seconds and a framerate scale factor of 1.00.'), at: Date.now() + 500 });
  assert.equal((await view()).act, 'retime');
  f.endSync(EP_HE, -0.8);
  const t = await view();
  assert.deepEqual([t.act, t.total, t.known, t.last?.what, t.last?.ms], [null, -800, true, 'retimed', -800]);
  assert.equal(f.en.files.get(EP_HE)!.moved, -800);
});

/** A translation that ended with its re-time owed, as the line stores it. */
const owedOf = (kind: 'movie' | 'episode', id: number, title: string, at: number) => ({ kind, id, title, page: null, askedAt: at - 60_000, phase: 'done', phaseAt: at, endedAt: at, retime: { state: 'owed', owedAt: at } });
const retimeOf = (f: ReturnType<typeof fakeEngine>, key: string) => (f.state.get<Record<string, { retime?: { state: string; owedAt?: number; end?: string; ms?: number | null; at?: number } }>>('subtitles.translations') ?? {})[key]?.retime;
/** The engine does not answer about the titles `which` picks (a read that runs out of time); every other read as before. */
const silentAbout = (f: ReturnType<typeof fakeEngine>, which: (p: string) => boolean) => {
  const client = f.stack.bazarr();
  const get = client.get;
  client.get = async (p: string, limit?: number) => {
    if (!which(p)) return get(p, limit);
    f.en.gets.push({ p, limit });
    throw new Error('The operation was aborted due to timeout');
  };
};

test('an owed re-time whose title lists no Hebrew file any more ends "gone", the next owed one is asked in the same turn, and with nothing owed the line’s timer stops', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const f = fakeEngine();
    // The owner deleted the new Hebrew file of the film before its re-time could be asked.
    f.en.files.delete(HE);
    f.en.files.set(EP_HE, { code2: 'he', size: 30_000, moved: 0 });
    const app = await core(f);
    await f.parts.idle!();
    const at = Date.now();
    f.en.mem.set('subtitles.translations', { 'movie:7': owedOf('movie', 7, 'Lumen Fall', at - 5_000), 'episode:9': owedOf('episode', 9, 'Low Tide', at) });
    await f.parts.tick!();
    await f.parts.idle!();
    assert.deepEqual(syncs(f).map((p) => p.path), [EP_HE], 'the episode’s re-time is asked in the same turn');
    assert.deepEqual(retimeOf(f, 'movie:7'), { state: 'done', owedAt: at - 5_000, end: 'gone', ms: null, at: retimeOf(f, 'movie:7')?.at });
    assert.equal(retimeOf(f, 'episode:9')?.state, 'out');
    f.endSync(EP_HE, -0.8);
    await f.parts.tick!();
    await f.parts.idle!();
    assert.deepEqual([retimeOf(f, 'episode:9')?.state, retimeOf(f, 'episode:9')?.end], ['done', 'retimed']);
    // Nothing is owed or out any more: the line's timer is not set again, so the engine is not read every 15 s.
    f.en.gets.length = 0;
    mock.timers.tick(60_000);
    await f.parts.idle!();
    assert.deepEqual(f.en.gets, []);
    assert.equal(syncs(f).length, 1);
    await app.close();
  } finally {
    mock.timers.reset();
  }
});

test('an owed re-time whose title is no longer in the engine ends "gone", and the next owed one is asked in the same turn', async () => {
  const f = fakeEngine();
  f.en.files.set(EP_HE, { code2: 'he', size: 30_000, moved: 0 });
  const client = f.stack.bazarr();
  const get = client.get;
  // The engine answers, and lists no such film (removed from the library meanwhile).
  client.get = async (p: string, limit?: number) => (p === '/movies?radarrid[]=7' ? (f.en.gets.push({ p, limit }), { data: [] }) : get(p, limit));
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', { 'movie:7': owedOf('movie', 7, 'Lumen Fall', at - 5_000), 'episode:9': owedOf('episode', 9, 'Low Tide', at) });
  await f.parts.tick!();
  await f.parts.idle!();
  assert.deepEqual([retimeOf(f, 'movie:7')?.state, retimeOf(f, 'movie:7')?.end], ['done', 'gone']);
  assert.deepEqual(syncs(f).map((p) => p.path), [EP_HE]);
  await app.close();
});

test('an owed re-time whose title the engine did not answer about stays owed and holds nobody back: the next owed one is asked in that turn, and it is asked once the engine answers', async () => {
  const f = fakeEngine();
  f.en.files.set(EP_HE, { code2: 'he', size: 30_000, moved: 0 });
  let silent = true;
  silentAbout(f, (p) => silent && p === '/movies?radarrid[]=7');
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', { 'movie:7': owedOf('movie', 7, 'Lumen Fall', at - 5_000), 'episode:9': owedOf('episode', 9, 'Low Tide', at) });
  await f.parts.tick!();
  await f.parts.idle!();
  // No answer told nothing: the film's Hebrew file may well be there.
  assert.deepEqual(retimeOf(f, 'movie:7'), { state: 'owed', owedAt: at - 5_000 });
  assert.deepEqual(syncs(f).map((p) => p.path), [EP_HE]);
  silent = false;
  f.endSync(EP_HE, 0.5);
  await f.parts.tick!();
  await f.parts.idle!();
  // One re-time at a time: the film's only after the episode's ended.
  assert.equal(retimeOf(f, 'episode:9')?.state, 'done');
  await f.parts.tick!();
  await f.parts.idle!();
  assert.deepEqual(syncs(f).map((p) => p.path), [EP_HE, HE]);
  assert.equal(retimeOf(f, 'movie:7')?.state, 'out');
  await app.close();
});

test('six owed re-times whose titles the engine does not answer about: a turn reads five titles at most, in their order, and all stay owed', async () => {
  const f = fakeEngine();
  silentAbout(f, (p) => p.startsWith('/movies?radarrid[]='));
  const app = await core(f);
  const at = Date.now();
  const titles = ['Glass Orchard', 'North of Nowhere', 'Paper Lantern', 'Quiet Tin', 'Salt Meridian', 'Under the Kiln'];
  f.en.mem.set('subtitles.translations', Object.fromEntries(titles.map((title, i) => [`movie:${21 + i}`, owedOf('movie', 21 + i, title, at - 6_000 + i * 1_000)])));
  f.en.gets.length = 0;
  await f.parts.tick!();
  await f.parts.idle!();
  assert.deepEqual(
    f.en.gets.filter((g) => g.p.startsWith('/movies?')).map((g) => g.p),
    [21, 22, 23, 24, 25].map((id) => `/movies?radarrid[]=${id}`),
  );
  assert.deepEqual(titles.map((_t, i) => retimeOf(f, `movie:${21 + i}`)?.state), Array(6).fill('owed'));
  assert.equal(syncs(f).length, 0);
  await app.close();
});

// ---- A file CineHarbor itself rewrote (the tidy of a Hebrew file's direction marks, docs 9.8 and 9.22) ----
// The size in the record is the timing machine's own. The tidy changes a file's size by a few bytes a line and tells
// the machine so (`rewritten`); the engine may go on listing the old size for a while, or list the new one at once.

const timingOf = (f: ReturnType<typeof fakeEngine>) => (f.parts as { timing?: { actOut: (path: string) => boolean; rewritten: (path: string, from: number, to: number) => void; notRewritten: (path: string, from: number, to: number) => void } }).timing!;
const resize = (f: ReturnType<typeof fakeEngine>, size: number) => void (f.en.files.get(HE)!.size = size);

test('a file CineHarbor itself rewrote keeps its count, whether the engine goes on listing the old size or lists the new one', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -1500, t0.origin);
  timingOf(f).rewritten(HE, 40_000, 40_012);
  // The engine has not looked at the file again: the old size.
  let t = await look(app);
  assert.deepEqual([t.total, t.known, t.origin], [-1500, true, t0.origin]);
  // Now it has: the size CineHarbor wrote. The same file, the same count, and "back to the original" still goes back.
  resize(f, 40_012);
  t = await look(app);
  assert.deepEqual([t.total, t.known, t.origin], [-1500, true, t0.origin]);
  assert.equal((await move(app, 0, t0.origin)).statusCode, 200);
  assert.equal(shifts(f).at(-1), 'shift_offset(h=0,m=0,s=0,ms=1500)');
});

test('a size that is neither the one listed before nor one CineHarbor wrote is still another file, and so is the old size once the engine listed the new one', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -1500, t0.origin);
  timingOf(f).rewritten(HE, 40_000, 40_012);
  resize(f, 41_234);
  const other = await look(app);
  assert.deepEqual([other.total, other.known], [0, true]);
  assert.notEqual(other.origin, t0.origin);
  // A second file, moved, rewritten, and listed with the new size: after that the old size is not "the same file" any more.
  await move(app, 500, other.origin);
  timingOf(f).rewritten(HE, 41_234, 41_246);
  resize(f, 41_246);
  assert.equal((await look(app)).total, 500);
  resize(f, 41_234);
  assert.deepEqual([(await look(app)).total, (await look(app)).known], [0, true]);
});

test('marks put in and taken out again keep the count at whichever of those sizes the engine lists; a rewrite told from a size the record does not hold is not taken', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, 1000, t0.origin);
  timingOf(f).rewritten(HE, 40_000, 40_012);
  timingOf(f).rewritten(HE, 40_012, 40_000);
  timingOf(f).rewritten(HE, 40_000, 40_012);
  for (const size of [40_000, 40_012, 40_000, 40_012]) {
    resize(f, size);
    assert.deepEqual([(await look(app)).total, (await look(app)).origin], [1000, t0.origin], String(size));
  }
  // Told from a size that is not the file's as the record knows it: nothing is concluded from it.
  timingOf(f).rewritten(HE, 55_000, 55_012);
  resize(f, 55_012);
  assert.deepEqual([(await look(app)).total, (await look(app)).known], [0, true]);
});

test('while a step of a file is out the file is said to be busy, and a rewrite told meanwhile is not taken; after the step it is free again', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  assert.equal(timingOf(f).actOut(HE), false);
  let go!: () => void;
  let out!: () => void;
  const reached = new Promise<void>((r) => (out = r));
  f.en.onPatch = () => new Promise<void>((res) => ((go = res), out()));
  const a = move(app, -500, t0.origin);
  await reached;
  assert.equal(timingOf(f).actOut(HE), true);
  assert.equal(timingOf(f).actOut(EN), false);
  timingOf(f).rewritten(HE, 40_000, 40_012);
  go();
  assert.equal((await a).statusCode, 200);
  assert.equal(timingOf(f).actOut(HE), false);
  // The step's own end read the size (40,000): the size told under the step is not "the same file".
  resize(f, 40_012);
  assert.equal((await look(app)).total, 0);
});

test('a re-time of a file CineHarbor rewrote right before is not taken for a replaced file when the engine lists the written size under the running job', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  timingOf(f).rewritten(HE, 40_000, 40_012);
  assert.equal((await retime(app)).statusCode, 200);
  assert.equal(timingOf(f).actOut(HE), true);
  f.en.jobs[0].status = 'running';
  // The engine looks at the file again while its job runs, and lists the size CineHarbor wrote before the ask.
  resize(f, 40_012);
  assert.equal((await look(app)).act, 'retime');
  f.endSync(HE, 1.25);
  const t = await look(app);
  assert.deepEqual([t.total, t.known, t.last?.what, t.origin], [1250, true, 'retimed', t0.origin]);
});

test('a half-second step of a marked file whose marks the engine’s shift drops: the tidy after the step puts them back, the machine is told, and the count is kept when the engine lists the marked file’s size', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const { folderScans, markText } = await import('../src/engines/rtl.ts');
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ch-timing-marks-'));
  const file = nodePath.join(dir, 'Lumen Fall.he.srt');
  const plain = '1\n00:00:12,000 --> 00:00:14,500\nשלום לכולם.\nמה קרה?\n';
  const marked = markText(plain, 'wrap');
  fs.writeFileSync(file, marked);
  const f = fakeEngine();
  resize(f, Buffer.byteLength(marked));
  // The folder's real pass, over the real file, wired to the timing machine as the server wires it.
  // (Its clock is a minute ahead: a file the engine wrote a moment ago is otherwise left alone for a minute.)
  const scans = folderScans({ hostFolder: () => dir, there: () => true, want: () => 'wrap', askPlex: async () => {}, log: () => {}, now: () => Date.now() + 61_000, timing: { actOut: (p) => timingOf(f).actOut(p), rewritten: (p, from, to) => timingOf(f).rewritten(p, from, to), notRewritten: (p, from, to) => timingOf(f).notRewritten(p, from, to) } });
  const app = Fastify();
  await app.register(subtitleRoutes, { stack: f.stack as never, secrets: f.secrets as never, state: f.state as never, scanFolder: async (k: 'movie' | 'tv', folder: string) => void (await scans.fixAndScan(k, folder)), parts: f.parts } as never);
  await app.ready();
  const t0 = await look(app);
  // The engine's shift writes the file anew, without the marks, and lists that size.
  f.en.onPatch = () => {
    fs.writeFileSync(file, plain);
    resize(f, Buffer.byteLength(plain));
  };
  assert.equal((await move(app, 500, t0.origin)).statusCode, 200);
  // The scan after the step is not awaited by the request: until the file is marked again (2 s at most).
  for (let i = 0; i < 100 && fs.readFileSync(file, 'utf8') !== marked; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readFileSync(file, 'utf8'), marked);
  // The engine still lists the size of the file it wrote, then the size of the marked one: the same file both times.
  assert.deepEqual([(await look(app)).total, (await look(app)).origin], [500, t0.origin]);
  resize(f, Buffer.byteLength(marked));
  const t = await look(app);
  assert.deepEqual([t.total, t.known, t.origin], [500, true, t0.origin]);
});

test('a rewrite told while a re-time of the file is out is not taken: a size that then changes under the running job is still a replaced file, and the count is not kept by mistake', async () => {
  const f = fakeEngine();
  const app = await core(f);
  await look(app);
  assert.equal((await retime(app)).statusCode, 200);
  f.en.jobs[0].status = 'running';
  // Told under the act (the tidy never does this: it does not write a file whose act is out).
  timingOf(f).rewritten(HE, 40_000, 40_012);
  resize(f, 40_012);
  assert.equal((await look(app)).act, 'retime');
  f.endSync(HE, 1.25);
  const t = await look(app);
  assert.deepEqual([t.known, t.why, t.last?.what], [false, 'gone', 'gone']);
});

test('the size is told before the write: a write that then did not happen is taken back, and only when it is still the last one told', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const t0 = await look(app);
  await move(app, -1500, t0.origin);
  // Told, and the write failed: taken back. The size that never was is another file again.
  timingOf(f).rewritten(HE, 40_000, 40_012);
  timingOf(f).notRewritten(HE, 40_000, 40_012);
  assert.equal((await look(app)).total, -1500);
  resize(f, 40_012);
  assert.deepEqual([(await look(app)).total, (await look(app)).known], [0, true]);
  // Two writes told, the first one's failure reported late (it is no longer the last): nothing is taken back.
  const t1 = await look(app);
  await move(app, 500, t1.origin);
  timingOf(f).rewritten(HE, 40_012, 40_024);
  timingOf(f).rewritten(HE, 40_024, 40_036);
  timingOf(f).notRewritten(HE, 40_012, 40_024);
  for (const size of [40_024, 40_036]) {
    resize(f, size);
    assert.equal((await look(app)).total, 500, String(size));
  }
});

test('Core stopped between telling the size and the end of the write: the count is kept whether the file was written or not', async () => {
  for (const written of [true, false]) {
    const f = fakeEngine();
    const app = await core(f);
    const t0 = await look(app);
    await move(app, -1500, t0.origin);
    timingOf(f).rewritten(HE, 40_000, 40_012);
    // The restarted Core over the same record; the engine lists the file as it is on the disk.
    const again = await core(f);
    if (written) resize(f, 40_012);
    const t = await look(again);
    assert.deepEqual([t.total, t.known, t.origin], [-1500, true, t0.origin], String(written));
  }
});

test('the English file a translation of the title is waiting for or working from is not deleted, and the engine is not asked', async () => {
  const f = fakeEngine();
  const app = await core(f);
  const at = Date.now();
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'started', phaseAt: at } });
  const del = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: EN } });
  assert.equal(del.statusCode, 409);
  assert.equal(del.json().error, 'translating_from');
  assert.equal(f.en.dels.length, 0);
  // The Hebrew file may still go (an older translation replaced by the coming one), and so may the English one once it ended.
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: HE } })).statusCode, 200);
  f.en.mem.set('subtitles.translations', { 'movie:7': { kind: 'movie', id: 7, title: 'Lumen Fall', page: null, askedAt: at - 60_000, phase: 'failed', phaseAt: at, endedAt: at } });
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: EN } })).statusCode, 200);
  await app.close();
});

test('after a subtitle file is deleted, Plex is asked to read the title again, not only its folder', async () => {
  const f = fakeEngine();
  const refreshed: string[] = [];
  const app = Fastify();
  await app.register(subtitleRoutes, { stack: f.stack as never, secrets: f.secrets as never, state: f.state as never, scanFolder: async (_k: string, folder: string) => void f.en.scans.push(folder), refreshFolder: async (_k: string, folder: string) => void refreshed.push(folder), parts: f.parts } as never);
  await app.ready();
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/delete', payload: { path: EN } })).statusCode, 200);
  for (let i = 0; i < 20 && !refreshed.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(refreshed, [EN.replace(/\/[^/]*$/, '')]);
  await app.close();
});

const HEBREW = '/data/Movies/Lumen Fall (2026)/Lumen Fall.Hebrew.srt';

test('a Hebrew file that came with the download under a name the engine does not list (….Hebrew.srt) is offered with its timing, and is moved and re-timed by hand as a listed one', async () => {
  const f = fakeEngine();
  f.en.unlisted.set(HEBREW, { code2: 'he', size: 41_000, moved: 0 });
  const app = await core(f);
  // The window: the engine's own list as it was, and the file beside the video apart from it.
  const status = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/7' })).json();
  assert.deepEqual(status.present.map((s: { path: string }) => s.path), [HE, EN, SUP]);
  assert.deepEqual(status.beside, [{ code2: 'he', path: HEBREW }]);
  // Two Hebrew files: the window is told which one a copy for the phone takes (the first by name), listed or not.
  assert.deepEqual(status.phonePlays, [EN, HEBREW]);
  assert.equal(status.besideRead, undefined);
  const t0 = await look(app, HEBREW);
  assert.deepEqual([t0.total, t0.known, t0.act], [0, true, null]);
  assert.equal((await move(app, 500, t0.origin, HEBREW)).statusCode, 200);
  assert.deepEqual(f.en.patches.at(-1), { action: 'shift_offset(h=0,m=0,s=0,ms=500)', language: 'he', path: HEBREW, type: 'movie', id: 7, forced: 'False', hi: 'False' });
  assert.equal(f.en.unlisted.get(HEBREW)!.moved, 500);
  assert.equal(syncs(f).length, 0, 'never re-timed by itself');
  assert.equal((await retime(app, HEBREW)).statusCode, 200);
  assert.deepEqual(syncs(f), [{ action: 'sync', language: 'he', path: HEBREW, type: 'movie', id: 7, forced: 'False', hi: 'False', max_offset_seconds: 30, no_fix_framerate: 'True' }]);
  f.endSync(HEBREW, -3.5);
  const t = await look(app, HEBREW);
  assert.deepEqual([t.act, t.total, t.known, t.last?.what, t.last?.ms], [null, -3000, true, 'retimed', -3500]);
  assert.equal(f.en.files.get(HE)!.moved, 0, 'the listed Hebrew file is not touched');
  assert.ok(f.en.scans.length >= 2, 'the folder is told changed after each (Plex, and the copies for a phone)');
  // Only a file that is there: a name not in the folder is refused with nothing asked.
  const patches = f.en.patches.length;
  assert.equal((await move(app, 500, t.origin, '/data/Movies/Lumen Fall (2026)/Lumen Fall.Heb.srt')).json().error, 'gone');
  assert.equal(f.en.patches.length, patches);
});

test('a folder that cannot be read tells nothing of a file the engine does not list: the window is told so and an act is refused with nothing asked; its re-time out is waited for 30 minutes, and only then ended as not known', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    f.en.unlisted.set(HEBREW, { code2: 'he', size: 41_000, moved: 0 });
    const app = await core(f);
    const t0 = await look(app, HEBREW);
    f.en.folderDown = true;
    // The window: "not read", never an empty list that would read as "the file is gone".
    const timing = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' })).json();
    assert.equal(timing.folderRead, false);
    assert.ok(!timing.files.some((x: { path: string }) => x.path === HEBREW));
    const status = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/7' })).json();
    assert.deepEqual([status.beside, status.besideRead], [[], false]);
    const no = await move(app, 500, t0.origin, HEBREW);
    assert.deepEqual([no.statusCode, no.json().error], [503, 'no_folder']);
    assert.equal(shifts(f).length, 0);
    // A listed file needs no read of the folder.
    assert.equal((await move(app, 500, (await look(app)).origin)).statusCode, 200);
    f.en.folderDown = false;
    assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' })).json().folderRead, undefined);
    assert.equal((await retime(app, HEBREW)).statusCode, 200);
    f.en.folderDown = true;
    shift(29 * 60_000);
    await look(app);
    const rec = () => (f.en.mem.get(TIMING_KEY) as Record<string, { act?: { kind: string }; known: boolean; why?: string }>)[fileKey(HEBREW)];
    assert.equal(rec().act?.kind, 'retime', 'still out after 29 minutes');
    // Nothing waits for ever: past the re-time's own 30 minutes it ends, as not known.
    shift(2 * 60_000);
    await look(app);
    shift(5_000);
    await look(app);
    assert.deepEqual([rec().act, rec().known, rec().why], [undefined, false, 'gone']);
    await app.close();
  });
});

test('a folder that answers again before the limit lets the re-time of a file the engine does not list end with its result', async () => {
  const f = fakeEngine();
  f.en.unlisted.set(HEBREW, { code2: 'he', size: 41_000, moved: 0 });
  const app = await core(f);
  await look(app, HEBREW);
  assert.equal((await retime(app, HEBREW)).statusCode, 200);
  f.en.folderDown = true;
  await look(app);
  f.en.folderDown = false;
  f.endSync(HEBREW, 2);
  const t = await look(app, HEBREW);
  assert.deepEqual([t.act, t.total, t.known], [null, 2000, true]);
});

test('a look that falls between the engine’s two steps of a re-time of a file it does not list (the file away for a moment; the new file there before its history entry) concludes nothing: the next look does', async () => {
  await withClock(async (shift) => {
    const f = fakeEngine();
    const file = { code2: 'he', size: 41_000, moved: 0 };
    f.en.unlisted.set(HEBREW, file);
    const app = await core(f);
    await look(app, HEBREW);
    assert.equal((await retime(app, HEBREW)).statusCode, 200);
    f.en.jobs[0].status = 'running';
    await look(app);
    const act = () => (f.en.mem.get(TIMING_KEY) as Record<string, { act?: { kind: string; replaced?: boolean; doubt?: number } }>)[fileKey(HEBREW)].act;
    // The engine removed the old file and has not named the new one yet.
    f.en.unlisted.delete(HEBREW);
    await look(app);
    assert.equal(act()?.kind, 'retime', 'not ended as gone by one look');
    // The new file is there (another size), its history entry not written yet.
    file.size += 7;
    file.moved -= 2000;
    f.en.unlisted.set(HEBREW, file);
    shift(5_000);
    await look(app);
    assert.deepEqual([act()?.kind, act()?.replaced], ['retime', undefined], 'not taken for a replaced file');
    // The entry is written and the job ends: the result is counted.
    f.en.history.push(histOf(HEBREW, 'Hebrew subtitles synchronization ended with an offset of -2 seconds and a framerate scale factor of 1.00.'));
    f.en.jobs[0].job_name = `Synced ${HEBREW}`;
    f.en.jobs[0].status = 'completed';
    shift(5_000);
    const t = await look(app, HEBREW);
    assert.deepEqual([t.act, t.total, t.known, t.last?.what], [null, -2000, true, 'retimed']);
    await app.close();
  });
});

test('a file the engine does not list that stays away, or stays changed with no entry, over two looks a few seconds apart ends its re-time as not known', async () => {
  await withClock(async (shift) => {
    for (const how of ['away', 'changed'] as const) {
      const f = fakeEngine();
      const file = { code2: 'he', size: 41_000, moved: 0 };
      f.en.unlisted.set(HEBREW, file);
      const app = await core(f);
      await look(app, HEBREW);
      assert.equal((await retime(app, HEBREW)).statusCode, 200);
      f.en.jobs[0].status = 'running';
      await look(app);
      if (how === 'away') f.en.unlisted.delete(HEBREW);
      else file.size += 900;
      await look(app);
      await look(app);
      const rec = () => (f.en.mem.get(TIMING_KEY) as Record<string, { act?: { kind: string; replaced?: boolean }; known: boolean; why?: string }>)[fileKey(HEBREW)];
      assert.deepEqual([rec().act?.kind, rec().act?.replaced], ['retime', undefined], `${how}: two looks in the same moment are one`);
      shift(4_000);
      await look(app);
      if (how === 'away') assert.deepEqual([rec().act, rec().known, rec().why], [undefined, false, 'gone']);
      else assert.equal(rec().act?.replaced, true);
      await app.close();
    }
  });
});

test('the folder is read only for the list the window shows and for a file the engine does not list: an act on a listed file and the following of its re-time read none', async () => {
  const f = fakeEngine();
  f.en.unlisted.set(HEBREW, { code2: 'he', size: 41_000, moved: 0 });
  const app = await core(f);
  const t0 = await look(app);
  const h0 = await look(app, HEBREW);
  let reads = f.en.folderReads;
  assert.equal((await move(app, 500, t0.origin)).statusCode, 200);
  assert.equal((await retime(app)).statusCode, 200);
  await f.parts.tick!();
  await f.parts.idle!();
  assert.equal(f.en.folderReads, reads, 'a listed file: no read of the folder');
  await look(app);
  assert.equal(f.en.folderReads, reads + 1, 'the window’s list: one read (the following of a listed file’s re-time adds none)');
  f.endSync(HE, 1);
  await look(app);
  reads = f.en.folderReads;
  // A file the engine does not list: its act reads the folder (once before, once for its size after).
  assert.equal((await move(app, 500, h0.origin, HEBREW)).statusCode, 200);
  assert.equal(f.en.folderReads, reads + 2);
  await app.close();
});

test('the record follows the list: a file the engine begins to list is its own from then on (a download of its language starts its count anew)', async () => {
  const f = fakeEngine();
  const file = { code2: 'he', size: 41_000, moved: 0 };
  f.en.unlisted.set(HEBREW, file);
  const app = await core(f);
  const t0 = await look(app, HEBREW);
  await move(app, 1500, t0.origin, HEBREW);
  const rec = () => (f.en.mem.get(TIMING_KEY) as Record<string, { beside?: true; total: number }>)[fileKey(HEBREW)];
  assert.equal(rec().beside, true);
  // The engine lists it now.
  f.en.unlisted.delete(HEBREW);
  f.en.files.set(HEBREW, file);
  assert.equal((await look(app, HEBREW)).total, 1500, 'the same file: its count stays');
  assert.equal(rec().beside, undefined);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/download', payload: { provider: 'p', subtitle: 's', hi: false, forced: false, originalFormat: false, language: 'he' } });
  assert.equal((await look(app, HEBREW)).total, 0);
  // And back: no longer listed, it is a file beside the video again.
  f.en.files.delete(HEBREW);
  f.en.unlisted.set(HEBREW, file);
  await look(app, HEBREW);
  assert.equal(rec().beside, true);
  await app.close();
});

test('a file the engine lists is never shown a second time when the Mac’s disk writes its name’s letters another way (é as one mark or two)', async () => {
  const f = fakeEngine();
  const dir = '/data/Movies/Lumén Fall (2026)'.normalize('NFC');
  const listed = `${dir}/Lumén Fall.he.srt`.normalize('NFC');
  f.en.video = `${dir}/Lumén Fall.mkv`.normalize('NFC');
  f.en.files.clear();
  f.en.files.set(listed, { code2: 'he', size: 40_000, moved: 0 });
  f.en.nameOnDisk = (name) => name.normalize('NFD');
  const app = await core(f);
  const files = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' })).json().files as { path: string; beside?: true }[];
  assert.deepEqual(files.map((x) => [x.path, x.beside]), [[listed, undefined]]);
  const status = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/7' })).json();
  assert.deepEqual([status.beside, status.phonePlays], [[], [listed]]);
  await app.close();
});

test('a download of Hebrew through CineHarbor does not start anew the count of a Hebrew file the engine does not list (the engine replaces only its own)', async () => {
  const f = fakeEngine();
  f.en.unlisted.set(HEBREW, { code2: 'he', size: 41_000, moved: 0 });
  const app = await core(f);
  const a = await look(app, HEBREW);
  const b = await look(app, HE);
  await move(app, 1500, a.origin, HEBREW);
  await move(app, 500, b.origin, HE);
  const r = await app.inject({ method: 'POST', url: '/api/subtitles/movie/7/download', payload: { provider: 'p', subtitle: 's', hi: false, forced: false, originalFormat: false, language: 'he' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await look(app, HE)).total, 0, 'the listed file was replaced');
  assert.equal((await look(app, HEBREW)).total, 1500);
});

test('the files beside a video that are named as Hebrew or English subtitles of it: by a short tag, a long one, in any letters; never another video’s, a forced one, or the engine’s work file', async () => {
  const { besideNames, readBeside } = await import('../src/engines/subbeside.ts');
  const names = ['Lumen Fall.mkv', 'Lumen Fall.he.srt', 'Lumen Fall.heb.srt', 'Lumen Fall.Hebrew.srt', 'Lumen Fall.English.srt', 'Lumen Fall.en.sdh.srt', 'Lumen Fall.he.forced.srt', 'Lumen Fall.he.synced.srt', 'Lumen Fall.fr.srt', 'Lumen Fall.srt', 'Lumen Fall.HE.SRT', 'Lumen Fall 2.he.srt', 'Lumen Fall.extras.he.srt'];
  assert.deepEqual(besideNames('Lumen Fall.mkv', names), [
    { name: 'Lumen Fall.English.srt', lang: 'en' },
    { name: 'Lumen Fall.Hebrew.srt', lang: 'he' },
    { name: 'Lumen Fall.en.sdh.srt', lang: 'en' },
    { name: 'Lumen Fall.he.srt', lang: 'he' },
    { name: 'Lumen Fall.heb.srt', lang: 'he' },
  ]);
  const fs = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'beside-'));
  fs.writeFileSync(nodePath.join(dir, 'Lumen Fall.mkv'), 'v');
  fs.writeFileSync(nodePath.join(dir, 'Lumen Fall.Hebrew.srt'), 'x'.repeat(321));
  fs.mkdirSync(nodePath.join(dir, 'Lumen Fall.en.srt'));
  // A link is never taken (only a file that is itself in the folder), nor a folder of that name.
  fs.writeFileSync(nodePath.join(dir, 'elsewhere.txt'), 'y'.repeat(50));
  fs.symlinkSync(nodePath.join(dir, 'elsewhere.txt'), nodePath.join(dir, 'Lumen Fall.eng.srt'));
  assert.deepEqual(await readBeside(nodePath.join(dir, 'Lumen Fall.mkv')), [{ name: 'Lumen Fall.Hebrew.srt', lang: 'he', size: 321, phone: true }]);
  // The Mac's disk gives a name's letters its own way (é as two marks): found all the same, and given back as the disk has it.
  const onDisk = 'Lume\u0301n.Hebrew.srt';
  assert.deepEqual(besideNames('Lum\u00e9n.mkv', [onDisk, 'Lume\u0301n.mkv']), [{ name: onDisk, lang: 'he' }]);
  // A disk that is away (its folder is then an empty one on the Mac's own disk), a folder that is not there: not known.
  assert.equal(await readBeside(nodePath.join(dir, 'Lumen Fall.mkv'), 2_000, () => false), null);
  assert.equal(await readBeside(nodePath.join(dir, 'gone', 'Lumen Fall.mkv')), null);
});

test('one read of a folder at a time: looks that come while a read is out share it, and a disk that hangs keeps one read waiting, not one for every look', async () => {
  const { readBeside } = await import('../src/engines/subbeside.ts');
  let reads = 0;
  let open: (names: string[]) => void = () => {};
  const io = {
    readdir: (_dir: string) => (reads++, new Promise<string[]>((ok) => (open = ok))),
    lstat: async (_file: string) => ({ isFile: () => true, size: 10 }),
  };
  const video = '/somewhere/Lumen Fall (2026)/Lumen Fall.mkv';
  const there = () => true;
  // The disk hangs: each look gives up at its limit ("not known"), and no second read is begun under the first.
  assert.equal(await readBeside(video, 20, there, io), null);
  assert.equal(await readBeside(video, 20, there, io), null);
  const two = [readBeside(video, 2_000, there, io), readBeside(video, 2_000, there, io)];
  assert.equal(reads, 1);
  // The disk answers: every look waiting gets that answer, and the next look reads anew.
  open(['Lumen Fall.mkv', 'Lumen Fall.he.srt']);
  assert.deepEqual(await Promise.all(two), [[{ name: 'Lumen Fall.he.srt', lang: 'he', size: 10, phone: true }], [{ name: 'Lumen Fall.he.srt', lang: 'he', size: 10, phone: true }]]);
  const next = readBeside(video, 2_000, there, io);
  await new Promise((r) => setImmediate(r));
  assert.equal(reads, 2);
  open([]);
  assert.deepEqual(await next, []);
});
