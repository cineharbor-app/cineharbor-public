// Drives the built page (core/public) through what the screen says about AV1 on the TVs: the quiet line under the
// Watch on TV buttons before a play (web/src/components/TvButtons.tsx), the lines in Settings → TVs
// (TvPanel.tsx), and the note in the lists of versions (Av1Note.tsx). Every /api answer is mocked by the shots
// harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, TVS, TVS_AV1, playCheckAv1 } from '../fixtures/base.mjs';
import { releases } from '../fixtures/library.mjs';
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

const FIRST = TVS[0].name;
const SECOND = TVS[1].name;
const warnText = (name) => en.tvs.av1Warn.replace('{{name}}', name);
const warnings = (page) => page.locator('[data-av1-warn]');
// The title's one watch button (web/src/components/WatchButton.tsx); each TV is a row of its sheet "Where to watch?".
const watchButton = (page) => page.locator('[data-watch]').first();
/** The sheet open, its first 400 ms over (it takes no tap before), and the TV's row. */
async function tvRow(page, name) {
  if (!(await page.getByRole('dialog').count())) {
    await watchButton(page).click();
    await page.getByRole('dialog').waitFor({ timeout: LONG });
    await new Promise((r) => setTimeout(r, 450));
  }
  return page.getByRole('dialog').getByRole('button', { name: new RegExp(name) });
}
const checks = () => mocks.calls.filter((c) => c.startsWith('POST /api/tvs/play-check'));
/** The play requests Core got, as sent (the mock keeps each body). */
const playsInto = (sent) => ({ 'POST /api/tvs/play': (req) => (sent.push(req.body), { ok: true }) });

drive('the warning line shows for an AV1 title on a TV known not to play it, and for no other TV', async (own) => {
  const { page } = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': playCheckAv1() }));
  await watchButton(page).waitFor({ timeout: LONG });
  assert.ok(await until(async () => (await warnings(page).count()) === 1), 'the line did not show');
  assert.equal((await warnings(page).first().innerText()).trim(), warnText(FIRST));
  // It is there before any tap, and it names only the TV that does not play AV1.
  assert.ok(!(await warnings(page).first().innerText()).includes(SECOND));
  assert.equal(mocks.calls.filter((c) => c.startsWith('POST /api/tvs/play')).filter((c) => !c.includes('play-check')).length, 0, 'something was played');
  // Both TVs are in the sheet and can be tapped.
  assert.equal(await (await tvRow(page, FIRST)).isEnabled(), true);
  assert.equal(await (await tvRow(page, SECOND)).isEnabled(), true);
});

drive("in Hebrew the line is the Hebrew sentence, with the TV's name kept apart from the words around it", async (own) => {
  const { page } = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': playCheckAv1() }, 'he'));
  assert.ok(await until(async () => (await warnings(page).count()) === 1), 'the line did not show');
  // Without the marks that keep Latin words in place inside Hebrew.
  const said = (await warnings(page).first().innerText()).replace(/[\u2066-\u2069]/g, '').trim();
  assert.equal(said, he.tvs.av1Warn.replace('{{name}}', FIRST));
  assert.equal((await warnings(page).first().locator('bdi').innerText()).trim(), FIRST);
});

drive('the line speaks of a 4K film only when Core says the title is a 4K film', async (own) => {
  const { page } = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': { ...playCheckAv1(), film4k: true } }));
  assert.ok(await until(async () => (await warnings(page).count()) === 1), 'the line did not show');
  assert.equal((await warnings(page).first().innerText()).trim(), en.tvs.av1Warn4k.replace('{{name}}', FIRST));
  assert.notEqual(en.tvs.av1Warn4k, en.tvs.av1Warn);
  assert.ok(!en.tvs.av1Warn.includes('4K'));
});

drive("the line of one title is gone when another title is shown: at once while the new title's check is out, and for good when that check fails", async (own) => {
  // The first check (film 7) says AV1; every later one never answers in time, or fails.
  let later = 'slow';
  let release = () => {};
  const check = (req) => {
    if (req.count < 1) return playCheckAv1();
    return later === 'slow' ? new Promise((r) => (release = () => r(reply(502, { error: 'x' })))) : reply(502, { error: 'x' });
  };
  const { page } = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': check }));
  assert.ok(await until(async () => (await warnings(page).count()) === 1), 'the line did not show');
  // To another film's page, inside the app (the buttons stay, the title changes).
  const to = (path) => page.evaluate((p) => (history.pushState({}, '', p), window.dispatchEvent(new PopStateEvent('popstate'))), path);
  await to('/movies/8');
  assert.ok(await until(() => checks().length === 2), 'the second title was not checked');
  assert.ok(await until(async () => (await warnings(page).count()) === 0, 3000), "the first title's line stayed while the second title's check was out");
  release();
  await aMoment();
  assert.equal(await warnings(page).count(), 0);
  // Back to the first film, whose check now fails: no line.
  later = 'fails';
  await to('/movies/7');
  assert.ok(await until(() => checks().length === 3), 'the first title was not checked again');
  await aMoment();
  assert.equal(await warnings(page).count(), 0);
});

drive('no line for a title that is not AV1, for one with another version, and while no TV is known not to play AV1 (then Core is not even asked)', async (own) => {
  for (const [what, answer] of [['not AV1', { ...playCheckAv1(), av1: false, other: true }], ['another version', { ...playCheckAv1(), other: true }]]) {
    const { page } = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': answer }));
    await watchButton(page).waitFor({ timeout: LONG });
    assert.ok(await until(() => checks().length === 1), `${what}: the check was not asked`);
    await aMoment();
    assert.equal(await warnings(page).count(), 0, what);
  }
  for (const tvs of [TVS, [{ ...TVS[0], av1: 'yes' }, TVS[1]]]) {
    const { page } = own(await open('/movies/7', { '/api/tvs': tvs, 'POST /api/tvs/play-check': playCheckAv1() }));
    await watchButton(page).waitFor({ timeout: LONG });
    await aMoment();
    assert.equal(await warnings(page).count(), 0);
    assert.deepEqual(checks(), [], 'Core was asked although no TV is known not to play AV1');
  }
});

drive('no line when Plex did not answer or Core does not answer the check, and the play is not held back', async (own) => {
  for (const [what, answer] of [['Plex did not answer', { tvs: playCheckAv1().tvs, unknown: true }], ['Core failed', reply(502, { error: 'x' })], ['an older Core', { ok: true }]]) {
    const sent = [];
    const { page } = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': answer, ...playsInto(sent) }));
    await watchButton(page).waitFor({ timeout: LONG });
    assert.ok(await until(() => checks().length === 1), `${what}: the check was not asked`);
    await aMoment();
    assert.equal(await warnings(page).count(), 0, what);
    await (await tvRow(page, FIRST)).click();
    assert.ok(await until(() => sent.length === 1), `${what}: the play was not sent`);
    await page.getByText(en.tvs.sent).waitFor({ timeout: LONG });
  }
});

drive('the play request is the same request with and without the line, and it is sent on one tap', async (own) => {
  const withLine = [];
  const a = own(await open('/movies/7', { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': playCheckAv1(), ...playsInto(withLine) }));
  assert.ok(await until(async () => (await warnings(a.page).count()) === 1), 'the line did not show');
  await (await tvRow(a.page, FIRST)).click();
  assert.ok(await until(() => withLine.length === 1), 'the play was not sent on the first tap');
  await a.page.getByText(en.tvs.sent).waitFor({ timeout: LONG });
  // The line stays under the buttons beside the "sent" line; no question was asked.
  assert.equal(await a.page.locator('[role="alertdialog"]').count(), 0);

  const without = [];
  const b = own(await open('/movies/7', { '/api/tvs': TVS, ...playsInto(without) }));
  await watchButton(b.page).waitFor({ timeout: LONG });
  await (await tvRow(b.page, FIRST)).click();
  assert.ok(await until(() => without.length === 1), 'the play was not sent');
  assert.equal(await warnings(b.page).count(), 0);
  // The same request, but for what is this tap's own (its id, its time, how long after the sheet opened).
  const own_ = ({ order: { tap, at, sinceOpenMs, ...who }, ...rest }) => ({ ...rest, who });
  assert.deepEqual(withLine.map(own_), without.map(own_));
  assert.equal(withLine[0].target, TVS[0].id);
});

drive('Settings says under each TV what it is known to play, nothing under a TV not known, and the line about the preference only while a TV does not play AV1', async (own) => {
  const lines = (page) => page.locator('[data-av1-tv]');
  const prefer = (page) => page.locator('[data-av1-prefer]');
  const a = own(await open('/settings', { '/api/tvs': TVS_AV1 }));
  assert.ok(await until(async () => (await lines(a.page).count()) === 2), 'the lines did not show');
  assert.deepEqual((await lines(a.page).allInnerTexts()).map((x) => x.trim()), [en.tvs.av1No, en.tvs.av1Yes]);
  assert.equal((await prefer(a.page).innerText()).trim(), en.tvs.av1Prefer);

  const b = own(await open('/settings', { '/api/tvs': [{ ...TVS[0], av1: 'yes' }, TVS[1]] }));
  assert.ok(await until(async () => (await lines(b.page).count()) === 1), 'the line did not show');
  assert.deepEqual((await lines(b.page).allInnerTexts()).map((x) => x.trim()), [en.tvs.av1Yes]);
  assert.equal(await prefer(b.page).count(), 0);

  const c = own(await open('/settings', {}));
  await c.page.getByRole('heading', { name: en.tvs.title, exact: true }).waitFor({ timeout: LONG });
  await aMoment();
  assert.equal(await lines(c.page).count(), 0);
  assert.equal(await prefer(c.page).count(), 0);
});

drive('the note under an AV1 version names a TV known not to play it; no note when every known TV plays it; the general note when nothing is known or Core does not answer', async (own) => {
  const list = releases('The.Lighthouse.Keepers.S03E06').map((r, i) => (i === 0 ? { ...r, title: 'The.Lighthouse.Keepers.S03E06.2160p.WEB-DL.DDP5.1.AV1-GRP' } : r));
  const note = (page) => page.locator('[data-av1-note]');
  const openList = async (av1) => {
    const h = own(await open('/tv/42', { '/api/releases': list, '/api/tvs/av1': av1 }));
    const row = h.page.locator('#ep-3-6');
    await row.getByRole('button', { name: en.detail.versions, exact: true }).click();
    await row.getByRole('button', { name: en.detail.findVersions, exact: true }).click();
    await h.page.getByText(list[0].title).waitFor({ timeout: LONG });
    return h.page;
  };
  const named = await openList({ no: [FIRST], yes: 1 });
  assert.ok(await until(async () => (await note(named).count()) === 1), 'the note did not show');
  assert.equal((await note(named).innerText()).trim(), en.detail.av1NoteTv.replace('{{name}}', FIRST));

  const allPlay = await openList({ no: [], yes: 2 });
  await aMoment();
  assert.equal(await note(allPlay).count(), 0);

  for (const answer of [{ no: [], yes: 0 }, reply(502, { error: 'x' })]) {
    const general = await openList(answer);
    assert.ok(await until(async () => (await note(general).count()) === 1), 'the general note did not show');
    assert.equal((await note(general).innerText()).trim(), en.detail.av1Note);
  }
});
