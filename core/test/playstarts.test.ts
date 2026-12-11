import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'playstarts-'));
const { openDb } = await import('../src/db.ts');
type Baseline = import('../src/system/playstarts.ts').Baseline;
const { PlayStarts, BASELINE_KEY, maybeCloseBaseline, baselineNow, baselineWords, viewingGuardLine, playStartsSection } = await import('../src/system/playstarts.ts');
const { STAGE_CLOCK, DAY_MS } = await import('../src/system/stageclock.ts');

const t0 = Date.parse('2026-11-27T20:00:00Z');
const roots = { main: '/Volumes/Big Shelf', extra: [{ slug: 'quiet-box', root: '/Volumes/Quiet Box' }, { slug: 'far-attic', root: '/Volumes/Far Attic' }] };

function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, v)) };
}
type S = { key: string; offset: number; state?: string; machine?: string };
/** A Plex whose session list is what `now` holds, and whose titles' files are in `files`. */
function plexOf(files: Record<string, string>) {
  const p = {
    now: [] as S[] | 'fail',
    raw: async <T,>(u: string): Promise<T> => {
      if (u === '/status/sessions') {
        if (p.now === 'fail') throw new Error('timeout');
        return { MediaContainer: { Metadata: p.now.map((s) => ({ type: 'movie', ratingKey: s.key, viewOffset: s.offset, Player: { state: s.state ?? 'playing', machineIdentifier: s.machine ?? 'tv-1' } })) } } as T;
      }
      const key = /^\/library\/metadata\/(\d+)$/.exec(u)?.[1];
      if (key && files[key]) return { MediaContainer: { Metadata: [{ Media: [{ Part: [{ file: files[key] }] }] }] } } as T;
      throw new Error('not found');
    },
  };
  return p;
}
function rig(o: { files?: Record<string, string>; state?: ReturnType<typeof store>; excluded?: () => string | null; db?: ReturnType<typeof openDb> } = {}) {
  const db = o.db ?? openDb(':memory:');
  const state = o.state ?? store();
  const plex = plexOf(o.files ?? { '11': '/Volumes/Big Shelf/Movies/Film (2001)/Film.mkv', '22': '/Volumes/Quiet Box/Movies/Other (2002)/Other.mkv' });
  const clock = { t: t0 };
  const log: string[] = [];
  const ps = new PlayStarts({ db, state, plex: () => plex, roots: () => roots, excluded: o.excluded ?? (() => null), now: () => clock.t, log: (m) => log.push(m) });
  /** A look at time `t` with Plex listing `sessions`. */
  const at = async (t: number, sessions: S[] | 'fail') => {
    clock.t = t;
    plex.now = sessions;
    await ps.look();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  const rows = () => db.prepare('SELECT * FROM play_starts ORDER BY id').all() as Record<string, unknown>[];
  return { db, state, plex, clock, ps, at, rows, log };
}

test('a play start is stored with its wait and its disk', async () => {
  const r = rig();
  await r.at(t0, []);
  await r.at(t0 + 5_000, [{ key: '11', offset: 600_000, state: 'buffering' }]);
  await r.at(t0 + 7_000, [{ key: '11', offset: 600_000, state: 'buffering' }]);
  await r.at(t0 + 9_000, [{ key: '11', offset: 601_000 }]);
  // A second play on another disk, while the first one is still sampled.
  await r.at(t0 + 11_000, [{ key: '11', offset: 603_000 }, { key: '22', offset: 0, machine: 'phone' }]);
  await r.at(t0 + 13_000, [{ key: '11', offset: 605_000, state: 'buffering' }, { key: '22', offset: 1_500, machine: 'phone' }]);
  // The 90 s of the first end; the second goes on till its own.
  await r.at(t0 + 95_000, [{ key: '11', offset: 680_000 }, { key: '22', offset: 80_000, machine: 'phone' }]);
  await r.at(t0 + 105_000, [{ key: '11', offset: 690_000 }, { key: '22', offset: 90_000, machine: 'phone' }]);
  const rows = r.rows();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    { at: rows[0].at, wait: rows[0].wait_ms, disk: rows[0].disk, buffering: rows[0].buffering, stalls: rows[0].stalls, outcome: rows[0].outcome },
    // From the last look that did not list it (t0) to the first move (t0 + 9 s): an upper bound.
    { at: t0, wait: 9_000, disk: 'main', buffering: 1, stalls: 1, outcome: 'started' },
  );
  assert.deepEqual({ wait: rows[1].wait_ms, disk: rows[1].disk }, { wait: 4_000, disk: 'quiet-box' });
  // The plays already listed when Core starts (its first look) are not timed: their start is not known.
  const late = rig();
  await late.at(t0, [{ key: '11', offset: 5_000 }]);
  await late.at(t0 + 5_000, [{ key: '11', offset: 10_000 }]);
  await late.at(t0 + 120_000, []);
  assert.equal(late.rows().length, 0);
  // A failed look tells nothing: the next good look starts no timing.
  const failed = rig();
  await failed.at(t0, []);
  await failed.at(t0 + 5_000, 'fail');
  await failed.at(t0 + 10_000, [{ key: '11', offset: 9_000 }]);
  await failed.at(t0 + 120_000, []);
  assert.equal(failed.rows().length, 0);
});

test('a play whose session ends before its picture moved is counted as ended before the picture', async () => {
  const r = rig();
  await r.at(t0, []);
  await r.at(t0 + 5_000, [{ key: '11', offset: 0, state: 'buffering' }]);
  await r.at(t0 + 7_000, [{ key: '11', offset: 0, state: 'buffering' }]);
  await r.at(t0 + 9_000, []);
  // One that never moves in 90 s is "no picture in 90 s".
  await r.at(t0 + 20_000, [{ key: '22', offset: 0 }]);
  await r.at(t0 + 111_000, [{ key: '22', offset: 0 }]);
  const rows = r.rows();
  assert.deepEqual(rows.map((x) => [x.outcome, x.wait_ms]), [['ended', null], ['not-started', null]]);
  const line = viewingGuardLine(r.ps.summary(t0 + 120_000), t0 + 120_000)!;
  assert.match(line.state, /Main n=1, ended before the picture 1/);
  assert.match(line.state, /disk 2 n=1, no picture in 90 s 1/);
  assert.doesNotMatch(line.state, /quiet|Quiet/, 'a disk is said by its label, never its name');
});

/** Counted play starts on Main, one a few hours apart from `from`, with these waits. */
function seed(db: ReturnType<typeof openDb>, from: number, waits: number[], every = 4 * 3_600_000, excluded: string | null = null) {
  const ins = db.prepare("INSERT INTO play_starts (at, seen_at, wait_ms, disk, kind, buffering, stalls, outcome, excluded) VALUES (?, ?, ?, 'main', 'movie', 0, 0, 'started', ?)");
  waits.forEach((w, i) => ins.run(from + i * every, from + i * every + 5_000, w, excluded));
}

test("Main's baseline closes only with 3 days, 20 starts and two halves within 1 s", () => {
  assert.deepEqual([STAGE_CLOCK.baselineDays, STAGE_CLOCK.baselineStarts, STAGE_CLOCK.baselineHalvesMs], [3, 20, 1_000]);
  // 20 starts in under 3 days: not yet.
  const db = openDb(':memory:');
  const st = store();
  seed(db, t0, Array(20).fill(4_000), 3_000_000);
  assert.equal(maybeCloseBaseline(db, st, t0 + 2 * DAY_MS), null);
  // 3 days but 19 starts: not yet.
  const db2 = openDb(':memory:');
  seed(db2, t0, Array(19).fill(4_000));
  assert.equal(maybeCloseBaseline(db2, store(), t0 + 3 * DAY_MS + 1), null);
  // 3 days, 20 starts, halves 3 s and 5 s apart by 2 s: extended.
  const db3 = openDb(':memory:');
  const st3 = store();
  seed(db3, t0, [...Array(10).fill(3_000), ...Array(10).fill(5_000)]);
  assert.equal(maybeCloseBaseline(db3, st3, t0 + 3 * DAY_MS + 1), null);
  assert.match(viewingGuardLine({ since: t0, lastLookEnd: t0 + 3 * DAY_MS, looking: null, disks: [], excludedBy: {}, baseline: baselineNow(db3, st3.get) }, t0 + 3 * DAY_MS + 1)!.detail!, /collecting since 2026-11-27 — its 3 days have passed, 20 of 20 starts, halves 3\.0 s \/ 5\.0 s; it still waits for its two halves to agree within 1\.0 s/);
  // Days later it does not read "day 3 of 3" for ever: it says how long it has collected and what it still waits for.
  assert.match(baselineWords(baselineNow(db2, store().get), t0 + 10 * DAY_MS), /its 3 days have passed \(10 days now\), 19 of 20 starts.*it still waits for 1 more start/);
  assert.match(baselineWords(baselineNow(db2, store().get), t0 + DAY_MS + 1), /day 1 of 3, 19 of 20 starts/);
  // The next day brings starts that bring the halves together: it closes then.
  seed(db3, t0 + 3 * DAY_MS + 3_600_000, Array(10).fill(3_000), 3_600_000);
  const closed = maybeCloseBaseline(db3, st3, t0 + 4 * DAY_MS)!;
  assert.ok(closed);
  assert.equal(closed.n, 30);
  assert.equal(closed.worstMs, 5_000);
  assert.ok(Math.abs(closed.halvesMs[0] - closed.halvesMs[1]) <= 1_000);
  // Rows left out (a library copy ran) never count.
  const db4 = openDb(':memory:');
  seed(db4, t0, Array(20).fill(4_000), 4 * 3_600_000, 'library-copy');
  assert.equal(maybeCloseBaseline(db4, store(), t0 + 4 * DAY_MS), null);
});

test('the baseline survives a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-'));
  const file = path.join(dir, 'db.sqlite');
  const db = openDb(file);
  const st = store();
  seed(db, t0, Array(20).fill(4_000));
  const closed = maybeCloseBaseline(db, st, t0 + 4 * DAY_MS)!;
  db.close();
  // Core restarts: the rows and the stored baseline are read back; later slower starts change nothing stored.
  const again = openDb(file);
  seed(again, t0 + 5 * DAY_MS, Array(30).fill(20_000));
  assert.deepEqual(maybeCloseBaseline(again, st, t0 + 9 * DAY_MS), closed);
  assert.deepEqual(st.get<{ mainPlayStart: Baseline }>(BASELINE_KEY)!.mainPlayStart, closed);
  assert.match(baselineNow(again, st.get).stored ? 'stored' : '', /stored/);
  again.close();
});

test('spans of a library copy or Organize apply are left out', async () => {
  let why: string | null = 'library-copy';
  const r = rig({ excluded: () => why });
  await r.at(t0, []);
  await r.at(t0 + 5_000, [{ key: '11', offset: 0 }]);
  await r.at(t0 + 7_000, [{ key: '11', offset: 2_000 }]);
  await r.at(t0 + 9_000, []);
  why = 'organize';
  await r.at(t0 + 20_000, [{ key: '11', offset: 0, machine: 'tv-2' }]);
  await r.at(t0 + 22_000, [{ key: '11', offset: 2_000, machine: 'tv-2' }]);
  await r.at(t0 + 24_000, []);
  why = null;
  await r.at(t0 + 30_000, [{ key: '11', offset: 0, machine: 'tv-3' }]);
  await r.at(t0 + 32_000, [{ key: '11', offset: 2_000, machine: 'tv-3' }]);
  await r.at(t0 + 34_000, []);
  assert.deepEqual(r.rows().map((x) => x.excluded), ['library-copy', 'organize', null]);
  assert.equal(baselineNow(r.db, r.state.get).n, 1, 'only the start outside the spans counts');
  const p = r.ps.summary(t0 + 60_000);
  assert.deepEqual(p.excludedBy, { 'library-copy': 1, organize: 1 });
  assert.match(playStartsSection(p, t0 + 60_000), /Excluded spans \(7 d\): library-copy 1, organize 1/);
  assert.match(viewingGuardLine(p, t0 + 60_000)!.state, /Main n=3, median 8\.0 s, worst 8\.0 s/);
});

test('a look at the plays that stops ending is marked in State now', () => {
  const quiet = { since: t0, lastLookEnd: t0, looking: null, disks: [], excludedBy: {}, baseline: { stored: null, from: null, n: 0, halvesMs: null } };
  assert.deepEqual(viewingGuardLine(quiet, t0 + 60_000)!.broken, []);
  assert.equal(viewingGuardLine(quiet, t0 + 11 * 60_000)!.broken.length, 1);
  assert.equal(viewingGuardLine({ ...quiet, lastLookEnd: t0 + 11 * 60_000 - 1, looking: t0 }, t0 + 11 * 60_000)!.broken.length, 1);
  assert.deepEqual(viewingGuardLine(quiet, t0 + 11 * 60_000, false)!.broken, [], 'no Plex connected: no look is owed');
  assert.equal(viewingGuardLine(undefined, t0), null);
});
