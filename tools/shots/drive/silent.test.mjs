// Drives the built page (core/public) through "the download program is silent" (docs/STATE-MACHINES.md, "An engine
// that is silent"; Nov 15): Home, the Movies list, a title's page, the engines card and the mini player are drawn
// from what answered, with the one quiet line; a placeholder ends within 8 seconds in words; a look that hangs is
// not sent again and again; a press of the mini player with no answer in 6 seconds is given up on, and one Core
// could not hand over is said as dropped; nothing that starts a download is offered while the downloads are not known.
// Every /api answer is mocked by the shots harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, hang, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { MOVIES, movieDetail, movieList } from '../fixtures/library.mjs';
import { playing } from '../states/player.mjs';
import { filmNotKnown, listNotKnown, silentHealth, silentQueue } from '../states/silent.mjs';
import { onPage } from './moves.mjs';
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

/** How long a test waits for something it expects to happen: far more than a busy machine ever takes. */
const LONG = 20_000;
async function until(ok, ms = LONG) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** A new tab (English, a phone that takes touch) on `route`, with the calm install's answers and `overrides` on top. */
async function open(route, overrides) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  mocks = createMocks(layer(baseFixtures(ctx), typeof overrides === 'function' ? overrides(now) : overrides), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  const started = Date.now();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, mocks, started };
}

const words = (page, text) => page.getByText(text, { exact: true });
const sent = (what) => mocks.calls.filter((c) => c.startsWith(what));
const FILM = MOVIES[0];

drive('Home while the download program is silent: the cards from the queues, the one quiet line, no speeds, and the health card does not say "Everything works"', async (own) => {
  const { page } = own(await open('/', { '/api/activity': silentQueue(), '/api/health/summary': silentHealth() }));
  await onPage(page, 'home');
  await words(page, en.media.downloadsUnknown).waitFor({ timeout: LONG });
  // The downloads are on the screen as the queues gave them.
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [aria-busy="true"]').count(), 0, 'grey cards stayed');
  assert.equal(await page.getByText(en.health.allGood).count(), 0, 'the health card says everything works');
  await words(page, en.health.notKnown.any).waitFor({ timeout: LONG });
  // The calm Home has no such line.
  const calm = own(await open('/', {}));
  await onPage(calm.page, 'home');
  await pause(600);
  assert.equal(await words(calm.page, en.media.downloadsUnknown).count(), 0, 'the line shows on a calm Home');
});

drive("Home's list that gets no answer: grey cards at first, words within 8 seconds, and the look is not sent again while it is out", async (own) => {
  const { page, started } = own(await open('/', { '/api/activity': hang() }));
  await onPage(page, 'home');
  assert.ok(await until(async () => (await page.locator('main [aria-busy="true"]').count()) > 0, 3000), 'no grey cards at first');
  await page.locator('main [data-slow]').waitFor({ timeout: LONG });
  assert.ok(Date.now() - started < 12_000, `the words came after ${Date.now() - started} ms`);
  assert.equal(await page.locator('main [data-slow]').innerText(), en.common.slow);
  assert.equal(await page.locator('main [aria-busy="true"]').count(), 0, 'the grey cards stayed next to the words');
  // Twelve seconds in: with a look every 5 seconds there would be three requests out; there is one.
  await pause(Math.max(0, 12_000 - (Date.now() - started)));
  assert.equal(sent('GET /api/activity').length, 1, `the hanging look was sent again: ${sent('GET /api/activity').length} times`);
});

drive('the Movies list while the download program is silent: the whole list under the one quiet line; when it answers again the line goes by itself', async (own) => {
  let silent = true;
  const { page } = own(await open('/movies', { '/api/library/movie': () => (silent ? listNotKnown(movieList()) : movieList()) }));
  await onPage(page, 'movies');
  await page.locator('main [data-not-known="downloads"]').waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-not-known="downloads"]').innerText(), en.media.downloadsUnknown);
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-not-known="library"]').count(), 0, 'the list is said to be from before');
  // The list asks again every 30 seconds: the line is gone with the next answer.
  silent = false;
  assert.ok(await until(async () => (await page.locator('main [data-not-known]').count()) === 0, 45_000), 'the line stayed after the download program answered');
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
});

drive("the Movies list while the films' engine is silent too: the list as last seen, said in its own line", async (own) => {
  const { page } = own(await open('/movies', { '/api/library/movie': listNotKnown(movieList(), 'library,downloads') }));
  await onPage(page, 'movies');
  await page.locator('main [data-not-known="library"]').waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-not-known="library"]').innerText(), en.media.listFromBefore);
  await page.locator('main [data-not-known="downloads"]').waitFor({ timeout: LONG });
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
});

drive('the Movies list that gets no answer: grey posters at first, words within 8 seconds', async (own) => {
  const { page, started } = own(await open('/movies', { '/api/library/movie': hang() }));
  await onPage(page, 'movies');
  await page.locator('main [data-slow]').waitFor({ timeout: LONG });
  assert.ok(Date.now() - started < 12_000, `the words came after ${Date.now() - started} ms`);
  assert.equal(await page.locator('main [aria-busy="true"]').count(), 0, 'the grey posters stayed');
});

drive("a film's page while the download program is silent: the page as known, with the one quiet line", async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, (now) => ({ [`/api/movie/${FILM.id}`]: { ...movieDetail(now, FILM.id), notKnown: ['downloads'] } })));
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-not-known="downloads"]').innerText(), en.media.downloadsUnknown);
});

drive('a film with no file while its downloads are not known offers nothing that starts a download: no "Search now", no versions card; known again, both are back', async (own) => {
  let known = false;
  const { page } = own(await open(`/movies/${FILM.id}`, (now) => ({ [`/api/movie/${FILM.id}`]: () => (known ? { ...filmNotKnown(now, FILM.id), notKnown: undefined } : filmNotKnown(now, FILM.id)) })));
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  await page.locator('main [data-not-known="downloads"]').waitFor({ timeout: LONG });
  const searchNow = page.getByRole('button', { name: en.detail.searchNow, exact: true });
  const versions = page.getByRole('heading', { name: en.detail.versions, exact: true });
  assert.equal(await searchNow.count(), 0, '"Search now" is offered while it is not known whether the film is downloading');
  assert.equal(await versions.count(), 0, 'the versions card is offered');
  assert.equal(await words(page, en.detail.notDownloaded).count(), 0, 'the page says it is searching for a version');
  await words(page, en.offline.unknownNow).first().waitFor({ timeout: LONG });
  // The page asks again every 10 seconds: with the downloads known, the button and the card are back.
  known = true;
  await searchNow.waitFor({ timeout: 30_000 });
  await versions.waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-not-known]').count(), 0);
});

drive('a film\'s page that gets no answer: Back is there, and "Loading…" becomes words within 8 seconds', async (own) => {
  const { page, started } = own(await open(`/movies/${FILM.id}`, { [`/api/movie/${FILM.id}`]: hang() }));
  await words(page, en.common.loading).first().waitFor({ timeout: LONG });
  await page.locator('main [data-slow]').waitFor({ timeout: LONG });
  assert.ok(Date.now() - started < 12_000, `the words came after ${Date.now() - started} ms`);
  assert.equal(await page.locator('main [data-slow]').innerText(), en.common.slow);
});

drive("the engines card while the engines' host is silent: what was last seen under the line that says so; with nothing seen, words and never \"Loading…\"", async (own) => {
  const base = baseFixtures({ lang: 'en', width: 412, now: Date.now() })['/api/stack/status'];
  const { page } = own(await open('/settings', { '/api/stack/status': { ...base, hostSilent: true } }));
  await page.locator('[data-not-known="host"]').waitFor({ timeout: LONG });
  assert.equal(await page.locator('[data-not-known="host"]').innerText(), en.setup.engines.hostSilent);
  const nothing = own(await open('/settings', { '/api/stack/status': reply(503, { error: 'engines_unavailable' }) }));
  await words(nothing.page, en.setup.engines.hostSilent).waitFor({ timeout: LONG });
});

// ---- The mini player ----

const openButton = (page) => page.getByRole('button', { name: en.mini.open, exact: true });
const panelOpen = (page) => page.getByRole('button', { name: en.mini.back30, exact: true }).isVisible();
async function openPanel(page) {
  await openButton(page).click();
  assert.ok(await until(() => panelOpen(page)), 'the controls did not open');
}

drive('a press of the mini player that Core answers "not sent" is said as dropped', async (own) => {
  const { page } = own(await open('/', (now) => ({ '/api/tvs/now': [playing(now)], 'POST /api/tvs/control': reply(502, { error: 'not_sent', detail: 'not_sent' }) })));
  await onPage(page, 'home');
  await openPanel(page);
  await page.getByRole('button', { name: en.mini.back30, exact: true }).click();
  assert.ok(await until(async () => (await page.getByText(en.mini.err.not_sent, { exact: false }).count()) > 0, 5000), 'the dropped press was not said');
});

drive('a press of the mini player that gets no answer is given up on after 6 seconds and said as "no answer" (never as dropped: the page cannot know); nothing waits to be sent', async (own) => {
  const { page } = own(await open('/', (now) => ({ '/api/tvs/now': [playing(now)], 'POST /api/tvs/control': hang() })));
  await onPage(page, 'home');
  await openPanel(page);
  const pressed = Date.now();
  await page.getByRole('button', { name: en.mini.back30, exact: true }).click();
  const why = en.mini.err.noAnswer;
  assert.ok(await until(async () => (await page.getByText(why, { exact: false }).count()) > 0, 10_000), 'the press given up on was not said');
  assert.ok(Date.now() - pressed >= 5500 && Date.now() - pressed < 10_000, `said after ${Date.now() - pressed} ms`);
  assert.equal(await page.getByText(en.mini.err.not_sent, { exact: false }).count(), 0, 'the page said "dropped" on its own guess');
  assert.equal(sent('POST /api/tvs/control').length, 1, 'the press was sent more than once');
  await pause(1500);
  assert.equal(sent('POST /api/tvs/control').length, 1, 'the press given up on was sent again later');
});

drive('a jump from a panel that has not heard from home for 15 seconds is refused and not sent; pause is still sent', async (own) => {
  let looks = 0;
  const { page } = own(
    await open('/', (now) => ({
      // The first looks answer; then home takes the looks and never answers.
      '/api/tvs/now': () => (looks++ < 2 ? [playing(now)] : hang()),
      'POST /api/tvs/control': { ok: true },
    })),
  );
  await onPage(page, 'home');
  await openPanel(page);
  assert.ok(await until(() => looks >= 3), 'the looks did not go on');
  // More than 15 seconds since the last answer.
  await pause(17_000);
  assert.ok(await panelOpen(page), 'the controls closed meanwhile');
  await page.getByRole('button', { name: en.mini.back30, exact: true }).click();
  assert.ok(await until(async () => (await page.getByText(en.mini.err.stale_position, { exact: false }).count()) > 0, 5000), 'the refused jump was not said');
  assert.equal(sent('POST /api/tvs/control').length, 0, 'the jump was sent');
  // (The panel's own Pause: the bar's is under the open panel.)
  await page.getByRole('button', { name: en.mini.pause, exact: true }).last().click();
  assert.ok(await until(() => sent('POST /api/tvs/control').length === 1, 5000), 'pause was not sent');
});
