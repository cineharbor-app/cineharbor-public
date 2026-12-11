// Drives the built page (core/public) through the reading of a film's built-in English picture subtitles in the
// subtitles window (web/src/components/SubtitlesDialog.tsx, ReadingCard.tsx; Core: routes/subocr.ts, docs 9.27), with
// every /api answer mocked: a tap on "Read the built-in English subtitles" over a translation failure Core still keeps
// puts the card at the top at once, with its bar, and no red line of before and no Translate; a window opened while a
// reading runs shows the same card at once, from Core's record; "Stop reading" asks first and then stops it; a reader
// that could not start is said once, never stacked with the translation's old failure about pictures. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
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

/** A Blu-ray film: two English tracks inside the video (pictures), no Hebrew. */
const SUBS = { present: [{ code2: 'en', name: 'English', path: null, forced: false, hi: false }, { code2: 'en', name: 'English', path: null, forced: false, hi: true }], missing: [{ code2: 'he', name: 'Hebrew' }] };
/** The translation's failure Core keeps from the attempt before the reading (the owner's screenshot of 30 November). */
const OLD = { hebrew: false, job: { status: 'failed', progress: 0, max: 0, message: 'source_is_image', codec: null, stuck: false } };
const base = { available: true, pictures: true, percent: null, held: null, reason: null, words: null, handed: null, lines: null, file: false, askedAt: 1, step: null, stepPercent: null, since: null, etaMs: null, heldSince: null };
const extract = (now, p) => ({ ...base, state: 'extract', step: 'extract', stepPercent: p, since: now - 60e3, etaMs: p ? 9 * 60e3 : null });
const words = (page) => page.evaluate(() => document.body.innerText.replace(/[⁦-⁩]/g, ''));

async function open(answers) {
  const now = Date.now();
  mocks = createMocks({ ...baseFixtures({ lang: 'en', now }), '/api/subtitles/movie/7': SUBS, ...answers(now) }, { now, lang: 'en' });
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/movies/7`, { waitUntil: 'load' });
  await page.getByRole('button', { name: en.detail.findSubtitles, exact: true }).first().click();
  return page;
}

test('a tap on "Read the built-in English subtitles" over a failure Core still keeps: the card at the top at once, its bar, no red line of before, no Translate', { skip }, async () => {
  let asked = false;
  const page = await open((now) => ({
    '/api/subtitles/movie/7/translate': OLD,
    '/api/subtitles/movie/7/ocr': () => (asked ? extract(now, null) : { ...base, state: 'none' }),
    'POST /api/subtitles/movie/7/ocr': () => ((asked = true), { ok: true, starting: true }),
  }));
  try {
    const start = page.getByRole('button', { name: en.subs.ocr.start, exact: true });
    await start.waitFor({ timeout: 20_000 });
    // Offered: the old failure about pictures is not stacked under the offer.
    assert.ok(!(await words(page)).includes('stored as images'), 'the old "images" failure stands beside the offer');
    await start.click();
    const bar = page.getByRole('progressbar');
    await bar.waitFor({ timeout: 10_000 });
    assert.equal(await bar.getAttribute('aria-valuenow'), '0');
    const said = await words(page);
    assert.ok(said.includes(en.subs.ocr.card.title));
    assert.ok(said.includes(en.subs.ocr.card.etaUnknown), 'a bar at 0 with no line that says why');
    assert.ok(!said.includes('stored as images'), 'the old red line came back under the card');
    assert.equal(await page.getByRole('button', { name: en.subs.translate, exact: true }).count(), 0, 'Translate is offered while the reading runs');
    assert.equal(await page.getByRole('button', { name: en.subs.search, exact: true }).count(), 1, 'Search all providers is kept');
  } finally {
    await page.context().close();
  }
});

test('a window opened while a reading runs shows the same card at once, from Core’s record, with its percent', { skip }, async () => {
  const page = await open((now) => ({ '/api/subtitles/movie/7/translate': OLD, '/api/subtitles/movie/7/ocr': extract(now, 42) }));
  try {
    const bar = page.getByRole('progressbar');
    await bar.waitFor({ timeout: 10_000 });
    assert.equal(await bar.getAttribute('aria-valuenow'), '42');
    const said = await words(page);
    assert.ok(said.includes('42%'));
    assert.ok(said.includes('About 9 min left.'));
    assert.ok(!said.includes('stored as images'));
  } finally {
    await page.context().close();
  }
});

test('"Stop reading" asks first; "Keep reading" leaves it; "Stop reading" stops it, and the window says so quietly', { skip }, async () => {
  let stops = 0;
  const page = await open((now) => ({
    '/api/subtitles/movie/7/translate': () => (stops ? { hebrew: false, job: { status: 'failed', progress: 0, max: 0, message: 'ocr_stopped', stuck: false } } : OLD),
    '/api/subtitles/movie/7/ocr': () => (stops ? { ...base, state: 'failed', reason: 'stopped' } : extract(now, 42)),
    'POST /api/subtitles/movie/7/ocr/stop': () => (stops++, { ok: true, stopped: true }),
  }));
  try {
    const stop = page.getByRole('button', { name: en.subs.ocr.card.stop, exact: true });
    await stop.first().waitFor({ timeout: 10_000 });
    await stop.first().click();
    await page.getByRole('button', { name: en.subs.ocr.card.keepReading, exact: true }).click();
    await page.waitForTimeout(300);
    assert.equal(stops, 0, 'stopped without the yes');
    await stop.first().click();
    // The question's own yes (the last button of that name: the card's is first).
    await stop.last().click();
    await page.getByText(en.subs.ocr.failed.stopped).waitFor({ timeout: 10_000 });
    assert.equal(stops, 1);
    assert.equal(await page.getByRole('progressbar').count(), 0);
    const red = await page.evaluate(() => [...document.querySelectorAll('.text-red-400')].map((e) => e.textContent).join(' '));
    assert.equal(red.trim(), '', `a red line after the owner's own stop: ${red}`);
  } finally {
    await page.context().close();
  }
});

test('a reader that could not start is said once, with its own words under Details, and never stacked with the translation’s old failure about pictures', { skip }, async () => {
  const page = await open(() => ({
    '/api/subtitles/movie/7/translate': { hebrew: false, job: { status: 'failed', progress: 0, max: 0, message: 'image_ocr_failed', codec: null, words: 'reader_broken', stuck: false } },
    '/api/subtitles/movie/7/ocr': { ...base, state: 'failed', reason: 'reader_broken', words: "the reader's self-test (its version): exit code 127 — it said: Error loading shared library libwebpmux.so.3" },
  }));
  try {
    await page.getByText(en.subs.ocr.failed.reader_broken).waitFor({ timeout: 10_000 });
    const said = await words(page);
    assert.ok(!said.includes(en.subs.translateErrors.image_ocr_failed.slice(-40)), 'the translation’s failure is stacked under the reading’s');
    await page.locator('summary', { hasText: en.failure.details }).first().click();
    assert.ok((await words(page)).includes('libwebpmux'));
  } finally {
    await page.context().close();
  }
});

/** A clock of the test: what Core says changes with the seconds since the window opened. */
const since = (t0) => (Date.now() - t0) / 1000;
const HE = { code2: 'he', name: 'Hebrew', path: '/data/Movies/The Salt Road (2024)/The.Salt.Road.2024.2160p.BluRay.REMUX-GRP.he.srt', forced: false, hi: false, file_size: 90_000 };
const EN_FILE = { code2: 'en', name: 'English', path: '/data/Movies/The Salt Road (2024)/The.Salt.Road.2024.2160p.BluRay.REMUX-GRP.en.srt', forced: false, hi: false, file_size: 60_000 };

test('after the reading, the card follows the translation with its percent as it moves (step 4 of 4), and at the end the window shows the Hebrew file and says it is ready, by itself', { skip }, async () => {
  const t0 = Date.now();
  // 0-5 s: read and handed over, the translation waits; 5-10 s: 40%; 10-15 s: 84%; then done.
  const phase = () => (since(t0) < 5 ? 0 : since(t0) < 10 ? 40 : since(t0) < 15 ? 84 : 100);
  const page = await open((now) => ({
    '/api/subtitles/movie/7': () => (phase() === 100 ? { present: [...SUBS.present, EN_FILE, HE], missing: [] } : { present: [...SUBS.present, EN_FILE], missing: [{ code2: 'he', name: 'Hebrew' }] }),
    '/api/subtitles/movie/7/translate': () => (phase() === 100 ? { hebrew: true, job: null } : { hebrew: false, job: phase() ? { status: 'running', progress: phase(), max: 100, message: '', stuck: false } : { status: 'pending', progress: 0, max: 0, message: '', stuck: false } }),
    '/api/subtitles/movie/7/ocr': () => ({ ...base, state: 'handed', handed: 'asked', lines: 1619, file: true, percent: 100, ...(phase() === 100 ? {} : { step: 'translate', stepPercent: phase(), since: now - 30e3, translation: phase() ? 'running' : 'pending' }) }),
  }));
  try {
    const bar = page.getByRole('progressbar');
    await bar.waitFor({ timeout: 10_000 });
    assert.ok((await words(page)).includes('Step 4 of 4'));
    // The percent moves while the window stays open (no reopening).
    await page.waitForFunction(() => document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') === '84', null, { timeout: 15_000 });
    // Done: the card goes, Hebrew is listed on disk and no longer missing, and the window says so.
    await page.locator('[data-hebrew-ready]').waitFor({ timeout: 15_000 });
    assert.equal(await page.getByRole('progressbar').count(), 0);
    const said = await words(page);
    assert.ok(said.includes(en.subs.hebrewReady));
    assert.equal(await page.locator('[data-sub="he"]').count(), 1, 'the Hebrew file is not shown under On disk');
    assert.ok(!/Missing:\s*Hebrew/.test(said), '"Missing: Hebrew" stayed');
  } finally {
    await page.context().close();
  }
});

test('a translation tapped by hand moves its percent on the screen without reopening the window, and its end shows by itself', { skip }, async () => {
  let t0 = 0;
  const phase = () => (!t0 ? -1 : since(t0) < 4 ? 0 : since(t0) < 8 ? 30 : since(t0) < 12 ? 84 : 100);
  const page = await open(() => ({
    '/api/subtitles/movie/7': () => (phase() === 100 ? { present: [...SUBS.present, EN_FILE, HE], missing: [] } : { present: [...SUBS.present, EN_FILE], missing: [{ code2: 'he', name: 'Hebrew' }] }),
    '/api/subtitles/movie/7/translate': () => (phase() === 100 ? { hebrew: true, job: null } : phase() < 0 ? { hebrew: false, job: null } : { hebrew: false, job: phase() ? { status: 'running', progress: phase(), max: 100, message: '', stuck: false } : { status: 'pending', progress: 0, max: 0, message: '', stuck: false } }),
    'POST /api/subtitles/movie/7/translate': () => ((t0 = Date.now()), { ok: true, starting: true }),
    '/api/subtitles/movie/7/ocr': { ...base, state: 'none', pictures: false },
  }));
  try {
    await page.getByRole('button', { name: en.subs.translate, exact: true }).click({ timeout: 10_000 });
    await page.getByRole('button', { name: `${en.subs.translating} 84%` }).waitFor({ timeout: 15_000 });
    await page.locator('[data-hebrew-ready]').waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('[data-sub="he"]').count(), 1);
  } finally {
    await page.context().close();
  }
});

test('the line "Looking on the subtitle sites…" is gone once the reading of the pictures was asked, and the file beside the film is said with no link', { skip }, async () => {
  const page = await open((now) => ({
    '/api/subtitles/movie/7': { present: [...SUBS.present, EN_FILE], missing: [{ code2: 'he', name: 'Hebrew' }] },
    // Core's record of before still says the search; the reading has ended and handed over.
    '/api/subtitles/movie/7/translate': { hebrew: false, job: { status: 'starting', progress: 0, max: 0, message: 'searching_english', stuck: false } },
    '/api/subtitles/movie/7/ocr': { ...base, state: 'handed', handed: 'asked', lines: 1619, file: true, percent: 100 },
  }));
  try {
    await page.getByText(en.subs.ocr.fileNote).waitFor({ timeout: 10_000 });
    const said = await words(page);
    assert.ok(!said.includes(en.subs.translateSearchingEnglish), 'the stale "Looking on the subtitle sites…" line is shown');
    assert.equal(await page.locator('[data-reading-file]').count(), 0, 'a link to the English file on a phone');
  } finally {
    await page.context().close();
  }
});
