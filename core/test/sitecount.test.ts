// The count of subtitle downloads per site and day (engines/sitecount.ts): read only. The engine here is a stand-in
// that fails the test on anything but a read; every name and number is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { siteCounter, siteCountSection, siteCountToday, SITE_COUNT_KEY, siteDay, downloadsOn } from '../src/engines/sitecount.ts';
import { stateNow } from '../src/system/statenow.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const memState = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
};
type Row = Record<string, unknown>;
const pad = (n: number) => String(n).padStart(2, '0');
/** A time as the engine prints it (Python's `%x %X` in the C locale), on its container's clock (UTC here unless said). */
const stamp = (ms: number, offsetH = 0) => {
  const d = new Date(ms + offsetH * HOUR);
  return `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${pad(d.getUTCFullYear() % 100)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
let serial = 0;
const ep = (at: number, provider: string, action: number, o: Row = {}): Row => ({ action, provider, parsed_timestamp: stamp(at), timestamp: '5 minutes ago', sonarrEpisodeId: 100 + serial++, language: { code2: 'en' }, subs_id: `s${serial}`, ...o });
const film = (at: number, provider: string, action: number, o: Row = {}): Row => ({ action, provider, parsed_timestamp: stamp(at), timestamp: 'an hour ago', radarrId: 500 + serial++, language: { code2: 'he' }, subs_id: `f${serial}`, ...o });

/**
 * The subtitle engine: each history is a list of rows newest first (answered page by page), or null for a read that
 * fails. Every question is written down; any write fails the test.
 */
function engine(o: { tv?: () => Row[] | null; movie?: () => Row[] | null; wantedTv?: () => number | null; wantedMovie?: () => number | null }) {
  const asked: string[] = [];
  const page = (rows: Row[] | null, p: string) => {
    if (rows === null) throw new Error('made-up failure');
    const q = new URLSearchParams(p.split('?')[1]);
    const start = Number(q.get('start') ?? 0);
    const length = Number(q.get('length') ?? -1);
    return { data: length > 0 ? rows.slice(start, start + length) : rows, total: rows.length };
  };
  const never = (what: string) => async () => assert.fail(`the count must never ${what}`);
  return {
    asked,
    client: {
      get: async (p: string) => {
        asked.push(p);
        if (p.startsWith('/episodes/history')) return page(o.tv ? o.tv() : [], p);
        if (p.startsWith('/movies/history')) return page(o.movie ? o.movie() : [], p);
        const n = p.startsWith('/episodes/wanted') ? (o.wantedTv ? o.wantedTv() : 0) : p.startsWith('/movies/wanted') ? (o.wantedMovie ? o.wantedMovie() : 0) : assert.fail(`unexpected read ${p}`);
        if (n === null) throw new Error('made-up failure');
        return { data: [{ sonarrEpisodeId: 1 }], total: n };
      },
      post: never('post'),
      patch: never('patch'),
      put: never('put'),
      del: never('delete'),
    },
  };
}

const T = Date.UTC(2026, 10, 27, 12, 0, 0);
function counter(e: ReturnType<typeof engine>, state = memState(), o: { now?: () => number; rests?: () => string | null; zone?: () => string | null; ready?: () => boolean; stopped?: () => boolean } = {}) {
  return {
    state,
    c: siteCounter({
      store: state,
      bazarr: () => e.client as never,
      enginesReady: async () => (o.ready ? o.ready() : true),
      stopped: () => (o.stopped ? o.stopped() : false),
      restsFile: o.rests ?? (() => null),
      zone: o.zone ?? (() => 'UTC'),
      now: o.now ?? (() => T),
    }),
  };
}
const day = (state: ReturnType<typeof memState>, d: string) => (state.get<{ rows?: Record<string, Record<string, Row>> }>(SITE_COUNT_KEY)?.rows ?? {})[d];

test('downloads are counted per site and day, by hand, automatic and upgrade apart; a row seen again is counted once', async () => {
  const tv = [ep(T - 10 * MIN, 'opensubtitlescom', 1), ep(T - 20 * MIN, 'opensubtitlescom', 2), ep(T - 30 * MIN, 'subdl', 3), ep(T - 40 * MIN, 'opensubtitlescom', 1)];
  // Not downloads from a site: the tracks inside the video, a translation, a re-time, a file put in by hand, a delete.
  tv.push(ep(T - 50 * MIN, 'embeddedsubtitles', 1), ep(T - 51 * MIN, 'gemini', 6), ep(T - 52 * MIN, 'opensubtitlescom', 5), ep(T - 53 * MIN, 'upload', 4), ep(T - 54 * MIN, 'subdl', 0));
  const movie = [film(T - 15 * MIN, 'wizdom', 1)];
  const e = engine({ tv: () => tv, movie: () => movie });
  const { state, c } = counter(e);
  await c.round();
  await c.round();
  const d = day(state, '2026-11-27');
  assert.deepEqual(d.opensubtitlescom, { hand: 1, auto: 2, upgrade: 0 });
  assert.deepEqual(d.subdl, { hand: 0, auto: 0, upgrade: 1 });
  assert.deepEqual(d.wizdom, { hand: 0, auto: 1, upgrade: 0 });
  assert.equal(d.embeddedsubtitles, undefined);
  assert.equal(d.gemini, undefined);
});

test('each download is kept item by item for three days, counted once, for the shadow line of subtitles', async () => {
  const tv = [ep(T - 10 * MIN, 'opensubtitlescom', 1, { sonarrEpisodeId: 77, sonarrSeriesId: 7 }), ep(T - 20 * MIN, 'embeddedsubtitles', 1)];
  const movie = [film(T - 15 * MIN, 'wizdom', 2, { radarrId: 9 })];
  const e = engine({ tv: () => tv, movie: () => movie });
  const { state, c } = counter(e);
  await c.round();
  await c.round();
  assert.deepEqual(downloadsOn(state, T), [
    { key: 'e77', series: 7, site: 'opensubtitlescom', act: 'auto', lang: 'en' },
    { key: 'm9', series: null, site: 'wizdom', act: 'hand', lang: 'he' },
  ]);
  const later = counter(engine({}), state, { now: () => T + 3 * 24 * HOUR });
  await later.c.round();
  assert.deepEqual(downloadsOn(state, T), [], 'older than three days: dropped');
});

test('a download is put on its UTC day by the engine’s own clock', async () => {
  // 01:30 on 27 November in Jerusalem is 23:30 on the 26th in UTC.
  const at = Date.UTC(2026, 10, 26, 23, 30);
  const e = engine({ tv: () => [ep(at, 'subdl', 1, { parsed_timestamp: stamp(at, 2) })] });
  const { state, c } = counter(e, memState(), { zone: () => 'Asia/Jerusalem' });
  await c.round();
  assert.deepEqual(day(state, '2026-11-26')?.subdl, { hand: 0, auto: 1, upgrade: 0 });
  assert.equal(day(state, '2026-11-27'), undefined);
  assert.equal(siteDay('subdl', at), '2026-11-26');
  assert.equal(siteDay('opensubtitlescom', at), '2026-11-26');
});

test('with the engine’s clock not known nothing is counted, and the time is not taken as read', async () => {
  const e = engine({ tv: () => [ep(T - MIN, 'subdl', 1)] });
  const { state, c } = counter(e, memState(), { zone: () => null });
  await c.round();
  assert.equal(day(state, '2026-11-27'), undefined);
  assert.match(siteCountSection(state, T), /2026-11-27 +all sites: not counted/);
});

test('a history that could not be read is a gap, never zeros, and the next read fills it from the engine’s own rows', async () => {
  let now = T;
  let fail = false;
  const tv: Row[] = [ep(T - 5 * MIN, 'subdl', 1)];
  const e = engine({ tv: () => (fail ? null : tv), movie: () => (fail ? null : []) });
  const { state, c } = counter(e, memState(), { now: () => now });
  await c.round();
  fail = true;
  now = T + 2 * HOUR;
  tv.unshift(ep(T + 30 * MIN, 'subdl', 1), ep(T + 90 * MIN, 'subdl', 2));
  await c.round();
  // The two downloads of the gap are not known yet: the day says it was counted only up to the last read.
  assert.deepEqual(day(state, '2026-11-27').subdl, { hand: 0, auto: 1, upgrade: 0 });
  assert.match(siteCountSection(state, now), /2026-11-27 +SubDL +1 download .*counted up to 12:00 UTC/);
  assert.match(siteCountToday(state, now) ?? '', /counted up to 12:00 UTC/);
  fail = false;
  now = T + 3 * HOUR;
  await c.round();
  assert.deepEqual(day(state, '2026-11-27').subdl, { hand: 1, auto: 2, upgrade: 0 });
  assert.doesNotMatch(siteCountSection(state, now), /not counted|counted up to/);
});

test('a page the sweep of subtitle files has just read is not asked again', async () => {
  const e = engine({ tv: () => [ep(T - MIN, 'subdl', 1)], movie: () => [] });
  const { state, c } = counter(e, memState());
  c.take('tv', [ep(T - 2 * MIN, 'opensubtitlescom', 1)], T - MIN);
  c.take('movie', [], T - MIN);
  await c.round();
  assert.deepEqual(e.asked.filter((p) => p.includes('/history')), []);
  assert.deepEqual(day(state, '2026-11-27'), { opensubtitlescom: { hand: 0, auto: 1, upgrade: 0 } });
  // The next round has no fresh page from the sweep: it reads one itself.
  await c.round();
  assert.equal(e.asked.filter((p) => p.includes('/history')).length, 2);
});

test('a burst bigger than one page is read further back, five pages at most, and what was not reached is a gap', async () => {
  let now = T;
  const tv: Row[] = [ep(T - MIN, 'subdl', 1)];
  const e = engine({ tv: () => tv, movie: () => [] });
  const { state, c } = counter(e, memState(), { now: () => now });
  await c.round();
  // 700 downloads in the next hour (newest first).
  for (let i = 1; i <= 700; i++) tv.unshift(ep(T + i * 5000, 'opensubtitlescom', 1));
  now = T + HOUR;
  e.asked.length = 0;
  await c.round();
  const tvReads = e.asked.filter((p) => p.startsWith('/episodes/history'));
  assert.equal(tvReads.length, 5);
  assert.equal(day(state, '2026-11-27').opensubtitlescom.auto, 500);
  assert.match(siteCountSection(state, now), /not counted 12:00–12:16 UTC/);
  // The next round reads back to the rest.
  now = T + HOUR + 5 * MIN;
  await c.round();
  assert.equal(day(state, '2026-11-27').opensubtitlescom.auto, 700);
  assert.doesNotMatch(siteCountSection(state, now), /not counted/);
});

test('a rest for the daily limit is counted once on its day, and the day’s downloads become the learned limit', async () => {
  let now = T;
  const tv: Row[] = Array.from({ length: 20 }, (_, i) => ep(T - (i + 1) * MIN, 'opensubtitlescom', i < 3 ? 2 : 1));
  const e = engine({ tv: () => tv, movie: () => [] });
  // Six hours from now, as the engine writes it on its own clock.
  const rec = "{'opensubtitlescom': ('DownloadLimitExceeded', datetime.datetime(2026, 11, 27, 18, 0, 0, 120000), '6 hours'), 'wizdom': ('HTTPError', datetime.datetime(2026, 11, 27, 12, 10, 0), '10 minutes')}";
  const { state, c } = counter(e, memState(), { now: () => now, rests: () => rec });
  await c.round();
  now = T + 5 * MIN;
  await c.round();
  now = T + 10 * MIN;
  await c.round();
  const d = day(state, '2026-11-27');
  assert.deepEqual(d.opensubtitlescom, { hand: 3, auto: 17, upgrade: 0, rests: { limit: 1, site_error: 0, other: 0 }, ranOut: { at: T, used: 20 } });
  assert.deepEqual(d.wizdom, { hand: 0, auto: 0, upgrade: 0, rests: { limit: 0, site_error: 1, other: 0 } });
  const section = siteCountSection(state, now);
  assert.match(section, /2026-11-27 +OpenSubtitles +20 downloads \(3 by hand, 17 automatic, 0 upgrades\); rests: 1 for the daily limit; ran out at 12:00 UTC after 20: daily limit 20/);
  assert.match(section, /2026-11-27 +Wizdom +0 downloads.*rests: 1 for a site error/);
});

test('a rest seen only after it ended is counted, but teaches no limit', async () => {
  const rows = [ep(T - MIN, 'subdl', 1)];
  const e = engine({ tv: () => rows, movie: () => [] });
  const rec = "{'subdl': ('DownloadLimitExceeded', datetime.datetime(2026, 11, 27, 11, 0, 0), '11 hours')}";
  const { state, c } = counter(e, memState(), { rests: () => rec });
  await c.round();
  await c.round();
  assert.deepEqual(day(state, '2026-11-27').subdl, { hand: 0, auto: 1, upgrade: 0, rests: { limit: 1, site_error: 0, other: 0 } });
});

test('a limit is not learned from a day whose downloads are not all counted', async () => {
  let fail = true;
  const e = engine({ tv: () => (fail ? null : [ep(T - MIN, 'subdl', 1)]), movie: () => [] });
  const rec = "{'subdl': ('DownloadLimitExceeded', datetime.datetime(2026, 11, 28, 0, 15, 0), '12 hours')}";
  const { state, c } = counter(e, memState(), { rests: () => rec });
  await c.round();
  assert.equal(day(state, '2026-11-27').subdl.ranOut, undefined);
  fail = false;
  await c.round();
  assert.deepEqual(day(state, '2026-11-27').subdl.ranOut, { at: T, used: 1 });
});

test('the size of the walk is one light read a round, each kind in its turn, and a failed read keeps what was read', async () => {
  let now = T;
  let fail = false;
  const e = engine({ wantedTv: () => (fail ? null : 812), wantedMovie: () => (fail ? null : 40) });
  const { state, c } = counter(e, memState(), { now: () => now });
  await c.round();
  now += 5 * MIN;
  await c.round();
  now += 5 * MIN;
  await c.round();
  const walkReads = e.asked.filter((p) => p.includes('/wanted'));
  assert.deepEqual(walkReads, ['/episodes/wanted?start=0&length=1', '/movies/wanted?start=0&length=1']);
  fail = true;
  now += 2 * HOUR;
  await c.round();
  const w = state.get<{ walk?: Record<string, { ep?: number; mv?: number }> }>(SITE_COUNT_KEY)?.walk?.['2026-11-27'];
  assert.equal(w?.ep, 812);
  assert.equal(w?.mv, 40);
  assert.match(siteCountSection(state, now), /2026-11-27 +walk: 812 episodes and 40 films wanted/);
});

test('nothing is asked of the engine while subtitles are stopped on purpose or the engines are not ready', async () => {
  let stopped = true;
  let ready = true;
  const e = engine({ tv: () => [ep(T - MIN, 'subdl', 1)] });
  const { c } = counter(e, memState(), { stopped: () => stopped, ready: () => ready });
  await c.round();
  stopped = false;
  ready = false;
  await c.round();
  assert.deepEqual(e.asked, []);
});

test('rounds never overlap, and days older than 30 are dropped', async () => {
  let release: () => void = () => {};
  let first = true;
  const e = engine({ tv: () => [] });
  const slow = { ...e.client, get: async (p: string) => {
    if (first) {
      first = false;
      await new Promise<void>((r) => (release = r));
    }
    return e.client.get(p);
  } };
  const state = memState();
  state.set(SITE_COUNT_KEY, { rows: { '2026-10-27': { subdl: { hand: 1, auto: 0, upgrade: 0 } }, '2026-10-28': { subdl: { hand: 2, auto: 0, upgrade: 0 } } } });
  const c = siteCounter({ store: state, bazarr: () => slow as never, enginesReady: async () => true, stopped: () => false, restsFile: () => null, zone: () => 'UTC', now: () => T });
  const a = c.round();
  const b = c.round();
  assert.equal(a, b);
  // The first read is out (the round asked whether the engines are ready first).
  await new Promise((r) => setTimeout(r, 20));
  release();
  await a;
  const rows = state.get<{ rows: Record<string, unknown> }>(SITE_COUNT_KEY)!.rows;
  assert.equal(rows['2026-10-27'], undefined);
  assert.ok(rows['2026-10-28']);
});

test('the report and State now give counts only: no title, no file, no id', async () => {
  const e = engine({ tv: () => [ep(T - MIN, 'opensubtitlescom', 1, { seriesTitle: 'The Lighthouse Keepers', subtitles_path: '/tv/The Lighthouse Keepers/S01E01.en.srt' })], movie: () => [], wantedTv: () => 12 });
  const { state, c } = counter(e);
  await c.round();
  const all = JSON.stringify([...state.m.values()]) + siteCountSection(state, T) + (siteCountToday(state, T) ?? '');
  assert.doesNotMatch(all, /Lighthouse|\.srt|\/tv\//);
  assert.match(siteCountSection(state, T), /^Days are UTC days/);
  const line = stateNow({ now: T, get: (k) => state.get(k), holds: [], engines: { phase: 'ready' }, subtitleSites: [] }).find((l) => l.machine === 'Subtitle sites');
  assert.match(line?.detail ?? '', /downloads today \(UTC\): OpenSubtitles 1 \(0 by hand, 1 automatic, 0 upgrades\); walk: 12 episodes/);
  assert.deepEqual(line?.broken ?? [], []);
});

test('before the first count, State now says the downloads are not counted yet, and the report says so for every day', () => {
  const state = memState();
  assert.equal(siteCountToday(state, T), 'downloads not counted yet');
  assert.match(siteCountSection(state, T), /not counted yet/);
});
