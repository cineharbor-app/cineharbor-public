// Drives the built page (core/public) through Settings → Android app and the app's update banner (web/src/app/
// latestAndroid.ts): after a Mac update the card said 1.8.1 was the latest while 1.8.2 was out (the release publishes the
// Mac's version first and the app after it, and the page kept its answer ten minutes). A page shown again asks Core
// fresh; an answer from a Core that just started, or from a Core of another version, is asked again two minutes later.
// Every /api answer is mocked by the shots harness, in Playwright, with the browser's fake clock. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { standInApp } from '../appbridge.mjs';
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

function drive(name, fn) {
  test(name, { skip }, async () => {
    const pages = [];
    try {
      await fn((p) => (pages.push(p), p));
    } finally {
      for (const p of pages) await p.context().close().catch(() => {});
    }
  });
}

/** What the update server has, as Core passes it on: `world.app` changes during a test; `world.core` is Core's version. */
function androidAnswer(world) {
  return () => ({ available: true, version: world.app, versionCode: world.app.split('.').reduce((n, x) => n * 100 + Number(x), 0), url: 'https://example.com/app.apk', core: world.core, ...(world.young ? { checkAgainSoon: true } : {}) });
}
const asks = () => mocks.calls.filter((c) => c.startsWith('GET /api/app/android'));

/** A tab on Settings with the fake clock; `app`: inside the Android app (the stand-in bridge reports 1.8.0). */
async function open(world, { app = false } = {}) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  mocks = createMocks(layer(baseFixtures(ctx), { '/api/app/android': androidAnswer(world) }), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  if (app) await context.addInitScript(standInApp);
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  return page;
}
const seen = (page, state) =>
  page.evaluate((v) => {
    Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
const downloadButton = (page, v) => page.getByRole('link', { name: `⬇ ${en.androidApp.download.replace('{{version}}', v)}` });

drive('Settings → Android app: the phone woke after the new app came out, and the card offers the new app at once, not ten minutes later', async (own) => {
  const world = { app: '1.8.1', core: '0.9.300' };
  const page = own(await open(world));
  assert.ok(await until(() => downloadButton(page, '1.8.1').isVisible()), 'the card did not show the app');
  const before = asks().length;
  // The phone goes to sleep; meanwhile the release publishes the new app; the phone wakes five minutes later.
  await seen(page, 'hidden');
  world.app = '1.8.2';
  await page.clock.fastForward(5 * 60_000);
  assert.equal(asks().length, before, 'nothing asked in the background within ten minutes');
  await seen(page, 'visible');
  assert.ok(await until(() => downloadButton(page, '1.8.2').isVisible()), 'shown again, the card still offered the old app');
  assert.ok(asks().slice(before).some((c) => c === 'GET /api/app/android?fresh=1'), asks().join(' | '));
  // Shown again a moment later (a quick switch of apps): one ask is enough.
  const n = asks().length;
  await seen(page, 'hidden');
  await seen(page, 'visible');
  await page.clock.fastForward(1_000);
  assert.equal(asks().length, n);
});

drive('Settings → Android app: a Core that just started says so, and the card looks again two minutes later and finds the app published after the Mac\'s version', async (own) => {
  const world = { app: '1.8.1', core: '0.9.300', young: true };
  const page = own(await open(world));
  assert.ok(await until(() => downloadButton(page, '1.8.1').isVisible()));
  world.app = '1.8.2';
  await page.clock.fastForward(2 * 60_000 + 1_000);
  assert.ok(await until(() => downloadButton(page, '1.8.2').isVisible()), 'two minutes on, the card still offered the old app');
});

drive('Settings → Android app: Core\'s version changed while the page stayed open, and the card looks again two minutes later', async (own) => {
  const world = { app: '1.8.1', core: '0.9.299' };
  const page = own(await open(world));
  assert.ok(await until(() => downloadButton(page, '1.8.1').isVisible()));
  // Ten minutes on, the page's own look: Core is a new version now (the app not out yet); two minutes after, it is.
  world.core = '0.9.300';
  await page.clock.fastForward(10 * 60_000 + 1_000);
  assert.ok(await until(() => asks().length >= 2));
  world.app = '1.8.2';
  await page.clock.fastForward(2 * 60_000 + 1_000);
  assert.ok(await until(() => downloadButton(page, '1.8.2').isVisible()), 'after Core changed, the card did not look again soon');
  assert.ok(asks().includes('GET /api/app/android?fresh=1'), asks().join(' | '));
});

drive('inside the app: the update banner appears when the app comes back to the front after the new app came out', async (own) => {
  const world = { app: '1.8.0', core: '0.9.300' };
  const page = own(await open(world, { app: true }));
  const banner = page.getByText(`📱 ${en.androidApp.bannerAvailable}`, { exact: true });
  assert.ok(await until(() => page.getByText(en.androidApp.upToDate, { exact: true }).isVisible()), 'the card did not say it is up to date');
  assert.equal(await banner.count(), 0);
  // The stand-in app says "tap" for an update the app has seen: the banner is the page's to show.
  await page.evaluate(() => (window.CineHarborApp.updateState = () => 'tap'));
  await seen(page, 'hidden');
  world.app = '1.8.2';
  await page.clock.fastForward(3 * 60_000);
  await seen(page, 'visible');
  assert.ok(await until(() => banner.isVisible()), 'the banner did not appear');
  assert.ok(await until(() => page.getByRole('button', { name: en.androidApp.update.replace('{{version}}', '1.8.2') }).isVisible()), 'the card did not offer the update');
});
