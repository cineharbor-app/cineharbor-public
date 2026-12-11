// Drives the built page (core/public) through a film's disk line (web/src/components/DiskPlacement.tsx), with every
// /api answer mocked by the shots harness, in Playwright: a move tapped while the film plays on a TV comes back as a
// move that waits for that viewing (Core: LibraryDisks.move, docs/STATE-MACHINES.md 6.3 and 12.17). The line says where
// it plays, offers only "Cancel" (never a start anyway), and no other disk meanwhile; "Cancel" sends that wait's id,
// and the disks are offered again; a cancel of a wait that started meanwhile says so.
// English at 412 x 915. Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, disks, mainDisk } from '../fixtures/base.mjs';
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

/**
 * The film's page with two disks. Core's answers follow what was sent: the move tap saves a wait (the item then lists
 * it), and a cancel takes it off (`cancelAnswer`, by default ok). Every POST body is kept.
 */
async function open(cancelAnswer = null) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  const sent = [];
  let waiting = null;
  const wait = { id: 'w1731265392000', to: 'fast-ssd', tv: 'Den TV', unknown: false, at: ctx.now, starting: false };
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })] }),
      '/api/library-disks/item': () => ({ disk: 'main', moving: false, bytes: 52e9, waiting, waitEnded: null }),
      'POST /api/library-disks/move': (req) => (sent.push({ key: 'move', body: req.body }), (waiting = wait), { ok: true, waitsForTitle: { id: wait.id, tv: wait.tv, unknown: false } }),
      'POST /api/library-disks/move-wait/cancel': (req) => {
        sent.push({ key: 'cancel', body: req.body });
        if (cancelAnswer) return cancelAnswer;
        waiting = null;
        return { ok: true };
      },
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/movies/7`, { waitUntil: 'load' });
  return { page, sent };
}

/** Chooses the second disk and taps Move, then yes to the question. */
async function tapMove(page) {
  const choose = page.getByRole('combobox', { name: en.disks.moveTo, exact: true });
  await choose.waitFor({ timeout: LONG });
  await choose.selectOption('fast-ssd');
  await page.getByRole('button', { name: en.disks.move, exact: true }).click();
  const question = page.getByRole('alertdialog');
  await question.waitFor({ timeout: LONG });
  await question.getByRole('button').last().click();
}

test('a move of a film that plays on a TV comes back as waiting for that viewing: the line names the TV, offers only Cancel and no other disk; Cancel sends its id and the disks come back', { skip }, async () => {
  const { page, sent } = await open();
  try {
    await tapMove(page);
    const line = page.locator('[data-move-wait]');
    await line.waitFor({ timeout: LONG });
    const said = await words(page);
    assert.ok(said.includes(fill(en.placement.waits, { tv: 'Den TV' })), 'the line does not say it waits for the viewing on Den TV');
    assert.ok(said.includes(en.placement.waitsAfter), 'the line does not say it moves by itself afterwards');
    assert.ok(!said.includes(en.disks.moveStarted), 'it says the move started');
    // Only Cancel: a title is never moved from under a TV ("start anyway" is not offered).
    assert.deepEqual(await line.getByRole('button').allInnerTexts(), [en.placement.waitCancel]);
    assert.equal(await page.getByRole('button', { name: en.viewing.job.startAnyway, exact: true }).count(), 0);
    // No other disk is offered while it waits.
    assert.equal(await page.getByRole('combobox', { name: en.disks.moveTo, exact: true }).count(), 0);
    await line.getByRole('button', { name: en.placement.waitCancel, exact: true }).click();
    await line.waitFor({ state: 'detached', timeout: LONG });
    assert.deepEqual(sent, [
      { key: 'move', body: { kind: 'movie', ids: [7], to: 'fast-ssd' } },
      { key: 'cancel', body: { id: 'w1731265392000' } },
    ]);
    await page.getByRole('combobox', { name: en.disks.moveTo, exact: true }).waitFor({ timeout: LONG });
  } finally {
    await page.context().close();
  }
});

test('Cancel on a wait that started meanwhile says it is not waiting any more, never that it was cancelled', { skip }, async () => {
  const { page, sent } = await open(reply(409, { error: 'not_waiting' }));
  try {
    await tapMove(page);
    const line = page.locator('[data-move-wait]');
    await line.waitFor({ timeout: LONG });
    await line.getByRole('button', { name: en.placement.waitCancel, exact: true }).click();
    await page.getByText(en.placement.waitGoneNow, { exact: true }).waitFor({ timeout: LONG });
    assert.equal(sent.at(-1).key, 'cancel');
  } finally {
    await page.context().close();
  }
});
