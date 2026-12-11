// Drives the built page (core/public) through the "what happened last time" lines of Settings (13.23 of
// docs/STATE-MACHINES.md; web/src/components/Outcome.tsx): an old result is gone by its age, a recent one has its
// "×", and the tap sends the line's id and time to Core and takes the line away. A pretend Core keeps the list of
// hidden lines, as core/src/system/outcomes.ts does. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer } from '../mocks.mjs';
import { baseFixtures, APPLE_TV, APPLE_TV_2, appleTvs, airView, selfTestView } from '../fixtures/base.mjs';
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
const HOUR = 3600e3;
const DAY = 24 * HOUR;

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

/** A pretend Core's list of hidden lines, and the dismissals it was sent. */
function pretendOutcomes(now) {
  const core = { dismissed: {}, sent: [] };
  const answers = {
    '/api/outcomes': () => ({ now, shownMs: DAY, dismissed: core.dismissed }),
    'POST /api/outcomes/dismiss': (req) => {
      core.sent.push(req.body);
      core.dismissed = { ...core.dismissed, [req.body.id]: req.body.at };
      return { ok: true };
    },
  };
  return { core, answers };
}

/** A new tab (a phone) on Settings, with the calm install's answers and `more` over them. */
async function open(more, ready) {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  mocks = createMocks(layer(baseFixtures(ctx), more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  await page.locator(ready).first().waitFor({ timeout: LONG });
  return { page };
}

drive('an old result on the Apple TV card is gone, a recent one has its "×", and the tap sends its id and time and takes the line away', async (own) => {
  const now = Date.now();
  const { core, answers } = pretendOutcomes(now);
  const playAt = now - 3 * HOUR;
  const { page } = own(
    await open(
      {
        ...answers,
        '/api/appletvs': () =>
          appleTvs(Date.now(), [
            APPLE_TV({ paired: true, pairedAt: now - 30 * DAY, check: { at: now - 5 * DAY, result: 'no_answer' }, act: { at: now - 8 * DAY, what: 'play', code: 'cut', after: null }, plexKept: true }),
            APPLE_TV_2({ paired: true, pairedAt: now - 30 * DAY, act: { at: playAt, what: 'play', code: 'playing', after: null }, plexKept: true }),
          ]),
        '/api/airplay': { boxes: { [APPLE_TV().id]: airView({ paired: 'pin', lastPair: { at: now - 7 * DAY, end: 'paired' } }) } },
      },
      '[data-atv-box]',
    ),
  );
  const den = page.locator('[data-atv-box]').first();
  const study = page.locator('[data-atv-box]').nth(1);
  await study.locator('[data-atv-act]').waitFor({ timeout: LONG });
  // The week-old order, the five-day-old check and the week-old setup are gone; the remote button has its words.
  assert.equal(await den.locator('[data-atv-act]').count(), 0);
  assert.equal(await den.locator('[data-atv-check-end]').count(), 0);
  assert.equal(await den.locator('[data-air-pair-end]').count(), 0);
  assert.equal((await den.locator('[data-atv-remote-open]').innerText()).trim(), en.atv.remoteOpen);
  assert.ok(!(await page.locator('[data-atv-panel]').innerText()).includes('atv.'), 'no raw key on the card');
  // The play of three hours ago is shown, with its "×".
  const x = study.locator(`[data-outcome-dismiss="atv-act:${APPLE_TV_2().id}"]`);
  assert.equal(await x.getAttribute('aria-label'), en.outcome.dismiss);
  await x.tap();
  await study.locator('[data-atv-act]').waitFor({ state: 'detached', timeout: LONG });
  assert.deepEqual(core.sent, [{ id: `atv-act:${APPLE_TV_2().id}`, at: playAt }]);
  // Another device (a new tab) reads Core's list: the line is not there either.
  const other = own(await open({ ...answers, '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV_2({ paired: true, pairedAt: now - 30 * DAY, act: { at: playAt, what: 'play', code: 'playing', after: null }, plexKept: true })]) }, '[data-atv-box]'));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await other.page.locator('[data-atv-act]').count(), 0);
});

drive('the self-test card: an old test is gone, a recent one can be hidden, and an unchecked sound stays with "I checked it"', async (own) => {
  const now = Date.now();
  const { core, answers } = pretendOutcomes(now);
  const screen = (id, name) => ({ id: `lg-uuid:${id}`, kind: 'lg_tv', name, noPath: false, ways: [{ device: `lg-uuid:${id}`, kind: 'lg_tv', way: 'lg_plex', name }] });
  const run = (id, at, o = {}) => ({ at, end: 'done', plexBack: 'put_back', results: [{ device: `lg-uuid:${id}`, way: 'lg_plex', verdict: 'works', missing: [], unsure: [], steps: [] }], ...o });
  const recentAt = now - 2 * HOUR;
  const { page } = own(
    await open(
      {
        ...answers,
        '/api/selftest': selfTestView({
          screens: [screen('lg-living', 'Living room TV'), screen('lg-den', 'Den TV'), screen('lg-hall', 'Hall TV')],
          lasts: {
            'lg-uuid:lg-living': run('lg-living', recentAt, { woke: [{ tv: 'uuid:lg-living', device: 'lg-uuid:lg-living', apps: [] }] }),
            'lg-uuid:lg-den': run('lg-den', now - 3 * DAY, { woke: [{ tv: 'uuid:lg-den', device: 'lg-uuid:lg-den', apps: [] }] }),
            'lg-uuid:lg-hall': run('lg-hall', now - 4 * DAY, { leftOver: [{ item: 'sound', device: 'lg-uuid:lg-hall', way: 'lg_plex' }] }),
          },
        }),
      },
      '[data-selftest-result]',
    ),
  );
  const block = (id) => page.locator(`[data-selftest-result="lg-uuid:${id}"]`);
  await block('lg-living').waitFor({ timeout: LONG });
  assert.equal(await block('lg-den').count(), 0, 'three days old: gone, with its "Turn it off"');
  // Two hours after the test the TV it turned on is no longer offered to be turned off.
  assert.equal(await page.locator('[data-selftest-turn-off]').count(), 0);
  // The hall TV's test of four days ago keeps only the sound to check, with no "×".
  assert.equal(await block('lg-hall').locator('[data-selftest-checked-sound]').count(), 1);
  assert.equal(await block('lg-hall').locator('[data-outcome-dismiss]').count(), 0);
  assert.equal(await block('lg-hall').locator('[data-selftest-line]').count(), 0);
  await block('lg-living').locator('[data-outcome-dismiss="selftest:lg-uuid:lg-living"]').tap();
  await block('lg-living').waitFor({ state: 'detached', timeout: LONG });
  assert.deepEqual(core.sent, [{ id: 'selftest:lg-uuid:lg-living', at: recentAt }]);
});
