// Drives the built page (core/public) through the one watch button of a title and its sheet "Where to watch?"
// (web/src/components/WatchButton.tsx), on a film's page, an episode row and a "Recently watched" card, with every /api
// answer mocked by the shots harness, in Playwright: the button's words, the places in their order, what each place
// sends (the same requests as its own button did), the "From the start" switch, the fixed order (the place used last only marked), a title
// that plays now, and the episode row's "⋯". Made-up TV names only. English at 412 x 915.
// Run: npm run build -w web && node --test tools/shots/drive/watchsheet.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, APPLE_TV, APPLE_TV_2, airView, appleTvs, castView, history, TVS } from '../fixtures/base.mjs';
import { MOVIES, SHOWS } from '../fixtures/library.mjs';
import { playing } from '../states/player.mjs';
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
const aMoment = () => new Promise((r) => setTimeout(r, 800));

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

const MIN = 60e3;
const FILM = MOVIES[0];
const SHOW = SHOWS[0];
const DEN = APPLE_TV().id;
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));
const clean = (s) => s.replace(/[⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();

/**
 * A new tab on `route` with the calm install's answers, one paired Apple TV, and `more` over them. Every play is kept
 * as sent (`sent`: { what, body }), and a localStorage of its own (`last`: the place used last, or none).
 */
async function open(route, more = {}, { last = null } = {}) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  const sent = [];
  const keep = (what, answer) => (req) => (sent.push({ what, body: req.body, query: req.query }), answer);
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3, power: { at: Date.now() - MIN, state: 'awake' } })]),
      'POST /api/tvs/play': keep('tv', { ok: true }),
      [`POST /api/appletvs/${DEN}/play`]: keep('atv', { ok: true, since: Date.now() }),
      '/api/plex/link': keep('plex', { app: 'plex://x', android: 'javascript:void(0)', web: 'about:blank', key: '5001', server: 'srv' }),
      ...more,
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript((l) => {
    localStorage.setItem('cineharbor.lang', 'en');
    // Once per tab: a later load keeps what the page itself remembered since.
    // (Not in the tab "Watch in Plex" opens for Plex Web: it shares this page's storage.)
    if (location.href === 'about:blank') return;
    if (l && !sessionStorage.getItem('seeded')) localStorage.setItem('cineharbor.watchPlace', l);
    sessionStorage.setItem('seeded', '1');
  }, last);
  const page = await context.newPage();
  // "Watch in Plex" on a computer opens Plex Web in a new tab: that tab is closed at once.
  context.on('page', (p) => p !== page && void p.close().catch(() => {}));
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, sent };
}

const sheet = (page) => page.getByRole('dialog');
/** Taps a watch button (the first, or the one in `within`) and waits out the sheet's first 400 ms. */
async function openSheet(page, within = null) {
  const b = (within ? page.locator(within) : page).locator('[data-watch]').first();
  await b.waitFor({ timeout: LONG });
  await b.tap();
  await sheet(page).waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 450));
}
/** The places of the open sheet, in order, by their marks. */
const places = (page) => sheet(page).locator('[data-watch-place]').evaluateAll((els) => els.map((e) => e.getAttribute('data-watch-place')));
const row = (page, place) => sheet(page).locator(`[data-watch-place="${place}"]`);

drive('a film Plex has a position for: one button "Continue from 41:15", and its sheet lists Plex on this device, each TV and each Apple TV, in that order', async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, { '/api/plex/positions': { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } } }));
  const button = page.locator('[data-watch]');
  assert.ok(await until(async () => clean(await button.innerText()) === fill(en.watch.continueFrom, { at: '41:15' })), 'the button does not say where it goes on from');
  assert.equal(await button.count(), 1, 'one watch button');
  // No row of buttons per place on the page any more.
  assert.equal(await page.locator('main [data-atv-play]').count(), 0);
  assert.equal(await page.getByRole('button', { name: new RegExp(TVS[0].name) }).count(), 0);
  // Its height is a finger's.
  assert.ok((await button.boundingBox()).height >= 44);
  await openSheet(page);
  assert.equal(clean(await sheet(page).locator('h2').innerText()), en.watch.sheetTitle);
  assert.deepEqual(await places(page), ['plex', `tv:${TVS[0].id}`, `tv:${TVS[1].id}`, `atv:${DEN}`]);
  // The switch: from where Plex keeps it, chosen; from the start, not.
  const from = sheet(page).locator('[data-watch-from] button');
  assert.deepEqual((await from.allInnerTexts()).map(clean), [fill(en.watch.fromAt, { at: '41:15' }), en.watch.fromStart]);
  assert.deepEqual(await from.evaluateAll((els) => els.map((e) => e.getAttribute('aria-pressed'))), ['true', 'false']);
});

drive('the sheet says what each place is and how it plays: small headings by kind (this phone or computer, LG TVs, Apple TV, Google Cast), a second line on every row, and the place used last only marked, never moved up', async (own) => {
  const CAST = 'c0ffee012345';
  const more = {
    '/api/plex/positions': { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } },
    '/api/airplay': { boxes: { [DEN]: airView({ paired: 'pin' }) } },
    '/api/cast': { devices: { [CAST]: castView({ model: 'Google TV Streamer' }) } },
  };
  const { page } = own(await open(`/movies/${FILM.id}`, more));
  await openSheet(page);
  assert.ok(await until(async () => (await places(page)).length === 6), 'the Apple TV rows and the Cast TV did not come');
  assert.deepEqual(await places(page), ['plex', `tv:${TVS[0].id}`, `tv:${TVS[1].id}`, `atv:${DEN}`, `air:${DEN}`, `cast:${CAST}`]);
  // One heading per kind, in the order the rows come (the rows read at the opening come last: nothing moves).
  const groups = await sheet(page).locator('[data-watch-group]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-watch-group'), e.textContent]));
  assert.deepEqual(groups.map((g) => g[0]), ['here', 'lg', 'apple_tv', 'cast']);
  assert.deepEqual(groups.map((g) => clean(g[1])), [en.watch.group.here, en.devices.group.lg, en.devices.group.apple_tv, en.devices.group.cast]);
  // Every row's second line: its kind, then the way it plays.
  const ways = (await sheet(page).locator('[data-watch-way]').allInnerTexts()).map(clean);
  const way = (kind, how) => `${kind} · ${how}`;
  assert.deepEqual(ways, [
    way(en.watch.kind.here, en.watch.way.plex),
    way(en.watch.kind.lg, en.watch.way.lgOpen),
    way(en.watch.kind.lg, en.watch.way.lgOn),
    `${way(en.watch.kind.atv, en.watch.way.atvPlex)} · ${en.watch.atvAwake}`,
    way(en.watch.kind.atv, en.watch.way.air),
    way('Google TV Streamer', en.watch.way.cast),
  ]);
  // The place used last keeps its place (26 November 2026: a TV used last sat where "Plex on this phone" usually is),
  // marked "· used last"; Plex on this device stays first.
  const again = own(await open(`/movies/${FILM.id}`, more, { last: `air:${DEN}` }));
  await openSheet(again.page);
  assert.ok(await until(async () => (await places(again.page)).length === 6), 'the Apple TV rows and the Cast TV did not come');
  assert.deepEqual(await places(again.page), ['plex', `tv:${TVS[0].id}`, `tv:${TVS[1].id}`, `atv:${DEN}`, `air:${DEN}`, `cast:${CAST}`]);
  assert.match(clean(await sheet(again.page).getByRole("button").filter({ has: again.page.locator(`[data-watch-place="air:${DEN}"]`) }).innerText()), new RegExp(en.watch.last));
});

drive('a TV picked in the sheet gets the play its own button sent; "From the start" adds only that; the sheet closes and the line says it was sent', async (own) => {
  const { page, sent } = own(await open(`/movies/${FILM.id}`, { '/api/plex/positions': { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } } }));
  await openSheet(page);
  await row(page, `tv:${TVS[0].id}`).tap();
  assert.ok(await until(() => sent.some((x) => x.what === 'tv')), 'nothing was played');
  const first = sent.find((x) => x.what === 'tv').body;
  assert.deepEqual([first.target, first.q?.kind, first.q?.tmdb, 'fromStart' in first], [TVS[0].id, 'movie', String(FILM.tmdbId), false]);
  // Who asked: a tap id with its time, this page, the row's place in the sheet, not the place used last.
  assert.match(first.order.tap, /^[A-Za-z0-9-]{8,40}$/);
  assert.ok(Math.abs(first.order.at - Date.now()) < 60_000);
  assert.deepEqual([first.order.from, first.order.row, first.order.last, typeof first.order.sinceOpenMs], ['moviePage', 1, false, 'number']);
  assert.ok(await until(async () => (await sheet(page).count()) === 0), 'the sheet stayed open');
  await page.getByText(en.tvs.sent).waitFor({ timeout: LONG });
  // From the start, on the other TV (it turns on first).
  await openSheet(page);
  await sheet(page).getByRole('button', { name: en.watch.fromStart, exact: true }).tap();
  await row(page, `tv:${TVS[1].id}`).tap();
  assert.ok(await until(() => sent.filter((x) => x.what === 'tv').length === 2));
  const second = sent.filter((x) => x.what === 'tv')[1].body;
  assert.deepEqual([second.target, second.fromStart], [TVS[1].id, true]);
});

drive('the place used last is only marked in the sheet, never moved above Plex on this device, and "Watch in Plex" asks for the link as its button did', async (own) => {
  const { page, sent } = own(await open(`/movies/${FILM.id}`, {}, { last: `atv:${DEN}` }));
  await openSheet(page);
  assert.ok(await until(async () => (await places(page)).length === 4), 'the Apple TV did not come');
  assert.deepEqual(await places(page), ['plex', `tv:${TVS[0].id}`, `tv:${TVS[1].id}`, `atv:${DEN}`]);
  assert.match(clean(await sheet(page).getByRole('button', { name: /Den Apple TV/ }).innerText()), new RegExp(en.watch.last));
  // No position: no switch, and the button says "Watch".
  assert.equal(await sheet(page).locator('[data-watch-from]').count(), 0);
  await row(page, 'plex').tap();
  assert.ok(await until(() => sent.some((x) => x.what === 'plex')), 'the link was not asked');
  assert.equal(sent.find((x) => x.what === 'plex').query.includes('tmdb='), true);
  // Remembered: the next sheet, on another title, marks Plex as used last; it is first as always.
  await page.goto(`${server.url}/movies/${MOVIES[1].id}`, { waitUntil: 'load' });
  await openSheet(page);
  assert.equal((await places(page))[0], 'plex');
});

drive('where Core could not tell the position when the page opened, the sheet asks with the read allowed and then offers "From the start"', async (own) => {
  const asked = [];
  const { page } = own(await open(`/movies/${FILM.id}`, { '/api/plex/positions': (req) => (asked.push(req.query), req.query.includes('build=1') ? { known: true, movie: { offsetMs: 12 * MIN, durationMs: 118 * MIN } } : { known: false }) }));
  const button = page.locator('[data-watch]');
  assert.ok(await until(() => asked.length === 1));
  assert.equal(clean(await button.innerText()), en.watch.watch);
  assert.ok(!asked[0].includes('build=1'), 'a page open asked for a read of every library');
  await openSheet(page);
  assert.ok(await until(() => asked.some((q) => q.includes('build=1'))), 'the sheet did not ask');
  await sheet(page).locator('[data-watch-from]').waitFor({ timeout: LONG });
  assert.equal(clean(await button.innerText()), fill(en.watch.continueFrom, { at: '12:00' }));
});

drive('a film that plays now: the button says where, and its tap opens that TV’s controls, not the sheet and not a new play', async (own) => {
  const now = Date.now();
  const { page, sent } = own(await open(`/movies/${FILM.id}`, { '/api/tvs/now': [{ ...playing(now), ratingKey: '6001', kind: 'movie', title: FILM.title, episode: null, hasNext: false, hasPrev: false, href: `/movies/${FILM.id}` }] }));
  const button = page.locator('[data-watch]');
  assert.ok(await until(async () => clean(await button.innerText().catch(() => '')) === fill(en.watch.playingOn, { tv: 'Living room TV' })), 'the button does not say it plays now');
  await button.tap();
  assert.ok(await until(() => page.locator('[data-mini-panel]').isVisible()), 'the controls did not open');
  assert.equal(await page.locator('[role="dialog"][aria-labelledby]').filter({ hasText: en.watch.sheetTitle }).count(), 0, 'the sheet opened');
  await aMoment();
  assert.deepEqual(sent, []);
});

drive('an episode row: number, name, quality, one watch button and "⋯"; its sheet plays that episode on the Apple TV picked, and "⋯" opens its subtitles or its versions', async (own) => {
  const { page, sent } = own(await open(`/tv/${SHOW.id}?season=3&episode=4`, { '/api/plex/positions': { known: true, episodes: [{ season: 3, episode: 4, offsetMs: 21 * MIN + 12e3, durationMs: 52 * MIN }] } }));
  const ep = page.locator('#ep-3-4');
  await ep.waitFor({ timeout: LONG });
  assert.ok(await until(async () => clean(await ep.locator('[data-watch]').innerText()) === fill(en.watch.continueFrom, { at: '21:12' })));
  assert.equal(clean(await page.locator('#ep-3-3 [data-watch]').innerText()), en.watch.watch);
  // Two lines at most at 412 px, and the "⋯" a finger's size.
  const box = await ep.boundingBox();
  assert.ok(box.height <= 2 * 50 + 24, `the row is ${box.height} px high`);
  assert.ok((await ep.locator('[data-episode-more]').boundingBox()).height >= 44);
  await openSheet(page, '#ep-3-4');
  await row(page, `atv:${DEN}`).tap();
  assert.ok(await until(() => sent.some((x) => x.what === 'atv')), 'nothing was played on the Apple TV');
  const q = sent.find((x) => x.what === 'atv').body.q;
  assert.deepEqual([q.kind, q.season, q.episode, q.tvdb], ['episode', 3, 4, String(SHOW.tvdbId)]);
  // "⋯": its actions, and Share (item 11: the episode's magnet, offered on every downloaded episode of a show in the library).
  await ep.locator('[data-episode-more]').tap();
  await sheet(page).waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual((await sheet(page).locator('li button').allInnerTexts()).map(clean), [en.detail.subtitles, en.detail.versions, en.share.button]);
  await sheet(page).getByRole('button', { name: en.detail.subtitles, exact: true }).tap();
  await page.locator('[aria-labelledby="subs-title"]').waitFor({ timeout: LONG });
});

drive('a "Recently watched" card: "Continue from" where Plex has a position, its sheet plays that very item by its key; a card whose item the strip plays opens that player’s controls, by the item, not by a name', async (own) => {
  const now = Date.now();
  // Plex names the player its own way; the strip (the mini player) names it the app's way: the item is what matches.
  const list = history(now).map((w, i) => (i === 1 ? { ...w, playingOn: 'Living room TV (Plex)' } : w));
  const strip = [{ ...playing(now), ratingKey: list[1].key, kind: 'movie', title: list[1].title, episode: null, hasNext: false, hasPrev: false, href: list[1].href }];
  const { page, sent } = own(await open('/watched', { '/api/plex/history': list, '/api/tvs/now': strip }));
  const cards = page.locator('[data-watch]');
  assert.ok(await until(async () => (await cards.count()) === list.length));
  assert.equal(clean(await cards.nth(0).innerText()), fill(en.watch.continueFrom, { at: '33:17' }));
  assert.ok(await until(async () => clean(await cards.nth(1).innerText()) === fill(en.watch.playingOn, { tv: 'Living room TV' })), 'the card of the item the strip plays');
  assert.equal(clean(await cards.nth(2).innerText()), en.watch.watch);
  await cards.nth(0).tap();
  await sheet(page).waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 450));
  await row(page, `tv:${TVS[0].id}`).tap();
  assert.ok(await until(() => sent.some((x) => x.what === 'tv')));
  assert.deepEqual([sent[0].body.key, sent[0].body.target], [list[0].key, TVS[0].id]);
  await cards.nth(1).tap();
  assert.ok(await until(() => page.locator('[data-mini-panel]').isVisible()), 'the controls did not open');
  assert.ok((await page.locator('[data-mini-panel]').innerText()).includes(list[1].title), 'the controls of another title opened');
});

drive('a card Plex says plays on a device the strip does not show playing it (another TV plays another title, or nothing is listed) keeps its watch button and sheet, never another TV’s controls', async (own) => {
  const now = Date.now();
  for (const [device, strip] of [
    ['Living room TV (Plex)', [{ ...playing(now), player: 'p-other', name: 'Made-Up Bedroom TV', ratingKey: '9999', kind: 'movie', title: 'Another Film', episode: null, href: null }]],
    ['Made-Up Kitchen iPad', []],
  ]) {
    const list = history(now).map((w, i) => (i === 0 ? { ...w, playingOn: device } : w));
    const { page } = own(await open('/watched', { '/api/plex/history': list, '/api/tvs/now': strip }));
    const first = page.locator('[data-watch]').first();
    await first.waitFor({ timeout: LONG });
    await aMoment();
    // The plain button, and the card still says where Plex sees it playing.
    assert.equal(clean(await first.innerText()), fill(en.watch.continueFrom, { at: '33:17' }), device);
    assert.ok(clean(await page.locator('li').first().innerText()).includes(fill(en.watched.playingOn, { device })), device);
    await first.tap();
    await sheet(page).waitFor({ timeout: LONG });
    assert.equal(await page.locator('[data-mini-panel]').count(), 0, `${device}: another TV's controls opened`);
  }
});

drive('rows that arrive after the sheet is shown never move the rows under the finger: the Apple TVs come below, the one used last only marked', async (own) => {
  const late = () =>
    new Promise((r) =>
      setTimeout(() => r(appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3 }), APPLE_TV_2({ paired: true, pairedAt: Date.now() - 5 * 86400e3 })])), 1500),
    );
  const { page } = own(await open(`/movies/${FILM.id}`, { '/api/appletvs': late }, { last: `atv:${DEN}` }));
  await openSheet(page);
  const before = await places(page);
  assert.deepEqual(before, ['plex', `tv:${TVS[0].id}`, `tv:${TVS[1].id}`]);
  assert.ok(await until(async () => (await places(page)).length === 5), 'the Apple TVs did not come');
  assert.deepEqual(await places(page), [...before, `atv:${DEN}`, `atv:${APPLE_TV_2().id}`]);
  assert.match(clean(await sheet(page).getByRole("button").filter({ has: page.locator(`[data-watch-place="atv:${DEN}"]`) }).innerText()), new RegExp(en.watch.last));
});

// ---- One place, one story (title-status): the owner saw three lines under one button (0.9.283) ----

const CAST_DEV = 'c0ffee012345';
/** The film playing by Google Cast, as GET /api/tvs/now lists it (core/src/tv/directnow.ts). */
const castPlaying = (now) => ({
  player: `cast:${CAST_DEV}`, tv: `cast:${CAST_DEV}`, via: 'cast', name: "Made-Up Guests' TV · Google Cast", ratingKey: '6001', kind: 'movie',
  title: FILM.title, episode: null, thumb: null, state: 'playing', time: 13_000, duration: 119 * MIN, at: now,
  subtitles: [], audio: [], canVolume: false, canPower: false, hasNext: false, hasPrev: false, autoNext: false, href: `/movies/${FILM.id}`,
});

drive('a title playing somewhere has one block under its title: where it plays, its position and Stop, and no second line saying the same', async (own) => {
  const sent = [];
  const { page } = own(await open(`/movies/${FILM.id}`, { '/api/tvs/now': (_q, ctx) => [castPlaying(Date.now())], 'POST /api/tvs/control': (req) => (sent.push(req.body), { ok: true }) }));
  const block = page.locator('[data-watch-playing]');
  await block.waitFor({ timeout: LONG });
  const text = clean(await block.innerText());
  assert.match(text, /Made-Up Guests' TV · Google Cast/);
  assert.match(text, /0:1\d of 1:59:00/);
  // Nothing else under the button says it plays.
  assert.equal(await page.locator('[data-cast-said], [data-air-said], [data-atv-play-said]').count(), 0);
  await block.getByRole('button', { name: en.watch.stop, exact: true }).click();
  assert.ok(await until(() => sent.length === 1), 'Stop was not sent');
  assert.deepEqual([sent[0].player, sent[0].action, sent[0].key], [`cast:${CAST_DEV}`, 'stop', '6001']);
});

drive("a new play from the page clears the line of an earlier attempt that failed; only the latest attempt's line stays", async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, {
    '/api/plex/positions': { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } },
    [`POST /api/appletvs/${DEN}/play`]: reply(409, { error: 'plex_not_connected' }),
    '/api/cast': { devices: { [CAST_DEV]: castView() } },
    [`POST /api/cast/${CAST_DEV}/play`]: { ok: true, since: Date.now() },
  }));
  await openSheet(page);
  await row(page, `atv:${DEN}`).tap();
  const failed = page.locator('[data-atv-play-said]');
  await failed.waitFor({ timeout: LONG });
  assert.match(clean(await failed.innerText()), new RegExp(en.tvs.err.plex_not_connected.split(' — ')[0]));
  await openSheet(page);
  assert.ok(await until(async () => (await row(page, `cast:${CAST_DEV}`).count()) === 1), 'no Cast row');
  await row(page, `cast:${CAST_DEV}`).tap();
  await page.locator('[data-cast-said]').waitFor({ timeout: LONG });
  assert.equal(await page.locator('[data-atv-play-said]').count(), 0, "the earlier attempt's line is gone");
});
