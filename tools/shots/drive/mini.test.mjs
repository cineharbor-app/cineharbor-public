// Drives the built page (core/public) through the mini player's open controls: a tap on the name or the picture of
// what plays closes the controls and opens the title's page (web/src/components/MiniPlayer.tsx, `toPage`), through
// the Back helper's one way of leaving a place (web/src/overlayback.ts `leave`; docs/STATE-MACHINES.md 14.4). Every
// /api answer is mocked by the shots harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, APPLE_TV } from '../fixtures/base.mjs';
import { MOVIES, SHOWS, busyQueue } from '../fixtures/library.mjs';
import { playing } from '../states/player.mjs';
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
/** Waits a little to be sure something does NOT happen. */
const aMoment = () => new Promise((r) => setTimeout(r, 600));

function drive(name, fn) {
  test(name, { skip }, async () => {
    const pages = [];
    try {
      await fn((h) => (pages.push(h.page), h));
    } finally {
      for (const p of pages) await p.context().close().catch(() => {});
    }
  });
}

/** A new tab (English, a phone that takes touch) on `route`, with the calm install's answers and `nowPlaying` playing. */
async function open(route, nowPlaying, more = {}, height = 915) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  mocks = createMocks(layer(baseFixtures(ctx), { '/api/tvs/now': [nowPlaying(now)] }, more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, mocks };
}

// What plays, as GET /api/tvs/now sends it (core/src/tv/remote.ts): the episode of the shots' fixture (S03E04 of the
// first show), with its page; a film with its page; a film the library does not hold (no page).
const SHOW = SHOWS[0];
const FILM = MOVIES[0];
const episode = (now) => ({ ...playing(now), href: `/tv/${SHOW.id}?season=3&episode=4` });
const film = (now) => ({ ...playing(now), ratingKey: '6001', kind: 'movie', title: FILM.title, episode: null, hasNext: false, hasPrev: false, href: `/movies/${FILM.id}` });
const homeVideo = (now) => ({ ...film(now), ratingKey: '6002', title: 'A Birthday at the Beach', href: null });

const cdps = new WeakMap();
/** The browser's history: the path of each entry and where it stands. */
async function hist(page) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const { currentIndex, entries } = await cdps.get(page).send('Page.getNavigationHistory');
  const paths = entries.map((e) => (e.url.startsWith('http') ? new URL(e.url).pathname + new URL(e.url).search : 'blank'));
  return { at: currentIndex, paths, here: paths[currentIndex] };
}
const show = (h) => `[${h.paths.map((p, i) => (i === h.at ? `${p}*` : p)).join(' ')}]`;
const back = (page) => page.goBack({ waitUntil: 'commit', timeout: 5_000 }).catch(() => null);
/** Waits until the browser stands on entry `at` of `path` (path and query); fails with the history found. */
async function standsAt(page, at, path, what) {
  let h = null;
  const ok = await until(async () => ((h = await hist(page)), h.at === at && h.here === path));
  assert.ok(ok, `${what}: expected the browser on entry ${at} (${path}), found ${show(h)}`);
}

const openButton = (page) => page.getByRole('button', { name: en.mini.open, exact: true });
/** The open controls are on the screen (their "Back 30 seconds" is drawn only there). */
const panelOpen = (page) => page.getByRole('button', { name: en.mini.back30, exact: true }).isVisible();
/** The bar at the bottom stays: what plays is still there. */
const barThere = (page) => openButton(page).isVisible();
async function openPanel(page) {
  await openButton(page).click();
  assert.ok(await until(() => panelOpen(page)), 'the controls did not open');
}
/** Nothing was sent to the TV. */
const sentToTv = () => mocks.calls.filter((c) => c.startsWith('POST /api/tvs/control'));

drive("a tap on the name in the mini player's controls closes them and opens the show at that episode; Back returns to the page he was on, the controls closed", async (own) => {
  const { page } = own(await open('/', episode));
  await onPage(page, 'home');
  const start = await hist(page);
  await openPanel(page);
  // A screen reader hears the show, the episode's line, then where the link leads.
  const shown = playing(Date.now());
  await page.getByRole('link', { name: `${shown.title}, ${shown.episode}, ${en.mini.toShow}`, exact: true }).click();
  await standsAt(page, start.at + 1, `/tv/${SHOW.id}?season=3&episode=4`, 'the show\'s page in place of the controls\' entry');
  assert.ok(await until(async () => !(await panelOpen(page))), 'the controls are still open');
  await page.locator('main').getByRole('heading', { level: 1, name: SHOW.title, exact: true }).waitFor({ timeout: LONG });
  assert.ok(await barThere(page), 'the bar of what plays is gone');
  assert.deepEqual(sentToTv(), [], 'something was sent to the TV');
  // Back: the page he was on, and the controls stay closed.
  await back(page);
  await standsAt(page, start.at, '/', 'Back');
  await onPage(page, 'home');
  await aMoment();
  assert.equal(await panelOpen(page), false, 'Back opened the controls again');
  await standsAt(page, start.at, '/', 'no bounce after Back');
});

drive("a tap on the picture in the mini player's controls closes them and opens the film's page; Back returns, the controls closed", async (own) => {
  const { page } = own(await open('/movies', film));
  await onPage(page, 'movies');
  const start = await hist(page);
  await openPanel(page);
  // The picture: the same link a second time, before the name (left out for a screen reader).
  const picture = page.getByTitle(en.mini.toFilm, { exact: true }).first();
  assert.equal(await picture.locator('img').count(), 1, 'the first link is not the picture');
  await picture.click();
  await standsAt(page, start.at + 1, `/movies/${FILM.id}`, 'the film\'s page');
  assert.ok(await until(async () => !(await panelOpen(page))), 'the controls are still open');
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  assert.ok(await barThere(page), 'the bar of what plays is gone');
  assert.deepEqual(sentToTv(), [], 'something was sent to the TV');
  await back(page);
  await standsAt(page, start.at, '/movies', 'Back');
  await onPage(page, 'movies');
  await aMoment();
  assert.equal(await panelOpen(page), false, 'Back opened the controls again');
});

drive("in the mini player's controls, a title with no page has a plain name and picture: a tap does nothing", async (own) => {
  const { page } = own(await open('/', homeVideo));
  await onPage(page, 'home');
  const start = await hist(page);
  await openPanel(page);
  assert.equal(await page.getByTitle(en.mini.toFilm, { exact: true }).count(), 0, 'a link with no page');
  await page.getByText('A Birthday at the Beach', { exact: true }).last().click();
  await aMoment();
  assert.ok(await panelOpen(page), 'the controls closed');
  await standsAt(page, start.at + 1, '/', 'still on the controls\' entry');
});

drive("on the film's own page, a tap on its name in the mini player's controls only closes them", async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, film));
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  const start = await hist(page);
  await openPanel(page);
  await page.getByRole('link', { name: `${FILM.title}, ${en.mini.toFilm}`, exact: true }).click();
  assert.ok(await until(async () => !(await panelOpen(page))), 'the controls are still open');
  await standsAt(page, start.at, `/movies/${FILM.id}`, 'back on the page\'s own entry');
  await aMoment();
  await standsAt(page, start.at, `/movies/${FILM.id}`, 'no move after');
  assert.equal(await panelOpen(page), false, 'the controls opened again');
  assert.ok(await barThere(page), 'the bar of what plays is gone');
});

// ---- The page behind the open controls does not scroll ----

// The page's scroller is the body (html, body and #root are as tall as the screen: web/src/index.css), so the
// place of the page is the body's scrollTop; the window's own is added for a layout that scrolls the window.
const scrollY = (page) => page.evaluate(() => Math.round(document.body.scrollTop + window.scrollY));
/**
 * A finger's swipe up (the page would scroll down) starting at x, y: touch events one after another, as the phone
 * sends them. (The browser's ready-made scroll gesture does not move this page by touch; these do.)
 */
async function swipeUp(page, x, y, distance = 200) {
  if (!cdps.has(page)) cdps.set(page, await page.context().newCDPSession(page));
  const cdp = cdps.get(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let k = 1; k <= 10; k++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: Math.max(1, y - (distance * k) / 10) }] });
    await new Promise((r) => setTimeout(r, 16));
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  // The page goes on moving for a moment after the finger leaves.
  await aMoment();
}

drive("while the mini player's controls are open the page behind does not scroll, by touch or by wheel; closed, the page is where it was and scrolls again", async (own) => {
  // A short screen and a long list: Home has somewhere to scroll to.
  const { page } = own(await open('/', episode, { '/api/activity': busyQueue() }, 560));
  await onPage(page, 'home');
  await page.locator('main').getByText(MOVIES[0].title, { exact: true }).first().waitFor({ timeout: LONG });
  // The page does scroll while the controls are closed (or the test proves nothing).
  await swipeUp(page, 200, 400);
  assert.ok(await until(async () => (await scrollY(page)) > 50, 3000), 'Home did not scroll before the controls opened: this test would prove nothing');
  const before = await scrollY(page);
  await openPanel(page);
  assert.equal(await scrollY(page), before, 'opening the controls moved the page');
  // The lock itself: the page's scroller takes no scroll while the controls are open. (This is the line that fails
  // when the lock is taken out. The gestures below guard the rest; in this test browser the page behind does not
  // move under them even without the lock, as it did on the owner's phone, so they alone would prove nothing.)
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden', 'the page behind the open controls can still be scrolled');
  // A swipe on the panel, one on the dimmed part around it, and the wheel.
  const box = await page.locator('[data-mini-panel]').boundingBox();
  await swipeUp(page, box.x + box.width / 2, box.y + 30);
  // (A finger moving down on the dimmed part: the page, already scrolled, would move back up.)
  if (box.y > 20) await swipeUp(page, 200, box.y / 2, -200);
  await page.mouse.move(200, Math.min(30, box.y / 2));
  await page.mouse.wheel(0, 400);
  await aMoment();
  assert.equal(await scrollY(page), before, 'the page behind the open controls scrolled');
  assert.ok(await panelOpen(page), 'the controls closed under the swipe');
  // The panel's own content still scrolls when it is taller than the screen (here it is: a short screen).
  const inner = await page.locator('[data-mini-panel]').evaluate((el) => ({ can: el.scrollHeight > el.clientHeight + 1, top: el.scrollTop }));
  if (inner.can) assert.ok(inner.top > 0, 'the panel\'s own content did not scroll under the swipe');
  // Closed: the page is where it was, and scrolls again.
  await page.getByRole('button', { name: en.mini.close, exact: true }).click();
  assert.ok(await until(async () => !(await panelOpen(page))), 'the controls are still open');
  assert.equal(await scrollY(page), before, 'closing the controls moved the page');
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden', 'the page stayed locked after the controls closed');
  await swipeUp(page, 200, 400);
  assert.ok(await until(async () => (await scrollY(page)) !== before, 3000), 'the page does not scroll after the controls closed');
});

drive('while Plex converts the film and the Mac barely keeps up, the bar and the open controls say so in one quiet line with no button; the stronger words go when that ends, and the line when the conversion ends', async (own) => {
  // What Core sends (core/src/tv/remote.ts `converting`): null, the video converted, converted and slow.
  let converting = { video: true, slow: true };
  const { page } = own(await open('/', film, { '/api/tvs/now': () => [{ ...film(Date.now()), converting }] }));
  await onPage(page, 'home');
  const line = () => page.locator('[data-mini-converting]');
  await line().first().waitFor({ timeout: LONG });
  assert.equal(await line().count(), 1);
  assert.equal((await line().first().innerText()).trim(), en.mini.convertingSlowFilm);
  assert.equal(await line().first().locator('button, a').count(), 0, 'the line has a button');
  // The open controls say the same, once.
  await openPanel(page);
  assert.ok(await until(async () => (await page.locator('[data-mini-panel] [data-mini-converting]').count()) === 1), 'the open controls do not say it');
  assert.equal((await page.locator('[data-mini-panel] [data-mini-converting]').innerText()).trim(), en.mini.convertingSlowFilm);
  // Converted, and fast enough again: the stronger words go by themselves, in the bar and in the controls; the
  // quiet words stay (see the next test).
  converting = { video: true, slow: false };
  assert.ok(await until(async () => (await line().count()) > 0 && (await line().allInnerTexts()).every((x) => x.trim() === en.mini.convertingFilm)), 'the stronger words stayed after the conversion was fast enough');
  // Not converted at all, or an answer of a Core that does not say: no line.
  converting = null;
  assert.ok(await until(async () => (await line().count()) === 0), 'the line stayed after the conversion ended');
  assert.deepEqual(sentToTv(), [], 'something was sent to the TV');
});

drive('while Plex also draws the subtitles into the picture, the line about converting ends with "Without subtitles it plays more smoothly.", in the bar and in the open controls, and not otherwise', async (own) => {
  let converting = { video: true, slow: true, burn: true };
  const { page } = own(await open('/', film, { '/api/tvs/now': () => [{ ...film(Date.now()), converting }] }));
  await onPage(page, 'home');
  const line = () => page.locator('[data-mini-converting]');
  await line().first().waitFor({ timeout: LONG });
  const both = `${en.mini.convertingSlowFilm} ${en.mini.convertingSlowSubs}`;
  assert.equal((await line().first().innerText()).trim(), both);
  await openPanel(page);
  assert.ok(await until(async () => (await page.locator('[data-mini-panel] [data-mini-converting]').count()) === 1), 'the open controls do not say it');
  assert.equal((await page.locator('[data-mini-panel] [data-mini-converting]').innerText()).trim(), both);
  // Subtitles burned in while the Mac keeps up: the quiet words, with their own sentence about subtitles.
  converting = { video: true, slow: false, burn: true };
  const quiet = `${en.mini.convertingFilm} ${en.mini.convertingSubs}`;
  assert.ok(await until(async () => (await line().count()) > 0 && (await line().first().innerText()).trim() === quiet), 'the quiet words with the sentence about subtitles did not show');
  // Slow without burned subtitles: the line as it was, without the last sentence.
  converting = { video: true, slow: true };
  assert.ok(await until(async () => (await line().count()) > 0 && (await line().first().innerText()).trim() === en.mini.convertingSlowFilm), 'the sentence about subtitles stayed');
});

drive('whenever Plex converts the video of what plays and the Mac keeps up, the bar and the open controls say so in one quiet line with no button, with the sentence about subtitles only while they are drawn into the picture; the line goes when the conversion ends', async (own) => {
  let converting = { video: true, slow: false };
  const { page } = own(await open('/', film, { '/api/tvs/now': () => [{ ...film(Date.now()), converting }] }));
  await onPage(page, 'home');
  const line = () => page.locator('[data-mini-converting]');
  await line().first().waitFor({ timeout: LONG });
  assert.equal(await line().count(), 1);
  assert.equal((await line().first().innerText()).trim(), en.mini.convertingFilm);
  assert.equal(await line().first().locator('button, a').count(), 0, 'the line has a button');
  await openPanel(page);
  assert.ok(await until(async () => (await page.locator('[data-mini-panel] [data-mini-converting]').count()) === 1), 'the open controls do not say it');
  assert.equal((await page.locator('[data-mini-panel] [data-mini-converting]').innerText()).trim(), en.mini.convertingFilm);
  converting = { video: true, slow: false, burn: true };
  const withSubs = `${en.mini.convertingFilm} ${en.mini.convertingSubs}`;
  assert.ok(await until(async () => (await line().allInnerTexts()).every((x) => x.trim() === withSubs)), 'the sentence about subtitles did not show');
  converting = null;
  assert.ok(await until(async () => (await line().count()) === 0), 'the line stayed after the conversion ended');
  assert.deepEqual(sentToTv(), [], 'something was sent to the TV');
});

drive('while Plex converts only the sound, the line says that it is light work, the same for a film and an episode; nothing of the sentences about the video', async (own) => {
  // What Core sends for a sound-only conversion (core/src/tv/converting.ts).
  const sound = { video: false, sound: true, slow: false };
  for (const what of [film, episode]) {
    const { page } = own(await open('/', what, { '/api/tvs/now': () => [{ ...what(Date.now()), converting: sound }] }));
    await onPage(page, 'home');
    const line = page.locator('[data-mini-converting]');
    await line.first().waitFor({ timeout: LONG });
    assert.equal(await line.count(), 1);
    assert.equal((await line.first().innerText()).trim(), en.mini.convertingSound);
    assert.equal(await line.first().locator('button, a').count(), 0, 'the line has a button');
  }
  // An answer that says neither the video nor the sound is converted: no line.
  const { page } = own(await open('/', film, { '/api/tvs/now': () => [{ ...film(Date.now()), converting: { video: false, slow: false } }] }));
  await onPage(page, 'home');
  await openButton(page).waitFor({ timeout: LONG });
  await aMoment();
  assert.equal(await page.locator('[data-mini-converting]').count(), 0);
});

drive('for an episode the quiet line about converting says "this episode" too', async (own) => {
  const { page } = own(await open('/', episode, { '/api/tvs/now': () => [{ ...episode(Date.now()), converting: { video: true, slow: false, burn: true } }] }));
  await onPage(page, 'home');
  const line = page.locator('[data-mini-converting]').first();
  await line.waitFor({ timeout: LONG });
  assert.equal((await line.innerText()).trim(), `${en.mini.convertingEpisode} ${en.mini.convertingSubs}`);
});

drive('for an episode the line about converting says "this episode"', async (own) => {
  const { page } = own(await open('/', episode, { '/api/tvs/now': () => [{ ...episode(Date.now()), converting: { video: true, slow: true } }] }));
  await onPage(page, 'home');
  const line = page.locator('[data-mini-converting]').first();
  await line.waitFor({ timeout: LONG });
  assert.equal((await line.innerText()).trim(), en.mini.convertingSlowEpisode);
});

// --- the Apple TV remote in the mini player (slice 3, pass 2; W-1, W-6) ------------------------------------------------
const ATV = APPLE_TV().id;
/** The episode playing on a paired Apple TV that Core matched for certain (`appleTv`, core/src/tv/remote.ts). */
const onAppleTv = (now) => ({ ...episode(now), player: 'p-atv', tv: 'plex:p-atv', name: 'Den Apple TV', canVolume: false, canPower: false, appleTv: ATV, appleTvName: 'Den Apple TV' });
const remoteSheet = (page) => page.getByRole('dialog', { name: /Den Apple TV/ });

drive('the mini player offers a small Remote button only for a paired Apple TV; the remote opens in a sheet named after the box, bound to the player that plays, and closing the sheet lets it go', async (own) => {
  const opens = [];
  const keys = [];
  const { page } = own(
    await open('/', onAppleTv, {
      [`POST /api/appletvs/${ATV}/remote/open`]: (req) => (opens.push(req.body), { ok: true }),
      [`POST /api/appletvs/${ATV}/remote/key`]: (req) => (keys.push(req.body), { ok: true }),
    }),
  );
  await onPage(page, 'home');
  const button = page.locator('[data-mini-atv-remote]');
  assert.ok(await until(() => button.isVisible()), 'no Remote button');
  assert.equal((await button.innerText()).trim(), en.mini.remote);
  // Never shown by itself: no key on the screen before the tap.
  assert.equal(await page.locator('[data-atv-key]').count(), 0);
  await button.tap();
  const sheet = remoteSheet(page);
  assert.ok(await until(() => sheet.isVisible()), 'the sheet did not open');
  assert.match((await sheet.locator('h2').innerText()).trim(), /^Remote: \u2068?Den Apple TV\u2069?$/);
  assert.ok(await until(() => opens.length === 1));
  assert.deepEqual(opens, [{ player: 'p-atv' }], 'the remote was not bound to the player that plays');
  for (const k of ['select', 'play_pause']) {
    const key = sheet.locator(`[data-atv-key="${k}"]`);
    const box = await key.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, `${k} is ${box?.width}x${box?.height}`);
    await key.tap();
  }
  assert.ok(await until(() => keys.length === 2));
  assert.deepEqual(keys, [{ key: 'select', player: 'p-atv' }, { key: 'play_pause', player: 'p-atv' }]);
  assert.deepEqual(sentToTv(), [], 'a key went to the TV controls');
  await sheet.locator('[data-atv-remote-close]').tap();
  assert.ok(await until(async () => !(await sheet.isVisible())), 'the sheet did not close');
  assert.ok(await until(() => mocks.calls.includes(`POST /api/appletvs/${ATV}/remote/close`)), 'closing the sheet did not let the box go');
  assert.equal(await page.locator('[data-atv-key]').count(), 0);
});

drive('when Core cannot tell for certain which Apple TV plays, the sheet says so and points to the card', async (own) => {
  const { page } = own(await open('/', onAppleTv, { [`POST /api/appletvs/${ATV}/remote/open`]: reply(409, { ok: false, error: 'unsure_box' }) }));
  await onPage(page, 'home');
  await page.locator('[data-mini-atv-remote]').tap();
  const msg = remoteSheet(page).locator('[data-atv-remote-msg]');
  assert.ok(await until(async () => (await msg.innerText().catch(() => '')).trim() === en.atv.remote.fail.unsure_box));
});

drive('a page put in the background lets the Apple TV go, and connects again when it is shown', async (own) => {
  const { page } = own(await open('/', onAppleTv, { [`POST /api/appletvs/${ATV}/remote/open`]: { ok: true } }));
  await onPage(page, 'home');
  await page.locator('[data-mini-atv-remote]').tap();
  assert.ok(await until(() => mocks.calls.filter((c) => c === `POST /api/appletvs/${ATV}/remote/open`).length === 1));
  const seen = (state) =>
    page.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  await seen('hidden');
  assert.ok(await until(() => mocks.calls.includes(`POST /api/appletvs/${ATV}/remote/close`)), 'hidden did not let the box go');
  await seen('visible');
  assert.ok(await until(() => mocks.calls.filter((c) => c === `POST /api/appletvs/${ATV}/remote/open`).length === 2), 'shown again did not connect');
});

drive('a title playing on any other TV has no Remote button', async (own) => {
  const { page } = own(await open('/', episode));
  await onPage(page, 'home');
  assert.ok(await until(() => barThere(page)));
  await aMoment();
  assert.equal(await page.locator('[data-mini-atv-remote]').count(), 0);
});

drive('a title playing on an Apple TV that Plex cannot control shows no play controls: a tap on it opens the Apple TV remote for that player', async (own) => {
  const opens = [];
  const remoteOnly = (now) => ({ ...onAppleTv(now), remoteOnly: true, hasNext: false, hasPrev: false, state: 'paused' });
  const { page } = own(await open('/', remoteOnly, { [`POST /api/appletvs/${ATV}/remote/open`]: (req) => (opens.push(req.body), { ok: true }) }));
  await onPage(page, 'home');
  const bar = page.locator('[data-mini-player]');
  assert.ok(await until(() => bar.getByRole('button', { name: en.mini.remote, exact: true }).first().isVisible()));
  for (const name of [en.mini.back10, en.mini.play, en.mini.pause]) assert.equal(await bar.getByRole('button', { name, exact: true }).count(), 0, name);
  // The title itself opens the remote (not the controls Plex cannot carry out).
  await bar.getByRole('button', { name: en.mini.remote, exact: true }).first().tap();
  assert.ok(await until(() => remoteSheet(page).isVisible()), 'the remote did not open');
  assert.equal(await panelOpen(page), false);
  assert.ok(await until(() => opens.length === 1));
  assert.deepEqual(opens, [{ player: 'p-atv' }]);
  assert.deepEqual(sentToTv(), []);
});

drive("the remote's keys stay where they are while a tap is sent, after it, and when it failed: the sheet does not jump", async (own) => {
  let fail = false;
  const { page } = own(
    await open('/', onAppleTv, {
      [`POST /api/appletvs/${ATV}/remote/open`]: { ok: true },
      // A slow answer: "Sending…" shows for a while.
      [`POST /api/appletvs/${ATV}/remote/key`]: () => new Promise((r) => setTimeout(() => r(fail ? reply(502, { ok: false, error: 'no_answer' }) : { ok: true }), 900)),
    }),
  );
  await onPage(page, 'home');
  await page.locator('[data-mini-atv-remote]').tap();
  const sheet = remoteSheet(page);
  assert.ok(await until(() => sheet.isVisible()));
  const up = sheet.locator('[data-atv-key="up"]');
  await aMoment();
  const where = async () => (await up.boundingBox()).y;
  const before = await where();
  await up.tap();
  assert.ok(await until(async () => (await sheet.innerText()).includes(en.atv.remote.sending)), 'the sending line did not show');
  assert.equal(await where(), before, 'the keys moved while the tap was sent');
  assert.ok(await until(async () => !(await sheet.innerText()).includes(en.atv.remote.sending)));
  assert.equal(await where(), before, 'the keys moved after the tap');
  fail = true;
  await up.tap();
  assert.ok(await until(() => sheet.locator('[data-atv-remote-msg]').isVisible()));
  assert.equal(await where(), before, 'the keys moved with the failure line');
});

// A play CineHarbor follows itself, by Google Cast (core/src/tv/directnow.ts): in the list from Core's own state.
const castFilm = (now) => ({
  ...film(now),
  player: 'cast:c0ffee012345',
  tv: 'cast:c0ffee012345',
  via: 'cast',
  name: 'Made-Up Den TV · Google Cast',
  state: 'playing',
  time: 27 * 60e3 + 26e3,
  subtitles: [],
  audio: [],
  canVolume: false,
  canPower: false,
  hasNext: false,
  hasPrev: false,
  autoNext: false,
  volume: null,
});

drive('a film playing by Google Cast is in the mini player on any page, named by its TV: Pause and Stop go to it, and no track or volume control is offered', async (own) => {
  const sent = [];
  const { page } = own(await open(`/movies/${FILM.id}`, castFilm, { 'POST /api/tvs/control': (req) => (sent.push(req.body), { ok: true }) }));
  assert.ok(await until(() => barThere(page)), 'no mini player for the Cast play');
  assert.match(await page.locator('[data-mini-player]').innerText(), /Made-Up Den TV · Google Cast/);
  await openPanel(page);
  assert.equal(await page.locator('[data-mini-panel] select').count(), 0, 'no subtitles or sound choice');
  assert.equal(await page.getByRole('button', { name: en.mini.volUp, exact: true }).count(), 0);
  // The open controls' own button (the bar's is under them).
  await page.getByRole('button', { name: en.mini.pause, exact: true }).last().click();
  assert.ok(await until(() => sent.length === 1));
  assert.deepEqual([sent[0].player, sent[0].action], ['cast:c0ffee012345', 'pause']);
  await page.locator('[data-mini-panel]').getByRole('button', { name: en.mini.stop, exact: true }).click();
  assert.ok(await until(() => sent.some((b) => b.action === 'stop')), 'Stop was not sent');
  assert.equal(sent.find((b) => b.action === 'stop').player, 'cast:c0ffee012345');
});

// The same play with what the LG TVs have (cast-tracks): its subtitle files, its sounds, the TV's volume, and "Turn
// off the TV" when the device has a path to the screen.
const castTracked = (now) => ({
  ...castFilm(now),
  subtitles: [{ id: 91, label: 'Hebrew (SRT External)', selected: true }, { id: 92, label: 'English (SRT External)', selected: false }],
  audio: [{ id: 201, label: 'English (DTS-HD MA 5.1)', selected: true }, { id: 202, label: 'Hebrew (AC3 5.1)', selected: false }],
  volume: { level: 50, muted: false },
  canVolume: true,
  canPower: true,
});

drive('a film playing by Google Cast offers in the mini player its subtitle files, its sounds, the TV\'s volume and "Turn off the TV", each sent to that play', async (own) => {
  const sent = [];
  const { page } = own(await open(`/movies/${FILM.id}`, castTracked, { 'POST /api/tvs/control': (req) => (sent.push(req.body), { ok: true }) }));
  assert.ok(await until(() => barThere(page)));
  await openPanel(page);
  const selects = page.locator('[data-mini-panel] select');
  assert.equal(await selects.count(), 2, 'subtitles and sound');
  await selects.nth(0).selectOption('92');
  await selects.nth(1).selectOption('202');
  await page.getByRole('button', { name: en.mini.volUp, exact: true }).click();
  assert.ok(await until(() => sent.length === 3), JSON.stringify(sent));
  assert.deepEqual(sent.map((b) => [b.player, b.action, b.value]), [
    ['cast:c0ffee012345', 'subtitle', 92],
    ['cast:c0ffee012345', 'audio', 202],
    ['cast:c0ffee012345', 'volume', 'up'],
  ]);
  await page.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(() => sent.some((b) => b.action === 'power')), 'Turn off was not sent');
  assert.equal(sent.find((b) => b.action === 'power').player, 'cast:c0ffee012345');
});

// A play straight on an Apple TV by AirPlay (airplay-subs): the same controls, its subtitles burned in by Plex.
const airTracked = (now) => ({
  ...castFilm(now),
  player: 'air:a1b2c3d4e5f6',
  tv: 'air:a1b2c3d4e5f6',
  via: 'airplay',
  name: 'Den Apple TV · AirPlay',
  subtitles: [{ id: 91, label: 'Hebrew (SRT External)', selected: true }, { id: 93, label: 'Hebrew (PGS)', selected: false }, { id: 92, label: 'English (SRT External)', selected: false }],
  audio: [{ id: 201, label: 'English (DTS-HD MA 5.1)', selected: true }, { id: 202, label: 'Hebrew (AC3 5.1)', selected: false }],
  converting: { video: true, slow: false, burn: true },
  canPower: true,
});

drive('a film playing by AirPlay offers in the mini player Pause, the jumps, its subtitles (and Off), its sounds and Stop, each sent to that play', async (own) => {
  const sent = [];
  const { page } = own(await open(`/movies/${FILM.id}`, airTracked, { 'POST /api/tvs/control': (req) => (sent.push(req.body), { ok: true }) }));
  assert.ok(await until(() => barThere(page)), 'no mini player for the AirPlay play');
  assert.match(await page.locator('[data-mini-player]').innerText(), /Den Apple TV · AirPlay/);
  await openPanel(page);
  const selects = page.locator('[data-mini-panel] select');
  assert.equal(await selects.count(), 2, 'subtitles and sound');
  assert.deepEqual(await selects.nth(0).locator('option').allInnerTexts(), [en.mini.subsOff, 'Hebrew (SRT External)', 'Hebrew (PGS)', 'English (SRT External)']);
  await page.getByRole('button', { name: en.mini.pause, exact: true }).last().click();
  assert.ok(await until(() => sent.length === 1));
  await page.getByRole('button', { name: en.mini.fwd30, exact: true }).last().click();
  assert.ok(await until(() => sent.length === 2));
  await selects.nth(0).selectOption('0');
  assert.ok(await until(() => sent.length === 3));
  await selects.nth(1).selectOption('202');
  assert.ok(await until(() => sent.length === 4), JSON.stringify(sent));
  assert.deepEqual(sent.map((b) => [b.player, b.action, b.value]), [
    ['air:a1b2c3d4e5f6', 'pause', undefined],
    ['air:a1b2c3d4e5f6', 'skip', 30],
    ['air:a1b2c3d4e5f6', 'subtitle', 0],
    ['air:a1b2c3d4e5f6', 'audio', 202],
  ]);
  await page.locator('[data-mini-panel]').getByRole('button', { name: en.mini.stop, exact: true }).click();
  assert.ok(await until(() => sent.some((b) => b.action === 'stop')), 'Stop was not sent');
  assert.equal(sent.find((b) => b.action === 'stop').player, 'air:a1b2c3d4e5f6');
});

drive('a subtitle Plex cannot burn in, chosen for an AirPlay play, says so in plain words', async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, airTracked, { 'POST /api/tvs/control': () => reply(409, { ok: false, error: 'plex_cannot_prepare' }) }));
  assert.ok(await until(() => barThere(page)));
  await openPanel(page);
  await page.locator('[data-mini-panel] select').nth(0).selectOption('93');
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes(en.mini.err.plex_cannot_prepare)), 'the sentence was not shown');
});

drive('"Turn off the TV" refused because the TV shows something else says so in plain words, and the play stays in the mini player', async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, castTracked, { 'POST /api/tvs/control': () => reply(409, { error: 'tv_shows_other' }) }));
  assert.ok(await until(() => barThere(page)));
  await openPanel(page);
  await page.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes(en.mini.err.tv_shows_other)), 'the sentence was not shown');
  assert.ok(await barThere(page));
});

drive('"Turn off the TV" the TV did not answer for says so and to try again; with the TV already off, a short message says the film was only stopped', async (own) => {
  let answer = reply(409, { error: 'tv_not_read' });
  const { page } = own(await open(`/movies/${FILM.id}`, castTracked, { 'POST /api/tvs/control': () => answer }));
  assert.ok(await until(() => barThere(page)));
  await openPanel(page);
  await page.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes(en.mini.err.tv_not_read)), 'the sentence was not shown');
  answer = { ok: true, note: 'already_off' };
  await page.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes(en.mini.alreadyOff)), 'the message was not shown');
});

drive("a Google Cast play's volume goes to the LG TV of its path: a tap shows the TV's own number back, and a TV showing something else is said in the volume's words", async (own) => {
  let answer = { ok: true, volume: { level: 21, muted: false } };
  const sent = [];
  const lgTracked = (now) => ({ ...castTracked(now), volume: { level: 20, muted: false } });
  const { page } = own(await open(`/movies/${FILM.id}`, lgTracked, { 'POST /api/tvs/control': (req) => (sent.push(req.body), answer) }));
  assert.ok(await until(() => barThere(page)));
  await openPanel(page);
  await page.getByRole('button', { name: en.mini.volUp, exact: true }).click();
  assert.ok(await until(async () => (await page.locator('[data-mini-panel]').innerText()).includes('21')), 'the TV\'s number was not shown');
  assert.deepEqual([sent[0].action, sent[0].value], ['volume', 'up']);
  answer = reply(409, { error: 'tv_shows_other' });
  await page.getByRole('button', { name: en.mini.volUp, exact: true }).click();
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes(en.mini.err.tv_shows_other_volume)), 'the volume\'s words were not shown');
});

drive('a Google Cast device whose own volume is fixed, with no LG TV on its path, has no volume buttons and says the volume is set on the TV', async (own) => {
  const fixed = (now) => ({ ...castTracked(now), volume: null, canVolume: false, volumeFixed: true });
  const { page } = own(await open(`/movies/${FILM.id}`, fixed, {}));
  assert.ok(await until(() => barThere(page)));
  await openPanel(page);
  assert.ok(await until(async () => (await page.locator('[data-mini-panel]').innerText()).includes(en.mini.volumeFixed)), 'the line was not shown');
  assert.equal(await page.getByRole('button', { name: en.mini.volUp, exact: true }).count(), 0);
});

// --- atv-mini: a title in Plex on a paired Apple TV, steered by the box's own keys (core/src/tv/appletv/mini.ts) --------
/** The episode on the Apple TV with its controls running: no LG on its path (volume keys, Turn off = sleep). */
/** The controls of an Apple TV's play (they have no jumps, which `openPanel` waits for). */
async function openAtvPanel(page) {
  await openButton(page).click();
  assert.ok(await until(() => page.locator('[data-mini-panel]').isVisible()), 'the controls did not open');
}
const atvControlled = (now) => ({ ...onAppleTv(now), via: 'atv', name: 'Study Apple TV', appleTvName: 'Study Apple TV', hasNext: false, hasPrev: false, subtitles: [], audio: [], canVolume: true, volume: null, volumeKeys: true, canPower: true, powerSleep: true });

drive("an Apple TV's play has the mini player's controls: Pause, Stop, the volume keys, Turn off (the Apple TV's sleep), Plex's own skip back and forward, and the Remote on the bar and in the controls; each tap names the box", async (own) => {
  const sent = [];
  const orders = [];
  const { page } = own(
    await open('/', atvControlled, {
      'POST /api/tvs/control': (req) => (sent.push(req.body), { ok: true }),
      [`POST /api/appletvs/${ATV}/order`]: (req) => (orders.push(req.body), { ok: true }),
    }),
  );
  await onPage(page, 'home');
  const bar = page.locator('[data-mini-player]');
  assert.ok(await until(() => bar.getByRole('button', { name: en.mini.remote, exact: true }).last().isVisible()), 'no Remote button');
  assert.equal(await bar.getByRole('button', { name: en.mini.back10, exact: true }).count(), 0, 'a jump on the bar');
  await openAtvPanel(page);
  const panel = page.locator('[data-mini-panel]');
  for (const name of [en.mini.back30, en.mini.fwd2m, en.mini.mute]) assert.equal(await panel.getByRole('button', { name, exact: true }).count(), 0, name);
  assert.ok((await panel.innerText()).includes(en.mini.volumeKeys), 'the volume keys line');
  assert.ok((await panel.innerText()).includes(en.mini.jumpsAtv), 'the line on the jumps');
  assert.equal(await panel.locator('[data-mini-panel-remote="atv"]').count(), 1, 'no Remote in the controls (item 4)');
  await panel.getByRole('button', { name: en.mini.pause, exact: true }).click();
  await panel.getByRole('button', { name: en.mini.volUp, exact: true }).click();
  await panel.getByRole('button', { name: en.mini.back10, exact: true }).click();
  await panel.getByRole('button', { name: en.mini.fwd30, exact: true }).click();
  assert.ok(await until(() => sent.length === 4));
  assert.deepEqual(sent.map((b) => [b.action, b.value ?? null, b.box]), [['pause', null, ATV], ['volume', 'up', ATV], ['skip', -10, ATV], ['skip', 30, ATV]]);
  await panel.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  assert.ok(await until(() => page.getByRole('alertdialog').isVisible()));
  assert.match(await page.getByRole('alertdialog').innerText(), /Put .*Study Apple TV.* to sleep\?/);
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(() => orders.length === 1));
  assert.deepEqual(orders, [{ what: 'sleep' }]);
  assert.equal(sent.length, 4, 'the sleep went by the Apple TV order route, not the control');
});

drive("an Apple TV's play with an LG TV on its path: the LG's own number and mute, and Turn off goes to the control with the box", async (own) => {
  const sent = [];
  const withLg = (now) => ({ ...atvControlled(now), volume: { level: 18, muted: false }, volumeKeys: false, powerSleep: false });
  const { page } = own(await open('/', withLg, { 'POST /api/tvs/control': (req) => (sent.push(req.body), req.body.action === 'stop' ? reply(409, { error: 'not_stopped' }) : { ok: true, volume: { level: 19, muted: false } }) }));
  await onPage(page, 'home');
  await openAtvPanel(page);
  const panel = page.locator('[data-mini-panel]');
  assert.ok((await panel.innerText()).includes('18'));
  assert.equal(await panel.getByRole('button', { name: en.mini.mute, exact: true }).count(), 1);
  await panel.getByRole('button', { name: en.mini.volUp, exact: true }).click();
  assert.ok(await until(async () => (await panel.innerText()).includes('19')), "the LG's number back");
  await panel.getByRole('button', { name: en.mini.stop, exact: true }).click();
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes(en.mini.err.not_stopped)), 'the not-stopped words');
  await panel.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(() => sent.some((b) => b.action === 'power')));
  assert.equal(sent.find((b) => b.action === 'power').box, ATV);
});

// --- lg-not-atv: the owner on 0.9.287: an episode sent to an LG TV, and a tap opened an Apple TV's remote --------------
drive("an Apple TV's remote left open when its play ended never comes back over a later LG TV's play: a tap opens the LG's own controls only", async (own) => {
  // His day: a title on the Apple TV (Plex cannot control it, the remote is its control), its remote opened; that
  // play ends; later an episode plays on the LG TV of the same room.
  let phase = 'atv';
  const atvPlay = (now) => ({ ...onAppleTv(now), name: 'Study Apple TV', appleTvName: 'Study Apple TV', remoteOnly: true, hasNext: false, hasPrev: false });
  const lgPlay = (now) => ({ ...episode(now), name: 'Study TV' });
  const { page } = own(
    await open('/', atvPlay, {
      '/api/tvs/now': () => (phase === 'atv' ? [atvPlay(Date.now())] : phase === 'none' ? [] : [lgPlay(Date.now())]),
      [`POST /api/appletvs/${ATV}/remote/open`]: { ok: true },
    }),
  );
  await onPage(page, 'home');
  const bar = page.locator('[data-mini-player]');
  assert.ok(await until(() => bar.getByRole('button', { name: en.mini.remote, exact: true }).first().isVisible()));
  await bar.getByRole('button', { name: en.mini.remote, exact: true }).first().tap();
  assert.ok(await until(() => page.getByRole('dialog', { name: /Study Apple TV/ }).isVisible()), 'the Apple TV remote did not open');
  // The play ends while the remote is open: nothing plays, the bar goes.
  phase = 'none';
  assert.ok(await until(async () => !(await bar.isVisible().catch(() => false)), 30_000), 'the bar did not go');
  // Later the LG TV plays: the bar comes back with its own controls, and no Apple TV remote over it.
  phase = 'lg';
  assert.ok(await until(() => barThere(page), 40_000), 'the LG play did not come');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await page.getByRole('dialog', { name: /Remote/ }).count(), 0, "an Apple TV's remote came back over the LG TV's play");
  await openPanel(page);
  assert.equal(await page.getByRole('dialog', { name: /Remote/ }).count(), 0, "an Apple TV's remote opened with the LG TV's controls");
});

// --- item 13: the Apple TV's remote for a film sent straight to it by AirPlay --------------------------------------------
const airOnBox = (now) => ({ ...airTracked(now), player: `air:${ATV}`, tv: `air:${ATV}`, appleTv: ATV, appleTvName: 'Den Apple TV' });

drive('a film sent straight to an Apple TV by AirPlay offers its remote on the bar and in the controls, bound to that play; the sheet goes when the play ends', async (own) => {
  const opens = [];
  const keys = [];
  let on = true;
  const { page } = own(
    await open('/', airOnBox, {
      '/api/tvs/now': () => (on ? [airOnBox(Date.now())] : []),
      [`POST /api/appletvs/${ATV}/remote/open`]: (req) => (opens.push(req.body), { ok: true }),
      [`POST /api/appletvs/${ATV}/remote/key`]: (req) => (keys.push(req.body), { ok: true }),
    }),
  );
  await onPage(page, 'home');
  const bar = page.locator('[data-mini-player]');
  assert.ok(await until(() => bar.locator('[data-mini-atv-remote]').isVisible()), 'no Remote on the bar for the AirPlay play');
  // From the controls (item 4's button, the same for this play).
  await openPanel(page);
  await page.locator('[data-mini-panel-remote="atv"]').click();
  const sheet = remoteSheet(page);
  assert.ok(await until(() => sheet.isVisible()), 'the remote did not open from the controls');
  assert.ok(await until(() => opens.length === 1));
  assert.deepEqual(opens, [{ player: `air:${ATV}` }], 'the remote is bound to the AirPlay play');
  await sheet.getByRole('button', { name: en.atv.remote.select, exact: true }).tap();
  assert.ok(await until(() => keys.length === 1));
  assert.deepEqual(keys, [{ key: 'select', player: `air:${ATV}` }]);
  // The play ends: the sheet is let go (the lg-not-atv rule, for this play too).
  on = false;
  assert.ok(await until(async () => !(await sheet.isVisible().catch(() => false)), 30_000), 'the remote stayed after the play ended');
});

// --- airplay-off (the owner on 6 Dec 2026): "Turn off the TV" for a film straight on an Apple TV with no LG on its path ----
/** The film on a box paired for its remote, with no LG TV on its path: Turn off is the box's sleep (core/src/tv/directnow.ts). */
const airSleep = (now) => ({ ...airOnBox(now), canPower: true, powerSleep: true });

drive('a film straight on an Apple TV offers Turn off the TV: on the owner\'s yes the play is stopped first, then the box is put to sleep by its own order route; the question says the TV follows only when it follows the Apple TV', async (own) => {
  const calls = [];
  const { page } = own(
    await open('/', airSleep, {
      'POST /api/tvs/control': (req) => (calls.push(['control', req.body.action, req.body.player, req.body.key]), { ok: true }),
      [`POST /api/appletvs/${ATV}/order`]: (req) => (calls.push(['order', req.body.what]), { ok: true }),
    }),
  );
  await onPage(page, 'home');
  await openPanel(page);
  const panel = page.locator('[data-mini-panel]');
  // Not asked yet: nothing goes anywhere before the owner's yes; a "no" sends nothing either.
  await panel.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  assert.ok(await until(() => page.getByRole('alertdialog').isVisible()));
  const ask = await page.getByRole('alertdialog').innerText();
  assert.match(ask, /Stop and turn off .*Den Apple TV.*\?/);
  assert.match(ask, /when it follows the Apple TV/);
  await page.getByRole('alertdialog').getByRole('button').first().click();
  await aMoment();
  assert.deepEqual(calls, [], 'something was sent on a no');
  await panel.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(() => calls.length === 2), JSON.stringify(calls));
  assert.deepEqual(calls, [['control', 'stop', `air:${ATV}`, airSleep(0).ratingKey], ['order', 'sleep']]);
  assert.ok(await until(async () => !(await panelOpen(page))), 'the controls stayed open after it worked');
});

drive('a Turn off whose stop failed sends no sleep and says why; one whose sleep failed says the film stopped and the box did not sleep', async (own) => {
  const calls = [];
  let stopAnswer = reply(502, { error: 'box_no_answer' });
  const { page } = own(
    await open('/', airSleep, {
      'POST /api/tvs/control': (req) => (calls.push(['control', req.body.action]), stopAnswer),
      [`POST /api/appletvs/${ATV}/order`]: (req) => (calls.push(['order', req.body.what]), reply(409, { error: 'busy' })),
    }),
  );
  await onPage(page, 'home');
  await openPanel(page);
  const panel = page.locator('[data-mini-panel]');
  await panel.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(async () => (await panel.innerText()).includes(en.mini.err.box_no_answer)), 'the stop\'s reason');
  await aMoment();
  assert.deepEqual(calls, [['control', 'stop']], 'a sleep went out after a stop that failed');
  stopAnswer = { ok: true };
  await panel.getByRole('button', { name: new RegExp(en.mini.power) }).click();
  await page.getByRole('alertdialog').getByRole('button').last().click();
  assert.ok(await until(() => calls.length === 3));
  assert.deepEqual(calls.slice(1), [['control', 'stop'], ['order', 'sleep']]);
  assert.ok(await until(async () => (await page.locator('body').innerText()).includes('did not go to sleep')), 'the failed sleep was not said');
});

drive("the title page's \"Playing now on … — remote\" line of a film sent straight to an Apple TV offers its Remote, which opens that box's remote", async (own) => {
  const opens = [];
  const film = (now) => ({ ...airOnBox(now), ratingKey: '6001', title: FILM.title, href: `/movies/${FILM.id}` });
  const { page } = own(await open(`/movies/${FILM.id}`, film, { [`POST /api/appletvs/${ATV}/remote/open`]: (req) => (opens.push(req.body), { ok: true }) }));
  const button = page.locator('[data-watch-playing] [data-watch-remote]');
  assert.ok(await until(() => button.isVisible()), 'no Remote on the playing line');
  assert.equal((await button.innerText()).trim(), en.mini.remote);
  await button.click();
  assert.ok(await until(() => remoteSheet(page).isVisible()), 'the remote did not open');
  assert.ok(await until(() => opens.length === 1));
  assert.deepEqual(opens, [{ player: `air:${ATV}` }]);
});
