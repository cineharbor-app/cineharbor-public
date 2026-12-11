// Drives the rules editor of Settings (web/src/components/RulesEditor.tsx) on the built page (core/public), with every
// /api answer mocked by the shots harness, in Playwright: the row of original languages not downloaded automatically.
// Its plain rules (which chip is on, what a tap does) are tested in core/test/languagegroups.test.ts; these guard
// what only a browser shows: what a save sends, on a Core that knows the rule and on one from before it
// (docs/STATE-MACHINES.md 13.16). English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, rules, settings } from '../fixtures/base.mjs';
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

/** How long a test waits for something it expects to happen: far more than a busy machine ever takes. */
const LONG = 20_000;
async function until(ok, ms = LONG) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

const copy = (v) => JSON.parse(JSON.stringify(v));
/** The rules as a Core from before the language rule answers them: no `excludedLanguages` at all. */
function fromBefore(r) {
  const c = copy(r);
  delete c.movies.excludedLanguages;
  delete c.tv.excludedLanguages;
  return c;
}

/**
 * Settings in a tab of its own, its stored rules `stored`. Every save of the rules is kept (`saves`) and answered as
 * Core does: the rules stored, without `expected`.
 */
async function open(stored) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  const saves = [];
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/settings': { ...settings('en'), rules: stored },
      'PUT /api/rules': (req) => {
        saves.push(req.body);
        const { expected, ...r } = req.body;
        return r;
      },
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  return { page, saves };
}

/** A language chip by its English label: the films' first, then the shows'. */
const chip = (page, label, kind) => page.locator('main').getByRole('button', { name: label, exact: true }).nth(kind === 'movies' ? 0 : 1);
const isOn = async (c) => (await c.getAttribute('class')).includes('border-accent');
async function save(page, saves) {
  const n = saves.length;
  // Right after a save the button reads "✓ Saved" for a moment: it is the same button.
  const label = new RegExp(`^(${en.rules.save}|✓ ${en.rules.saved})$`);
  await page.locator('main').getByRole('button', { name: label }).click();
  assert.ok(await until(() => saves.length === n + 1), 'the save was not sent');
  return saves[n];
}

function drive(name, fn) {
  test(name, { skip }, async () => {
    let page = null;
    try {
      await fn((h) => ((page = h.page), h));
    } finally {
      await page?.context().close().catch(() => {});
    }
  });
}

drive('a tap on a language chip puts all its codes in or takes them all out; codes of no chip stay through the save', async (keep) => {
  const stored = copy(rules);
  stored.movies.excludedLanguages = ['sv', 'zh', 'cn'];
  stored.tv.excludedLanguages = ['hi'];
  const { page, saves } = keep(await open(stored));
  const chinese = chip(page, 'Chinese', 'movies');
  await chinese.waitFor({ timeout: LONG });
  assert.equal(await isOn(chinese), true, 'both Chinese codes are stored: on');
  // One of the eleven Indian codes stored is not "Indian languages".
  assert.equal(await isOn(chip(page, 'Indian languages', 'tv')), false);
  await chinese.click();
  await chip(page, 'Indian languages', 'tv').click();
  assert.equal(await isOn(chinese), false);
  assert.equal(await isOn(chip(page, 'Indian languages', 'tv')), true);
  const sent = await save(page, saves);
  assert.deepEqual(sent.movies.excludedLanguages, ['sv']);
  assert.deepEqual(sent.tv.excludedLanguages, ['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'or', 'as']);
  assert.deepEqual(sent.expected.movies.excludedLanguages, ['sv', 'zh', 'cn'], 'expected: the rules the draft began from');
  // The answer is the draft's base now: a second save begins from it.
  const again = await save(page, saves);
  assert.deepEqual(again.expected.movies.excludedLanguages, ['sv']);
});

drive('on a Core from before the language rule every language chip is off and cannot be tapped, and a save sends no list', async (keep) => {
  const { page, saves } = keep(await open(fromBefore(rules)));
  const chinese = chip(page, 'Chinese', 'movies');
  await chinese.waitFor({ timeout: LONG });
  for (const kind of ['movies', 'tv']) {
    for (const g of ['Chinese', 'Indian languages', 'Filipino']) {
      const c = chip(page, g, kind);
      assert.equal(await isOn(c), false, `${kind} ${g}`);
      assert.equal(await c.isDisabled(), true, `${kind} ${g}`);
    }
  }
  await chinese.click({ force: true });
  // The other rules are still saved.
  const rating = page.locator('main input[type=number]').first();
  await rating.fill('7.2');
  const sent = await save(page, saves);
  assert.equal(sent.movies.minImdbRating, 7.2);
  for (const r of [sent, sent.expected]) {
    assert.equal('excludedLanguages' in r.movies, false);
    assert.equal('excludedLanguages' in r.tv, false);
  }
});
