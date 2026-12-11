import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULE, STUCK_KEY, StuckDownloads, readStuck, stuckReport, stuckStateLine, type Job, type Row, type Stuck } from '../src/engines/stuck.ts';
import { HttpError } from '../src/engines/http.ts';

/**
 * The no-source machine blocklists a release only because nobody shared it at that moment (the old download once the
 * new one moves, a new one that did not move in a day). The owner (Nov 26): after about a week those entries may come
 * off the engines' blocklist, so that a later search can pick them again. Entries blocklisted for any other reason stay.
 */

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.parse('2026-11-01T08:00:00Z');
const OLD = 'c'.repeat(40);
const NEW = 'd'.repeat(40);
const TITLE = 'Birchwood.S01E02.1080p.WEB-GRP';
const iso = (ms: number) => new Date(ms).toISOString();

const store = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
};

const row = (o: Partial<Row> = {}): Row => ({ hash: OLD, name: TITLE, state: 'stalledDL', progress: 0.42, size: 4e9, dlspeed: 0, num_seeds: 0, availability: 0.4, category: 'tv', tracker: 'udp://tracker.example:1337/announce', added_on: (T0 - 30 * DAY) / 1000, ...o });

type Entry = { id: number; sourceTitle?: string; seriesId?: number; episodeIds?: number[]; movieId?: number; date?: string; downloadId?: string };

/** The engines with only what the machine calls; each engine's blocklist is paged as Sonarr and Radarr page it. */
function world() {
  const w = {
    rows: [row()] as Row[],
    queue: [{ id: 11, downloadId: OLD.toUpperCase(), title: TITLE, episodeId: 501, seriesId: 7, indexer: 'Public' }] as Record<string, unknown>[],
    movies: [] as Record<string, unknown>[],
    blocklist: { sonarr: [] as Entry[], radarr: [] as Entry[] },
    fail: new Set<string>(),
    calls: [] as string[],
    onDelete: (_path: string) => {},
  };
  const maybe = <T>(what: string, v: () => T): Promise<T> => (w.fail.has(what) ? Promise.reject(new Error(`${what} silent`)) : Promise.resolve(v()));
  const arr = (name: 'sonarr' | 'radarr') => ({
    get: (path: string) => {
      w.calls.push(`${name} GET ${path}`);
      if (path.startsWith('/queue')) return maybe(`${name}-queue`, () => ({ records: name === 'sonarr' ? w.queue : w.movies }));
      if (path.startsWith('/blocklist')) {
        return maybe(`${name}-blocklist`, () => {
          const q = new URLSearchParams(path.split('?')[1] ?? '');
          const page = Number(q.get('page') ?? 1);
          const size = Number(q.get('pageSize') ?? 10);
          const all = w.blocklist[name];
          return { page, pageSize: size, totalRecords: all.length, records: all.slice((page - 1) * size, page * size) };
        });
      }
      return Promise.reject(new Error('not faked'));
    },
    post: () => Promise.reject(new Error('not faked')),
    delete: (path: string) => {
      w.calls.push(`${name} DELETE ${path}`);
      w.onDelete(path);
      if (w.fail.has(`${name}-delete`)) return Promise.reject(new HttpError(500, 'busy', path));
      const m = /^\/blocklist\/(\d+)$/.exec(path);
      if (m) {
        const at = w.blocklist[name].findIndex((x) => x.id === Number(m[1]));
        if (at < 0) return Promise.reject(new HttpError(404, 'not found', path));
        w.blocklist[name].splice(at, 1);
      }
      return Promise.resolve({});
    },
  });
  const engines = {
    qbit: {
      torrents: () => maybe('list', () => structuredClone(w.rows)),
      trackers: () => Promise.resolve(['udp://tracker.example:1337/announce']),
      transferInfo: () => Promise.resolve({ dl_info_speed: 5e6, dl_rate_limit: 0 }),
      speedLimitsMode: () => Promise.resolve(0 as const),
      deleteTorrents: (hashes: string[]) => {
        w.calls.push(`qbit delete ${hashes.join('|')}`);
        return Promise.resolve();
      },
    },
    sonarr: arr('sonarr'),
    radarr: arr('radarr'),
  };
  const stack = { engines: () => engines as never, status: () => Promise.resolve({ phase: 'ready' }), holds: () => [] as string[] };
  return { w, stack };
}

function machine(W: ReturnType<typeof world>, st = store(), now = { t: T0 }) {
  const logs: string[] = [];
  const m = new StuckDownloads(W.stack, st, { get: () => ({ setupComplete: true }) }, (x) => logs.push(x));
  m.slowed = () => false;
  m.notAv1 = () => false;
  m.now = () => now.t;
  return { m, st, now, logs };
}

const job = (o: Partial<Job>): Job => ({ id: 'j1', by: 'auto', kind: 'tv', olds: [OLD], base: { [OLD]: 0.42 }, episodeIds: [501], seriesId: 7, phase: 'removing', at: T0 - H, phaseAt: T0 - H, tries: 0, newHash: NEW, newBase: 0, ...o });
const seed = (st: ReturnType<typeof store>, o: Partial<Stuck>) => st.set(STUCK_KEY, { watch: {}, jobs: [], done: [], tried: {}, ours: [], lastAuto: T0 + 365 * DAY, ...o } satisfies Stuck);
/** The record the machine writes when it blocklists the old download at T0 (as `removing` does). */
const recorded = (o: Record<string, unknown> = {}) => ({ kind: 'tv' as const, hash: OLD, title: TITLE, seriesId: 7, episodeIds: [501], at: T0, why: 'replaced' as const, ...o });
/** The entry the engine made for that delete, a few seconds later. */
const ours = (o: Partial<Entry> = {}): Entry => ({ id: 91, sourceTitle: TITLE, seriesId: 7, episodeIds: [501], date: iso(T0 + 4000), ...o });
const blockDeletes = (W: ReturnType<typeof world>) => W.w.calls.filter((c) => /DELETE \/blocklist/.test(c));

test('the old download blocklisted for no source is written down before its queue record is deleted', async () => {
  const W = world();
  W.w.rows.push(row({ hash: NEW, state: 'downloading', progress: 0.5, num_seeds: 30, dlspeed: 5e6, added_on: T0 / 1000 }));
  const { m, st } = machine(W);
  seed(st, { jobs: [job({})] });
  let seen: unknown = null;
  W.w.onDelete = (path) => {
    if (path.startsWith('/queue/11')) seen = readStuck(st).blocked;
  };
  await m.tick();
  assert.ok(W.w.calls.includes('sonarr DELETE /queue/11?removeFromClient=true&blocklist=true&skipRedownload=true'));
  assert.deepEqual(seen, [{ kind: 'tv', hash: OLD, title: TITLE, seriesId: 7, episodeIds: [501], at: T0, why: 'replaced' }], 'saved before the delete');
  assert.equal(readStuck(st).done.at(-1)?.outcome, 'replaced');
});

test('a new version that did not move in a day is written down before it is deleted with a blocklist', async () => {
  const W = world();
  W.w.rows.push(row({ hash: NEW, state: 'stalledDL', progress: 0, num_seeds: 0, added_on: (T0 - DAY) / 1000 }));
  W.w.queue.push({ id: 12, downloadId: NEW, title: 'Birchwood.S01E02.720p.WEB-OTHER', episodeId: 501, seriesId: 7 });
  const { m, st } = machine(W);
  seed(st, { jobs: [job({ phase: 'trying', phaseAt: T0 - DAY - H })] });
  let seen: unknown = null;
  W.w.onDelete = (path) => {
    if (path.startsWith('/queue/12')) seen = readStuck(st).blocked;
  };
  await m.tick();
  assert.equal(readStuck(st).done.at(-1)?.outcome, 'newDidNotMove');
  assert.deepEqual(seen, [{ kind: 'tv', hash: NEW, title: 'Birchwood.S01E02.720p.WEB-OTHER', seriesId: 7, episodeIds: [501], at: T0, why: 'newDidNotMove' }]);
});

test('a download removed with no blocklist (no queue record left) is not written down', async () => {
  const W = world();
  W.w.queue = [];
  W.w.rows.push(row({ hash: NEW, state: 'downloading', progress: 0.5, num_seeds: 30, dlspeed: 5e6 }));
  const { m, st } = machine(W);
  seed(st, { jobs: [job({})] });
  await m.tick();
  assert.ok(W.w.calls.includes(`qbit delete ${OLD}`));
  assert.deepEqual(readStuck(st).blocked ?? [], []);
});

test('our own entry comes off the blocklist after seven days, and not before', async () => {
  const W = world();
  W.w.rows = [];
  W.w.blocklist.sonarr = [ours()];
  const { m, st, now, logs } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + 6 * DAY + 23 * H;
  await m.tick();
  assert.deepEqual(blockDeletes(W), [], 'a day early: nothing asked');
  assert.ok(!W.w.calls.some((c) => c.includes('/blocklist')), 'not even read');
  now.t = T0 + RULE.unblockAfterMs + 10 * 60_000;
  await m.tick();
  assert.deepEqual(blockDeletes(W), ['sonarr DELETE /blocklist/91']);
  const s = readStuck(st);
  assert.deepEqual(s.blocked, []);
  assert.equal(s.unblocked?.at(-1)?.outcome, 'takenOff');
  assert.ok(logs.some((l) => /taken off the blocklist/.test(l) && l.includes(OLD.slice(0, 8))), 'one log line for the entry');
  assert.ok(!W.w.calls.some((c) => /POST/.test(c)), 'nothing grabbed');
});

test('an entry the machine did not write down is never taken off the blocklist', async () => {
  const W = world();
  W.w.rows = [];
  W.w.blocklist.sonarr = [
    ours({ id: 81, date: iso(T0 - 3 * DAY) }), // the same release, blocklisted days before for a real fault
    ours({ id: 82, sourceTitle: 'Birchwood.S01E02.1080p.WEB-BAD' }), // another release of the same episode, same moment
    ours({ id: 83, seriesId: 99, episodeIds: [9001] }), // the same name on another show
    ours({ id: 84, downloadId: 'e'.repeat(40) }), // a torrent the engine names, and it is not ours
    ours({ id: 85, date: iso(T0 + 5 * DAY) }), // blocklisted again later, by something else
    ours({ id: 91 }),
  ];
  W.w.blocklist.radarr = [{ id: 7, sourceTitle: TITLE, movieId: 7, date: iso(T0 + 4000) }];
  const { m, st, now } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + 8 * DAY;
  await m.tick();
  assert.deepEqual(blockDeletes(W), ['sonarr DELETE /blocklist/91']);
  assert.deepEqual(W.w.blocklist.sonarr.map((x) => x.id), [81, 82, 83, 84, 85]);
  assert.equal(W.w.blocklist.radarr.length, 1);
});

test('an entry is matched by its torrent when the engine names it, whatever its title', async () => {
  const W = world();
  W.w.rows = [];
  W.w.blocklist.sonarr = [ours({ id: 50, sourceTitle: 'something.else', downloadId: OLD.toUpperCase() })];
  const { m, st, now } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + 8 * DAY;
  await m.tick();
  assert.deepEqual(blockDeletes(W), ['sonarr DELETE /blocklist/50']);
});

test('a film entry is found on a later page of the films engine', async () => {
  const W = world();
  W.w.rows = [];
  W.w.blocklist.radarr = [
    ...Array.from({ length: 600 }, (_, i) => ({ id: 1000 + i, sourceTitle: `Other.Film.${i}`, movieId: 3, date: iso(T0 - DAY) })),
    { id: 77, sourceTitle: 'Cedar.Lane.2019.1080p.BluRay-GRP', movieId: 12, date: iso(T0 + 2000) },
  ];
  const { m, st, now } = machine(W);
  seed(st, { blocked: [{ kind: 'movie', hash: OLD, title: 'Cedar.Lane.2019.1080p.BluRay-GRP', movieId: 12, at: T0, why: 'replaced' }] });
  now.t = T0 + 8 * DAY;
  await m.tick();
  assert.deepEqual(blockDeletes(W), ['radarr DELETE /blocklist/77']);
  assert.ok(W.w.calls.some((c) => c.startsWith('radarr GET /blocklist?page=3')));
  assert.ok(!W.w.calls.some((c) => c.startsWith('sonarr GET /blocklist')), 'the shows engine is not asked for a film');
});

test('an engine that does not answer keeps the record, and the next round tries again', async () => {
  const W = world();
  W.w.rows = [];
  W.w.blocklist.sonarr = [ours()];
  W.w.fail.add('sonarr-blocklist');
  const { m, st, now } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + 8 * DAY;
  await m.tick();
  assert.equal(readStuck(st).blocked?.length, 1, 'the list did not answer: kept');
  W.w.fail.delete('sonarr-blocklist');
  W.w.fail.add('sonarr-delete');
  now.t += 10 * 60_000;
  await m.tick();
  assert.equal(readStuck(st).blocked?.length, 1, 'the delete failed: kept');
  W.w.fail.delete('sonarr-delete');
  now.t += 10 * 60_000;
  await m.tick();
  assert.deepEqual(readStuck(st).blocked, []);
  assert.equal(W.w.blocklist.sonarr.length, 0);
});

test('an empty blocklist answer tells nothing: the record is kept', async () => {
  const W = world();
  W.w.rows = [];
  const { m, st, now } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + 8 * DAY;
  await m.tick();
  assert.equal(readStuck(st).blocked?.length, 1);
});

test('an entry no longer on the list (the owner took it off, or it was cleared) ends the record', async () => {
  const W = world();
  W.w.rows = [];
  W.w.blocklist.sonarr = [ours({ id: 82, sourceTitle: 'Birchwood.S01E02.1080p.WEB-BAD' })];
  const { m, st, now } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + 8 * DAY;
  await m.tick();
  assert.deepEqual(blockDeletes(W), []);
  const s = readStuck(st);
  assert.deepEqual(s.blocked, []);
  assert.equal(s.unblocked?.at(-1)?.outcome, 'notOnList');
});

test('a record still not matched after thirty days is dropped with a log line', async () => {
  const W = world();
  W.w.rows = [];
  W.w.fail.add('sonarr-blocklist');
  const { m, st, now, logs } = machine(W);
  seed(st, { blocked: [recorded()] });
  now.t = T0 + RULE.unblockGiveUpMs + H;
  await m.tick();
  const s = readStuck(st);
  assert.deepEqual(s.blocked, []);
  assert.equal(s.unblocked?.at(-1)?.outcome, 'expired');
  assert.ok(logs.some((l) => /30 days/.test(l) && l.includes(OLD.slice(0, 8))));
});

test('a restart between the blocklisting and the week keeps the record, and the new Core takes the entry off', async () => {
  const W = world();
  W.w.rows.push(row({ hash: NEW, state: 'downloading', progress: 0.5, num_seeds: 30, dlspeed: 5e6, added_on: T0 / 1000 }));
  const st = store();
  const first = machine(W, st);
  seed(st, { jobs: [job({})] });
  await first.m.tick();
  // The engine made its entry for the delete.
  W.w.blocklist.sonarr = [ours()];
  W.w.rows = [];
  // Core restarts: a new machine on the same store, a week later.
  const second = machine(W, st, { t: T0 + 7 * DAY + H });
  await second.m.tick();
  assert.deepEqual(blockDeletes(W), ['sonarr DELETE /blocklist/91']);
  assert.deepEqual(readStuck(st).blocked, []);
});

test('State now and the report count what was written down, taken off in seven days and still waiting', () => {
  const now = T0 + 10 * DAY;
  const s: Stuck = {
    ...readStuck({ get: () => null }),
    blocked: [recorded({ at: now - DAY }), recorded({ hash: NEW, at: now - 8 * DAY })],
    unblocked: [
      { at: now - DAY, kind: 'tv', outcome: 'takenOff' },
      { at: now - 9 * DAY, kind: 'tv', outcome: 'takenOff' },
      { at: now - 2 * DAY, kind: 'movie', outcome: 'notOnList' },
    ],
  };
  const r = stuckReport(s, now);
  assert.match(r, /Blocklisted for no source: 2 waiting \(1 past its week\) · taken off in 7 days: 1/);
  assert.ok(!r.includes(TITLE), 'no titles in the report');
  const line = stuckStateLine(s, now);
  assert.match(line.detail ?? line.state, /blocklisted for no source: 2 waiting, 1 taken off in 7 days/);
  assert.deepEqual(line.broken, []);
  const late = stuckStateLine({ ...s, blocked: [recorded({ at: now - RULE.unblockGiveUpMs - 2 * DAY })] }, now);
  assert.equal(late.broken.length, 1, 'a record past its 30 days that nothing dropped is marked');
});
