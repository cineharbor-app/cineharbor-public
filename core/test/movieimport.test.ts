import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// A movie whose import the engine blocked because it cannot tell which movie the file is. The cleaner imports such
// a movie itself in one case only (`importMatchedById`): a record with a movie id and a download id whose message is
// one of the two it tries, once per download while Core runs. Home says "CineHarbor will try" only while that try
// is still ahead (or the engine accepted it a moment ago); every other such movie needs the owner, never "Waiting".

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-movieimport-'));
const { verdictOf } = await import('../src/engines/verdict.ts');
const { importMatchedById, movieImportTried } = await import('../src/engines/stalled.ts');
const { statusWord, cardLine } = await import('../../web/src/homecard.ts');
const { libraryRoutes } = await import('../src/routes/library.ts');

const NOW = Date.now() / 1000;
const MATCHED = 'Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.';
const msgs = (...m: string[]) => [{ title: 'x', messages: m }];
const movie = (o: Record<string, unknown> = {}) => ({ id: 5, downloadId: 'AB', movieId: 9, title: 'Movie.2024.1080p', trackedDownloadState: 'importBlocked', statusMessages: msgs(MATCHED), ...o });
const facts = (o: Record<string, unknown> = {}) =>
  ({ source: 'movies', records: [movie()], allListedInLibrary: false, junk: [], blockedButImported: false, listRead: true, torrent: { hash: 'ab', state: 'stalledUP', progress: 1 }, trackers: false, releasing: false, cleaner: { paused: false, diskAway: false }, memory: null, ...o }) as never;
const card = (verdict: unknown) => ({ status: 'importBlocked', verdict: verdict as never, progress: 1, speed: 0, seeds: 9 });

// The page check's own test (step 1a): Radarr's "Unknown Movie" is a message the cleaner never tries.
test('a movie the engine cannot identify, which the cleaner never tries, needs the owner: its card does not say "Waiting"', async () => {
  const rec = { id: 5, downloadId: 'AB', movieId: 9, trackedDownloadState: 'importBlocked', statusMessages: [{ messages: ['Unknown Movie. Unable to identify correct movie using release name.'] }] };
  const v = verdictOf({ source: 'movies', records: [rec], allListedInLibrary: false, junk: [], blockedButImported: false, listRead: true, torrent: { hash: 'ab', state: 'stalledUP', progress: 1 }, trackers: false, releasing: false, cleaner: { paused: false, diskAway: false }, memory: null }, Date.now() / 1000);
  // The cleaner's only import of a movie: it never looks at this one.
  let asked = 0;
  const engine = { get: async () => { asked++; return []; }, post: async () => { asked++; } };
  await importMatchedById(engine as never, [rec as never], new Set(), () => {});
  assert.equal(asked, 0, 'the cleaner does try this movie');
  const w = statusWord({ status: 'importBlocked', verdict: v, progress: 1, speed: 0, seeds: 9 }, { held: false, downloadsPaused: false });
  assert.notEqual(w.key, 'status.waiting', `verdict ${JSON.stringify(v)}; card word ${w.key}`);
});

test('every movie record the cleaner never tries needs the owner: another message, no movie id, no download id', () => {
  for (const m of ['Unknown Movie. Unable to identify correct movie using release name.', 'Unable to parse file', 'Movie title mismatch, automatic import is not possible.']) {
    assert.deepEqual(verdictOf(facts({ records: [movie({ statusMessages: msgs(m) })] }), NOW), { need: 'unclearMovie' }, m);
  }
  assert.deepEqual(verdictOf(facts({ records: [movie({ movieId: undefined })] }), NOW), { need: 'unclearMovie' });
  assert.deepEqual(verdictOf(facts({ records: [movie({ downloadId: undefined })], torrent: undefined }), NOW), { need: 'unclearMovie' });
  // The card: the decision is the owner's.
  assert.deepEqual(statusWord(card({ need: 'unclearMovie' }), { held: false, downloadsPaused: false }), { key: 'status.importBlocked', tone: 'amber' });
  assert.deepEqual(cardLine(card({ need: 'unclearMovie' }), { viewing: null }), { tone: 'need', key: 'verdict.need.unclearMovie' });
});

test('a movie the cleaner will try and has not tried since Core started: a calm note, ending as the cleaner\'s step really waits (paused, the library disk)', () => {
  // Never tried in this run of Core (also right after a restart: the cleaner tries it again at its first round).
  assert.deepEqual(verdictOf(facts({ movieImport: undefined }), NOW), { note: 'movieImport' });
  assert.deepEqual(verdictOf(facts({ records: [movie({ trackedDownloadState: 'importPending' })] }), NOW), { note: 'movieImport' });
  assert.deepEqual(verdictOf(facts({ cleaner: { paused: true, diskAway: false } }), NOW), { note: 'movieImport', waits: 'resume' });
  // The step that imports it runs only with the library disk there (the cleaner's junk stage).
  assert.deepEqual(verdictOf(facts({ cleaner: { paused: false, diskAway: true } }), NOW), { note: 'movieImport', waits: 'disk' });
  assert.deepEqual(statusWord(card({ note: 'movieImport' }), { held: false, downloadsPaused: false }), { key: 'status.waiting', tone: 'plain' });
});

test('a movie the cleaner tried: while it tries the note (plain); the engine accepted its import less than ten minutes ago, what was done; given up, refused, or still blocked ten minutes after: the owner', () => {
  const ms = NOW * 1000;
  const paused = { paused: true, diskAway: true };
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 30_000, outcome: 'trying' }, cleaner: paused }), NOW), { note: 'movieImport' });
  // After the try the note says what was done ("will try" was untrue then), with no ending: nothing waits for a
  // resume or a disk any more.
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 60_000, outcome: 'accepted' } }), NOW), { note: 'movieImportSent' });
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 5 * 60_000, outcome: 'accepted' }, cleaner: paused }), NOW), { note: 'movieImportSent' });
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 10 * 60_000 + 1000, outcome: 'accepted' } }), NOW), { note: 'movieImportSent' });
  assert.deepEqual(cardLine(card({ note: 'movieImportSent' }), { viewing: null }), { tone: 'note', key: 'verdict.note.movieImportSent' });
  assert.deepEqual(statusWord(card({ note: 'movieImportSent' }), { held: false, downloadsPaused: false }), { key: 'status.waiting', tone: 'plain' });
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 11 * 60_000, outcome: 'accepted' } }), NOW), { need: 'unclearMovie' });
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 60_000, outcome: 'gaveUp' } }), NOW), { need: 'unclearMovie' });
  assert.deepEqual(verdictOf(facts({ movieImport: { at: ms - 60_000, outcome: 'refused' } }), NOW), { need: 'unclearMovie' });
});

test('the cleaner makes the same calls in the same order as before, tries each download once, and remembers what came of each try', async () => {
  const calls: string[] = [];
  const video = (id: string, reason: string) => [{ path: `/data/.downloads/${id}/sample.mkv`, size: 1 }, { path: `/data/.downloads/${id}/${id}.mkv`, size: 9e9, quality: { q: 1 }, languages: [], releaseGroup: 'G', rejections: [{ reason }] }];
  const engine = {
    get: async (p: string) => {
      calls.push(`GET ${p}`);
      if (p.includes('downloadId=GONE')) throw new Error('timeout');
      if (p.includes('downloadId=OTHER')) return video('OTHER', 'Not an upgrade for existing movie file');
      return video(/downloadId=(\w+)/.exec(p)![1], MATCHED);
    },
    post: async (p: string, b: { files: { downloadId: string }[] }) => {
      calls.push(`POST ${p} ${b.files[0].downloadId}`);
      if (b.files[0].downloadId === 'NO') throw new Error('refused');
    },
  };
  const recs = [
    movie({ id: 1, downloadId: 'OK' }),
    movie({ id: 2, downloadId: 'OTHER' }),
    movie({ id: 3, downloadId: 'GONE', trackedDownloadState: 'importPending' }),
    movie({ id: 4, downloadId: 'NO' }),
    movie({ id: 5, downloadId: 'UNKNOWN', statusMessages: msgs('Unknown Movie') }),
    movie({ id: 6, downloadId: 'NOID', movieId: undefined }),
    movie({ id: 7, downloadId: 'DONE', trackedDownloadState: 'downloading' }),
  ];
  const tried = new Set<string>();
  const before = Date.now();
  assert.equal(await importMatchedById(engine as never, recs as never, tried, () => {}), 1);
  // The calls of 0.9.234's cleaner, counted: one look per download it tries, one import per one it accepts.
  assert.deepEqual(calls, [
    'GET /manualimport?downloadId=OK&movieId=9&filterExistingFiles=false',
    'POST /command OK',
    'GET /manualimport?downloadId=OTHER&movieId=9&filterExistingFiles=false',
    'GET /manualimport?downloadId=GONE&movieId=9&filterExistingFiles=false',
    'GET /manualimport?downloadId=NO&movieId=9&filterExistingFiles=false',
    'POST /command NO',
  ]);
  // Once per download: the next round asks nothing.
  assert.equal(await importMatchedById(engine as never, recs as never, tried, () => {}), 0);
  assert.equal(calls.length, 6);
  assert.deepEqual([...tried], ['OK', 'OTHER', 'GONE', 'NO']);
  // What came of each try, readable from outside (by download id, any case), for the run of Core.
  assert.equal(movieImportTried('ok')?.outcome, 'accepted');
  assert.ok(movieImportTried('OK')!.at >= before);
  assert.equal(movieImportTried('OTHER')?.outcome, 'gaveUp');
  assert.equal(movieImportTried('GONE')?.outcome, 'gaveUp');
  assert.equal(movieImportTried('NO')?.outcome, 'refused');
  assert.equal(movieImportTried('UNKNOWN'), undefined);
  assert.equal(movieImportTried('NOID'), undefined);
});

// A restart's first round, or a slow engine: the look at what the engine would import can take two minutes. Home
// must already know the try is under way (else it reads "not tried" and says the try is still ahead, with its ending).
test('the cleaner records that it is trying before it asks the engine what it would import', async () => {
  const seen: (string | undefined)[] = [];
  const engine = {
    get: async () => {
      seen.push(movieImportTried('TRYFIRST')?.outcome);
      return [];
    },
    post: async () => {},
  };
  await importMatchedById(engine as never, [movie({ downloadId: 'TRYFIRST' }) as never], new Set(), () => {});
  assert.deepEqual(seen, ['trying']);
  assert.equal(movieImportTried('TRYFIRST')?.outcome, 'gaveUp');
});

test('Home\'s list reads what the cleaner did with each movie: not tried yet a note, given up the owner\'s, a movie it never tries the owner\'s', async () => {
  const LIB = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-movieimport-lib-'));
  const H1 = '1'.repeat(40);
  const H2 = '2'.repeat(40);
  const H3 = '3'.repeat(40);
  // The cleaner gave up on the first (no video file in what the engine offers).
  await importMatchedById({ get: async () => [], post: async () => {} } as never, [movie({ downloadId: H1.toUpperCase() }) as never], new Set(), () => {});
  const recs = [movie({ id: 1, downloadId: H1.toUpperCase() }), movie({ id: 2, downloadId: H2.toUpperCase() }), movie({ id: 3, downloadId: H3.toUpperCase(), statusMessages: msgs('Unknown Movie') })];
  const arr = (records: unknown[]) => ({ get: async () => ({ records }) });
  const torrents = [H1, H2, H3].map((hash) => ({ hash, name: 'x', state: 'stalledUP', progress: 1, dlspeed: 0, num_seeds: 3, num_complete: 3, priority: 0, tracker: 'udp://open', category: 'movies' }));
  const qbit = { torrents: async () => torrents, transferInfo: async () => ({ dl_info_speed: 0, up_info_speed: 0 }), trackers: async () => [] };
  const stack = { engines: () => ({ radarr: arr(recs), sonarr: arr([]), qbit }), status: async () => ({ phase: 'ready', containers: [] }), holds: () => [] };
  const m = new Map<string, string>();
  const state = { get: <T,>(k: string) => (m.has(k) ? (JSON.parse(m.get(k)!) as T) : null), set: (k: string, v: unknown) => void m.set(k, JSON.stringify(v)) };
  const app = Fastify();
  await libraryRoutes(app as never, { stack: stack as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({ libraryRoot: LIB }) } as never, state: state as never });
  const res = await app.inject({ method: 'GET', url: '/api/activity' });
  await app.close();
  const by = Object.fromEntries((res.json().items as { id: string; verdict: unknown }[]).map((i) => [i.id, i.verdict]));
  assert.deepEqual(by, { 'movie-1': { need: 'unclearMovie' }, 'movie-2': { note: 'movieImport' }, 'movie-3': { need: 'unclearMovie' } });
});
