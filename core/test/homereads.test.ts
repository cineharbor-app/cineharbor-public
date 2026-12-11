import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readNewOnly, readPaused } from '../../web/src/homereads.ts';

// Home asks every few seconds whether downloads are paused and which download mode is on (web/src/homereads.ts,
// polled by usePoll, which keeps the last answer that came back well). An answer that is not a good one must
// fail the read: read as an answer, an error's body says "not paused" and "all", and Home offers "Pause" and
// draws the queue as running while the downloads are in fact paused.
const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const page = async () => new Response('<!doctype html><title>CineHarbor</title>', { status: 200, headers: { 'content-type': 'text/html' } });

test('Home does not read an error as "downloads not paused": the read fails, so the last good answer stays on the screen', async () => {
  assert.deepEqual(await readPaused(answer(200, { paused: true, owner: null })), { paused: true, owner: null });
  await assert.rejects(readPaused(answer(503, { error: 'engines_unavailable' })));
  await assert.rejects(readPaused(answer(502, { error: 'bad_gateway' })));
  // An error whose body happens to be shaped like an answer is still an error.
  await assert.rejects(readPaused(answer(500, { paused: false, owner: null })));
  // A body that is not the answer (a page from a proxy on the way, an error with status 200).
  await assert.rejects(readPaused(page));
  await assert.rejects(readPaused(answer(200, { error: 'x' })));
});

test('Home does not read an error as the download mode "all": the read fails, so the last good answer stays on the screen', async () => {
  const good = { on: true, mode: 'new', held: ['abc'] };
  assert.deepEqual(await readNewOnly(answer(200, good)), good);
  await assert.rejects(readNewOnly(answer(500, { error: 'internal' })));
  await assert.rejects(readNewOnly(answer(503, { on: false, mode: 'all', held: [] })));
  await assert.rejects(readNewOnly(page));
  await assert.rejects(readNewOnly(answer(200, { error: 'x' })));
  await assert.rejects(readNewOnly(answer(200, { on: false, mode: 'sometimes', held: [] })));
});
