// "Count them the same way" (Nov 29): a show's episode ordering in Plex set to the shows engine's (TheTVDB aired), the
// owner's earlier value saved so that "Put back Plex's own numbering" restores exactly it, and the watched marks saved by
// title before the change and put back by title after it. The stand-in Plex renumbers like the real one: in TheMovieDB's
// order the two-part first story is ONE episode; in TheTVDB's it is two, and every later episode is one number higher.
// Its watched marks stay on the item numbers (the worst a change of ordering does: marks land on other stories). Titles
// are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { orderConfirm, orderBusyOf, orderTick, orderLine, orderReport, restorable, forgetOrderFlights, ORDER_KEY, SETTLE_MS, RUN_MS, MARKS_MS } = await import('../src/engines/showorder.ts');
const { compareNumbering, plexLook, sameTitle, seasonLook } = await import('../src/engines/numbering.ts');

const TVDB = ['Iron Gate (1)', 'Iron Gate (2)', 'Paper Moon Harbor', 'Seven Lanterns', 'If Wishes Were Ponies', 'Cold River'];
const TMDB = ['Iron Gate', 'Paper Moon Harbor', 'Seven Lanterns', 'If Wishes…', 'Cold River'];
// The library's files (a renumbering moves no file): the joined first story is one file in both its parts.
const TMDB_FILES = ['/tv/S01E01.mkv', '/tv/S01E03.mkv', '/tv/S01E04.mkv', '/tv/S01E05.mkv', '/tv/S01E06.mkv'];
const TVDB_FILES = ['/tv/S01E01.mkv', '/tv/S01E01.mkv', '/tv/S01E03.mkv', '/tv/S01E04.mkv', '/tv/S01E05.mkv', '/tv/S01E06.mkv'];

function world(o: { start?: string; silentSet?: boolean; neverRenumbers?: boolean; options?: string[]; raw?: null; agent?: 'legacy' | 'new' } = {}) {
  let ordering = o.start ?? 'tmdbAiring';
  /** What Plex shows now (it renumbers only at a refresh). */
  let shown = ordering;
  // Watched marks by item number: the TMDB order's "Iron Gate" (1) and "Paper Moon Harbor" (2) watched; stopped in "Seven Lanterns".
  const watched = new Map<number, { viewCount: number; viewOffset: number; lastViewedAt: number }>([
    [1, { viewCount: 1, viewOffset: 0, lastViewedAt: 1000 }],
    [2, { viewCount: 1, viewOffset: 0, lastViewedAt: 1000 }],
    [3, { viewCount: 0, viewOffset: 600_000, lastViewedAt: 1000 }],
  ]);
  const calls: string[] = [];
  let now = 1_700_000_000_000;
  const tvdb = () => shown === 'aired' || shown === 'tvdbAiring';
  const titles = () => (tvdb() ? TVDB : TMDB);
  const plex = {
    showKey: async () => '77',
    ordering: async () => {
      calls.push('ordering');
      return { value: ordering, options: o.options ?? ['', 'tmdbAiring', 'aired', 'dvd', 'absolute'], ...('raw' in o ? { raw: o.raw } : {}), ...(o.agent ? { agent: o.agent } : {}) };
    },
    setOrdering: async (_k: string, v: string) => {
      calls.push(`set ${v}`);
      if (o.silentSet) {
        ordering = v; // it took it, but its answer was lost
        throw new Error('did not answer within 15000 ms');
      }
      ordering = v;
    },
    refresh: async (_k?: string) => {
      calls.push('refresh');
      if (!o.neverRenumbers) shown = ordering;
    },
    leaves: async () => titles().map((t, i) => ({ ratingKey: String(100 + i + 1), season: 1, index: i + 1, title: t, files: [(tvdb() ? TVDB_FILES : TMDB_FILES)[i]], sizes: [], viewCount: watched.get(i + 1)?.viewCount ?? 0, viewOffset: watched.get(i + 1)?.viewOffset ?? 0, lastViewedAt: watched.get(i + 1)?.lastViewedAt ?? 0 })),
    setWatched: async (key: string, w: boolean) => {
      calls.push(`${w ? 'scrobble' : 'unscrobble'} ${key}`);
      const n = Number(key) - 100;
      watched.set(n, { viewCount: w ? 1 : 0, viewOffset: 0, lastViewedAt: w ? Math.floor(now / 1000) : 0 });
    },
    setProgress: async (key: string, ms: number) => {
      calls.push(`progress ${key} ${ms}`);
      const n = Number(key) - 100;
      watched.set(n, { viewCount: 0, viewOffset: ms, lastViewedAt: Math.floor(now / 1000) });
    },
  };
  const engine = {
    get: async (p: string) => {
      if (p === '/series/5') return { title: 'Made Up Harbor', year: 1993, tvdbId: 555 };
      if (p === '/series/6') return { title: 'Other Made Up', year: 1995, tvdbId: 666 };
      if (p.startsWith('/episode?seriesId=')) return TVDB.map((t, i) => ({ id: i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: true }));
      throw new Error(`unexpected ${p}`);
    },
  };
  const m = new Map<string, unknown>();
  const store = { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  const logs: string[] = [];
  const deps = { engine: engine as never, store, plex: () => plex, log: (x: string) => void logs.push(x), now: () => now };
  forgetOrderFlights();
  return { deps, store, calls, watched, logs, plex, advance: (ms: number) => void (now += ms), ordering: () => ordering, setOrdering: (v: string) => void (ordering = v) };
}
type Run = { phase: string; from: string; to: string; marks: { title: string; watched: boolean; offset: number }[]; verdict?: string; why?: string; marksBack?: { watched: number; unwatched: number; progress: number } };
const last = (w: ReturnType<typeof world>) => (w.store.get<Run[]>(ORDER_KEY) ?? []).at(-1)!;

test('counting like the shows engine saves the earlier ordering and the watched marks by title before the change, then puts lost marks back by title', async () => {
  const w = world();
  const a = await orderConfirm(w.deps, 5);
  assert.deepEqual(a, { ok: true });
  const r = last(w);
  assert.equal(r.from, 'tmdbAiring');
  assert.equal(r.to, 'aired');
  // Saved before the change: the order of calls shows the read of the marks came before the set.
  assert.deepEqual(r.marks.filter((m) => m.watched).map((m) => m.title), ['Iron Gate', 'Paper Moon Harbor']);
  assert.equal(r.marks.find((m) => m.title === 'Seven Lanterns')!.offset, 600_000);
  assert.ok(w.calls.indexOf('set aired') < w.calls.indexOf('refresh'));
  assert.equal(r.phase, 'checking');
  // Plex is read only once it had the time to renumber.
  await orderTick(w.deps);
  assert.equal(last(w).phase, 'checking');
  w.advance(SETTLE_MS + 1);
  await orderTick(w.deps);
  // Renumbered: the marks are given back in the same round.
  assert.equal(last(w).verdict, 'same');
  const done = last(w);
  assert.equal(done.phase, 'done');
  // In the new order: both parts of "Iron Gate" (items 1, 2) and "Paper Moon Harbor" (item 3) watched; the stop given
  // back to "Seven Lanterns" (item 4); nothing else marked.
  assert.equal(w.watched.get(1)!.viewCount, 1);
  assert.equal(w.watched.get(2)!.viewCount, 1);
  assert.equal(w.watched.get(3)!.viewCount, 1);
  assert.equal(w.watched.get(4)!.viewOffset, 600_000);
  assert.equal(w.watched.get(4)!.viewCount, 0);
  assert.deepEqual(done.marksBack, { watched: 1, unwatched: 0, progress: 1, failed: 0, unmatched: 0 });
  assert.match(orderReport(w.store.get), /"tmdbAiring" → "aired" · done · same/);
});

test('put back restores exactly the ordering the show had before, and its marks again', async () => {
  const w = world({ start: '' }); // the library's default
  await orderConfirm(w.deps, 5);
  w.advance(SETTLE_MS + 1);
  await orderTick(w.deps);
  await orderTick(w.deps);
  assert.equal(last(w).phase, 'done');
  assert.ok(restorable(w.store, 5));
  const b = await orderConfirm(w.deps, 5, true);
  assert.deepEqual(b, { ok: true });
  assert.equal(w.ordering(), '');
  assert.ok(w.calls.includes('set '));
  w.advance(2 * SETTLE_MS + 1);
  await orderTick(w.deps);
  await orderTick(w.deps);
  assert.equal(last(w).phase, 'done');
  assert.equal(restorable(w.store, 5), null);
  assert.deepEqual(await orderConfirm(w.deps, 5, true), { ok: false, why: 'nothing_to_restore' });
});

test('a change whose answer was lost is decided by reading the ordering at the next round, never sent blindly', async () => {
  const w = world({ silentSet: true });
  assert.deepEqual(await orderConfirm(w.deps, 5), { ok: true });
  assert.equal(last(w).phase, 'setting');
  await orderTick(w.deps);
  // Plex says it has it: refreshed, not set again.
  assert.equal(w.calls.filter((c) => c.startsWith('set ')).length, 1);
  assert.equal(last(w).phase, 'checking');
});

test('one numbering change at a time over all shows, and a second tap on the same show is the same run', async () => {
  const w = world();
  await orderConfirm(w.deps, 5);
  assert.deepEqual(await orderConfirm(w.deps, 5), { ok: true, already: true });
  assert.deepEqual(await orderConfirm(w.deps, 6), { ok: false, why: 'busy' });
});

test('a Plex that never renumbers is read as it is after the wait, and a run that cannot end is closed at its limit', async () => {
  const w = world({ neverRenumbers: true });
  await orderConfirm(w.deps, 5);
  w.advance(6 * 60_000);
  await orderTick(w.deps);
  assert.equal(w.calls.filter((c) => c === 'refresh').length, 2); // asked once more after 5 minutes
  // From here Plex stops answering its episodes: the marks wait (never "done" on a guess), for a day at most.
  const leaves = w.plex.leaves;
  w.plex.leaves = async () => {
    throw new Error('silent');
  };
  w.advance(20 * 60_000);
  await orderTick(w.deps);
  assert.equal(last(w).phase, 'marks');
  assert.equal(last(w).verdict, 'notKnown');
  w.advance(MARKS_MS);
  await orderTick(w.deps);
  assert.equal(last(w).phase, 'failed');
  assert.equal(last(w).why, 'marks_plex_silent');
  // Its ordering did change: "Put back Plex's own numbering" is offered.
  assert.ok(restorable(w.store, 5));
  w.plex.leaves = leaves;
});

test('somebody watching: the change is refused, and the marks wait for the viewing to end', async () => {
  const w = world();
  let busy: string | null = 'viewing_now';
  const deps = { ...w.deps, busy: () => busy, watching: () => busy === 'viewing_now' };
  assert.deepEqual(await orderConfirm(deps, 5), { ok: false, why: 'viewing_now' });
  busy = null;
  await orderConfirm(deps, 5);
  busy = 'viewing_now';
  w.advance(SETTLE_MS + 1);
  await orderTick(deps);
  assert.equal(last(w).phase, 'marks');
  busy = null;
  await orderTick(deps);
  assert.equal(last(w).phase, 'done');
});

test('an episode watched after the change began keeps its mark (only the change\'s marks are taken away)', async () => {
  const w = world();
  // In the TMDB order nothing at number 5; mark item 5 watched after the run begins (the owner watched it meanwhile).
  await orderConfirm(w.deps, 5);
  w.advance(SETTLE_MS + 1);
  await orderTick(w.deps);
  w.watched.set(6, { viewCount: 1, viewOffset: 0, lastViewedAt: Math.floor((Date.now() + 10 ** 12) / 1000) });
  await orderTick(w.deps);
  assert.equal(w.watched.get(6)!.viewCount, 1);
});

test("a Plex that is not set up, or not answering, changes nothing and says so", async () => {
  const w = world();
  assert.deepEqual(await orderConfirm({ ...w.deps, plex: () => null }, 5), { ok: false, why: 'plex_off' });
  w.plex.ordering = async () => {
    throw new Error('silent');
  };
  assert.deepEqual(await orderConfirm(w.deps, 5), { ok: false, why: 'plex_silent' });
  assert.equal(w.store.get(ORDER_KEY), null);
});

test("State now names a run left open past its limit", () => {
  const at = 1_700_000_000_000;
  const get = <T,>(k: string) => (k === ORDER_KEY ? ([{ seriesId: 5, show: 'Made Up Harbor (1993)', key: '77', at, phase: 'checking', phaseAt: at, from: '', to: 'aired', marks: [] }] as T) : null);
  assert.equal(orderLine(get, at + 60_000).broken.length, 0);
  assert.equal(orderLine(get, at + RUN_MS + 11 * 60_000).broken.length, 1);
});

test('the numbering comparison: titles at another number differ; another language is not comparable; a file Plex shows rightly is never called shifted', () => {
  const engine = TVDB.map((t, i) => ({ id: i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: true }));
  const tmdb = TMDB.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [1000 + i] }));
  const [s] = compareNumbering(engine, tmdb);
  assert.equal(s.differs, true);
  assert.equal(s.plex, 5);
  assert.equal(s.engine, 6);
  assert.ok(sameTitle('If Wishes…', 'If Wishes Were Ponies'));
  assert.ok(!sameTitle('Cold', 'Cold River'));
  const [same] = compareNumbering(engine, TVDB.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [] })));
  assert.equal(same.differs, false);
  const [other] = compareNumbering(engine, TVDB.map((_, i) => ({ season: 1, index: i + 1, title: `שם ${i}`, sizes: [] })));
  assert.equal(other.comparable, false);
  assert.equal(other.differs, false);
  // The pack's "Seven Lanterns" (TMDB E03) imported into the engine's E03 ("Paper Moon Harbor"): Plex shows it at 3,
  // under its own title. Right, though it is also at the engine's number.
  const look = plexLook({ name: 'Made.Up.Harbor.S01E03.Seven.Lanterns.480p.WEB-DL.x264-GRP', size: 1002, at: [3], holds: [{ number: 4, title: 'Seven Lanterns' }] }, 1, tmdb);
  assert.equal(look, 'right');
  const shifted = plexLook({ name: 'Made.Up.Harbor.S01E03.Seven.Lanterns.480p.WEB-DL.x264-GRP', size: 1002, at: [3], holds: [{ number: 4, title: 'Seven Lanterns' }] }, 1, TVDB.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [1000 + i] })));
  assert.equal(shifted, 'asEngine');
  assert.equal(seasonLook(['right', 'notFound']), 'right');
  assert.equal(seasonLook(['right', 'asEngine']), 'mixed');
});

test("the report's section names the shows whose Plex numbering differs, with Plex's ordering now; a silent Plex is not known, never the same", async () => {
  const { numberingSection, numberingLine } = await import('../src/engines/numbering.ts');
  const series = [
    { id: 5, title: 'Made Up Harbor', sortTitle: 'made up harbor', year: 1993, tvdbId: 555, statistics: { episodeFileCount: 6 } },
    { id: 6, title: 'Calm Show', sortTitle: 'calm show', year: 2001, tvdbId: 666, statistics: { episodeFileCount: 6 } },
    { id: 7, title: 'Quiet One', sortTitle: 'quiet one', year: 2005, tvdbId: 777, statistics: { episodeFileCount: 6 } },
  ];
  const get = (async (p: string) => {
    if (p === '/series') return series;
    if (p.startsWith('/episode?')) return TVDB.map((t, i) => ({ id: i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: true }));
    throw new Error(p);
  }) as never;
  const plex = async (q: { tvdbId: number | null }) =>
    q.tvdbId === 555 ? Object.assign(TMDB.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [] })), { ordering: 'tmdbAiring' }) : q.tvdbId === 666 ? Object.assign(TVDB.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [] })), { ordering: 'aired' }) : new Promise<never>(() => {});
  const r = await numberingSection(get, plex as never, { now: () => 1_700_000_000_000, callMs: 50 });
  assert.match(r.text, /^Shows whose Plex numbering differs: at least 1 \(of 2 shows read in Plex\); not in Plex: 0; titles not comparable: 0; not known: 1/);
  assert.match(r.text, /Made Up Harbor \(1993\): S01 Plex 5 vs 6 .* — Plex ordering now: TheMovieDB \(aired\)/);
  assert.ok(!/Calm Show \(2001\):/.test(r.text));
  assert.match(r.text, /Not known \(Plex or the shows engine did not answer\): Quiet One \(2005\)/);
  assert.deepEqual(r.kept!.shows, [{ seriesId: 5, seasons: [1] }]);
  assert.equal(numberingLine(r.kept)!.state, '1 (of 2 read)');
});

// Review of Nov 29: marks are matched by the exact title (part marks kept), and only a mark the change itself moved is
// touched; a run whose ordering may have changed always gives the saved marks back, even past its time limit.
const { putMarksBack } = await import('../src/engines/showorder.ts');

test('marks put back by title never mark the second part of a two-part story watched when only the first was', async () => {
  // Both orders keep the finale's two parts apart; the owner watched part 1 and stopped 15 minutes into part 2.
  const marks = [
    { season: 1, index: 5, title: 'Black Tide (1)', watched: true, offset: 0 },
    { season: 1, index: 6, title: 'Black Tide (2)', watched: false, offset: 900_000 },
  ];
  // After the change Plex still has both marks right (nothing was lost).
  const leaves = [
    { ratingKey: '205', season: 1, index: 5, title: 'Black Tide (1)', viewCount: 1, viewOffset: 0, lastViewedAt: 1000 },
    { ratingKey: '206', season: 1, index: 6, title: 'Black Tide (2)', viewCount: 0, viewOffset: 900_000, lastViewedAt: 1000 },
  ];
  const calls: string[] = [];
  const plex = { setWatched: async (k: string, v: boolean) => void calls.push(`${v ? 'scrobble' : 'unscrobble'} ${k}`), setProgress: async (k: string, ms: number) => void calls.push(`progress ${k} ${ms}`) } as never;
  await putMarksBack(plex, { key: '77', marks, at: 1_700_000_000_000 }, leaves);
  assert.deepEqual(calls, []);
});

test('titles that start alike ("Homecoming", "Homecoming Day") keep their own marks', async () => {
  const marks = [
    { season: 2, index: 1, title: 'Homecoming', watched: true, offset: 0 },
    { season: 2, index: 2, title: 'Homecoming Day', watched: false, offset: 0 },
  ];
  const leaves = [
    { ratingKey: '301', season: 2, index: 1, title: 'Homecoming', viewCount: 1, viewOffset: 0, lastViewedAt: 1000 },
    { ratingKey: '302', season: 2, index: 2, title: 'Homecoming Day', viewCount: 0, viewOffset: 0, lastViewedAt: 0 },
  ];
  const calls: string[] = [];
  const plex = { setWatched: async (k: string, v: boolean) => void calls.push(`${v ? 'scrobble' : 'unscrobble'} ${k}`), setProgress: async () => {} } as never;
  await putMarksBack(plex, { key: '77', marks, at: 1_700_000_000_000 }, leaves);
  assert.deepEqual(calls, []);
});

test('a run closed at its time limit after Plex renumbered still gives the saved marks back', async () => {
  const w = world();
  await orderConfirm(w.deps, 5);
  assert.equal(last(w).phase, 'checking'); // Plex renumbered at the refresh; marks now sit on other stories
  // Core is down (an update that failed, the Mac restarted) for 46 minutes; Plex is fine.
  w.advance(RUN_MS + 60_000);
  await orderTick(w.deps);
  const r = last(w);
  // In TheTVDB's order "Paper Moon Harbor" is item 3 and was watched; "Seven Lanterns" (item 4) had the stop.
  assert.ok(w.watched.get(3)?.viewCount === 1 && w.watched.get(4)?.viewOffset === 600_000,
    `run ${r.phase}/${r.why}; item 3 viewCount ${w.watched.get(3)?.viewCount}, item 4 offset ${w.watched.get(4)?.viewOffset ?? 0}; marks put back: ${JSON.stringify(r.marksBack ?? null)}`);
});

// Re-review of Nov 29: a mark follows the episode's FILE (a renumbering moves no file); the title only where no file
// tells; and nothing is given back before Plex has renumbered.
test('a title spelled otherwise in the new order ("If Wishes…" / "If Wishes Were Ponies") does not keep a mark the change moved onto it', async () => {
  const marks = [
    { season: 1, index: 4, title: 'If Wishes…', watched: false, offset: 0 },
    { season: 1, index: 5, title: 'Cold River', watched: true, offset: 0 },
  ];
  // TheTVDB's order, marks left on the item numbers: item 5 is now "If Wishes Were Ponies" and carries Cold River's mark.
  const leaves = [
    { ratingKey: '105', season: 1, index: 5, title: 'If Wishes Were Ponies', viewCount: 1, viewOffset: 0, lastViewedAt: 1000 },
    { ratingKey: '106', season: 1, index: 6, title: 'Cold River', viewCount: 0, viewOffset: 0, lastViewedAt: 0 },
  ];
  const calls: string[] = [];
  const plex = { setWatched: async (k: string, v: boolean) => void calls.push(`${v ? 'scrobble' : 'unscrobble'} ${k}`), setProgress: async () => {} } as never;
  await putMarksBack(plex, { key: '77', marks, at: 1_700_000_000_000 }, leaves);
  assert.deepEqual(calls.sort(), ['scrobble 106', 'unscrobble 105']);
});

test('marks are not given back (and the run closed) before Plex has renumbered', async () => {
  const o = { neverRenumbers: true };
  const w = world(o);
  await orderConfirm(w.deps, 5);
  // Plex's refresh waits behind a long scan: after the 20-minute wait the run reads Plex as it is.
  w.advance(6 * 60_000);
  await orderTick(w.deps);
  w.advance(21 * 60_000);
  await orderTick(w.deps);
  await orderTick(w.deps);
  const r = last(w);
  // Then Plex finally renumbers; the marks land on other stories.
  o.neverRenumbers = false;
  await w.plex.refresh('77');
  for (let i = 0; i < 3; i++) { w.advance(5 * 60_000); await orderTick(w.deps); }
  assert.ok(w.watched.get(3)?.viewCount === 1, `run was ${r.phase} (${r.verdict}) before Plex renumbered; now ${last(w).phase}; "Paper Moon Harbor" (item 3) viewCount ${w.watched.get(3)?.viewCount ?? 0}`);
});

test('a mark follows its file: a story Plex now counts as two parts keeps its mark on both, and a stop the change moved is cleared', async () => {
  const marks = [
    { season: 1, index: 1, title: 'Iron Gate', watched: true, offset: 0, files: ['/tv/S01E01.mkv'] },
    { season: 1, index: 2, title: 'Paper Moon Harbor', watched: false, offset: 0, files: ['/tv/S01E03.mkv'] },
    { season: 1, index: 3, title: 'Seven Lanterns', watched: false, offset: 600_000, files: ['/tv/S01E04.mkv'] },
  ];
  // After the change Plex's items kept their marks by number: item 2 ("Iron Gate (2)") watched; item 3 ("Paper Moon
  // Harbor") holds the stop of "Seven Lanterns".
  const leaves = [
    { ratingKey: '101', season: 1, index: 1, title: 'Iron Gate (1)', files: ['/tv/S01E01.mkv'], viewCount: 1, viewOffset: 0, lastViewedAt: 1000 },
    { ratingKey: '102', season: 1, index: 2, title: 'Iron Gate (2)', files: ['/tv/S01E01.mkv'], viewCount: 0, viewOffset: 0, lastViewedAt: 0 },
    { ratingKey: '103', season: 1, index: 3, title: 'Paper Moon Harbor', files: ['/tv/S01E03.mkv'], viewCount: 0, viewOffset: 600_000, lastViewedAt: 1000 },
    { ratingKey: '104', season: 1, index: 4, title: 'Seven Lanterns', files: ['/tv/S01E04.mkv'], viewCount: 0, viewOffset: 0, lastViewedAt: 0 },
  ];
  const calls: string[] = [];
  const plex = { setWatched: async (k: string, v: boolean) => void calls.push(`${v ? 'scrobble' : 'unscrobble'} ${k}`), setProgress: async (k: string, ms: number) => void calls.push(`progress ${k} ${ms}`) } as never;
  await putMarksBack(plex, { key: '77', marks, at: 1_700_000_000_000 }, leaves);
  assert.deepEqual(calls.sort(), ['progress 103 0', 'progress 104 600000', 'scrobble 102']);
});

test('an episode the owner marked by hand since the change began is left alone', async () => {
  const marks = [{ season: 1, index: 1, title: 'Cold River', watched: true, offset: 0, files: ['/tv/a.mkv'] }];
  // Unmarked by the owner after the run began (Plex keeps the time of that view).
  const leaves = [{ ratingKey: '101', season: 1, index: 1, title: 'Cold River', files: ['/tv/a.mkv'], viewCount: 0, viewOffset: 0, lastViewedAt: 1_700_000_100 }];
  const calls: string[] = [];
  const plex = { setWatched: async (k: string) => void calls.push(k), setProgress: async (k: string) => void calls.push(k) } as never;
  await putMarksBack(plex, { key: '77', marks, at: 1_700_000_000_000 }, leaves);
  assert.deepEqual(calls, []);
});

// Nov 29, the owner's Mac: Plex's current TV agent offers "tvdbAiring" for TheTVDB's aired order, not the older "aired";
// asking for "aired" was refused as "not offered" although Plex offers exactly that way of counting.
const NEW_AGENT = ['', 'tmdbAiring', 'tvdbAiring', 'tvdbDvd', 'tvdbAbsolute'];

test("a show on Plex's current agent is counted like the download program with the value Plex offers (tvdbAiring), and can be put back", async () => {
  const w = world({ options: NEW_AGENT, start: '' });
  assert.deepEqual(await orderConfirm(w.deps, 5), { ok: true });
  assert.equal(last(w).to, 'tvdbAiring');
  assert.ok(w.calls.includes('set tvdbAiring'));
  w.advance(SETTLE_MS + 1);
  await orderTick(w.deps);
  assert.equal(last(w).phase, 'done');
  assert.equal(last(w).verdict, 'same');
  assert.ok(restorable(w.store, 5), 'Put back is offered');
  assert.deepEqual(await orderConfirm(w.deps, 5, true), { ok: true });
  assert.equal(last(w).to, '');
  // The report's line counts the show as counted like the download program while it was.
  assert.match(orderLine(w.store.get, Date.now()).state, /show\(s\) counted/);
});

test('a show already counted with either value of TheTVDB aired is already right: nothing is sent', async () => {
  const w = world({ options: NEW_AGENT, start: 'aired' });
  assert.deepEqual(await orderConfirm(w.deps, 5), { ok: true, already: true });
  assert.ok(!w.calls.some((c) => c.startsWith('set')));
});

test("Plex's showOrdering setting is logged word for word when the change is asked, and every refusal with its reason", async () => {
  const w = world({ options: ['', 'tmdbAiring', 'tvdbDvd'] });
  const a = await orderConfirm(w.deps, 5);
  assert.deepEqual(a, { ok: false, why: 'not_offered' });
  assert.ok(w.logs.some((l) => /Made Up Harbor \(1993\): Plex's ordering setting: .*values read: "", "tmdbAiring", "tvdbDvd"/.test(l)), w.logs.join('\n'));
  assert.ok(w.logs.some((l) => /show 5: "Count them the same way" refused \(not_offered\)/.test(l)));
  const b = world({ options: NEW_AGENT });
  assert.deepEqual(await orderConfirm({ ...b.deps, busy: () => 'organize_running' }, 5), { ok: false, why: 'organize_running' });
  assert.ok(b.logs.some((l) => /refused \(organize_running\)/.test(l)));
});

test("a show matched with Plex's older agent (no ordering setting at all) is refused as such, never as 'not offered'", async () => {
  const w = world({ options: [], raw: null, agent: 'legacy' });
  assert.deepEqual(await orderConfirm(w.deps, 5), { ok: false, why: 'old_agent' });
  assert.ok(!w.calls.some((c) => c.startsWith('set')));
  assert.ok(w.logs.some((l) => /no showOrdering setting \(agent: legacy/.test(l)));
  // A show on the current agent whose answer lists no values is asked with the current agent's value.
  const n = world({ options: [], raw: null, agent: 'new' });
  assert.deepEqual(await orderConfirm(n.deps, 5), { ok: true });
  assert.equal(last(n).to, 'tvdbAiring');
});

test('only a job really running refuses the change, named by its code; the engines starting, an update or a self-test do not', () => {
  const calm = { libraryMove: false, itemsMoving: false, diskRename: false, diskErase: false, organize: false, stopEverything: false, diskDisconnected: false, moveMac: false, seasonPlace: false, watching: false };
  // Nothing in the list stands for the engines starting or held, an update on its way, or the self-test: none refuses.
  assert.equal(orderBusyOf(calm), null);
  assert.equal(orderBusyOf({ ...calm, libraryMove: true }), 'library_move_running');
  assert.equal(orderBusyOf({ ...calm, itemsMoving: true }), 'move_running');
  assert.equal(orderBusyOf({ ...calm, stopEverything: true }), 'stop_everything');
  assert.equal(orderBusyOf({ ...calm, seasonPlace: true }), 'season_place_running');
  assert.equal(orderBusyOf({ ...calm, moveMac: true }), 'move_preparing');
  assert.equal(orderBusyOf({ ...calm, watching: true, organize: true }), 'viewing_now');
});
