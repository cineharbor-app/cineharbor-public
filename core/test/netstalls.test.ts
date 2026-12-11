import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NetStalls, STALLS_KEY, stallsLine, type StallsRecord } from '../src/stack/netstalls.ts';

const wd = (up: number, ms: number) => `👾 kernel | [${up}.123] virtio_net virtio9 eth0: NETDEV WATCHDOG: CPU: 3: transmit queue 0 timed out ${ms} ms\n`;

function world() {
  const mem = new Map<string, unknown>();
  const w = { now: Date.parse('2026-12-01T10:50:00Z'), log: 'old lines\n' + wd(100, 5100), speed: { dl: 22_000_000, up: 800_000 } as { dl: number; up: number } | null };
  const make = () =>
    new NetStalls({
      get: <T,>(k: string) => (mem.has(k) ? (mem.get(k) as T) : null),
      set: (k, v) => void mem.set(k, v),
      readLog: async (offset) => {
        const buf = Buffer.from(w.log);
        return { text: buf.subarray(Math.min(offset, buf.length)).toString(), size: buf.length };
      },
      speed: async () => w.speed,
      now: () => w.now,
    });
  const tick = async (n: NetStalls) => {
    w.now += 30_000;
    await n.look();
  };
  return { w, mem, make, tick, rec: () => mem.get(STALLS_KEY) as StallsRecord };
}

test("each freeze of the host's network card is kept once, with how long it lasted and the download speed just before it (1 December 2026)", async () => {
  const { w, make, tick, rec } = world();
  const n = make();
  await tick(n);
  assert.deepEqual(rec().stalls, [], 'what was already in the log is not dated now');
  await tick(n); // a speed noted before the freeze
  w.log += wd(200, 5170) + wd(205, 10703) + wd(211, 16483);
  await tick(n);
  w.log += wd(216, 22064);
  await tick(n);
  w.log += 'other line\n' + wd(900, 5564) + wd(905, 10715);
  await tick(n);
  const s = rec().stalls;
  assert.equal(s.length, 2);
  assert.equal(s[0].stuckSec, 22, 'a freeze read over two looks is one, as long as its last line says');
  assert.equal(s[0].dl, 22_000_000);
  assert.equal(s[1].stuckSec, 11);
  const line = stallsLine(rec(), w.now)!;
  assert.equal(line.machine, "Engines' host network freezes");
  assert.equal(line.state, '2 in the last two hours, 2 in the last day');
  assert.match(line.detail!, /10:51 UTC 22 s \(downloads 22\.0 MB\/s, uploads 0\.8 MB\/s\)/);
});

test('a restart neither counts a freeze twice nor misses one; a log turned over is read from its start; a speed not known is said so', async () => {
  const { w, make, tick, rec } = world();
  await tick(make());
  w.log += wd(300, 5000);
  // Core restarts: the new watcher has no speed noted yet.
  w.speed = null;
  const again = make();
  await tick(again);
  await tick(again);
  assert.equal(rec().stalls.length, 1);
  assert.equal(rec().stalls[0].dl, undefined);
  assert.match(stallsLine(rec(), w.now)!.detail!, /downloads not known/);
  // The host turned its log over: shorter than where it was read up to.
  w.log = wd(10, 5200);
  await tick(again);
  assert.equal(rec().stalls.length, 2);
});

test('no line before the first look', () => {
  assert.equal(stallsLine(null, Date.now()), null);
});

test("after the move to Docker Desktop its own log is read from its end, and its freezes are tagged with it", async () => {
  const mem = new Map<string, unknown>();
  const w = { now: Date.parse('2026-12-01T12:00:00Z'), host: 'orbstack' as 'orbstack' | 'docker-desktop', logs: { orbstack: 'x\n', 'docker-desktop': 'boot\n' + wd(1, 5100) } as Record<string, string | null>, dl: 20_000_000 };
  const n = new NetStalls({
    get: <T,>(k: string) => (mem.has(k) ? (mem.get(k) as T) : null),
    set: (k, v) => void mem.set(k, structuredClone(v)),
    readLog: async (offset, host) => {
      const text = w.logs[host];
      if (text == null) return null;
      const buf = Buffer.from(text);
      return { text: buf.subarray(Math.min(offset, buf.length)).toString(), size: buf.length };
    },
    speed: async () => ({ dl: w.dl, up: 0 }),
    host: () => w.host,
    now: () => w.now,
  });
  const tick = async (k = 1) => {
    for (let i = 0; i < k; i++) {
      w.now += 30_000;
      await n.look();
    }
  };
  await tick(2);
  w.logs.orbstack += wd(10, 5000) + wd(15, 20000);
  await tick(3);
  // The move: Docker Desktop's log already holds a freeze from before, which is not dated now.
  w.host = 'docker-desktop';
  w.dl = 30_000_000;
  await tick();
  assert.equal((mem.get(STALLS_KEY) as StallsRecord).host, 'docker-desktop');
  assert.equal((mem.get(STALLS_KEY) as StallsRecord).stalls.length, 1, 'only the OrbStack one so far');
  w.logs['docker-desktop'] += wd(500, 5300);
  await tick(3);
  const stalls = (mem.get(STALLS_KEY) as StallsRecord).stalls;
  assert.deepEqual(stalls.map((s) => [s.host ?? 'orbstack', s.stuckSec]), [['orbstack', 20], ['docker-desktop', 5]]);
  assert.match(stallsLine(mem.get(STALLS_KEY) as StallsRecord, w.now)!.detail!, /5 s .* on Docker Desktop/);
  // A host with no log of its own (not there): no freeze is made up.
  w.logs['docker-desktop'] = null;
  await tick();
  assert.equal((mem.get(STALLS_KEY) as StallsRecord).stalls.length, 2);
  // Nothing of the comparison of the two hosts is kept any more.
  assert.equal(mem.has('host.compare'), false);
});
