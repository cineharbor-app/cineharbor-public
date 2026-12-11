// Drives the built page (core/public) through "the hiccup" (docs/STATE-MACHINES.md, "A page's last good answer";
// Nov 18): Core answers at once with what it knew a moment ago, said by one small line ("Updating…"), and the page
// asks again by itself within seconds, so the fresh answer replaces it and the line goes, with no card moving.
// Every /api answer is mocked by the shots harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { MOVIES, busyQueue, movieDetail, movieList } from '../fixtures/library.mjs';
import { keptList, keptQueue, restartedHeaders, staleMarks } from '../states/kept.mjs';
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

const FILM = MOVIES[0];
const line = (page) => page.locator('main [data-stale]');

drive('Home from memory: the downloads at once with "Updating…"; the page asks again within seconds and the line goes, the cards where they were', async (own) => {
  // The first look is answered from memory, every later one fresh (as Core does once its refresh came).
  const { page, started } = own(await open('/', (now) => ({ '/api/activity': (req) => (req.count === 0 ? keptQueue(now) : busyQueue()) })));
  await onPage(page, 'home');
  await line(page).waitFor({ timeout: LONG });
  assert.equal(await line(page).innerText(), en.stale.updating);
  const card = page.locator('main').getByText(FILM.title, { exact: true }).first();
  await card.waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [aria-busy="true"]').count(), 0, 'grey cards stayed');
  const before = await card.boundingBox();
  // Home's ordinary look is every 5 seconds: the fresh answer must come before that, by the page's own early look.
  assert.ok(await until(async () => (await line(page).count()) === 0, 4_500), 'the line stayed: the page did not ask again early');
  assert.ok(Date.now() - started < 5_000 + 2_000, 'the fresh answer came only with the ordinary look');
  const after = await card.boundingBox();
  assert.equal(after?.y, before?.y, 'the card moved when the line went');
});

drive('the Movies list from memory says "Updating…"; once asking again failed it says the time it is from', async (own) => {
  const { page } = own(await open('/movies', (now) => ({ '/api/library/movie': (req) => keptList(now, movieList(), req.count > 0) })));
  await onPage(page, 'movies');
  await line(page).waitFor({ timeout: LONG });
  assert.equal(await line(page).innerText(), en.stale.updating);
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
  assert.ok(await until(async () => (await page.locator('main [data-stale="failed"]').count()) === 1, 5_000), 'the failed line did not come');
  assert.match(await line(page).innerText(), /^Could not update — showing what was known at \S+/);
});

drive("a film's page from memory offers no \"Search now\" until the fresh answer comes", async (own) => {
  const { page } = own(
    await open('/movies/7', (now) => ({
      '/api/movie/7': (req) => (req.count === 0 ? { ...movieDetail(now, 7), file: null, downloaded: false, status: 'wanted', queue: [], notKnown: ['downloads'], ...staleMarks(now) } : { ...movieDetail(now, 7), file: null, downloaded: false, status: 'wanted', queue: [] }),
    })),
  );
  await page.locator('[data-stale]').waitFor({ timeout: LONG });
  assert.equal(await page.getByRole('button', { name: en.detail.searchNow }).count(), 0, 'Search now offered on an answer from memory');
  assert.equal(await page.locator('[data-not-known="downloads"]').count(), 0, 'two lines about the same thing');
  assert.ok(await until(async () => (await page.locator('[data-stale]').count()) === 0, 5_000), 'the line stayed');
});

drive('right after CineHarbor restarted, the Movies list is drawn from before it with the time it was known, and the page asks again within seconds', async (own) => {
  const { page, started } = own(await open('/movies', (now) => ({ '/api/library/movie': (req) => (req.count === 0 ? reply(200, movieList(), restartedHeaders(now)) : movieList()) })));
  await onPage(page, 'movies');
  await line(page).waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-restarted]').count(), 1);
  assert.match(await line(page).innerText(), /^From before the restart \((\d|[A-Z][a-z]{2} \d).+\) — updating…$/);
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
  assert.ok(await until(async () => (await line(page).count()) === 0, 4_500), 'the line stayed: the page did not ask again early');
  assert.ok(Date.now() - started < 5_000 + 2_000);
});

drive('an answer from before the restart in a shape the page does not read is no answer: the page waits, asks again, and draws the fresh one', async (own) => {
  const errors = [];
  const { page, mocks } = own(await open('/movies', (now) => ({ '/api/library/movie': (req) => (req.count === 0 ? reply(200, movieList().map(({ status: _old, ...rest }) => rest), restartedHeaders(now)) : movieList()) })));
  page.on('pageerror', (e) => errors.push(String(e)));
  await onPage(page, 'movies');
  await page.locator('main').getByText(FILM.title, { exact: true }).first().waitFor({ timeout: LONG });
  assert.equal(await line(page).count(), 0, 'the old answer was drawn');
  assert.ok(mocks.calls.filter((c) => c === 'GET /api/library/movie').length >= 2, 'the page did not ask again');
  assert.deepEqual(errors, []);
});

drive('a page that fails while it is drawn never blanks the app: one quiet line, then the page is drawn again with a fresh answer', async (own) => {
  const { page } = own(
    await open('/movies/7', (now) => ({
      // The first answer has no list of downloads where the page reads one (unchecked: it is not from memory).
      '/api/movie/7': (req) => (req.count === 0 ? { ...movieDetail(now, 7), queue: null } : movieDetail(now, 7)),
    })),
  );
  await page.locator('main [data-page-error]').waitFor({ timeout: LONG });
  assert.equal(await page.locator('main [data-page-error]').innerText(), en.pageError);
  assert.ok(await page.locator('nav').count(), 'the app around the page is gone');
  assert.ok(await until(async () => (await page.locator('main [data-page-error]').count()) === 0 && (await page.locator('main h1').count()) > 0, 8_000), 'the page was not drawn again');
});
