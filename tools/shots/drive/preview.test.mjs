// Drives the built page (core/public) through "Hide" on a title's preview and the ✕ of the Not downloaded list
// (web/src/pages/PreviewPage.tsx, SkippedPage.tsx), with every /api answer mocked by the shots harness, in Playwright:
// one request at a time, a failure said, and the preview's step back one page made only while it is still its own
// move (the Back helper is quiet: web/src/overlayback.ts). docs/STATE-MACHINES.md 12.19. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { STATES } from '../states/index.mjs';
import { bar, moreSheet, onPage, toPage } from './moves.mjs';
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

// The show of the pictures' state "search/preview-networks": a preview with its candidate on the Not downloaded list.
const previewState = STATES.find((s) => s.name === 'search/preview-networks');
const PREVIEW = previewState.route;
const previewAnswer = previewState.overrides[`/api${PREVIEW}`];
const candidate = previewAnswer.candidate;
const TITLE = candidate.title;
const DISMISS = `/api/skipped/${candidate.id}/dismiss`;

/**
 * A new tab of its own (English, a phone that takes touch) on the Not downloaded list, which holds the candidate
 * until home has recorded its hide (`first`: on the preview itself instead, as a bookmark or a typed address opens
 * it, the first page of the app in the tab). Every request to hide it is held on its way until the test lets it go
 * (`release(how)`: 'ok' to home, which records it, or 'fail', a 503); `sent()` counts the requests the page sent.
 */
async function open({ width = 412, height = 915, first = false } = {}) {
  const now = Date.now();
  const ctx = { lang: 'en', width, now };
  let hidden = false;
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      [`/api${PREVIEW}`]: previewAnswer,
      '/api/skipped': () => (hidden ? [] : [candidate]),
      [`POST ${DISMISS}`]: () => ((hidden = true), { ok: true }),
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width, height }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  const held = [];
  let sent = 0;
  let answered = 0;
  await page.route(`**${DISMISS}`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent++;
    const how = await new Promise((r) => held.push(r));
    try {
      if (how === 'fail') await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
      else await route.fallback();
    } catch {
      /* the page is gone */
    }
    answered++;
  });
  await page.goto(server.url + (first ? PREVIEW : '/skipped'), { waitUntil: 'load' });
  if (first) await previewHeading(page).waitFor();
  else await onPage(page, 'skipped');
  return {
    page,
    sent: () => sent,
    answered: () => answered,
    /** Waits until a request to hide is held on its way (it IS out), then gives the number held. */
    out: async (n = 1) => {
      assert.ok(await until(() => held.length >= n), `${n} request(s) to hide held on the way`);
      return held.length;
    },
    /** Lets the oldest held request go, as `how` says. */
    release: (how = 'ok') => held.shift()(how),
    isHidden: () => hidden,
  };
}

const cdps = new WeakMap();
/** The browser's history: the path of each entry ('blank' for the tab's first) and where it stands. */
async function hist(page) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const { currentIndex, entries } = await cdps.get(page).send('Page.getNavigationHistory');
  const paths = entries.map((e) => (e.url.startsWith('http') ? new URL(e.url).pathname : 'blank'));
  return { at: currentIndex, paths, here: paths[currentIndex] };
}
const show = (h) => `[${h.paths.map((p, i) => (i === h.at ? `${p}*` : p)).join(' ')}]`;
/** The phone's Back: the browser's own. */
const back = (page) => page.goBack({ waitUntil: 'commit', timeout: 5_000 }).catch(() => null);
/** Waits until the browser stands on entry `at` of path `path`; fails with the history found. */
async function standsAt(page, at, path, what) {
  let h = null;
  const ok = await until(async () => ((h = await hist(page)), h.at === at && h.here === path && new URL(page.url()).pathname === path));
  assert.ok(ok, `${what}: expected the browser on entry ${at} (${path}), found ${show(h)}`);
  return h;
}

const hideButton = (page) => page.locator('main').getByRole('button', { name: en.skipped.dismiss, exact: true });
const hiddenLine = (page) => page.locator('main').getByText(`✓ ${en.skipped.dismissed}`, { exact: true });
const failedLine = (page) => page.locator('main').getByText(en.skipped.dismissFailed, { exact: true });
const previewHeading = (page) => page.locator('main').getByRole('heading', { level: 1, name: TITLE, exact: true });

/** From the list, a tap on the title opens its preview: [... /skipped /preview*]. */
async function toPreview(page) {
  const list = await hist(page);
  await page.locator('main').getByRole('link', { name: TITLE, exact: true }).first().click();
  await previewHeading(page).waitFor();
  const h = await standsAt(page, list.at + 1, PREVIEW, 'the preview opened');
  return h.at;
}

/** A tap where the button is, as a finger gives it: it does not wait for the button to take taps. */
async function tapAt(page, locator) {
  const box = await locator.boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

drive('Hide tapped twice quickly sends one request and goes back exactly one page, to the list he came from', async (own) => {
  const h = own(await open());
  const { page } = h;
  const at = await toPreview(page);
  const hide = hideButton(page);
  await tapAt(page, hide);
  await h.out(1);
  await tapAt(page, hide);
  await aMoment();
  assert.equal(h.sent(), 1, 'one request to hide');
  h.release('ok');
  await standsAt(page, at - 1, '/skipped', 'one page back');
  await aMoment();
  await standsAt(page, at - 1, '/skipped', 'and it stays');
  await onPage(page, 'skipped');
  assert.equal(h.sent(), 1, 'still one request');
});

drive('Hide, then "More" while its request is out: the sheet stays open when home answers, the preview under it says it is hidden, and after the sheet is closed one Back reaches the list', async (own) => {
  const h = own(await open());
  const { page } = h;
  const at = await toPreview(page);
  await hideButton(page).click();
  await h.out(1);
  await bar(page).getByRole('button', { name: en.nav.more, exact: true }).click();
  await moreSheet(page).waitFor();
  h.release('ok');
  assert.ok(await until(() => h.answered() === 1 && h.isHidden()), 'home recorded the hide');
  await aMoment();
  assert.equal(await moreSheet(page).count(), 1, 'the sheet is still open');
  await hiddenLine(page).waitFor({ timeout: LONG });
  assert.equal(new URL(page.url()).pathname, PREVIEW);
  assert.equal(await hiddenLine(page).count(), 1, 'the preview says it is hidden');
  assert.equal(await hideButton(page).count(), 0, 'no Hide any more');
  assert.ok(await page.locator('main').getByRole('button', { name: en.media.follow, exact: true }).isVisible(), 'Follow stays');
  await page.keyboard.press('Escape');
  assert.ok(await until(async () => !(await moreSheet(page).count())), 'the sheet closed');
  await standsAt(page, at, PREVIEW, 'on the preview once the sheet is closed');
  await back(page);
  await standsAt(page, at - 1, '/skipped', 'one Back');
  await onPage(page, 'skipped');
});

drive('Hide, then "Movies" on the bar while its request is out: the page stays on Movies when home answers', async (own) => {
  const h = own(await open());
  const { page } = h;
  const at = await toPreview(page);
  await hideButton(page).click();
  await h.out(1);
  await toPage(page, 'movies');
  h.release('ok');
  assert.ok(await until(() => h.answered() === 1 && h.isHidden()), 'home recorded the hide');
  await aMoment();
  await standsAt(page, at + 1, '/movies', 'still on Movies');
  await onPage(page, 'movies');
});

drive('Hide on a preview that is the first page of the app in its tab (a bookmark, a typed address) stays on the preview and says it is hidden: it does not step out of the app', async (own) => {
  const h = own(await open({ first: true }));
  const { page } = h;
  // The tab's own first entry, then the preview: nothing of the app is before it.
  const at = (await standsAt(page, 1, PREVIEW, 'the preview opened as the first page of the app')).at;
  await hideButton(page).click();
  await h.out(1);
  h.release('ok');
  assert.ok(await until(() => h.answered() === 1 && h.isHidden()), 'home recorded the hide');
  await aMoment();
  await standsAt(page, at, PREVIEW, 'still on the preview, not out of the app');
  await hiddenLine(page).waitFor({ timeout: LONG });
  assert.equal(await hideButton(page).count(), 0, 'no Hide any more');
  assert.ok(await page.locator('main').getByRole('button', { name: en.media.follow, exact: true }).isVisible(), 'Follow stays');
  assert.equal(h.sent(), 1);
});

drive('a hide that failed says so, the button is back, and a second tap that works goes back one page', async (own) => {
  const h = own(await open());
  const { page } = h;
  const at = await toPreview(page);
  await hideButton(page).click();
  await h.out(1);
  h.release('fail');
  await failedLine(page).waitFor();
  assert.equal(await hideButton(page).isEnabled(), true, 'the button is back');
  await standsAt(page, at, PREVIEW, 'still on the preview');
  await hideButton(page).click();
  await h.out(1);
  h.release('ok');
  await standsAt(page, at - 1, '/skipped', 'one page back');
  await onPage(page, 'skipped');
  assert.equal(h.sent(), 2);
});

drive('on the Not downloaded list, a ✕ that failed says so on its card and the card stays; a second tap that works takes the card off the list', async (own) => {
  const h = own(await open());
  const { page } = h;
  const card = page.locator('main article').filter({ hasText: TITLE });
  await card.waitFor();
  const cross = card.getByTitle(en.skipped.dismiss, { exact: true });
  await cross.click();
  await h.out(1);
  h.release('fail');
  await card.getByText(en.skipped.dismissFailed, { exact: true }).waitFor();
  await aMoment();
  assert.equal(await card.count(), 1, 'the card stays');
  await cross.click();
  await h.out(1);
  h.release('ok');
  assert.ok(await until(async () => (await card.count()) === 0), 'the card is off the list');
  assert.equal(await page.locator('main').getByText(en.skipped.dismissFailed, { exact: true }).count(), 0);
});
