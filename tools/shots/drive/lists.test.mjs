// Drives the built page (core/public) through the filter by original language on the Movies list
// (web/src/pages/MediaPage.tsx, web/src/langfilter.ts), with every /api answer mocked by the shots harness, in
// Playwright: a language chosen shows only its titles and says how many of how many; the choice stays while a title
// is opened, removed and the list comes back; "Show all" gives the whole list back; an app opened again shows the
// whole list. docs/STATE-MACHINES.md 12.18. English at 412 x 915. Made-up films (tools/shots/fixtures/library.mjs).
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { MORE_MOVIES, mixedMovieList, movieDetail } from '../fixtures/library.mjs';
import { onPage, toPage } from './moves.mjs';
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

/** Runs a driving test and always closes its browser context. */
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

const CANTONESE = MORE_MOVIES.filter((m) => m.lang === 'cn').map((m) => m.title).sort();
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));

/**
 * The Movies list with the made-up films in several languages. `remove(title)` takes a film out of what home
 * answers from then on, as a removal from the library does.
 */
function answers(first = mixedMovieList()) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  let list = first;
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/library/movie': () => list,
      ...Object.fromEntries(MORE_MOVIES.map((m) => [`/api/movie/${m.id}`, movieDetail(now, m.id)])),
    }),
    ctx,
  );
  return { remove: (title) => (list = list.filter((i) => i.title !== title)), total: () => list.length };
}

/** A new tab on the Movies list; in the browser `context` when given (the same browser, its storage kept). */
async function newTab(keep, context) {
  if (!context) {
    context = keep(await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true }));
    await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  }
  const page = await context.newPage();
  await page.goto(`${server.url}/movies`, { waitUntil: 'load' });
  await onPage(page, 'movies');
  return page;
}

const languageSelect = (page) => page.getByRole('combobox', { name: en.media.lang.label });
/** The titles of the cards on the screen, in order of their names. */
const cards = (page) => page.locator('main article h3').allInnerTexts().then((t) => t.map((x) => x.trim()).sort());
const line = (page, shown, total) => page.getByText(fill(en.media.lang.shown, { shown, total }), { exact: true });

drive('a language chosen shows only its titles and counts them; it stays while a title is opened, removed and the list comes back; "Show all" gives the whole list back', async (keep) => {
  const home = answers();
  const page = await newTab(keep);
  const all = home.total();
  assert.ok(await until(async () => (await cards(page)).length === all), 'the whole list at first');
  assert.equal(await line(page, all, all).count(), 0, 'no line while nothing is hidden');

  await languageSelect(page).selectOption('lang:cn');
  assert.ok(await until(async () => JSON.stringify(await cards(page)) === JSON.stringify(CANTONESE)), `only the Cantonese films: ${await cards(page)}`);
  await line(page, CANTONESE.length, all).waitFor({ timeout: LONG });

  // Opened, then removed from the library, and back to the list: still Cantonese, one film fewer.
  await page.locator('main article h3 a', { hasText: CANTONESE[0] }).click();
  await page.waitForURL(/\/movies\/\d+$/, { timeout: LONG });
  // The title's own page on the screen (its name, in English or in Hebrew): the list has left the screen.
  const film = MORE_MOVIES.find((m) => m.title === CANTONESE[0]);
  await page.locator('main h1').filter({ hasText: new RegExp(`${film.title}|${film.titleHe}`) }).first().waitFor({ timeout: LONG });
  home.remove(CANTONESE[0]);
  const since = mocks.calls.length;
  await page.goBack();
  await onPage(page, 'movies');
  assert.ok(
    await until(async () => JSON.stringify(await cards(page)) === JSON.stringify(CANTONESE.slice(1))),
    `still only Cantonese, one fewer: ${await cards(page)}; asked of home since the removal: ${mocks.calls.slice(since).join(', ')}`,
  );
  assert.equal(await languageSelect(page).inputValue(), 'lang:cn');
  await line(page, CANTONESE.length - 1, all - 1).waitFor({ timeout: LONG });

  await page.getByRole('button', { name: en.media.showAll, exact: true }).click();
  assert.ok(await until(async () => (await cards(page)).length === all - 1), 'the whole list again');
  assert.equal(await languageSelect(page).inputValue(), 'all');
  assert.equal(await page.getByText(fill(en.media.lang.shown, { shown: all - 1, total: all - 1 })).count(), 0, 'no line once nothing is hidden');
});

drive('the language chosen is kept for the visit only: the app opened again shows the whole list', async (keep) => {
  const home = answers();
  const first = await newTab(keep);
  await languageSelect(first).selectOption('rule');
  assert.ok(await until(async () => (await cards(first)).length === MORE_MOVIES.filter((m) => m.lang === 'zh' || m.lang === 'cn').length));
  // The app closed and opened again in the same browser (a new tab): the choice was in the old tab's visit only.
  await first.close();
  const again = await newTab(keep, first.context());
  assert.ok(await until(async () => (await cards(again)).length === home.total()), 'the whole list in a new visit');
  assert.equal(await languageSelect(again).inputValue(), 'all');
});

drive('a move to TV Shows and straight back, before the TV list came, keeps the language chosen on Movies (each list has its own)', async (keep) => {
  answers();
  const page = await newTab(keep);
  // French chosen on TV Shows first (one show of the made-up library is French; no film is).
  await toPage(page, 'tv');
  await languageSelect(page).selectOption('lang:fr');
  await line(page, 1, 3).waitFor({ timeout: LONG });
  await toPage(page, 'movies');
  await languageSelect(page).selectOption('lang:cn');
  assert.ok(await until(async () => JSON.stringify(await cards(page)) === JSON.stringify(CANTONESE)));
  // The TV list is held on its way from now on: the page goes there and comes back while it has not come.
  let held = 0;
  await page.route('**/api/library/tv', () => void held++);
  await toPage(page, 'tv');
  assert.ok(await until(async () => held > 0), 'the TV list was asked for');
  await toPage(page, 'movies');
  assert.ok(await until(async () => JSON.stringify(await cards(page)) === JSON.stringify(CANTONESE)), `still only Cantonese: ${await cards(page)}`);
  assert.equal(await languageSelect(page).inputValue(), 'lang:cn');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('cineharbor.lang.movie')), 'lang:cn');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('cineharbor.lang.tv')), 'lang:fr');
});

/** The status chips above the list: each ends with its number in brackets. */
const chips = (page) => page.locator('main button', { hasText: /\(\d+\)$/ });

drive('while a language is chosen, the number on each status chip is the number of titles a tap on it shows', async (keep) => {
  const home = answers();
  const page = await newTab(keep);
  await languageSelect(page).selectOption('rule');
  const inRule = MORE_MOVIES.filter((m) => m.lang === 'zh' || m.lang === 'cn').length;
  await line(page, inRule, home.total()).waitFor({ timeout: LONG });
  const n = await chips(page).count();
  assert.ok(n >= 4, `the status chips are on the screen: ${n}`);
  let counted = 0;
  for (let i = 0; i < n; i++) {
    const chip = chips(page).nth(i);
    const text = (await chip.innerText()).trim();
    const want = Number(/\((\d+)\)$/.exec(text)[1]);
    await chip.click();
    assert.ok(await until(async () => (await cards(page)).length === want), `"${text}" shows ${(await cards(page)).length} titles`);
    counted = Math.max(counted, want);
  }
  // The largest chip is "all" of the chosen languages, never of the whole list.
  assert.equal(counted, inRule, 'the chips count within the chosen languages');
});

drive('a list with no original language on any title (a Core from before) shows no language choice and no count line', async (keep) => {
  const plain = mixedMovieList().map(({ originalLanguage, ...m }) => m);
  answers(plain);
  const page = await newTab(keep);
  assert.ok(await until(async () => (await cards(page)).length === plain.length), 'the whole list');
  assert.equal(await languageSelect(page).count(), 0, 'no language choice');
  assert.equal(await page.getByText(/^Showing \d+ of \d+/).count(), 0, 'no count line');
});
