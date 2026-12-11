// Drives the built page (core/public) through Home's downloads with no source (web/src/components/StuckLine.tsx,
// core/src/engines/stuck.ts), with every /api answer mocked by the shots harness, in Playwright. The card says how
// many in one line; its list starts hidden, opens on "Show" and stays as it was left on this device. A row's own "Look
// for another version" sends that one download's hash ONCE however often it is tapped, and "Look for other versions for
// all the stuck ones", once confirmed, sends ONE request with no hash (a second tap while it is out sends nothing).
// Paused: no button anywhere, the rows say why; paused from another device in between: the toast says to resume first.
// And what the owner saw on Nov 23: the speed line never says "slow because of sources" beside a fast speed, the
// question says the card's own count ("15 of the 16") and why the rest get no search, and a row says when its own
// automatic search is due. docs/STATE-MACHINES.md 2.20. English at 412 x 915. Made-up titles
// (tools/shots/fixtures/library.mjs).
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { busyQueue } from '../fixtures/library.mjs';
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

/**
 * Home with the film and an episode of the busy queue, Core's no-source view of them (the film three days with no full
 * copy), and the search's answer held until `release()` (so the test can tap again while it is out). Every request's
 * body is kept in `bodies` (null: the button for all, which sends none).
 */
const MB = 1024 ** 2;
const H = 3_600_000;
/** Core's answer (core/src/engines/stuck.ts `stuckView`): `searchable` and the numbers of `left` add up to `count`. */
const viewOf = (o) => ({ count: 1, rows: [], searchable: 1, left: {}, jobs: 0, slowUnder: MB, lastPass: null, autoInMs: null, replaced: 0, ...o });

function homeWith(answer, over = {}) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  const q = busyQueue();
  const film = q.items.find((i) => i.id === 'movie-2');
  const ep = q.items.find((i) => i.id === 'tv-12');
  const rows = [
    { hash: film.hash, since: now - 3 * 86_400_000 - H, triedMs: 70 * H, long: true, progress: 0.08, size: 9.1e9, autoInMs: 2 * H },
    { hash: ep.hash, since: now - 5 * H, triedMs: 5 * H, long: false, progress: 0.31, autoInMs: 20 * H },
  ];
  const view = viewOf({ count: 2, searchable: 2, rows, ...over });
  // `speed`: the total qBittorrent gives at this moment (Home reads it every 5 seconds); a test changes it between reads.
  const h = { posts: 0, bodies: [], release: null, view, speed: 0.2 * MB, now };
  const search = (req) => {
    h.posts++;
    h.bodies.push(req.body ?? null);
    const asked = req.body?.hashes ?? null;
    return new Promise((resolve) => {
      h.release = () => {
        h.release = null;
        // Saved on the Mac: the rows asked for now say a search is under way.
        const mine = (r) => !r.left && (!asked || asked.includes(r.hash));
        const n = h.view.rows.filter(mine).length;
        h.view = { ...h.view, jobs: h.view.jobs + n, searchable: h.view.searchable - n, left: { ...h.view.left, job: (h.view.left.job ?? 0) + n }, rows: h.view.rows.map((r) => (mine(r) ? { ...r, job: 'search', left: 'job', autoInMs: null } : r)) };
        resolve(answer);
      };
    });
  };
  mocks = createMocks(layer(baseFixtures(ctx), { '/api/activity': () => ({ ...q, downloadSpeed: h.speed }), '/api/downloads/stuck': () => h.view, '/api/downloads/paused': () => ({ paused: !!h.paused }), 'POST /api/downloads/stuck/search': search }), ctx);
  return { h, film, ep };
}

async function newTab(keep, { open = true } = {}) {
  const context = keep(await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true }));
  await context.addInitScript((o) => {
    localStorage.setItem('cineharbor.lang', 'en');
    // The list as the owner left it on this device; set once, so a reload reads what the page saved since.
    if (o && !sessionStorage.getItem('set')) {
      localStorage.setItem('cineharbor.stuckOpen', '1');
      sessionStorage.setItem('set', '1');
    }
  }, open);
  const page = await context.newPage();
  await page.goto(`${server.url}/`, { waitUntil: 'load' });
  await onPage(page, 'home');
  return page;
}

const words = (s, o = {}) => Object.entries(o).reduce((a, [k, v]) => a.replaceAll(`{{${k}}}`, String(v)), s);
const okIn = (page) => page.locator('[role="alertdialog"]').getByRole('button', { name: en.common.ok });

drive('the card says how many wait for a source, the cards how long, and the speed line why it is slow', async (keep) => {
  const { film } = homeWith({ ok: true, queued: 1, already: 0 });
  const page = await newTab(keep);
  assert.ok(await until(() => page.getByText(words(en.stuck.title, { n: 2 })).isVisible()), 'the line');
  const card = page.locator('main li[data-hash]', { hasText: film.title });
  assert.ok(await until(() => card.getByText(words(en.stuck.noCopy, { days: 3 })).isVisible()), 'the card says three days');
  assert.ok(await page.getByText(en.stuck.speedSlow).isVisible(), 'the speed line says why');
});

drive('the list starts hidden, opens on "Show", and stays as it was left when the page is opened again', async (keep) => {
  const { film } = homeWith(null);
  const page = await newTab(keep, { open: false });
  const stuck = page.locator('[data-stuck]');
  assert.ok(await until(() => stuck.getByText(words(en.stuck.title, { n: 2 })).isVisible()));
  assert.equal(await stuck.locator('[data-stuck-row]').count(), 0, 'hidden at first');
  assert.equal(await page.getByRole('button', { name: en.stuck.searchAll }).count(), 0);
  await stuck.getByRole('button', { name: en.stuck.show }).click();
  assert.ok(await until(async () => (await stuck.locator('[data-stuck-row]').count()) === 2), 'two rows');
  const row = stuck.locator(`[data-stuck-row="${film.hash}"]`);
  const text = await row.innerText();
  for (const part of [film.title, '8%', '9.1 GB', words(en.stuck.row.days, { n: 3 }), words(en.stuck.row.autoHours, { n: 2 })]) assert.ok(text.includes(part), `${part} in: ${text}`);
  await page.reload({ waitUntil: 'load' });
  assert.ok(await until(async () => (await stuck.locator('[data-stuck-row]').count()) === 2), 'still shown after the page is opened again');
  await stuck.getByRole('button', { name: en.stuck.hide }).click();
  await page.reload({ waitUntil: 'load' });
  assert.ok(await until(() => stuck.getByRole('button', { name: en.stuck.show }).isVisible()));
  assert.equal(await stuck.locator('[data-stuck-row]').count(), 0, 'hidden again, as left');
});

drive("a row's own \"Look for another version\" sends that one download's hash once, however often it is tapped, and the row then says it is looking", async (keep) => {
  const { h, film, ep } = homeWith({ ok: true, queued: 1, already: 0 });
  const page = await newTab(keep);
  const button = page.locator(`[data-stuck-one="${film.hash}"]`);
  assert.ok(await until(() => button.isVisible()));
  // Two quick taps: one question.
  await button.click();
  await button.click({ force: true }).catch(() => {});
  const dialog = page.locator('[role="alertdialog"]');
  assert.ok(await until(() => dialog.isVisible()));
  assert.equal(await dialog.count(), 1);
  const asked = (await dialog.locator('p').first().innerText()).replace(/[⁨⁩]/g, '');
  assert.ok(asked.includes(words(en.stuck.searchOneConfirm, { title: film.title })), asked);
  assert.ok(asked.includes(en.stuck.searchOneStays), asked);
  await okIn(page).click();
  assert.ok(await until(async () => h.posts === 1));
  // Out: the row's button is off; more taps send nothing.
  assert.ok(await until(() => button.isDisabled()));
  await button.click({ force: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.posts, 1);
  assert.deepEqual(h.bodies, [{ hashes: [film.hash] }], 'that one hash, and nothing for the other row');
  h.release();
  assert.ok(await until(() => page.getByText(en.stuck.queuedOne).isVisible()), 'the toast');
  const row = page.locator(`[data-stuck-row="${film.hash}"]`);
  assert.ok(await until(() => row.getByText(en.stuck.job.search).isVisible()), 'the row says it is looking');
  assert.equal(await row.getByRole('button', { name: en.stuck.searchOne }).count(), 0, 'and offers no second search');
  assert.ok(await page.locator(`[data-stuck-one="${ep.hash}"]`).isVisible(), 'the other row still has its button');
});

drive('one confirmed tap on the button for all sends one search with no hash; a second tap while it is out sends nothing', async (keep) => {
  const { h, film } = homeWith({ ok: true, queued: 2, already: 0 });
  const page = await newTab(keep);
  const button = page.getByRole('button', { name: en.stuck.searchAll });
  assert.ok(await until(() => button.isVisible()));
  await button.click();
  await okIn(page).click();
  assert.ok(await until(async () => h.posts === 1));
  // Out: the button is off (it reads "Starting…"); a tap on it asks nothing.
  const busy = page.getByRole('button', { name: en.stuck.searching });
  assert.ok(await until(() => busy.isDisabled()));
  await busy.click({ force: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.posts, 1);
  assert.deepEqual(h.bodies, [null], 'the button for all names no download');
  h.release();
  assert.ok(await until(() => page.getByText(words(en.stuck.queued, { n: 2 })).isVisible()), 'the toast');
  const card = page.locator('main li[data-hash]', { hasText: film.title });
  assert.ok(await until(() => card.getByText(en.stuck.job.search, { exact: false }).isVisible()), 'the card says it is looking');
});

drive('while downloads are paused there is no search button anywhere, and the rows that could be searched for say why', async (keep) => {
  const { h, film } = homeWith(null);
  h.paused = true;
  const page = await newTab(keep);
  const row = page.locator(`[data-stuck-row="${film.hash}"]`);
  assert.ok(await until(() => row.getByText(en.stuck.row.paused).isVisible()));
  assert.equal(await page.locator('[data-stuck-one]').count(), 0);
  assert.equal(await page.getByRole('button', { name: en.stuck.searchAll }).count(), 0);
  assert.equal(await page.locator('[data-stuck-row]', { hasText: en.stuck.row.paused }).count(), 2);
});

drive('paused from another device meanwhile: the toast says to resume first', async (keep) => {
  homeWith(null);
  const now = Date.now();
  const q = busyQueue();
  const hashOf = (id) => q.items.find((i) => i.id === id).hash;
  mocks = createMocks(layer(baseFixtures({ lang: 'en', width: 412, now }), {
    '/api/activity': { ...q, downloadSpeed: 0 },
    '/api/downloads/stuck': viewOf({ count: 1, rows: [{ hash: hashOf('movie-2'), since: now - 2 * 86_400_000, triedMs: 50 * H, long: true }], slowUnder: null }),
    'POST /api/downloads/stuck/search': reply(409, { error: 'downloads_paused' }),
  }), { lang: 'en', width: 412, now });
  const page = await newTab(keep);
  const button = page.locator(`[data-stuck-one="${hashOf('movie-2')}"]`);
  assert.ok(await until(() => button.isVisible()));
  await button.click();
  await okIn(page).click();
  assert.ok(await until(() => page.getByText(en.stuck.paused).isVisible()));
});

drive('a row that is no longer waiting when the tap reaches the Mac: the toast says so, and the list is read again', async (keep) => {
  const now = Date.now();
  const q = busyQueue();
  const film = q.items.find((i) => i.id === 'movie-2');
  let gone = false;
  mocks = createMocks(layer(baseFixtures({ lang: 'en', width: 412, now }), {
    '/api/activity': { ...q, downloadSpeed: 0 },
    '/api/downloads/stuck': () => (gone ? viewOf({ count: 0, searchable: 0 }) : viewOf({ count: 1, rows: [{ hash: film.hash, since: now - 2 * 86_400_000, triedMs: 50 * H, long: true }] })),
    'POST /api/downloads/stuck/search': () => ((gone = true), reply(409, { error: 'not_stuck' })),
  }), { lang: 'en', width: 412, now });
  const page = await newTab(keep);
  await page.locator(`[data-stuck-one="${film.hash}"]`).click();
  await okIn(page).click();
  assert.ok(await until(() => page.getByText(en.stuck.notStuck).isVisible()));
  assert.ok(await until(async () => (await page.locator('[data-stuck]').count()) === 0), 'the line left by itself');
});

// --- The owner's Home of Nov 23.

const speedLine = (page) => page.locator('main p', { hasText: '↓' }).first();

drive('"slow because most downloads have no source" is said only beside a slow speed: the speed changes between two reads and the words follow it, Core\'s verdict unchanged', async (keep) => {
  const { h } = homeWith(null);
  const page = await newTab(keep);
  const why = page.locator('[data-stuck-slow]');
  assert.ok(await until(() => why.isVisible()), 'slow (0.2 MB/s): the line says why');
  assert.match(await speedLine(page).innerText(), /205 KB\/s/);
  // Sources came back. Core's verdict is the last round's (it says slow for minutes more); Home reads the speed again.
  h.speed = 78.2 * MB;
  assert.ok(await until(async () => (await speedLine(page).innerText()).includes('78.2 MB/s')), 'the new speed is on the line');
  // The very line that says 78.2 MB/s does not say it is slow.
  assert.doesNotMatch(await speedLine(page).innerText(), new RegExp(en.stuck.speedSlow));
  assert.equal(await why.count(), 0);
  // The card under it still counts the waiting downloads: only the contradiction is gone.
  assert.ok(await page.getByText(words(en.stuck.title, { n: 2 })).isVisible());
  // Slow again while the verdict still stands: said again.
  h.speed = 0.3 * MB;
  assert.ok(await until(() => why.isVisible()), 'slow again: said again');
});

drive('the card and the question say one count: 16 wait, the question asks about 15 of the 16 and says why one gets no search', async (keep) => {
  const { h } = homeWith({ ok: true, queued: 15, already: 0 }, { count: 16, searchable: 15, left: { pack: 1 } });
  const page = await newTab(keep);
  assert.ok(await until(() => page.getByText(words(en.stuck.title, { n: 16 })).isVisible()), 'the card says 16');
  await page.getByRole('button', { name: en.stuck.searchAll }).click();
  const dialog = page.locator('[role="alertdialog"]');
  assert.ok(await until(() => dialog.isVisible()));
  const asked = await dialog.locator('p').first().innerText();
  assert.ok(asked.includes(words(en.stuck.searchSomeConfirm, { n: 15, all: 16 })), `both numbers: ${asked}`);
  assert.ok(asked.includes(words(en.stuck.left.pack, { n: 1 })), `the reason: ${asked}`);
  assert.ok(asked.includes(en.stuck.searchStays), 'what happens to the old ones');
  // Every number in the question is one of Core's three.
  assert.deepEqual([...asked.matchAll(/\d+/g)].map((m) => Number(m[0])), [15, 16, 1]);
  // The card behind the question still says 16.
  assert.ok(await page.getByText(words(en.stuck.title, { n: 16 })).isVisible());
  await okIn(page).click();
  assert.ok(await until(async () => h.posts === 1));
  h.release();
  assert.ok(await until(() => page.getByText(words(en.stuck.queued, { n: 15 })).isVisible()), 'the toast says the 15 the question named');
});

drive('with every waiting download searched for, the question says the same single number as the card', async (keep) => {
  homeWith(null, { count: 3, searchable: 3 });
  const page = await newTab(keep);
  assert.ok(await until(() => page.getByText(words(en.stuck.title, { n: 3 })).isVisible()));
  await page.getByRole('button', { name: en.stuck.searchAll }).click();
  const dialog = page.locator('[role="alertdialog"]');
  assert.ok(await until(() => dialog.isVisible()));
  const asked = await dialog.locator('p').first().innerText();
  assert.ok(asked.includes(words(en.stuck.searchAllConfirm, { n: 3 })), asked);
  assert.deepEqual([...asked.matchAll(/\d+/g)].map((m) => Number(m[0])), [3]);
});

drive('none of them gets a search now: no button, and each row says why', async (keep) => {
  const { h, film, ep } = homeWith(null);
  h.view = { ...h.view, searchable: 0, left: { tapped: 1, pack: 1 }, rows: [{ ...h.view.rows[0], left: 'tapped', autoInMs: null }, { ...h.view.rows[1], left: 'pack', autoInMs: null }] };
  const page = await newTab(keep);
  assert.ok(await until(() => page.locator(`[data-stuck-row="${film.hash}"]`).getByText(en.stuck.row.tapped).isVisible()));
  assert.ok(await page.locator(`[data-stuck-row="${ep.hash}"]`).getByText(en.stuck.row.pack).isVisible());
  assert.equal(await page.locator('[data-stuck-one]').count(), 0);
  assert.equal(await page.getByRole('button', { name: en.stuck.searchAll }).count(), 0);
});
