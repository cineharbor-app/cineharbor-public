// Drives the built page (core/public) through the subtitles window's "Translate to Hebrew"
// (web/src/components/SubtitlesDialog.tsx), with every /api answer mocked by the shots harness, in Playwright: the
// window follows the start the tap made, also when the tap's request answers late over a failure Core still keeps
// from the attempt before; and an engine that does not answer never turns "Translating…" into a failure while Core's
// record holds the translation; a request refused because subtitles are stopped asks for a new tap with a beginning
// that fits its reason, and one waiting in the line says it goes on; Home's line says one title in its own state and
// several in one sentence; "not shown yet" and an engine that does not answer never count toward "slow"; a tap over a
// title in the line during a stop says it starts by itself; a title behind a stuck translation offers the engine's restart;
// a waiting title is never shown the stuck block; a restart that did not answer says so, never the quota sentence, and
// goes when the translation is done; no percent of a job that is gone; every subtitle track inside the video is listed,
// many of them in one short row after the files beside the video; the page behind the open window does not scroll.
// docs/STATE-MACHINES.md 12.13 and 12.20. English at 412 x 915 (Home's line in Hebrew too).
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, reply } from '../mocks.mjs';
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

/** A film whose only English subtitle is a track inside the MP4, and no Hebrew. */
const SUBS = { present: [{ code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [{ code2: 'he', name: 'Hebrew' }] };
const RUNNING = { status: 'running', progress: 12, max: 100, message: 'Translating from EN to HE', stuck: false };
const UNREADABLE = { status: 'failed', progress: 0, max: 0, message: 'source_unreadable', codec: 'mov_text', words: 'Failed to extract an unsupported embedded subtitles codec mov_text', stuck: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The page's words, without the marks that isolate English inside a line. */
const words = (page) => page.evaluate(() => document.body.innerText.replace(/[⁦-⁩]/g, ''));

async function open(answers, { clock = false } = {}) {
  const now = Date.now();
  mocks = createMocks({ ...baseFixtures({ lang: 'en', now }), '/api/subtitles/movie/7': SUBS, ...answers }, { now, lang: 'en' });
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  if (clock) await page.clock.install();
  await page.goto(`${server.url}/movies/7`, { waitUntil: 'load' });
  await page.getByRole('button', { name: en.detail.findSubtitles, exact: true }).first().click();
  return page;
}
const translateButton = (page) => page.getByRole('button', { name: en.subs.translate, exact: true });
const busyButton = (page) => page.getByRole('button', { name: new RegExp(`^${en.subs.translating}`) });

test('a tap whose request answers after three seconds, over a failure Core still keeps from before: the window follows the new start', { skip }, async () => {
  let answered = false;
  const page = await open({
    // Until the request has answered, Core still says the earlier attempt's failure (its record and its old job).
    '/api/subtitles/movie/7/translate': () => ({ hebrew: false, job: answered ? RUNNING : UNREADABLE }),
    'POST /api/subtitles/movie/7/translate': () => sleep(3000).then(() => ((answered = true), { ok: true, starting: true })),
  });
  try {
    // Opened: the failure kept from before is said, and Translate is offered again.
    await page.waitForFunction(() => document.body.innerText.replace(/[⁦-⁩]/g, '').includes('(mov_text)'), null, { timeout: 20_000 });
    await translateButton(page).click();
    // While the request is out the button stays busy, and the old failure is gone.
    await busyButton(page).waitFor({ timeout: 2000 });
    await sleep(2500);
    assert.ok(!(await words(page)).includes('(mov_text)'), 'the earlier failure came back while the request was out');
    assert.equal(await busyButton(page).count(), 1);
    // After the answer, the quick looks follow the new start: running, 12%.
    await page.getByRole('button', { name: `${en.subs.translating} 12%` }).waitFor({ timeout: 15_000 });
    assert.ok(!(await words(page)).includes('(mov_text)'));
  } finally {
    await page.context().close();
  }
});

test('an engine that does not answer for over two minutes while Core’s record holds the translation: still "Translating…", with the line that says so', { skip }, async () => {
  const silent = { hebrew: false, job: { status: 'running', progress: 40, max: 100, message: '', stuck: false }, engineSilent: true };
  const page = await open({ '/api/subtitles/movie/7/translate': (req) => (req.count === 0 ? { hebrew: false, job: null } : silent), 'POST /api/subtitles/movie/7/translate': { ok: true, starting: true } }, { clock: true });
  try {
    await translateButton(page).waitFor({ timeout: 20_000 });
    await translateButton(page).click();
    for (let i = 0; i < 64; i++) {
      await page.clock.runFor(2_500);
      await sleep(20);
    }
    const said = await words(page);
    assert.ok(said.includes(en.subs.translateSilent), 'the line for an engine that does not answer is not shown');
    assert.ok(!said.includes(en.subs.translateErrors.failed_reason), '"Translation failed" was said over a translation Core still holds');
    assert.equal(await busyButton(page).count(), 1);
  } finally {
    await page.context().close();
  }
});

/** A page of the built UI in a language, with these answers. */
async function openPage(route, lang, answers) {
  const now = Date.now();
  mocks = createMocks({ ...baseFixtures({ lang, now }), ...answers }, { now, lang });
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: lang });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  const page = await context.newPage();
  await page.goto(`${server.url}${route}`, { waitUntil: 'load' });
  return page;
}
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(v[k]));

for (const [code, again, goesOn] of [
  ['subtitles_paused_held', en.subs.translateErrors.pausedAgain, en.subs.translateGoesOn.subtitles_paused_held],
  ['subtitles_paused_copy', en.subs.translateErrors.pausedAgainCopy, en.subs.translateGoesOn.subtitles_paused_copy],
]) {
  test(`subtitles stopped on purpose (${code}): a tap refused at once asks for a new tap with a beginning that fits the reason; a translation already in the line says it goes on`, { skip }, async () => {
    const refused = await open({ '/api/subtitles/movie/7/translate': { hebrew: false, job: null }, 'POST /api/subtitles/movie/7/translate': reply(503, { error: code }) });
    try {
      await translateButton(refused).click();
      await refused.waitForFunction((w) => document.body.innerText.includes(w), en.subs[code] + again, { timeout: 15_000 });
      assert.equal(await translateButton(refused).count(), 1, 'Translate is offered again');
    } finally {
      await refused.context().close();
    }
    // Taken into the line, then subtitles stop: the window keeps "Translating…" and says why it waits, and that it goes on.
    const waiting = await open({ '/api/subtitles/movie/7/translate': (req) => (req.count === 0 ? { hebrew: false, job: null } : reply(503, { error: code })), 'POST /api/subtitles/movie/7/translate': { ok: true, starting: true } });
    try {
      await translateButton(waiting).click();
      await waiting.waitForFunction((w) => document.body.innerText.includes(w), en.subs[code] + goesOn, { timeout: 15_000 });
      assert.equal(await busyButton(waiting).count(), 1);
      assert.ok(!(await words(waiting)).includes(again), 'a translation in the line was told to tap again');
    } finally {
      await waiting.context().close();
    }
  });
}

test('the window says where the translation waits in the line, and "not shown yet" (never "not answering") while the engine answers', { skip }, async () => {
  const job = (status, extra = {}) => ({ status, progress: 0, max: 0, message: '', stuck: false, ...extra });
  for (const [answer, want] of [
    [{ hebrew: false, job: job('queued', { place: 1 }) }, en.subs.translateQueued],
    [{ hebrew: false, job: job('queued', { place: 3 }) }, fill(en.subs.translateQueuedPlace, { place: 3 })],
    [{ hebrew: false, job: job('starting'), notShown: true }, en.subs.translateNotShown],
    [{ hebrew: false, job: job('queued', { place: 2 }), engineSilent: true }, en.subs.translateSilent],
  ]) {
    const page = await open({ '/api/subtitles/movie/7/translate': answer });
    try {
      await page.waitForFunction((w) => document.body.innerText.includes(w), want, { timeout: 15_000 });
      assert.equal(await busyButton(page).count(), 1, want);
      if (!answer.engineSilent) assert.ok(!(await words(page)).includes(en.subs.translateSilent), `"not answering" said over: ${want}`);
    } finally {
      await page.context().close();
    }
  }
});

/** Moves the page's clock on, a second at a time, so each look of the window gets its answer. */
async function runFor(page, ms) {
  for (let t = 0; t < ms; t += 1000) {
    await page.clock.runFor(1000);
    await sleep(20);
  }
}

for (const [name, answer, want, never] of [
  ['the engine has not shown it yet', { hebrew: false, job: { status: 'starting', progress: 0, max: 0, message: '', stuck: false }, notShown: true }, en.subs.translateNotShown, en.subs.translateSilent],
  ['the engine does not answer', { hebrew: false, job: { status: 'running', progress: 40, max: 100, message: '', stuck: false }, engineSilent: true }, en.subs.translateSilent, en.subs.translateNotShown],
]) {
  test(`after a tap, ${name}: said in its own words, and twenty-five minutes of it never say the translation is slow`, { skip }, async () => {
    const page = await open({ '/api/subtitles/movie/7/translate': (req) => (req.count === 0 ? { hebrew: false, job: null } : answer), 'POST /api/subtitles/movie/7/translate': { ok: true, starting: true } }, { clock: true });
    try {
      await translateButton(page).waitFor({ timeout: 20_000 });
      await translateButton(page).click();
      await runFor(page, 8_000);
      const said = await words(page);
      assert.ok(said.includes(want), `"${want}" is not said:\n${said}`);
      assert.ok(!said.includes(never), `"${never}" is said over: ${name}`);
      await runFor(page, 25 * 60_000);
      const later = await words(page);
      assert.ok(!later.includes(en.subs.translateSlow), `"slow" said after 25 minutes of: ${name}`);
      assert.ok(later.includes(want), `"${want}" no longer said`);
      assert.equal(await busyButton(page).count(), 1);
    } finally {
      await page.context().close();
    }
  });
}

test('on a second window during a library copy, a tap over a title already in the line says the paused sentence with "starts by itself", never "tap again"', { skip }, async () => {
  // The window was opened before the copy (Translate offered); Core answers the tap from its record, before the engine.
  const page = await open({
    '/api/subtitles/movie/7/translate': (req) => (req.count === 0 ? { hebrew: false, job: null } : reply(503, { error: 'subtitles_paused_copy' })),
    'POST /api/subtitles/movie/7/translate': { ok: true, alreadyRunning: true, phase: 'queued' },
  });
  try {
    await translateButton(page).click();
    const want = en.subs.subtitles_paused_copy + en.subs.translateGoesOn.subtitles_paused_copy;
    await page.waitForFunction((w) => document.body.innerText.includes(w), want, { timeout: 15_000 });
    assert.ok(want.includes('starts by itself'));
    assert.ok(!(await words(page)).includes(en.subs.translateErrors.pausedAgainCopy), '"tap again" said over a title in the line');
    assert.equal(await busyButton(page).count(), 1);
  } finally {
    await page.context().close();
  }
});

test('a title waiting behind a translation that has not moved for ten minutes shows its own block and button; the button restarts the subtitle engine and the window goes on following, with no new request', { skip }, async () => {
  let restarted = 0;
  let posts = 0;
  const waiting = (stuck) => ({ hebrew: false, job: { status: 'queued', progress: 0, max: 0, message: '', stuck, place: 1 } });
  const page = await open({
    '/api/subtitles/movie/7/translate': () => waiting(restarted === 0),
    'POST /api/subtitles/translate/restart': () => (restarted++, { ok: true }),
    'POST /api/subtitles/movie/7/translate': () => (posts++, { ok: true, alreadyRunning: true, phase: 'queued' }),
  });
  try {
    await page.waitForFunction((w) => document.body.innerText.includes(w), en.subs.translateStuckAhead, { timeout: 15_000 });
    assert.ok(!(await words(page)).includes(en.subs.translateStuck), 'the stuck sentence of its own job is said');
    assert.ok(!(await words(page)).includes(en.subs.translateQueued), 'the waiting line is said under the block');
    await page.getByRole('button', { name: en.subs.translateRestartEngine, exact: true }).click();
    await page.waitForFunction((w) => !document.body.innerText.includes(w), en.subs.translateStuckAhead, { timeout: 15_000 });
    assert.equal(restarted, 1);
    assert.equal(posts, 0, 'a new request was sent');
    await page.waitForFunction((w) => document.body.innerText.includes(w), en.subs.translateQueued, { timeout: 30_000 });
    assert.equal(await busyButton(page).count(), 1);
  } finally {
    await page.context().close();
  }
});

test('a title that only waits in the line keeps the waiting line after the window’s next look: neither stuck block is said', { skip }, async () => {
  const page = await open({ '/api/subtitles/movie/7/translate': { hebrew: false, job: { status: 'queued', progress: 0, max: 0, message: '', stuck: false, place: 1 } } }, { clock: true });
  try {
    await runFor(page, 3_000);
    assert.ok((await words(page)).includes(en.subs.translateQueued), 'the waiting line is not said');
    // Past the window's first look (15 s): the poll's answer, not only the one the window opened with.
    await runFor(page, 17_000);
    const said = await words(page);
    assert.ok(said.includes(en.subs.translateQueued), `the waiting line is gone after a look:\n${said}`);
    assert.ok(!said.includes(en.subs.translateStuck), 'its own stuck block is said over a title that only waits');
    assert.ok(!said.includes(en.subs.translateStuckAhead), 'the block ahead is said over a title that only waits');
    assert.equal(await page.getByRole('button', { name: en.subs.translateRestartEngine, exact: true }).count(), 0);
  } finally {
    await page.context().close();
  }
});

test('a restart of the subtitle engine that did not answer, from the block of a translation ahead: its own sentence, never the quota one; once the translation is done, "Translated" alone', { skip }, async () => {
  let restarted = 0;
  let after = 0;
  const page = await open(
    {
      '/api/subtitles/movie/7/translate': () => {
        if (!restarted) return { hebrew: false, job: { status: 'queued', progress: 0, max: 0, message: '', stuck: true, place: 1 } };
        // Still in the line for two looks (the window looks every 4 seconds), then the translation is there.
        return after++ < 2 ? { hebrew: false, job: { status: 'queued', progress: 0, max: 0, message: '', stuck: false, place: 1 } } : { hebrew: true, job: null };
      },
      // Away from home the request passed a hundred seconds and was cut, or docker failed: an error, not paused.
      'POST /api/subtitles/translate/restart': () => (restarted++, reply(500, { error: 'docker restart cineharbor-bazarr failed (1)' })),
    },
    { clock: true },
  );
  try {
    await runFor(page, 3_000);
    assert.ok((await words(page)).includes(en.subs.translateStuckAhead), 'the block ahead is not shown');
    await page.getByRole('button', { name: en.subs.translateRestartEngine, exact: true }).click();
    await runFor(page, 2_000);
    let said = await words(page);
    assert.equal(restarted, 1);
    assert.ok(said.includes(en.subs.translateRestartNoAnswer), `the no-answer sentence is not said:\n${said}`);
    assert.ok(!said.includes(en.subs.translateErrors.translation_failed), 'the quota sentence is said for a restart that did not answer');
    assert.equal(await busyButton(page).count(), 1, 'the translation is no longer followed');
    // A look that shows it still waiting (the window looks every 4 seconds while it is seen): the sentence stays.
    await runFor(page, 4_500);
    said = await words(page);
    assert.ok(said.includes(en.subs.translateRestartNoAnswer), 'the sentence went before anything moved');
    // The translation is done: "Translated" alone.
    await runFor(page, 9_000);
    said = await words(page);
    assert.ok(said.includes(`✓ ${en.subs.translated}`), `not done:\n${said}`);
    assert.ok(!said.includes(en.subs.translateRestartNoAnswer), 'the restart sentence stands beside "Translated"');
    assert.ok(!said.includes(en.subs.translateErrors.translation_failed), 'the quota sentence stands beside "Translated"');
  } finally {
    await page.context().close();
  }
});

test('a translation running at 40% when a copy stops subtitles: the percent stays while the look says it runs, none once it says starting or waiting, then the new job’s own', { skip }, async () => {
  const job = (status, progress = 0, max = 0, extra = {}) => ({ hebrew: false, job: { status, progress, max, message: '', stuck: false, ...extra } });
  let answer = job('running', 40, 100);
  const page = await open({ '/api/subtitles/movie/7/translate': (req) => (req.count === 0 ? { hebrew: false, job: null } : answer), 'POST /api/subtitles/movie/7/translate': { ok: true, starting: true } }, { clock: true });
  const button = async () => (await busyButton(page).textContent())?.trim();
  try {
    await translateButton(page).click();
    await runFor(page, 8_000);
    assert.equal(await button(), `${en.subs.translating} 40%`);
    // The copy stops subtitles (the hook's 503), then what the record saw last while the engine's job is gone.
    for (const a of [reply(503, { error: 'subtitles_paused_copy' }), job('running', 40, 100)]) {
      answer = a;
      await runFor(page, 16_000);
      assert.equal(await button(), `${en.subs.translating} 40%`);
    }
    // Back into the line and sent again: no percent of the job that is gone.
    for (const a of [job('starting'), job('queued', 0, 0, { place: 1 }), job('pending', 0, 100)]) {
      answer = a;
      await runFor(page, 16_000);
      assert.equal(await button(), en.subs.translating, `a percent shown over "${a.job.status}"`);
      assert.ok(!(await words(page)).includes('40%'), `40% still shown over "${a.job.status}"`);
    }
    answer = job('running', 3, 100);
    await runFor(page, 16_000);
    assert.equal(await button(), `${en.subs.translating} 3%`);
  } finally {
    await page.context().close();
  }
});

const row = (i, state, extra = {}) => ({
  key: `movie:${20 + i}`,
  kind: 'movie',
  id: 20 + i,
  title: ['The Salt Road', 'Northern Lights Over the Long Quiet Harbour', 'Paper Lantern'][i],
  page: `/movies/${20 + i}`,
  state,
  progress: state === 'running' ? 40 : null,
  reason: state === 'paused' ? 'subtitles_paused_copy' : null,
  words: null,
  codec: null,
  askedAt: Date.now() - (5 - i) * 60e3,
  endedAt: null,
  ...extra,
});
for (const [lang, L] of [['en', en], ['he', he]]) {
  test(`Home’s line says one title in its own state, and several in one sentence; opened, every row says its own word (${lang})`, { skip }, async () => {
    const q = L.subs.queue;
    const forms = [
      [[row(0, 'running')], fill(q.running, { title: 'The Salt Road' }) + fill(q.percent, { p: 40 })],
      [[row(0, 'starting')], fill(q.starting, { title: 'The Salt Road' })],
      [[row(0, 'waiting')], fill(q.queuedOne, { title: 'The Salt Road' })],
      [[row(0, 'paused')], q.paused],
      [[row(0, 'running'), row(1, 'waiting'), row(2, 'waiting')], fill(q.inProgress, { n: 3 })],
      [[row(0, 'starting'), row(1, 'starting')], fill(q.inProgress, { n: 2 })],
      [[row(0, 'paused'), row(1, 'paused'), row(2, 'failed', { reason: 'source_is_image', endedAt: Date.now() - 60e3 })], fill(q.inProgress, { n: 2 })],
    ];
    for (const [rows, want] of forms) {
      const page = await openPage('/', lang, { '/api/subtitles/translations': rows });
      try {
        const line = page.locator('button[aria-expanded]').filter({ hasText: '💬' });
        await line.waitFor({ timeout: 20_000 });
        const said = (await line.innerText()).replace(/[⁦-⁩⁨]/g, '');
        assert.ok(said.includes(want), `${JSON.stringify(rows.map((r) => r.state))}: "${said}" does not say "${want}"`);
        assert.doesNotMatch(said, /\{\{|more in line|ועוד/);
        await line.click();
        const open = (await words(page)).replace(/⁨|⁩/g, '');
        for (const r of rows) {
          const word = { running: fill(q.rowRunning, { p: 40 }), starting: q.rowStarting, waiting: q.rowWaiting, paused: q.rowPaused, failed: q.rowFailed }[r.state];
          assert.ok(open.includes(`${r.title} — ${word}`) || open.includes(`${r.title} —\n${word}`), `the row of ${r.title} (${r.state}) does not say "${word}"`);
        }
        if (rows.some((r) => r.state === 'paused')) assert.ok(open.includes(L.subs.subtitles_paused_copy + L.subs.translateGoesOn.subtitles_paused_copy), 'the paused rows do not say the translation goes on');
      } finally {
        await page.context().close();
      }
    }
  });
}

// A film from a disc, as the subtitle engine lists it once it hides nothing: eight tracks inside the video, one in a
// language nobody has a name for, and a Hebrew file beside it.
const inside = (code2, extra = {}) => ({ code2, name: code2, path: null, forced: false, hi: false, ...extra });
const MANY = {
  present: [inside('en'), inside('en', { hi: true }), inside('ms'), inside('es'), inside('ea'), inside('en'), inside('id'), inside('id'), inside('qq'), { code2: 'he', name: 'Hebrew', path: '/data/Movies/The Salt Road (2024)/The Salt Road (2024).he.srt', forced: false, hi: false, file_size: 61234 }],
  missing: [],
};

for (const [lang, L] of [['en', en], ['he', he]]) {
  test(`every subtitle track inside the video is listed, Spanish among them, in one short row after the Hebrew file’s own chip; nothing is called missing (${lang})`, { skip }, async () => {
    const page = await openPage('/movies/7', lang, { '/api/subtitles/movie/7': MANY, '/api/subtitles/movie/7/translate': { hebrew: true, job: null } });
    try {
      await page.getByRole('button', { name: L.detail.findSubtitles, exact: true }).first().click();
      const row = page.locator('[data-inside-row]');
      await row.waitFor({ timeout: 20_000 });
      const names = new Intl.DisplayNames([lang], { type: 'language' });
      const dot = ' \u00b7 ';
      const want = [L.subs.languages.en, L.subs.languages.en + dot + L.subs.hi, L.subs.languages.en, names.of('ms'), names.of('es'), names.of('es-419'), names.of('id'), names.of('id'), 'qq'];
      assert.deepEqual(await row.locator('[data-inside]').allInnerTexts(), want);
      assert.ok((await row.innerText()).replace(/[\u2066-\u2069]/g, '').startsWith(fill(L.subs.inVideoMany, { n: 9 })), 'the row does not say once that these are inside the video');
      // A code with no name keeps its own direction.
      assert.equal(await row.locator('[data-sub="qq"] bdi[dir="ltr"]').innerText(), 'qq');
      // The file beside the video keeps its chip as it was: its timing link and the mark that deletes, and it stands first.
      const file = page.locator('[data-sub="he"]:not([data-inside])');
      assert.equal(await file.count(), 1);
      assert.equal(await file.getByRole('button', { name: L.subs.timing.open, exact: true }).count(), 1);
      assert.equal(await file.getByRole('button', { name: L.subs.delete, exact: true }).count(), 1);
      assert.equal(await row.getByRole('button').count(), 0, 'a track inside the video cannot be deleted or re-timed');
      const [fileBox, rowBox] = [await file.boundingBox(), await row.boundingBox()];
      assert.ok(fileBox.y + fileBox.height <= rowBox.y + 1, 'the tracks inside the video do not come after the file');
      // Short on a phone: nine tracks in four lines at most, inside the window's width.
      assert.ok(rowBox.height <= 4 * 28, `the row is ${rowBox.height} px high`);
      assert.ok(rowBox.x >= 0 && rowBox.x + rowBox.width <= 412, 'the row runs out of the screen');
      // "Missing" is about the wanted languages only.
      assert.ok((await words(page)).includes(`${L.subs.missing}: ${L.subs.none}`), 'something is called missing');
    } finally {
      await page.context().close();
    }
  });
}

test('four tracks inside the video keep their full chips, each saying it is inside the video, and what kind it is', { skip }, async () => {
  const few = { present: [inside('en'), inside('en', { hi: true }), inside('en', { forced: true }), inside('es')], missing: [{ code2: 'he', name: 'Hebrew' }] };
  const page = await openPage('/movies/7', 'en', { '/api/subtitles/movie/7': few, '/api/subtitles/movie/7/translate': { hebrew: false, job: null } });
  try {
    await page.getByRole('button', { name: en.detail.findSubtitles, exact: true }).first().click();
    await page.locator('[data-inside]').first().waitFor({ timeout: 20_000 });
    assert.equal(await page.locator('[data-inside-row]').count(), 0);
    const said = (await page.locator('[data-inside]').allInnerTexts()).map((x) => x.replace(/\s+/g, ' '));
    const inVideo = `(${en.subs.inVideo})`;
    assert.deepEqual(said, [`English ${inVideo}`, `English ${inVideo} \u00b7 ${en.subs.hi}`, `English ${inVideo} \u00b7 ${en.subs.forced}`, `Spanish ${inVideo}`]);
    assert.ok((await words(page)).includes(`${en.subs.missing}: Hebrew`), 'Hebrew, the wanted language with no subtitle, is not the one called missing');
  } finally {
    await page.context().close();
  }
});

// ---- The page behind the open window does not scroll ----

// The page's scroller is the body (web/src/index.css); the window's own is added for a layout that scrolls the window.
const scrollY = (page) => page.evaluate(() => Math.round(document.body.scrollTop + window.scrollY));
/** A finger's swipe up (the page would scroll down), as touch events one after another; a negative distance swipes down. */
async function swipeUp(page, x, y, distance = 200) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let k = 1; k <= 10; k++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: Math.max(1, y - (distance * k) / 10) }] });
    await sleep(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  // The page goes on moving for a moment after the finger leaves.
  await sleep(400);
}

test('while the subtitles window is open the page behind does not scroll, by touch or by wheel, on the dimmed part or past the window’s end; a long window still scrolls inside itself; closed, the page scrolls again', { skip }, async () => {
  const now = Date.now();
  // A search that found a dozen subtitles: the window is longer than its own height.
  const found = Array.from({ length: 12 }, (_, k) => ({ provider: 'madeupsubs', subtitle: `s${k}`, language: 'he', hi: false, forced: false, score: 90 - k, releases: [`The.Salt.Road.2024.1080p.BluRay.x264-GRP${k}`], uploader: null, matches: [], missing: [], originalFormat: false }));
  mocks = createMocks({ ...baseFixtures({ lang: 'en', now }), '/api/subtitles/movie/7': MANY, '/api/subtitles/movie/7/translate': { hebrew: true, job: null }, '/api/subtitles/movie/7/search': found }, { now, lang: 'en' });
  // A short phone screen: the title's page has somewhere to scroll to.
  const context = await browser.newContext({ viewport: { width: 412, height: 480 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/movies/7`, { waitUntil: 'load' });
    const opener = page.getByRole('button', { name: en.detail.findSubtitles, exact: true }).first();
    await opener.waitFor({ timeout: 20_000 });
    // The page does scroll while the window is closed (or the test proves nothing).
    await page.mouse.move(200, 240);
    await page.mouse.wheel(0, 60);
    await sleep(300);
    assert.ok((await scrollY(page)) > 0, 'the title\u2019s page did not scroll before the window opened: this test would prove nothing');
    await opener.click();
    const panel = page.getByRole('dialog');
    await panel.locator('[data-inside-row]').waitFor({ timeout: 20_000 });
    await panel.getByRole('button', { name: en.subs.search, exact: true }).click();
    await panel.getByText('GRP11').waitFor({ timeout: 20_000 });
    const before = await scrollY(page);
    // The lock itself, the sheets' own: the page's scroller takes no scroll while the window is open.
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden', 'the page behind the open window can still be scrolled');
    const box = await panel.boundingBox();
    assert.ok(box.y > 20, 'no dimmed part above the window to swipe on');
    const inner = panel.locator('.overflow-y-auto');
    assert.ok(await inner.evaluate((el) => el.scrollHeight > el.clientHeight + 20), 'the window is not longer than its own height: this test would prove nothing of its own scroll');
    // The window's own content scrolls under a finger.
    await swipeUp(page, box.x + box.width / 2, box.y + box.height - 60, 120);
    assert.ok((await inner.evaluate((el) => el.scrollTop)) > 0, 'the window\u2019s own content did not scroll under the swipe');
    // At its end, a further swipe and the wheel move nothing behind it, and it does not hand the scroll on.
    await inner.evaluate((el) => (el.scrollTop = el.scrollHeight));
    assert.equal(await inner.evaluate((el) => getComputedStyle(el).overscrollBehaviorY), 'contain', 'the window hands a scroll past its end on to the page');
    await swipeUp(page, box.x + box.width / 2, box.y + box.height - 60);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 60);
    await page.mouse.wheel(0, 400);
    // The dimmed part above the window: a finger moving down (the page, already scrolled, would move back up), and the wheel.
    await swipeUp(page, 200, box.y / 2, -200);
    await page.mouse.move(200, box.y / 2);
    await page.mouse.wheel(0, 400);
    await page.mouse.wheel(0, -400);
    await sleep(400);
    assert.equal(await scrollY(page), before, 'the page behind the open window scrolled');
    assert.equal(await panel.count(), 1, 'the window closed under the swipe');
    // The question before a delete is its own layer over the window: the page stays held under both, and after its "no".
    await panel.getByRole('button', { name: en.subs.delete, exact: true }).click();
    const question = page.getByRole('alertdialog');
    await question.waitFor({ timeout: 5000 });
    await question.getByRole('button').first().click();
    await question.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await panel.count(), 1, 'the window closed with the question');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden', 'the question\u2019s end freed the page under the open window');
    // Closed: the page is where it was, and scrolls again.
    await panel.getByRole('button', { name: en.subs.close, exact: true }).click();
    await panel.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await scrollY(page), before, 'closing the window moved the page');
    assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden', 'the page stayed locked after the window closed');
  } finally {
    await context.close();
  }
});

test('the window of an episode, opened from the season’s list while a translation runs at 0%: a drag on the dimmed page above it, up or down, and the wheel there do not move the show’s page', { skip }, async () => {
  const now = Date.now();
  mocks = createMocks(
    {
      ...baseFixtures({ lang: 'en', now }),
      '/api/subtitles/episode/3001': SUBS,
      '/api/subtitles/episode/3001/translate': { hebrew: false, job: { status: 'running', progress: 0, max: 100, message: '', stuck: false } },
    },
    { now, lang: 'en' },
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/tv/42`, { waitUntil: 'load' });
    // An episode's subtitles are behind its row's "⋯" (a small sheet; it takes no tap in its first 400 ms).
    const more = page.locator('#ep-3-1 [data-episode-more]');
    await more.waitFor({ timeout: 20_000 });
    await more.click();
    await page.waitForTimeout(450);
    await page.getByRole('dialog').getByRole('button', { name: en.detail.subtitles, exact: true }).click();
    const panel = page.getByRole('dialog');
    await busyButton(page).waitFor({ timeout: 20_000 });
    // A job with nothing done yet shows no "0%": the button says it translates, and one line says the engine has it.
    assert.doesNotMatch(await busyButton(page).innerText(), /%/);
    assert.equal(await page.locator('[data-translate-noprogress]').count(), 1);
    // The show's page is long and stands scrolled (the episode's row was brought into view): it could move either way.
    const before = await scrollY(page);
    const room = await page.evaluate(() => document.body.scrollHeight - document.body.clientHeight);
    assert.ok(before > 0 && room > before + 200, `the show\u2019s page has nowhere to scroll to (${before} of ${room}): this test would prove nothing`);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden', 'the page behind the open window can still be scrolled');
    const box = await panel.boundingBox();
    assert.ok(box.y > 300, 'not enough of the dimmed page above the window to drag on');
    // Several long drags, as in the recording: each would move the page by most of a screen.
    for (const distance of [250, 250, 250, -250]) await swipeUp(page, 200, distance > 0 ? box.y - 20 : 40, distance);
    await page.mouse.move(200, box.y / 2);
    await page.mouse.wheel(0, 600);
    await page.mouse.wheel(0, -300);
    await sleep(400);
    assert.equal(await scrollY(page), before, 'the show\u2019s page scrolled behind the open window');
    // A drag is not a tap: the window is still there, still following the translation.
    assert.equal(await panel.count(), 1, 'the window closed under the drag');
    assert.equal(await busyButton(page).count(), 1);
  } finally {
    await context.close();
  }
});

// The sites that were not asked (GET /api/subtitles/sites; docs/STATE-MACHINES.md 12.13): read when the window opens and
// after every search.
const RESTING = { sites: [{ id: 'opensubtitlescom', name: 'OpenSubtitles', state: 'resting', why: 'limit' }, { id: 'wizdom', name: 'Wizdom', state: 'ok' }] };
const searchButton = (page) => page.getByRole('button', { name: en.subs.search, exact: true });

test('a site that starts to rest during a search is said under the search button after it, and the empty result says the sites asked', { skip }, async () => {
  const page = await open({ '/api/subtitles/sites': (req) => (req.count === 0 ? { sites: [{ id: 'opensubtitlescom', name: 'OpenSubtitles', state: 'ok' }] } : RESTING), '/api/subtitles/movie/7/search': [] });
  try {
    await searchButton(page).waitFor({ timeout: 20_000 });
    assert.ok(!(await words(page)).includes(en.subs.sites.head), 'no block while every site is asked');
    await searchButton(page).click();
    await page.waitForFunction((w) => document.body.innerText.includes(w), en.subs.sites.head, { timeout: 15_000 });
    const said = await words(page);
    assert.ok(said.includes(fill(en.subs.sites.limit, { site: 'OpenSubtitles' })));
    assert.ok(said.includes(en.subs.sites.noneOnAsked));
    assert.ok(!said.includes(en.subs.noResults + '\n'), '"No subtitles found" alone sounds final');
  } finally {
    await page.context().close();
  }
});

test('a Core from before, with no sites route: the window is as before, with no raw key and no error line', { skip }, async () => {
  const page = await open({ '/api/subtitles/sites': reply(404, { error: 'Not Found' }), '/api/subtitles/movie/7/search': [] });
  try {
    await searchButton(page).click();
    await page.waitForFunction((w) => document.body.innerText.includes(w), en.subs.noResults, { timeout: 15_000 });
    const said = await words(page);
    assert.ok(!said.includes('subs.sites'), 'a raw key is shown');
    assert.ok(!said.includes(en.subs.sites.head));
    assert.equal(await page.locator('p.text-red-400').count(), 0, 'an error line is shown');
  } finally {
    await page.context().close();
  }
});

test('a search no site was asked for says so with "the earliest hour above" only when an hour is shown', { skip }, async () => {
  const page = await open({ '/api/subtitles/sites': RESTING, '/api/subtitles/movie/7/search': reply(503, { error: 'all_resting' }) });
  try {
    await searchButton(page).click();
    await page.waitForFunction((w) => document.body.innerText.includes(w), en.subs.sites.allRestingLater, { timeout: 15_000 });
    assert.equal(await page.locator('p.text-red-400').count(), 0, 'said as a failure');
  } finally {
    await page.context().close();
  }
});
