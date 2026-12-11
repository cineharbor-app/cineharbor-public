import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HomeNetworkWatch } from '../src/system/netwatch.ts';

// The home-network watch: one small look at the router, the internet and the engines' host every 30 seconds, kept
// in memory for an hour. Made-up addresses are put together here so that no file holds text that looks like one.
const ROUTER = [192, 168, 1, 1].join('.');

type Priv = {
  ping: (address: string, limitMs: number) => Promise<number>;
  connect: (host: string, port: number, limitMs: number) => Promise<number>;
  http: (url: string, limitMs: number) => Promise<number>;
  router: () => string | null;
  now: () => number;
  limitMs: number;
};
function watch(o: Partial<Priv> = {}) {
  const w = new HomeNetworkWatch();
  const priv = w as unknown as Priv;
  const clock = { now: Date.UTC(2026, 10, 15, 12, 0, 0) };
  Object.assign(priv, { ping: async () => 2, connect: async () => 18, http: async () => 5, router: () => ROUTER, now: () => clock.now, ...o });
  return { w, priv, clock };
}
const refused = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

test('a round asks the router, the internet and the engines\' host once each, side by side, each with a short limit', async () => {
  const asked: string[] = [];
  const { w } = watch({
    ping: async (address, limitMs) => (asked.push(`ping ${address === ROUTER ? 'the router' : 'another'} ${limitMs}`), 2),
    connect: async (_host, port, limitMs) => (asked.push(`connect :${port} ${limitMs}`), 18),
    http: async (url, limitMs) => (asked.push(`http ${new URL(url).pathname} ${limitMs}`), 5),
  });
  await w.round();
  assert.deepEqual(asked.sort(), ['connect :443 3000', 'http /ping 3000', 'ping the router 3000']);
  const text = w.lines().join('\n');
  assert.match(text, /the router: asked 1 · no answer 0 · usually 2 ms · slowest 2 ms/);
  assert.match(text, /the internet: asked 1 · no answer 0 · usually 18 ms · slowest 18 ms/);
  assert.match(text, /the engines' host: asked 1 · no answer 0 · usually 5 ms · slowest 5 ms/);
});

test('the last hour says when each of them did not answer, from when until when, and never an address or a name', async () => {
  let routerUp = true;
  let hostUp: boolean | 'refused' = true;
  const { w, clock } = watch({
    ping: async () => (routerUp ? 3 : Promise.reject(new Error(`ping: sendto: No route to host ${ROUTER}`))),
    http: async () => (hostUp === 'refused' ? refused() : hostUp ? 6 : Promise.reject(new Error('The operation was aborted due to timeout'))),
  });
  const rounds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await w.round();
      clock.now += 30_000;
    }
  };
  await rounds(4);
  routerUp = false;
  hostUp = false;
  await rounds(3); // 12:02:00 – 12:03:00
  routerUp = true;
  hostUp = 'refused';
  await rounds(2); // 12:03:30 – 12:04:00
  hostUp = true;
  await rounds(1);
  const text = w.lines().join('\n');
  assert.match(text, /the router: asked 10 · no answer 3 · usually 3 ms · slowest 3 ms\n {4}no answer 12:02:00–12:03:00 UTC \(3 looks\)/);
  assert.match(text, /the engines' host: asked 10 · no answer 3 · nothing listening 2 .*\n {4}no answer 12:02:00–12:03:00 UTC \(3 looks\)\n {4}nothing listening \(the engines were stopped or starting\) 12:03:30–12:04:00 UTC \(2 looks\)/);
  assert.match(text, /the internet: asked 10 · no answer 0/);
  assert.ok(!text.includes(ROUTER) && !/\d+\.\d+\.\d+\.\d+/.test(text) && !/apple|\.com/.test(text), text);
});

test('only the last hour is kept, in memory', async () => {
  const { w, clock } = watch();
  for (let i = 0; i < 150; i++) {
    await w.round();
    clock.now += 30_000;
  }
  assert.match(w.lines().join('\n'), /the internet: asked 120 ·/);
});

test('a look that never answers ends at its limit, counts as no answer, and is not asked again while it is still out', async () => {
  let pings = 0;
  let release = () => {};
  const { w, priv } = watch({ ping: () => (pings++, new Promise<number>((_, reject) => (release = () => reject(new Error('late'))))) });
  priv.limitMs = 40;
  const t0 = Date.now();
  await w.round();
  assert.ok(Date.now() - t0 < 1500, 'the round ended at the limit');
  await w.round();
  assert.equal(pings, 1, 'one look at a time');
  assert.match(w.lines().join('\n'), /the router: asked 2 · no answer 2/);
  // It ends at last (and its failure is nobody's unhandled rejection): the next round asks again.
  release();
  await new Promise((r) => setTimeout(r, 10));
  await w.round();
  assert.equal(pings, 2);
});

test('two rounds never run side by side', async () => {
  let connects = 0;
  let open = () => {};
  const { w } = watch({ connect: () => (connects++, new Promise<number>((r) => (open = () => r(20)))) });
  const first = w.round();
  const second = w.round();
  open();
  await Promise.all([first, second]);
  assert.equal(connects, 1);
  assert.match(w.lines().join('\n'), /the internet: asked 1 ·/);
});

test("the router's address is not known (not a Mac, or the Mac did not say): the router is not asked, and the line says so", async () => {
  let pings = 0;
  const { w } = watch({ router: () => null, ping: async () => (pings++, 1) });
  await w.round();
  assert.equal(pings, 0);
  assert.match(w.lines().join('\n'), /the router: not asked \(the Mac did not say where its router is\)/);
});

test('before the first round the report says nothing was looked at yet; the timer stops when told to', async () => {
  const { w, priv } = watch();
  assert.deepEqual(w.lines(), ['(no look yet: the watch looks every 30 seconds from a minute after Core starts, and keeps the last hour in memory only)']);
  let rounds = 0;
  priv.connect = async () => (rounds++, 1);
  const stop = w.start(15, 5);
  await new Promise((r) => setTimeout(r, 80));
  stop();
  const seen = rounds;
  assert.ok(seen >= 2, `${seen} rounds`);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(rounds, seen, 'no round after the stop');
});

test('a refusal of the router or of the internet look is printed as "refused": only the engines\' host has engines that were stopped', async () => {
  const { w, clock } = watch({ ping: refused, connect: refused, http: refused });
  await w.round();
  clock.now += 30_000;
  await w.round();
  const text = w.lines().join('\n');
  assert.match(text, /the router: asked 2 · no answer 0 · refused 2\n {4}refused 12:00:00–12:00:30 UTC \(2 looks\)/);
  assert.match(text, /the internet: asked 2 · no answer 0 · refused 2\n {4}refused 12:00:00–12:00:30 UTC \(2 looks\)/);
  assert.match(text, /the engines' host: asked 2 · no answer 0 · nothing listening 2\n {4}nothing listening \(the engines were stopped or starting\) 12:00:00–12:00:30 UTC \(2 looks\)/);
  assert.equal(text.split('the engines were stopped').length - 1, 1);
});

test('the Mac sleeps for hours between two rounds: the rounds from before are dropped by their time, and the header names the real span', async () => {
  const { w, clock } = watch();
  for (let i = 0; i < 10; i++) {
    await w.round();
    clock.now += 30_000;
  }
  clock.now += 7 * 3_600_000;
  // Read before any new round: nothing of the last hour.
  assert.match(w.lines()[0], /^\(no look yet/);
  await w.round();
  clock.now += 30_000;
  await w.round();
  const lines = w.lines();
  assert.match(lines[0], /^2 looks, one every 30 seconds, 19:05:00–19:05:30 UTC/);
  assert.match(lines.join('\n'), /the internet: asked 2 ·/);
});

test('a look that fails after its limit has passed is nobody\'s unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const seen = (err: unknown) => void unhandled.push(err);
  process.on('unhandledRejection', seen);
  try {
    let fail = () => {};
    const { w, priv } = watch({ connect: () => new Promise<number>((_, reject) => (fail = () => reject(new Error('made-up late failure')))) });
    priv.limitMs = 20;
    await w.round();
    fail();
    // An unhandled rejection is reported a turn of the loop later.
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(unhandled, []);
    assert.match(w.lines().join('\n'), /the internet: asked 1 · no answer 1/);
  } finally {
    process.off('unhandledRejection', seen);
  }
});

test("the watch says since when its looks at the engines' host got no answer in a row; an answer, 'nothing listening' or a gap of looks ends the row", async () => {
  let host: boolean | 'refused' = true;
  const { w, clock } = watch({ http: async () => (host === 'refused' ? refused() : host ? 6 : Promise.reject(new Error('The operation was aborted due to timeout'))) });
  assert.deepEqual(w.hostRun(), { silentSince: null, lastAt: null }, 'no look yet');
  const rounds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.now += 30_000;
      await w.round();
    }
  };
  await rounds(2);
  assert.deepEqual(w.hostRun(), { silentSince: null, lastAt: clock.now });
  host = false;
  await rounds(3);
  assert.deepEqual(w.hostRun(), { silentSince: clock.now - 60_000, lastAt: clock.now });
  host = 'refused';
  await rounds(1);
  assert.deepEqual(w.hostRun(), { silentSince: null, lastAt: clock.now });
  host = false;
  await rounds(2);
  // The Mac slept for ten minutes: the looks before it and after it are not one row.
  clock.now += 10 * 60_000;
  await rounds(2);
  assert.deepEqual(w.hostRun(), { silentSince: clock.now - 30_000, lastAt: clock.now });
});

test('what is to run after each round runs after it, once, and its failure does not stop the watch', async () => {
  const { w } = watch();
  let ran = 0;
  w.afterRound = () => {
    ran++;
    throw new Error('made up');
  };
  await w.round();
  await w.round();
  assert.equal(ran, 2);
  assert.match(w.lines()[0], /^2 looks/);
});
