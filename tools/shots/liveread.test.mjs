// When the Library disks card reads its state again (web/src/liveread.ts): right after an action answers, then every
// few seconds for about a minute, and every 30 seconds while the page is visible — never two reads at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIVE, ask, began, burst, due, ended, liveStart } from '../../web/src/liveread.ts';

test('the card reads every 30 seconds while the page is visible, and not at all while it is hidden', () => {
  const s = liveStart();
  assert.equal(ask(s, 1000), 'read', 'the first read, when the card opens');
  began(s, 1000);
  ended(s, 1000);
  assert.equal(due(s, 1000 + LIVE.everyMs - 1, true), false);
  assert.equal(due(s, 1000 + LIVE.everyMs, true), true);
  assert.equal(due(s, 1000 + LIVE.everyMs * 5, false), false, 'a hidden page reads nothing');
});

test('after an action the card reads every few seconds for about a minute, then goes back to every 30 seconds', () => {
  const s = liveStart();
  began(s, 0);
  ended(s, 0);
  burst(s, 0);
  assert.equal(due(s, LIVE.stepMs, true), true);
  began(s, LIVE.stepMs);
  ended(s, LIVE.stepMs);
  const after = LIVE.burstMs + 1;
  s.lastAt = after - LIVE.stepMs;
  assert.equal(due(s, after, true), false, 'past the minute the steps stop');
});

test('never two reads at once: one asked while a read is out is made once, right after it', () => {
  const s = liveStart();
  burst(s, 0);
  began(s, 0);
  assert.equal(due(s, LIVE.stepMs * 2, true), false, 'the timer does not send a second read');
  assert.equal(ask(s, 10), 'later');
  assert.equal(ask(s, 20), 'later');
  assert.equal(ended(s, 0), true, 'one read follows');
  began(s, 30);
  assert.equal(ended(s, 30), false, 'and only one');
});

test('a read that never comes back is given up on, and its late answer does not end the next one', () => {
  const s = liveStart();
  began(s, 0);
  assert.equal(ask(s, LIVE.giveUpMs), 'read');
  began(s, LIVE.giveUpMs);
  assert.equal(ended(s, 0), false);
  assert.notEqual(s.outAt, null, 'the read after it is still out');
});

// A read given up on used to stay on its way: the card stopped waiting for it and asked again, and the request itself
// stayed open. With a home out of reach for an hour that is one more open request every 30 seconds, and a browser
// keeps only a few per address: every other request of the page waits behind them. Real sockets below: Node's own
// fetch and AbortController (the same ones a browser has) against a home that takes the request and never answers.
import http from 'node:http';
import { readOnce } from '../../web/src/liveread.ts';

async function silentHome() {
  const open = new Set();
  let asked = 0;
  const server = http.createServer((req) => {
    asked++;
    open.add(req);
    req.socket.on('close', () => open.delete(req));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/api/library-disks`, open: () => open.size, asked: () => asked, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}
const until = async (ok, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return ok();
};

test('a read that is given up on ends its request: nothing is left open at a home that never answers', async () => {
  const home = await silentHome();
  try {
    const r = readOnce((signal) => fetch(home.url, { signal }), 150);
    assert.ok(await until(() => home.open() === 1), 'the request reached home');
    await assert.rejects(r.done, (e) => e.name === 'AbortError', 'the read ends as aborted');
    assert.ok(await until(() => home.open() === 0), 'its connection is closed');
    assert.equal(home.asked(), 1);
  } finally {
    await home.close();
  }
});

test('a read that comes back in time is not cut, and the card leaving the screen ends the read that is out', async () => {
  let cut = false;
  const quick = readOnce(async (signal) => (signal.addEventListener('abort', () => (cut = true)), 'the list'), 50);
  assert.equal(await quick.done, 'the list');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(cut, false, 'its limit does not fire after the answer');
  const home = await silentHome();
  try {
    const r = readOnce((signal) => fetch(home.url, { signal }), 60_000);
    assert.ok(await until(() => home.open() === 1));
    r.abort();
    await assert.rejects(r.done, (e) => e.name === 'AbortError');
    assert.ok(await until(() => home.open() === 0), 'no request stays behind a card that is gone');
  } finally {
    await home.close();
  }
});
