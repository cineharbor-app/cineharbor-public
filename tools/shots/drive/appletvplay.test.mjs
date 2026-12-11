// Drives the built page (core/public) through "Play on the Apple TV" on a title's page (A1 to A5,
// web/src/components/AppleTvButtons.tsx, a row per paired Apple TV in the watch sheet of web/src/components/WatchButton.tsx): a tap that asks Core to
// play the title there, and the line that follows the order until Core says how it ended. Every /api answer is
// mocked by the shots harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && node --test tools/shots/drive/appletvplay.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, APPLE_TV, appleTvs } from '../fixtures/base.mjs';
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

const DEN = APPLE_TV().id;
/**
 * A pretend Core for one paired box: the play is taken (its own time by Core's clock is `since`), runs a moment, and
 * ends with `ends` (a code of core/src/tv/appletv/pairing.ts `OrderEnd`).
 */
function pretendCore(ends = 'playing') {
  const core = { plays: [], powerReads: 0, acting: null, act: null, ends, fail: null };
  const answers = {
    '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3, check: { at: Date.now() - 3600e3, result: 'good' }, acting: core.acting, act: core.act })]),
    'POST /api/appletvs/power': () => (core.powerReads++, { ok: true }),
    [`POST /api/appletvs/${DEN}/play`]: (req) => {
      if (core.fail) return reply(core.fail === 'not_in_plex' ? 404 : 409, { ok: false, error: core.fail });
      core.plays.push(req.body);
      const since = Date.now();
      core.acting = 'play';
      setTimeout(() => {
        core.acting = null;
        core.act = { at: since, what: 'play', code: core.ends, after: 'awake' };
      }, 1200);
      return { ok: true, since };
    },
  };
  return { core, answers };
}
// Each paired Apple TV is a row of the title's sheet "Where to watch?" (web/src/components/WatchButton.tsx).
const watchButton = (page) => page.locator('[data-watch]').first();
/** The sheet opened by a tap on the watch button, its first 400 ms over (it takes no tap before). */
async function openSheet(page) {
  if (await page.getByRole('dialog').count()) return;
  await watchButton(page).tap();
  await page.getByRole('dialog').waitFor({ timeout: 20_000 });
  await new Promise((r) => setTimeout(r, 450));
}
const appleRow = (page) => page.getByRole('dialog').locator(`[data-atv-play="${DEN}"]`);
/** The Apple TV's row, after the sheet was opened (a locator that taps through it). */
const appleButton = (page) => ({
  isVisible: async () => (await openSheet(page), appleRow(page).isVisible()),
  innerText: async () => (await openSheet(page), appleRow(page).innerText()),
  tap: async () => (await openSheet(page), appleRow(page).tap()),
});
const said = (page) => page.locator(`[data-atv-play-said="${DEN}"]`);
const lineFor = (text) => `Den Apple TV: ${text}`;

drive("a film's sheet \"Where to watch?\" has a row for each paired Apple TV, and its tap plays the film there: the line under the watch button follows until Core saw it playing", async (own) => {
  const { core, answers } = pretendCore('playing');
  const { page } = own(await open('/movies/7', answers));
  await watchButton(page).waitFor({ timeout: 20_000 });
  // Nothing is asked of the boxes before the sheet opens (an episode list has a watch button per row).
  await aMoment();
  assert.equal(core.powerReads, 0);
  assert.ok(await until(() => appleButton(page).isVisible()), 'no Apple TV row');
  assert.match((await appleButton(page).innerText()).trim(), /Den Apple TV$/);
  // The sheet opened: Core reads the boxes' power once; nothing is played before the tap.
  assert.ok(await until(() => core.powerReads === 1));
  assert.deepEqual(core.plays, []);
  await appleButton(page).tap();
  assert.ok(await until(async () => (await said(page).innerText().catch(() => '')).trim() === lineFor(en.atv.play.sending)), 'the sending line');
  // Seen playing: the line names the title, and the remote is shown at once (Play by Plex's Search, atv-search-1).
  assert.ok(await until(async () => /^Den Apple TV: ✓ Playing .+\. The remote is below\.$/.test((await said(page).innerText().catch(() => '')).trim())), 'the playing line');
  assert.ok(await until(() => page.locator(`[data-atv-remote="${DEN}"]`).isVisible()), 'the remote is not shown');
  assert.equal(core.plays.length, 1);
  assert.equal(core.plays[0].fromStart, undefined, 'From the start was not chosen');
  assert.ok(core.plays[0].key || core.plays[0].q, 'the item was not sent');
  // The page sent the title's details (a film's page has no Plex key): Core finds the key in Plex, never the page.
  assert.deepEqual([core.plays[0].key, core.plays[0].q?.kind, typeof core.plays[0].q?.tmdb], [undefined, 'movie', 'string']);
  // Two taps while it runs are one play.
  await aMoment();
  assert.equal(core.plays.length, 1);
});

drive('another title started is said as that, never as playing; it and Plex open with nothing playing offer the remote right there', async (own) => {
  const { core, answers } = pretendCore('other_item');
  const { page } = own(await open('/movies/7', answers));
  await appleButton(page).tap();
  assert.ok(await until(async () => (await said(page).innerText().catch(() => '')).trim() === lineFor(`${en.atv.play.other_item} ${en.atv.play.remote}`)));
  assert.equal(await page.locator('[data-atv-play-remote]').count(), 1);
  core.ends = 'plex_open_choose';
  await appleButton(page).tap();
  assert.ok(await until(async () => (await said(page).innerText().catch(() => '')).trim() === lineFor(`${en.atv.play.plex_open_choose} ${en.atv.play.remote}`)));
  await page.locator('[data-atv-play-remote]').tap();
  assert.ok(await until(() => page.locator(`[data-atv-remote="${DEN}"]`).isVisible()), 'the remote did not open');
  assert.ok(await until(() => mocks.calls.includes(`POST /api/appletvs/${DEN}/remote/open`)));
});

drive('a play Core refused says why in plain words: busy, ask the Apple TV first, not in Plex', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open('/movies/7', answers));
  for (const [fail, text] of [['busy', en.atv.play.busy], ['ask_first', en.atv.play.ask_first], ['not_in_plex', en.tvs.err.not_in_plex]]) {
    core.fail = fail;
    await appleButton(page).tap();
    assert.ok(await until(async () => (await said(page).innerText().catch(() => '')).trim() === lineFor(text)), fail);
  }
  assert.deepEqual(core.plays, []);
});

drive('a title page with no paired Apple TV has no Apple TV row in its sheet and asks for no power read', async (own) => {
  const { page } = own(await open('/movies/7'));
  await openSheet(page);
  await aMoment();
  assert.equal(await page.locator('[data-atv-play]').count(), 0);
  assert.ok(!mocks.calls.includes('POST /api/appletvs/power'));
});

drive("Play by Plex's Search: \"From the start\" in the sheet is sent with the play", async (own) => {
  const { core, answers } = pretendCore('playing');
  const { page } = own(await open('/movies/7', { ...answers, '/api/plex/positions': { known: true, movie: { offsetMs: 41 * 60e3 + 15e3, durationMs: 118 * 60e3 } } }));
  await openSheet(page);
  await page.getByRole('dialog').locator('[data-watch-from] button').nth(1).tap();
  await appleRow(page).tap();
  assert.ok(await until(() => core.plays.length === 1));
  assert.equal(core.plays[0].fromStart, true);
});

drive("each end of a play by Plex's Search says what happened and what to do, with the remote where it helps", async (own) => {
  const { core, answers } = pretendCore('other_item_stopped');
  const { page } = own(await open('/movies/7', answers));
  for (const [code, remote] of [['other_item_stopped', true], ['search_not_open', true], ['not_typed', true], ['search_none', true], ['show_open', true], ['box_playing', true], ['box_paused_same', true], ['not_stopped', true], ['plex_not_reopened', true], ['no_title', false]]) {
    core.ends = code;
    await appleButton(page).tap();
    const want = lineFor(remote ? `${en.atv.play[code]}` : en.atv.play[code]);
    assert.ok(await until(async () => (await said(page).innerText().catch(() => '')).trim().startsWith(want)), code);
    if (code === 'no_title') assert.equal(await page.locator('[data-atv-play-remote]').count(), 0, 'no remote offered when nothing was opened');
    await new Promise((r) => setTimeout(r, 200));
  }
});

drive('a box with another title on it offers one tap, "Stop it and play", and the tap sends the play again to stop it first; this title paused offers "Continue"', async (own) => {
  const { core, answers } = pretendCore('box_playing');
  const { page } = own(await open('/movies/7', answers));
  await appleButton(page).tap();
  const offer = page.locator('[data-atv-play-offer]');
  assert.ok(await until(() => offer.isVisible()), 'no offer');
  assert.equal(await offer.getAttribute('data-atv-play-offer'), 'stop');
  assert.match((await offer.innerText()).trim(), /^Stop it and play .+/);
  // "Play directly" is not named: it was never seen working on this box.
  assert.ok(!(await said(page).innerText()).includes('Play directly'));
  core.ends = 'playing';
  await offer.tap();
  assert.ok(await until(() => core.plays.length === 2));
  assert.equal(core.plays[1].takeOver, 'stop');
  assert.ok(await until(async () => /Playing/.test(await said(page).innerText().catch(() => ''))), 'the playing line');
  core.ends = 'box_paused_same';
  await appleButton(page).tap();
  assert.ok(await until(async () => (await offer.getAttribute('data-atv-play-offer').catch(() => null)) === 'continue'), 'no Continue');
  assert.equal((await offer.innerText()).trim(), en.atv.play.continue);
  core.ends = 'playing';
  await offer.tap();
  assert.ok(await until(() => core.plays.length === 4));
  assert.equal(core.plays[3].takeOver, 'continue');
});
