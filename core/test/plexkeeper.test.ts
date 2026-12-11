import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEEPER_KEY, PlexKeeper, START_EVERY_MS, plexHeldBy, plexKeeperLine, type KeeperRecord } from '../src/system/plexkeeper.ts';

function make(extra: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(extra));
  const w = { running: false, linked: true, now: 1_000_000, starts: 0, logs: [] as string[] };
  const state = { get: <T,>(k: string) => (mem.has(k) ? (mem.get(k) as T) : null), set: (k: string, v: unknown) => void mem.set(k, v) };
  const k = new PlexKeeper({
    state,
    running: async () => w.running,
    start: async () => void w.starts++,
    linked: () => w.linked,
    log: (m) => w.logs.push(m),
    now: () => w.now,
  });
  return { k, w, mem, rec: () => mem.get(KEEPER_KEY) as KeeperRecord };
}

test('Plex not running at a start of Core is started, the start saved and logged', async () => {
  const { k, w, rec } = make();
  assert.equal(await k.look('core_start'), 'started');
  assert.equal(w.starts, 1);
  assert.equal(rec().lastStartAt, w.now);
  assert.deepEqual(rec().starts.map((s) => s.why), ['core_start']);
  assert.match(w.logs.join('\n'), /Plex Media Server was not running .* started it/);
});

test('Plex is started at most once in ten minutes, also across a restart of Core', async () => {
  const { k, w, mem } = make();
  await k.look('core_start');
  w.now += 60_000;
  assert.equal(await k.look('minute'), 'waiting');
  // A restart of Core: a new keeper reads the saved start.
  const again = new PlexKeeper({ state: { get: <T,>(x: string) => (mem.get(x) as T) ?? null, set: (x, v) => void mem.set(x, v) }, running: async () => false, start: async () => void w.starts++, linked: () => true, log: () => {}, now: () => w.now });
  assert.equal(await again.look('core_start'), 'waiting');
  assert.equal(w.starts, 1);
  w.now += START_EVERY_MS;
  assert.equal(await k.look('minute'), 'started');
  assert.equal(w.starts, 2);
});

test('Plex quit on purpose is never started: Stop everything, a library move, a disk taken away, the move to a new Mac', async () => {
  const cases: Record<string, unknown>[] = [
    { 'quiet.all': { phase: 'stopped' } },
    { 'quiet.all': { phase: 'stopping' } },
    { migrate: { phase: 'switching' } },
    { migrate: { phase: 'copying', engineHold: true } },
    { migrate: { phase: 'done', plexStopped: true } },
    { 'disks.disconnected': { name: 'Films' } },
    { 'move.prepare': { phase: 'plex' } },
    { 'move.prepare': { phase: 'ready' } },
  ];
  for (const c of cases) {
    const { k, w, rec } = make(c);
    assert.equal(await k.look('minute'), 'held', JSON.stringify(c));
    assert.equal(w.starts, 0);
    assert.ok(rec().heldBy, JSON.stringify(c));
  }
  assert.equal(plexHeldBy(() => null), null);
});

test('a hold that came while the keeper looked at the process stops the start (read again after the wait)', async () => {
  const { k, w, mem } = make();
  (k as unknown as { d: { running: () => Promise<boolean> } }).d.running = async () => {
    mem.set('quiet.all', { phase: 'stopping' });
    return false;
  };
  assert.equal(await k.look('minute'), 'held');
  assert.equal(w.starts, 0);
});

test('Plex running, or no Plex linked here, is left alone', async () => {
  const { k, w } = make();
  w.running = true;
  assert.equal(await k.look('minute'), 'running');
  w.running = false;
  w.linked = false;
  assert.equal(await k.look('minute'), 'not_linked');
  assert.equal(w.starts, 0);
});

test('two looks at once start Plex once', async () => {
  const { k, w } = make();
  const [a, b] = await Promise.all([k.look('minute'), k.look('link')]);
  assert.equal(a, 'started');
  assert.equal(b, 'started');
  assert.equal(w.starts, 1);
});

test('State now says when Plex was last started by CineHarbor, and marks a Plex down with no start for half an hour', () => {
  const now = 10 * 3_600_000;
  assert.equal(plexKeeperLine(null, now), null);
  const fine = plexKeeperLine({ starts: [{ at: now - 3_600_000, why: 'core_start' }], lastStartAt: now - 3_600_000, look: { at: now - 30_000, running: true } }, now);
  assert.match(fine!.state, /running/);
  assert.match(fine!.detail!, /started by CineHarbor 1 time/);
  assert.deepEqual(fine!.broken, []);
  const down = plexKeeperLine({ starts: [], look: { at: now - 30_000, running: false, since: now - 40 * 60_000 } }, now);
  assert.match(down!.broken!.join(), /Plex has not been running for 40 minutes and nothing started it/);
  const held = plexKeeperLine({ starts: [], look: { at: now - 30_000, running: false, since: now - 40 * 60_000 }, heldBy: 'stop_everything' }, now);
  assert.deepEqual(held!.broken, []);
});

test("the keeper works with a store whose get needs its own object, as Core's does (1 December 2026: every look failed with \"reading 'db'\")", async () => {
  class Store {
    private db = new Map<string, unknown>();
    get<T>(k: string): T | null {
      return this.db.has(k) ? (this.db.get(k) as T) : null;
    }
    set(k: string, v: unknown) {
      this.db.set(k, v);
    }
  }
  let starts = 0;
  const k = new PlexKeeper({ state: new Store(), running: async () => false, start: async () => void starts++, linked: () => true, log: () => {}, now: () => 1_000_000 });
  assert.equal(await k.look('minute'), 'started');
  assert.equal(starts, 1);
});
