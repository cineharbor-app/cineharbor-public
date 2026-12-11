import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { addStall, stallLine, startStallWatch, STALL_TEXT, type Stall } from '../src/system/stallwatch.ts';

/** A stand-in for Telegram's sendMessage: keeps what it was sent. */
async function fakeTelegram() {
  const got: { url: string; body: { chat_id: number; text: string } }[] = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push({ url: req.url ?? '', body: JSON.parse(b) });
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true,"result":{}}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { got, api: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

/** Holds this thread as a write held by macOS does: nothing of its loop runs meanwhile. */
const standStill = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a Core whose own thread stands still tells the owner on Telegram, and again once it moves, and keeps the stretch (10 Dec 2026: a permission window on the Mac\'s screen)', async () => {
  const tg = await fakeTelegram();
  const kept: Stall[] = [];
  const stop = startStallWatch({
    config: () => ({ api: tg.api, token: 'T', chatId: 7, stuck: STALL_TEXT.en.stuck, back: STALL_TEXT.en.back }),
    record: (s) => kept.push(s),
    log: () => {},
    stuckAfterMs: 400,
    checkMs: 50,
    beatMs: 50,
  });
  try {
    await settle(200);
    standStill(1500);
    // The worker sent while this thread stood still; the message of the way back follows once it moves (on a busy
    // machine its check may come a little later: waited for, 5 s at most).
    for (const end = Date.now() + 5000; (tg.got.length < 2 || !kept.length) && Date.now() < end; ) await settle(50);
    assert.equal(tg.got.length, 2);
    assert.equal(tg.got[0].url, '/botT/sendMessage');
    assert.equal(tg.got[0].body.chat_id, 7);
    assert.equal(tg.got[0].body.text, STALL_TEXT.en.stuck);
    assert.match(tg.got[1].body.text, /answers again, after 1 minutes/);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].told, true);
    assert.ok(kept[0].until - kept[0].since >= 1000);
  } finally {
    stop();
    await tg.close();
  }
});

test('a busy moment shorter than the limit tells nobody and keeps nothing', async () => {
  const tg = await fakeTelegram();
  const kept: Stall[] = [];
  const stop = startStallWatch({ config: () => ({ api: tg.api, token: 'T', chatId: 7, stuck: 's', back: 'b' }), record: (s) => kept.push(s), log: () => {}, stuckAfterMs: 1500, checkMs: 50, beatMs: 50 });
  try {
    await settle(100);
    standStill(500);
    await settle(400);
    assert.deepEqual(tg.got, []);
    assert.deepEqual(kept, []);
  } finally {
    stop();
    await tg.close();
  }
});

test('with Telegram not set, a stretch is still kept for State now, said as not told', async () => {
  const kept: Stall[] = [];
  const stop = startStallWatch({ config: () => null, record: (s) => kept.push(s), log: () => {}, stuckAfterMs: 300, checkMs: 50, beatMs: 50 });
  try {
    await settle(100);
    standStill(900);
    await settle(300);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].told, false);
  } finally {
    stop();
  }
});

test('State now has no line before the first stretch, then the week\'s count and the last one', () => {
  const now = Date.parse('2026-12-11T10:00:00Z');
  assert.equal(stallLine(null, now), null);
  let r = addStall(null, { since: Date.parse('2026-12-01T09:00:00Z'), until: Date.parse('2026-12-01T09:04:00Z'), told: false });
  r = addStall(r, { since: Date.parse('2026-12-10T14:24:00Z'), until: Date.parse('2026-12-10T16:41:00Z'), told: true });
  const l = stallLine(r, now)!;
  assert.equal(l.machine, 'Core standing still');
  assert.equal(l.state, '1 in 7 days');
  assert.equal(l.detail, 'the last: 2026-12-10 14:24–16:41 UTC (137 min), told on Telegram');
  for (let i = 0; i < 12; i++) r = addStall(r, { since: i, until: i + 1, told: false });
  assert.equal(r.last.length, 10);
});

test('started as a module, as the bundled Core is, the watch keeps quiet through a sleep of the whole process and still tells a stuck thread', async () => {
  const tg = await fakeTelegram();
  const code = `const m = await import(${JSON.stringify(new URL('../src/system/stallwatch.ts', import.meta.url).href)});
m.startStallWatch({ config: () => ({ api: ${JSON.stringify(tg.api)}, token: 'T', chatId: 7, stuck: 'stuck', back: 'back' }), record: () => {}, log: (x) => console.error(x), stuckAfterMs: 400, checkMs: 50, beatMs: 50 });
process.stdin.on('data', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500));
console.log('started');`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] });
  const texts = () => tg.got.map((g) => g.body.text);
  try {
    await new Promise((r) => child.stdout!.once('data', r));
    await settle(300);
    // The Mac's sleep holds the whole process: both threads stop together, and nothing is said.
    child.kill('SIGSTOP');
    await settle(1500);
    child.kill('SIGCONT');
    await settle(600);
    assert.deepEqual(texts(), []);
    // Core's own thread held alone: told.
    child.stdin!.write('x');
    await settle(2500);
    assert.deepEqual(texts(), ['stuck', 'back']);
  } finally {
    child.kill('SIGKILL');
    await tg.close();
  }
});
