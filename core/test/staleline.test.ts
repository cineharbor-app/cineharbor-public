import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerFits, askAgainSoon, restartedFit, staleLine, staleOfHeaders, staleTime } from '../../web/src/stale.ts';

// What a page says of an answer Core gave from memory (core/src/engines/kept.ts), and when it asks again.

test('a fresh answer has no line and is not asked again early', () => {
  assert.equal(staleLine({ items: [] }), null);
  assert.equal(staleLine(null), null);
  assert.equal(askAgainSoon({ items: [] }), false);
});

test('an answer from memory says "Updating…" and is asked again soon', () => {
  assert.deepEqual(staleLine({ stale: true, asOf: '2026-11-18T10:05:00.000Z' }), { key: 'stale.updating' });
  assert.equal(askAgainSoon({ stale: true }), true);
});

test('once asking again failed it says what time the answer is from, and waits for the ordinary next look', () => {
  const line = staleLine({ stale: true, asOf: '2026-11-18T10:05:00.000Z', updateFailed: true });
  assert.equal(line?.key, 'stale.failed');
  assert.equal(line && 'at' in line ? line.at?.toISOString() : null, '2026-11-18T10:05:00.000Z');
  assert.equal(askAgainSoon({ stale: true, updateFailed: true }), false);
});

test("a list's marks come from its headers", () => {
  const h = (m: Record<string, string>) => ({ get: (k: string) => m[k] ?? null });
  assert.deepEqual(staleOfHeaders(h({})), {});
  assert.deepEqual(staleOfHeaders(h({ 'x-cineharbor-stale': '1', 'x-cineharbor-as-of': '2026-11-18T10:05:00.000Z', 'x-cineharbor-update-failed': '1' })), { stale: true, asOf: '2026-11-18T10:05:00.000Z', updateFailed: true });
});

test('an answer from before CineHarbor restarted says so with the time it was known, is asked again soon, and its list says it in a header', () => {
  const line = staleLine({ stale: true, asOf: '2026-11-18T10:05:00.000Z', restarted: true });
  assert.equal(line?.key, 'stale.restarted');
  assert.equal(line && 'at' in line ? line.at?.toISOString() : null, '2026-11-18T10:05:00.000Z');
  assert.equal(askAgainSoon({ stale: true, restarted: true }), true);
  // Asking again failed: the same, said as failed, and it waits for the ordinary next look.
  assert.equal(staleLine({ stale: true, asOf: '2026-11-18T10:05:00.000Z', restarted: true, updateFailed: true })?.key, 'stale.restartedFailed');
  assert.equal(askAgainSoon({ stale: true, restarted: true, updateFailed: true }), false);
  const h = (m: Record<string, string>) => ({ get: (k: string) => m[k] ?? null });
  assert.deepEqual(staleOfHeaders(h({ 'x-cineharbor-stale': '1', 'x-cineharbor-as-of': '2026-11-18T10:05:00.000Z', 'x-cineharbor-restarted': '1' })), { stale: true, asOf: '2026-11-18T10:05:00.000Z', restarted: true });
});

test('an answer from before the restart that lacks what the page reads is no answer: the page asks again, and gives up as "not answering"', async () => {
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);
  // The shape of an older version (no items): asked again; the fresh one fits and is the page's answer.
  const answers: unknown[] = [{ stale: true, restarted: true, list: [] }, { items: [], downloadSpeed: 0, uploadSpeed: 0 }];
  const got = await restartedFit(async () => answers.shift(), answerFits.activity, { wait });
  assert.deepEqual(got, { items: [], downloadSpeed: 0, uploadSpeed: 0 });
  assert.deepEqual(waits, [2_000]);
  // One that fits is given at once; a fresh answer is never checked (the page's own types are its contract).
  const fine = { stale: true, restarted: true, items: [{ id: 'movie-1', title: 'A Made Up Film' }] };
  assert.equal(await restartedFit(async () => fine, answerFits.activity, { wait }), fine);
  assert.deepEqual(await restartedFit(async () => ({ odd: true }), answerFits.activity, { wait }), { odd: true });
  // Never fitting: null after its tries (the caller says "not answering").
  let asked = 0;
  assert.equal(await restartedFit(async () => (asked++, { restarted: true, stale: true }), answerFits.activity, { wait, tries: 3 }), null);
  assert.equal(asked, 4);
});

test("what each kept page reads from an answer from before the restart", () => {
  const item = { id: 7, title: 'A Made Up Film', status: 'downloaded', kind: 'movie' };
  assert.equal(answerFits.activity({ items: [{ id: 'movie-1', title: 'x' }] }), true);
  assert.equal(answerFits.activity({ items: [{ id: 1 }] }), false);
  assert.equal(answerFits.library({ items: [item] }), true);
  assert.equal(answerFits.library({ items: [{ ...item, status: undefined }] }), false);
  const page = { ...item, genres: ['Drama'], queue: [], facts: { country: 'x' } };
  assert.equal(answerFits.movie(page), true);
  assert.equal(answerFits.movie({ ...page, facts: undefined }), true);
  assert.equal(answerFits.movie({ title: 'x' }), false);
  assert.equal(answerFits.movie({ ...page, queue: undefined }), false);
  assert.equal(answerFits.movie({ ...page, genres: undefined }), false);
  assert.equal(answerFits.movie({ ...page, facts: 'words' }), false);
  assert.equal(answerFits.show({ ...page, seasons: [{ number: 1, episodes: [] }] }), true);
  assert.equal(answerFits.show({ ...page, seasons: [{ number: 1 }] }), false);
  assert.equal(answerFits.watched({ list: [{ key: '/library/metadata/1', title: 'x', at: '2026-11-18T10:00:00Z' }] }), true);
  assert.equal(answerFits.watched({ list: [{ key: 1 }] }), false);
  assert.equal(answerFits.watched(null), false);
});

test('the time of an old answer says its day when it is not today', () => {
  const now = new Date('2026-11-18T15:00:00');
  assert.equal(staleTime(new Date('2026-11-18T14:05:00'), now, 'en'), new Date('2026-11-18T14:05:00').toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' }));
  const yesterday = staleTime(new Date('2026-11-17T22:10:00'), now, 'en');
  assert.match(yesterday, /17/);
  assert.match(yesterday, /Nov/);
});
