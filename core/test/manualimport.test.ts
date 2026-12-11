import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-manualimport-'));
const { confirm, episodesInName, manualLife, manualNotDone, manualSent, proposal, MANUAL_KEY, MANUAL_MS } = await import('../src/engines/manualimport.ts');
const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
const { ArrClient } = await import('../src/engines/arr.ts');
const { libraryRoutes } = await import('../src/routes/library.ts');

// "Needs your decision" with a real decision (Nov 19): a whole-season pack, downloaded, that the shows engine would not
// import ("Found matching series via grab history, but release was matched to series by ID. Automatic import is not
// possible."). "Add to the library" shows the match per file and, on the owner's OK, sends the engine's manual import
// for exactly those files, as a Copy (hardlinked): the pack may be from a private site and still seeding.

const H = 'c3'.repeat(20);
const MATCHED = 'Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible.';
const EPS = Array.from({ length: 8 }, (_, n) => ({ id: 500 + n + 1, seasonNumber: 1, episodeNumber: n + 1, title: `Part ${n + 1}` }));
const DIR = '/data/.downloads/tv/Cedar.Hill.S01.2160p.WEB-DL.DDP5.1.H.265-GRP';
const file = (n: number, o: Record<string, unknown> = {}) => ({
  path: `${DIR}/Cedar.Hill.S01E0${n}.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv`,
  relativePath: `Cedar.Hill.S01E0${n}.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv`,
  size: 8.4e9,
  episodes: [],
  quality: { quality: { id: 18, name: 'WEBDL-2160p' } },
  languages: [{ id: 1, name: 'English' }],
  releaseGroup: 'GRP',
  indexerFlags: 0,
  rejections: [{ reason: MATCHED, type: 'permanent' }],
  ...o,
});
const queueRecs = () => EPS.map((e) => ({ id: 900 + e.episodeNumber, downloadId: H.toUpperCase(), seriesId: 12, episodeId: e.id, trackedDownloadState: 'importBlocked', title: 'Cedar.Hill.S01.2160p.WEB-DL.DDP5.1.H.265-GRP' }));

function sonarr(o: { queue?: unknown[] | null; look?: unknown[] | null; postFails?: boolean } = {}) {
  const calls: string[] = [];
  const posts: unknown[] = [];
  return {
    calls,
    posts,
    get: async (p: string) => {
      calls.push(`GET ${p}`);
      if (p.startsWith('/queue')) return o.queue === null ? Promise.reject(new Error('timeout')) : { records: o.queue ?? queueRecs() };
      if (p.startsWith('/manualimport')) return o.look === null ? Promise.reject(new Error('timeout')) : (o.look ?? [...EPS.map((e) => file(e.episodeNumber)), file(9, { path: `${DIR}/Sample/cedar.hill.s01e01.sample.mkv`, relativePath: 'Sample/cedar.hill.s01e01.sample.mkv', size: 4e7 })]);
      if (p === '/episode?seriesId=12') return EPS;
      if (p === '/series/12') return { title: 'Cedar Hill' };
      throw new Error(`unexpected ${p}`);
    },
    post: async (p: string, body: unknown) => {
      calls.push(`POST ${p}`);
      posts.push(body);
      if (o.postFails) throw new Error('HTTP 500');
      return { id: 77 };
    },
  };
}
const store = () => {
  const m = new Map<string, string>();
  return { m, get: <T>(k: string) => (m.has(k) ? (JSON.parse(m.get(k)!) as T) : null), set: (k: string, v: unknown) => void m.set(k, JSON.stringify(v)) };
};
const all = () => EPS.map((e) => ({ path: file(e.episodeNumber).path, episodeIds: [e.id] }));

test('a whole-season pack the engine would not import gets one line per file: S01E01 to its file, from the name, the sample left out', async () => {
  const s = sonarr();
  const a = await proposal(s as never, 'tv', H);
  assert.ok(a.ok);
  assert.equal(a.proposal.title, 'Cedar Hill');
  assert.equal(a.proposal.files.length, 8);
  for (const [n, f] of a.proposal.files.entries()) {
    assert.deepEqual(f.episodes, [{ id: 501 + n, season: 1, number: n + 1, title: `Part ${n + 1}` }]);
    // The match rejection is the decision the owner makes here: not a refusal.
    assert.equal(f.refused, null);
  }
  // The show is the queue record's, never the page's.
  // The download as the engine itself spells it (in capitals), and no show: asked with a show, the shows engine lists that
  // show's files in the library instead of the download's (see the test of its version 4 below).
  assert.ok(s.calls.includes(`GET /manualimport?downloadId=${H.toUpperCase()}&filterExistingFiles=false`));
});

test('the owner\'s OK sends one manual import as Copy, never Move, with the show and each file\'s episode', async () => {
  const s = sonarr();
  const st = store();
  const a = await confirm(s as never, st, 'tv', H, all(), () => {});
  assert.deepEqual(a, { ok: true, files: 8 });
  assert.equal(s.posts.length, 1);
  const body = s.posts[0] as { name: string; importMode: string; files: Record<string, unknown>[] };
  assert.equal(body.name, 'ManualImport');
  assert.equal(body.importMode, 'Copy');
  assert.deepEqual(body.files[0], { path: file(1).path, quality: file(1).quality, languages: file(1).languages, releaseGroup: 'GRP', indexerFlags: 0, downloadId: H.toUpperCase(), seriesId: 12, episodeIds: [501], releaseType: 'singleEpisode' });
  assert.deepEqual(body.files.map((f) => f.episodeIds), EPS.map((e) => [e.id]));
  // Saved, with the engine's command: Home says "being added".
  assert.equal(manualSent(st, H.toUpperCase())?.commandId, 77);
});

test('the real engine client: the manual import goes to /api/v3/command with exactly this body, and Move is never sent', async () => {
  const got: { method: string; url: string; key?: string; body?: unknown }[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      got.push({ method: req.method!, url: req.url!, key: req.headers['x-api-key'] as string, ...(raw ? { body: JSON.parse(raw) } : {}) });
      const u = new URL(req.url!, 'http://x');
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/api/v3/queue') return res.end(JSON.stringify({ records: queueRecs().slice(0, 1) }));
      if (u.pathname === '/api/v3/manualimport') return res.end(JSON.stringify([file(1)]));
      if (u.pathname === '/api/v3/episode') return res.end(JSON.stringify(EPS));
      if (u.pathname === '/api/v3/series/12') return res.end(JSON.stringify({ title: 'Cedar Hill' }));
      if (u.pathname === '/api/v3/command' && req.method === 'POST') return res.end(JSON.stringify({ id: 5 }));
      res.statusCode = 404;
      res.end('');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const engine = new ArrClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'k'.repeat(32));
    const a = await confirm(engine, store(), 'tv', H, [{ path: file(1).path, episodeIds: [501] }], () => {});
    assert.deepEqual(a, { ok: true, files: 1 });
    const post = got.find((g) => g.method === 'POST')!;
    assert.equal(post.url, '/api/v3/command');
    assert.equal(post.key, 'k'.repeat(32));
    assert.deepEqual(post.body, {
      name: 'ManualImport',
      importMode: 'Copy',
      files: [{ path: file(1).path, quality: { quality: { id: 18, name: 'WEBDL-2160p' } }, languages: [{ id: 1, name: 'English' }], releaseGroup: 'GRP', indexerFlags: 0, downloadId: H.toUpperCase(), seriesId: 12, episodeIds: [501], releaseType: 'singleEpisode' }],
    });
    assert.ok(!JSON.stringify(got).includes('"Move"'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// Nov 27: "Add to the library" on that pack turned the card to "Importing" and, minutes later, back to "Needs your
// decision", every time. The shows engine (version 4.0) answers a look asked with a show by listing that show's files
// already in the library, whatever download is named; Core proposed those and sent them back to the engine, which had
// nothing to import (a library file onto itself) and kept the download blocked. And it keeps its download ids in
// capitals: one sent in small letters names no download it tracks, so even a real import would not release it.
const LIB = '/data/TV/Cedar Hill (2026)/Season 01';
const libraryFile = (n: number) => ({
  path: `${LIB}/Cedar Hill (2026) - S01E0${n} - Part ${n} [WEBDL-2160p].mkv`,
  relativePath: `Season 01/Cedar Hill (2026) - S01E0${n} - Part ${n} [WEBDL-2160p].mkv`,
  size: 6.8e9,
  episodeFileId: 700 + n,
  episodes: [EPS[n - 1]],
  quality: { quality: { id: 18, name: 'WEBDL-2160p' } },
  languages: [{ id: 1, name: 'English' }],
  rejections: [],
});
/** The shows engine as version 4.0 answers the look: with a show, the show's library; else only its own spelling of the id. */
function sonarr4() {
  const s = sonarr();
  const get = s.get;
  s.get = async (p: string) => {
    if (!p.startsWith('/manualimport')) return get(p);
    s.calls.push(`GET ${p}`);
    const q = new URL(p, 'http://x').searchParams;
    if (q.has('seriesId')) return EPS.map((e) => libraryFile(e.episodeNumber));
    return q.get('downloadId') === H.toUpperCase() ? EPS.map((e) => file(e.episodeNumber)) : [];
  };
  return s;
}

test('the files proposed and sent are the download\'s own, never the show\'s files already in the library, and the download is named as the engine spells it', async () => {
  const s = sonarr4();
  const a = await proposal(s as never, 'tv', H);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.files.map((f) => f.path), EPS.map((e) => file(e.episodeNumber).path));
  // The page sends the id as Home had it; Core lowercases nothing it sends to the engine.
  for (const asked of [H, H.toUpperCase()]) {
    const t = sonarr4();
    assert.deepEqual(await confirm(t as never, store(), 'tv', asked, all(), () => {}), { ok: true, files: 8 });
    const body = t.posts[0] as { files: { path: string; downloadId: string }[] };
    assert.ok(body.files.every((f) => f.path.startsWith(`${DIR}/`)), 'only the download\'s files');
    assert.ok(body.files.every((f) => f.downloadId === H.toUpperCase()), 'the id as the queue spells it');
  }
});

test('a file the engine names as already in the library, or one outside the download\'s folder, is never offered or sent', async () => {
  const look = [file(1), libraryFile(2), file(3, { path: '/data/.downloads/tv/Another.Release/Cedar.Hill.S01E03.mkv' })];
  const s = sonarr({ look, queue: queueRecs().map((r) => ({ ...r, outputPath: DIR })) });
  const a = await proposal(s as never, 'tv', H);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.files.map((f) => f.path), [file(1).path]);
  // Nothing at all of the download's own: no video to add (never the library's files instead).
  const b = await proposal(sonarr({ look: [libraryFile(1), libraryFile(2)] }) as never, 'tv', H);
  assert.deepEqual(b, { ok: false, why: 'no_files' });
});

test('episodes the library already has, every file refused for it: the proposal says so, and nothing can be sent', async () => {
  const NOT = 'Not an upgrade for existing episode file(s). Existing quality: WEBDL-2160p. New Quality WEBDL-2160p.';
  const look = EPS.map((e) => file(e.episodeNumber, { rejections: [{ reason: MATCHED }, { reason: NOT }] }));
  const s = sonarr({ look });
  const get = s.get;
  s.get = async (p: string) => (p === '/episode?seriesId=12' ? EPS.map((e) => ({ ...e, hasFile: true })) : get(p));
  const a = await proposal(s as never, 'tv', H);
  assert.ok(a.ok);
  assert.equal(a.proposal.inLibrary, true);
  assert.ok(a.proposal.files.every((f) => f.refused === NOT));
  // One episode not in the library yet: not "already in the library".
  const t = sonarr({ look });
  const get2 = t.get;
  t.get = async (p: string) => (p === '/episode?seriesId=12' ? EPS.map((e) => ({ ...e, hasFile: e.episodeNumber !== 8 })) : get2(p));
  const b = await proposal(t as never, 'tv', H);
  assert.ok(b.ok);
  assert.equal(b.proposal.inLibrary, false);
});

test('a confirm that no longer matches what the engine offers sends nothing: a file it does not offer, an episode twice, another show\'s episode', async () => {
  for (const picked of [
    [{ path: `${DIR}/other.mkv`, episodeIds: [501] }],
    [{ path: file(1).path, episodeIds: [501] }, { path: file(2).path, episodeIds: [501] }],
    [{ path: file(1).path, episodeIds: [999] }],
    [{ path: file(1).path, episodeIds: [] }],
  ]) {
    const s = sonarr();
    const st = store();
    assert.deepEqual(await confirm(s as never, st, 'tv', H, picked, () => {}), { ok: false, why: 'changed' });
    assert.equal(s.posts.length, 0);
    assert.equal(manualSent(st, H), null);
  }
});

test('a file the engine refuses for another reason (not an upgrade) is shown with its reason and never sent', async () => {
  const look = [file(1), file(2, { rejections: [{ reason: 'Not an upgrade for existing episode file(s)' }] })];
  const a = await proposal(sonarr({ look }) as never, 'tv', H);
  assert.ok(a.ok);
  assert.equal(a.proposal.files[1].refused, 'Not an upgrade for existing episode file(s)');
  const s = sonarr({ look });
  assert.deepEqual(await confirm(s as never, store(), 'tv', H, [{ path: file(2).path, episodeIds: [502] }], () => {}), { ok: false, why: 'changed' });
  assert.equal(s.posts.length, 0);
});

test('a file whose name says no episode is unclear: the owner picks it from the show\'s episodes', async () => {
  const a = await proposal(sonarr({ look: [file(1, { path: `${DIR}/cedar-hill-final.mkv`, relativePath: 'cedar-hill-final.mkv' })] }) as never, 'tv', H);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.files[0].episodes, []);
  assert.equal(a.proposal.choices.length, 8);
  // The engine's own match wins over the name when it made one.
  const b = await proposal(sonarr({ look: [file(1, { episodes: [{ id: 503, seasonNumber: 1, episodeNumber: 3 }] })] }) as never, 'tv', H);
  assert.ok(b.ok);
  assert.deepEqual(b.proposal.files[0].episodes.map((e) => e.number), [3]);
});

test('a second tap, or the other device, within fifteen minutes sends nothing more; two at once send one', async () => {
  const s = sonarr();
  const st = store();
  const [x, y] = await Promise.all([confirm(s as never, st, 'tv', H, all(), () => {}), confirm(s as never, st, 'tv', H, all(), () => {})]);
  assert.deepEqual([x, y].map((a) => (a.ok ? 'ok' : a.why)).sort(), ['busy', 'ok']);
  assert.deepEqual(await confirm(s as never, st, 'tv', H, all(), () => {}), { ok: true, files: 8, already: true });
  assert.equal(s.posts.length, 1);
  // After its fifteen minutes (longer for a big one, which may be a copy to another disk) it can be asked again.
  const rec = st.get<{ at: number; bytes?: number }[]>(MANUAL_KEY)!;
  st.set(MANUAL_KEY, rec.map((r) => ({ ...r, at: r.at - manualLife(r) - 1 })));
  assert.equal(manualSent(st, H), null);
});

test('an engine that did not answer has told nothing: nothing is sent, and it is never read as "gone"', async () => {
  for (const o of [{ queue: null }, { look: null }]) {
    const s = sonarr(o);
    assert.deepEqual(await proposal(s as never, 'tv', H), { ok: false, why: 'unknown' });
    assert.deepEqual(await confirm(s as never, store(), 'tv', H, all(), () => {}), { ok: false, why: 'unknown' });
    assert.equal(s.posts.length, 0);
  }
  // Gone from the queue (imported meanwhile, cancelled on the other device): said, nothing sent.
  const s = sonarr({ queue: [] });
  assert.deepEqual(await confirm(s as never, store(), 'tv', H, all(), () => {}), { ok: true, gone: true });
  assert.equal(s.posts.length, 0);
});

test('a refused import leaves no "being added" behind: the decision is offered again at once', async () => {
  const st = store();
  assert.deepEqual(await confirm(sonarr({ postFails: true }) as never, st, 'tv', H, all(), () => {}), { ok: false, why: 'refused' });
  assert.equal(manualSent(st, H), null);
});

test('the intent is saved before the command is sent', async () => {
  const st = store();
  const s = sonarr();
  let seen: unknown = undefined;
  const post = s.post;
  s.post = async (p: string, b: unknown) => ((seen = manualSent(st, H)), post(p, b));
  await confirm(s as never, st, 'tv', H, all(), () => {});
  assert.ok(seen && (seen as { commandId: unknown }).commandId === null);
});

test('a film the engine would not import: its biggest video is the pick, sent as Copy with the film from the queue record', async () => {
  const look = [
    { path: '/data/.downloads/movies/Alder/Alder.2023.1080p.mkv', size: 9e9, quality: { q: 1 }, languages: [], releaseGroup: 'G', rejections: [{ reason: 'Unknown Movie. Unable to identify correct movie using release name.' }] },
    { path: '/data/.downloads/movies/Alder/Featurette.mkv', size: 3e8, quality: { q: 1 }, languages: [], releaseGroup: 'G' },
  ];
  const radarr = {
    posts: [] as unknown[],
    get: async (p: string) => (p.startsWith('/queue') ? { records: [{ id: 1, downloadId: H, movieId: 33, trackedDownloadState: 'importBlocked' }] } : p.startsWith('/manualimport') ? look : p === '/movie/33' ? { title: 'Alder' } : Promise.reject(new Error(p))),
    post: async (_p: string, b: unknown) => (radarr.posts.push(b), { id: 3 }),
  };
  const a = await proposal(radarr as never, 'movie', H);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.files.map((f) => f.refused), [null, 'extra']);
  assert.deepEqual(a.proposal.files[0].movie, { id: 33, title: 'Alder' });
  assert.deepEqual(await confirm(radarr as never, store(), 'movie', H, [{ path: look[0].path }], () => {}), { ok: true, files: 1 });
  assert.deepEqual(radarr.posts[0], { name: 'ManualImport', importMode: 'Copy', files: [{ path: look[0].path, quality: { q: 1 }, languages: [], releaseGroup: 'G', indexerFlags: 0, downloadId: H, movieId: 33 }] });
});

test('the routes: a bad request is refused, a busy or changed confirm says so, and an OK answers at once', async () => {
  const s = sonarr();
  const app = Fastify();
  await app.register(manualImportRoutes, { stack: { engines: () => ({ sonarr: s, radarr: s }) } as never, state: store() });
  assert.equal((await app.inject({ method: 'GET', url: '/api/import/proposal?kind=tv&hash=../x' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: `/api/import/proposal?kind=tv&hash=${H}` })).json().proposal.files.length, 8);
  assert.equal((await app.inject({ method: 'POST', url: '/api/import/confirm', payload: { kind: 'tv', hash: H, files: [{ path: 'x', episodeIds: ['1'] }] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/import/confirm', payload: { kind: 'tv', hash: H, files: [{ path: `${DIR}/x.mkv`, episodeIds: [501] }] } })).statusCode, 409);
  const ok = await app.inject({ method: 'POST', url: '/api/import/confirm', payload: { kind: 'tv', hash: H, files: all() } });
  assert.deepEqual(ok.json(), { ok: true, files: 8 });
  await app.close();
});

test('the season and episodes a file\'s name says', () => {
  assert.deepEqual(episodesInName('Cedar.Hill.S01E03.2160p.mkv'), { season: 1, episodes: [3] });
  assert.deepEqual(episodesInName('cedar hill s2e10 720p.mkv'), { season: 2, episodes: [10] });
  assert.deepEqual(episodesInName('Cedar.Hill.S01E01E02.mkv'), { season: 1, episodes: [1, 2] });
  assert.deepEqual(episodesInName('Cedar.Hill.S01E01-E03.mkv'), { season: 1, episodes: [1, 2, 3] });
  assert.equal(episodesInName('Cedar.Hill.Final.mkv'), null);
  // A codec name is no episode.
  assert.equal(episodesInName('Alder.2023.DDP5.1.H.265.mkv'), null);
});

test('Home\'s list marks a download whose import was asked a moment ago, and only that one', async () => {
  const st = store();
  await confirm(sonarr() as never, st, 'tv', H, all(), () => {});
  const other = 'd4'.repeat(20);
  const recs = [...queueRecs().slice(0, 1), { ...queueRecs()[1], downloadId: other }];
  const arr = (records: unknown[]) => ({ get: async () => ({ records }) });
  const torrents = [H, other].map((hash) => ({ hash, name: 'x', state: 'stalledUP', progress: 1, dlspeed: 0, num_seeds: 3, num_complete: 3, priority: 0, tracker: 'udp://open', category: 'tv' }));
  const qbit = { torrents: async () => torrents, transferInfo: async () => ({ dl_info_speed: 0, up_info_speed: 0 }), trackers: async () => [] };
  const stack = { engines: () => ({ radarr: arr([]), sonarr: arr(recs), qbit }), status: async () => ({ phase: 'ready', containers: [] }), holds: () => [] };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({ libraryRoot: '/nowhere' }) } as never, state: st as never });
  const res = await app.inject({ method: 'GET', url: '/api/activity' });
  await app.close();
  const by = Object.fromEntries((res.json().items as { hash: string; adding: boolean }[]).map((i) => [i.hash.toLowerCase(), i.adding]));
  assert.deepEqual(by, { [H]: true, [other]: false });
});

test('an add the engine did not carry out is said on Home once its time is over, never turned back into the same question silently', async () => {
  const st = store();
  await confirm(sonarr() as never, st, 'tv', H, all(), () => {});
  // Its time over, the download still waiting in the engine's queue.
  st.set(MANUAL_KEY, st.get<{ at: number; bytes?: number }[]>(MANUAL_KEY)!.map((r) => ({ ...r, at: r.at - manualLife(r) - 1 })));
  assert.equal(manualSent(st, H), null);
  assert.equal(manualNotDone(st, H.toUpperCase())?.files, 8);
  const recs = queueRecs().slice(0, 1);
  const arr = (records: unknown[]) => ({ get: async () => ({ records }) });
  const torrents = [{ hash: H, name: 'x', state: 'stoppedUP', progress: 1, dlspeed: 0, num_seeds: 0, num_complete: 0, priority: 0, tracker: 'udp://open', category: 'tv' }];
  const qbit = { torrents: async () => torrents, transferInfo: async () => ({ dl_info_speed: 0, up_info_speed: 0 }), trackers: async () => [] };
  const stack = { engines: () => ({ radarr: arr([]), sonarr: arr(recs), qbit }), status: async () => ({ phase: 'ready', containers: [] }), holds: () => [] };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({ libraryRoot: '/nowhere' }) } as never, state: st as never });
  const res = await app.inject({ method: 'GET', url: '/api/activity' });
  await app.close();
  const item = (res.json().items as { hash: string; adding: boolean; notAdded?: boolean }[]).find((i) => i.hash.toLowerCase() === H)!;
  assert.equal(item.adding, false);
  assert.equal(item.notAdded, true);
  // A day later it is an old story: the plain question again.
  st.set(MANUAL_KEY, st.get<{ at: number }[]>(MANUAL_KEY)!.map((r) => ({ ...r, at: Date.now() - 25 * 3_600_000 })));
  assert.equal(manualNotDone(st, H), null);
});

// --- The page's side (web/src/homecard.ts, web/src/manualimport.ts).
const { addOffered, cardLine, statusWord } = await import('../../web/src/homecard.ts');
const { firstPicks, importPlan, episodeLabel } = await import('../../web/src/manualimport.ts');
const dicts = [(await import('../../web/src/i18n/he.ts')).default, (await import('../../web/src/i18n/en.ts')).default] as unknown as Record<string, Record<string, unknown>>[];

test('"Add to the library" is offered on a card that needs the owner to say which episode or film it is, and nowhere else', () => {
  const card = (o: Record<string, unknown>) => ({ verdict: { need: 'unclear' }, queueId: 3, hash: H, source: 'tv', ...o }) as never;
  assert.equal(addOffered(card({})), true);
  assert.equal(addOffered(card({ verdict: { need: 'unclearMovie' }, source: 'movies' })), true);
  for (const o of [{ verdict: { need: 'filesGone' } }, { verdict: { note: 'enginePending' } }, { verdict: null }, { hash: null }, { queueId: -1 }, { adding: true }, { source: 'pack' }]) assert.equal(addOffered(card(o)), false, JSON.stringify(o));
  // Asked a moment ago: the card says it is being added, not that it needs a decision.
  const adding = { status: 'importBlocked', verdict: { need: 'unclear' } as never, progress: 1, speed: 0, seeds: 3, adding: true };
  assert.deepEqual(cardLine(adding, { viewing: null }), { tone: 'note', key: 'manualImport.adding' });
  assert.deepEqual(statusWord(adding, { held: false, downloadsPaused: false }), { key: 'status.importing', tone: 'plain' });
  // Asked, and the engine did not do it: said, with the way on (the sheet tells why, file by file).
  const notAdded = { ...adding, adding: false, notAdded: true };
  assert.deepEqual(cardLine(notAdded, { viewing: null }), { tone: 'need', key: 'manualImport.notAdded' });
  assert.equal(addOffered(card({ notAdded: true })), true);
});

test('the sheet sends what the owner confirmed: every file with its episode, nothing while a line is unclear or an episode is set twice', async () => {
  const a = await proposal(sonarr({ look: [file(1), file(2, { path: `${DIR}/final.mkv`, relativePath: 'final.mkv' }), file(3, { rejections: [{ reason: 'Not an upgrade' }] })] }) as never, 'tv', H);
  assert.ok(a.ok);
  const picks = firstPicks(a.proposal as never);
  assert.deepEqual(importPlan(a.proposal as never, picks), { files: [{ path: file(1).path, episodeIds: [501] }], ready: false, twice: false });
  assert.deepEqual(importPlan(a.proposal as never, { ...picks, [`${DIR}/final.mkv`]: '501' }).twice, true);
  assert.deepEqual(importPlan(a.proposal as never, { ...picks, [`${DIR}/final.mkv`]: '508' }), { files: [{ path: file(1).path, episodeIds: [501] }, { path: `${DIR}/final.mkv`, episodeIds: [508] }], ready: true, twice: false });
  assert.deepEqual(importPlan(a.proposal as never, { ...picks, [file(1).path]: 'skip', [`${DIR}/final.mkv`]: 'skip' }).ready, false);
  assert.equal(episodeLabel([{ season: 1, number: 1 }, { season: 1, number: 2 }]), 'S01E01-E02');
});

test('every word of "Add to the library" is there in both languages', () => {
  const keys = ['button', 'title', 'loading', 'intro', 'introMovie', 'pick', 'skip', 'refused', 'extra', 'confirm', 'count', 'sent', 'already', 'gone', 'unknown', 'noTitle', 'noFiles', 'changed', 'refusedAll', 'busy', 'episodeTwice', 'adding', 'notAdded', 'inLibrary'];
  for (const d of dicts) for (const k of keys) assert.equal(typeof (d.manualImport as Record<string, unknown>)[k], 'string', k);
});
