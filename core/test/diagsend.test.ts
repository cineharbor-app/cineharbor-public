import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendAndWait, type SendStatus } from '../../web/src/diagsend.ts';

// The page's own wait for a log send (web/src/diagsend.ts): no React, so it can run here with a fake fetch.
function fakeCore(answer: (method: string) => SendStatus | 'unreachable') {
  const calls: string[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(method);
    const a = answer(method);
    if (a === 'unreachable') throw new TypeError('Failed to fetch');
    return { json: async () => a } as Response;
  }) as typeof fetch;
  return calls;
}

test('a log send cut off by a restart of CineHarbor ends as failed, so Send can be tapped again', async () => {
  // The tap did not reach CineHarbor (restarting, Wi-Fi); once back it knows of no send: "idle".
  const calls = fakeCore((m) => (m === 'POST' ? 'unreachable' : { state: 'idle' }));
  const seen: SendStatus[] = [];
  const end = await sendAndWait((s) => seen.push(s));
  assert.deepEqual(calls, ['POST', 'GET']);
  assert.equal(end.state, 'failed');
  assert.equal(end.error, 'interrupted');
  assert.equal(seen.at(-1)?.state, 'failed');
});

test('a log send that finishes is reported as sent', async () => {
  fakeCore((m) => (m === 'POST' ? { state: 'sent', folder: 'f' } : { state: 'idle' }));
  const end = await sendAndWait(() => {});
  assert.equal(end.state, 'sent');
});
