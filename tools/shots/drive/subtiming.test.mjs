// Drives the built page (core/public) through the timing of a subtitle file in the subtitles window
// (web/src/components/SubtitleTiming.tsx), with every /api answer mocked by the shots harness, in Playwright: a step
// sends a TOTAL, two taps send two totals half a second apart; a lost answer and a second tap send the same total;
// "back to the original timing" sends zero; a re-time refused while somebody watches says its sentence and the steps
// still work; a track inside the video has no Timing button; an answer cut by the tunnel is "no answer from home" and
// the file is read again; a tap from a count that began again says so; a Core from before says "not available"; the
// open control names its file; while any act is out the file is read again every 5 s, so the buttons come back by
// themselves; a read with no answer on opening says "could not be read right now" and reads again.
// docs/STATE-MACHINES.md 9.20 and 12.13. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, drop, reply } from '../mocks.mjs';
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

const HE = '/data/Movies/Cove Line (2026)/Cove Line.he.srt';
const SUBS = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }], missing: [] };
const file = (over = {}) => ({ path: HE, total: 0, known: true, why: null, origin: 7, act: null, progress: null, by: null, last: null, ...over });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const words = (page) => page.evaluate(() => document.body.innerText.replace(/[⁦-⁩]/g, ''));
const parse = (body) => (typeof body === 'string' ? JSON.parse(body) : body);

/**
 * A Core that holds a total for the file, as routes/subtiming.ts does: a request for the total it holds moves nothing.
 * `sent` lists every total asked; `lose` drops the answer of the next request (it was applied all the same).
 */
function fakeCore() {
  const c = { total: 0, sent: [], applied: [], lose: false, watching: false };
  const answers = {
    '/api/subtitles/movie/7': SUBS,
    '/api/subtitles/movie/7/translate': { hebrew: true, job: null },
    '/api/subtitles/movie/7/timing': () => ({ files: [file({ total: c.total })] }),
    'POST /api/subtitles/movie/7/timing': (req) => {
      const { total, origin } = parse(req.body);
      c.sent.push(total);
      assert.equal(origin, 7);
      if (total !== c.total) c.applied.push(total - c.total);
      c.total = total;
      if (c.lose) {
        c.lose = false;
        return drop();
      }
      return { ok: true, timing: file({ total, last: { what: 'moved', ms: null, at: Date.now() } }) };
    },
    'POST /api/subtitles/movie/7/timing/retime': () => (c.watching ? reply(409, { error: 'watching', words: null }) : { ok: true, timing: file({ total: c.total, act: 'retime' }) }),
  };
  return { c, answers };
}

async function open(answers, { until = en.subs.timing.totalNone } = {}) {
  const now = Date.now();
  mocks = createMocks({ ...baseFixtures({ lang: 'en', now }), ...answers }, { now, lang: 'en' });
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/movies/7`, { waitUntil: 'load' });
  await page.getByRole('button', { name: en.detail.findSubtitles, exact: true }).first().click();
  await page.getByRole('button', { name: en.subs.timing.open, exact: true }).first().click();
  await page.getByText(until).first().waitFor({ timeout: 15_000 });
  return page;
}
const tap = async (page, label) => {
  const b = page.getByRole('button', { name: label, exact: true });
  await b.waitFor({ timeout: 10_000 });
  // The buttons are held while a request is out: a tap waits for them, as a finger would.
  await page.waitForFunction((l) => [...document.querySelectorAll('button')].some((x) => x.textContent === l && !x.disabled), label, { timeout: 10_000 });
  await b.click();
};

test('a step sends a total, and two taps send two totals half a second apart', { skip }, async () => {
  const { c, answers } = fakeCore();
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.earlier);
    await page.getByText('This file now shows 0.5 s earlier than it first did.').waitFor({ timeout: 10_000 });
    await tap(page, en.subs.timing.earlier);
    await page.getByText('This file now shows 1.0 s earlier than it first did.').waitFor({ timeout: 10_000 });
    assert.deepEqual(c.sent, [-500, -1000]);
    assert.deepEqual(c.applied, [-500, -500]);
  } finally {
    await page.context().close();
  }
});

test('a lost answer and a second tap send the same total: the file moves once', { skip }, async () => {
  const { c, answers } = fakeCore();
  const page = await open(answers);
  try {
    c.lose = true;
    await tap(page, en.subs.timing.later);
    // The connection is cut under the answer. The browser may send the request again by itself on a new connection
    // (it then sends the same total); otherwise the window says there was no answer, and the owner taps again.
    const later = 'This file now shows 0.5 s later than it first did.';
    await page.waitForFunction((t) => t.some((x) => document.body.innerText.replace(/[⁦-⁩]/g, '').includes(x)), [en.subs.timing.errNoAnswer, later], { timeout: 10_000 });
    if ((await words(page)).includes(en.subs.timing.errNoAnswer)) await tap(page, en.subs.timing.later);
    await page.getByText(later).waitFor({ timeout: 10_000 });
    assert.ok(c.sent.length >= 2, 'the total was asked again');
    assert.ok(c.sent.every((x) => x === 500), `every request asked for the same total: ${c.sent}`);
    assert.deepEqual(c.applied, [500]);
  } finally {
    await page.context().close();
  }
});

test('"back to the original timing" sends zero', { skip }, async () => {
  const { c, answers } = fakeCore();
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.earlier);
    await tap(page, en.subs.timing.earlier);
    await tap(page, en.subs.timing.earlier);
    await page.getByText('This file now shows 1.5 s earlier than it first did.').waitFor({ timeout: 10_000 });
    await tap(page, en.subs.timing.back);
    await page.getByText(en.subs.timing.totalNone).waitFor({ timeout: 10_000 });
    assert.deepEqual(c.sent, [-500, -1000, -1500, 0]);
    assert.equal(await page.getByRole('button', { name: en.subs.timing.back, exact: true }).count(), 0, '"back" is not offered at the original timing');
  } finally {
    await page.context().close();
  }
});

test('a re-time refused while somebody watches says its sentence, and the steps still work', { skip }, async () => {
  const { c, answers } = fakeCore();
  c.watching = true;
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.retime);
    await page.getByText(en.subs.timing.errWatching).waitFor({ timeout: 10_000 });
    await tap(page, en.subs.timing.later);
    await page.getByText('This file now shows 0.5 s later than it first did.').waitFor({ timeout: 10_000 });
    assert.deepEqual(c.sent, [500]);
    assert.ok(!(await words(page)).includes(en.subs.timing.errWatching), 'the refusal stays after the next tap');
    await sleep(100);
  } finally {
    await page.context().close();
  }
});

test('a file ending in .SRT next to the .srt one has no Timing link: only the file the engine can move has one', { skip }, async () => {
  const { answers } = fakeCore();
  const CAPS = '/data/Movies/Cove Line (2026)/Cove Line.fr.SRT';
  answers['/api/subtitles/movie/7'] = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'fr', name: 'French', path: CAPS, forced: false, hi: false }], missing: [] };
  const page = await open(answers);
  try {
    assert.match(await words(page), /French/);
    assert.equal(await page.getByRole('button', { name: en.subs.timing.open, exact: true }).count(), 1, 'one Timing link: the .srt file, not the .SRT one');
    assert.equal(await page.locator('[data-sub="fr"]').getByRole('button', { name: en.subs.timing.open, exact: true }).count(), 0);
  } finally {
    await page.context().close();
  }
});

test('a file whose total is 80 thousandths of a second says "at its original timing", with no Back', { skip }, async () => {
  const { answers } = fakeCore();
  answers['/api/subtitles/movie/7/timing'] = () => ({ files: [file({ total: 80 })] });
  const page = await open(answers);
  try {
    assert.ok((await words(page)).includes(en.subs.timing.totalNone));
    assert.doesNotMatch(await words(page), /0\.1 s/);
    assert.equal(await page.getByRole('button', { name: en.subs.timing.back, exact: true }).count(), 0);
  } finally {
    await page.context().close();
  }
});

test('a track inside the video is listed and has no Timing button; the file next to it has one', { skip }, async () => {
  const { answers } = fakeCore();
  answers['/api/subtitles/movie/7'] = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [] };
  const page = await open(answers);
  try {
    assert.match(await words(page), new RegExp(en.subs.inVideo));
    assert.equal(await page.getByRole('button', { name: en.subs.timing.open, exact: true }).count(), 1, 'one Timing button: the file, not the track');
  } finally {
    await page.context().close();
  }
});

test('a step that home applied and whose answer the tunnel cut (a bare 524): the window reads the file again and shows it moved, with no "you can tap again" left over it', { skip }, async () => {
  const { c, answers } = fakeCore();
  const post = answers['POST /api/subtitles/movie/7/timing'];
  answers['POST /api/subtitles/movie/7/timing'] = (req) => {
    post(req);
    // Applied at home; the tunnel answered for it after 100 s with its own bare status.
    return reply(524, 'error code: 524');
  };
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.earlier);
    // Read again at once: the line says where the file stands now, never that the engine did not move it — and
    // "you can tap again: the same move is never applied twice" does not stay over a total that already moved.
    await page.getByText('This file now shows 0.5 s earlier than it first did.').waitFor({ timeout: 10_000 });
    const said = await words(page);
    assert.ok(!said.includes(en.subs.timing.errRefused));
    assert.ok(!said.includes(en.subs.timing.errNoAnswer), '"you can tap again" stayed over a file shown already moved');
    assert.deepEqual(c.applied, [-500]);
  } finally {
    await page.context().close();
  }
});

test('a re-time whose answer the tunnel cut shows as running once the window reads the file again, and the "no answer" line is taken away', { skip }, async () => {
  const { c, answers } = fakeCore();
  let began = false;
  answers['POST /api/subtitles/movie/7/timing/retime'] = () => {
    began = true;
    return reply(502, 'Bad Gateway');
  };
  answers['/api/subtitles/movie/7/timing'] = () => ({ files: [file({ total: c.total, ...(began ? { act: 'retime', progress: 10, by: 'hand' } : {}) })] });
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.retime);
    await page.getByText(en.subs.timing.retiming).waitFor({ timeout: 10_000 });
    // No tap is possible while it runs: "you can tap again" is not said over the running line.
    await page.waitForFunction((w) => !document.body.innerText.includes(w), en.subs.timing.errNoAnswer, { timeout: 10_000 });
    assert.ok(!(await words(page)).includes(en.subs.timing.errRefused));
  } finally {
    await page.context().close();
  }
});

/** Every timing button of the open control is on (none held). */
const allOn = (page) =>
  page.waitForFunction((labels) => labels.every((l) => [...document.querySelectorAll('button')].some((x) => x.textContent === l && !x.disabled)), [en.subs.timing.earlier, en.subs.timing.later, en.subs.timing.retime], { timeout: 20_000 });
const allHeld = (page) => page.evaluate((l) => [...document.querySelectorAll('button')].filter((x) => x.textContent === l).every((x) => x.disabled), en.subs.timing.earlier);

test('a step whose answer is dropped while Core’s step is still out: the buttons come back by themselves when it ended, and the line says where the file stands', { skip }, async () => {
  const { c, answers } = fakeCore();
  let out = false;
  let reads = 0;
  answers['POST /api/subtitles/movie/7/timing'] = (req) => {
    c.sent.push(parse(req.body).total);
    out = true;
    return drop();
  };
  answers['/api/subtitles/movie/7/timing'] = () => {
    if (!out) return { files: [file({ total: c.total })] };
    reads += 1;
    // The first read after the cut: Core's step is still out (the engine is slow). The next: it ended, applied.
    if (reads === 1) return { files: [file({ total: 0, act: 'step', by: 'hand' })] };
    c.total = 500;
    return { files: [file({ total: 500, last: { what: 'moved', ms: null, at: Date.now() } })] };
  };
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.later);
    for (let i = 0; i < 100 && reads < 1; i++) await sleep(100);
    await sleep(500);
    // While the step is out: the buttons are held, and no "you can tap again" is said over them.
    assert.equal(reads, 1, 'read once after the cut, and not again within the 5 s');
    assert.equal(await allHeld(page), true);
    assert.ok(!(await words(page)).includes(en.subs.timing.errNoAnswer), 'no "you can tap again" while the step is out');
    // Read again by itself 5 s later: the step ended. The buttons are on again, and the line says where the file stands.
    await allOn(page);
    await page.getByText('This file now shows 0.5 s later than it first did.').waitFor({ timeout: 5_000 });
    await page.getByText(en.subs.timing.moved).waitFor({ timeout: 5_000 });
    assert.ok(c.sent.every((x) => x === 500), `${c.sent}`);
    // Nothing is out any more: nothing is read again.
    const was = reads;
    await sleep(6_000);
    assert.equal(reads, was, 'no read once nothing is out');
  } finally {
    await page.context().close();
  }
});

test('a cut step whose next read gets no answer either: once a read finds the file already moved, "you can tap again" is taken away', { skip }, async () => {
  const { c, answers } = fakeCore();
  let out = false;
  let reads = 0;
  answers['POST /api/subtitles/movie/7/timing'] = (req) => {
    c.sent.push(parse(req.body).total);
    out = true;
    return drop();
  };
  answers['/api/subtitles/movie/7/timing'] = () => {
    if (!out) return { files: [file({ total: c.total })] };
    reads += 1;
    // The read right after the cut gets no answer either. The next, 5 s later, finds that home applied the step.
    if (reads === 1) return drop();
    c.total = 500;
    return { files: [file({ total: 500, last: { what: 'moved', ms: null, at: Date.now() } })] };
  };
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.later);
    // Nothing answers: the sentence stands over the total the tap was computed from, where a second tap is the same move.
    await page.getByText(en.subs.timing.errNoAnswer).waitFor({ timeout: 10_000 });
    assert.ok((await words(page)).includes(en.subs.timing.totalNone));
    // The window reads again by itself: the file is shown moved, and "you can tap again" is gone with it — a tap from
    // here would move the file another half second.
    await page.getByText('This file now shows 0.5 s later than it first did.').waitFor({ timeout: 10_000 });
    assert.ok(!(await words(page)).includes(en.subs.timing.errNoAnswer), '"you can tap again" stayed over a file shown already moved');
    // (The browser may send a request whose connection was dropped again by itself: every one asks for the same total.)
    assert.ok(c.sent.length >= 1 && c.sent.every((x) => x === 500), `${c.sent}`);
  } finally {
    await page.context().close();
  }
});

test('a tap refused as busy while another device’s step is out: the buttons come back by themselves when it ended, and "another change is still in progress" goes, no longer true', { skip }, async () => {
  const { c, answers } = fakeCore();
  let refused = false;
  answers['POST /api/subtitles/movie/7/timing'] = (req) => {
    c.sent.push(parse(req.body).total);
    refused = true;
    return reply(409, { error: 'busy', words: null, timing: file({ act: 'step', by: 'hand' }) });
  };
  // The other device's step ends: applied, half a second earlier.
  answers['/api/subtitles/movie/7/timing'] = () => ({ files: [file(refused ? { total: -500, last: { what: 'moved', ms: null, at: Date.now() } } : {})] });
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.later);
    await page.getByText(en.subs.timing.errBusy).waitFor({ timeout: 10_000 });
    assert.equal(await allHeld(page), true);
    await allOn(page);
    await page.getByText('This file now shows 0.5 s earlier than it first did.').waitFor({ timeout: 5_000 });
    await page.getByText(en.subs.timing.errBusy).waitFor({ state: 'detached', timeout: 5_000 });
    assert.ok(!(await words(page)).includes(en.subs.timing.errBusy));
    assert.deepEqual(c.sent, [500]);
  } finally {
    await page.context().close();
  }
});

test('opening the control with no answer of Core’s own says it could not be read right now, never "you can tap again", and reads again by itself 5 s later', { skip }, async () => {
  const { answers } = fakeCore();
  let reads = 0;
  answers['/api/subtitles/movie/7/timing'] = () => {
    reads += 1;
    return reads === 1 ? reply(502, 'Bad Gateway') : { files: [file()] };
  };
  const page = await open(answers, { until: en.subs.unavailable });
  try {
    assert.ok(!(await words(page)).includes(en.subs.timing.errNoAnswer));
    assert.equal(await allHeld(page), true);
    await allOn(page);
    await page.getByText(en.subs.timing.totalNone).waitFor({ timeout: 5_000 });
    assert.ok(!(await words(page)).includes(en.subs.unavailable), 'the line of the failed read goes');
    assert.equal(reads, 2);
  } finally {
    await page.context().close();
  }
});

test('a tap from a count that began again says so, and moves nothing', { skip }, async () => {
  const { c, answers } = fakeCore();
  answers['POST /api/subtitles/movie/7/timing'] = (req) => {
    c.sent.push(parse(req.body).total);
    return reply(409, { error: 'changed', words: null, timing: file({ origin: 8, known: false, why: 'restart' }) });
  };
  const page = await open(answers);
  try {
    await tap(page, en.subs.timing.later);
    await page.getByText(en.subs.timing.errChanged).waitFor({ timeout: 10_000 });
    await page.getByText(en.subs.timing.totalUnknown).waitFor({ timeout: 10_000 });
    assert.deepEqual(c.applied, []);
  } finally {
    await page.context().close();
  }
});

test('opening the control against a Core from before says "not available", never that the engine did not move the file', { skip }, async () => {
  const { answers } = fakeCore();
  answers['/api/subtitles/movie/7/timing'] = reply(404, { error: 'not_found' });
  const page = await open(answers, { until: en.subs.unavailable });
  try {
    assert.ok(!(await words(page)).includes(en.subs.timing.errRefused));
  } finally {
    await page.context().close();
  }
});

test('with a Hebrew and an English file, the open control names the file whose Timing was tapped, and that row’s link is shown as selected', { skip }, async () => {
  const { answers } = fakeCore();
  const EN = '/data/Movies/Cove Line (2026)/Cove Line.en.srt';
  answers['/api/subtitles/movie/7'] = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'en', name: 'English', path: EN, forced: false, hi: false }], missing: [] };
  answers['/api/subtitles/movie/7/timing'] = () => ({ files: [file(), file({ path: EN })] });
  const page = await open(answers);
  try {
    await page.getByText('Timing of the subtitle: Hebrew').waitFor({ timeout: 10_000 });
    const links = page.getByRole('button', { name: en.subs.timing.open, exact: true });
    assert.deepEqual(await links.evaluateAll((b) => b.map((x) => x.getAttribute('aria-pressed'))), ['true', 'false']);
    await links.nth(1).click();
    await page.getByText('Timing of the subtitle: English').waitFor({ timeout: 10_000 });
    assert.deepEqual(await links.evaluateAll((b) => b.map((x) => x.getAttribute('aria-pressed'))), ['false', 'true']);
    // Selected visibly, not only for a screen reader: the open row's link is filled.
    const bg = await links.evaluateAll((b) => b.map((x) => getComputedStyle(x).backgroundColor));
    assert.notEqual(bg[0], bg[1]);
  } finally {
    await page.context().close();
  }
});
