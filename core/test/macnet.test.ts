import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BY_NAME, BY_NUMBER, MACNET_KEY, MacNet, macNetLine, type MacNetRecord } from '../src/system/macnet.ts';

function world() {
  const mem = new Map<string, unknown>();
  const w = { now: Date.parse('2026-12-01T10:50:00Z'), up: { [BY_NUMBER]: true, [BY_NAME]: true } as Record<string, boolean>, asked: [] as string[] };
  const net = new MacNet({
    get: <T,>(k: string) => (mem.has(k) ? (mem.get(k) as T) : null),
    set: (k, v) => void mem.set(k, v),
    answers: async (url) => (w.asked.push(url), w.up[url]),
    now: () => w.now,
  });
  const minute = async () => {
    w.now += 60_000;
    await net.look();
  };
  return { net, w, mem, rec: () => mem.get(MACNET_KEY) as MacNetRecord, minute };
}

test("minutes the Mac itself had no internet are kept as one stretch, with when it began and ended, and survive a restart (1 December 2026: home or the engines' host?)", async () => {
  const { w, rec, minute, mem } = world();
  await minute();
  assert.deepEqual(rec().stretches, [], 'online: nothing kept');
  w.up[BY_NUMBER] = w.up[BY_NAME] = false;
  await minute();
  await minute();
  // A restart of Core in the middle: a new MacNet reads the stretch back and carries it on.
  const again = new MacNet({ get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k, v) => void mem.set(k, v), answers: async (u) => w.up[u], now: () => w.now });
  w.now += 60_000;
  await again.look();
  w.up[BY_NUMBER] = w.up[BY_NAME] = true;
  await minute();
  const s = rec().stretches;
  assert.equal(s.length, 1);
  assert.equal(s[0].to! - s[0].from, 3 * 60_000);
  assert.equal(s[0].number, true);
  const line = macNetLine(rec(), w.now)!;
  assert.equal(line.machine, "The Mac's internet");
  assert.match(line.state, /^online/);
  assert.match(line.detail!, /2026-12-01 10:52 UTC, 3 min: no internet/);
});

test('names that do not resolve while the internet answers by number are said as such; a stretch still open is said as now', async () => {
  const { w, rec, minute } = world();
  w.up[BY_NAME] = false;
  await minute();
  await minute();
  const line = macNetLine(rec(), w.now)!;
  assert.match(line.state, /^without internet since 2026-12-01 10:51 UTC/);
  assert.match(line.detail!, /still now \(1 min\): names did not resolve \(the internet answered by number\)/);
});

test('two looks at once are one; no line before the first look; only the last 20 stretches are kept', async () => {
  const { net, w, rec, minute } = world();
  assert.equal(macNetLine(null, w.now), null);
  await Promise.all([net.look(), net.look()]);
  assert.equal(w.asked.length, 2, 'one look asks the two addresses once');
  for (let i = 0; i < 25; i++) {
    w.up[BY_NUMBER] = false;
    await minute();
    w.up[BY_NUMBER] = true;
    await minute();
  }
  assert.equal(rec().stretches.length, 20);
});
