import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startDeadIndexerCleaner } from '../src/engines/deadindexers.ts';

const DAY = 86_400_000;

/** One run of the cleaner over a Prowlarr that answers `get` and `put` as given. */
async function oneRun(store: Map<string, unknown>, prowlarr: { get: (p: string) => Promise<unknown>; put: (p: string, b: unknown) => Promise<unknown> }) {
  const state = { get: (k: string) => store.get(k), set: (k: string, v: unknown) => void store.set(k, v) };
  const logs: string[] = [];
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ prowlarr }) };
  const stop = startDeadIndexerCleaner(stack as never, state as never, (m) => logs.push(m), { intervalMs: 20 });
  await new Promise((r) => setTimeout(r, 30));
  stop();
  return logs;
}

test('a site switched off a week ago stays on the switched-off list until Prowlarr really switched it back on', async () => {
  const at = Date.now() - 8 * DAY;
  const store = new Map<string, unknown>([['indexers.autoOff', [{ id: 7, name: 'SomeSite', at }, { id: 8, name: 'Gone', at }]]]);
  const puts: unknown[] = [];
  let busy = true;
  const prowlarr = {
    get: async (p: string) => {
      if (p === '/indexer') return [{ id: 7, name: 'SomeSite', enable: false }]; // 8 was deleted in Prowlarr
      if (p === '/indexerstatus') return [];
      if (busy) throw new Error('The operation was aborted due to timeout');
      return { id: 7 };
    },
    put: async (p: string, b: unknown) => void puts.push([p, b]),
  };
  const logs = await oneRun(store, prowlarr);
  assert.equal(puts.length, 0);
  assert.deepEqual(logs, [], 'nothing was switched on');
  assert.deepEqual(store.get('indexers.autoOff'), [{ id: 7, name: 'SomeSite', at }], 'still off: still listed (a site no longer in Prowlarr is not)');
  assert.deepEqual(store.get('indexers.autoDisabled'), ['SomeSite']);
  // Next run Prowlarr answers: switched on, and off the list.
  busy = false;
  await oneRun(store, prowlarr);
  assert.equal(puts.length, 1);
  assert.deepEqual(store.get('indexers.autoOff'), []);
});

test('a site the cleaner switches off is on the list as soon as it is off, and only if the switch-off went through', async () => {
  const failing = { initialFailure: new Date(Date.now() - 8 * DAY).toISOString(), disabledTill: new Date(Date.now() + DAY).toISOString() };
  const store = new Map<string, unknown>();
  const prowlarr = {
    get: async (p: string) => {
      if (p === '/indexer') return [1, 2, 3].map((id) => ({ id, name: ['Refused', 'Dead', 'Slow'][id - 1], enable: true }));
      if (p === '/indexerstatus') return [1, 2, 3].map((indexerId) => ({ indexerId, ...failing }));
      // The third site's details never come (the run is cut there, as by a restart of CineHarbor).
      if (p === '/indexer/3') return new Promise(() => {});
      return { id: Number(p.split('/')[2]) };
    },
    put: async (p: string) => {
      if (p.startsWith('/indexer/1')) throw new Error('HTTP 400');
    },
  };
  await oneRun(store, prowlarr);
  assert.deepEqual((store.get('indexers.autoOff') as { name: string }[] | undefined)?.map((x) => x.name), ['Dead']);
  assert.deepEqual(store.get('indexers.autoDisabled'), ['Dead']);
});

test('an empty answer for the list of sites is not read as "this site is gone": it stays to be switched back on', async () => {
  const { startDeadIndexerCleaner } = await import('../src/engines/deadindexers.ts');
  const store = new Map<string, unknown>([['indexers.autoOff', [{ id: 7, name: 'SomeSite', at: Date.now() - 8 * 86_400_000 }]]]);
  const state = { get: (k: string) => store.get(k), set: (k: string, v: unknown) => void store.set(k, v) };
  const puts: string[] = [];
  const prowlarr = {
    // Prowlarr answers with no sites at all (it does, for a moment, while it starts); the site itself is still there.
    get: async (p: string) => (p === '/indexer' || p === '/indexerstatus' ? [] : { id: 7, enable: false }),
    put: async (p: string) => void puts.push(p),
  };
  const stop = startDeadIndexerCleaner({ status: async () => ({ phase: 'ready' }), engines: () => ({ prowlarr }) } as never, state as never, () => {}, { intervalMs: 20 });
  await new Promise((r) => setTimeout(r, 40));
  stop();
  assert.ok(puts.length >= 1 || (store.get('indexers.autoOff') as unknown[]).length === 1, 'switched back on, or still listed for it');
});
