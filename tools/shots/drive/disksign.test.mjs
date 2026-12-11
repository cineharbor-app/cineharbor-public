// Drives the built page (core/public) through a line of the two certain disk signs on Home's health card
// (web/src/components/HealthCard.tsx; core/src/system/disksigns.ts, core/src/routes/diskhealth.ts), with every /api
// answer mocked by the shots harness, in Playwright. A tap on "I saw it" sends one POST with the line's key and the
// line is gone at once; a POST that fails leaves the line, which says so; two disks show two lines, each with its own
// button. docs/STATE-MACHINES.md 6.20. English at 412 x 915. Made-up names (Main, Second Disk).
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, healthCalm } from '../fixtures/base.mjs';
import { diskSign } from '../states/home.mjs';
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
    const contexts = [];
    try {
      await fn((c) => (contexts.push(c), c));
    } finally {
      for (const c of contexts) await c.close().catch(() => {});
    }
  });
}

/** Home whose health answer carries `lines`; Core's side of "I saw it": a seen key leaves the answer. `post` answers the tap. */
function homeWith(lines, post = () => ({ ok: true })) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  const h = { posts: [], seen: new Set() };
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/health/summary': () => [...healthCalm(), ...lines(now).filter((l) => !h.seen.has(l.params.key))],
      'POST /api/health/disk-sign/seen': (req) => {
        h.posts.push(req.body);
        const r = post(req);
        if (!r || !r.status) h.seen.add(req.body.key);
        return r;
      },
    }),
    ctx,
  );
  return h;
}

async function newTab(keep) {
  const context = keep(await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true }));
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/`, { waitUntil: 'load' });
  await onPage(page, 'home');
  return page;
}
const signLine = (page, disk) => page.locator('li', { hasText: `"⁨${disk}⁩"` });

drive('a tap on "I saw it" sends one POST with the line\'s key, and the line is gone at once', async (keep) => {
  const key = 'a1b2c3d4e5f60718:surface';
  const h = homeWith((now) => [diskSign(now, { key })]);
  const page = await newTab(keep);
  const line = signLine(page, 'Main');
  await line.waitFor({ timeout: LONG });
  assert.match(await line.innerText(), /could not be read or written\. CineHarbor changed nothing\./);
  await line.getByRole('button', { name: en.health.diskSign.seen }).click();
  assert.ok(await until(async () => (await line.count()) === 0, 2000), 'the line is gone at once');
  assert.ok(await until(async () => h.posts.length === 1));
  assert.deepEqual(h.posts, [{ key }]);
  await page.waitForTimeout(500);
  assert.equal(await line.count(), 0, 'and stays gone after the card reads again');
  assert.equal(h.posts.length, 1);
});

drive('when the POST fails the line stays and says so', async (keep) => {
  const h = homeWith((now) => [diskSign(now)], () => reply(500, { error: 'internal' }));
  const page = await newTab(keep);
  const line = signLine(page, 'Main');
  await line.waitFor({ timeout: LONG });
  await line.getByRole('button', { name: en.health.diskSign.seen }).click();
  assert.ok(await until(async () => (await line.getByText(en.health.diskSign.seenFailed).count()) === 1), 'the line says it was not saved');
  assert.equal(await line.count(), 1);
  assert.equal(h.posts.length, 1);
});

drive('two disks show two lines, each with its own "I saw it"', async (keep) => {
  const h = homeWith((now) => [diskSign(now), diskSign(now, { key: '0f1e2d3c4b5a6978:structure', sign: 'damage', disk: 'Second Disk', n: 3, last: new Date(now - 3600e3).toISOString() })]);
  const page = await newTab(keep);
  await signLine(page, 'Main').waitFor({ timeout: LONG });
  const second = signLine(page, 'Second Disk');
  assert.match(await second.innerText(), /reported 3 times damage in the list of files and folders/);
  assert.equal(await page.getByRole('button', { name: en.health.diskSign.seen }).count(), 2);
  await second.getByRole('button', { name: en.health.diskSign.seen }).click();
  assert.ok(await until(async () => (await second.count()) === 0));
  assert.equal(await signLine(page, 'Main').count(), 1, 'the other disk\'s line stays');
  assert.deepEqual(h.posts, [{ key: '0f1e2d3c4b5a6978:structure' }]);
});

drive('a line seen and then shown anew by a later count comes back on a page that stayed open', async (keep) => {
  const key = 'a1b2c3d4e5f60718:surface';
  const h = homeWith((now) => [diskSign(now, { key })]);
  const context = keep(await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true }));
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  // The page's own clock, moved by the test: the card's minute passes in a moment.
  await page.clock.install();
  let asked = 0;
  page.on('requestfinished', (r) => new URL(r.url()).pathname === '/api/health/summary' && asked++);
  await page.goto(`${server.url}/`, { waitUntil: 'load' });
  await onPage(page, 'home');
  const line = signLine(page, 'Main');
  await line.waitFor({ timeout: LONG });
  // The read after the tap: Core no longer carries the line.
  const afterTap = asked;
  await line.getByRole('button', { name: en.health.diskSign.seen }).click();
  assert.ok(await until(async () => (await line.count()) === 0, 2000), 'the line is gone at once');
  assert.ok(await until(async () => h.posts.length === 1 && asked > afterTap), 'the card did not read again after the tap');
  // A later line on the same disk: Core shows the row anew (judgeEvent puts seen_at back to null).
  h.seen.delete(key);
  const before = asked;
  await page.clock.runFor(61_000);
  assert.ok(await until(async () => asked > before), 'the card did not read again after a minute');
  assert.ok(await until(async () => (await line.count()) === 1), 'the line shown anew stays hidden on the open page');
});
