// Drives the built page (core/public) through the bar at the bottom of a phone, its "More" sheet and the Back helper
// (web/src/components/BottomBar.tsx, Sheet.tsx, Layout.tsx, web/src/overlayback.ts), with every /api answer mocked by
// the shots harness, in Playwright. Their plain rules are tested in core/test (bottombar, sheet, overlayback); these
// guard the wiring, which only a browser shows: which item is marked, what a row does, where Back goes, when the bar
// hides (docs/STATE-MACHINES.md 12.3, 14.16, 14.17). English at 412 x 915 unless a test says otherwise.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
// The browser's own history is read through Chromium's DevTools protocol (Page.getNavigationHistory): what Back and
// Forward will walk, with the entry the browser stands on.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, watching } from '../fixtures/base.mjs';
import { playing } from '../states/player.mjs';
import { PAGES, bar, moreSheet, onPage, toPage, toSettings } from './moves.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';
import he from '../../../web/src/i18n/he.ts';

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
/** The helper's limit for a step of its own whose popstate never comes (overlayback.ts BACK_LIMIT_MS). */
const BACK_LIMIT = 2_000;
/** Waits (up to `ms`) until `ok()` holds (it may be async); says whether it did. */
async function until(ok, ms = LONG) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}
/** Waits a little to be sure something does NOT happen. */
const aMoment = () => new Promise((r) => setTimeout(r, 600));

/** Runs a driving test and always closes its page. */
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

/** A new tab of its own (English unless `lang` says otherwise, a phone that takes touch) on `route`, with the calm install's answers and `extra`. */
async function open(route, { width = 412, height = 915, extra = {}, init = null, lang = 'en' } = {}) {
  const now = Date.now();
  const ctx = { lang, width, now };
  mocks = createMocks(layer(baseFixtures(ctx), typeof extra === 'function' ? extra(now) : extra), ctx);
  const context = await browser.newContext({ viewport: { width, height }, locale: lang, hasTouch: true });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, mocks };
}

const cdps = new WeakMap();
/** The browser's history: the path of each entry ('blank' for the tab's first), where it stands, and the entry's state. */
async function hist(page) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const { currentIndex, entries } = await cdps.get(page).send('Page.getNavigationHistory');
  const paths = entries.map((e) => (e.url.startsWith('http') ? new URL(e.url).pathname : 'blank'));
  return { at: currentIndex, paths, here: paths[currentIndex], state: await page.evaluate(() => history.state) };
}
const show = (h) => `[${h.paths.map((p, i) => (i === h.at ? `${p}*` : p)).join(' ')}]`;
/** The phone's Back (and Forward): the browser's own, as a swipe or the system button gives it. */
const back = (page) => page.goBack({ waitUntil: 'commit', timeout: 5_000 }).catch(() => null);
const forward = (page) => page.goForward({ waitUntil: 'commit', timeout: 5_000 }).catch(() => null);
/** Waits until the browser stands on entry `at` of path `path`; fails with the history found. */
async function standsAt(page, at, path, ms = LONG, what = '') {
  let h = null;
  const ok = await until(async () => ((h = await hist(page)), h.at === at && h.here === path && new URL(page.url()).pathname === path), ms);
  assert.ok(ok, `${what ? `${what}: ` : ''}expected the browser on entry ${at} (${path}), found ${show(h)}`);
  return h;
}

const moreButton = (page) => bar(page).getByRole('button', { name: en.nav.more, exact: true });
const marked = (page) => bar(page).locator('[aria-current="page"]').allInnerTexts();
const sheetRows = (page) => moreSheet(page).getByRole('button');
const focusOnMore = (page) => moreButton(page).evaluate((b) => b === document.activeElement);
/** Taps (again, as the owner does) until the sheet is gone: it takes no tap in its first 400 ms. */
async function tapUntilGone(page, tap) {
  const ok = await until(async () => {
    if (!(await moreSheet(page).count())) return true;
    await tap().catch(() => {});
    return until(async () => !(await moreSheet(page).count()), 500);
  });
  assert.ok(ok, 'the sheet never took the tap');
}
const anOverlay = async (page) => (await page.getByRole('dialog').count()) + (await page.getByRole('alertdialog').count());
/** The mini player's panel is open: its controls are on the screen. */
const panelOpen = (page) => page.getByRole('button', { name: en.mini.back30, exact: true }).isVisible();

// --- 1. The bar marks where the owner is ---------------------------------------------------------------------------

drive('the bar marks the page the owner is on: its own item on its four pages, the list on a film\'s or a show\'s page, "More" on the pages under it; at 1280 px the side menu does, and no bar is on the screen', async (own) => {
  const { page } = own(await open('/'));
  await onPage(page, 'home');
  assert.deepEqual(await marked(page), [en.nav.home]);
  for (const key of ['movies', 'tv', 'watched']) {
    await toPage(page, key);
    assert.deepEqual(await marked(page), [PAGES[key].name], `on ${PAGES[key].path}`);
  }
  for (const [key, title, path] of [['movies', 'The Salt Road', '/movies/7'], ['tv', 'The Lighthouse Keepers', '/tv/42']]) {
    await toPage(page, key);
    await page.locator('main').getByRole('link', { name: title }).first().click();
    await page.getByRole('heading', { level: 1, name: title, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, path);
    assert.deepEqual(await marked(page), [PAGES[key].name], `on ${path}: its list`);
  }
  for (const key of ['skipped', 'organize', 'settings']) {
    await toPage(page, key);
    assert.deepEqual(await marked(page), [en.nav.more], `on ${PAGES[key].path}: "More"`);
  }
  const wide = own(await open('/settings', { width: 1280, height: 900 })).page;
  await onPage(wide, 'settings');
  assert.equal(await bar(wide).isVisible(), false, 'no bar at 1280 px');
  const side = (name) => wide.locator('aside').getByRole('link', { name, exact: true });
  assert.equal(await side(en.nav.settings).getAttribute('aria-current'), 'page', 'the side menu marks Settings');
  await toPage(wide, 'movies');
  assert.equal(await side(en.nav.movies).getAttribute('aria-current'), 'page', 'the side menu marks Movies');
  assert.equal(await bar(wide).isVisible(), false);
});

drive('the bar\'s fourth item is Recently watched: a tap opens it and marks it; "More" then Not downloaded opens that page and marks "More"; Back from each returns to the page before', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  const items = (await bar(page).getByRole('listitem').allInnerTexts()).map((s) => s.trim());
  assert.deepEqual(items, [en.nav.home, en.nav.movies, en.nav.tv, en.nav.watched, en.nav.more], 'the five items, in order');
  const start = await hist(page);
  // The fourth item, as the owner taps it (no move helper: the item itself).
  await bar(page).getByRole('listitem').nth(3).getByRole('link').click();
  await onPage(page, 'watched');
  assert.deepEqual(await marked(page), [en.nav.watched], 'Recently watched marked in the bar');
  await standsAt(page, start.at + 1, '/watched', LONG, 'the fourth item');
  await back(page);
  await standsAt(page, start.at, '/movies', LONG, 'Back from Recently watched');
  await onPage(page, 'movies');
  // "More", then its first row: Not downloaded.
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  const first = sheetRows(page).first();
  assert.equal((await first.innerText()).trim(), en.nav.skipped, 'the sheet\'s first row is Not downloaded');
  await tapUntilGone(page, () => first.click({ timeout: 2_000 }));
  await onPage(page, 'skipped');
  assert.deepEqual(await marked(page), [en.nav.more], 'Not downloaded marks "More"');
  await standsAt(page, start.at + 1, '/skipped', LONG, 'the row took the sheet\'s place');
  await back(page);
  await standsAt(page, start.at, '/movies', LONG, 'Back from Not downloaded');
  await onPage(page, 'movies');
  assert.equal(await anOverlay(page), 0, 'no sheet after Back');
});

// --- 2. "More": its rows, and the row of the page one is on ----------------------------------------------------------

drive('"More" opens the sheet with its rows; the row of the page one is on is marked, and a tap on it only closes the sheet: the same page, no second entry of it, and the next Back goes to the page before', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  await toSettings(page);
  const before = await hist(page);
  assert.equal(before.here, '/settings');
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  assert.deepEqual((await sheetRows(page).allInnerTexts()).map((s) => s.trim()), [en.nav.skipped, en.nav.organize, en.nav.flight, en.nav.settings, en.common.language]);
  const marks = await sheetRows(page).evaluateAll((rows) => rows.map((r) => r.getAttribute('aria-current')));
  assert.deepEqual(marks, [null, null, null, 'page', null], 'only the row of Settings is marked');
  await tapUntilGone(page, () => moreSheet(page).getByRole('button', { name: en.nav.settings, exact: true }).click({ timeout: 2_000 }));
  const after = await standsAt(page, before.at, '/settings', LONG, 'the row of the page one is on');
  assert.deepEqual(after.paths.slice(0, after.at + 1), before.paths.slice(0, before.at + 1), 'no second entry of Settings');
  await page.getByRole('heading', { level: 1, name: en.nav.settings, exact: true }).waitFor();
  await back(page);
  await standsAt(page, before.at - 1, '/movies', LONG, 'the next Back');
  await onPage(page, 'movies');
});

// --- 3. Closing the sheet ------------------------------------------------------------------------------------------

drive('the sheet closes by the phone\'s Back, by a tap on the dark part and by Escape: each leaves the owner on his page, on the same entry, with the focus back on "More"', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  await toPage(page, 'tv');
  for (const how of ['Back', 'a tap on the dark part', 'Escape']) {
    const before = await hist(page);
    await moreButton(page).click();
    await moreSheet(page).waitFor();
    // The focus is on the sheet itself, never on a row (a held Enter would press it).
    const onSheet = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]') && document.activeElement.tagName !== 'BUTTON');
    assert.ok(await until(onSheet, 5_000), `${how}: the focus on the sheet, not on a row`);
    if (how === 'Back') await back(page);
    else if (how === 'Escape') await page.keyboard.press('Escape');
    // Above the sheet's own part, which sits at the bottom of a phone.
    else await tapUntilGone(page, () => page.touchscreen.tap(200, 60));
    assert.ok(await until(async () => !(await moreSheet(page).count())), `${how}: the sheet closed`);
    await standsAt(page, before.at, '/tv', LONG, how);
    await onPage(page, 'tv');
    assert.equal(await focusOnMore(page), true, `${how}: the focus back on "More"`);
  }
});

// At 412 px the second tap lands on a row of the sheet at the bottom; with the phone turned (740 x 360) the sheet is a
// box in the middle and the second tap lands on the dimmed part: each half of the guard (14.16 I2) has its size.
for (const [width, height] of [[412, 915], [740, 360]]) {
  drive(`a quick double tap on "More" opens the sheet and presses no row${width > 412 ? ', nor the dimmed part (the phone turned, 740 x 360)' : ''}`, async (own) => {
    // The guard is 400 ms from the sheet's first drawing, which comes after the first tap: two taps less than 400 ms
    // apart are always inside it. On a busy machine the two taps can come further apart; then that try proves
    // nothing (the second tap may rightly press a row), and the taps are made again on a page of their own.
    let page = null;
    let calls = null;
    let gap = null;
    for (let tries = 0; tries < 5 && gap === null; tries++) {
      const h = own(await open('/', { width, height }));
      ({ page } = h);
      calls = h.mocks.calls;
      await onPage(page, 'home');
      await page.evaluate(() => {
        window.__taps = [];
        addEventListener('click', () => window.__taps.push(performance.now()), true);
      });
      const box = await moreButton(page).boundingBox();
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      await page.touchscreen.tap(x, y);
      await page.touchscreen.tap(x, y);
      // The sheet open, or a row pressed (the language switched, or another page).
      await until(async () => (await page.getByRole('dialog').count()) > 0 || (await page.evaluate(() => document.documentElement.lang)) !== 'en' || new URL(page.url()).pathname !== '/');
      const taps = await page.evaluate(() => window.__taps);
      if (taps.length >= 2 && taps[1] - taps[0] < 400) gap = taps[1] - taps[0];
    }
    assert.ok(gap !== null, 'two taps less than 400 ms apart could not be made on this machine');
    await aMoment();
    assert.equal(await moreSheet(page).count(), 1, 'the sheet is open');
    assert.equal(new URL(page.url()).pathname, '/', 'no row left for another page');
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en', 'the language row was not pressed');
    assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), [], 'nothing was sent home');
  });
}

// --- 4. A row leaves for its page ----------------------------------------------------------------------------------

for (const key of ['skipped', 'organize', 'settings']) {
  drive(`a row of the sheet leaves for its page in the place of the sheet's entry, and Back returns to the page he was on: not to an open sheet, not to the same page twice (${PAGES[key].name})`, async (own) => {
    const { page } = own(await open('/movies'));
    await onPage(page, 'movies');
    const before = await hist(page);
    await toPage(page, key);
    const there = await hist(page);
    assert.deepEqual(there.paths, [...before.paths.slice(0, before.at + 1), PAGES[key].path], `the page took the sheet's place: ${show(there)}`);
    assert.equal(there.at, before.at + 1);
    await aMoment();
    await standsAt(page, before.at + 1, PAGES[key].path, LONG, 'still there');
    await back(page);
    await standsAt(page, before.at, '/movies', LONG, 'Back');
    await aMoment();
    await standsAt(page, before.at, '/movies', LONG, 'Back stays');
    await onPage(page, 'movies');
    assert.equal(await anOverlay(page), 0, 'no sheet after Back');
  });
}

// --- 5. The keyboard rule, as wired ---------------------------------------------------------------------------------

drive('the bar hides only while the owner types: with the focus in the search box and the screen 150 px shorter; a button with the focus brings it back, the field hides it again; taller shows it; turned (740 x 360) it shows, a keyboard there hides it, and the page shown again starts the measure anew', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  const box = page.getByPlaceholder(en.media.searchMovies);
  const button = page.locator('main').getByRole('button').first();
  await button.waitFor();
  const barIs = async (shown, what) => {
    assert.ok(await until(async () => (await bar(page).isVisible()) === shown, 5_000), `${what}: the bar ${shown ? 'shown' : 'hidden'}`);
    await aMoment();
    assert.equal(await bar(page).isVisible(), shown, `${what}: the bar stays ${shown ? 'shown' : 'hidden'}`);
  };
  await box.click();
  await barIs(true, 'the focus in the field, the screen as tall as before');
  await page.setViewportSize({ width: 412, height: 765 });
  await barIs(false, 'the field and 150 px shorter (the keyboard)');
  await button.focus();
  await barIs(true, 'a button with the focus, still short');
  await box.focus();
  await barIs(false, 'back into the field, still short');
  await page.setViewportSize({ width: 412, height: 915 });
  await barIs(true, 'taller again, the focus still in the field');
  assert.equal(await box.evaluate((b) => b === document.activeElement), true);
  await page.setViewportSize({ width: 740, height: 360 });
  await barIs(true, 'the phone turned (740 x 360), the focus in the field');
  await page.setViewportSize({ width: 740, height: 180 });
  await barIs(false, 'a keyboard while turned (740 x 180)');
  // The page shown again (a split screen chosen from the list of apps): the event the browser sends then, dispatched
  // by the test, since a browser without a screen is never hidden.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await barIs(true, 'the page shown again: the measure starts anew');
});

// --- 5b. A sideways swipe on the bar or on the mini player ------------------------------------------------------------

/**
 * A fast sideways swipe toward "back" (right in English, left in Hebrew) from (x, y), with real touches through the
 * browser's own input (Chromium's DevTools protocol): 140 px in seven steps, then lifted.
 */
async function swipeBack(page, x, y) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const cdp = cdps.get(page);
  const way = (await page.evaluate(() => document.documentElement.dir)) === 'rtl' ? -1 : 1;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 7; i++) {
    await new Promise((r) => setTimeout(r, 20));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + way * 20 * i, y }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** The middle of what `locator` finds. */
const middle = async (locator) => {
  const b = await locator.boundingBox();
  return [b.x + b.width / 2, b.y + b.height / 2];
};

for (const lang of ['en', 'he']) {
  const words = lang === 'he' ? he : en;
  drive(`a sideways swipe toward "back" that starts on an item of the bar, on the mini player's strip or around its open panel stays on the title's page and presses nothing; the same swipe on the page's own text goes back (${lang === 'he' ? 'Hebrew' : 'English'})`, async (own) => {
    const { page } = own(await open('/movies', { lang, ...withPlaying }));
    assert.ok(await until(async () => (await page.evaluate(() => document.documentElement.dir)) === (lang === 'he' ? 'rtl' : 'ltr')), 'the page in its language');
    await page.locator('main a[href="/movies/7"]').first().click();
    const heading = page.locator('main h1').first();
    await heading.waitFor();
    assert.equal(new URL(page.url()).pathname, '/movies/7');
    const stays = async (what) => {
      await aMoment();
      assert.equal(new URL(page.url()).pathname, '/movies/7', `${what}: still on the title's page`);
    };
    // On the bar's item of TV Shows: no Back, and the item is not pressed.
    await swipeBack(page, ...(await middle(bar(page).locator('a[href="/tv"]'))));
    await stays('a swipe on the bar\'s item');
    // On the mini player's strip, on the title it shows.
    const strip = page.locator('[data-mini-player]');
    await strip.waitFor();
    await swipeBack(page, ...(await middle(strip.getByText(playing(Date.now()).title, { exact: true }))));
    await stays('a swipe on the mini player\'s strip');
    // On the dimmed part around its open panel: the panel stays open (a Back would close it) and the page stays.
    // Open while its own Close is on the screen (the words of its 30-second buttons carry marks around the number in
    // Hebrew).
    const panelClose = page.getByRole('button', { name: words.mini.close, exact: true }).first();
    await page.getByRole('button', { name: words.mini.open, exact: true }).click();
    assert.ok(await until(() => panelClose.isVisible()), 'the panel open');
    await swipeBack(page, 206, 40);
    await stays('a swipe on the dimmed part around the panel');
    assert.equal(await panelClose.isVisible(), true, 'a swipe on the dimmed part around the panel: the panel stays open');
    await panelClose.click();
    assert.ok(await until(async () => !(await panelClose.isVisible())), 'the panel closed');
    // The control: the same swipe on the page's own heading goes back to the list.
    await swipeBack(page, ...(await middle(heading)));
    assert.ok(await until(() => new URL(page.url()).pathname === '/movies'), `a swipe on the page's own text goes back: found ${new URL(page.url()).pathname}`);
  });
}

// --- 6. Remove from library ----------------------------------------------------------------------------------------

/** Home's answer to POST /api/library/remove, given at once (in the same task as the request, before any popstate). */
function removeAnsweredAtOnce() {
  const real = window.fetch;
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.endsWith('/api/library/remove') && init?.method === 'POST') {
      window.__removes = (window.__removes ?? 0) + 1;
      // A plain answer, not a Response: reading its body takes no task of its own, so the page has it in the same
      // task as the request.
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    }
    return real(input, init);
  };
}

for (const files of ['unsorted', 'delete']) {
  drive(`Remove from library (${files === 'delete' ? 'files deleted, after the question' : 'files to Organize'}) lands on the list and stays there; Back returns to the title's page`, async (own) => {
    const { page } = own(await open('/movies', { init: removeAnsweredAtOnce }));
    await onPage(page, 'movies');
    await page.locator('main').getByRole('link', { name: 'The Salt Road' }).first().click();
    await page.getByRole('heading', { level: 1, name: 'The Salt Road', exact: true }).waitFor();
    const before = await hist(page);
    assert.equal(before.here, '/movies/7');
    await page.getByRole('button', { name: en.remove.button }).click();
    if (files === 'delete') await page.getByRole('radio', { name: en.remove.delete }).check();
    await page.getByRole('button', { name: en.remove.do, exact: true }).click();
    if (files === 'delete') await page.getByRole('alertdialog').getByRole('button', { name: en.common.ok, exact: true }).click();
    await onPage(page, 'movies');
    assert.equal(await page.evaluate(() => window.__removes), 1);
    // Past the helper's limit for a back of its own: nothing undoes the move.
    await new Promise((r) => setTimeout(r, BACK_LIMIT + 500));
    const there = await standsAt(page, before.at + 1, '/movies', LONG, 'on the list, and it stays');
    assert.deepEqual(there.paths.slice(0, there.at), before.paths.slice(0, before.at + 1));
    await back(page);
    await standsAt(page, before.at, '/movies/7', LONG, 'Back');
    await page.getByRole('heading', { level: 1, name: 'The Salt Road', exact: true }).waitFor();
  });
}

// --- 7. The helper's order across a reload -------------------------------------------------------------------------

drive('a page that took the sheet\'s place keeps its order across a reload: More, Back, then Forward onto the sheet\'s dead entry is back on the page within the helper\'s limit, with no bounce, and Back goes to the page before', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  await toSettings(page);
  const settings = await hist(page);
  assert.equal(typeof settings.state?.overlayPlace, 'number', 'the page that took the sheet\'s place has a place of its own');
  await page.reload({ waitUntil: 'load' });
  await onPage(page, 'settings');
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  const sheet = await hist(page);
  assert.ok(sheet.state.overlayPlace > settings.state.overlayPlace, 'the sheet opened after the reload stands above the page');
  await back(page);
  await standsAt(page, settings.at, '/settings', LONG, 'Back closes the sheet');
  assert.equal(await moreSheet(page).count(), 0);
  await forward(page);
  // Forward goes onto the dead entry (nothing beyond it to go on to): the helper steps back over it after its limit.
  const seen = new Set();
  const ok = await until(async () => {
    const h = await hist(page);
    seen.add(h.here);
    return h.at === settings.at;
  }, BACK_LIMIT + 3_000);
  assert.ok(ok, `back on Settings within the helper's limit: ${show(await hist(page))}`);
  assert.deepEqual([...seen], ['/settings'], 'never anywhere but Settings (no bounce)');
  await aMoment();
  await standsAt(page, settings.at, '/settings', LONG, 'and it stays');
  assert.equal(await anOverlay(page), 0, 'no sheet opened by itself');
  await back(page);
  await standsAt(page, settings.at - 1, '/movies', LONG, 'Back goes to the page before');
  await onPage(page, 'movies');
});

// --- 8. What the released page (0.9.235) left in the history --------------------------------------------------------
// The released page has no helper. Its mini player's panel pushed the page's state with `miniPlayer: true` added
// (git show f2b221e:web/src/components/MiniPlayer.tsx), with no `overlayKey`. An update reloads the page while such an
// entry may be in the history: made here by hand as that page made it, then the new page loaded on it.

/**
 * Writes the history the released page left, after the page on the screen: each of `entries` is [path, false], a
 * page's entry, or [path, true], the panel's entry over the page then on the screen (that page's path, as written).
 */
async function releasedHistory(page, entries) {
  await page.evaluate((entries) => {
    let idx = history.state?.idx ?? 0;
    for (const [path, mini] of entries) {
      if (mini) history.pushState({ ...(history.state ?? {}), miniPlayer: true }, '');
      else history.pushState({ usr: null, key: Math.random().toString(36).slice(2, 10), idx: ++idx }, '', path);
    }
  }, entries);
}
/** Nothing open by itself: no sheet, no question, no panel. */
async function nothingOpen(page, what) {
  assert.equal(await anOverlay(page), 0, `${what}: no sheet or question`);
  assert.equal(await panelOpen(page), false, `${what}: the panel not open`);
}
const withPlaying = { extra: (now) => ({ '/api/tvs/now': [playing(now)] }) };

drive('the released page\'s panel entry, the page reloaded standing on it: one Back stays on the page, the next leaves it; the panel and a sheet open and close; nothing opens by itself, nothing bounces', async (own) => {
  const { page } = own(await open('/movies', withPlaying));
  await onPage(page, 'movies');
  await releasedHistory(page, [['/', false], ['/', true]]);
  await page.reload({ waitUntil: 'load' });
  await onPage(page, 'home');
  await page.getByRole('button', { name: en.mini.open, exact: true }).waitFor();
  const start = await hist(page);
  assert.equal(start.state?.miniPlayer, true, 'standing on the released entry');
  await aMoment();
  await nothingOpen(page, 'after the load');
  await standsAt(page, start.at, '/', LONG, 'the load does not move');
  // The panel opened and closed on it.
  await page.getByRole('button', { name: en.mini.open, exact: true }).click();
  await until(() => panelOpen(page));
  await page.getByRole('button', { name: en.mini.close, exact: true }).first().click();
  await standsAt(page, start.at, '/', LONG, 'the panel closed');
  await until(async () => !(await panelOpen(page)));
  // A sheet opened and closed by Back.
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  await back(page);
  await standsAt(page, start.at, '/', LONG, 'the sheet closed by Back');
  await nothingOpen(page, 'after the sheet');
  // Back: the released entry is the page's own entry to the helper, so this Back stays on Home (once).
  await back(page);
  await standsAt(page, start.at - 1, '/', LONG, 'the first Back');
  await aMoment();
  await standsAt(page, start.at - 1, '/', LONG, 'no bounce');
  await nothingOpen(page, 'after the first Back');
  await back(page);
  await standsAt(page, start.at - 2, '/movies', LONG, 'the next Back leaves Home');
  await onPage(page, 'movies');
  await forward(page);
  await standsAt(page, start.at - 1, '/', LONG, 'Forward');
  await forward(page);
  await standsAt(page, start.at, '/', LONG, 'Forward onto the released entry');
  await aMoment();
  await standsAt(page, start.at, '/', LONG, 'stays on it (no bounce)');
  await nothingOpen(page, 'after Forward onto it');
});

drive('the released page\'s panel entry one below the page reloaded: Back reaches its page and the next Back stays there once; Forward comes back; nothing opens by itself, nothing bounces', async (own) => {
  const { page } = own(await open('/movies', withPlaying));
  await onPage(page, 'movies');
  await releasedHistory(page, [['/movies', true], ['/', false]]);
  await page.reload({ waitUntil: 'load' });
  await onPage(page, 'home');
  const start = await hist(page);
  assert.equal(start.paths[start.at - 1], '/movies');
  await back(page);
  await standsAt(page, start.at - 1, '/movies', LONG, 'Back onto the released entry');
  await aMoment();
  await standsAt(page, start.at - 1, '/movies', LONG, 'no bounce');
  await onPage(page, 'movies');
  await nothingOpen(page, 'on the released entry');
  await back(page);
  await standsAt(page, start.at - 2, '/movies', LONG, 'the next Back: the same page, once');
  await aMoment();
  await nothingOpen(page, 'under the released entry');
  await forward(page);
  await standsAt(page, start.at - 1, '/movies', LONG, 'Forward onto the released entry');
  await forward(page);
  await standsAt(page, start.at, '/', LONG, 'Forward to Home');
  await onPage(page, 'home');
  await nothingOpen(page, 'back on Home');
  // On Home again: the panel and a sheet open and close; Back then reaches the released entry as before.
  await page.getByRole('button', { name: en.mini.open, exact: true }).click();
  await until(() => panelOpen(page));
  await back(page);
  await standsAt(page, start.at, '/', LONG, 'Back closes the panel');
  await until(async () => !(await panelOpen(page)));
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  await page.keyboard.press('Escape');
  await standsAt(page, start.at, '/', LONG, 'Escape closes the sheet');
  await nothingOpen(page, 'after the panel and the sheet');
  await back(page);
  await standsAt(page, start.at - 1, '/movies', LONG, 'Back onto the released entry again');
  await aMoment();
  await nothingOpen(page, 'on the released entry again');
});

drive('the released page\'s panel entry one above the page reloaded: Forward onto it stays on the page, Back returns; the panel opened there closes; nothing opens by itself, nothing bounces', async (own) => {
  const { page } = own(await open('/movies', withPlaying));
  await onPage(page, 'movies');
  await releasedHistory(page, [['/', false], ['/', true]]);
  await page.evaluate(() => history.back());
  await until(async () => (await hist(page)).state?.miniPlayer === undefined);
  await page.reload({ waitUntil: 'load' });
  await onPage(page, 'home');
  const start = await hist(page);
  assert.equal(start.paths.length, start.at + 2, 'the released entry above');
  await forward(page);
  await standsAt(page, start.at + 1, '/', LONG, 'Forward onto the released entry');
  await aMoment();
  await standsAt(page, start.at + 1, '/', LONG, 'no bounce');
  await nothingOpen(page, 'on the released entry');
  await page.getByRole('button', { name: en.mini.open, exact: true }).click();
  await until(() => panelOpen(page));
  await back(page);
  await standsAt(page, start.at + 1, '/', LONG, 'Back closes the panel');
  await until(async () => !(await panelOpen(page)));
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  await tapUntilGone(page, () => page.touchscreen.tap(200, 60));
  await standsAt(page, start.at + 1, '/', LONG, 'a tap on the dark part closes the sheet');
  await nothingOpen(page, 'after the sheet');
  await back(page);
  await standsAt(page, start.at, '/', LONG, 'Back: the same page, once');
  await aMoment();
  await nothingOpen(page, 'under the released entry');
  await back(page);
  await standsAt(page, start.at - 1, '/movies', LONG, 'Back leaves Home');
  await onPage(page, 'movies');
  await nothingOpen(page, 'on Movies');
});

// --- 9. A page reached by a move of the page starts at its top --------------------------------------------------------
// The page scrolls inside `body` (window.scrollY stays 0): read it there, and where the page's own heading is.

/** How far the page is scrolled: `body`, and the window too, so that a window that scrolls one day is seen. */
const scrolled = (page) => page.evaluate(() => Math.max(document.body.scrollTop, window.scrollY, document.documentElement.scrollTop));
/** Scrolls the page to `y` (as far as it goes). */
const scrollTo = (page, y) => page.evaluate((y) => (document.body.scrollTop = y), y);
/** Every page made tall (the style stays across moves inside the page), so that no short page hides a kept scroll. */
const allTall = (page) => page.addStyleTag({ content: 'main{min-height:6000px !important}' });
/** Taps a link of the page by code (a tap through Playwright would first scroll it into sight). */
const tapLink = (page, selector) => page.evaluate((s) => document.querySelector(s).click(), selector);
/** The page is shown from its top: nothing scrolled, and its own heading wholly in sight. */
async function atItsTop(page, heading, what) {
  await aMoment();
  const y = await scrolled(page);
  const box = await page.locator('main h1').first().evaluate((h) => {
    const r = h.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, text: (h.textContent ?? '').trim(), height: innerHeight };
  });
  assert.equal(box.text, heading, `${what}: the page's heading`);
  assert.ok(y === 0 && box.top >= 0 && box.bottom <= box.height, `${what}: shown from its top (scrolled ${y} px, its heading at ${Math.round(box.top)} px)`);
}

drive('a page reached through the bar starts at its top: "Movies" from Settings scrolled far down, and "More" then "Settings" from the list scrolled to its end', async (own) => {
  const { page } = own(await open('/settings'));
  await onPage(page, 'settings');
  await scrollTo(page, 3000);
  assert.ok((await scrolled(page)) > 2000, 'Settings scrolled far down');
  await toPage(page, 'movies');
  await atItsTop(page, en.nav.movies, 'the bar\'s Movies');
  await scrollTo(page, 100_000);
  assert.ok((await scrolled(page)) > 0, 'the list scrolled to its end');
  // A row of the sheet leaves by a replace: this fails when only a push is counted.
  await toPage(page, 'settings');
  await atItsTop(page, en.nav.settings, '"More", then "Settings"');
});

drive('with every page tall, "TV Shows" from a scrolled Movies list starts at its top, and so does the page of a title reached by its card', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  await allTall(page);
  await scrollTo(page, 3000);
  assert.equal(await scrolled(page), 3000);
  await toPage(page, 'tv');
  await atItsTop(page, en.nav.tv, 'the bar\'s TV Shows');
  await scrollTo(page, 3000);
  await tapLink(page, 'main a[href="/tv/42"]');
  await page.getByRole('heading', { level: 1, name: 'The Lighthouse Keepers', exact: true }).waitFor();
  await atItsTop(page, 'The Lighthouse Keepers', 'a title\'s card');
});

drive('Back is left alone: with every page tall, Back from a title\'s page scrolled to 2000 px shows the list with that same scroll, not put back to its top', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  await allTall(page);
  await tapLink(page, 'main a[href="/movies/7"]');
  await page.getByRole('heading', { level: 1, name: 'The Salt Road', exact: true }).waitFor();
  await scrollTo(page, 2000);
  assert.equal(await scrolled(page), 2000);
  await back(page);
  await onPage(page, 'movies');
  await aMoment();
  // Not the list's own place (it was at its top when the card was tapped): the scroll of the page he left.
  assert.equal(await scrolled(page), 2000, 'Back kept the scroll: the rule did not touch it');
});

drive('a link from another page to a place inside Settings (Home\'s viewing line) ends at that card, not at the top', async (own) => {
  const { page } = own(await open('/', { extra: (now) => ({ '/api/viewing': watching(now) }) }));
  await onPage(page, 'home');
  await page.locator('main a[href="/settings#viewing"]').waitFor();
  await tapLink(page, 'main a[href="/settings#viewing"]');
  await onPage(page, 'settings');
  const card = page.locator('#viewing');
  // Settings scrolls to the card itself once it is drawn (SettingsPage, 400 ms).
  const ok = await until(async () => {
    const top = await card.evaluate((c) => c.getBoundingClientRect().top).catch(() => null);
    return top !== null && top >= 0 && top < 300 && (await scrolled(page)) > 0;
  });
  assert.ok(ok, `at the card: scrolled ${await scrolled(page)} px, the card at ${Math.round(await card.evaluate((c) => c.getBoundingClientRect().top).catch(() => -1))} px`);
  await aMoment();
  const top = await card.evaluate((c) => c.getBoundingClientRect().top);
  assert.ok(top >= 0 && top < 300, `and it stays there (the card at ${Math.round(top)} px)`);
});

drive('at 1280 px, an item of the side menu from a scrolled page starts the new page at its top', async (own) => {
  const { page } = own(await open('/settings', { width: 1280, height: 900 }));
  await onPage(page, 'settings');
  await allTall(page);
  await scrollTo(page, 3000);
  assert.ok((await scrolled(page)) > 2000, 'Settings scrolled far down');
  await toPage(page, 'movies');
  await atItsTop(page, en.nav.movies, 'the side menu\'s Movies');
});

// --- 10. The sheet's first moments, its lock, its focus, and a page change made by code under it ----------------------

/**
 * A finger's drag up the screen from (x, y), through the browser's own touch input (Chromium's DevTools protocol; its
 * synthesized scroll gesture scrolled nothing here): the page under it would scroll down.
 */
async function fingerDrag(page, x, y, distance) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const cdp = cdps.get(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 10; i++) {
    await new Promise((r) => setTimeout(r, 16));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - (distance * i) / 10 }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

// In Chromium the page under the sheet does not move even without the sheet's lock (measured: the wheel and a drag on
// the dimmed part or on the rows, and the keys that scroll): this fails when the lock is never given back.
drive('the page behind an open sheet does not scroll: a turn of the wheel and a finger\'s drag on the dimmed part leave it where it was; once the sheet is closed it scrolls again', async (own) => {
  const { page } = own(await open('/settings'));
  await onPage(page, 'settings');
  await scrollTo(page, 1000);
  const y = await scrolled(page);
  assert.equal(y, 1000);
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  // Above the sheet's own part, which sits at the bottom of a phone.
  await page.mouse.move(200, 150);
  await page.mouse.wheel(0, 600);
  await aMoment();
  assert.equal(await scrolled(page), y, 'a turn of the wheel on the dimmed part: the page where it was');
  await fingerDrag(page, 200, 400, 250);
  await aMoment();
  assert.equal(await scrolled(page), y, 'a finger\'s drag on the dimmed part: the page where it was');
  await page.keyboard.press('Escape');
  assert.ok(await until(async () => !(await moreSheet(page).count())), 'the sheet closed');
  await page.mouse.move(200, 150);
  await page.mouse.wheel(0, 600);
  assert.ok(await until(async () => (await scrolled(page)) > y), 'the sheet closed: the wheel scrolls the page again');
  const after = await scrolled(page);
  await fingerDrag(page, 200, 400, 250);
  assert.ok(await until(async () => (await scrolled(page)) > after), 'and so does a finger\'s drag');
});

drive('a row of the sheet that left for its page gives the focus to nobody: not to "More"', async (own) => {
  const { page } = own(await open('/movies'));
  await onPage(page, 'movies');
  await toPage(page, 'skipped');
  await aMoment();
  assert.equal(await focusOnMore(page), false, 'the focus is not on "More"');
});

drive('Remove from library answered while "More" is open over the title\'s page: the list is shown with no sheet over it, and Back from the list does not bounce', async (own) => {
  const { page } = own(await open('/movies'));
  // Home's answer to the removal, held until the sheet is open.
  let answer = null;
  await page.route('**/api/library/remove', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await new Promise((r) => (answer = r));
    await route.fallback().catch(() => {});
  });
  await onPage(page, 'movies');
  await page.locator('main').getByRole('link', { name: 'The Salt Road' }).first().click();
  await page.getByRole('heading', { level: 1, name: 'The Salt Road', exact: true }).waitFor();
  const title = await hist(page);
  assert.equal(title.here, '/movies/7');
  await page.getByRole('button', { name: en.remove.button }).click();
  await page.getByRole('button', { name: en.remove.do, exact: true }).click();
  assert.ok(await until(() => answer !== null), 'the removal is out');
  await moreButton(page).click();
  await moreSheet(page).waitFor();
  await standsAt(page, title.at + 1, '/movies/7', LONG, 'the sheet open over the title\'s page');
  answer();
  await onPage(page, 'movies');
  assert.equal(await anOverlay(page), 0, 'no sheet open over the list');
  // Past the helper's limit for a back of its own: nothing undoes the move, and no sheet comes back.
  await new Promise((r) => setTimeout(r, BACK_LIMIT + 500));
  await standsAt(page, title.at + 2, '/movies', LONG, 'on the list, and it stays');
  assert.equal(await anOverlay(page), 0, 'still no sheet');
  // Back: over the sheet's entry, given up under the list, to the title's page, and it stays there.
  await back(page);
  await standsAt(page, title.at, '/movies/7', BACK_LIMIT + 5_000, 'Back from the list');
  const seen = new Set();
  await until(async () => (seen.add((await hist(page)).at), false), BACK_LIMIT + 500);
  assert.deepEqual([...seen], [title.at], 'no bounce');
  await page.getByRole('heading', { level: 1, name: 'The Salt Road', exact: true }).waitFor();
  assert.equal(await anOverlay(page), 0, 'nothing open on the title\'s page');
});
