import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlayOrders, readOrder, TAP_KEEP_MS } from '../src/tv/playorders.ts';

// Every order to play on a device, by its tap (tv/playorders.ts; docs/STATE-MACHINES.md 10.38). Made-up devices.

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, structuredClone(v));
  }
}

const T0 = 1_700_000_000_000;
const order = (tap: string, at: number, more: Record<string, unknown> = {}) => readOrder({ order: { tap, at, from: 'recent', row: 0, last: true, sinceOpenMs: 640, ...more } }, 'Mozilla/5.0 (Linux; Android 14) CineHarborApp/3.1')!;

test('the same tap arriving twice (a lost connection, a page that sends again) plays once: the copy is answered with the first answer', async () => {
  const clock = { at: T0 };
  const o = new PlayOrders(new MemState() as never, () => {}, () => clock.at);
  let plays = 0;
  const play = async () => ({ code: 200, body: { ok: true, n: ++plays }, key: '601' });
  assert.deepEqual(await o.run('tv', 'lg:made-up-den', order('tap-aaaa1111', T0), play), { code: 200, body: { ok: true, n: 1 } });
  clock.at += 30_000;
  assert.deepEqual(await o.run('tv', 'lg:made-up-den', order('tap-aaaa1111', T0), play), { code: 200, body: { ok: true, n: 1 } });
  assert.equal(plays, 1);
});

test('two copies of one tap that arrive together play once, and both get its answer', async () => {
  const o = new PlayOrders(new MemState() as never, () => {}, () => T0);
  let plays = 0;
  let release!: () => void;
  const play = async () => {
    plays++;
    await new Promise<void>((r) => (release = r));
    return { code: 202, body: { ok: true, pending: true }, key: '602' };
  };
  const a = o.run('tv', 'lg:made-up-den', order('tap-bbbb2222', T0), play);
  const b = o.run('tv', 'lg:made-up-den', order('tap-bbbb2222', T0), play);
  await new Promise((r) => setImmediate(r));
  release();
  assert.deepEqual(await a, await b);
  assert.equal(plays, 1);
});

test('a tap id is remembered across a Core restart for 10 minutes, then forgotten', async () => {
  const state = new MemState();
  const clock = { at: T0 };
  await new PlayOrders(state as never, () => {}, () => clock.at).run('cast', 'c0ffee000001', order('tap-cccc3333', T0), async () => ({ code: 200, body: { ok: true } }));
  let plays = 0;
  const after = new PlayOrders(state as never, () => {}, () => clock.at);
  clock.at += 50_000;
  assert.deepEqual(await after.run('cast', 'c0ffee000001', order('tap-cccc3333', T0), async () => ((plays++), { code: 200, body: { ok: true } })), { code: 200, body: { ok: true } });
  assert.equal(plays, 0);
  // A tap cut off by a restart before its answer: never played again either.
  state.set('tv.playOrders', [{ at: clock.at, tap: 'tap-dddd4444', tapAt: clock.at, kind: 'tv', device: 'lg:x', key: null, from: 'title', row: null, last: null, sinceOpenMs: null, client: 'app' }]);
  assert.deepEqual(await after.run('tv', 'lg:x', order('tap-dddd4444', clock.at), async () => ((plays++), { code: 200, body: {} })), { code: 409, body: { ok: false, error: 'already_asked' } });
  assert.equal(plays, 0);
  clock.at += TAP_KEEP_MS + 1;
  assert.equal((await after.run('tv', 'lg:x', order('tap-dddd4444', clock.at), async () => ((plays++), { code: 200, body: {} }))).code, 200);
  assert.equal(plays, 1);
});

test('a tap more than a minute old (an old page sent again) is refused with its own word, and nothing is played', async () => {
  const lines: string[] = [];
  const o = new PlayOrders(new MemState() as never, (m) => lines.push(m), () => T0);
  let plays = 0;
  assert.deepEqual(await o.run('atv', '0123456789ab', order('tap-eeee5555', T0 - 75_000), async () => ((plays++), { code: 200, body: {} })), { code: 409, body: { ok: false, error: 'stale_tap' } });
  assert.equal(plays, 0);
  assert.match(lines[0], /75 s old: refused/);
});

test('every play order writes one log line: the device, the rating key, the page, the row and whether it was the place used last, the time since the sheet opened, the tap and app or browser', async () => {
  const lines: string[] = [];
  const o = new PlayOrders(new MemState() as never, (m) => lines.push(m), () => T0);
  await o.run('tv', 'lg:made-up-den', order('tap-ffff6666', T0 - 400), async () => ({ code: 200, body: { ok: true }, key: '4711' }));
  assert.equal(lines.length, 1);
  assert.equal(lines[0], 'Play order: tv lg:made-up-den key 4711 from recent row 1 (the place used last), 640 ms after the sheet opened, tap tap-ffff, app → 200');
  // An older page sends no order: still one line, said so.
  await o.run('tv', 'lg:made-up-den', readOrder({}, 'Mozilla/5.0'), async () => ({ code: 502, body: { error: 'tv_off' }, key: '4711' }));
  assert.match(lines[1], /from unknown, tap none, browser → 502 tv_off$/);
});

test("the report's Play orders section lists 7 days of orders with rating keys only, never a title", async () => {
  const state = new MemState();
  const clock = { at: T0 };
  const o = new PlayOrders(state as never, () => {}, () => clock.at);
  await o.run('tv', 'lg:made-up-den', order('tap-gggg7777', T0), async () => ({ code: 200, body: { ok: true, name: 'Made-Up Den TV' }, key: '4711' }));
  clock.at += 8 * 24 * 3_600_000;
  await o.run('air', '0123456789ab', order('tap-hhhh8888', clock.at, { from: 'title', row: 3, last: false }), async () => ({ code: 409, body: { ok: false, error: 'busy' }, key: '4712' }));
  const s = o.section();
  assert.equal(s.split('\n').length, 1);
  assert.match(s, /air 0123456789ab key 4712 from title row 4 sheet 640 ms app tap tap-hhhh 0 s old → 409 busy$/);
  assert.doesNotMatch(s, /Made-Up/);
});
