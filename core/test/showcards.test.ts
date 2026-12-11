// The owner's "Hide" on the grey cards of a show's page (Nov 29): the card of how Plex counts the show and the card of
// "Check every episode". Kept by Core per show; each comes back only when something new happens to that show. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const { numberingRoutes } = await import('../src/routes/numbering.ts');
const { ORDER_KEY } = await import('../src/engines/showorder.ts');
const { CHECK_KEY } = await import('../src/engines/episodecheck.ts');

function storeOf() {
  const m = new Map<string, unknown>();
  return { m, get: <T,>(k: string) => (m.has(k) ? (m.get(k) as T) : null), set: (k: string, v: unknown) => void (v == null ? m.delete(k) : m.set(k, v)) };
}
const EPS = [1, 2, 3].map((n) => ({ id: n, seasonNumber: 1, episodeNumber: n, title: ['Glass Orchard', 'Tin Lantern', 'Salt Bridge'][n - 1], hasFile: true, episodeFileId: n }));
const doneRun = (at: number) => ({ seriesId: 7, show: 'Made Up Harbor', key: '/k', at, phase: 'done', phaseAt: at, from: '', to: 'tvdbAiring', restore: false, marks: [], verdict: 'same', changed: true, endedAt: at });

async function appOf(state: ReturnType<typeof storeOf>, plexTitles: () => string[]) {
  const app = Fastify();
  const get = (async (p: string) => {
    if (p.startsWith('/series/')) return { title: 'Made Up Harbor', year: 1995, tvdbId: 7 };
    if (p.startsWith('/episode?')) return EPS;
    throw new Error(p);
  }) as never;
  const plex = () => async () => Object.assign(plexTitles().map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [] })), { ordering: 'tvdbAiring' });
  await app.register(numberingRoutes, { get: () => get, plex: plex as never, order: (() => ({})) as never, state });
  return app;
}
const check = (at: number, items: { number: number; state: 'right' | 'wrong' | 'plex' | 'unknown' }[]) => ({
  seriesId: 7,
  show: 'Made Up Harbor',
  at,
  plex: 'read',
  seasons: [{ season: 1, right: items.filter((x) => x.state === 'right').length, wrong: items.filter((x) => x.state === 'wrong').length, plex: items.filter((x) => x.state === 'plex').length, unknown: items.filter((x) => x.state === 'unknown').length, items: items.map((x) => ({ season: 1, number: x.number, title: 'Tin Lantern', state: x.state, plexTitle: x.state === 'plex' ? 'Other' : undefined, holds: x.state === 'wrong' ? 'Salt Bridge' : undefined })) }],
});

test('a hidden numbering card stays hidden across reads, and comes back with a new run or once Plex counts otherwise again', async () => {
  const state = storeOf();
  state.set(ORDER_KEY, [doneRun(1000)]);
  let titles = ['Glass Orchard', 'Tin Lantern', 'Salt Bridge'];
  const app = await appOf(state, () => titles);
  const read = async () => (await app.inject({ url: '/api/show/7/numbering' })).json();
  assert.equal((await read()).hidden, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/show/7/cards/hide', payload: { card: 'numbering' } })).statusCode, 200);
  const r = await read();
  assert.equal(r.hidden, true);
  // "Put back Plex's own numbering" is still offered: the page keeps it behind a small "…".
  assert.equal(r.canRestore, true);
  assert.equal((await read()).hidden, true, 'still hidden at the next read (another device, after a restart)');
  // Plex now counts otherwise: the card comes back.
  titles = ['Glass Orchard', 'Salt Bridge', 'Tin Lantern'];
  const back = await read();
  assert.equal(back.differs, true);
  assert.equal(back.hidden, false);
  // Hidden again while it differs; Plex the same again, then otherwise again: back once more.
  await app.inject({ method: 'POST', url: '/api/show/7/cards/hide', payload: { card: 'numbering' } });
  assert.equal((await read()).hidden, true);
  titles = ['Glass Orchard', 'Tin Lantern', 'Salt Bridge'];
  assert.equal((await read()).hidden, true);
  titles = ['Glass Orchard', 'Salt Bridge', 'Tin Lantern'];
  assert.equal((await read()).hidden, false);
  // A new run brings it back too.
  titles = ['Glass Orchard', 'Tin Lantern', 'Salt Bridge'];
  await app.inject({ method: 'POST', url: '/api/show/7/cards/hide', payload: { card: 'numbering' } });
  assert.equal((await read()).hidden, true);
  state.set(ORDER_KEY, [doneRun(1000), doneRun(2000)]);
  assert.equal((await read()).hidden, false);
  await app.close();
});

test('a numbering card is not hidden while Plex is counting again, and a bad card name is refused', async () => {
  const state = storeOf();
  state.set(ORDER_KEY, [{ ...doneRun(1000), phase: 'refreshing', endedAt: undefined }]);
  const app = await appOf(state, () => ['Glass Orchard', 'Tin Lantern', 'Salt Bridge']);
  assert.equal((await app.inject({ method: 'POST', url: '/api/show/7/cards/hide', payload: { card: 'numbering' } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: '/api/show/7/cards/hide', payload: { card: 'other' } })).statusCode, 400);
  await app.close();
});

test('a hidden check card comes back only when a later check finds a new episode wrong or shown otherwise, never for "cannot tell"', async () => {
  const state = storeOf();
  const app = await appOf(state, () => []);
  const keep = (c: ReturnType<typeof check>) => (state.set(`${CHECK_KEY}.7`, c), state.set(CHECK_KEY, [7]));
  keep(check(1000, [{ number: 1, state: 'right' }, { number: 2, state: 'plex' }, { number: 3, state: 'unknown' }]));
  const read = async () => (await app.inject({ url: '/api/show/7/episodes-check' })).json();
  const marks = async () => (await app.inject({ url: '/api/episode-check/marks' })).json().ids;
  assert.equal((await read()).hidden, false);
  assert.deepEqual(await marks(), [7]);
  await app.inject({ method: 'POST', url: '/api/show/7/cards/hide', payload: { card: 'check' } });
  assert.equal((await read()).hidden, true);
  // The TV Shows list's small mark goes with the card.
  assert.deepEqual(await marks(), []);
  // A later check (the slow sweep) with the same episode shown otherwise, and more it cannot tell: stays hidden.
  keep(check(2000, [{ number: 1, state: 'unknown' }, { number: 2, state: 'plex' }, { number: 3, state: 'unknown' }]));
  assert.equal((await read()).hidden, true);
  // A later check that finds an episode wrong: back.
  keep(check(3000, [{ number: 1, state: 'wrong' }, { number: 2, state: 'plex' }, { number: 3, state: 'unknown' }]));
  assert.equal((await read()).hidden, false);
  assert.deepEqual(await marks(), [7]);
  await app.close();
});
