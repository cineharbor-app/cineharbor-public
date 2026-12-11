// Drives the built page (core/public) from Home's "Copying the library to …" bar to Settings (web/src/landon.ts,
// web/src/pages/SettingsPage.tsx), with every /api answer mocked by the shots harness, in Playwright. The owner, Nov 23:
// the bar opened Settings at a different wrong place each time — the page was scrolled once, 0.4 s after it opened, and
// the cards above "Move library to another disk" drew when their answers came, after the scroll, and pushed it away.
// Here every answer of Settings arrives late (0.6 to 2.4 s, each card its own), as away from home.
// English at 412 x 915. Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, disks, mainDisk } from '../fixtures/base.mjs';
import { job, row } from '../fixtures/diskerase.mjs';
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
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** A library copy that runs (GET /api/library-move, core/src/system/migrate.ts status()). */
const copy = (now) => ({
  phase: 'copying', sourceName: 'Library Disk', targetName: 'New Disk', totalBytes: 9.1e12, copiedBytes: 3.9e12, rateBps: 142e6,
  startedAt: new Date(now - 8 * 3600e3).toISOString(), pass: 1,
  current: { name: 'Library Disk', mount: '/Volumes/Library Disk', fsType: 'apfs', usedBytes: 9.1e12, hardlinks: true }, targets: [],
});
/** A tall Library disks card: two library disks and three disks that could be added. */
const tallDisks = () =>
  disks({
    disks: [mainDisk(), mainDisk({ slug: 'second', name: 'Second Disk', root: '/Volumes/Second Disk/CineHarbor', main: false, movies: 120, shows: 30 })],
    candidates: [row({ name: 'Spare SSD' }), row({ name: 'Spare Two', mount: '/Volumes/Spare Two' }), row({ name: 'Spare Three', mount: '/Volumes/Spare Three' })],
  });

/**
 * Home with a library copy running. Once `world.late` is set, every answer home gives takes its own time (0.6 to 2.4 s,
 * by its place in the list), so each card of Settings draws at another moment, all of them after the page opened.
 * `own`: answers of the test's own (a function gets the request; it may answer with a promise the test ends).
 */
async function openHome(keep, own = {}) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  const world = { late: false };
  const base = layer(baseFixtures(ctx), { '/api/library-move': copy(ctx.now), '/api/library-disks': tallDisks() }, own);
  const slow = Object.fromEntries(
    Object.entries(base).map(([key, value], i) => [
      key,
      async (req, c) => {
        const answer = typeof value === 'function' ? value(req, c) : value;
        if (world.late && !key.startsWith('POST ') && !(key in own)) await pause(600 + (i % 7) * 300);
        return answer;
      },
    ]),
  );
  mocks = createMocks(slow, ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = keep(await context.newPage());
  await page.goto(`${server.url}/`, { waitUntil: 'load' });
  await onPage(page, 'home');
  return { page, world };
}

const bar = (page) => page.locator('main').getByRole('link', { name: /Copying the library to/ });
/** Where the card's title stands on the screen (its top, in px from the top of the window; null: not on the page). */
/**
 * Where the card's title is drawn: read in a frame, after the page's own look of that frame (which puts the card back
 * before the frame is painted). A read between two frames can see a place that is never on the screen.
 */
const titleTop = (page) =>
  page.evaluate(
    (title) =>
      new Promise((r) =>
        requestAnimationFrame(() => {
          const h = [...document.querySelectorAll('main h2')].find((x) => x.textContent?.trim() === title);
          r(h ? Math.round(h.getBoundingClientRect().top) : null);
        }),
      ),
    en.move.title,
  );
/** On the card: its title is in the upper part of the screen, under the page's top edge. */
const landed = (top) => top !== null && top >= 0 && top <= 220;

drive('Home\'s "Copying the library to …" bar lands on "Move library to another disk" and stays there, although every card above it draws late', async (own) => {
  const { page, world } = await openHome(own);
  await bar(page).waitFor();
  world.late = true;
  await bar(page).tap();
  await onPage(page, 'settings');
  // Every late answer is in after 2.4 s; the card of the copy itself has drawn by then too.
  await page.locator('main').getByText(en.disks.addTitle, { exact: true }).waitFor();
  assert.ok(await until(async () => landed(await titleTop(page)), 8000), `the page is not on the card: its title stands at ${await titleTop(page)} px of a 915 px screen`);
  // And it stays there while the rest of the page settles (nobody touched the screen).
  const seen = [];
  for (let i = 0; i < 30; i++) {
    seen.push(await titleTop(page));
    await pause(100);
  }
  assert.ok(seen.every(landed), `the card moved away afterwards: its title stood at ${seen.join(' ')} px`);
  // The card that was asked for is the one on the screen: the copy's own words are in view.
  assert.ok(await page.locator('main').getByText(/Copying/).first().isVisible());
});

/** Three Plex folders on a disk that is gone (GET /api/library-disks/plex-gone): a tall part of the Library disks card. */
const goneLook = {
  state: 'found',
  folders: ['Movies', 'TV', 'Home videos'].map((name, i) => ({ section: String(i + 1), sectionTitle: name, kind: i === 1 ? 'show' : 'movie', folder: `/Volumes/Old Disk/CineHarbor/${name}`, disk: 'Old Disk' })),
};

drive('a card that draws after the landing is put right while nobody touches the page; once the owner scrolls, the page is his', async (own) => {
  // Two parts of the Library disks card (above the copy's card) draw when the test lets them: the Plex folders of a
  // disk that is gone (its first read waits), and the erase's record (the card reads it every 5 seconds).
  let goneArrives = () => {};
  const gone = new Promise((r) => (goneArrives = () => r(goneLook)));
  let erasing = false;
  const { page, world } = await openHome(own, {
    '/api/library-disks/plex-gone': () => gone,
    '/api/library-disks/erase': () => ({ job: erasing ? job('erasing', Date.now()) : null, pending: [], plexRemove: null }),
  });
  world.late = true;
  await bar(page).tap();
  await onPage(page, 'settings');
  await page.locator('main').getByText(en.disks.addTitle, { exact: true }).waitFor();
  assert.ok(await until(async () => landed(await titleTop(page)), 8000), `the page is not on the card (${await titleTop(page)} px)`);
  // A late part draws above the card: the card is put back in its place, by itself.
  goneArrives();
  await page.locator('main').getByText(en.disks.plexGone.title, { exact: true }).waitFor({ state: 'attached' });
  const seen = [];
  for (let i = 0; i < 15; i++) {
    seen.push(await titleTop(page));
    await pause(100);
  }
  assert.ok(seen.every(landed), `a part that drew above pushed the card away: its title stood at ${seen.join(' ')} px`);
  // The owner scrolls up a little to look at what is above.
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, -260);
  assert.ok(await until(async () => (await titleTop(page)) > 260), 'the wheel did not scroll the page');
  const mine = await titleTop(page);
  // Another part draws above (the erase's record): the page is not pulled back to the copy's card.
  erasing = true;
  await page.locator('main [data-erase-job]').waitFor({ state: 'attached', timeout: 12_000 });
  await pause(800);
  const after = await titleTop(page);
  assert.ok(after >= mine - 5, `the page was scrolled back to the card after the owner had scrolled: its title went from ${mine} to ${after} px`);
});
