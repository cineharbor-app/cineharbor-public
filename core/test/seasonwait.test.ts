// "Put N files in place" while the shows engine is at work for those episodes (Dec 5): the owner's OK is kept as a
// waiting request (engines/seasonwait.ts), said in plain words (which episode is downloading, until when), and carried
// out by the season's own tick once the engine is free, after the season is planned again. The stand-in engine does
// what Sonarr 4.0.20 does with a file sent from outside the series' folder (see placeseason.test.ts). Titles made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seasonwait-'));
const { seasonProposal, seasonTick, seasonPlaceReport, SEASON_PLACE_KEY, realDisk } = await import('../src/engines/placeseason.ts');
const { seasonConfirmOrWait, seasonWaitCancel, seasonWaitLine, seasonWaitReport, waitViews, SEASON_WAIT_KEY, WAIT_MS } = await import('../src/engines/seasonwait.ts');
const { HttpError } = await import('../src/engines/http.ts');

const SERIES = '/data/TV/Harbor Lights (2004) {tvdb-9}';
const SEASON_DIR = `${SERIES}/Season 01`;
const TITLES = ['Low Tide', 'Salt Road', 'The Breakwater', 'Signal Fire', 'Fog Bank', 'Night Crossing'];
const lib = (n: number, title: string) => `${SEASON_DIR}/Harbor Lights (2004) - S01E${String(n).padStart(2, '0')} - ${title} [WEBDL-1080p].mkv`;
const scene = (n: number, t: string) => `Harbor.Lights.S01E${String(n).padStart(2, '0')}.${t.replace(/ /g, '.')}.WEB-DL.x264-GRP`;

type Ep = { id: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number };
type File = { id: number; seasonNumber: number; path: string; relativePath: string; size: number; sceneName: string | null; quality: unknown; languages: unknown[] };
type QueueRecord = { id: number; seriesId: number; episodeId: number; downloadId: string; timeleft?: string; estimatedCompletionTime?: string; size?: number; sizeleft?: number; trackedDownloadState?: string };

/**
 * E02 holds "The Breakwater" (E03's story), E03 holds "Signal Fire" (E04's), E04 has no file: two files to move, to E03
 * and E04. E01, E05 and E06 are right where they are.
 */
function world() {
  const root = fs.mkdtempSync(path.join(process.env.CINEHARBOR_DATA_DIR!, 'disk-'));
  const host = (p: string) => (p === '/data' || p.startsWith('/data/') ? path.join(root, p.slice('/data'.length)) : null);
  const eps: Ep[] = TITLES.map((t, i) => ({ id: 200 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: false, episodeFileId: 0 }));
  const files: File[] = [];
  const add = (id: number, at: number, holds: string, size: number) => {
    const p = lib(at, TITLES[at - 1]);
    files.push({ id, seasonNumber: 1, path: p, relativePath: path.posix.relative(SERIES, p), size, sceneName: holds, quality: { quality: { id: 3, name: 'WEBDL-1080p' } }, languages: [{ id: 1 }] });
    Object.assign(eps[at - 1], { hasFile: true, episodeFileId: id });
    fs.mkdirSync(path.dirname(host(p)!), { recursive: true });
    fs.writeFileSync(host(p)!, Buffer.alloc(size, id));
  };
  add(21, 1, scene(1, 'Low Tide'), 21);
  add(22, 2, scene(3, 'The Breakwater'), 22);
  add(23, 3, scene(4, 'Signal Fire'), 23);
  add(25, 5, scene(5, 'Fog Bank'), 25);
  add(26, 6, scene(6, 'Night Crossing'), 26);
  const posts: { name: string; files?: { path: string; episodeIds: number[] }[] }[] = [];
  const state = { silent: false, commands: [] as { id: number; name: string; status: string; body: unknown }[], queue: [] as QueueRecord[] };
  let nextFile = 60;
  const runImport = (body: { files: { path: string; episodeIds: number[] }[] }) => {
    for (const f of body.files) {
      const src = host(f.path)!;
      if (!fs.existsSync(src)) continue;
      for (const id of f.episodeIds) {
        const e = eps.find((x) => x.id === id)!;
        const old = files.find((x) => x.id === e.episodeFileId);
        if (old) {
          if (fs.existsSync(host(old.path)!)) fs.rmSync(host(old.path)!);
          files.splice(files.indexOf(old), 1);
          Object.assign(e, { hasFile: false, episodeFileId: 0 });
        }
      }
      const first = eps.find((x) => x.id === f.episodeIds[0])!;
      const dest = lib(first.episodeNumber, first.title);
      const size = fs.statSync(src).size;
      fs.renameSync(src, host(dest)!);
      const id = nextFile++;
      files.push({ id, seasonNumber: 1, path: dest, relativePath: path.posix.relative(SERIES, dest), size, sceneName: null, quality: null, languages: [] });
      for (const eid of f.episodeIds) Object.assign(eps.find((x) => x.id === eid)!, { hasFile: true, episodeFileId: id });
    }
  };
  const engine = {
    get: async (p: string) => {
      if (state.silent) throw new Error('timeout');
      if (p === '/series/9') return { title: 'Harbor Lights', year: 2004, path: SERIES };
      if (p === '/episode?seriesId=9') return eps.map((e) => ({ ...e }));
      if (p === '/episodefile?seriesId=9') return files.map((f) => ({ ...f }));
      if (p.startsWith('/history/series?seriesId=9')) return [];
      if (p.startsWith('/queue')) return { records: state.queue.map((r) => ({ ...r })) };
      if (p === '/command') return state.commands;
      const m = /^\/command\/(\d+)$/.exec(p);
      if (m) {
        const c = state.commands.find((x) => x.id === Number(m[1]));
        if (!c) throw new HttpError(404, 'not found', p);
        return c;
      }
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      if (state.silent) throw new Error('timeout');
      posts.push(body);
      const c = { id: 70 + state.commands.length + 1, name: (body as { name: string }).name, status: 'started', body };
      state.commands.push(c);
      return { id: c.id };
    },
    delete: async () => {},
  };
  const m = new Map<string, unknown>();
  const store = { m, get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  // Plex shows the files where the shows engine has them (shifted).
  const plex = async () => [1, 2, 3, 4, 5, 6].map((i) => ({ season: 1, index: i, title: TITLES[i - 1], sizes: [20 + i] }));
  let clock = Date.parse('2026-12-05T18:00:00Z');
  const logs: string[] = [];
  let busy: string | null = null;
  const deps = { engine: engine as never, store, hostPath: host, plex, scan: async () => {}, log: (x: string) => void logs.push(x), disk: realDisk, now: () => clock, busy: () => busy };
  const engineWorks = () => {
    for (const c of state.commands.filter((x) => x.status === 'started')) {
      if (c.name === 'ManualImport') runImport(c.body as never);
      c.status = 'completed';
    }
  };
  /** A download of E04 comes in: the engine imports it into E04 and it leaves the queue. */
  const downloadArrives = () => {
    const p = lib(4, 'Signal Fire').replace('WEBDL-1080p', 'HDTV-720p');
    fs.writeFileSync(host(p)!, Buffer.alloc(44, 9));
    files.push({ id: 44, seasonNumber: 1, path: p, relativePath: path.posix.relative(SERIES, p), size: 44, sceneName: scene(4, 'Signal Fire'), quality: null, languages: [] });
    Object.assign(eps[3], { hasFile: true, episodeFileId: 44 });
    state.queue = [];
  };
  return {
    root, host, eps, files, posts, state, store, deps, logs, engineWorks, downloadArrives,
    tick: (ms: number) => void (clock += ms),
    now: () => clock,
    setBusy: (b: string | null) => void (busy = b),
  };
}
const sendPaths = async (w: ReturnType<typeof world>) => {
  const a = await seasonProposal(w.deps, 9, 1);
  assert.ok(a.ok && a.source === 'library');
  return a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
};
/** E04 downloading in the shows engine's queue: 79 % in, about 20 minutes left. */
const downloading = (w: ReturnType<typeof world>) => {
  w.state.queue = [{ id: 1, seriesId: 9, episodeId: 204, downloadId: 'AB'.repeat(20), timeleft: '00:20:13', estimatedCompletionTime: new Date(w.now() + 20 * 60_000 + 13_000).toISOString(), size: 1000, sizeleft: 210, trackedDownloadState: 'downloading' }];
};
type Wait = { phase: string; end?: string; why?: string; paths: string[]; until: number };
const waitOf = (w: ReturnType<typeof world>) => (w.store.get<Wait[]>(SEASON_WAIT_KEY) ?? [])[0];
const onDisk = (w: ReturnType<typeof world>, paths: string[]) => paths.every((p) => fs.existsSync(w.host(p)!));

test('an OK refused because a target episode is downloading says which one and when it should end, and is kept as a waiting request', async () => {
  const w = world();
  const paths = await sendPaths(w);
  assert.equal(paths.length, 2);
  downloading(w);
  const a = await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  assert.ok(a.ok && 'waiting' in a && a.waiting);
  assert.equal(a.waiting.phase, 'waiting');
  assert.equal(a.waiting.files, 2);
  assert.deepEqual(a.waiting.downloads.map((d) => [d.season, d.number, d.minutesLeft, d.state]), [[1, 4, 20, 'downloading']]);
  assert.equal(a.waiting.downloads[0].progress, 0.79);
  assert.equal(a.waiting.engine, false);
  assert.equal(a.waiting.until, w.now() + WAIT_MS);
  // Nothing moved; the request is saved for exactly the files the sheet showed.
  assert.ok(onDisk(w, paths));
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  assert.deepEqual([waitOf(w).phase, waitOf(w).paths], ['waiting', paths]);
});

test("the engine's own work (adding downloads to the library) is said as such, and waited for too", async () => {
  const w = world();
  const paths = await sendPaths(w);
  w.state.commands.push({ id: 5, name: 'DownloadedEpisodesScan', status: 'started', body: {} });
  const a = await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  assert.ok(a.ok && 'waiting' in a && a.waiting);
  assert.deepEqual([a.waiting.engine, a.waiting.downloads], [true, []]);
  // The engine done: the tick puts the files in place by itself, with no second tap.
  w.state.commands[0].status = 'completed';
  await seasonTick(w.deps);
  assert.deepEqual([waitOf(w).phase, waitOf(w).end], ['ended', 'started']);
  assert.equal(w.store.get<{ phase: string }[]>(SEASON_PLACE_KEY)![0].phase, 'sent');
  w.engineWorks();
  await seasonTick(w.deps);
  assert.equal(w.store.get<{ phase: string }[]>(SEASON_PLACE_KEY)![0].phase, 'done');
  assert.equal(fs.readFileSync(w.host(lib(3, 'The Breakwater'))!)[0], 22);
  assert.equal(fs.readFileSync(w.host(lib(4, 'Signal Fire'))!)[0], 23);
});

test('once the download is gone from the queue and the season is as it was, the tick carries out the OK', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  // Still downloading: the tick moves nothing, and the words follow the queue (less time left now).
  w.tick(10 * 60_000);
  w.state.queue[0].timeleft = '00:10:05';
  w.state.queue[0].estimatedCompletionTime = new Date(w.now() + 10 * 60_000 + 5_000).toISOString();
  await seasonTick(w.deps);
  assert.equal(waitOf(w).phase, 'waiting');
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  assert.equal(waitViews(w.store, 9, w.now())[0].downloads[0].minutesLeft, 10);
  // The download failed and left the queue (nothing came into E04): the plan is the same, so the files go.
  w.state.queue = [];
  await seasonTick(w.deps);
  assert.deepEqual([waitOf(w).phase, waitOf(w).end], ['ended', 'started']);
  assert.equal(w.posts.filter((p) => p.name === 'ManualImport').length, 1);
  assert.ok(seasonPlaceReport(w.store.get).length > 0);
});

test('a download that came into a target while waiting changes the plan: nothing moves, and the request ends as "changed"', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  w.downloadArrives();
  await seasonTick(w.deps);
  assert.deepEqual([waitOf(w).phase, waitOf(w).end], ['ended', 'changed']);
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  assert.equal(w.posts.length, 0);
  assert.ok(onDisk(w, paths));
  const v = waitViews(w.store, 9, w.now())[0];
  assert.deepEqual([v.phase, v.end], ['ended', 'changed']);
});

test('a request waits at most its limit, then ends saying what it waited for; State now marks one nothing ended', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  w.tick(WAIT_MS - 60_000);
  await seasonTick(w.deps);
  assert.equal(waitOf(w).phase, 'waiting');
  assert.deepEqual(seasonWaitLine(w.store.get, w.now()).broken, []);
  w.tick(2 * 60_000);
  // A wait nothing ends (the tick runs only while the engines are ready): State now says so.
  assert.ok(seasonWaitLine(w.store.get, w.now() + 60 * 60_000).broken.some((b) => /Harbor Lights.*S01.*still waiting/.test(b)));
  await seasonTick(w.deps);
  assert.deepEqual([waitOf(w).phase, waitOf(w).end, waitOf(w).why], ['ended', 'expired', 'downloading']);
  assert.ok(onDisk(w, paths));
  assert.equal(w.store.get(SEASON_PLACE_KEY), null);
  assert.deepEqual(seasonWaitLine(w.store.get, w.now()).broken, []);
  assert.match(seasonWaitReport(w.store.get), /Harbor Lights.*S01.*expired/);
});

test('"Do not wait" ends the request, and the tick then moves nothing', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  assert.deepEqual(seasonWaitCancel(w.store, 9, 1, w.now()), { ok: true });
  assert.deepEqual(seasonWaitCancel(w.store, 9, 1, w.now()), { ok: false, why: 'gone' });
  w.state.queue = [];
  await seasonTick(w.deps);
  assert.deepEqual([waitOf(w).phase, waitOf(w).end], ['ended', 'cancelled']);
  assert.equal(w.posts.length, 0);
  assert.ok(onDisk(w, paths));
});

test('while somebody watches, a waiting request moves nothing, and says why it still waits', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  w.state.queue = [];
  w.setBusy('viewing_now');
  await seasonTick(w.deps);
  assert.equal(waitOf(w).phase, 'waiting');
  assert.equal(waitViews(w.store, 9, w.now())[0].blocked, 'viewing_now');
  assert.equal(w.posts.length, 0);
  w.setBusy(null);
  await seasonTick(w.deps);
  assert.equal(waitOf(w).end, 'started');
});

test('one waiting request per show: the same OK again answers "already", another season of the show is refused', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  const again = await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  assert.ok(again.ok && 'waiting' in again && again.already);
  assert.deepEqual(await seasonConfirmOrWait(w.deps, 9, 2, ['/data/x.mkv'], [], []), { ok: false, why: 'waiting_other' });
  assert.equal((w.store.get<Wait[]>(SEASON_WAIT_KEY) ?? []).length, 1);
});

test('a try cut by a restart: a run it started is followed as the run; with none, the request waits again', async () => {
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  // As a restart left it: "trying", in no process now, and no run started.
  const left = w.store.get<(Wait & { phaseAt: number })[]>(SEASON_WAIT_KEY)!;
  left[0].phase = 'trying';
  left[0].phaseAt = w.now();
  w.store.set(SEASON_WAIT_KEY, left);
  await seasonTick(w.deps);
  assert.equal(waitOf(w).phase, 'waiting');
  // Free now: tried, and started.
  w.state.queue = [];
  await seasonTick(w.deps);
  assert.equal(waitOf(w).end, 'started');
  // The same again, with the run already saved before the restart: the request ends as started, nothing sent twice.
  const again = w.store.get<(Wait & { phaseAt: number })[]>(SEASON_WAIT_KEY)!;
  Object.assign(again[0], { phase: 'trying', end: undefined, phaseAt: w.now() - 1000 });
  w.store.set(SEASON_WAIT_KEY, again);
  await seasonTick(w.deps);
  assert.equal(waitOf(w).end, 'started');
  assert.equal(w.posts.filter((p) => p.name === 'ManualImport').length, 1);
});

test('the routes: the OK answers with the waiting request, the season says it, and "Do not wait" ends it', async () => {
  const Fastify = (await import('fastify')).default;
  const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  const app = Fastify();
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: w.deps.engine, radarr: w.deps.engine }) } as never, state: w.store, season: () => w.deps as never });
  const ok = await app.inject({ method: 'POST', url: '/api/show/9/place', payload: { season: 1, paths } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().waiting.downloads[0].number, 4);
  const shifted = (await app.inject({ method: 'GET', url: '/api/show/9/shifted' })).json();
  assert.equal(shifted.waits[0].season, 1);
  assert.equal(shifted.waits[0].phase, 'waiting');
  const cancel = await app.inject({ method: 'POST', url: '/api/show/9/place/wait/cancel', payload: { season: 1 } });
  assert.deepEqual(cancel.json(), { ok: true });
  assert.equal((await app.inject({ method: 'POST', url: '/api/show/9/place/wait/cancel', payload: { season: 1 } })).statusCode, 404);
  await app.close();
});

test("the season's words say which episode is downloading, about how long is left, that the files go by themselves, and how it ended", async () => {
  const { busyWords, waitLines, waitToast } = await import('../../web/src/seasonwait.ts');
  const dicts = { en: (await import('../../web/src/i18n/en.ts')).default, he: (await import('../../web/src/i18n/he.ts')).default } as unknown as Record<string, Record<string, unknown>>;
  const tOf = (d: Record<string, unknown>) => (key: string, vars: Record<string, unknown> = {}) => {
    const s = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], d);
    if (typeof s !== 'string') throw new Error(`no words for ${key}`);
    return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k]));
  };
  const plain = (s: string) => s.replace(/[⁦-⁩]/g, '');
  const base = { season: 1, at: 0, phase: 'waiting' as const, until: 6 * 3_600_000, files: 3, bring: 0, engine: false, blocked: null, end: null, why: null, endedAt: null };
  const dl = { ...base, downloads: [{ season: 1, number: 22, minutesLeft: 20, progress: 0.79, state: 'downloading' as const }] };
  const en = tOf(dicts.en);
  assert.equal(plain(busyWords(dl, en)), 'Episode 22 of this season is downloading now (about 20 minutes left). The files stay where they are.');
  assert.equal(plain(busyWords({ ...base, engine: true, downloads: [] }, en)), 'The download program is adding downloads to the library right now. The files stay where they are.');
  assert.match(plain(waitToast(dl, en)), /put in place by themselves/);
  const line = waitLines(dl, en, () => '00:00')!;
  assert.equal(plain(line.text), 'Waiting for episode 22 to finish downloading (about 20 minutes left), then the 3 files are put in place by themselves.');
  assert.equal(line.cancel, true);
  assert.equal(plain(waitLines({ ...dl, downloads: [{ ...dl.downloads[0], minutesLeft: null }] }, en, () => '')!.text), 'Waiting for episode 22 to finish downloading (79% downloaded), then the 3 files are put in place by themselves.');
  assert.equal(plain(waitLines({ ...dl, phase: 'ended', end: 'changed' }, en, () => '')!.text), 'The season changed while waiting (a download came in), so nothing was moved. Open the season to see the new plan.');
  assert.match(plain(waitLines({ ...dl, phase: 'ended', end: 'expired', why: 'downloading' }, en, () => '')!.text), /6 hours.*episode 22/);
  // Every sentence exists in both languages.
  for (const d of Object.values(dicts)) {
    const t = tOf(d);
    for (const v of [dl, { ...dl, downloads: [dl.downloads[0], { ...dl.downloads[0], number: 23 }] }, { ...base, downloads: [] }, { ...dl, downloads: [{ ...dl.downloads[0], state: 'stuck' as const }] }, { ...dl, downloads: [{ ...dl.downloads[0], state: 'adding' as const }] }, { ...dl, blocked: 'viewing_now' }, { ...dl, blocked: 'engine_silent' }, { ...dl, phase: 'trying' as const }]) {
      waitToast(v, t);
      waitLines(v, t, () => '');
    }
    for (const [end, why] of [['cancelled', null], ['changed', null], ['failed', 'move_failed'], ['expired', 'downloading'], ['expired', 'engine'], ['expired', 'viewing_now'], ['expired', 'engine_silent']] as const) waitLines({ ...dl, phase: 'ended', end, why }, t, () => '');
    t('place.season.wait.cancel');
    t('place.season.wait.other');
    t('place.season.wait.tooLate');
    t('place.season.wait.home');
  }
});

test("Home's card of the download a waiting OK waits for counts its files; once the request ended, none", async () => {
  const { waitingFor } = await import('../src/engines/seasonwait.ts');
  const w = world();
  const paths = await sendPaths(w);
  downloading(w);
  await seasonConfirmOrWait(w.deps, 9, 1, paths, [], []);
  assert.equal(waitingFor(w.store, 9, 204), 2);
  assert.equal(waitingFor(w.store, 9, 203), 0);
  assert.equal(waitingFor(w.store, 8, 204), 0);
  seasonWaitCancel(w.store, 9, 1, w.now());
  assert.equal(waitingFor(w.store, 9, 204), 0);
});
