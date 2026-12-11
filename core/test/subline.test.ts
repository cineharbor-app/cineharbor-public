// The shadow line of subtitles (engines/subline.ts): it works out what CineHarbor's own line would ask, and asks
// nothing. The engine here is a stand-in that fails the test on anything but a read; every title is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shadowLine, lineSection, lineToday, siteRooms, LINE_KEY } from '../src/engines/subline.ts';
import { SITE_COUNT_KEY } from '../src/engines/sitecount.ts';
import { stateNow } from '../src/system/statenow.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 10, 28, 12, 0, 0);
const memState = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
};
type Row = Record<string, unknown>;
const he = [{ code2: 'he' }];
const heEn = [{ code2: 'he' }, { code2: 'en' }];
let serial = 1000;
const ep = (show: string, seriesId: number, s: number, e: number, missing: Row[] = he, id = serial++): Row => ({ seriesTitle: show, episode_number: `${s}x${e}`, sonarrSeriesId: seriesId, sonarrEpisodeId: id, missing_subtitles: missing });
const film = (title: string, id: number, missing: Row[] = he): Row => ({ title, radarrId: id, missing_subtitles: missing });

function engine(o: { tv?: () => Row[] | null; movie?: () => Row[] | null }) {
  const asked: string[] = [];
  const never = (what: string) => async () => assert.fail(`the shadow line must never ${what}`);
  const list = (rows: Row[] | null) => {
    if (rows === null) throw new Error('made-up failure');
    return { data: rows, total: rows.length };
  };
  return {
    asked,
    client: {
      get: async (p: string) => {
        asked.push(p);
        if (p.startsWith('/episodes/wanted')) return list(o.tv ? o.tv() : []);
        if (p.startsWith('/movies/wanted')) return list(o.movie ? o.movie() : []);
        return assert.fail(`unexpected read ${p}`);
      },
      post: never('post'),
      patch: never('patch'),
      put: never('put'),
      del: never('delete'),
    },
  };
}

function line(e: ReturnType<typeof engine>, o: { state?: ReturnType<typeof memState>; now?: () => number; rests?: () => string | null; stopped?: () => boolean; ready?: () => boolean } = {}) {
  const state = o.state ?? memState();
  let t = T;
  const now = o.now ?? (() => t);
  return {
    state,
    at: (ms: number) => void (t = ms),
    l: shadowLine({
      store: state,
      bazarr: () => e.client as never,
      enginesReady: async () => (o.ready ? o.ready() : true),
      stopped: () => (o.stopped ? o.stopped() : false),
      restsFile: o.rests ?? (() => null),
      zone: () => 'UTC',
      now,
    }),
  };
}
type Stored = { items: Record<string, { next: number; tries: number; c?: string }>; days?: Record<string, Record<string, number>> };
const rec = (state: ReturnType<typeof memState>) => state.get<Stored>(LINE_KEY)!;
/** The report's list of next asks, as `class title`. */
const nextAsks = (state: ReturnType<typeof memState>, t: number) =>
  lineSection(state, t)
    .split('\n')
    .filter((x) => /^\s+\d+\. /.test(x))
    .map((x) => x.replace(/^\s+\d+\. ([A-D]) (Hebrew, else English|Hebrew)\s+/, '$1 $2|').replace(/ \(asked.*$| — past.*$/, ''));

test('the line asks the engine nothing but its wanted lists, and orders being watched, then arrived, then the rest newest first', async () => {
  const tv = [
    ...[1, 2, 3, 4, 5, 6].map((n) => ep('Made Up Show', 1, 1, n, he, 100 + n)),
    ep('Fresh Arrival', 2, 1, 1, he, 200),
    ep('Old Thing', 3, 2, 5, he, 300),
    ep('Old Thing', 3, 2, 6, he, 301),
  ];
  const e = engine({ tv: () => tv, movie: () => [film('Imagined Film', 7)] });
  const { state, l, at } = line(e);
  // Played S01E02 to the end three days ago: the next three wanted episodes are being watched.
  state.set('watch.log', [{ kind: 'episode', title: 'Made Up Show', episode: 'S01E02 · Pilot two', at: T - 3 * DAY, progress: 100 }]);
  l.arrive([{ kind: 'tv', libraryId: 2, episodeId: 200 }]);
  await l.round();
  at(T + 15 * MIN);
  await l.round();
  assert.ok(e.asked.every((p) => p.startsWith('/episodes/wanted?') || p.startsWith('/movies/wanted?')), e.asked.join(', '));
  assert.equal(e.asked.length, 2, 'one list a round');
  const order = nextAsks(state, T + 15 * MIN);
  // The first round already "asked" 15 (one a minute): all of these were due at its time; what is left now is none.
  assert.deepEqual(order, []);
  const s = rec(state);
  // The order as the first round saw it, from its classes.
  assert.equal(s.items.e103.c, 'B');
  assert.equal(s.items.e105.c, 'B');
  assert.equal(s.items.e106.c, 'D', 'only the next three');
  assert.equal(s.items.e101.c, 'D', 'one already watched is not being watched');
  assert.equal(s.items.e200.c, 'C');
  assert.equal(s.items.e300.c, 'D');
  assert.equal(rec(state).days![new Date(T).toISOString().slice(0, 10)].B, 3);
});

test('the order of the next asks: being watched, arrived, then the rest by the newest first', async () => {
  const tv = [ep('Made Up Show', 1, 1, 3, he, 103), ep('Made Up Show', 1, 1, 4, he, 104), ep('Fresh Arrival', 2, 1, 1, he, 200), ep('Old Thing', 3, 2, 5, he, 300), ep('Old Thing', 3, 2, 6, he, 301)];
  const e = engine({ tv: () => tv, movie: () => [film('Imagined Film', 7)] });
  // Stopped on purpose: the round reads nothing and asks nothing; the lists are given by the library's reader.
  const { state, l } = line(e, { ready: () => true });
  state.set('watch.log', [{ kind: 'episode', title: 'Made Up Show (2024)', episode: 'S01E02 · x', at: T - DAY, progress: 100 }]);
  l.arrive([{ kind: 'tv', libraryId: 2, episodeId: 200 }]);
  l.take('tv', tv, T - MIN);
  l.take('movie', [film('Imagined Film', 7)], T - MIN);
  // Nothing due yet: the round of the hand-over is made at the minute it starts (no minute to ask in).
  state.set(LINE_KEY, { lastAt: T });
  await l.round();
  assert.deepEqual(e.asked, [], 'lists handed over by the library are not asked again');
  assert.deepEqual(nextAsks(state, T), ['B Hebrew|Made Up Show 1x03', 'B Hebrew|Made Up Show 1x04', 'C Hebrew|Fresh Arrival 1x01', 'D Hebrew|Imagined Film', 'D Hebrew|Old Thing 2x06', 'D Hebrew|Old Thing 2x05']);
});

test('Hebrew first: English only for what is being watched, or after 48 hours with no Hebrew', async () => {
  const tv = [ep('Watched Show', 1, 1, 1, heEn, 11), ep('New Show', 2, 1, 1, heEn, 21)];
  const e = engine({ tv: () => tv });
  const { state, l, at } = line(e);
  // The first read: everything listed is old. A later item is new: English waits 48 hours.
  await l.round();
  tv.push(ep('Later Show', 3, 1, 1, heEn, 31));
  state.set('watch.log', [{ kind: 'episode', title: 'Watched Show', episode: 'S01E01 · x', at: T, progress: 30 }]);
  at(T + 31 * MIN);
  state.set(LINE_KEY, { ...rec(state), lastAt: T + 31 * MIN, readAt: { e: T, m: T + 31 * MIN } });
  await l.round();
  const t = T + 31 * MIN;
  const s = rec(state);
  for (const k of Object.keys(s.items)) s.items[k].next = 0;
  state.set(LINE_KEY, s);
  assert.deepEqual(nextAsks(state, t), ['B Hebrew, else English|Watched Show 1x01', 'D Hebrew|Later Show 1x01', 'D Hebrew, else English|New Show 1x01']);
  assert.deepEqual(nextAsks(state, t + 49 * HOUR).find((x) => x.includes('Later Show')), 'D Hebrew, else English|Later Show 1x01');
});

test('a long show that arrived at once is at most 10 a day in the arrived class; the rest of it waits with the others', async () => {
  const tv = Array.from({ length: 25 }, (_, i) => ep('Bulk Saga', 9, 1, i + 1, he, 900 + i));
  const e = engine({ tv: () => tv });
  const { state, l } = line(e);
  l.arrive(tv.map((r) => ({ kind: 'tv' as const, libraryId: 9, episodeId: r.sonarrEpisodeId as number })));
  await l.round();
  const s = rec(state);
  assert.equal(Object.values(s.items).filter((x) => x.c === 'C').length, 10);
  const day = s.days![new Date(T).toISOString().slice(0, 10)];
  assert.equal(day.C, 10);
  assert.equal(day.D, 5, 'one ask a minute: 15 in the first round');
});

test('an ask while a Hebrew site rests is not a try: it is due again when the rest ends', async () => {
  const tv = [ep('Rest Test', 1, 1, 1, he, 1)];
  const e = engine({ tv: () => tv });
  const end = new Date(T + 2 * HOUR);
  const rests = `{'wizdom': ('HTTPError', datetime.datetime(${end.getUTCFullYear()}, ${end.getUTCMonth() + 1}, ${end.getUTCDate()}, ${end.getUTCHours()}, 0, 0), '10 minutes')}`;
  const { state, l } = line(e, { rests: () => rests });
  await l.round();
  const it = rec(state).items.e1;
  assert.equal(it.tries, 0);
  assert.equal(it.next, T + 2 * HOUR);
  assert.match(lineSection(state, T), /while a site of the language rested, not counted as a try: 1/);
});

test('an engine that did not answer has told nothing: what was read stays, and after two hours nothing is asked', async () => {
  let fail = false;
  const tv = [ep('Kept Show', 1, 1, 1, he, 1), ep('Kept Show', 1, 1, 2, he, 2)];
  const e = engine({ tv: () => (fail ? null : tv), movie: () => (fail ? null : []) });
  const { state, l, at } = line(e);
  await l.round();
  at(T + 15 * MIN);
  await l.round();
  fail = true;
  at(T + 3 * HOUR);
  await l.round();
  assert.equal(Object.keys(rec(state).items).length, 2, 'a failed read is not "found"');
  assert.match(lineToday(state, T + 3 * HOUR), /asks nothing now: the subtitle engine's wanted lists were last read at 12:00 UTC/);
  // An empty answer that does not say its total is 0 is not believed either.
  const e2 = engine({ tv: () => [] });
  (e2.client as { get: (p: string) => Promise<unknown> }).get = async () => ({ data: [] });
  const two = line(e2, { state });
  two.at(T + 4 * HOUR);
  await two.l.round();
  assert.equal(Object.keys(rec(state).items).length, 2);
});

test('nothing is read or asked while subtitles are stopped on purpose or the engines are not ready', async () => {
  const e = engine({ tv: () => [ep('Any', 1, 1, 1)] });
  const { state, l, at } = line(e, { stopped: () => true });
  await l.round();
  assert.deepEqual(e.asked, []);
  assert.match(lineToday(state, T), /asks nothing now: subtitles are stopped on purpose/);
  const r2 = line(e, { ready: () => false, state });
  r2.at(T + 15 * MIN);
  at(T + 15 * MIN);
  await r2.l.round();
  assert.deepEqual(e.asked, []);
  assert.match(lineToday(state, T + 15 * MIN), /the engines are not ready/);
});

test('rounds never overlap', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const e = engine({ tv: () => [ep('Any', 1, 1, 1)] });
  const get = e.client.get;
  e.client.get = async (p: string) => (await gate, get(p));
  const { l } = line(e);
  const a = l.round();
  const b = l.round();
  assert.equal(a, b);
  release();
  await a;
  assert.equal(e.asked.length, 1);
});

/** The count's record (engines/sitecount.ts) for today, read whole from midnight. */
const counted = (state: ReturnType<typeof memState>, rows: Record<string, Row>, got: string[] = [], ranOut?: number) => {
  const d = new Date(T).toISOString().slice(0, 10);
  const yesterday = new Date(T - DAY).toISOString().slice(0, 10);
  state.set(SITE_COUNT_KEY, {
    began: T - 2 * DAY,
    cov: { tv: [[T - 2 * DAY, T]], movie: [[T - 2 * DAY, T]] },
    rows: { [d]: rows, ...(ranOut ? { [yesterday]: { opensubtitlescom: { hand: 0, auto: ranOut, upgrade: 0, ranOut: { at: T - DAY, used: ranOut } } } } : {}) },
    got: { [d]: got },
  });
};

test('a quarter of a site\'s day, at least 5, is kept for the owner, and what he did not use is released in its last 3 hours', () => {
  const state = memState();
  counted(state, { opensubtitlescom: { hand: 2, auto: 9, upgrade: 3 }, subdl: { hand: 7, auto: 0, upgrade: 0 } }, [], 40);
  const [os, subdl] = siteRooms(state, T);
  // Learned 40: kept 10; the line's part 30, less 3 upgrades (his 2 are inside his part).
  assert.deepEqual([os.limit, os.learned, os.kept, os.room], [40, true, 10, 27]);
  // Not learned: 10, kept 5 (at least 5); he used 7: 2 past his part come out of the line's 5.
  assert.deepEqual([subdl.limit, subdl.learned, subdl.kept, subdl.room], [10, false, 5, 3]);
  const late = siteRooms(state, Date.UTC(2026, 10, 28, 21, 30));
  assert.deepEqual([late[0].room, late[1].room], [35, 3]);
});

test('the report sets the engine\'s own downloads of today beside the line\'s ranking of the same items', async () => {
  const tv = [ep('Made Up Show', 1, 1, 3, heEn, 103), ep('Old Thing', 3, 2, 5, heEn, 300)];
  const e = engine({ tv: () => tv, movie: () => [] });
  const { state, l } = line(e);
  state.set('watch.log', [{ kind: 'episode', title: 'Made Up Show', episode: 'S01E02', at: T - DAY, progress: 100 }]);
  counted(state, { opensubtitlescom: { hand: 1, auto: 3, upgrade: 1 } }, ['e300|3|opensubtitlescom|auto|en', 'e301|3|opensubtitlescom|auto|en', 'e103|1|opensubtitlescom|auto|he', 'e500|7|subdl|hand|he', 'e600|8|opensubtitlescom|upgrade|he']);
  await l.round();
  const r = lineSection(state, T);
  assert.match(r, /5 downloads — its own search 3, by hand 1, upgrades 1\. Of its own: 1 for items the line ranks high \(being watched or arrived: A 0, B 1, C 0\), 1 for items it ranks low \(the rest: old, not watched; 1 of them English while Hebrew is still missing\), 1 for items not in its list/);
  assert.match(r, /Made Up Show/, 'titles are in the report, which is private');
});

test('State now has a line for the trial that is never a "!!" and names no title', async () => {
  const e = engine({ tv: () => [ep('Secret Title', 1, 1, 1)] });
  const { state, l } = line(e);
  assert.match(lineToday(state, T), /not run yet/);
  await l.round();
  const text = lineToday(state, T);
  assert.match(text, /^would ask \d+ today \(1 so far\); next: nothing due; due now: none$/);
  const lines = stateNow({ get: (k: string) => state.get(k), holds: [], engines: { phase: 'ready' }, now: T, subtitleSites: [] } as never);
  const mine = lines.find((x) => x.machine === 'Subtitle line (trial)');
  assert.ok(mine);
  assert.ok(!mine!.broken?.length);
  assert.ok(!JSON.stringify(mine).includes('Secret Title'));
});
