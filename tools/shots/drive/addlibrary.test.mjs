// Drives the built page (core/public) through "Add to the library" on a Home card that needs the owner's decision
// (docs/STATE-MACHINES.md 12.26): the sheet shows the engine's match per file, an unclear file must be picked, the OK
// sends exactly what was confirmed, and the card then says it is being added. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { unclearPackProposal, unclearPackQueue } from '../fixtures/library.mjs';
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
async function open(route, overrides) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  mocks = createMocks(layer(baseFixtures(ctx), overrides), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page };
}

const P = unclearPackProposal().proposal;

drive('"Add to the library" sends each file with its episode as confirmed, waits for the unclear one, and the card then says it is being added', async (own) => {
  const sent = [];
  const { page } = own(
    await open('/', {
      '/api/activity': () => unclearPackQueue({ adding: sent.length > 0 }),
      '/api/import/proposal': unclearPackProposal(),
      'POST /api/import/confirm': (req) => (sent.push(req.body), { ok: true, files: 8 }),
    }),
  );
  await page.getByRole('button', { name: en.manualImport.button }).first().click({ timeout: LONG });
  const sheet = page.getByRole('dialog');
  await sheet.getByText(en.manualImport.intro).waitFor({ timeout: LONG });
  const ok = sheet.getByRole('button', { name: en.manualImport.confirm });
  // The finale names no episode: nothing can be sent before the owner picks one.
  assert.equal(await ok.isDisabled(), true, 'the OK was offered with a file unclear');
  await page.waitForTimeout(500);
  await sheet.getByRole('combobox', { name: P.files[7].name }).selectOption('4408');
  await ok.click();
  await page.getByText(en.manualImport.adding).first().waitFor({ timeout: LONG });
  assert.deepEqual(sent, [{ kind: 'tv', hash: P.hash, files: P.files.map((f, n) => ({ path: f.path, episodeIds: [4401 + n] })) }]);
  assert.equal(await page.getByRole('button', { name: en.manualImport.button }).count(), 0, 'the button stayed while it is being added');
});

drive('two files set to the same episode send nothing, and the sheet says so', async (own) => {
  const sent = [];
  const { page } = own(await open('/', { '/api/activity': unclearPackQueue(), '/api/import/proposal': unclearPackProposal(), 'POST /api/import/confirm': (req) => (sent.push(req.body), { ok: true, files: 8 }) }));
  await page.getByRole('button', { name: en.manualImport.button }).first().click({ timeout: LONG });
  const sheet = page.getByRole('dialog');
  await sheet.getByText(en.manualImport.intro).waitFor({ timeout: LONG });
  await page.waitForTimeout(500);
  await sheet.getByRole('combobox', { name: P.files[7].name }).selectOption('4401');
  await sheet.getByText(en.manualImport.episodeTwice).waitFor({ timeout: LONG });
  assert.equal(await sheet.getByRole('button', { name: en.manualImport.confirm }).isDisabled(), true);
  assert.deepEqual(sent, []);
});

drive('what the engine offers changed meanwhile: the sheet says nothing was added, and stays open', async (own) => {
  const { page } = own(await open('/', { '/api/activity': unclearPackQueue(), '/api/import/proposal': unclearPackProposal(), 'POST /api/import/confirm': reply(409, { error: 'changed' }) }));
  await page.getByRole('button', { name: en.manualImport.button }).first().click({ timeout: LONG });
  const sheet = page.getByRole('dialog');
  await sheet.getByText(en.manualImport.intro).waitFor({ timeout: LONG });
  await page.waitForTimeout(500);
  await sheet.getByRole('combobox', { name: P.files[7].name }).selectOption('4408');
  await sheet.getByRole('button', { name: en.manualImport.confirm }).click();
  await sheet.getByRole('alert').getByText(en.manualImport.changed).waitFor({ timeout: LONG });
});
