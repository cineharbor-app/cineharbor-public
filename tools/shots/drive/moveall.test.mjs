// Drives the built page (core/public) through "Move all" one title at a time and "Cancel the move and bring everything
// back" (web/src/components/MoveAllCard.tsx; Core: system/moveall.ts, docs/STATE-MACHINES.md 6.3a), and a show's page
// while the show waits in the move's queue (ShowDetailPage.tsx, DiskPlacement.tsx), with every /api answer mocked by the
// shots harness, in Playwright. English, at 412 x 915 and 1280 x 900. Made-up titles and disk names only.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, disks, mainDisk } from '../fixtures/base.mjs';
import { SHOWS } from '../fixtures/library.mjs';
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
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));
/** The page's words, without the marks that isolate a name inside a line. */
const words = (page) => page.evaluate(() => document.body.innerText.replace(/[⁦-⁩]/g, ''));
const SHOW = SHOWS[0];
/** Waits until the page says `text` (names inside it are isolated, so the words are compared without those marks). */
async function sees(page, text) {
  const end = Date.now() + LONG;
  while (Date.now() < end) {
    if ((await words(page)).includes(text)) return;
    await page.waitForTimeout(200);
  }
  assert.fail(`the page never said: ${text}`);
}

const second = () => mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 5.9e12, movies: 210, shows: 61 });
/** A cancel's run as Core sends it (MoveAll.status). */
const backRun = (o = {}) => ({
  id: 'b1', mode: 'back', from: 'fast-ssd', to: 'main', fromName: 'Fast SSD', toName: 'Library Disk', stage: 'stopping', paused: false, startedAt: Date.now(), endedAt: null,
  total: 0, done: 0, failed: 0, failedTitles: [], current: null, bytesLeft: 0, etaMs: null, blocked: null, waitingForEngine: 'tv', duplicates: 0, duplicatesPrivate: 0, kept: 0, end: null, allBack: false, ...o,
});

/** The Settings page with two disks. Core's answers follow what was sent: a cancel saves a run, Pause pauses it. */
async function openCard(width) {
  const ctx = { lang: 'en', width, now: Date.now() };
  const sent = [];
  let run = null;
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/library-disks': () => disks({ disks: [mainDisk(), second()], moveAll: run, moveBackOffer: run ? null : { from: 'fast-ssd', to: 'main', fromName: 'Fast SSD', toName: 'Library Disk' } }),
      'POST /api/library-disks/move-all/cancel': (req) => (sent.push({ key: 'cancel', body: req.body }), (run = backRun()), { ok: true, moveAll: run }),
      'POST /api/library-disks/move-all/retry': () => (sent.push({ key: 'retry' }), (run = { ...run, stage: 'moving', failed: 0, endedAt: null }), { ok: true, moveAll: run }),
      'POST /api/library-disks/move-all/pause': (req) => {
        sent.push({ key: 'pause', body: req.body });
        run = { ...run, paused: !!req.body?.paused };
        return { ok: true, moveAll: run };
      },
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width, height: width < 500 ? 915 : 900 }, locale: 'en', hasTouch: width < 500 });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  return { page, sent, setRun: (r) => (run = r) };
}

for (const width of [412, 1280]) {
  test(`"Cancel the move and bring everything back": asked first, sent once, and the card then says it waits for the engines' own move to end its title, never that it cut it (${width} px)`, { skip }, async () => {
    const { page, sent, setRun } = await openCard(width);
    try {
      const offer = page.locator('[data-move-all="offer"]');
      await offer.waitFor({ timeout: LONG });
      await offer.getByRole('button', { name: en.disks.run.cancel, exact: true }).click();
      const question = page.getByRole('alertdialog');
      await question.waitFor({ timeout: LONG });
      const asked = (await question.innerText()).replace(/[⁦-⁩]/g, '');
      assert.ok(asked.includes(fill(en.disks.run.confirmCancel, { to: 'Library Disk', from: 'Fast SSD' })), asked);
      await question.getByRole('button').last().click();
      const card = page.locator('[data-move-all="back"]');
      await card.waitFor({ timeout: LONG });
      const said = await words(page);
      assert.ok(said.includes(en.disks.run.stopping), 'the card does not say it waits for the engines’ own move');
      assert.deepEqual(sent.map((x) => x.key), ['cancel']);
      // While the engines' move is being stopped there is nothing of Core's to pause yet.
      assert.equal(await card.getByRole('button', { name: `⏸ ${en.disks.run.pause}`, exact: true }).count(), 0);
      // The bringing back goes on: "N of M back on the original disk", the time left, and Pause sends its wish.
      setRun(backRun({ stage: 'moving', total: 214, done: 131, current: { kind: 'tv', id: SHOW.id, title: SHOW.title, phase: 'copying' }, etaMs: 4.2 * 3600e3, waitingForEngine: null }));
      await page.reload({ waitUntil: 'load' });
      await sees(page, fill(en.disks.run.back, { to: 'Library Disk', n: 131, m: 214 }));
      await page.locator('[data-move-all="back"]').getByRole('button', { name: `⏸ ${en.disks.run.pause}`, exact: true }).click();
      await page.getByText(en.disks.run.paused, { exact: true }).waitFor({ timeout: LONG });
      assert.deepEqual(sent.at(-1), { key: 'pause', body: { paused: true } });
      // At the end: everything back, and the disk can be removed from the library (the app does not remove it itself).
      setRun(backRun({ stage: 'done', total: 214, done: 214, end: { titlesOnNew: 0, mediaOnNew: 0, missingWithFile: 0 }, allBack: true, endedAt: Date.now(), waitingForEngine: null }));
      await page.reload({ waitUntil: 'load' });
      await sees(page, fill(en.disks.run.allBack, { to: 'Library Disk', from: 'Fast SSD' }));
    } finally {
      await page.context().close();
    }
  });
}

test('a show that waits in the move’s queue says "In the library — being moved", offers no download, and every episode Plex has keeps its Watch button (the one the engine calls downloading too)', { skip }, async () => {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/library-disks': disks({ disks: [mainDisk(), second()] }),
      '/api/library-disks/item': { disk: 'main', moving: false, bytes: 62e9, moveAll: { n: 214, of: 611, to: 'fast-ssd', toName: 'Fast SSD', mode: 'move', now: false } },
      '/api/plex/positions': { known: true, episodes: [], playable: [1, 2, 3, 4, 5, 6].map((e) => ({ season: 3, episode: e })) },
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/tv/${SHOW.id}?season=3&episode=5`, { waitUntil: 'load' });
    const row = page.locator('#ep-3-5');
    await row.waitFor({ timeout: LONG });
    const inMove = fill(en.disks.run.inLibrary, { to: 'Fast SSD', n: 214, m: 611 });
    await row.locator('[data-episode-status]').filter({ hasText: 'being moved' }).waitFor({ timeout: LONG });
    assert.equal((await row.locator('[data-episode-status]').innerText()).replace(/[⁦-⁩]/g, ''), inMove);
    // The engine calls E05 downloading and E06 missing: both keep their Watch button.
    for (const ep of [5, 6]) assert.equal(await page.locator(`#ep-3-${ep}`).getByRole('button', { name: /Watch/ }).count(), 1, `E0${ep} has no Watch button`);
    // No new download is offered for a title being moved (Core would take it out again).
    assert.equal(await page.locator('#ep-3-6').getByRole('button', { name: en.media.download, exact: true }).count(), 0);
    assert.ok((await words(page)).includes(inMove));
  } finally {
    await context.close();
  }
});

test('a cancel that left titles where they were never says everything is back: it says how many are left, and Try again sends the retry', { skip }, async () => {
  const { page, sent, setRun } = await openCard(412);
  try {
    setRun(backRun({ stage: 'done', total: 214, done: 212, failed: 2, failedTitles: ['The Lighthouse Keepers', 'Kibbutz Summer'], end: { titlesOnNew: 2, mediaOnNew: 9, missingWithFile: 0 }, allBack: false, endedAt: Date.now(), waitingForEngine: null }));
    await page.reload({ waitUntil: 'load' });
    await sees(page, fill(en.disks.run.backLeft, { to: 'Library Disk', n: 2 }));
    assert.ok(!(await words(page)).includes(fill(en.disks.run.allBack, { to: 'Library Disk', from: 'Fast SSD' })));
    await page.locator('[data-move-all="back"]').getByRole('button', { name: en.disks.run.tryAgain, exact: true }).click();
    const end = Date.now() + LONG;
    while (!sent.some((x) => x.key === 'retry') && Date.now() < end) await page.waitForTimeout(100);
    assert.deepEqual(sent.map((x) => x.key), ['retry']);
  } finally {
    await page.context().close();
  }
});
