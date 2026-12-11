// Drives the built page (core/public) through the card "Punctuation in Hebrew subtitles" in Settings
// (web/src/components/SubtitleMarks.tsx), with every /api answer mocked by the shots harness, in Playwright: the
// switch asks first and "Cancel" changes nothing at home; the confirmed switch is sent once and the card follows the
// pass at home (how far it is, why it waits, done); "Mark again" asks nothing; a switch whose answer was lost says so
// and shows what home holds.
// docs/STATE-MACHINES.md 9.22. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, reply } from '../mocks.mjs';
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

const M = en.subs.marks;
const words = (text, values) => text.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(values[k]));

/** A Core that keeps the mode and a pass, as routes/submarks.ts does: a switch to the mode it has changes nothing. */
function fakeCore() {
  const c = { mode: 'wrap', phase: 'idle', done: null, total: null, waiting: null, last: { at: Date.now() - 3600e3, listed: 1291, files: 1284, skipped: 0, away: 0, failed: 0, later: 0 }, posts: [], lose: false };
  const view = () => ({ mode: c.mode, phase: c.phase, done: c.done, total: c.total, waiting: c.waiting, last: c.phase === 'idle' ? c.last : null });
  const answers = {
    '/api/subtitles/marks': () => view(),
    'POST /api/subtitles/marks': ({ body }) => {
      const mode = body?.mode;
      c.posts.push(mode);
      const already = c.mode === mode;
      if (!already) Object.assign(c, { mode, phase: 'running', done: 0, total: null, waiting: null });
      if (c.lose) {
        c.lose = false;
        return reply(502, 'Bad Gateway');
      }
      return { ok: true, ...(already ? { already: true } : {}), ...view() };
    },
  };
  return { c, answers };
}

async function open(answers) {
  const now = Date.now();
  mocks = createMocks({ ...baseFixtures({ lang: 'en', now }), ...answers }, { now, lang: 'en' });
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  await page.locator('[data-marks]').waitFor({ timeout: 15_000 });
  await page.locator('[data-marks]').scrollIntoViewIfNeeded();
  return page;
}
const card = (page) => page.locator('[data-marks]');
const says = (page, text) => card(page).getByText(text).first().waitFor({ timeout: 15_000 });
const tap = async (page, label) => {
  const b = page.getByRole('button', { name: label, exact: true });
  await b.waitFor({ timeout: 10_000 });
  await b.click();
};

test('the switch asks first, with what will happen on the TV; "Cancel" sends nothing home and the card stays as it was', { skip }, async () => {
  const { c, answers } = fakeCore();
  const page = await open(answers);
  try {
    await says(page, M.about);
    await says(page, words(M.done, { n: 1284 }));
    // With nothing skipped the second sentence is not shown.
    assert.equal(await card(page).getByText(/were not changed/).count(), 0);
    await tap(page, M.off);
    await page.getByText(M.offConfirm).waitFor({ timeout: 10_000 });
    await tap(page, en.common.cancel);
    await page.getByText(M.offConfirm).waitFor({ state: 'detached', timeout: 10_000 });
    assert.deepEqual(c.posts, []);
    assert.equal(await card(page).getAttribute('data-marks'), 'wrap-idle');
  } finally {
    await page.context().close();
  }
});

test('the confirmed switch is sent once; the card then follows the pass at home: reading the list, a list that cannot be read, how many files of how many, why it waits, and done; "Mark again" asks no question', { skip }, async () => {
  const { c, answers } = fakeCore();
  const page = await open(answers);
  try {
    await tap(page, M.off);
    await tap(page, M.offYes);
    await says(page, M.aboutOff);
    await says(page, M.preparing);
    assert.deepEqual(c.posts, ['off']);
    // Home goes on with the pass; the card's own poll shows it.
    // The list cannot be read: said in plain words, and no "Reading the list…" beside it.
    Object.assign(c, { waiting: 'list' });
    await says(page, M.waiting.list);
    assert.equal(await card(page).getByText(M.preparing).count(), 0);
    Object.assign(c, { done: 880, total: 1327, waiting: 'viewing' });
    await says(page, words(M.progressOff, { done: 880, total: 1327 }));
    await says(page, M.waiting.viewing);
    Object.assign(c, { phase: 'idle', done: null, total: null, waiting: null, last: { at: Date.now(), listed: 1327, files: 1320, skipped: 7, away: 0, failed: 0, later: 0 } });
    await says(page, words(M.doneOff, { n: 1320 }));
    await says(page, words(M.skipped, { skipped: 7 }));
    // Back on: one tap, no question.
    await tap(page, M.on);
    await says(page, M.about);
    assert.deepEqual(c.posts, ['off', 'wrap']);
    assert.equal(await page.getByText(M.offConfirm).count(), 0);
    Object.assign(c, { done: 3, total: 1327 });
    await says(page, words(M.progress, { done: 3, total: 1327 }));
  } finally {
    await page.context().close();
  }
});

test('a switch whose answer was lost says no answer came from home, and the card shows what home holds: the marks are being taken out', { skip }, async () => {
  const { c, answers } = fakeCore();
  c.lose = true;
  const page = await open(answers);
  try {
    await tap(page, M.off);
    await tap(page, M.offYes);
    await says(page, M.saveNoAnswer);
    await says(page, M.aboutOff);
    assert.equal(await card(page).getAttribute('data-marks'), 'off-running');
    // The button offers the way back, not the same switch again.
    assert.equal(await card(page).getByRole('button', { name: M.on, exact: true }).count(), 1);
    assert.deepEqual(c.posts, ['off']);
  } finally {
    await page.context().close();
  }
});
