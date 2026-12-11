// A translation's record follows the file (routes/subtitles.ts, docs/STATE-MACHINES.md 9.1 I13): the case of
// 17 November 2026. The engine went on with a job the line had counted lost, the line sent a second one beside it,
// the second failed on the first one's text, and the record said "failed" over a whole Hebrew file that nothing then
// marked. A made-up subtitle engine, and real files in a temp folder for what is on the disk.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { subtitleRoutes } from '../src/routes/subtitles.ts';

type Job = { job_id: number; job_name: string; status: string; progress_value?: number; progress_max?: number; progress_message?: string; last_run_time?: string | null };
const TR = 'Translating from EN to HE using Gemini';
const FOLDER = '/data/Movies/Tarn (2026)';
const VIDEO = `${FOLDER}/Tarn.mkv`;
const EN = `${FOLDER}/Tarn.en.srt`;
const HE = `${FOLDER}/Tarn.he.srt`;
const cues = (n: number, line: string) => Array.from({ length: n }, (_, i) => `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},900\n${line} ${i}\n`).join('\n');

function world() {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-trfile-'));
  const host = (p: string) => path.join(lib, p.slice('/data'.length));
  const w = {
    jobs: [] as Job[],
    nextId: 1,
    patches: 0,
    mem: new Map<string, unknown>(),
    scans: [] as string[],
    looks: [] as string[],
    logs: [] as string[],
    /** The clock, moved by the test (the line's waits are counted on it). */
    ahead: 0,
    /** What the engine calls a job it has just taken (a test of a job first seen under another name changes it). */
    born: {} as Partial<Job>,
    /** The other title's subtitle files, as the engine lists them. */
    episodeSubs: [] as unknown[],
    /** The title's history as the engine sends it (newest first); null: it does not answer. */
    history: [] as { action: number; subtitles_path: string | null }[] | null,
    /** The engine does not list a Hebrew file this small (an emptied one). */
    hideEmptied: false,
  };
  const put = (p: string, text: string, ageMs = 0) => {
    fs.mkdirSync(path.dirname(host(p)), { recursive: true });
    fs.writeFileSync(host(p), text);
    const at = new Date(realNow() + w.ahead - ageMs);
    fs.utimesSync(host(p), at, at);
  };
  /** The title as the engine lists it: the files that are on the disk now, with their sizes. */
  const item = () => ({
    data: [{ path: VIDEO, subtitles: [EN, HE].filter((p) => fs.existsSync(host(p)) && !(w.hideEmptied && p === HE && fs.statSync(host(p)).size < 2000)).map((p) => ({ code2: p === EN ? 'en' : 'he', path: p, forced: false, hi: false, file_size: fs.statSync(host(p)).size })) }],
  });
  const client = {
    get: async (p: string) => {
      if (p === '/system/jobs') return { data: w.jobs.map((j) => ({ ...j })) };
      if (p === '/movies?radarrid[]=12') return item();
      if (p === '/movies/history?radarrid=12') {
        if (!w.history) throw new Error('no answer');
        return { data: w.history };
      }
      if (p === '/episodes/history?episodeid=9') return { data: [] };
      if (p === '/episodes?episodeid[]=9') return { data: [{ path: '/data/TV/Made Up Harbour/Season 01/Made Up Harbour - S01E01.mkv', subtitles: w.episodeSubs, missing_subtitles: [] }] };
      throw new Error(`unexpected GET ${p}`);
    },
    patch: async (p: string, params: Record<string, unknown>) => {
      if (p !== '/subtitles') return;
      w.patches++;
      // The engine empties the Hebrew file when a translation starts.
      put(HE, '');
      w.jobs.push({ job_id: w.nextId++, job_name: TR, status: 'running', progress_value: 0, progress_max: 100, progress_message: String(params.path ?? ''), ...w.born });
    },
    post: async () => {},
    status: async () => {},
  };
  const parts: { idle?: () => Promise<void>; tick?: () => Promise<void>; hostPath: (p: string) => string; folderThere: () => boolean } = { hostPath: host, folderThere: () => true };
  const start = async () => {
    const app = Fastify({ logger: false });
    app.log.info = ((m: string) => void w.logs.push(String(m))) as never;
    await app.register(subtitleRoutes, {
      stack: { bazarr: () => client, holds: () => [], configureSubtitles: async () => {}, subtitlesPending: false } as never,
      secrets: { get: () => ({ geminiApiKey: 'k' }), set: () => {} } as never,
      state: { get: <T>(k: string) => (w.mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void w.mem.set(k, v) } as never,
      scanFolder: async (_k: string, f: string) => void w.scans.push(f),
      lookFolder: (k: string, f: string) => void w.looks.push(`${k} ${f}`),
      parts,
    } as never);
    return app;
  };
  /** A turn of the line, as its timer makes one. */
  const turn = async () => {
    await parts.tick?.();
    await parts.idle?.();
  };
  const record = () => (w.mem.get('subtitles.translations') as Record<string, { phase: string; reason?: string; words?: string; lost?: number; jobRun?: string; jobId?: number | null }>)['movie:12'];
  return { w, lib, host, put, start, turn, record, parts };
}

const realNow = Date.now;
/** The test's clock: Core's `Date.now` is moved ahead by what the world says. */
async function clocked(x: ReturnType<typeof world>, fn: () => Promise<void>) {
  Date.now = () => realNow() + x.w.ahead;
  try {
    await fn();
  } finally {
    Date.now = realNow;
    fs.rmSync(x.lib, { recursive: true, force: true });
  }
}
/**
 * The request's job is no longer in the engine's list, and the list does not look like a restarted engine's (a later
 * number is in it): the line cannot know that the job is dead.
 */
const gone = (x: ReturnType<typeof world>) => {
  x.w.jobs.length = 0;
  x.w.jobs.push({ job_id: x.w.nextId++, job_name: 'Synced series with Sonarr', status: 'completed', progress_value: 1, progress_max: 1 });
};
const ask = (app: Awaited<ReturnType<ReturnType<typeof world>['start']>>) => app.inject({ method: 'POST', url: '/api/subtitles/movie/12/translate', payload: { title: 'Tarn' } });

test('a request whose job was counted lost is not sent a second time while the Hebrew file that job emptied is still young; when the first job’s file turns up whole, the translation is done: one translation, and its folder is handed to the marks', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    // The job is gone from the engine's list, and stays gone for 20 seconds.
    gone(x);
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    assert.equal(x.record().lost, 1);
    // Back in the line, the engine free: and still nothing is sent. The emptied file is seconds old.
    for (let i = 0; i < 3; i++) {
      x.w.ahead += 15_000;
      await x.turn();
    }
    assert.equal(x.w.patches, 1);
    assert.equal(x.record().phase, 'queued');
    // The job the line had counted lost ends in the engine all the same: the Hebrew file is whole.
    x.put(HE, cues(100, 'שלום'));
    x.w.ahead += 15_000;
    await x.turn();
    assert.equal(x.record().phase, 'done');
    assert.equal(x.w.patches, 1);
    assert.deepEqual(x.w.scans, [FOLDER]);
  });
});

test('a lost request is sent again once the emptied Hebrew file is ten minutes old: the lost job is not coming back', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    gone(x);
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    x.w.ahead += 9 * 60_000;
    await x.turn();
    assert.equal(x.w.patches, 1);
    x.w.ahead += 61_000;
    await x.turn();
    assert.equal(x.w.patches, 2);
  });
});

test('a try that failed while a whole Hebrew file, written since the request, is on the disk ends as done, not failed: an earlier try made it; the count is forgotten for the new file and its folder is handed to the marks', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(245, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    // The Hebrew file is there, whole (245 cues of 245), and the job the line follows has failed on it.
    x.put(HE, cues(245, 'שלום'));
    Object.assign(x.w.jobs[0], { status: 'failed', job_name: 'Translated from EN to HE using Gemini', progress_message: "Gemini translation error: 'utf-8' codec can't decode byte 0xac in position 21243: invalid start byte" });
    await x.turn();
    assert.equal(x.record().phase, 'done');
    assert.deepEqual(x.w.scans, [FOLDER]);
    assert.ok(x.w.logs.some((l) => /its Hebrew file is on the disk, written since the request and whole \(245 cues of 245\)/.test(l)));
    const view = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
    assert.deepEqual([view.hebrew, view.job?.status === 'failed'], [true, false]);
  });
});

test('a try that failed and left a Hebrew file that is not whole says so, with how many of the lines it has, and what is there is still handed to the marks; a failure with no new file says what it said before', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(245, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.put(HE, cues(100, 'שלום'));
    Object.assign(x.w.jobs[0], { status: 'failed', job_name: 'Translated from EN to HE using Gemini', progress_message: 'Gemini translation error: the reply was cut' });
    await x.turn();
    assert.deepEqual([x.record().phase, x.record().reason, x.record().words], ['failed', 'translation_partial', '100/245']);
    assert.deepEqual(x.w.scans, [FOLDER]);
    const view = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();
    assert.deepEqual([view.job.status, view.job.message, view.job.words], ['failed', 'translation_partial', '100/245']);
  });
  // No Hebrew file written since the request (the emptied one only): failed, in the engine's words; the folder is
  // looked at all the same (whatever the end).
  const y = world();
  await clocked(y, async () => {
    y.put(EN, cues(245, 'Hello'), 3_600_000);
    const app = await y.start();
    await ask(app);
    await y.turn();
    Object.assign(y.w.jobs[0], { status: 'failed', job_name: 'Translated from EN to HE using Gemini', progress_message: 'Gemini translation error: quota' });
    await y.turn();
    assert.deepEqual([y.record().phase, y.record().reason], ['failed', 'failed_reason']);
    assert.deepEqual(y.w.scans, [FOLDER]);
  });
});

test('opening a title’s subtitles hands its folder over for a look at its marks, a film’s and an episode’s, and the answer does not wait for it', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(10, 'Hello'), 3_600_000);
    const app = await x.start();
    const film = await app.inject({ method: 'GET', url: '/api/subtitles/movie/12' });
    assert.equal(film.statusCode, 200);
    assert.equal(film.json().present.length, 1);
    await app.inject({ method: 'GET', url: '/api/subtitles/episode/9' });
    assert.deepEqual(x.w.looks, [`movie ${FOLDER}`, 'tv /data/TV/Made Up Harbour/Season 01']);
  });
});

// The second case of 17 November 2026, as the engine's own list showed it. Thirty seconds after the request the job's row
// was called "Extracted <path>" (the engine renames a job as it goes), the line took it for lost and sent a second
// translation beside it, and both ran for minutes.
const EXTRACTED = `Extracted ${EN}`;
const at = (x: ReturnType<typeof world>) => new Date(realNow() + x.w.ahead).toISOString().replace('Z', '000+00:00');
const look = async (app: Awaited<ReturnType<ReturnType<typeof world>['start']>>) => (await app.inject({ method: 'GET', url: '/api/subtitles/movie/12/translate' })).json();

test('a job the engine renames "Extracted …" thirty seconds in, then "Translating …", then "Translated …" is the same job all along: never counted lost, nothing sent beside it, and the percent is its own', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(902, 'Hello'), 3_600_000);
    x.w.born = { status: 'pending', progress_value: 0, progress_max: 0 };
    const app = await x.start();
    await ask(app);
    await x.turn();
    const job = x.w.jobs[0];
    x.w.ahead += 30_000;
    Object.assign(job, { status: 'running', job_name: EXTRACTED, progress_value: 300, progress_max: 902, last_run_time: at(x) });
    // Minutes under that name, as it was on the day.
    for (let i = 0; i < 24; i++) {
      await x.turn();
      x.w.ahead += 15_000;
    }
    assert.deepEqual([x.record().phase, x.record().lost, x.w.patches], ['started', undefined, 1]);
    assert.ok(!x.w.logs.some((l) => /lost the translation/.test(l)));
    let v = await look(app);
    assert.deepEqual([v.job.status, v.job.jobId, v.job.progress, v.job.max], ['running', 1, 300, 902]);
    Object.assign(job, { job_name: TR, progress_value: 600 });
    await x.turn();
    v = await look(app);
    assert.deepEqual([v.job.jobId, v.job.progress, v.job.max], [1, 600, 902]);
    x.put(HE, cues(902, 'שלום'));
    Object.assign(job, { status: 'completed', job_name: 'Translated from EN to HE using Gemini', progress_value: 902, last_run_time: at(x) });
    await x.turn();
    assert.deepEqual([x.record().phase, x.w.patches], ['done', 1]);
  });
});

test('a job first seen when the engine had already renamed it "Extracted …" is this request’s job: it is followed, and the request is not sent again a minute later', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    x.w.born = { job_name: EXTRACTED, progress_value: 0, progress_max: 300 };
    const app = await x.start();
    await ask(app);
    for (let i = 0; i < 8; i++) {
      await x.turn();
      x.w.ahead += 15_000;
    }
    assert.deepEqual([x.record().phase, (x.record() as { jobId?: number }).jobId, x.w.patches], ['started', 1, 1]);
  });
});

test('a renamed job whose text no longer names the title’s files is still the same job while its number and its start time are the ones remembered', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    x.w.born = { last_run_time: at(x) };
    await ask(app);
    await x.turn();
    Object.assign(x.w.jobs[0], { job_name: 'Extracted', progress_message: '' });
    for (let i = 0; i < 6; i++) {
      await x.turn();
      x.w.ahead += 15_000;
    }
    assert.deepEqual([x.record().phase, x.record().lost, x.w.patches], ['started', undefined, 1]);
  });
});

test('after the engine restarted, a stranger’s job under the same number (another start time, not this title’s files) is not this request’s: the request is counted lost and goes back into the line; and a number gone from the list is lost as before', async () => {
  for (const stranger of [true, false]) {
    const x = world();
    await clocked(x, async () => {
      x.put(EN, cues(100, 'Hello'), 3_600_000);
      const app = await x.start();
      x.w.born = { last_run_time: at(x) };
      await ask(app);
      await x.turn();
      x.w.ahead += 40_000;
      x.w.jobs.length = 0;
      if (stranger) x.w.jobs.push({ job_id: 1, job_name: 'Extracted /data/Movies/Other (2020)/Other.mkv', status: 'running', progress_value: 1, progress_max: 3, progress_message: '', last_run_time: at(x) });
      await x.turn();
      x.w.ahead += 21_000;
      await x.turn();
      assert.equal(x.record().lost, 1, stranger ? 'a stranger under the number' : 'the number gone');
      const v = await look(app);
      assert.doesNotMatch(v.job?.message ?? '', /Other/);
    });
  }
});

test('while a request’s job runs under the name "Extracted …", the engine is busy: another title’s translation waits in the line and is not sent beside it', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const other = '/data/TV/Made Up Harbour/Season 01/Made Up Harbour - S01E01.en.srt';
    x.put(other, cues(100, 'Hello'), 3_600_000);
    x.w.episodeSubs = [{ code2: 'en', path: other, forced: false, hi: false, file_size: 5000 }];
    const app = await x.start();
    await ask(app);
    await x.turn();
    Object.assign(x.w.jobs[0], { job_name: EXTRACTED });
    await app.inject({ method: 'POST', url: '/api/subtitles/episode/9/translate', payload: { title: 'Made Up Harbour' } });
    for (let i = 0; i < 6; i++) {
      await x.turn();
      x.w.ahead += 15_000;
    }
    assert.equal(x.w.patches, 1, 'a second translation was sent beside the first');
    x.w.jobs[0].status = 'completed';
    x.put(HE, cues(100, 'שלום'));
    await x.turn();
    await x.turn();
    assert.equal(x.w.patches, 2, 'the other title is sent once the engine is free');
  });
});

// Pass 2 (the independent check of 17 November 2026).
const failNow = (x: ReturnType<typeof world>) => Object.assign(x.w.jobs[0], { status: 'failed', job_name: 'Translated from EN to HE using Gemini', progress_message: 'Gemini translation error: quota' });

test('a Hebrew file older than the request is not this request’s: a try that failed beside it is failed, as before', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    // (Put there after the request was taken, with a time from before it: a copy that kept its old time.)
    x.put(HE, cues(100, 'שלום'), 600_000);
    failNow(x);
    await x.turn();
    assert.deepEqual([x.record().phase, x.record().reason], ['failed', 'failed_reason']);
  });
});

test('a Hebrew file the engine downloaded from a site since the request is not the translation’s own: a try that failed is failed as before, never "done" and never "stopped in the middle, delete it", whatever its number of lines', async () => {
  for (const n of [130, 80]) {
    const x = world();
    await clocked(x, async () => {
      x.put(EN, cues(100, 'Hello'), 3_600_000);
      x.w.history = [{ action: 5, subtitles_path: EN }];
      const app = await x.start();
      await ask(app);
      await x.turn();
      x.put(HE, cues(n, 'שלום'));
      x.w.history!.unshift({ action: 1, subtitles_path: HE });
      failNow(x);
      await x.turn();
      assert.deepEqual([x.record().phase, x.record().reason], ['failed', 'failed_reason'], `${n} cues`);
      assert.deepEqual(x.w.scans, [FOLDER], 'its folder is still handed to the marks');
    });
  }
});

test('when it cannot be told whether the Hebrew file written since the request is whole or whose it is, the record says just that: not done, not "stopped in the middle"; the file is still handed to the marks', async () => {
  const cases: [string, (x: ReturnType<typeof world>) => void][] = [
    ['an English source with no cue that can be counted', (x) => x.put(EN, 'x'.repeat(4000), 3_600_000)],
    ['the engine’s history did not answer', (x) => void (x.w.history = null)],
  ];
  for (const [what, make] of cases) {
    const x = world();
    await clocked(x, async () => {
      x.put(EN, cues(100, 'Hello'), 3_600_000);
      const app = await x.start();
      await ask(app);
      await x.turn();
      make(x);
      x.put(HE, cues(100, 'שלום'));
      failNow(x);
      await x.turn();
      assert.deepEqual([x.record().phase, x.record().reason], ['failed', 'translation_unchecked'], what);
      assert.deepEqual(x.w.scans, [FOLDER], what);
    });
  }
});

test('a Hebrew file whose lines end in a bare carriage return is counted by its cues, not as one', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.put(HE, cues(100, 'שלום').replace(/\n/g, '\r'));
    failNow(x);
    await x.turn();
    assert.equal(x.record().phase, 'done');
  });
});

test('a lost request waits its ten minutes whether or not the engine lists the file its job emptied, and the window says why it waits', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    x.w.hideEmptied = true;
    const app = await x.start();
    x.w.born = { last_run_time: at(x) };
    await ask(app);
    await x.turn();
    gone(x);
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    // (What was remembered of the lost job goes with it: its number and its start time.)
    assert.deepEqual([x.record().lost, x.record().jobId, x.record().jobRun], [1, null, undefined]);
    for (let i = 0; i < 8; i++) {
      x.w.ahead += 60_000;
      await x.turn();
    }
    assert.equal(x.w.patches, 1);
    const v = await look(app);
    assert.deepEqual([v.job.status, v.job.message], ['queued', 'lost_waiting']);
    x.w.ahead += 121_000;
    await x.turn();
    assert.equal(x.w.patches, 2);
  });
});

test('a lost request that waits its ten minutes does not hold the line: another title’s translation is sent meanwhile', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const other = '/data/TV/Made Up Harbour/Season 01/Made Up Harbour - S01E01.en.srt';
    x.put(other, cues(100, 'Hello'), 3_600_000);
    x.w.episodeSubs = [{ code2: 'en', path: other, forced: false, hi: false, file_size: 5000 }];
    const app = await x.start();
    await ask(app);
    await x.turn();
    gone(x);
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    assert.equal(x.record().lost, 1);
    await app.inject({ method: 'POST', url: '/api/subtitles/episode/9/translate', payload: { title: 'Made Up Harbour' } });
    x.w.ahead += 15_000;
    await x.turn();
    await x.turn();
    assert.equal(x.w.patches, 2, 'the other title waited behind the lost one');
    assert.match(x.w.jobs.at(-1)!.progress_message ?? '', /Made Up Harbour/);
    assert.equal(x.record().phase, 'queued');
  });
});

test('a row under the request’s number that is not named like a translation is its own only while it runs: a stranger’s re-time of this title’s file that ended, or failed, is a lost job — back into the line, never "too short", never the stranger’s words', async () => {
  for (const end of ['completed', 'failed']) {
    const x = world();
    await clocked(x, async () => {
      x.put(EN, cues(100, 'Hello'), 3_600_000);
      const app = await x.start();
      x.w.born = { last_run_time: at(x) };
      await ask(app);
      await x.turn();
      assert.ok(x.record().jobRun);
      // The engine restarted: number 1 is now its re-time of this title's English file.
      x.w.ahead += 40_000;
      x.w.jobs.length = 0;
      x.w.jobs.push({ job_id: 1, job_name: `Syncing ${EN}`, status: end, progress_value: 7, progress_max: 50, progress_message: end === 'failed' ? 'ffmpeg failed: no audio' : '', last_run_time: at(x) });
      await x.turn();
      x.w.ahead += 21_000;
      await x.turn();
      // Lost, and (the engine plainly started again) sent once more at once: a new job, followed.
      assert.deepEqual([x.record().lost, x.record().reason, x.w.patches, x.record().jobId], [1, undefined, 2, 2], end);
      assert.ok(!x.w.logs.some((l) => /failed/.test(l)), end);
    });
  }
});

test('another video of the same folder whose name begins with this one’s and a dot is not this title’s file: its job under the number is a stranger’s, and its translation is not followed as this title’s', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.w.ahead += 40_000;
    x.w.jobs.length = 0;
    x.w.jobs.push({ job_id: 1, job_name: `Extracted ${FOLDER}/Tarn.II.mkv`, status: 'running', progress_value: 1, progress_max: 3, progress_message: `${FOLDER}/Tarn.II.en.srt` });
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    assert.equal(x.record().lost, 1);
  });
});

test('a job the engine calls "Extracted …" and still runs counts as a translation for the gate: a request made meanwhile waits in the line and is not sent beside it', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    // Begun in the engine's own screens, already renamed.
    x.w.jobs.push({ job_id: 7, job_name: 'Extracted /data/Movies/Other (2020)/Other.mkv', status: 'running', progress_value: 0, progress_max: 300, progress_message: '/data/Movies/Other (2020)/Other.en.srt' });
    x.w.nextId = 8;
    const app = await x.start();
    await ask(app);
    for (let i = 0; i < 6; i++) {
      await x.turn();
      x.w.ahead += 15_000;
    }
    assert.deepEqual([x.w.patches, x.record().phase], [0, 'queued']);
    x.w.jobs[0].status = 'completed';
    await x.turn();
    assert.equal(x.w.patches, 1);
  });
});

test('a job lost because the engine plainly started again (an empty list, or a stranger under the job’s number) is sent again at its next turn, with no ten minutes of waiting: the job died with the engine', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.w.jobs.length = 0;
    x.w.nextId = 1;
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    await x.turn();
    assert.deepEqual([x.record().lost, x.w.patches], [1, 2]);
  });
});

test('a job missing from a list that still holds the jobs listed before the request is not taken for an engine that started again: the request waits its ten minutes; one whose list numbers start below those is sent again at its next turn', async () => {
  for (const restarted of [false, true]) {
    const x = world();
    await clocked(x, async () => {
      x.put(EN, cues(100, 'Hello'), 3_600_000);
      // Before the request the engine lists jobs up to 137; the request's job is 138.
      for (let n = 130; n <= 137; n++) x.w.jobs.push({ job_id: n, job_name: 'Synced movies with Radarr', status: 'completed', progress_value: 1, progress_max: 1 });
      x.w.nextId = 138;
      const app = await x.start();
      await ask(app);
      await x.turn();
      assert.equal(x.record().jobId, 138);
      x.w.jobs = restarted ? [{ job_id: 1, job_name: 'Synced series with Sonarr', status: 'completed', progress_value: 1, progress_max: 1 }] : x.w.jobs.filter((j) => j.job_id !== 138);
      if (restarted) x.w.nextId = 2;
      await x.turn();
      x.w.ahead += 21_000;
      await x.turn();
      await x.turn();
      assert.deepEqual([x.record().lost, x.w.patches], [1, restarted ? 2 : 1], restarted ? 'restarted' : 'merely missing');
    });
  }
});

test('a row under the request’s number with the very start time remembered, but ended under another name, is not the translation’s end: lost, and back in the line', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    const app = await x.start();
    x.w.born = { last_run_time: at(x) };
    await ask(app);
    await x.turn();
    const run = x.record().jobRun;
    assert.ok(run);
    x.w.jobs.length = 0;
    x.w.jobs.push({ job_id: 1, job_name: 'Synced movies with Radarr', status: 'completed', progress_value: 1, progress_max: 1, last_run_time: run });
    await x.turn();
    x.w.ahead += 21_000;
    await x.turn();
    assert.deepEqual([x.record().lost, x.record().reason], [1, undefined]);
  });
});

test('a lost request that finds a Hebrew file the engine downloaded since the request is not "done" by it: a Hebrew subtitle is there, and nothing is sent over it', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    x.w.history = [];
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.w.jobs.length = 0;
    x.w.nextId = 1;
    await x.turn();
    x.w.ahead += 21_000;
    // The engine downloaded a Hebrew subtitle meanwhile.
    x.put(HE, cues(100, 'שלום'));
    x.w.history!.unshift({ action: 1, subtitles_path: HE });
    await x.turn();
    await x.turn();
    assert.deepEqual([x.record().phase, x.record().reason, x.w.patches], ['failed', 'hebrew_present', 1]);
  });
});

test('a job’s text names this title’s file only when the whole file name follows the video’s: its video, or a subtitle file with a language, a kind or a number; not another video that begins alike, nor another kind of file', async () => {
  const { namesOwnFile } = await import('../src/engines/gemini.ts');
  const stem = `${FOLDER}/Tarn.`;
  const yes = ['Tarn.mkv', 'Tarn.en.srt', 'Tarn.en.hi.srt', 'Tarn.he.forced.srt', 'Tarn.2.he.srt', 'Tarn.pt-BR.srt', 'Tarn.srt'];
  const no = ['Tarn.II.mkv', 'Tarn.II.en.srt', 'Tarn.nfo', 'Tarn.en.txt', 'Tarn.Extended.mkv', 'Tarnished.mkv'];
  for (const n of yes) assert.equal(namesOwnFile(`Translating from EN to HE using Gemini — ${FOLDER}/${n}`, stem), true, n);
  for (const n of no) assert.equal(namesOwnFile(`Extracted ${FOLDER}/${n}`, stem), false, n);
});

// The re-check of pass 2: which rows of the engine's history are downloads, and of which file.
const OTHER_HE = `${FOLDER}/Tarn.Extended.he.srt`;

test('the engine’s own rows for this title — its translation (act 6), a re-time (act 5) — and a new English download do not make the new Hebrew file a download: a try that failed over it, whole, is still done', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    x.w.history = [{ action: 1, subtitles_path: EN }];
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.put(HE, cues(100, 'שלום'));
    x.w.history!.unshift({ action: 6, subtitles_path: HE }, { action: 5, subtitles_path: HE }, { action: 1, subtitles_path: EN });
    failNow(x);
    await x.turn();
    assert.equal(x.record().phase, 'done');
  });
});

test('a download of another file in the same folder since the request is not this Hebrew file’s: a try that failed over it, whole, is still done', async () => {
  const x = world();
  await clocked(x, async () => {
    x.put(EN, cues(100, 'Hello'), 3_600_000);
    x.w.history = [];
    const app = await x.start();
    await ask(app);
    await x.turn();
    x.put(HE, cues(100, 'שלום'));
    x.w.history!.unshift({ action: 1, subtitles_path: OTHER_HE });
    failNow(x);
    await x.turn();
    assert.equal(x.record().phase, 'done');
  });
});

test('a download of the Hebrew file since the request is seen whatever order the engine sends its history in: newest first or oldest first', async () => {
  for (const newestFirst of [true, false]) {
    const x = world();
    await clocked(x, async () => {
      x.put(EN, cues(100, 'Hello'), 3_600_000);
      // Before the request: an English download and an older download of the same Hebrew name.
      x.w.history = [{ action: 1, subtitles_path: EN }, { action: 3, subtitles_path: HE }];
      const app = await x.start();
      await ask(app);
      await x.turn();
      x.put(HE, cues(130, 'שלום'));
      const row = { action: 1, subtitles_path: HE };
      if (newestFirst) x.w.history!.unshift(row);
      else x.w.history!.push(row);
      failNow(x);
      await x.turn();
      assert.deepEqual([x.record().phase, x.record().reason], ['failed', 'failed_reason'], newestFirst ? 'newest first' : 'oldest first');
    });
  }
});
