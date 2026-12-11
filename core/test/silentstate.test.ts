import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatStateNow, readStateNow } from '../src/system/statenow.ts';

const parts = (status: () => Promise<{ phase: string }>, silent?: () => { engine: string; since: number }[]) => ({
  state: { get: () => null },
  stack: { holds: () => [] as string[], status },
  updater: { status: () => ({ state: 'idle' }) },
  organizer: { status: () => ({ phase: 'idle' }) },
  silent,
});

test('State now does not wait on a Docker that never answers: within its limit every line is there, and the engines line says "not known"', async () => {
  const started = Date.now();
  // (A timer that keeps the test alive while the question hangs, as Core's own timers do.)
  const alive = setInterval(() => {}, 1000);
  try {
    const lines = await readStateNow(parts(() => new Promise(() => {})) as never);
    assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
    assert.equal(lines.find((l) => l.machine === 'Engines')?.state, 'not known (no answer in 5 s)');
    const calm = await readStateNow(parts(async () => ({ phase: 'ready' })) as never);
    assert.deepEqual(lines.map((l) => l.machine), calm.map((l) => l.machine));
    assert.equal(calm.find((l) => l.machine === 'Engines')?.state, 'ready');
  } finally {
    clearInterval(alive);
  }
});

test('State now says which engine the pages count as silent, and since when; with none, that all answer', async () => {
  const since = Date.parse('2026-11-15T12:09:41Z');
  const lines = await readStateNow(parts(async () => ({ phase: 'ready' }), () => [{ engine: 'downloads', since }]) as never);
  const line = lines.find((l) => l.machine === 'Silent engines');
  assert.equal(line?.state, 'not answering the pages: the download program (since 12:09 UTC)');
  assert.deepEqual(line?.broken ?? [], []);
  assert.match(formatStateNow(lines), /Silent engines\s+not answering the pages: the download program \(since 12:09 UTC\)/);
  const calm = await readStateNow(parts(async () => ({ phase: 'ready' }), () => []) as never);
  assert.equal(calm.find((l) => l.machine === 'Silent engines')?.state, 'none (of those the pages asked)');
});

test('State now says per route how many answers the pages were shown as old and how many refreshes failed in the last hour, with no title', async () => {
  const lines = await readStateNow({ ...parts(async () => ({ phase: 'ready' })), kept: () => [{ route: 'GET /api/activity', stale: 12, failed: 2 }] } as never);
  const line = lines.find((l) => l.machine === 'Kept page answers');
  assert.equal(line?.state, 'last hour: GET /api/activity 12 shown as old, 2 refreshes failed');
  assert.deepEqual(line?.broken ?? [], []);
  const calm = await readStateNow({ ...parts(async () => ({ phase: 'ready' })), kept: () => [] } as never);
  assert.equal(calm.find((l) => l.machine === 'Kept page answers')?.state, 'none shown as old in the last hour');
});

test('State now says how many page answers are kept on disk for the next restart, and how many the start brought back', async () => {
  const lines = await readStateNow({ ...parts(async () => ({ phase: 'ready' })), kept: () => [], keptDisk: () => '4 on disk (310 KB), 3 brought back at the start' } as never);
  assert.equal(lines.find((l) => l.machine === 'Kept page answers')?.state, 'none shown as old in the last hour; 4 on disk (310 KB), 3 brought back at the start');
});
