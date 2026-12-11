import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Outcomes, OUTCOME_SHOWN_MS as CORE_SHOWN } from '../src/system/outcomes.ts';
import { outcomeRoutes } from '../src/routes/outcomes.ts';
import { OUTCOME_SHOWN_MS, WOKE_OFFER_MS, outcomeShown } from '../../web/src/outcomes.ts';

const HOUR = 3_600_000;
const store = () => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)), m };
};

test('an ended outcome is shown for a day after it ended, then goes by itself', () => {
  const at = Date.parse('2026-11-18T18:40:00Z');
  assert.equal(outcomeShown('atv-act:box-1', at, at + 23 * HOUR, {}), true);
  assert.equal(outcomeShown('atv-act:box-1', at, at + 24 * HOUR, {}), false, 'a day old: gone');
  assert.equal(outcomeShown('atv-act:box-1', at, at + 8 * 24 * HOUR, null), false, 'a week old: gone even before Core\'s list is read');
  assert.equal(outcomeShown('atv-act:box-1', null, at, {}), true, 'a line with no time cannot age');
  assert.equal(CORE_SHOWN, OUTCOME_SHOWN_MS, 'Core and the page show a line for the same time');
  assert.ok(WOKE_OFFER_MS < OUTCOME_SHOWN_MS);
});

test('a line dismissed on one device stays dismissed after a restart and on the other device, and the next outcome of the same thing is shown', async () => {
  let now = Date.parse('2026-11-26T08:00:00Z');
  const state = store();
  const at = now - 2 * HOUR;
  // The phone dismisses it.
  const phone = Fastify();
  await phone.register(outcomeRoutes, { outcomes: new Outcomes(state, () => now), now: () => now });
  const r = await phone.inject({ method: 'POST', url: '/api/outcomes/dismiss', payload: { id: 'selftest:lg-tv1', at } });
  assert.equal(r.statusCode, 200);
  // A second tap, or the same tap from the other device: nothing changes.
  assert.equal((await phone.inject({ method: 'POST', url: '/api/outcomes/dismiss', payload: { id: 'selftest:lg-tv1', at } })).statusCode, 200);
  // Core restarts: a new instance over the same store; the computer reads the list.
  const after = Fastify();
  await after.register(outcomeRoutes, { outcomes: new Outcomes(state, () => now), now: () => now });
  const list = (await after.inject({ method: 'GET', url: '/api/outcomes' })).json() as { now: number; shownMs: number; dismissed: Record<string, number> };
  assert.deepEqual(list.dismissed, { 'selftest:lg-tv1': at });
  assert.equal(list.shownMs, OUTCOME_SHOWN_MS);
  assert.equal(outcomeShown('selftest:lg-tv1', at, list.now, list.dismissed), false);
  // The next test of that TV ended later: shown again.
  assert.equal(outcomeShown('selftest:lg-tv1', at + 60_000, list.now, list.dismissed), true);
  // Another thing's line is not touched.
  assert.equal(outcomeShown('selftest:cast-1', at, list.now, list.dismissed), true);
  // Two days on, the dismissal is no longer kept: the line is gone by its age anyway.
  now += 2 * 24 * HOUR;
  assert.deepEqual(new Outcomes(state, () => now).list(), {});
  await phone.close();
  await after.close();
});

test('a late tap on an older outcome never brings back a newer one that was dismissed', () => {
  const now = Date.parse('2026-11-26T08:00:00Z');
  const o = new Outcomes(store(), () => now);
  assert.deepEqual(o.dismiss('air-probe:box-1', now - HOUR), { ok: true });
  assert.deepEqual(o.dismiss('air-probe:box-1', now - 5 * HOUR), { ok: true });
  assert.deepEqual(o.list(), { 'air-probe:box-1': now - HOUR });
});

test('a page gone wrong cannot fill the store or write odd keys', async () => {
  const now = Date.parse('2026-11-26T08:00:00Z');
  const state = store();
  const o = new Outcomes(state, () => now);
  assert.deepEqual(o.dismiss('no colon here', now), { ok: false, error: 'bad_id' });
  assert.deepEqual(o.dismiss({ id: 1 }, now), { ok: false, error: 'bad_id' });
  assert.deepEqual(o.dismiss('atv-act:box-1', 'yesterday'), { ok: false, error: 'bad_at' });
  assert.deepEqual(o.dismiss('atv-act:box-1', now + 5 * HOUR), { ok: false, error: 'bad_at' }, 'not a time in the future');
  for (let i = 0; i < 400; i++) o.dismiss(`atv-act:box-${i}`, now - 400 + i);
  const kept = o.list();
  assert.equal(Object.keys(kept).length, 300);
  assert.ok(!('atv-act:box-0' in kept) && 'atv-act:box-399' in kept, 'the oldest go first');
  const app = Fastify();
  await app.register(outcomeRoutes, { outcomes: o, now: () => now });
  assert.equal((await app.inject({ method: 'POST', url: '/api/outcomes/dismiss', payload: { id: '', at: now } })).statusCode, 400);
  await app.close();
});
