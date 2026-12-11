// Drives the built page (core/public) through "Share" on a title's page (docs/STATE-MACHINES.md 12.25): Core's text
// goes to the phone's share sheet (the Android app's own when it has one), and a private or gone torrent shares nothing
// and says why. Every /api answer is mocked by the shots harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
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
const MAGNET = `magnet:?xt=urn:btih:${'ab'.repeat(20)}`;
const TEXT = `The Lighthouse Keepers S03E01 · Chapter 1\n${MAGNET}`;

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

/**
 * A new tab on `route`. `share`: 'web' gives the page a share sheet of the browser's, 'app' the Android app's bridge;
 * what either is handed is kept in window.__shared.
 */
async function open(route, overrides, share = 'web') {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  mocks = createMocks(layer(baseFixtures(ctx), overrides), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript((way) => {
    localStorage.setItem('cineharbor.lang', 'en');
    window.__shared = [];
    if (way === 'web') navigator.share = async (d) => void window.__shared.push(['web', d.title, d.text]);
    else navigator.share = undefined;
    if (way === 'app')
      window.CineHarborApp = {
        version: () => '1.8.0', versionCode: () => 80, log: () => '[]', device: () => 'Test phone', openExternal: () => {}, setServers: () => {},
        share: (title, text) => void window.__shared.push(['app', title, text]),
      };
  }, share);
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page };
}

const shared = (page) => page.evaluate(() => window.__shared);
const openEpisodeSheet = async (page) => {
  await page.locator('#ep-3-1').getByRole('button', { name: en.watch.more }).click({ timeout: LONG });
  await page.waitForTimeout(500);
};

drive('Share on an episode in the library hands its title and its magnet to the share sheet, asked of Core only on the tap', async (own) => {
  const { page } = own(await open('/tv/42', { '/api/share': { ok: true, title: 'The Lighthouse Keepers S03E01 · Chapter 1', magnet: MAGNET, text: TEXT } }));
  await page.locator('#ep-3-1').waitFor({ timeout: LONG });
  assert.ok(!mocks.calls.some((c) => c.includes('/api/share')), 'the page asked for the magnet before any tap');
  await openEpisodeSheet(page);
  await page.getByRole('dialog').getByRole('button', { name: en.share.button }).click();
  await page.waitForFunction(() => window.__shared.length > 0, null, { timeout: LONG });
  assert.deepEqual(await shared(page), [['web', 'The Lighthouse Keepers S03E01 · Chapter 1', TEXT]]);
  assert.ok(mocks.calls.includes('GET /api/share?kind=tv&id=42&episodeId=3001'), mocks.calls.filter((c) => c.includes('share')).join(', '));
});

drive('inside the Android app, Share goes through the app\'s own share sheet', async (own) => {
  const { page } = own(await open('/tv/42', { '/api/share': { ok: true, title: 'T', magnet: MAGNET, text: TEXT } }, 'app'));
  await openEpisodeSheet(page);
  await page.getByRole('dialog').getByRole('button', { name: en.share.button }).click();
  await page.waitForFunction(() => window.__shared.length > 0, null, { timeout: LONG });
  assert.deepEqual(await shared(page), [['app', 'T', TEXT]]);
});

drive('a private download shares nothing, and the page says it was from a private site', async (own) => {
  const { page } = own(await open('/tv/42', { '/api/share': { ok: false, why: 'private' } }));
  await openEpisodeSheet(page);
  await page.getByRole('dialog').getByRole('button', { name: en.share.button }).click();
  await page.getByText(en.share.private).waitFor({ timeout: LONG });
  assert.deepEqual(await shared(page), []);
});

drive('a film whose torrent is gone has nothing to share, and says so', async (own) => {
  const { page } = own(await open('/movies/7', { '/api/share': { ok: false, why: 'gone' } }));
  await page.getByRole('button', { name: en.share.button }).click({ timeout: LONG });
  await page.getByText(en.share.gone).waitFor({ timeout: LONG });
  assert.deepEqual(await shared(page), []);
  assert.ok(mocks.calls.includes('GET /api/share?kind=movie&id=7'));
});
