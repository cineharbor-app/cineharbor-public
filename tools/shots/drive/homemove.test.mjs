// Drives the built page (core/public) through a move in Home's list (web/src/pages/HomePage.tsx `GroupMove`,
// web/src/components/QueueControls.tsx), with every /api answer mocked by the shots harness, in Playwright. Home here
// is like qBittorrent on the owner's Mac: a move is taken at once, but the list shows the old places for the first read
// after it, and Core's move answers `seen: false` (it did not see the move within its limit; core/test/queuemove.test.ts).
// A tap on "Move to top" of one download, and on the whole show's, shows the new place without leaving the page, within
// three seconds of the answer (the page reads once more two seconds after a move that was not seen; without that read the
// next one is the five-second poll); the arrows are off while the move's request is out. docs/STATE-MACHINES.md 12.8,
// 12.9. English at 412 x 915. Made-up titles (tools/shots/fixtures/library.mjs).
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { MOVIES, SHOWS, download } from '../fixtures/library.mjs';
import { onPage } from './moves.mjs';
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

/** How long a test waits for something that has no deadline of its own: far more than a busy machine ever takes. */
const LONG = 20_000;
/** The deadline of the rule itself: the new place on the screen within three seconds of the move's answer. */
const SEEN_WITHIN = 3000;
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

const hash = (n) => (n.toString(16).padStart(2, '0') + 'feed5678ab').repeat(4).slice(0, 40);

/**
 * Home with `items` in qBittorrent's queue (their hashes in order, place 1 first). A move is taken when its answer is
 * let go (`release()`); the first read of the list after it still shows the old places, as qBittorrent's list does for a
 * moment; the move answers `{ ok: true, seen: false }`. `out()` says whether a move's request is on its way.
 */
function homeWith(items) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  let real = items.map((i) => i.hash);
  let shown = [...real];
  let stale = 0;
  let waiting = null;
  const home = { moves: [], reads: 0 };
  const answer = () => {
    home.reads++;
    if (stale > 0) stale--;
    else shown = [...real];
    const list = shown.map((h, n) => ({ ...items.find((i) => i.hash === h), position: n + 1 }));
    return { downloadSpeed: 0, uploadSpeed: 0, items: list, engines: 'ok', sources: { movies: true, tv: true, torrents: true } };
  };
  const move = (req) => {
    const asked = new Set((req.body.hashes ?? [req.body.hash]).map((h) => h.toLowerCase()));
    home.moves.push({ hashes: [...asked], where: req.body.where });
    return new Promise((resolve) => {
      waiting = () => {
        const mine = real.filter((h) => asked.has(h));
        const rest = real.filter((h) => !asked.has(h));
        if (req.body.where === 'top') real = [...mine, ...rest];
        else if (req.body.where === 'bottom') real = [...rest, ...mine];
        stale = 1;
        waiting = null;
        resolve({ ok: true, seen: false });
      };
    });
  };
  mocks = createMocks(layer(baseFixtures(ctx), { '/api/activity': answer, 'POST /api/queue/move': move }), ctx);
  return {
    home,
    out: () => waiting != null,
    release: () => {
      assert.ok(waiting, 'a move is on its way');
      waiting();
    },
  };
}

async function newTab(keep) {
  const context = keep(await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true }));
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/`, { waitUntil: 'load' });
  await onPage(page, 'home');
  return page;
}

/** The cards of Home's list, top to bottom (a show's card counts once), by the first line of each. */
const order = (page) => page.locator('main div:has(> h2) + ul > li').evaluateAll((lis) => lis.map((li) => (li.textContent ?? '').trim()));
const arrows = (scope) => [en.queue.top, en.queue.up, en.queue.down, en.queue.bottom].map((name) => scope.locator(`button[title="${name}"]`).first());
const allOff = async (scope) => (await Promise.all(arrows(scope).map((b) => b.isDisabled()))).every(Boolean);
const allOn = async (scope) => (await Promise.all(arrows(scope).map((b) => b.isEnabled()))).every(Boolean);

drive('"Move to top" on one download shows its new place without leaving Home, within three seconds of the answer; its arrows are off while the move is out', async (keep) => {
  const [salt, ferry, lanterns] = MOVIES;
  const movie = (n, m) => download({ id: `movie-${n}`, queueId: n, kind: 'movie', libraryId: m.id, hash: hash(n), title: m.title, release: `${m.title.replaceAll(' ', '.')}.2024.1080p.WEB-DL-GRP`, progress: 0.2, size: 4e9, seeds: 5, speed: 1e5 });
  const h = homeWith([movie(1, salt), movie(2, ferry), movie(3, lanterns)]);
  const page = await newTab(keep);
  const card = page.locator('main div:has(> h2) + ul > li', { hasText: lanterns.title });
  await card.getByText(en.queue.position.replace('{{n}}', '3'), { exact: true }).waitFor({ timeout: LONG });

  await card.locator(`button[title="${en.queue.top}"]`).click();
  assert.ok(await until(async () => h.out() && (await allOff(card))), 'the card’s arrows are off while the move is out');
  await card.locator(`button[title="${en.queue.top}"]`).click({ force: true, timeout: 1000 }).catch(() => {});
  assert.equal(h.home.moves.length, 1, 'a second tap while the move is out sends nothing');

  const readsBefore = h.home.reads;
  h.release();
  const t0 = Date.now();
  const first = await until(async () => (await order(page))[0]?.includes(lanterns.title) && (await card.getByText(en.queue.position.replace('{{n}}', '1'), { exact: true }).count()) === 1, SEEN_WITHIN);
  const ms = Date.now() - t0;
  assert.ok(first, `the download first, "#1 in queue", within ${SEEN_WITHIN} ms of the answer (reads since the answer: ${h.home.reads - readsBefore}; the order now: ${(await order(page)).map((t) => t.slice(0, 20)).join(' | ')})`);
  // The read right after the answer still showed the old place (Home's list here is that slow): it took a second read.
  assert.ok(h.home.reads - readsBefore >= 2, `${h.home.reads - readsBefore} reads after the answer`);
  assert.ok(await allOn(card), 'the arrows are on again');
  assert.deepEqual(h.home.moves, [{ hashes: [hash(3)], where: 'top' }]);
  console.log(`one download: the new place on the screen ${ms} ms after the answer`);
});

drive('"Move to top" on a whole show shows the show first without leaving Home, within three seconds of the answer; its four arrows are off while the move is out', async (keep) => {
  const [salt] = MOVIES;
  const [, , harbor] = SHOWS;
  const items = [
    download({ id: 'movie-1', queueId: 1, kind: 'movie', libraryId: salt.id, hash: hash(1), title: salt.title, release: 'The.Salt.Road.2024.1080p.WEB-DL-GRP', progress: 0.3, size: 8e9, seeds: 9, speed: 2e5 }),
    ...[1, 2, 3, 4].map((e) =>
      download({ id: `tv-${10 + e}`, queueId: 10 + e, kind: 'tv', libraryId: harbor.id, episodeId: 5000 + e, hash: hash(10 + e), title: harbor.title, subtitle: `S01E0${e} · Episode ${e}`, release: `Harbor.Lights.S01E0${e}.1080p.WEB-DL-GRP`, progress: 0.1, size: 2e9, seeds: 4, speed: 1e5 }),
    ),
  ];
  const h = homeWith(items);
  const page = await newTab(keep);
  const show = page.locator('main div:has(> h2) + ul > li', { hasText: en.home.moveShow });
  await show.waitFor({ timeout: LONG });
  assert.ok(await until(async () => (await order(page))[0]?.includes(salt.title)), 'the film first at the start');

  await arrows(show)[0].click();
  assert.ok(await until(async () => h.out() && (await allOff(show))), 'the show’s four arrows are off while the move is out');
  await arrows(show)[1].click({ force: true, timeout: 1000 }).catch(() => {});
  assert.equal(h.home.moves.length, 1, 'a second tap while the move is out sends no second move');

  const readsBefore = h.home.reads;
  h.release();
  const t0 = Date.now();
  const first = await until(async () => (await order(page))[0]?.includes(en.home.moveShow), SEEN_WITHIN);
  const ms = Date.now() - t0;
  assert.ok(first, `the show first within ${SEEN_WITHIN} ms of the answer (reads since the answer: ${h.home.reads - readsBefore}; the order now: ${(await order(page)).map((t) => t.slice(0, 20)).join(' | ')})`);
  assert.ok(h.home.reads - readsBefore >= 2, `${h.home.reads - readsBefore} reads after the answer`);
  assert.ok(await allOn(show), 'the arrows are on again');
  assert.deepEqual(h.home.moves, [{ hashes: [11, 12, 13, 14].map(hash), where: 'top' }]);
  console.log(`whole show: the new place on the screen ${ms} ms after the answer`);
});
