// Drives the card "When a file has several sound tracks, choose English" in Settings (web/src/components/SoundPanel.tsx)
// on the built page (core/public), with every /api answer mocked by the shots harness, in Playwright: the box always
// shows what home holds (each answer, and after a save every newer answer of the card's poll — a change made on another
// device, a new count), the count line says one and many in their own words and is not there at none, a slow save
// shows the value tapped until home answers, and a refusal and a lost answer are each said in their own words, the
// line staying with the read the card makes of home and going with a newer answer of home.
// docs/STATE-MACHINES.md 13.5. A phone, 412 x 915, English, and Hebrew for the count line and the failures.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, drop, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';
import he from '../../../web/src/i18n/he.ts';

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

/** Runs a driving test and always closes its pages. */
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

/**
 * Home as the mocks answer it: `home` is what Core holds now (the GET answers it), `post` answers a save (by default
 * home takes it and answers what it holds then). Every page of a test shares it, as two devices share one home.
 */
function homeWith(home, post, lang = 'en') {
  const ctx = { lang, width: 412, now: Date.now() };
  const sent = [];
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/plex/sound': () => ({ ...home }),
      'POST /api/plex/sound': (req) => {
        sent.push(req.body);
        if (post) return post(req);
        home.enabled = req.body.enabled;
        return { ...home };
      },
    }),
    ctx,
  );
  return sent;
}

/** Settings in a new tab of its own; `clock`: the page's timers are the test's (to bring the card's next poll). */
async function open(lang = 'en', clock = false) {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: lang, hasTouch: true });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  const page = await context.newPage();
  if (clock) await page.clock.install();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  return page;
}

const box = (page, words = en) => page.getByRole('checkbox', { name: words.plexSound.enabled, exact: true });
const many = (words, n) => words.plexSound.chosenMany.replace('{{n}}', String(n));
/** The count line shown, if any (one of the two sentences, for any number), without the marks that keep a number in its place. */
async function countLine(page, words = en) {
  const clean = (x) => x.replace(/[\u2066-\u2069\u200e\u200f]/g, '').trim();
  const lines = (await page.locator('#plex-sound p').allTextContents()).map(clean);
  const re = new RegExp(`^${words.plexSound.chosenMany.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('\\{\\{n\\}\\}', '\\d+')}$`);
  return lines.find((l) => l === words.plexSound.chosenOne || re.test(l)) ?? null;
}

drive('the box matches each answer; no count line at none; the sentence for one file and for many, in both languages', async (own) => {
  for (const [lang, words] of [['en', en], ['he', he]]) {
    for (const answer of [{ enabled: true, chosen: 0 }, { enabled: false, chosen: 0 }, { enabled: true, chosen: 1 }, { enabled: false, chosen: 37 }]) {
      homeWith({ ...answer }, undefined, lang);
      const page = own(await open(lang));
      await box(page, words).waitFor({ timeout: LONG });
      assert.equal(await box(page, words).isChecked(), answer.enabled, `${lang} ${JSON.stringify(answer)}: the box`);
      const want = answer.chosen === 0 ? null : answer.chosen === 1 ? words.plexSound.chosenOne : many(words, answer.chosen);
      assert.equal(await countLine(page, words), want, `${lang} ${JSON.stringify(answer)}: the count line`);
      await page.context().close();
    }
  }
});

drive('a slow save shows the value tapped and keeps the box still until home answers, then what home saved', async (own) => {
  let answer;
  const home = { enabled: true, chosen: 2 };
  const sent = homeWith(home, (req) => new Promise((r) => (answer = () => ((home.enabled = req.body.enabled), r({ ...home })))));
  const page = own(await open());
  await box(page).waitFor({ timeout: LONG });
  await box(page).click();
  assert.ok(await until(() => sent.length === 1), 'one save sent');
  assert.equal(await box(page).isChecked(), false, 'the value tapped is shown while the save is on its way');
  assert.equal(await box(page).isDisabled(), true, 'and the box waits for the answer');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await box(page).isChecked(), false);
  answer();
  assert.ok(await until(async () => !(await box(page).isDisabled())), 'the box is free again once home answered');
  assert.equal(await box(page).isChecked(), false);
  assert.deepEqual(sent, [{ enabled: false }]);
  assert.equal(await page.getByText(en.plexSound.saveRefused).count() + (await page.getByText(en.plexSound.saveNoAnswer).count()), 0, 'no failure line');
});

// What Core really answers when it does not save the switch (core/src/routes/plex.ts and server.ts' error handler):
// a body that is not a yes or a no, and a store that fails ("database is locked" is SQLite's own message).
const REFUSALS = () => [reply(400, { error: 'bad_request' }), reply(500, { error: 'database is locked' })];

test('the two sentences of a failed save are the ones ruled, in both languages', () => {
  assert.equal(en.plexSound.saveRefused, 'The change was not saved. The switch shows what is saved at home. Try again in a minute.');
  assert.equal(en.plexSound.saveNoAnswer, 'No answer from home, so it is not known whether the change was saved. The switch shows what home last said. Try again when the connection is back.');
  assert.equal(he.plexSound.saveRefused, 'השינוי לא נשמר. המתג מראה את מה ששמור בבית. נסה שוב בעוד דקה.');
  assert.equal(he.plexSound.saveNoAnswer, 'לא התקבלה תשובה מהבית, ולכן לא ידוע אם השינוי נשמר. המתג מראה את מה שהתקבל מהבית לאחרונה. נסה שוב כשהחיבור יחזור.');
});

drive('a save home refused is said in a refusal\'s words, and the box shows what home holds, in both languages', async (own) => {
  for (const [lang, words] of [['en', en], ['he', he]]) {
    for (const refusal of REFUSALS()) {
      homeWith({ enabled: true, chosen: 3 }, () => refusal, lang);
      const page = own(await open(lang));
      await box(page, words).waitFor({ timeout: LONG });
      await box(page, words).click();
      await page.getByText(words.plexSound.saveRefused, { exact: true }).waitFor({ timeout: LONG });
      assert.ok(await until(async () => (await box(page, words).isChecked()) === true && !(await box(page, words).isDisabled())), `${lang}: the box shows what home holds: on`);
      assert.equal(await page.getByText(words.plexSound.saveNoAnswer).count(), 0, 'never "no answer" for an answer');
      await page.context().close();
    }
  }
});

drive('the line of a failed save stays with the read it makes of home, and goes when a newer answer of home is shown', async (own) => {
  for (const [lang, words] of [['en', en], ['he', he]]) {
    // A refusal: home holds on. Then a minute later another device has turned it off.
    const home = { enabled: true, chosen: 6 };
    homeWith(home, () => REFUSALS()[1], lang);
    const a = own(await open(lang, true));
    await box(a, words).waitFor({ timeout: LONG });
    await box(a, words).click();
    const refused = a.getByText(words.plexSound.saveRefused, { exact: true });
    await refused.waitFor({ timeout: LONG });
    assert.ok(await until(async () => (await box(a, words).isChecked()) === true && !(await box(a, words).isDisabled())), `${lang}: the box shows what home holds`);
    assert.equal(await refused.count(), 1, `${lang}: the line stays with the card's own read of home`);
    home.enabled = false;
    await a.clock.fastForward(61_000);
    assert.ok(await until(async () => (await box(a, words).isChecked()) === false), `${lang}: the next answer of home is shown`);
    assert.ok(await until(async () => (await refused.count()) === 0), `${lang}: and the line of the refusal goes`);
    // A lost answer whose save home kept: the line stays with the read, and goes with the next answer.
    const kept = { enabled: true, chosen: 7 };
    homeWith(kept, (req) => ((kept.enabled = req.body.enabled), drop()), lang);
    const b = own(await open(lang, true));
    await box(b, words).waitFor({ timeout: LONG });
    await box(b, words).click();
    const lost = b.getByText(words.plexSound.saveNoAnswer, { exact: true });
    await lost.waitFor({ timeout: LONG });
    assert.ok(await until(async () => (await box(b, words).isChecked()) === false), `${lang}: after the read the box shows what home holds: off`);
    assert.equal(await lost.count(), 1, `${lang}: the "no answer" line stays with that read`);
    await b.clock.fastForward(61_000);
    assert.ok(await until(async () => (await lost.count()) === 0), `${lang}: and goes with the next answer of home`);
    assert.equal(await box(b, words).isChecked(), false);
    await a.context().close();
    await b.context().close();
  }
});

drive('a lost answer whose read of home is lost too keeps its line until home answers again', async (own) => {
  const home = { enabled: false, chosen: 2 };
  let cut = false;
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/plex/sound': () => (cut ? drop() : { ...home }),
      'POST /api/plex/sound': (req) => ((home.enabled = req.body.enabled), (cut = true), drop()),
    }),
    ctx,
  );
  const page = own(await open('en', true));
  await box(page).waitFor({ timeout: LONG });
  await box(page).click();
  const lost = page.getByText(en.plexSound.saveNoAnswer, { exact: true });
  await lost.waitFor({ timeout: LONG });
  // The read was lost as well: the box keeps what home last said (off), and the line says so.
  assert.ok(await until(async () => !(await box(page).isDisabled())));
  assert.equal(await box(page).isChecked(), false);
  await page.clock.fastForward(61_000);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await lost.count(), 1, 'a poll that brings no answer does not take the line away');
  // The connection is back: home's answer (on) is shown, and the line goes.
  cut = false;
  await page.clock.fastForward(61_000);
  assert.ok(await until(async () => (await box(page).isChecked()) === true), 'home holds on');
  assert.ok(await until(async () => (await lost.count()) === 0), 'the line goes');
});

drive('a lost answer is said in "no answer" words, and the card reads home again and shows what it holds', async (own) => {
  // The save reached home and was kept, but its answer was lost on the way back.
  const home = { enabled: true, chosen: 4 };
  homeWith(home, (req) => ((home.enabled = req.body.enabled), drop()));
  const page = own(await open());
  await box(page).waitFor({ timeout: LONG });
  await box(page).click();
  await page.getByText(en.plexSound.saveNoAnswer, { exact: true }).waitFor({ timeout: LONG });
  assert.ok(await until(async () => (await box(page).isChecked()) === false), 'after the read the box shows what home holds: off');
});

drive('after a save the card takes every newer answer of its poll: a change made on another device, and a new count', async (own) => {
  const home = { enabled: true, chosen: 5 };
  homeWith(home);
  const a = own(await open('en', true));
  const b = own(await open('en', true));
  for (const p of [a, b]) await box(p).waitFor({ timeout: LONG });
  // A turns it off; then B, which still shows on, turns it off and on again; then files are set to English.
  await box(a).click();
  assert.ok(await until(async () => (await box(a).isChecked()) === false && !(await box(a).isDisabled())));
  await box(b).click();
  assert.ok(await until(async () => (await box(b).isChecked()) === false && !(await box(b).isDisabled())));
  await box(b).click();
  assert.ok(await until(async () => (await box(b).isChecked()) === true && !(await box(b).isDisabled())));
  home.chosen = 9;
  // A minute later each card's poll answers: both show what home holds.
  for (const p of [a, b]) await p.clock.fastForward(61_000);
  for (const p of [a, b]) {
    assert.ok(await until(async () => (await box(p).isChecked()) === true), 'the box shows the change made on the other device');
    assert.ok(await until(async () => (await countLine(p)) === many(en, 9)), 'and the new count');
  }
});
