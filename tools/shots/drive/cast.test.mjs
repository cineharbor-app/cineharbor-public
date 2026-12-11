// Drives the built page (core/public) through playing a film on a TV by Google Cast (web/src/components/Cast.tsx):
// the watch sheet's row "Play on <TV> (Google Cast)", what it sends (from where Plex keeps it, or from the start), the
// line that follows the play with Stop, and how it ended. Behind the mocked /api/cast stands a real session: Core's own
// CastSession (core/src/tv/cast/session.ts) to a stand-in Cast device over TLS on the loopback
// (core/test/caststandin.ts), so what the device is sent, and what it says back, are the device's own. Made-up names
// only. English at 412 x 915.
// Run: npm run build -w web && node --test tools/shots/drive/cast.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, castView } from '../fixtures/base.mjs';
import { MOVIES } from '../fixtures/library.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import { CastError, CastSession } from '../../../core/src/tv/cast/session.ts';
import { StandInCast } from '../../../core/test/caststandin.ts';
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
const devices = [];
before(async () => {
  if (skip) return;
  assert.ok(fs.existsSync(`${BUILD}/index.html`), 'no built page in core/public: run "npm run build -w web" first');
  server = await startServer(BUILD, () => mocks);
  browser = await openBrowser(playwright);
});
after(async () => {
  if (browser) await closeBrowser();
  await server?.close();
  for (const d of devices) await d.stop();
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
const DEV = 'c0ffee012345';
const LO = [127, 0, 0, 1].join('.');
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));
const clean = (s) => s.replace(/[⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();

/**
 * A pretend Core over a real session: the page's play opens Core's CastSession to the stand-in device (TLS), loads the
 * film from where Plex keeps it (600 s) or from 0, and the view is what the device says back at each look.
 */
async function pretendCore(script = {}) {
  const device = new StandInCast({ playsFor: 10_000, duration: 7080, ...script });
  devices.push(device);
  await device.start();
  const core = { view: castView(), sent: [], session: null };
  const end = (e) => (core.view = { ...core.view, phase: null, positionSec: null, durationSec: null, last: { at: Date.now(), end: e } });
  const answers = {
    '/api/cast': async () => {
      if (core.session && core.view.phase === 'playing') {
        const i = await core.session.info(1500);
        if (i && (i.state === 'playing' || i.state === 'paused')) core.view = { ...core.view, positionSec: i.positionSec, durationSec: i.durationSec, paused: i.state === 'paused' };
      }
      return { devices: { [DEV]: core.view } };
    },
    [`POST /api/cast/${DEV}/play`]: (req) => {
      core.sent.push({ what: 'play', body: req.body });
      const since = Date.now();
      core.view = { ...core.view, phase: 'connecting', since, how: 'direct' };
      CastSession.start({ host: LO, port: device.port, load: (here) => ({ url: `http://${here}:8480/api/cast/stream/0123456789abcdef0123456789abcdef/library/parts/11/1/file.mp4`, contentType: 'video/mp4', startSec: req.body.from === 'start' ? 0 : 600, durationSec: 7080 }), stepMs: 3000, trace: () => {} })
        .then((s) => {
          core.session = s;
          core.view = { ...core.view, phase: 'playing' };
        })
        .catch((e) => end(e instanceof CastError && e.code === 'load_failed' ? 'device_refused' : 'device_no_answer'));
      return { ok: true, since };
    },
    [`POST /api/cast/${DEV}/stop`]: async (req) => {
      core.sent.push({ what: 'stop', body: req.body });
      await core.session?.stop(1500);
      core.session?.close();
      end('stopped');
      return { ok: true };
    },
  };
  return { core, device, answers };
}

async function open(route, more = {}) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  mocks = createMocks(layer(baseFixtures(ctx), more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page };
}
const sheet = (page) => page.getByRole('dialog');
const KEPT = { '/api/plex/positions': { known: true, movie: { offsetMs: 10 * MIN, durationMs: 118 * MIN } } };
async function openSheet(page) {
  const b = page.locator('[data-watch]').first();
  await b.waitFor({ timeout: LONG });
  await b.tap();
  await sheet(page).waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 450));
}

drive('the sheet offers "Play on <TV> (Google Cast)"; its tap sends the film from where Plex keeps it to the device, the line follows the device\'s own positions, and Stop stops it', async (own) => {
  const { core, device, answers } = await pretendCore();
  const { page } = own(await open(`/movies/${FILM.id}`, { ...answers, ...KEPT }));
  await openSheet(page);
  const row = sheet(page).locator(`[data-watch-place="cast:${DEV}"]`);
  await row.waitFor({ timeout: LONG });
  assert.equal(clean(await row.innerText()), fill(en.cast.row, { name: 'Made-Up Den TV' }));
  await row.tap();
  assert.ok(await until(() => device.loads.length === 1), 'the device was sent nothing');
  assert.equal(core.sent[0].body.from, 'kept');
  assert.ok(core.sent[0].body.key || core.sent[0].body.q, 'the title is sent as the TV buttons send it');
  assert.equal(device.loads[0].currentTime, 600);
  assert.equal(device.launches, 1, "the device's player was launched once");
  const line = page.locator('[data-cast-said]');
  // The device said 602 s, then more: the line says the device's own position, of the film's length.
  assert.ok(await until(async () => /^Playing on Made-Up Den TV: 1\d:\d\d of 1:58:00/.test(clean(await line.innerText().catch(() => '')))), `the line does not follow the play: ${await line.innerText().catch(() => '')}`);
  await page.locator('[data-cast-stop]').tap();
  assert.ok(await until(() => device.stops === 1), 'the device was not told to stop');
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')).endsWith(en.cast.end.stopped)), 'the end is not said');
  assert.equal(await page.locator('[data-cast-stop]').count(), 0, 'no Stop once it ended');
});

drive('"From the start" in the sheet sends the film from its beginning', async (own) => {
  const { core, device, answers } = await pretendCore();
  const { page } = own(await open(`/movies/${FILM.id}`, { ...answers, ...KEPT }));
  await openSheet(page);
  await sheet(page).locator('[data-watch-from] button').nth(1).tap();
  const row = sheet(page).locator(`[data-watch-place="cast:${DEV}"]`);
  await row.waitFor({ timeout: LONG });
  await row.tap();
  assert.ok(await until(() => device.loads.length === 1));
  assert.equal(core.sent[0].body.from, 'start');
  assert.equal(device.loads[0].currentTime, 0);
  await page.locator('[data-cast-stop]').tap().catch(() => {});
});

drive('a film the device refuses is said in plain words, with what to do next', async (own) => {
  const { answers } = await pretendCore({ load: 'fail' });
  const { page } = own(await open(`/movies/${FILM.id}`, answers));
  await openSheet(page);
  await sheet(page).locator(`[data-watch-place="cast:${DEV}"]`).tap();
  const line = page.locator('[data-cast-said]');
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')).endsWith(en.cast.end.device_refused)), 'the refusal is not said');
});

drive('with no TV with Google Cast at home the sheet has no such row', async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`));
  await openSheet(page);
  await sheet(page).locator('[data-watch-place="plex"]').waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await sheet(page).locator('[data-watch-place^="cast:"]').count(), 0);
});

drive('a tablet that refuses the film is named as a tablet, not "the TV" (backlog item 9)', async (own) => {
  const { core, answers } = await pretendCore({ load: 'fail' });
  core.view = { ...core.view, name: 'Kitchen Tablet', model: 'Pixel Tablet', form: 'tablet' };
  const { page } = own(await open(`/movies/${FILM.id}`, answers));
  await openSheet(page);
  await sheet(page).locator(`[data-watch-place="cast:${DEV}"]`).tap();
  const line = page.locator('[data-cast-said]');
  const want = fill(en.cast.endOwn.device_refused, en.cast.form.tablet);
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')).endsWith(want)), `the tablet is not named: ${await line.innerText().catch(() => '')}`);
  assert.ok(!clean(await line.innerText()).includes('The TV'));
});

drive('a copied picture the device did not play says to try again, as Plex now prepares the picture (backlog item 9)', async (own) => {
  const now = Date.now();
  let played = false;
  const { page } = own(
    await open(`/movies/${FILM.id}`, {
      '/api/cast': () => ({ devices: { [DEV]: played ? castView({ last: { at: Date.now(), end: 'device_error', why: 'copy_refused' } }) : castView() } }),
      [`POST /api/cast/${DEV}/play`]: () => ((played = true), { ok: true, since: now }),
    }),
  );
  await openSheet(page);
  await sheet(page).locator(`[data-watch-place="cast:${DEV}"]`).tap();
  const line = page.locator('[data-cast-said]');
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')).endsWith(en.cast.end.copy_refused)), `not said: ${await line.innerText().catch(() => '')}`);
});
