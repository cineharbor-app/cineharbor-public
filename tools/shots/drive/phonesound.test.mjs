// Drives the built page (core/public) through "Sound on the phone" in the mini player's open controls
// (web/src/components/PhoneSound.tsx; Core's side core/src/tv/phonesound.ts, the app's PhoneSoundPlayer;
// docs/STATE-MACHINES.md 10.36 and 15.14): shown only inside the Android app (its bridge stood in for, ../appbridge.mjs),
// on tells Core and then the app, off stops the app first and then tells Core, a refusal starts nothing, "Sync again"
// goes to the app, and a record another phone turned on is never played here. Every /api answer is mocked. English at
// 412 x 915. Run: npm run build -w web && node --test tools/shots/drive/phonesound.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { MOVIES } from '../fixtures/library.mjs';
import { filmPlaying } from '../states/player.mjs';
import { standInApp } from '../appbridge.mjs';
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

const ID = '0123456789abcdef0123456789abcdef';
const FILM = MOVIES[2];
/** A film of the library playing by Google Cast on a made-up TV, with Core's word on the sound on the phone (`view`). */
const castFilm = (now, view) => ({ ...filmPlaying(now), player: 'cast:c0ffee012345', tv: 'cast:c0ffee012345', via: 'cast', name: 'Made-Up Den TV · Google Cast', subtitles: [], audio: [], canVolume: false, canPower: false, volume: null, autoNext: false, ...(view ? { phoneSound: view } : {}) });

/** A tab on the film's page with the controls open; `app`: inside the Android app; `mine`: the record this phone turned on. */
async function open({ app = true, view = { state: 'off' }, more = {}, mine = null } = {}) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  const shown = { view };
  // `shown.tv`: the TV's own state when it is not playing (the mini player has it, beside Core's word on the sound).
  mocks = createMocks(layer(baseFixtures(ctx), { '/api/tvs/now': () => [{ ...castFilm(Date.now(), shown.view), ...(shown.tv ? { state: shown.tv } : {}) }] }, more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript((m) => {
    localStorage.setItem('cineharbor.lang', 'en');
    if (m) localStorage.setItem('cineharbor.phoneSound', m);
  }, mine);
  if (app) await context.addInitScript(standInApp);
  const page = await context.newPage();
  await page.goto(`${server.url}/movies/${FILM.id}`, { waitUntil: 'load' });
  await page.getByRole('button', { name: en.mini.open, exact: true }).click();
  assert.ok(await until(() => page.getByRole('button', { name: en.mini.back30, exact: true }).isVisible()), 'the controls did not open');
  return { page, shown };
}
const appCalls = (page) => page.evaluate(() => window.__appCalls.map((c) => c.join(' ')));
const toggle = (page) => page.getByRole('switch', { name: en.phoneSound.title });

drive('outside the Android app there is no "Sound on the phone": the page has no player of its own', async (own) => {
  const { page } = own(await open({ app: false }));
  await aMoment();
  assert.equal(await page.locator('[data-phone-sound]').count(), 0);
});

drive("inside the app it is offered only on a play whose way carries it (Core's word on the play)", async (own) => {
  const { page } = own(await open({ view: null }));
  await aMoment();
  assert.equal(await page.locator('[data-phone-sound]').count(), 0);
});

drive('on: Core is told first, then the app plays that record; Core then says it is in step; off stops the app at once, then tells Core', async (own) => {
  let started = 0;
  const { page, shown } = own(
    await open({
      more: {
        'POST /api/phone-sound/start': () => {
          started++;
          shown.view = { state: 'starting', id: ID };
          return { ok: true, id: ID };
        },
        [`POST /api/phone-sound/${ID}/stop`]: () => {
          shown.view = { state: 'off' };
          return { ok: true };
        },
      },
    }),
  );
  await page.getByText(en.phoneSound.off, { exact: true }).waitFor({ timeout: LONG });
  await toggle(page).click();
  assert.ok(await until(async () => (await appCalls(page)).includes(`phoneSoundStart ${ID}`)), 'the app was not told to play the record');
  assert.equal(started, 1);
  const body = mocks.calls.filter((c) => c.startsWith('POST /api/phone-sound/start'));
  assert.equal(body.length, 1);
  // Core's next look: in step, 35 ms behind.
  shown.view = { state: 'in_sync', id: ID, gapMs: -35, tvMuted: true };
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(await page.getByText('Sound 35 ms behind the picture', { exact: true }).isVisible());
  assert.ok(await toggle(page).isChecked());
  await toggle(page).click();
  assert.ok(await until(async () => (await appCalls(page)).includes('phoneSoundStop')), 'the app was not stopped');
  assert.ok(await until(() => mocks.calls.includes(`POST /api/phone-sound/${ID}/stop`)), 'Core was not told');
  const calls = await appCalls(page);
  assert.ok(calls.indexOf('phoneSoundStop') > calls.indexOf(`phoneSoundStart ${ID}`));
  await page.getByText(en.phoneSound.off, { exact: true }).waitFor({ timeout: LONG });
});

drive("while it starts the card says the truth (the phone loading, Plex's refusal), and the app's log goes to Core at once", async (own) => {
  const { page, shown } = own(await open({ view: { state: 'starting', id: ID, phone: 'loading' }, mine: ID }));
  await page.getByText(en.phoneSound.loading, { exact: true }).waitFor({ timeout: LONG });
  const logs = () => mocks.calls.filter((c) => c.startsWith('POST /api/app/log')).length;
  // The page's own send at its load first (startAppSync), so only the send for the trouble is counted after it.
  assert.ok(await until(() => logs() >= 1));
  await aMoment();
  const before = logs();
  // Nov 23: Plex refused for three minutes and the card said "Starting" all along.
  shown.view = { state: 'starting', id: ID, phone: 'error', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.plexRefused, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(await until(() => logs() > before), "the app's log was not sent when the trouble showed");
  // The phone gave up on Plex's refusal: off, and why, for a few minutes.
  shown.view = { state: 'off', ended: 'phone_failed', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.ended.plex_refused, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await toggle(page).isChecked()), 'the switch stayed on');
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
  // An app 1.8.1 or older ended it with no headphones: said truthfully, with what to do.
  shown.view = { state: 'off', ended: 'no_headphones' };
  await page.getByText(en.phoneSound.ended.no_headphones, { exact: true }).waitFor({ timeout: LONG });
});

drive("a refusal the next try cured goes away: refused, then loading, then playing", async (own) => {
  // Nov 23: Plex refused only the first load, the retry worked at once. The card must follow the phone, not the refusal.
  const { page, shown } = own(await open({ view: { state: 'starting', id: ID, phone: 'error', trouble: 'plex_refused' }, mine: ID }));
  await page.getByText(en.phoneSound.plexRefused, { exact: true }).waitFor({ timeout: LONG });
  // The phone loads again. Even if Core still carried the refusal, the page says what the phone says now.
  shown.view = { state: 'starting', id: ID, phone: 'loading', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.loading, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
  shown.view = { state: 'starting', id: ID, phone: 'playing' };
  await page.getByText(en.phoneSound.starting, { exact: true }).waitFor({ timeout: LONG });
  shown.view = { state: 'in_sync', id: ID, gapMs: 20, tvMuted: true, phone: 'playing' };
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
});

drive("a refusal the next try cured never comes back at the end: refused, then loading, then ended by another app's sound", async (own) => {
  const { page, shown } = own(await open({ view: { state: 'starting', id: ID, phone: 'error', trouble: 'plex_refused' }, mine: ID }));
  await page.getByText(en.phoneSound.plexRefused, { exact: true }).waitFor({ timeout: LONG });
  shown.view = { state: 'starting', id: ID, phone: 'loading' };
  await page.getByText(en.phoneSound.loading, { exact: true }).waitFor({ timeout: LONG });
  // The end says its own reason, even if an older refusal came with it.
  shown.view = { state: 'off', ended: 'other_sound', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.ended.other_sound, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
  assert.ok(!(await toggle(page).isChecked()), 'the switch stayed on');
  // Nov 23 itself: the end (an app 1.8.1's "no headphones") said, never the cured refusal.
  shown.view = { state: 'off', ended: 'no_headphones', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.ended.no_headphones, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
});

drive("a pause from the phone pauses the whole play and is no end: the card says paused, the switch stays on, play brings the sound back", async (own) => {
  // The owner, Nov 23: a pause on the headphones (or taking them off) pauses the picture too; play goes on.
  const { page, shown } = own(await open({ view: { state: 'in_sync', id: ID, gapMs: 20, tvMuted: true, phone: 'playing' }, mine: ID }));
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
  shown.tv = 'paused';
  shown.view = { state: 'in_sync', id: ID, gapMs: 10, tvMuted: true, phone: 'paused' };
  await page.getByText(en.phoneSound.paused, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(await toggle(page).isChecked(), 'a pause turned the switch off');
  shown.tv = undefined;
  shown.view = { state: 'in_sync', id: ID, gapMs: 15, tvMuted: true, phone: 'playing' };
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.paused, { exact: true }).isVisible()));
});

drive("while the TV plays, the card never says paused, even when the phone's player says paused (a jump, or the head start after play)", async (own) => {
  // The phone's player reads "paused" while it reopens after a jump, waits for the picture, or gets its head start
  // after the owner pressed play: the picture plays all that time, so "Press play to go on" would be false.
  const { page, shown } = own(await open({ view: { state: 'in_sync', id: ID, gapMs: 20, tvMuted: true, phone: 'playing' }, mine: ID }));
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
  shown.view = { state: 'in_sync', id: ID, gapMs: 1500, tvMuted: true, phone: 'paused' };
  await page.getByText('1500', { exact: false }).first().waitFor({ timeout: LONG });
  await aMoment();
  assert.ok(!(await page.getByText(en.phoneSound.paused, { exact: true }).isVisible()), 'said paused while the TV plays');
  assert.ok(await page.getByText(en.phoneSound.in_sync, { exact: true }).isVisible());
  shown.view = { state: 'drifting', id: ID, gapMs: 1500, tvMuted: true, phone: 'paused' };
  await page.getByText(en.phoneSound.drifting, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.paused, { exact: true }).isVisible()), 'said paused while the TV plays');
  // The TV paused too: now it is true.
  shown.tv = 'paused';
  await page.getByText(en.phoneSound.paused, { exact: true }).waitFor({ timeout: LONG });
});

drive("once the phone plays, the card never says Plex refused, even when a refusal came before", async (own) => {
  // Nov 23: one start refused, the phone asked again 2 s later and Plex said yes. The sound plays on the phone.
  const { page, shown } = own(await open({ view: { state: 'starting', id: ID, phone: 'error', trouble: 'plex_refused' }, mine: ID }));
  await page.getByText(en.phoneSound.plexRefused, { exact: true }).waitFor({ timeout: LONG });
  shown.view = { state: 'starting', id: ID, phone: 'playing', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.starting, { exact: true }).waitFor({ timeout: LONG });
  shown.view = { state: 'in_sync', id: ID, gapMs: 30, tvMuted: true, phone: 'playing', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
  shown.view = { state: 'drifting', id: ID, gapMs: 400, tvMuted: true, phone: 'playing', trouble: 'plex_refused' };
  await page.getByText(en.phoneSound.drifting, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await page.getByText(en.phoneSound.plexRefused, { exact: true }).isVisible()));
});

drive('a refusal says what happened, and the app is never started', async (own) => {
  const { page } = own(await open({ more: { 'POST /api/phone-sound/start': reply(409, { ok: false, error: 'not_playing' }) } }));
  await toggle(page).click();
  await page.getByText(en.phoneSound.err.not_playing, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(!(await appCalls(page)).some((c) => c.startsWith('phoneSoundStart')));
  assert.ok(!(await toggle(page).isChecked()), 'the switch went back to off');
});

drive('out of step: the page says what to do, and "Sync again" goes to the app; a TV Core did not mute is to be muted by hand', async (own) => {
  const { page } = own(await open({ view: { state: 'drifting', id: ID, gapMs: 640, tvMuted: null }, mine: ID }));
  await page.getByText(en.phoneSound.drifting, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(await page.getByText(en.phoneSound.tvNotMuted, { exact: true }).isVisible());
  await page.getByRole('button', { name: en.phoneSound.resync, exact: true }).click();
  assert.ok(await until(async () => (await appCalls(page)).includes('phoneSoundResync')));
});

drive("a record another phone turned on is never played here: the page says so", async (own) => {
  const { page } = own(await open({ view: { state: 'in_sync', id: ID, gapMs: 10, tvMuted: true } }));
  await page.getByText(en.phoneSound.otherPhone, { exact: true }).waitFor({ timeout: LONG });
  await aMoment();
  assert.ok(!(await appCalls(page)).some((c) => c.startsWith('phoneSoundStart')));
});

drive('this phone turned it on and the app lost its player (updated, closed by Android): the app plays it again', async (own) => {
  const { page } = own(await open({ view: { state: 'in_sync', id: ID, gapMs: 10, tvMuted: true }, mine: ID }));
  assert.ok(await until(async () => (await appCalls(page)).includes(`phoneSoundStart ${ID}`)), 'not played again');
  await page.getByText(en.phoneSound.in_sync, { exact: true }).waitFor({ timeout: LONG });
});
