import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerSoon } from '../src/routes/soon.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a tap whose work takes long answers "on its way" in time, and the work goes on', async () => {
  let finished = false;
  const work = wait(60).then(() => void (finished = true));
  assert.deepEqual(await answerSoon(work, 10), { done: false });
  assert.equal(finished, false);
  await work;
  assert.equal(finished, true, 'the work was not cut with the answer');
});

test('work that ends in time answers with its result, and work that fails in time fails the request', async () => {
  assert.deepEqual(await answerSoon(Promise.resolve(7), 50), { done: true, value: 7 });
  await assert.rejects(answerSoon(Promise.reject(new Error('move_running')), 50), /move_running/);
});

test('work that fails after the answer went out does not stop Core', async () => {
  const seen: unknown[] = [];
  const onUnhandled = (err: unknown) => void seen.push(err);
  // The test runner turns an unhandled rejection into a failure of its own; listen for it instead.
  const before = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  try {
    const work = wait(30).then(() => {
      throw new Error('engines_not_ready');
    });
    assert.deepEqual(await answerSoon(work, 5), { done: false });
    await wait(60);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    for (const l of before) process.on('unhandledRejection', l as never);
  }
  assert.equal(seen.length, 0, 'an unhandled rejection stops Core');
});

test('work that says it will take long is answered "on its way" at once, without waiting out the time; work that ends first is answered with its end', async () => {
  let finish = (_v: number) => {};
  const work = new Promise<number>((r) => (finish = r));
  const t0 = Date.now();
  assert.deepEqual(await answerSoon(work, 5_000, Promise.resolve()), { done: false });
  assert.ok(Date.now() - t0 < 1_000, `answered after ${Date.now() - t0} ms`);
  finish(1);
  // It never says so: the answer is the work's own.
  assert.deepEqual(await answerSoon(Promise.resolve(7), 5_000, new Promise<void>(() => {})), { done: true, value: 7 });
  // What it throws in time is still thrown.
  await assert.rejects(answerSoon(Promise.reject(new Error('tv_not_paired')), 5_000, new Promise<void>(() => {})), /tv_not_paired/);
});
