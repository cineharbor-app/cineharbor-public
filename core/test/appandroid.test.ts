// Settings → Android app said 1.8.1 was the latest while 1.8.2 was out (the owner, after a Mac update). The release
// publishes the Mac's version first and the Android app after it, so a Core that updated and started at once asked the
// update server before the new app was there, and then kept that answer ten minutes (the page kept it ten more).
// GET /api/app/android: an answer is kept two minutes while Core is in its first half hour, a page that asks fresh
// (it became visible again, or Core's version changed) gets the update server's answer, and every ask is a new address
// for the update server, never a copy a cache kept of an earlier one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { appRoutes } from '../src/routes/app.ts';

const MIN = 60_000;

async function rig() {
  const real = globalThis.fetch;
  const asked: { url: string; cache?: string }[] = [];
  let published = { version: '1.8.1', versionCode: 10801, url: 'https://example.com/app.apk' };
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    asked.push({ url: String(url), cache: init.cache });
    return new Response(JSON.stringify(published), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const clock = { t: Date.parse('2026-11-25T10:00:00Z') };
  const app = Fastify();
  await appRoutes(app, { secrets: { get: () => ({}) } as never, state: { get: () => null, set: () => {} } as never, now: () => clock.t });
  const ask = async (q = '') => (await app.inject({ method: 'GET', url: `/api/app/android${q}` })).json() as { available: boolean; version?: string; checkAgainSoon?: boolean; core?: string };
  return {
    asked,
    clock,
    ask,
    publish: (v: string, code: number) => void (published = { ...published, version: v, versionCode: code }),
    close: async () => {
      globalThis.fetch = real;
      await app.close();
    },
  };
}

test('right after Core starts (a release that installed itself), a newer app published a few minutes later is seen within two minutes, not ten', async () => {
  const r = await rig();
  try {
    assert.equal((await r.ask()).version, '1.8.1');
    r.publish('1.8.2', 10802);
    r.clock.t += 1 * MIN;
    assert.equal((await r.ask()).version, '1.8.1', 'kept a little: two phones asking at once are one ask');
    r.clock.t += 2 * MIN;
    assert.equal((await r.ask()).version, '1.8.2');
    // An answer of Core's first half hour tells the page to look again soon.
    assert.equal((await r.ask()).checkAgainSoon, true);
  } finally {
    await r.close();
  }
});

test('later the answer is kept ten minutes, but a page that asks fresh gets the update server\'s answer; fresh asks seconds apart are one ask', async () => {
  const r = await rig();
  try {
    r.clock.t += 40 * MIN;
    assert.equal((await r.ask()).version, '1.8.1');
    assert.equal((await r.ask()).checkAgainSoon, undefined);
    r.publish('1.8.2', 10802);
    r.clock.t += 5 * MIN;
    assert.equal((await r.ask()).version, '1.8.1', 'an ordinary ask: the kept answer');
    const before = r.asked.length;
    assert.equal((await r.ask('?fresh=1')).version, '1.8.2');
    assert.equal((await r.ask('?fresh=1')).version, '1.8.2');
    assert.equal(r.asked.length, before + 1, 'two fresh asks a moment apart: the update server is asked once');
  } finally {
    await r.close();
  }
});

test('every ask is a new address for the update server and is not taken from a cache; the answer says which Core version gave it (the real reader, with a stand-in update server)', async () => {
  const r = await rig();
  try {
    await r.ask();
    r.clock.t += 3 * MIN;
    await r.ask();
    r.clock.t += 1_000;
    await r.ask('?fresh=1');
    assert.equal(r.asked.length, 2);
    assert.match(r.asked[0].url, /\/android\/manifest\.json\?x=\d+$/);
    assert.notEqual(r.asked[0].url, r.asked[1].url, 'two asks in the same ten minutes were the same address: a cache in between gave the first answer again');
    assert.ok(r.asked.every((a) => a.cache === 'no-store'));
    assert.equal(typeof (await r.ask()).core, 'string');
  } finally {
    await r.close();
  }
});
