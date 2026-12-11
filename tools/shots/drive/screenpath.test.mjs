// Drives the built page (core/public) through the path to the screen (screen-path-1, web/src/components/ScreenPath.tsx):
// the "Connected to" row of an Apple TV, the switchers under Devices at home, and the walk's line under the watch
// button. Every /api answer is mocked (a pretend Core that keeps what the page saves). Made-up names only.
// Run: npm run build -w web && node --test tools/shots/drive/screenpath.test.mjs
// English at 412 x 915.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, APPLE_TV, APPLE_TV_2, airView, appleTvs, screen, SWITCHER } from '../fixtures/base.mjs';
import { MOVIES } from '../fixtures/library.mjs';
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
    const pages = [];
    try {
      await fn((h) => (pages.push(h.page), h));
    } finally {
      for (const p of pages) await p.context().close().catch(() => {});
    }
  });
}


const FILM = MOVIES[0];
const DEN = APPLE_TV().id;
const STUDY = APPLE_TV_2().id;
const clean = (s) => s.replace(/[⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();

/** A pretend Core that keeps the paths and switchers as the page saves them. */
function pretendCore() {
  const core = { paths: {}, switchers: [SWITCHER], sent: [] };
  const answers = {
    '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3 }), APPLE_TV_2()]),
    '/api/screen': () => screen({ paths: core.paths, switchers: core.switchers }),
    '/api/screen/inputs/uuid%3Alg-living': () => (core.sent.push({ what: 'inputs' }), { inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_4', label: 'Switcher input' }] }),
    [`PUT /api/screen/path/atv-${STUDY}`]: (req) => {
      core.sent.push({ what: 'put', body: req.body });
      core.paths = { ...core.paths, [`atv-${STUDY}`]: { tv: req.body.tv, input: req.body.input, inputLabel: req.body.inputLabel, ...(req.body.byHand ? { byHand: true } : {}), ...(req.body.switcher ? { switcher: { id: req.body.switcher, port: req.body.port } } : {}) } };
      return { ok: true };
    },
    'POST /api/screen/switchers': (req) => {
      core.sent.push({ what: 'switcher', body: req.body });
      core.switchers = [...core.switchers, { id: '0a0b0c0d0e0f', name: req.body.name, kind: req.body.kind, ports: 8, wired: false, tv: null, input: null, inputLabel: null, portNames: {} }];
      return { ok: true, id: '0a0b0c0d0e0f' };
    },
  };
  return { core, answers };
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

drive("an Apple TV's path to the screen is set on its card: the TV, an input read from the TV with its own label, a switcher and its port", async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open('/settings', answers));
  const row = page.locator(`[data-screen-path="atv-${STUDY}"]`);
  await row.waitFor({ timeout: LONG });
  assert.match(clean(await row.innerText()), new RegExp(`${en.screen.connectedTo} ${en.screen.notSet}`));
  await row.locator('[data-screen-edit]').tap();
  await row.locator('[data-screen-read]').tap();
  await row.locator('[data-screen-input]').waitFor({ timeout: LONG });
  assert.deepEqual(await row.locator('[data-screen-input] option').allInnerTexts(), ['HDMI 1', 'Switcher input']);
  await row.locator('[data-screen-input]').selectOption('HDMI_4');
  // The switcher feeds the living room TV's HDMI 4 (its own card says so): choosing it takes that TV and input.
  await row.locator('[data-screen-switcher]').selectOption(SWITCHER.id);
  assert.deepEqual(await row.locator('[data-screen-input] option').allInnerTexts(), ['HDMI 4']);
  // The switcher's ports by their names.
  assert.ok((await row.locator('[data-screen-port] option').allInnerTexts()).includes('Port 1 · Google TV Streamer'));
  await row.locator('[data-screen-port]').selectOption('3');
  await row.locator('[data-screen-save]').tap();
  assert.ok(await until(() => core.sent.some((s) => s.what === 'put')));
  assert.deepEqual(core.sent.find((s) => s.what === 'put').body, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'HDMI 4', switcher: SWITCHER.id, port: 3 });
  assert.ok(await until(async () => clean(await row.innerText()).includes(`Living room TV · HDMI 4 · through ${SWITCHER.name}, port 3`)), 'the row does not say the path');
});

drive("when the TV's inputs cannot be read, the row says why, and an input chosen by hand (HDMI 1 to 4) is saved and said as chosen by hand", async (own) => {
  const { core, answers } = pretendCore();
  let why = 'not_paired';
  const { page } = own(await open('/settings', { ...answers, '/api/screen/inputs/uuid%3Alg-living': () => (core.sent.push({ what: 'inputs' }), { inputs: null, why }) }));
  const row = page.locator(`[data-screen-path="atv-${STUDY}"]`);
  await row.waitFor({ timeout: LONG });
  await row.locator('[data-screen-edit]').tap();
  // Offered at once, before any read.
  assert.deepEqual(await row.locator('[data-screen-hand] option').allInnerTexts(), ['—', 'HDMI 1', 'HDMI 2', 'HDMI 3', 'HDMI 4']);
  assert.ok(await row.locator('[data-screen-save]').isDisabled(), 'no input, no save');
  await row.locator('[data-screen-read]').tap();
  const said = row.locator('[data-screen-read-why]');
  assert.ok(await until(async () => (await said.count()) === 1));
  assert.equal(await said.getAttribute('data-screen-read-why'), 'not_paired');
  assert.equal(clean(await said.innerText()), en.screen.readWhy.not_paired);
  // Each reason has its own sentence.
  for (const w of ['unreachable', 'refused', 'no_reply']) {
    why = w;
    await row.locator('[data-screen-read]').tap();
    assert.ok(await until(async () => (await said.getAttribute('data-screen-read-why').catch(() => null)) === w), w);
    assert.equal(clean(await said.innerText()), en.screen.readWhy[w]);
  }
  await row.locator('[data-screen-hand]').selectOption('HDMI_3');
  assert.ok(clean(await row.innerText()).includes(en.screen.byHandNote), 'the note under a hand choice');
  await row.locator('[data-screen-save]').tap();
  assert.ok(await until(() => core.sent.some((s) => s.what === 'put')));
  assert.deepEqual(core.sent.find((s) => s.what === 'put').body, { tv: 'uuid:lg-living', input: 'HDMI_3', inputLabel: 'HDMI 3', byHand: true });
  assert.ok(await until(async () => clean(await row.innerText()).includes(`Living room TV · HDMI 3 (${en.screen.byHandMark})`)), 'the row does not say the input was chosen by hand');
});

drive('a switcher is added on its card, by hand', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open('/settings', answers));
  const part = page.locator('[data-switchers]');
  await part.waitFor({ timeout: LONG });
  await part.locator('[data-switcher-add]').tap();
  assert.ok(await part.locator('[data-switcher-save]').isDisabled(), 'no name, no save');
  await part.locator('[data-switcher-name]').fill('Bedroom switcher');
  await part.locator('[data-switcher-save]').tap();
  assert.ok(await until(() => core.sent.some((s) => s.what === 'switcher')));
  assert.deepEqual(core.sent.find((s) => s.what === 'switcher').body, { name: 'Bedroom switcher', kind: 'manual', ports: 8 });
  assert.ok(await until(async () => (await part.locator('[data-switcher]').count()) === 2));
});

drive("a switcher's port is named with the device on it, and a tap on a port says each step of turning the TV there", async (own) => {
  const { core, answers } = pretendCore();
  const pressed = [];
  const { page } = own(
    await open('/settings', {
      ...answers,
      '/api/screen': () => screen({ paths: core.paths, switchers: core.switchers, players: [{ key: 'cast-c0ffee012345', name: 'Living Room Streamer' }] }),
      [`PUT /api/screen/switchers/${SWITCHER.id}/ports/3`]: (req) => {
        core.sent.push({ what: 'name', body: req.body });
        core.switchers = core.switchers.map((x) => (x.id === SWITCHER.id ? { ...x, portNames: { ...x.portNames, 3: req.body } } : x));
        return { ok: true };
      },
      [`POST /api/screen/switchers/${SWITCHER.id}/press/3`]: () => (pressed.push(Date.now()), { ok: true, since: Date.now() }),
      [`/api/screen/switchers/${SWITCHER.id}/walk`]: () => ({ walk: pressed.length ? { at: pressed[0], ms: 5000, port: 3, steps: [{ step: 'tv', end: 'on' }, { step: 'input', end: 'switched' }, { step: 'switcher', end: 'manual' }] } : null }),
    }),
  );
  const box = page.locator(`[data-switcher="${SWITCHER.id}"]`);
  await box.waitFor({ timeout: LONG });
  assert.match(await box.innerText(), /Living room TV · HDMI 4/);
  await box.locator('[data-switcher-port-edit="3"]').tap();
  await box.locator('[data-switcher-port-device]').selectOption('cast-c0ffee012345');
  assert.equal(await box.locator('[data-switcher-port-name]').inputValue(), 'Living Room Streamer', 'the linked device names an empty port');
  await box.locator('[data-switcher-port-save]').tap();
  assert.ok(await until(() => core.sent.some((x) => x.what === 'name')));
  assert.deepEqual(core.sent.find((x) => x.what === 'name').body, { name: 'Living Room Streamer', device: 'cast-c0ffee012345' });
  await box.locator('[data-switcher-press="3"]').tap();
  const line = box.locator('[data-switcher-line]');
  assert.ok(await until(async () => clean(await line.innerText().catch(() => '')) === `${en.screen.walkLeadPort.replace('{{n}}', '3')} ${en.screen.walk.tv.on} · ${en.screen.walk.input.switched} · ${en.screen.walk.switcher.manual.replace('{{port}}', '3')}`), 'the line does not say the steps');
});

drive("before a play, the walk of the path is said under the watch button: each step, and the switcher's port to set by hand", async (own) => {
  const now = Date.now();
  const { page } = own(
    await open(`/movies/${FILM.id}`, {
      '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3 })]),
      '/api/airplay': () => ({ boxes: { [DEN]: airView({ paired: 'pin', phase: 'playing', since: now }) } }),
      [`POST /api/airplay/${DEN}/play`]: () => ({ ok: true, since: Date.now() }),
      [`/api/screen/walk/atv-${DEN}`]: () => ({ path: true, walk: { at: Date.now(), ms: 9000, port: 3, steps: [{ step: 'tv', end: 'woken' }, { step: 'input', end: 'failed' }, { step: 'switcher', end: 'manual' }] } }),
    }),
  );
  const b = page.locator('[data-watch]').first();
  await b.waitFor({ timeout: LONG });
  await b.tap();
  await page.getByRole('dialog').waitFor({ timeout: LONG });
  await new Promise((r) => setTimeout(r, 450));
  await page.getByRole('dialog').locator(`[data-watch-place="air:${DEN}"]`).tap();
  const line = page.locator(`[data-path-line="atv-${DEN}"]`);
  assert.ok(await until(() => line.isVisible()), 'no line for the path');
  assert.equal(clean(await line.innerText()), `${en.screen.walkLead} ${en.screen.walk.tv.woken} · ${en.screen.walk.input.failed} · ${en.screen.walk.switcher.manual.replace('{{port}}', '3')}`);
});
