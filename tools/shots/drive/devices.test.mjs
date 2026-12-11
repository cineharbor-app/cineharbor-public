// Drives the built page (core/public) through Settings → Devices at home (devices-1, web/src/components/DevicesPanel.tsx):
// the list of every device CineHarbor could play to, read only. Every /api answer is mocked by the shots harness, in
// Playwright. English at 412 x 915. Run: npm run build -w web && node --test tools/shots/drive/devices.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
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

/** A new tab (English, a phone) on `route`, with the calm install's answers and `more` over them. */
async function open(route, more = {}, lang = 'en') {
  const ctx = { lang, width: 412, now: Date.now() };
  mocks = createMocks(layer(baseFixtures(ctx), more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: lang, hasTouch: true });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, mocks };
}

const row = (page, name) => page.locator('[data-devices] li', { hasText: name });

drive('the card says it is looking, then lists each device under its kind\'s heading with its kind in words, what is true of it today, and whether it is seen now', async (own) => {
  const now = Date.now();
  const core = { searching: true };
  const list = () => ({
    devices: core.searching
      ? []
      : [
          { key: 'a1', kind: 'apple_tv', group: 'apple_tv', label: 'apple_tv', product: null, name: 'Study Apple TV', model: 'AppleTV14,1', today: ['apple_tv_control', 'airplay_play'], seenNow: true, lastSeen: now },
          { key: 'a4', kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Google TV Streamer', name: 'Living Room TV', model: 'Google TV Streamer', today: ['cast_play'], seenNow: true, lastSeen: now },
          { key: 'a3', kind: 'lg', group: 'lg', label: 'lg', product: null, name: 'Den TV', model: null, today: ['lg_control', 'cast_also'], seenNow: false, lastSeen: null },
          { key: 'a2', kind: 'cast_audio', group: 'speaker', label: 'speaker', product: null, name: null, model: 'Nest Audio', today: ['sound_only'], seenNow: true, lastSeen: now },
        ],
    searching: core.searching,
    searchedAt: core.searching ? null : now,
    failed: false,
    now: Date.now(),
  });
  const { page } = own(await open('/settings', { '/api/devices': () => list() }));
  const card = page.locator('[data-devices]');
  assert.ok(await until(async () => (await card.innerText().catch(() => '')).includes(en.devices.searching)), 'the looking line');
  core.searching = false;
  assert.ok(await until(async () => (await page.locator('[data-devices] li').count()) === 4), 'the list');
  // One heading per kind, in the card's order, each over its own devices.
  const groups = page.locator('[data-device-group]');
  assert.deepEqual(await groups.evaluateAll((els) => els.map((e) => e.getAttribute('data-device-group'))), ['apple_tv', 'cast', 'lg', 'speaker']);
  assert.deepEqual((await groups.locator('h4').allInnerTexts()).map((x) => x.toLowerCase()), [en.devices.group.apple_tv, en.devices.group.cast, en.devices.group.lg, en.devices.group.speaker].map((x) => x.toLowerCase()));
  const apple = await row(page, 'Study Apple TV').innerText();
  for (const w of [en.devices.label.apple_tv, 'AppleTV14,1', en.devices.today.apple_tv_control, en.devices.today.airplay_play, en.devices.seenNow]) assert.ok(apple.includes(w), w);
  // A Google device by its own model, in words, once.
  const streamer = row(page, 'Living Room TV');
  assert.equal(await streamer.locator('[data-device-kind]').innerText(), 'Google TV Streamer');
  assert.ok((await streamer.innerText()).includes(en.devices.today.cast_play));
  const speaker = await row(page, en.devices.unnamed).innerText();
  for (const w of [en.devices.label.speaker, 'Nest Audio', en.devices.today.sound_only]) assert.ok(speaker.includes(w), w);
  const den = row(page, 'Den TV');
  assert.equal(await den.getAttribute('data-seen'), 'not');
  assert.ok((await den.innerText()).includes(en.devices.neverSeen));
  assert.ok((await den.innerText()).includes(en.devices.today.lg_control));
  assert.ok((await den.innerText()).includes(en.devices.today.cast_also));
  // Nothing of the old "could take later" words.
  assert.ok(!(await page.locator('[data-devices]').innerText()).includes('Could take later'));
  // Read only: the card asks for the list, and sends nothing.
  assert.deepEqual(mocks.calls.filter((c) => c.includes('/api/devices') && !c.startsWith('GET ')), []);
});

drive('a device not seen now says when it was last seen, and a search that found nothing in time says so in plain words', async (own) => {
  const now = Date.now();
  const { page } = own(
    await open('/settings', {
      '/api/devices': { devices: [{ key: 'a1', kind: 'airplay_audio', group: 'speaker', label: 'speaker', product: null, name: 'Kitchen Speaker', model: 'AudioAccessory5,1', today: ['sound_only'], seenNow: false, lastSeen: now - 60_000 }], searching: false, searchedAt: now, failed: true, now },
    }),
  );
  assert.ok(await until(() => row(page, 'Kitchen Speaker').isVisible()));
  assert.match(await row(page, 'Kitchen Speaker').innerText(), /Not seen now · last seen at \d\d:\d\d/);
  assert.ok((await page.locator('[data-devices]').innerText()).includes(en.devices.failed));
});

drive('a device last seen before today says the day too', async (own) => {
  const now = Date.now();
  const { page } = own(await open('/settings', { '/api/devices': { devices: [{ key: 'a1', kind: 'cast_tv', group: 'cast', label: 'cast_tv', product: null, name: 'Living Room TV', model: null, today: ['cast_play'], seenNow: false, lastSeen: now - 26 * 3600_000 }], searching: false, searchedAt: now, failed: false, now } }));
  assert.ok(await until(() => row(page, 'Living Room TV').isVisible()));
  assert.match(await row(page, 'Living Room TV').innerText(), /Not seen now · last seen on \w+, \w+ \d+ at \d\d:\d\d/);
});

drive('an Apple TV not set up for AirPlay says so, and its link brings the Apple TV card into view', async (own) => {
  const now = Date.now();
  const { page } = own(
    await open('/settings', {
      '/api/devices': { devices: [{ key: 'a1', kind: 'apple_tv', group: 'apple_tv', label: 'apple_tv', product: null, name: 'Den Apple TV', model: 'AppleTV11,1', today: ['airplay_setup'], seenNow: true, lastSeen: now }], searching: false, searchedAt: now, failed: false, now },
    }),
  );
  const den = row(page, 'Den Apple TV');
  assert.ok(await until(() => den.isVisible()));
  assert.ok((await den.innerText()).includes(en.devices.today.airplay_setup));
  await page.locator('[data-atv-panel]').waitFor({ timeout: LONG });
  // Away from the Apple TV card first, then the link.
  await den.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.querySelector('[data-devices]')?.scrollIntoView({ block: 'end' }));
  await den.locator('[data-device-to-atv]').tap();
  assert.ok(
    await until(async () => {
      const box = await page.locator('[data-atv-panel]').boundingBox();
      return !!box && box.y >= -2 && box.y < 300;
    }),
    'the Apple TV card is not brought into view',
  );
});

drive('a Google Cast device that is its own screen (a tablet) has no "Connected to"; a player plugged into a TV keeps it', async (own) => {
  const now = Date.now();
  const { page } = own(
    await open('/settings', {
      '/api/devices': {
        devices: [
          { key: 'c0ffee012345', kind: 'cast_tv', group: 'cast', label: 'cast_device', product: 'Google TV Streamer', name: 'Living Room TV', model: 'Google TV Streamer', today: ['cast_play'], seenNow: true, lastSeen: now },
          { key: 'ab12cd34ef56', kind: 'cast_tv', group: 'cast', label: 'cast_screen', product: null, name: 'Kitchen Tablet', model: 'Pixel Tablet', ownScreen: true, today: ['cast_play'], seenNow: true, lastSeen: now },
        ],
        searching: false,
        searchedAt: now,
        failed: false,
        now,
      },
    }),
  );
  assert.ok(await until(() => row(page, 'Kitchen Tablet').isVisible()));
  assert.ok(await until(async () => (await row(page, 'Living Room TV').locator('[data-screen-path]').count()) === 1), 'the Streamer has "Connected to"');
  assert.ok((await row(page, 'Living Room TV').innerText()).includes(en.screen.connectedTo));
  await aMoment();
  assert.equal(await row(page, 'Kitchen Tablet').locator('[data-screen-path]').count(), 0, 'the tablet has none');
  assert.ok(!(await row(page, 'Kitchen Tablet').innerText()).includes(en.screen.connectedTo));
});
