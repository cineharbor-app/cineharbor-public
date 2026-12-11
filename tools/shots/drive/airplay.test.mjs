// Drives the built page (core/public) through playing directly on an Apple TV (AirPlay, step A;
// web/src/components/AirPlay.tsx): setting a box up on its Apple TV card with the code its TV shows, then the watch
// sheet's row "Play on <box> directly", what it sends (from where Plex keeps it, or from the start), the line that
// follows the play with Stop, and how it ended. Every /api answer is mocked by the shots harness (a pretend Core that
// keeps the box's state as core/src/tv/airplay/manager.ts `view` says it). Made-up names only. English at 412 x 915.
// Run: npm run build -w web && node --test tools/shots/drive/airplay.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, APPLE_TV, airView, appleTvs } from '../fixtures/base.mjs';
import { MOVIES } from '../fixtures/library.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';

const BUILD = fileURLToPath(new URL('../../../core/public', import.meta.url));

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

const MIN = 60e3;
const FILM = MOVIES[0];
const DEN = APPLE_TV().id;
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));
const clean = (s) => s.replace(/[⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();

/**
 * A pretend Core for one Apple TV: its AirPlay state as Core's `view` says it, changed by the page's requests as
 * Core would change it. `right` is the code "on the TV".
 */
function pretendCore({ paired = null, right = '4826' } = {}) {
  const core = { view: airView({ paired }), sent: [] };
  const keep = (what, body) => core.sent.push({ what, body });
  const answers = {
    '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3 })]),
    '/api/airplay': () => ({ boxes: { [DEN]: core.view } }),
    [`POST /api/airplay/${DEN}/pair`]: (req) => {
      keep('pair', req.body);
      core.view = { ...core.view, phase: 'pairing', since: Date.now(), code: true, until: Date.now() + 120e3 };
      return { ok: true };
    },
    [`POST /api/airplay/${DEN}/code`]: (req) => {
      keep('code', req.body);
      const ok = req.body?.code === right;
      core.view = { ...core.view, phase: null, code: false, paired: ok ? 'pin' : core.view.paired, lastPair: { at: Date.now(), end: ok ? 'paired' : 'bad_code' } };
      return { ok: true };
    },
    [`POST /api/airplay/${DEN}/play`]: (req) => {
      keep('play', req.body);
      core.view = { ...core.view, phase: 'playing', since: Date.now(), how: 'direct', positionSec: 41 * 60 + 20, durationSec: 118 * 60 };
      return { ok: true, since: Date.now() };
    },
    [`POST /api/airplay/${DEN}/stop`]: (req) => {
      keep('stop', req.body);
      core.view = { ...core.view, phase: null, positionSec: null, durationSec: null, last: { at: Date.now(), end: 'stopped' } };
      return { ok: true };
    },
  };
  return { core, answers };
}

async function open(route, more = {}) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  mocks = createMocks(layer(baseFixtures(ctx), more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page };
}
const part = (page) => page.locator('[data-air-part]').first();
const sheet = (page) => page.getByRole('dialog');

drive('an Apple TV is set up to play directly with the code its TV shows, typed on its card', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open('/settings', answers));
  await part(page).waitFor({ timeout: LONG });
  assert.equal(await part(page).getAttribute('data-air-part'), 'not-paired');
  assert.match(clean(await part(page).innerText()), new RegExp(en.air.notPaired));
  await part(page).locator('[data-air-pair]').tap();
  // The TV shows a code: the four digits are asked here.
  await page.locator('[data-air-digits]').waitFor({ timeout: LONG });
  assert.equal(core.sent.filter((s) => s.what === 'pair').length, 1);
  assert.ok(await page.locator('[data-air-send]').isDisabled(), 'nothing to send before four digits');
  await page.locator('[data-air-digits]').fill('48a26');
  assert.equal(await page.locator('[data-air-digits]').inputValue(), '4826', 'only digits, four at most');
  await page.locator('[data-air-send]').tap();
  assert.ok(await until(async () => (await part(page).getAttribute('data-air-part')) === 'paired'), 'the card does not say it is set up');
  assert.deepEqual(core.sent.find((s) => s.what === 'code').body, { code: '4826' });
  assert.ok(await until(async () => clean(await page.locator('[data-air-pair-end]').innerText().catch(() => '')) === en.air.pairEnd.paired));
});

drive('the sheet offers "Play on <box> directly" under the box\'s Plex row; it sends the title from where Plex keeps it, and the line follows it until Stop', async (own) => {
  const { core, answers } = pretendCore({ paired: 'pin' });
  const { page } = own(await open(`/movies/${FILM.id}`, { ...answers, '/api/plex/positions': { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } } }));
  const b = page.locator('[data-watch]').first();
  await b.waitFor({ timeout: LONG });
  await b.tap();
  await sheet(page).waitFor({ timeout: LONG });
  const places = () => sheet(page).locator('[data-watch-place]').evaluateAll((els) => els.map((e) => e.getAttribute('data-watch-place')));
  assert.ok(await until(async () => (await places()).includes(`air:${DEN}`)), 'no row to play directly');
  const list = await places();
  assert.equal(list.indexOf(`air:${DEN}`), list.indexOf(`atv:${DEN}`) + 1, 'right under the box\'s Plex row');
  assert.equal(clean(await sheet(page).locator(`[data-watch-place="air:${DEN}"]`).innerText()), fill(en.air.row, { name: 'Den Apple TV' }));
  await new Promise((r) => setTimeout(r, 450));
  await sheet(page).locator(`[data-watch-place="air:${DEN}"]`).tap();
  assert.ok(await until(async () => core.sent.some((s) => s.what === 'play')), 'nothing was sent');
  const play = core.sent.find((s) => s.what === 'play').body;
  assert.equal(play.from, 'kept');
  assert.ok(play.key || play.q, 'the title is sent as the Apple TV buttons send it');
  const line = page.locator('[data-air-said]');
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')).startsWith(fill(en.air.playingAt, { name: 'Den Apple TV', at: '41:20', len: '1:58:00' }))), 'the line does not follow the play');
  await page.locator('[data-air-stop]').tap();
  assert.ok(await until(async () => core.sent.some((s) => s.what === 'stop')));
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')).endsWith(en.air.end.stopped)), 'the end is not said');
  assert.equal(await page.locator('[data-air-stop]').count(), 0, 'no Stop once it ended');
});

drive('"From the start" in the sheet sends the play from the start', async (own) => {
  const { core, answers } = pretendCore({ paired: 'transient' });
  const { page } = own(await open(`/movies/${FILM.id}`, { ...answers, '/api/plex/positions': { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } } }));
  const b = page.locator('[data-watch]').first();
  await b.waitFor({ timeout: LONG });
  await b.tap();
  await sheet(page).waitFor({ timeout: LONG });
  await sheet(page).locator('[data-watch-from] button').nth(1).tap();
  const row = sheet(page).locator(`[data-watch-place="air:${DEN}"]`);
  await row.waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 450));
  await row.tap();
  assert.ok(await until(async () => core.sent.some((s) => s.what === 'play')));
  assert.equal(core.sent.find((s) => s.what === 'play').body.from, 'start');
});

drive('a box not set up to play directly has no such row', async (own) => {
  const { answers } = pretendCore({ paired: null });
  const { page } = own(await open(`/movies/${FILM.id}`, answers));
  const b = page.locator('[data-watch]').first();
  await b.waitFor({ timeout: LONG });
  await b.tap();
  await sheet(page).waitFor({ timeout: LONG });
  await sheet(page).locator(`[data-watch-place="atv:${DEN}"]`).waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await sheet(page).locator('[data-watch-place^="air:"]').count(), 0);
});
