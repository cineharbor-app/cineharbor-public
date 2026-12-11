import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeStore } from './fakestore.ts';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-placeretry-'));
const { checkPlaced, followPlaced, placeConfirm, placeProposal, placedOpen, placedPartly, placedRound, placedSays, GONE_MS, PLACED_KEY, PLACE_WAIT_MS, RETRIES, RETRY_PAUSE_MS, QUIET_MS } = await import('../src/engines/placebytitle.ts');
type PlacedRecord = import('../src/engines/placebytitle.ts').PlacedRecord;
const { MANUAL_KEY, manualSent } = await import('../src/engines/manualimport.ts');
const { blockedButImported } = await import('../src/engines/queuemsg.ts');

// The owner's real run of "Put each file in its own episode" by the pack's count (Dec 9). Thirteen files went in one
// import. Each was imported right after the import before it had deleted the library file that was a link of it; for
// one of them the shows engine then could not read the pack's file ("No such file or directory", though it was there:
// the engines see the disk through a shared folder). The engine had already deleted the target episode's old file; five
// seconds later its own import of finished downloads put another pack file into the empty episode, by the pack's
// numbers. The card went on saying "being added" and nobody was told. Names are made up.

const H = 'a7'.repeat(20);
const DIR = '/data/.downloads/Made.Up.Voyage.S01.iNTERNAL.480p.WEB.x264-GRP';
const TITLES = ['Harbor Fire (1)', 'Harbor Fire (2)', 'Low Tide', 'Paper Boats', 'The Ferry', 'North Wind', 'Glass Hour', 'Old Maps', 'Second Shift', 'The Orchard', 'Night Bus', 'Cold Harbor', 'Open Water', 'The Long Way', 'Signal Fire', 'Last Light'];
const EPS = TITLES.map((title, i) => ({ id: 101 + i, seasonNumber: 1, episodeNumber: i + 1, title }));
const fileName = (n: number) => `Made.Up.Voyage.S01E${String(n).padStart(2, '0')}.iNTERNAL.480p.WEB.x264-GRP.mkv`;
// The pack's 15 files: the first holds both parts of the story, so each later file holds the episode one number up.
const packSize = (n: number) => (n === 1 ? 2000 : 1000 + n);
const num = (p: string) => Number(/E(\d\d)\.iNTERNAL/.exec(p)![1]);
const T0 = Date.parse('2026-12-09T11:55:00Z');

/**
 * A stand-in for the shows engine that keeps a library: E01+E02 the joined file, E03-E15 the pack's files of those
 * numbers (each holds the next episode), E16 the pack's last. A manual import replaces each target's file by a link of
 * the file sent, in the order sent. `failOnce` / `failAlways`: the pack files (by their number) whose import fails after
 * the target's old file was deleted; `auto`: the engine then fills the emptied episode with the pack file of that
 * number, as it did.
 */
function world(o: { failOnce?: number[]; failAlways?: number[]; auto?: boolean; command?: (id: number) => string | Error; queueGone?: () => boolean; late?: (n: number, attempt: number) => boolean; fails?: (n: number, attempt: number) => boolean } = {}) {
  const fileOf = new Map<number, number | null>();
  const sizes = new Map<number, number>();
  let nextFile = 1;
  const link = (episodes: number[], size: number) => {
    const id = nextFile++;
    sizes.set(id, size);
    for (const e of episodes) fileOf.set(e, id);
  };
  link([101, 102], packSize(1));
  for (let n = 3; n <= 15; n++) link([100 + n], packSize(n));
  link([116], packSize(15));
  const posts: { name: string; importMode: string; files: { path: string; episodeIds: number[]; downloadId: string }[] }[] = [];
  const commands = new Map<number, string>();
  const failedBefore = new Set<number>();
  // `late`: this send of the file lands only at the moment its command is asked about (it was still being written).
  const attempts = new Map<number, number>();
  const landing = new Map<number, () => void>();
  let nextCmd = 40;
  const engine = {
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: o.queueGone?.() ? [] : EPS.map((e) => ({ id: 900 + e.episodeNumber, downloadId: H.toUpperCase(), seriesId: 5, episodeId: e.id, trackedDownloadState: 'importBlocked', outputPath: DIR })) };
      if (p.startsWith('/manualimport')) return Array.from({ length: 15 }, (_, i) => ({ path: `${DIR}/${fileName(i + 1)}`, relativePath: fileName(i + 1), size: packSize(i + 1), episodes: [], quality: { quality: { id: 8 } }, languages: [], releaseGroup: 'GRP', rejections: [{ reason: 'Episode file already imported at 12/07/2026 10:00:00' }] }));
      if (p === '/episode?seriesId=5') return EPS.map((e) => ({ ...e, hasFile: fileOf.get(e.id) != null, episodeFileId: fileOf.get(e.id) ?? 0 }));
      if (p === '/episodefile?seriesId=5') return [...new Set([...fileOf.values()].filter((x): x is number => x != null))].map((id) => ({ id, size: sizes.get(id)! }));
      if (p === '/series/5') return { title: 'Made Up Voyage', tvdbId: 7005, year: 1995 };
      if (p.startsWith('/history/series?seriesId=5')) return [];
      const cmd = /^\/command\/(\d+)$/.exec(p);
      if (cmd) {
        landing.get(Number(cmd[1]))?.();
        landing.delete(Number(cmd[1]));
        const said = o.command ? o.command(Number(cmd[1])) : (commands.get(Number(cmd[1])) ?? new Error('404'));
        if (said instanceof Error) throw said;
        return { id: Number(cmd[1]), status: said };
      }
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: (typeof posts)[number]) => {
      posts.push(body);
      const id = nextCmd++;
      for (const f of body.files) {
        const n = num(f.path);
        attempts.set(n, (attempts.get(n) ?? 0) + 1);
        if (o.late?.(n, attempts.get(n)!)) {
          landing.set(id, () => link(f.episodeIds, packSize(n)));
          continue;
        }
        if (o.fails?.(n, attempts.get(n)!) || o.failAlways?.includes(n) || (o.failOnce?.includes(n) && !failedBefore.has(n))) {
          failedBefore.add(n);
          // The old file of the target is gone already; the new one never arrives.
          for (const e of f.episodeIds) fileOf.set(e, null);
          // The engine's own import then fills the empty episode by the pack's numbers.
          if (o.auto) for (const e of f.episodeIds) link([e], packSize(e - 100));
          continue;
        }
        link(f.episodeIds, packSize(n));
      }
      commands.set(id, 'completed');
      return { id };
    },
  };
  const store = new FakeStore();
  const logs: string[] = [];
  const ok = async (now = T0) => {
    const a = await placeProposal(engine as never, H);
    assert.ok(a.ok);
    const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
    const real = Date.now;
    Date.now = () => now;
    try {
      return await placeConfirm(engine as never, store, H, paths, (m) => logs.push(m));
    } finally {
      Date.now = real;
    }
  };
  const check = (now: number) => checkPlaced(engine as never, store, H, now, { log: (m) => logs.push(m) });
  const rec = () => store.get<PlacedRecord[]>(PLACED_KEY)![0];
  const sizeAt = (episode: number) => sizes.get(fileOf.get(100 + episode) ?? -1) ?? null;
  /** The library's file of an episode becomes one of this size (the owner's hand, or another import). */
  const setLib = (episode: number, size: number) => link([100 + episode], size);
  return { engine, store, posts, logs, ok, check, rec, sizeAt, commands, setLib };
}

test('the files go in an order in which no file follows the import that deleted its own link in the library: the last first', async () => {
  const w = world();
  assert.deepEqual(await w.ok(), { ok: true, files: 13 });
  assert.equal(w.posts.length, 1);
  // File 14 first (it replaces E15's file, a link of file 15, which is not sent), then 13 (replaces a link of 14,
  // already in), down to 2. In the order of their numbers each file came right after its own link was deleted.
  assert.deepEqual(w.posts[0].files.map((f) => num(f.path)), [14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  assert.deepEqual(w.posts[0].files.map((f) => f.episodeIds), Array.from({ length: 13 }, (_, i) => [115 - i]));
  assert.equal(await w.check(T0 + 20_000), 'ok');
  assert.equal(w.rec().placed, 13);
});

test('a file that did not come in is sent again by itself once the import has ended; then the card stops saying "being added"', async () => {
  const w = world({ failOnce: [11] });
  await w.ok();
  assert.equal(w.sizeAt(12), null, 'the engine emptied the episode and did not fill it');
  assert.ok(manualSent(w.store, H, T0 + 1000), 'Home says "being added" while it is open');
  // The import ended (its command says so) and one file is not there: too soon after the send to try again.
  assert.equal(await w.check(T0 + 20_000), null);
  assert.equal(w.posts.length, 1);
  // A pause later: that file alone, to the same episode, as a link.
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 1000), null);
  assert.equal(w.posts.length, 2);
  assert.equal(w.posts[1].importMode, 'Copy');
  assert.deepEqual(w.posts[1].files.map((f) => [num(f.path), f.episodeIds, f.downloadId]), [[11, [112], H.toUpperCase()]]);
  assert.equal(w.rec().files.find((f) => num(f.path) === 11)!.tries, 1);
  assert.equal(w.sizeAt(12), packSize(11));
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 21_000), 'ok');
  assert.equal(w.rec().placed, 13);
  assert.equal(w.rec().notPlaced, undefined);
  assert.equal(manualSent(w.store, H, T0 + RETRY_PAUSE_MS + 22_000), null, 'checked: the card says what came in, not "being added"');
  assert.ok(w.logs.some((m) => /sent again by itself/.test(m)));
});

test("a wrong file the engine put into the emptied episode by the pack's numbers is seen by its size, and the file sent again takes its place", async () => {
  const w = world({ failOnce: [11], auto: true });
  await w.ok();
  // E12 now holds the pack's file "E12", which is the next episode: the wrong content, and a file all the same.
  assert.equal(w.sizeAt(12), packSize(12));
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 1000), null);
  assert.deepEqual(w.posts[1].files.map((f) => [num(f.path), f.episodeIds]), [[11, [112]]]);
  assert.equal(w.sizeAt(12), packSize(11));
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 21_000), 'ok');
});

test('while the import still runs nothing is sent again, and an import that cannot be asked about tells nothing for three minutes', async () => {
  let status: string | Error = 'started';
  const w = world({ failOnce: [11], command: () => status });
  await w.ok();
  assert.equal(await w.check(T0 + 2 * 60_000), null);
  assert.equal(w.posts.length, 1, 'the engine is still at it');
  // The engine does not answer about the command (rule 6): not "ended". After three quiet minutes it is tried.
  status = new Error('timeout');
  assert.equal(await w.check(T0 + QUIET_MS - 1000), null);
  assert.equal(w.posts.length, 1);
  assert.equal(await w.check(T0 + QUIET_MS + 1000), null);
  assert.equal(w.posts.length, 2);
});

test('after two more tries the owner is told how many came in and which file did not; a new OK is possible at once, and the download is never let go meanwhile', async () => {
  const w = world({ failAlways: [11], auto: true });
  await w.ok();
  let now = T0;
  const says = placedSays(w.store, () => now);
  // Every record of the download reads "already imported" now (the engine filled the episode itself): by its messages
  // alone the cleaner would let the pack go, with an episode that is in no library file.
  const recs = EPS.map((e) => ({ id: 900 + e.episodeNumber, downloadId: H.toUpperCase(), seriesId: 5, episodeId: e.id, trackedDownloadState: 'importBlocked', statusMessages: [{ title: fileName(e.episodeNumber), messages: ['Episode file already imported at 12/09/2026 11:55:13'] }] }));
  assert.equal(blockedButImported(recs).length, 1, 'by the messages alone it would be let go');
  assert.deepEqual(blockedButImported(recs, undefined, says), [], 'not while its placement is open');
  for (let i = 0; i < RETRIES; i++) {
    now += RETRY_PAUSE_MS + 1000;
    assert.equal(await w.check(now), null);
    assert.equal(w.posts.length, 2 + i);
    assert.deepEqual(w.posts[1 + i].files.map((f) => num(f.path)), [11]);
  }
  // The last try has ended too: said now, not a quarter of an hour later.
  now += 20_000;
  assert.equal(await w.check(now), 'partial');
  assert.equal(w.posts.length, 1 + RETRIES, 'never a third try');
  const r = w.rec();
  assert.equal(r.placed, 12);
  assert.deepEqual(r.notPlaced, [fileName(11)]);
  assert.deepEqual(r.missing, [{ season: 1, number: 12, title: 'Cold Harbor' }]);
  assert.equal(manualSent(w.store, H, now), null);
  assert.deepEqual(blockedButImported(recs, undefined, says), [], 'nor once it ended short: only the owner ends it');
  // The owner taps again: the sheet has that one file to send, and the OK is taken (not "already being added").
  const again = await placeProposal(w.engine as never, H);
  assert.ok(again.ok);
  const send = again.proposal.files.filter((f) => f.state === 'send');
  assert.deepEqual(send.map((f) => num(f.path)), [11]);
  const real = Date.now;
  Date.now = () => now + 5000;
  try {
    assert.deepEqual(await placeConfirm(w.engine as never, w.store, H, send.map((f) => f.path), () => {}), { ok: true, files: 1 });
  } finally {
    Date.now = real;
  }
});

test('a restart between the tries: the count of tries is saved before each one is sent, and a check after the restart carries on from it', async () => {
  const w = world({ failAlways: [11] });
  await w.ok();
  // The try's own record is written before the engine is asked (rule 1).
  let seen: number | undefined;
  const post = w.engine.post;
  w.engine.post = async (p, body) => {
    seen = w.rec().files.find((f) => num(f.path) === 11)!.tries;
    return post(p, body);
  };
  await w.check(T0 + RETRY_PAUSE_MS + 1000);
  assert.equal(seen, 1);
  // "Restart": nothing in memory; the cleaner's check reads the record. One more try is left, then it is said.
  const t1 = T0 + 2 * (RETRY_PAUSE_MS + 1000);
  assert.equal(await w.check(t1), null);
  assert.equal(w.posts.length, 3);
  assert.equal(await w.check(t1 + RETRY_PAUSE_MS + 1000), 'partial');
  assert.equal(w.posts.length, 3);
});

test('the download left the queue before the try: nothing can be sent again, and it ends short at once instead of waiting', async () => {
  let gone = false;
  const w = world({ failOnce: [11], queueGone: () => gone });
  await w.ok();
  gone = true;
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 1000), 'partial');
  assert.equal(w.posts.length, 1);
  assert.deepEqual(w.rec().notPlaced, [fileName(11)]);
});

test('an engine that does not answer decides nothing, and after the limit the placement ends short even so', async () => {
  const w = world({ failOnce: [11], command: () => new Error('timeout') });
  await w.ok();
  const get = w.engine.get;
  // The library cannot be read: nothing is said.
  w.engine.get = async (p: string) => {
    if (p.startsWith('/episode')) throw new Error('timeout');
    return get(p);
  };
  assert.equal(await w.check(T0 + PLACE_WAIT_MS + 60_000), null);
  // The library answers, the queue does not: the file cannot be planned again, and the limit has passed.
  w.engine.get = async (p: string) => {
    if (p.startsWith('/queue')) throw new Error('timeout');
    return get(p);
  };
  assert.equal(await w.check(T0 + PLACE_WAIT_MS + 60_000), 'partial');
  assert.equal(w.posts.length, 1);
});

test('an import the engine says it is still at is not called short at the limit (a pack copied to another disk takes longer), but four limits end it', async () => {
  const w = world({ failOnce: [11], command: () => 'started' });
  await w.ok();
  assert.equal(await w.check(T0 + PLACE_WAIT_MS + 60_000), null);
  assert.equal(w.posts.length, 1, 'and nothing is sent again while it runs');
  assert.ok(manualSent(w.store, H, T0 + 60_000));
  assert.equal(await w.check(T0 + 4 * PLACE_WAIT_MS + 1000), 'partial');
});

test('the follow after the OK asks until it is decided, with a limit, and never throws at its caller', async () => {
  const w = world({ failAlways: [11] });
  await w.ok();
  let now = T0;
  let waits = 0;
  const real = Date.now;
  Date.now = () => now;
  try {
    await followPlaced(w.engine as never, w.store, H, async (ms) => {
      waits++;
      now += Math.max(ms, RETRY_PAUSE_MS);
    });
  } finally {
    Date.now = real;
  }
  assert.equal(w.rec().checked, 'partial');
  assert.ok(waits <= 2 * RETRIES + 3, `asked ${waits} times`);
});

test('a failure inside CineHarbor during the OK leaves nothing saved: no "being added" for an import that was never sent', async () => {
  const w = world();
  const post = w.engine.post;
  // The engine's client itself breaks (not a refusal: a bug on Core's side of the call).
  w.engine.post = () => {
    throw new TypeError('not a function');
  };
  await assert.rejects(() => w.ok(), TypeError);
  assert.deepEqual(w.store.get(PLACED_KEY) ?? [], []);
  assert.deepEqual(w.store.get(MANUAL_KEY) ?? [], []);
  w.engine.post = post;
  assert.deepEqual(await w.ok(), { ok: true, files: 13 }, 'and the next OK is not "already"');
});

test('through the route: a fault inside CineHarbor answers 500, not the "refused" of an engine that said no; a placement that ended short is on the season\'s answer', async () => {
  const Fastify = (await import('fastify')).default;
  const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
  const w = world({ failAlways: [11] });
  const a = await placeProposal(w.engine as never, H);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  const app = Fastify({ logger: false });
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: w.engine, radarr: w.engine }) } as never, state: w.store });
  const post = w.engine.post;
  // The engine says no (its answer is an error): the refusal, in the engine's name.
  w.engine.post = async () => Promise.reject(new Error('HTTP 400'));
  const refused = await app.inject({ method: 'POST', url: '/api/import/place', payload: { hash: H, paths } });
  assert.deepEqual([refused.statusCode, refused.json().error], [503, 'refused']);
  // CineHarbor itself breaks before the engine is asked: 500, which the page says as CineHarbor's own failure.
  w.engine.post = () => {
    throw new TypeError('Cannot read properties of undefined');
  };
  const broke = await app.inject({ method: 'POST', url: '/api/import/place', payload: { hash: H, paths } });
  assert.equal(broke.statusCode, 500);
  assert.deepEqual(w.store.get(PLACED_KEY) ?? [], []);
  w.engine.post = post;
  // Ended short (the record as the check leaves it): the show's page gets how many came in and the file's name.
  w.store.set(PLACED_KEY, [{ hash: H, seriesId: 5, at: Date.now() - 3_600_000, commandId: 40, files: Array.from({ length: 13 }, (_, i) => ({ path: `${DIR}/${fileName(i + 2)}`, size: packSize(i + 2), episodeIds: [103 + i] })), complete: true, v: 2, checked: 'partial', placed: 12, notPlaced: [fileName(11)], missing: [{ season: 1, number: 12, title: 'Cold Harbor' }] }]);
  const season = await app.inject({ method: 'GET', url: '/api/show/5/shifted' });
  assert.deepEqual(season.json().partly, [{ season: 1, placed: 12, of: 13, names: [fileName(11)] }]);
  await app.close();
});

test('two files that take each other\'s place cannot be put in an order that helps: they keep the plan\'s order, and nothing loops', async () => {
  const { sendOrder } = await import('../src/engines/placebytitle.ts');
  const f = (p: string) => ({ path: p });
  // b's link is deleted by a's import: b first. e's import deletes the link of a file that is not sent: free. c and d
  // wait on each other: last, as planned.
  assert.deepEqual(sendOrder([f('a'), f('b'), f('c'), f('d'), f('e')], new Map([['a', ['b']], ['c', ['d']], ['d', ['c']], ['e', ['z']]])).map((x) => x.path), ['b', 'a', 'e', 'c', 'd']);
  assert.deepEqual(sendOrder([], new Map()), []);
});

// ---------- The review of this change: a placement that ended short always has a way out ----------

const DAY = 86_400_000;
/** The queue's records with every file "already imported", as the engine listed them after it filled the episode itself. */
const importedRecs = () => EPS.map((e) => ({ id: 900 + e.episodeNumber, downloadId: H.toUpperCase(), seriesId: 5, episodeId: e.id, trackedDownloadState: 'importBlocked', statusMessages: [{ title: fileName(e.episodeNumber), messages: ['Episode file already imported at 12/09/2026 11:55:13'] }] }));
/** A placement that ended short on file 11, as `checkPlaced` leaves it. */
async function short(o: Parameters<typeof world>[0] = {}) {
  const w = world({ failAlways: [11], ...o });
  await w.ok();
  let now = T0;
  for (let i = 0; i < RETRIES; i++) await w.check((now += RETRY_PAUSE_MS + 1000));
  assert.equal(await w.check((now += 20_000)), 'partial');
  return { w, now };
}

test('a try that lands between the two reads is not called out: the import is asked about before the library is read', async () => {
  // The last try is still being written when the check begins, and has landed by the time its command says "ended".
  // The first send and the first try of file 11 fail; the last try lands late.
  const w = world({ fails: (n, attempt) => n === 11 && attempt <= RETRIES, late: (n, attempt) => n === 11 && attempt === 1 + RETRIES });
  await w.ok();
  let now = T0;
  for (let i = 0; i < RETRIES; i++) await w.check((now += RETRY_PAUSE_MS + 1000));
  assert.equal(w.posts.length, 1 + RETRIES);
  assert.notEqual(w.sizeAt(12), packSize(11), 'not landed yet');
  assert.equal(await w.check(now + 5000), 'ok', 'no try is left, and the file is in: not "short"');
  assert.equal(w.sizeAt(12), packSize(11));
});

test('a placement that ended short is looked at again: once every file is in it is "came in", and the download is free', async () => {
  const { w, now } = await short();
  const says = placedSays(w.store, () => now + 3_600_000);
  assert.equal(says(H), false);
  // The owner put the file there by hand (or a slow import ended after all).
  w.setLib(12, packSize(11));
  assert.equal(await w.check(now + 3_600_000), 'ok');
  const r = w.rec();
  assert.deepEqual([r.checked, r.placed, r.notPlaced, r.missing], ['ok', 13, undefined, undefined]);
  assert.equal(says(H), true);
  assert.equal(blockedButImported(importedRecs(), undefined, says).length, 1, 'let go like any pack the library holds');
  assert.deepEqual(placedPartly(w.store, 5, now + 3_600_000), []);
});

test('the hold of a short placement ends by the clock alone after 30 days, and one written by an earlier version never holds', async () => {
  const { w, now } = await short();
  assert.equal(placedSays(w.store, () => now + 29 * DAY)(H), false);
  assert.equal(placedPartly(w.store, 5, now + 29 * DAY).length, 1);
  assert.equal(placedSays(w.store, () => T0 + 30 * DAY + 1)(H), undefined);
  assert.deepEqual(placedPartly(w.store, 5, T0 + 30 * DAY + 1), []);
  assert.equal(blockedButImported(importedRecs(), undefined, placedSays(w.store, () => T0 + 30 * DAY + 1)).length, 1);
  // The round drops the record itself then.
  await placedRound(w.engine as never, w.store, importedRecs(), T0 + 30 * DAY + 1);
  assert.deepEqual(w.store.get(PLACED_KEY), []);
  // A "partial" record as 0.9.409 and before wrote it (no version, no names): it pins nothing after the update.
  w.store.set(PLACED_KEY, [{ hash: H, seriesId: 5, at: T0, commandId: 40, files: [{ path: `${DIR}/${fileName(11)}`, size: packSize(11), episodeIds: [112] }], complete: true, checked: 'partial', missing: [{ season: 1, number: 12, title: 'Cold Harbor' }] }]);
  assert.equal(placedSays(w.store, () => T0 + 60_000)(H), undefined);
  assert.deepEqual(placedPartly(w.store, 5, T0 + 60_000), []);
});

test('a short placement ends when its download has left the queue for half an hour; one empty answer, or a queue not read, ends nothing', async () => {
  const { w, now } = await short();
  const says = (at: number) => placedSays(w.store, () => at)(H);
  // The queue did not answer: nothing is said about "gone".
  await placedRound(w.engine as never, w.store, null, now + 60_000);
  assert.equal(w.rec().goneSince, undefined);
  // Not in the queue at one round (the engine had just started): noted. In it again at the next: forgotten.
  await placedRound(w.engine as never, w.store, [], now + 2 * 60_000);
  assert.equal(w.rec().goneSince, now + 2 * 60_000);
  assert.equal(says(now + 3 * 60_000), false);
  await placedRound(w.engine as never, w.store, importedRecs(), now + 32 * 60_000);
  assert.equal(w.rec().goneSince, undefined);
  // Gone at two rounds half an hour apart (cancelled by the owner): closed. No hold, no line on the season.
  await placedRound(w.engine as never, w.store, [], now + 62 * 60_000);
  await placedRound(w.engine as never, w.store, [], now + 62 * 60_000 + GONE_MS);
  assert.equal(w.rec().closed, 'gone');
  assert.equal(says(now + 100 * 60_000), undefined);
  assert.deepEqual(placedPartly(w.store, 5, now + 100 * 60_000), []);
});

test('the sheet opened on a short placement with nothing left to send closes it: the card is free, never "tap to try again" over a sheet with no OK', async () => {
  const { w, now } = await short();
  // What sits at the episode now is a file nobody can tell (not this pack's, no name): the plan keeps file 11 back.
  w.setLib(12, 777);
  const real = Date.now;
  Date.now = () => now + 60_000;
  try {
    const a = await placeProposal(w.engine as never, H, () => {}, undefined, w.store);
    assert.ok(a.ok);
    assert.deepEqual(a.proposal.files.filter((f) => f.state === 'send'), []);
    assert.equal(a.proposal.files.find((f) => num(f.path) === 11)!.state, 'kept');
  } finally {
    Date.now = real;
  }
  assert.equal(w.rec().closed, 'nothing');
  assert.equal(placedSays(w.store, () => now + 61_000)(H), undefined, 'judged by the engine\'s own words again');
  // With something to send the record stays: the OK is the way out.
  const again = await short();
  const b = await placeProposal(again.w.engine as never, H, () => {}, undefined, again.w.store);
  assert.ok(b.ok && b.proposal.files.some((f) => f.state === 'send'));
  assert.equal(again.w.rec().closed, undefined);
});

test('the first look comes after the limit (a restart): the tries left are used before the placement is called short', async () => {
  const w = world({ failOnce: [11] });
  await w.ok();
  // Sixteen minutes after the send, nothing was tried yet.
  const t = T0 + PLACE_WAIT_MS + 60_000;
  assert.equal(await w.check(t), null);
  assert.equal(w.posts.length, 2, 'the file is sent again, not given up');
  assert.equal(await w.check(t + 20_000), 'ok');
});

test('a send whose command was never written down (a restart right after the OK) is not sent again: the engine may have it; its files are waited for, then named', async () => {
  const w = world({ failOnce: [11] });
  await w.ok();
  // As a restart between the save and the engine's answer leaves the record.
  w.store.set(PLACED_KEY, [{ ...w.rec(), commandId: null }]);
  assert.equal(await w.check(T0 + QUIET_MS + 60_000), null);
  assert.equal(w.posts.length, 1, 'no second import of what the engine may be importing');
  assert.equal(await w.check(T0 + PLACE_WAIT_MS + 1000), 'partial');
  assert.equal(w.posts.length, 1);
  assert.deepEqual(w.rec().notPlaced, [fileName(11)]);
  // All of it there after all: said so.
  const all = world();
  await all.ok();
  all.store.set(PLACED_KEY, [{ ...all.rec(), commandId: null }]);
  assert.equal(await all.check(T0 + 30_000), 'ok');
});

test('while a placement is open a second OK is "already" and Home says "being added", also long after the first fifteen minutes', async () => {
  const w = world({ failOnce: [11], command: () => 'started' });
  await w.ok();
  const t = T0 + 2 * PLACE_WAIT_MS;
  assert.equal(await w.check(t), null, 'the engine is still at it');
  assert.equal(placedOpen(w.store, H, t), true);
  assert.equal(manualSent(w.store, H, t), null, 'the fifteen minutes of the first record are over');
  const a = await placeProposal(w.engine as never, H);
  assert.ok(a.ok);
  const real = Date.now;
  Date.now = () => t;
  try {
    assert.deepEqual(await placeConfirm(w.engine as never, w.store, H, a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), () => {}), { ok: true, files: 13, already: true });
  } finally {
    Date.now = real;
  }
  assert.equal(w.posts.length, 1);
  // Decided: no longer open.
  assert.equal(await w.check(T0 + 4 * PLACE_WAIT_MS + 1000), 'partial');
  assert.equal(placedOpen(w.store, H, T0 + 4 * PLACE_WAIT_MS + 2000), false);
});

test('a file the engine listed with no size cannot be told from the one it replaces: it never makes the placement short by itself', async () => {
  // File 7's import fails, and the record has no size for it (the engine's look gave none).
  const w = world({ failOnce: [7] });
  await w.ok();
  w.store.set(PLACED_KEY, [{ ...w.rec(), files: w.rec().files.map((f) => (num(f.path) === 7 ? { ...f, size: null } : f)) }]);
  assert.equal(await w.check(T0 + 20_000), 'ok', 'the twelve that can be told are in; the one that cannot is not called out');
  assert.equal(w.posts.length, 1);
});

test('a try is sent only when the plan made again sends nothing but the files of this try', async () => {
  // Meanwhile the last episode lost its right file to another one of the pack: the fresh plan would also send file 15,
  // which the owner never said yes to here. "Nothing is lost" was judged with it: file 11 is not sent alone.
  const w = world({ failOnce: [11] });
  await w.ok();
  w.setLib(16, packSize(14));
  const a = await placeProposal(w.engine as never, H);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.files.filter((f) => f.state === 'send').map((f) => num(f.path)).sort((x, y) => x - y), [11, 15]);
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 1000), null);
  assert.equal(w.posts.length, 1);
  assert.equal(await w.check(T0 + RETRY_PAUSE_MS + 21_000), 'partial');
  assert.deepEqual(w.rec().notPlaced, [fileName(11)]);
  // The owner's next OK is for both.
  assert.ok(w.logs.some((m) => /not sent again: the plan now also sends/.test(m)));
});
