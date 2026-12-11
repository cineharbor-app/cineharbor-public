// Drives the built page (core/public) through the Library disks card (web/src/components/LibraryDisksPanel.tsx), with
// every /api answer mocked by the shots harness, in Playwright: while new items are "Automatic", a disk's button reads
// "Only here (instead of automatic)" and asks first, in its own row (no browser confirm); Cancel sends nothing, Yes sends
// the same choice as "Put new items here" did (docs/STATE-MACHINES.md 6.25, "The card in stage (b)"). Hebrew and English
// at 412 x 915. Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, disks, mainDisk } from '../fixtures/base.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';
import he from '../../../web/src/i18n/he.ts';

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
const WORDS = { en, he };

/** Settings with two disks, new items "Automatic"; each POST body is kept, and the choice is what Core then lists. */
async function open(lang) {
  const ctx = { lang, width: 412, now: Date.now() };
  const sent = [];
  let newItemsDisk = 'auto';
  const birch = mainDisk({ slug: 'birch', name: 'Birch', root: '/Volumes/Birch/CineHarbor', main: false, fsType: 'hfs', sizeBytes: 24e12, freeBytes: 23e12, movies: 3, shows: 4, itemsBytes: 700e9 });
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/library-disks': () => disks({ newItemsDisk, disks: [mainDisk(), birch] }),
      'POST /api/library-disks/new-items': (req) => (sent.push(req.body), (newItemsDisk = req.body.slug), { ok: true }),
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: lang, hasTouch: true });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  const page = await context.newPage();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  return { page, sent, context };
}

for (const lang of ['en', 'he']) {
  test(`while new items are automatic, "Only here" asks in the disk's row first: Cancel sends nothing, Yes sends that disk (${lang})`, { skip }, async () => {
    const w = WORDS[lang].disks;
    const { page, sent, context } = await open(lang);
    try {
      const button = page.locator('[data-only-here="birch"]');
      await button.waitFor({ timeout: LONG });
      assert.equal((await button.innerText()).trim(), w.onlyHere);
      let dialogs = 0;
      page.on('dialog', (d) => (dialogs++, d.dismiss()));
      await button.click();
      const ask = page.locator('[data-only-here-ask="birch"]');
      await ask.waitFor({ timeout: LONG });
      // The disk's name is kept apart from the words around it.
      assert.equal(await ask.locator('bdi').innerText(), 'Birch');
      assert.equal((await ask.locator('p').innerText()).replace(/\s+/g, ' ').trim(), w.onlyHereAsk.replace('{{name}}', 'Birch'));
      await ask.getByRole('button', { name: WORDS[lang].common.cancel, exact: true }).click();
      await ask.waitFor({ state: 'detached', timeout: LONG });
      assert.deepEqual(sent, [], 'Cancel sends nothing');
      await button.click();
      await ask.getByRole('button', { name: w.onlyHereYes, exact: true }).click();
      for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(sent, [{ slug: 'birch' }]);
      assert.equal(dialogs, 0, 'no browser question');
      // Chosen: no longer automatic, and the other disk's button keeps its old words and asks nothing.
      await page.locator('[data-new-items="fixed"]').waitFor({ timeout: LONG });
      assert.equal(await page.locator('[data-only-here]').count(), 0);
    } finally {
      await context.close();
    }
  });
}
