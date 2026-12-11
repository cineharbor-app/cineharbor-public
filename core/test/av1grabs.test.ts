// The count of AV1 downloads the engines took: it only counts. The engines here are stand-ins that fail the test
// on anything but a read; every name is made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { av1GrabSummary, countAv1Grabs, forgetAv1Counted, startAv1Count, AV1_GRABS_KEPT } from '../src/engines/av1grabs.ts';

const T0 = Date.UTC(2026, 10, 15, 20, 0, 0);
const MIN = 60_000;
const memState = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const AV1 = 'The.Lighthouse.Keepers.2024.2160p.WEB-DL.AV1-GRP';
type Rec = Record<string, unknown>;
/** The engines: each history answer is a list, or null for a read that fails. Any write fails the test. */
function engines(o: { shows?: () => Rec[] | null | unknown; films?: () => Rec[] | null | unknown; torrents?: () => unknown }) {
  const asked: string[] = [];
  const never = (what: string) => async () => assert.fail(`the count must never ${what}`);
  const arr = (name: string, answer?: () => unknown) => ({
    get: async (p: string) => {
      asked.push(`${name} ${p.replace(/date=[^&]*/, 'date=…')}`);
      const a = answer ? answer() : [];
      if (a === null) throw new Error('made-up failure');
      return a;
    },
    post: never(`post to ${name}`),
    put: never(`put to ${name}`),
    delete: never(`delete at ${name}`),
  });
  return {
    asked,
    sonarr: arr('shows', o.shows),
    radarr: arr('films', o.films),
    qbit: {
      torrents: async () => {
        asked.push('downloads list');
        const a = o.torrents ? o.torrents() : [];
        if (a === null) throw new Error('made-up failure');
        return a;
      },
      deleteTorrents: never('delete a download'),
    },
  };
}
const film = (more: Rec = {}) => ({ date: new Date(T0 + MIN).toISOString(), sourceTitle: AV1, downloadId: 'AAA1', movieId: 7, data: { indexer: 'Public Site', releaseSource: 'Rss' }, ...more });

beforeEach(() => forgetAv1Counted());

test('an AV1 film an engine took by itself is counted once, with where it came from and how far along it was when first seen', async () => {
  const state = memState();
  const lines: string[] = [];
  const e = engines({ films: () => [film(), film({ sourceTitle: 'Another.Film.2024.1080p.x265-GRP', downloadId: 'BBB2' })], torrents: () => [{ hash: 'aaa1', progress: 0.04 }] });
  assert.equal(await countAv1Grabs(e as never, state as never, (m) => void lines.push(m), () => T0 + 5 * MIN), 1);
  // The overlap of the next read shows the same record again: not counted twice.
  assert.equal(await countAv1Grabs(e as never, state as never, (m) => void lines.push(m), () => T0 + 10 * MIN), 0);
  const s = av1GrabSummary(state, T0 + 10 * MIN);
  assert.deepEqual({ all: s.all, auto: s.auto, byHand: s.byHand, private: s.private, publicFilms: s.publicFilms, publicFilmsEarly: s.publicFilmsEarly, how: s.how }, { all: 1, auto: 1, byHand: 0, private: 0, publicFilms: 1, publicFilmsEarly: 1, how: { feed: 1 } });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /a film, from a public site, taken by itself, under 10 % when first seen\)\. Nothing was changed\./);
});

test('a history read that failed, or is not a list, says nothing: its time does not move, and it is read again from the same time', async () => {
  const state = memState();
  let ok = false;
  const e = engines({ films: () => (ok ? [film()] : null), shows: () => (ok ? [] : { message: 'starting' }), torrents: () => null });
  assert.equal(await countAv1Grabs(e as never, state as never, () => {}, () => T0), null);
  assert.equal(state.m.get('av1.grabs'), undefined);
  ok = true;
  assert.equal(await countAv1Grabs(e as never, state as never, () => {}, () => T0 + 5 * MIN), 1);
  const stored = state.m.get('av1.grabs') as { seen: { films: string; shows: string }; readAt: number; list: { early: boolean | null }[] };
  assert.equal(stored.readAt, T0 + 5 * MIN);
  // The downloads' list could not be read: how far along it was is "not known", never "under 10 %".
  assert.equal(stored.list[0].early, null);
  // One engine fails later: only the other one's time moves, and the time of the last whole read stays.
  ok = false;
  const half = engines({ films: () => null, shows: () => [] });
  assert.equal(await countAv1Grabs(half as never, state as never, () => {}, () => T0 + 10 * MIN), 0);
  const after = state.m.get('av1.grabs') as typeof stored;
  assert.equal(after.seen.films, stored.seen.films);
  assert.notEqual(after.seen.shows, stored.seen.shows);
  assert.equal(after.readAt, T0 + 5 * MIN);
});

test("a failed read of the shows' history does not move its time either, while the films' time moves", async () => {
  const state = memState();
  await countAv1Grabs(engines({}) as never, state as never, () => {}, () => T0);
  const before = state.m.get('av1.grabs') as { seen: { films: string; shows: string }; readAt: number };
  assert.equal(await countAv1Grabs(engines({ shows: () => null, films: () => [] }) as never, state as never, () => {}, () => T0 + 5 * MIN), 0);
  const after = state.m.get('av1.grabs') as typeof before;
  assert.equal(after.seen.shows, before.seen.shows);
  assert.notEqual(after.seen.films, before.seen.films);
  assert.equal(after.readAt, T0);
});

test('how a download came about is kept as one of a few fixed words, whatever the engine sends', async () => {
  const state = memState();
  const sources = ['Rss', 'Search', 'UserInvokedSearch', 'InteractiveSearch', 'ReleasePush', 'Unknown', 'The.Lighthouse.Keepers', 'x'.repeat(300), 7, null];
  const films = sources.map((releaseSource, i) => film({ downloadId: `S${i}`, movieId: 50 + i, data: { indexer: 'Public Site', releaseSource } }));
  await countAv1Grabs(engines({ films: () => films }) as never, state as never, () => {}, () => T0 + 5 * MIN);
  const list = (state.m.get('av1.grabs') as { list: { how?: string }[] }).list;
  assert.deepEqual(list.map((g) => g.how), ['feed', 'search', 'search asked for', 'picked from a list', 'pushed', 'not said', 'other', 'other', 'other', undefined]);
});

test('the round notes when it found the engines not ready, and that it ran', async () => {
  const state = memState();
  let phase = 'stopped';
  const stack = { status: async () => ({ phase }), engines: () => engines({}) };
  const stop = startAv1Count(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, () => {}, { everyMs: 20, firstDelayMs: 1, statusLimitMs: 30 });
  try {
    await sleep(60);
    const waited = state.m.get('av1.grabs') as { notReadyAt?: number; readAt?: number };
    assert.ok(waited.notReadyAt && Date.now() - waited.notReadyAt < 5_000);
    assert.equal(waited.readAt, undefined);
    phase = 'ready';
    await sleep(60);
    const read = state.m.get('av1.grabs') as { notReadyAt?: number; readAt?: number };
    assert.ok(read.readAt && read.readAt >= waited.notReadyAt!);
  } finally {
    stop();
  }
});

test('a whole read keeps the time the engines were last found not ready, and a round whose reads fail while the engines are ready does not move it', async () => {
  // A whole read: `notReadyAt` stays as stored.
  const state = memState();
  state.set('av1.grabs', { seen: {}, readAt: T0 - 60 * MIN, notReadyAt: T0 - 10 * MIN, list: [] });
  assert.equal(await countAv1Grabs(engines({}) as never, state as never, () => {}, () => T0), 0);
  assert.deepEqual({ readAt: (state.m.get('av1.grabs') as { readAt: number }).readAt, notReadyAt: (state.m.get('av1.grabs') as { notReadyAt: number }).notReadyAt }, { readAt: T0, notReadyAt: T0 - 10 * MIN });
  // One engine's read fails: the same.
  assert.equal(await countAv1Grabs(engines({ shows: () => null }) as never, state as never, () => {}, () => T0 + 5 * MIN), 0);
  assert.equal((state.m.get('av1.grabs') as { notReadyAt: number }).notReadyAt, T0 - 10 * MIN);
  // The timer's rounds with the engines ready and both reads failing: neither time moves (State now can then mark it).
  const failing = memState();
  const before = { seen: {}, readAt: 1000, notReadyAt: 2000, list: [] };
  failing.set('av1.grabs', before);
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => engines({ shows: () => null, films: () => null }) };
  const stop = startAv1Count(stack as never, { get: () => ({ setupComplete: true }) } as never, failing as never, () => {}, { everyMs: 15, firstDelayMs: 1, statusLimitMs: 30 });
  await sleep(80);
  stop();
  assert.deepEqual(failing.m.get('av1.grabs'), before);
});

test('the count asks each engine for its history once a round, and the downloads list only when a new AV1 download is seen', async () => {
  const state = memState();
  const quiet = engines({ films: () => [film({ sourceTitle: 'A.Film.2024.1080p.x265-GRP' })] });
  await countAv1Grabs(quiet as never, state as never, () => {}, () => T0);
  assert.deepEqual(quiet.asked, ['shows /history/since?date=…&eventType=grabbed', 'films /history/since?date=…&eventType=grabbed']);
  const busy = engines({ films: () => [film()] });
  await countAv1Grabs(busy as never, state as never, () => {}, () => T0 + 5 * MIN);
  assert.deepEqual(busy.asked.slice(2), ['downloads list']);
});

test('nothing stored or logged by the count names a title or a download', async () => {
  const state = memState();
  const lines: string[] = [];
  const e = engines({ films: () => [film()], torrents: () => [{ hash: 'aaa1', progress: 0.2 }] });
  await countAv1Grabs(e as never, state as never, (m) => void lines.push(m), () => T0 + 5 * MIN);
  const all = JSON.stringify(state.m.get('av1.grabs')) + lines.join('\n');
  for (const word of ['Lighthouse', 'GRP', 'AAA1', 'aaa1', 'Public Site']) assert.ok(!all.includes(word), word);
  assert.deepEqual(Object.keys((state.m.get('av1.grabs') as { list: object[] }).list[0]).sort(), ['at', 'byHand', 'early', 'how', 'kind', 'site']);
});

test('the count keeps the last 200 downloads, and its figures are of the last 30 days', async () => {
  const state = memState();
  const many = Array.from({ length: AV1_GRABS_KEPT + 30 }, (_, i) => film({ downloadId: `D${i}`, movieId: 100 + i, date: new Date(T0 + i * 1000).toISOString() }));
  await countAv1Grabs(engines({ films: () => many }) as never, state as never, () => {}, () => T0 + 5 * MIN);
  assert.equal((state.m.get('av1.grabs') as { list: unknown[] }).list.length, AV1_GRABS_KEPT);
  assert.equal(av1GrabSummary(state, T0 + 5 * MIN).all, AV1_GRABS_KEPT);
  assert.equal(av1GrabSummary(state, T0 + 31 * 86_400_000).all, 0);
});

test('the count runs one round at a time, not while the engines are not ready, and a status that never comes does not hold it for ever', async () => {
  const state = memState();
  let phase = 'starting';
  let hang = false;
  let rounds = 0;
  let release: () => void = () => {};
  const e = engines({});
  e.sonarr.get = async () => {
    rounds++;
    await new Promise<void>((r) => (release = r));
    return [];
  };
  const stack = { status: () => (hang ? new Promise(() => {}) : Promise.resolve({ phase })), engines: () => e };
  const lines: string[] = [];
  const stop = startAv1Count(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, (m) => void lines.push(m), { everyMs: 20, firstDelayMs: 1, statusLimitMs: 30 });
  try {
    await sleep(80);
    assert.equal(rounds, 0);
    phase = 'ready';
    await sleep(120);
    // Several ticks went by while the first round still waits for the engine: one round only.
    assert.equal(rounds, 1);
    hang = true;
    release();
    await sleep(120);
    hang = false;
    await sleep(80);
    assert.equal(rounds, 2);
    release();
  } finally {
    stop();
    release();
  }
  assert.deepEqual(lines, []);
});
