// Drives the built page (core/public) through Settings → "How much space does the library need?"
// (web/src/components/LibrarySizePanel.tsx), with every /api answer mocked by the shots harness, in Playwright: with two
// library disks the card offers both, each with what is used of its size; the disk chosen is the one read and the one
// analysed (core/src/system/shrink.ts, one analysis per disk, docs/STATE-MACHINES.md 6.9); a "could move to" group
// names the other disk and its room. English at 412 x 915. Run: npm run build -w web && npm run shots:drive.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, disks, mainDisk } from '../fixtures/base.mjs';
import { onPage } from './moves.mjs';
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

const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));
const words = (page) => page.evaluate(() => document.body.innerText.replace(/[⁦-⁩]/g, ''));

test('with two library disks the card offers both with what each uses; the disk chosen is the one read and analysed, and a group says what could move to the other one', { skip }, async () => {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  const asked = [];
  const result = {
    at: new Date(ctx.now - 60e3).toISOString(), tookSeconds: 40,
    disk: { slug: 'fast-ssd', name: 'Fast SSD', mount: '/Volumes/Fast SSD', sizeBytes: 4e12, usedBytes: 1.14e12 },
    breakdown: [], protectedCount: 0, notes: [],
    categories: [{ key: 'moveTo', kind: 'move', saving: 92e9, to: { slug: 'main', name: 'Library Disk', roomBytes: 430e9 }, items: [{ title: 'The Salt Road (2024)', bytes: 92e9, saving: 92e9 }] }],
  };
  let analysed = false;
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, sizeBytes: 4e12, freeBytes: 2.86e12 })] }),
      '/api/library-size': (req) => (asked.push(`get ${req.query}`), { running: false, result: req.query === 'disk=fast-ssd' && analysed ? result : null }),
      'POST /api/library-size/analyze': (req) => (asked.push(`analyze ${req.body?.disk}`), (analysed = true), { ok: true }),
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
    await onPage(page, 'settings');
    const picker = page.locator('[data-shrink-disk]');
    await picker.waitFor({ timeout: 20_000 });
    const options = await picker.locator('option').allInnerTexts();
    assert.deepEqual(options, [
      fill(en.shrink.diskOption, { name: 'Library Disk', used: '9.80 TB', size: '16.00 TB' }),
      fill(en.shrink.diskOption, { name: 'Fast SSD', used: '1.14 TB', size: '4.00 TB' }),
    ]);
    await picker.selectOption('fast-ssd');
    await page.getByRole('button', { name: en.shrink.analyze, exact: true }).click();
    const said = fill(en.shrink.cat.moveTo, { to: 'Library Disk', room: '430 GB', n: 1 });
    for (let i = 0; i < 100 && !(await words(page)).includes(said); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok((await words(page)).includes(said), 'the "could move to" group is not said');
    assert.ok(asked.includes('analyze fast-ssd'), asked.join(', '));
    assert.ok(asked.includes('get disk=fast-ssd'), asked.join(', '));
  } finally {
    await context.close();
  }
});
