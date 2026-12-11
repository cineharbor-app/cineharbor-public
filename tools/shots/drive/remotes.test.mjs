// Drives the built page (core/public) through the remotes of Settings (item 15): the Google TV Streamer's, paired once
// with the code its TV shows (web/src/components/GoogleTvRemote.tsx), and the LG TVs' (web/src/components/LgRemote.tsx),
// and the Streamer's Remote in the mini player for a play by Google Cast. Every /api answer is mocked by the shots
// harness, in Playwright. English at 412 x 915. Run: npm run build -w web && node --test tools/shots/drive/remotes.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { reply } from '../mocks.mjs';
const replyBad = () => reply(400, { ok: false, error: 'bad_code' });
const replyOff = () => reply(502, { ok: false, error: 'tv_off', canWake: true });

import { baseFixtures } from '../fixtures/base.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';

const BUILD = fileURLToPath(new URL('../../../core/public', import.meta.url));

// Playwright is not a dependency of CineHarbor: it comes from the machine (require() honours NODE_PATH).
let playwright = null;
try {
  playwright = createRequire(import.meta.url)('playwright');
} catch {
  console.log('Playwright is not available, so the driving tests are skipped (tools/shots/README.md says how to get it).');
}
const skip = playwright ? false : 'Playwright is not available';

let mocks = null;
let server;
let browser;
before(async () => {
  if (skip) return;
  assert.ok(fs.existsSync(`${BUILD}/index.html`), 'no built page in core/public: run "npm run build -w web" first');
  server = await startServer(BUILD, () => mocks);
  browser = await openBrowser(playwright);
});
after(async () => {
  if (browser) await closeBrowser();
  await server?.close();
});

const LONG = 20_000;
async function until(ok, ms = LONG) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}
/** Waits a little to be sure something does NOT happen. */
const aMoment = () => new Promise((r) => setTimeout(r, 800));

function drive(name, fn) {
  test(name, { skip }, async () => {
    const pages = [];
    try {
      await fn((h) => (pages.push(h.page), h));
    } finally {
      for (const p of pages) await p.context().close().catch(() => {});
    }
  });
}

/** A new tab (English, a phone) on `route`, with the calm install's answers and `more` over them. */
async function open(route, more = {}, lang = 'en') {
  const ctx = { lang, width: 412, now: Date.now() };
  mocks = createMocks(layer(baseFixtures(ctx), more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: lang, hasTouch: true });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, mocks };
}


const GTV = 'c0ffee012345';
const devices = (now) => ({
  devices: [{ key: GTV, kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Google TV Streamer', name: 'Den Streamer', model: 'Google TV Streamer', today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 }, { key: 'b0ffee012345', kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Chromecast', name: 'Kitchen Chromecast', model: 'Chromecast', today: ['cast_play'], seenNow: true, lastSeen: now - 20_000 }],
  searching: false,
  searchedAt: now - 20_000,
  failed: false,
  now,
});
const posts = (m, what) => m.calls.filter((c) => c === `POST ${what}`);

drive('the Streamer is paired once with the code its TV shows: Pair waits for six signs, a code that does not fit is said, the right one gives the keys', async (own) => {
  const now = Date.now();
  // Core's list, as the taps move it on.
  const core = { attempt: null, paired: [], ends: {} };
  const sent = [];
  const { page, mocks: m } = own(
    await open('/settings', {
      '/api/devices': devices(now),
      '/api/googletvs': () => ({ paired: core.paired, attempt: core.attempt, ends: core.ends, remotes: {} }),
      [`POST /api/googletvs/${GTV}/pair`]: () => ((core.attempt = { id: GTV, phase: 'code', until: Date.now() + 180e3 }), { ok: true }),
      [`POST /api/googletvs/${GTV}/code`]: (req) => {
        sent.push(req.body?.code);
        if (req.body?.code !== 'A1B2C3') return replyBad();
        core.attempt = null;
        core.paired = [{ id: GTV, pairedAt: Date.now() }];
        core.ends = { [GTV]: { end: 'paired', at: Date.now() } };
        return { ok: true };
      },
      [`POST /api/googletvs/${GTV}/remote/open`]: { ok: true },
      [`POST /api/googletvs/${GTV}/remote/key`]: { ok: true },
      [`POST /api/googletvs/${GTV}/remote/text`]: { ok: true },
    }),
  );
  // Only the Google TV device has a Remote; the Chromecast none.
  await page.locator('[data-devices] li', { hasText: 'Den Streamer' }).getByRole('button', { name: en.rc.open }).click();
  assert.equal(await page.locator('[data-devices] li', { hasText: 'Kitchen Chromecast' }).getByRole('button', { name: en.rc.open }).count(), 0);
  // Not paired: nothing is asked of the TV until the owner's tap.
  await page.getByRole('button', { name: en.rc.gtv.showCode }).waitFor();
  await aMoment();
  assert.equal(posts(m, `/api/googletvs/${GTV}/pair`).length, 0);
  await page.getByRole('button', { name: en.rc.gtv.showCode }).click();
  const box = page.locator('[data-gtv-code]');
  await box.waitFor();
  assert.equal(posts(m, `/api/googletvs/${GTV}/pair`).length, 1);
  // Pair waits for six signs; only hexadecimal signs are taken, in capitals.
  await box.fill('a1b2');
  assert.equal(await page.locator('[data-gtv-send-code]').isDisabled(), true);
  await box.fill('a1-b2zc4');
  assert.equal(await box.inputValue(), 'A1B2C4');
  await page.locator('[data-gtv-send-code]').click();
  assert.ok(await until(() => page.getByText(en.rc.gtv.codeFail.bad_code).isVisible()));
  await box.fill('A1B2C3');
  await page.locator('[data-gtv-send-code]').click();
  // Paired: the keys, at once connected for the first tap.
  await page.locator('[data-gtv-remote]').waitFor({ timeout: 8000 });
  assert.deepEqual(sent, ['A1B2C4', 'A1B2C3']);
  assert.ok(await until(() => posts(m, `/api/googletvs/${GTV}/remote/open`).length === 1));
  // A tap is one key; the text box types into the TV.
  await page.locator('[data-gtv-remote] [data-rc-key="home"]').click();
  await page.locator('[data-gtv-remote] [data-rc-text]').fill('שלום');
  await page.locator('[data-gtv-remote] [data-rc-send]').click();
  assert.ok(await until(() => posts(m, `/api/googletvs/${GTV}/remote/text`).length === 1));
  assert.equal(posts(m, `/api/googletvs/${GTV}/remote/key`).length, 1);
  // Closing the sheet lets the Streamer go.
  await page.locator('[data-rc-close]').click();
  assert.ok(await until(() => m.calls.includes(`POST /api/googletvs/${GTV}/remote/close`)));
});

drive('an LG TV\'s remote: each button one request; the inputs are the TV\'s own and one is chosen; a TV that does not answer says so and offers Turn on', async (own) => {
  let on = false;
  const { page, mocks: m } = own(
    await open('/settings', {
      '/api/tvs': [{ id: 'lg:1', name: 'Living room TV', kind: 'lg', model: 'OLED65', ip: '192.168.1.37', open: true, paired: true, canWake: true }],
      'POST /api/lgremote/1/open': () => (on ? { ok: true, screen: 'on' } : replyOff()),
      'POST /api/lgremote/1/turn-on': () => ((on = true), { ok: true, end: 'woken' }),
      'POST /api/lgremote/1/button': { ok: true },
      'POST /api/lgremote/1/inputs': { ok: true, inputs: [{ id: 'HDMI_1', label: 'Apple TV', connected: true }, { id: 'HDMI_2', label: 'Streamer', connected: true }] },
      'POST /api/lgremote/1/input': { ok: true },
    }),
  );
  await page.locator('[data-lg-remote-open]').click();
  // Off: said plainly, with Turn on (CineHarbor knows its network card).
  assert.ok(await until(() => page.getByText(en.rc.lg.fail.tv_off).isVisible()));
  await page.getByRole('button', { name: en.rc.lg.turnOn }).click();
  await page.locator('[data-lg-remote]').waitFor({ timeout: 8000 });
  assert.equal(posts(m, '/api/lgremote/1/turn-on').length, 1);
  for (const k of ['up', 'ok', 'back']) await page.locator(`[data-lg-remote] [data-rc-key="${k}"]`).click();
  assert.ok(await until(() => posts(m, '/api/lgremote/1/button').length === 3));
  await page.locator('[data-lg-remote] [data-rc-key="inputs"]').click();
  await page.locator('[data-lg-pick="HDMI_2"]').click();
  assert.ok(await until(() => posts(m, '/api/lgremote/1/input').length === 1));
  await page.locator('[data-rc-close]').click();
  assert.ok(await until(() => m.calls.includes('POST /api/lgremote/1/close')));
});

drive('the Streamer\'s Remote in the mini player is there for a play by Google Cast on a paired Streamer, and its sheet goes when the play ends', async (own) => {
  const now = Date.now();
  const core = { playing: true };
  const film = { player: `cast:${GTV}`, tv: `cast:${GTV}`, via: 'cast', name: 'Den Streamer · Google Cast', ratingKey: '6001', kind: 'movie', title: 'Made-Up Film', episode: null, thumb: null, state: 'playing', time: 60_000, duration: 7_200_000, at: now, subtitles: [], audio: [], canVolume: false, canPower: false, hasNext: false, hasPrev: false, autoNext: false, resumingTo: null, converting: null, href: null, googleTv: GTV };
  const { page, mocks: m } = own(
    await open('/', {
      '/api/tvs/now': () => (core.playing ? [{ ...film, at: Date.now() }] : []),
      [`POST /api/googletvs/${GTV}/remote/open`]: { ok: true },
    }),
  );
  await page.locator('[data-mini-gtv-remote]').click();
  await page.locator('[data-gtv-remote]').waitFor();
  assert.ok(await until(() => posts(m, `/api/googletvs/${GTV}/remote/open`).length === 1));
  core.playing = false;
  assert.ok(await until(() => page.locator('[data-gtv-remote]').count().then((n) => n === 0), 15_000), 'the sheet stayed after the play ended');
});
