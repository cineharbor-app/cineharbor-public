// Drives the built page (core/public) through "Change name" on the Library disks card (web/src/components/
// LibraryDisksPanel.tsx, DiskRenameSheet.tsx), with every /api answer mocked by the shots harness, in Playwright. What
// it sends is what Core acts on (core/src/system/diskrename.ts `request`): the row's slug, the name typed (NFC) and the
// volume id the row showed. A name the rules refuse is said with its rule and sends nothing; Core's refusal is said in
// words and the sheet stays open; a change that began closes the sheet and the row says how far it is.
// docs/STATE-MACHINES.md 6.21. English at 412 x 915. Run: npm run build -w web && npm run shots:drive.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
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

async function until(ok, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}
const aMoment = () => new Promise((r) => setTimeout(r, 600));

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

const UUID = 'A1B2C3D4-0000-4000-8000-00000000000A';
const second = mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, fsType: 'exfat' });
const list = (rename = null) => disks({
  disks: [mainDisk(), second],
  rename,
  renameRows: [
    { slug: 'main', uuid: UUID, canRename: true, why: null },
    { slug: 'fast-ssd', uuid: null, canRename: false, why: 'format_not_supported' },
  ],
});

async function open(own, answers) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  const sent = [];
  const keep = (key, fn) => [key, (req, c) => (sent.push({ key, body: req.body }), fn(req, c))];
  mocks = createMocks(layer(baseFixtures(ctx), Object.fromEntries(Object.entries(answers).map(([k, v]) => (k.startsWith('POST ') ? keep(k, typeof v === 'function' ? v : () => v) : [k, v])))), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = own(await context.newPage());
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  await onPage(page, 'settings');
  return { page, sent };
}
const R = en.libraryDisks.rename;
const openSheet = async (page) => {
  await page.locator('[data-rename-open="main"]').click();
  await page.locator('[data-rename-sheet]').waitFor();
};

drive('type a name, tap "Change the name": the slug, the name and the volume id the row showed are sent, once; the sheet closes and the row says it is getting ready', async (own) => {
  let started = false;
  const { page, sent } = await open(own, {
    '/api/library-disks': () => list(started ? { id: 'r1', which: 'main', fromName: 'Library Disk', toName: 'Alder', phase: 'stopping', phaseAt: Date.now(), at: Date.now() } : null),
    'POST /api/library-disks/name': () => ((started = true), { ok: true }),
  });
  await openSheet(page);
  const go = page.locator('[data-rename-go]');
  assert.equal(await go.isDisabled(), true, 'no name: the button is off');
  await page.locator('[data-rename-name]').fill('Alder');
  // A double tap sends once.
  await go.dblclick();
  assert.ok(await until(() => sent.length >= 1));
  await aMoment();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { slug: 'main', to: 'Alder', uuid: UUID });
  await page.locator('[data-rename-sheet]').waitFor({ state: 'detached' });
  await page.locator('[data-rename-line="stopping"]').waitFor();
  assert.match(await page.locator('[data-rename-line="stopping"]').innerText(), /stopping downloads for a few minutes/);
  // While it runs, no row offers "Change name".
  assert.equal(await page.locator('[data-rename-open]').count(), 0);
});

drive('a name the rules refuse shows its rule and sends nothing; a Hebrew name typed in another form is sent in NFC', async (own) => {
  const { page, sent } = await open(own, { '/api/library-disks': list(), 'POST /api/library-disks/name': reply(409, { error: 'engines_not_ready' }) });
  await openSheet(page);
  const field = page.locator('[data-rename-name]');
  for (const [name, rule] of [['Alder/1', 'name_chars'], ['Alder 2', 'name_numbered'], ['Café', 'name_marks'], ['x'.repeat(41), 'name_long']]) {
    await field.fill(name);
    await page.locator(`[data-rename-rule="${rule}"]`).waitFor();
    assert.equal(await page.locator('[data-rename-go]').isDisabled(), true, name);
  }
  assert.deepEqual(sent, []);
  const hebrew = 'ספרייה ראשית';
  await field.fill(hebrew.normalize('NFD'));
  await page.locator('[data-rename-go]').click();
  assert.ok(await until(() => sent.length === 1));
  assert.equal(sent[0].body.to, hebrew.normalize('NFC'));
});

drive("Core's refusal is said in words and the sheet stays open; Cancel sends nothing", async (own) => {
  const { page, sent } = await open(own, { '/api/library-disks': list(), 'POST /api/library-disks/name': reply(409, { error: 'name_taken' }) });
  await openSheet(page);
  await page.locator('[data-rename-name]').fill('Alder');
  await page.locator('[data-rename-go]').click();
  await page.locator('[data-rename-refused]').waitFor();
  assert.equal(await page.locator('[data-rename-refused]').innerText(), R.err.name_taken);
  assert.equal(sent.length, 1);
  await page.getByRole('button', { name: R.cancel, exact: true }).click();
  await page.locator('[data-rename-sheet]').waitFor({ state: 'detached' });
  assert.equal(sent.length, 1);
});

drive('a disk that cannot be renamed has its button off and says why', async (own) => {
  const { page } = await open(own, { '/api/library-disks': list() });
  await page.locator('[data-rename-open="fast-ssd"]').waitFor();
  assert.equal(await page.locator('[data-rename-open="fast-ssd"]').isDisabled(), true);
  assert.match(await page.locator('[data-rename-why="format_not_supported"]').innerText(), /cannot change the name of a disk in this format/);
});

drive('"Try again" in a stopped rename and the six-hour question send the run\'s id and the answer', async (own) => {
  const failed = { id: 'r9', which: 'main', fromName: 'Library Disk', toName: 'Alder', phase: 'failed', blockedBy: 'name_folder_left', undoStep: 'rename', phaseAt: Date.now() };
  const { page, sent } = await open(own, { '/api/library-disks': list(failed), 'POST /api/library-disks/name/retry': { ok: true } });
  await page.locator('[data-rename-retry]').click();
  assert.ok(await until(() => sent.length === 1));
  assert.deepEqual(sent[0], { key: 'POST /api/library-disks/name/retry', body: { id: 'r9' } });
  const asked = { ...failed, phase: 'plex_scan', askedAt: Date.now(), scanned: { done: 3000, total: 3100, pct: 100, at: Date.now() } };
  const b = await open(own, { '/api/library-disks': list(asked), 'POST /api/library-disks/name/answer': { ok: true } });
  await b.page.locator('[data-rename-keep]').click();
  assert.ok(await until(() => b.sent.length === 1));
  assert.deepEqual(b.sent[0].body, { id: 'r9', keep: true });
  await b.page.locator('[data-rename-putback]').click();
  assert.ok(await until(() => b.sent.length === 2));
  assert.deepEqual(b.sent[1].body, { id: 'r9', keep: false });
});

drive('on the way back the question offers "Finish without them", and its tap sends keep: false', async (own) => {
  const back = { id: 'r7', which: 'main', fromName: 'Library Disk', toName: 'Alder', phase: 'undoing', undoStep: 'plex_back', why: 'owner_asked', askedAt: Date.now(), backScanAt: Date.now() - 6 * 3600e3, backMissing: 4, phaseAt: Date.now() };
  const { page, sent } = await open(own, { '/api/library-disks': list(back), 'POST /api/library-disks/name/answer': { ok: true } });
  assert.match(await page.locator('[data-rename-line="undoing"]').innerText(), /4 titles under the old name/);
  assert.match(await page.locator('[data-rename-putback]').innerText(), /Finish without them/);
  await page.locator('[data-rename-putback]').click();
  assert.ok(await until(() => sent.length === 1));
  assert.deepEqual(sent[0].body, { id: 'r7', keep: false });
});

drive('a Core that has not opened the rename shows no "Change name" button and no reason on any row', async (own) => {
  const { page } = await open(own, { '/api/library-disks': { ...list(null), renameRows: [{ slug: 'main', uuid: null, canRename: false, why: 'not_open_yet' }] } });
  assert.equal(await page.locator('[data-rename-open]').count(), 0);
  assert.equal(await page.locator('[data-rename-why]').count(), 0);
});
