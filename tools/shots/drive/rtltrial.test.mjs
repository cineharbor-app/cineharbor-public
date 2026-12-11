// Drives the built page (core/public) through what is left of the punctuation trial in a film's subtitles window
// (web/src/components/SubtitleTrial.tsx), with every /api answer mocked by the shots harness, in Playwright. The trial
// is over (its answer is the Settings card, tools/shots/drive/marks.test.mjs): it is offered nowhere; trial files
// still on a disk are shown with "Remove", which says the existing files were not changed; Remove that found nothing
// says so; a removal whose answer was lost says "no answer from home" and shows what Core holds; a writing that was
// cut offers Remove; an episode's window shows nothing of it.
// docs/STATE-MACHINES.md 9.21. English at 412 x 915.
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

const HE = '/data/Movies/Cove Line (2026)/Cove Line (2026).he.srt';
const names = ['A-wrap', 'B-isolate', 'C-moved', 'D-plain'].map((l) => `Cove Line (2026).trial-${l}.he.srt`);
const view = () => ({ kind: 'movie', id: 7, at: Date.now(), state: 'written', files: names.map((name, i) => ({ letter: 'ABCD'[i], label: name.split('.').at(-3), name })) });
const T = en.subs.trial;

/** A Core that holds the one trial, as routes/rtltrial.ts does. `lose`: the next answer of Remove is lost on its way (the work was done). */
function fakeCore({ trial = view(), hebrewFile = true } = {}) {
  const c = { trial, removed: 0, lose: false, refuse: null, nowhere: false };
  const answers = {
    '/api/subtitles/movie/7': { present: [{ code2: 'he', name: 'Hebrew', path: hebrewFile ? HE : null, forced: false, hi: false }], missing: [] },
    '/api/subtitles/movie/7/translate': { hebrew: true, job: null },
    '/api/subtitles/trial': () => ({ trial: c.trial }),
    'POST /api/subtitles/trial/remove': () => {
      if (c.refuse) return reply(409, { error: c.refuse });
      const had = c.trial;
      c.trial = null;
      if (had && !c.nowhere) c.removed++;
      if (c.lose) {
        c.lose = false;
        // A tunnel's bare answer (the browser sends a cut request again by itself, so a cut is not a sure "no answer").
        return reply(502, 'Bad Gateway');
      }
      // The files are not where the record says, nor in the film's present folder: nothing was deleted.
      if (had && c.nowhere) return { ok: true, removed: 0, found: false };
      return had ? { ok: true, removed: 4, found: true } : { ok: true, already: true, removed: 0 };
    },
  };
  return { c, answers };
}

async function open(answers) {
  const now = Date.now();
  mocks = createMocks({ ...baseFixtures({ lang: 'en', now }), ...answers }, { now, lang: 'en' });
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(`${server.url}/movies/7`, { waitUntil: 'load' });
  await page.getByRole('button', { name: en.detail.findSubtitles, exact: true }).first().click();
  await page.getByRole('button', { name: en.subs.search, exact: true }).first().waitFor({ timeout: 15_000 });
  return page;
}
const tap = async (page, label) => {
  const b = page.getByRole('button', { name: label, exact: true });
  await b.waitFor({ timeout: 10_000 });
  await b.click();
};
const says = (page, text) => page.getByText(text).first().waitFor({ timeout: 10_000 });

/** Nothing on the page starts a trial: no button, no link, and none of the old offer's words. */
const offersNothing = async (page) => {
  assert.equal(await page.locator('[data-trial-add]').count(), 0);
  assert.equal(await page.getByText(/Trial: punctuation on the TV/).count(), 0);
};

test('a film with a Hebrew subtitle file is offered no trial any more, and with no trial files on the disk its window shows nothing of the trial', { skip }, async () => {
  const { answers } = fakeCore({ trial: null });
  const page = await open(answers);
  try {
    await page.waitForTimeout(800);
    await offersNothing(page);
    assert.equal(await page.locator('[data-trial]').count(), 0);
    assert.equal(await page.getByRole('button', { name: T.remove, exact: true }).count(), 0);
  } finally {
    await page.context().close();
  }
});

test('trial files still beside the film are shown by letter and name with Remove; Remove takes them away, says the existing files were not changed, and offers nothing', { skip }, async () => {
  const { c, answers } = fakeCore();
  const page = await open(answers);
  try {
    await says(page, T.written);
    for (const n of names) await says(page, n);
    await offersNothing(page);
    await tap(page, T.remove);
    await says(page, T.removed);
    assert.equal(c.removed, 1);
    assert.equal(await page.getByText(names[0]).count(), 0);
    assert.equal(await page.getByRole('button', { name: T.remove, exact: true }).count(), 0);
    await offersNothing(page);
  } finally {
    await page.context().close();
  }
});

test('trial files beside another film are said as that, and can be removed from this film\'s window', { skip }, async () => {
  const { c, answers } = fakeCore({ trial: { ...view(), id: 8 } });
  const page = await open(answers);
  try {
    await says(page, T.elsewhere);
    assert.equal(await page.getByText(names[0]).count(), 0);
    await tap(page, T.remove);
    await says(page, T.removed);
    assert.equal(c.removed, 1);
  } finally {
    await page.context().close();
  }
});

test('a removal whose answer was lost says no answer came from home, and shows what home holds: the files are gone', { skip }, async () => {
  const { c, answers } = fakeCore();
  c.lose = true;
  const page = await open(answers);
  try {
    await tap(page, T.remove);
    await says(page, T.noAnswer);
    assert.equal(c.removed, 1);
    // Read again after the lost answer: no trial there, so no names and no button.
    await page.getByText(names[0]).first().waitFor({ state: 'detached', timeout: 10_000 });
    assert.equal(await page.getByRole('button', { name: T.remove, exact: true }).count(), 0);
  } finally {
    await page.context().close();
  }
});

test('a removal refused because the disk is away says what happened and what to do, and Remove stays', { skip }, async () => {
  const { c, answers } = fakeCore();
  c.refuse = 'trial_disk_away';
  const page = await open(answers);
  try {
    await tap(page, T.remove);
    await says(page, T.errors.remove_disk_away);
    await says(page, names[0]);
    assert.equal(await page.getByRole('button', { name: T.remove, exact: true }).count(), 1);
    assert.equal(c.removed, 0);
  } finally {
    await page.context().close();
  }
});

test('Remove that found no trial file says so and what to do, never that the files were removed', { skip }, async () => {
  const { c, answers } = fakeCore();
  c.nowhere = true;
  const page = await open(answers);
  try {
    await says(page, T.written);
    await tap(page, T.remove);
    await says(page, T.notFound);
    assert.equal(await page.getByText(T.removed).count(), 0);
    await offersNothing(page);
  } finally {
    await page.context().close();
  }
});

test('trial files whose writing was cut are said as that, with Remove and no word about starting again', { skip }, async () => {
  const { answers } = fakeCore({ trial: { ...view(), state: 'writing' } });
  const page = await open(answers);
  try {
    await says(page, T.cut);
    assert.doesNotMatch(T.cut, /restart|start the trial/i);
    assert.equal(await page.getByRole('button', { name: T.remove, exact: true }).count(), 1);
  } finally {
    await page.context().close();
  }
});

test('an episode\'s subtitles window shows nothing of the trial, also when the episode has a Hebrew file', { skip }, async () => {
  const now = Date.now();
  mocks = createMocks(
    {
      ...baseFixtures({ lang: 'en', now }),
      '/api/subtitles/episode/3001': { present: [{ code2: 'he', name: 'Hebrew', path: '/data/TV/Made Up Harbour/Season 03/Made Up Harbour - S03E01.he.srt', forced: false, hi: false }], missing: [] },
      '/api/subtitles/episode/3001/translate': { hebrew: true, job: null },
    },
    { now, lang: 'en' },
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/tv/42`, { waitUntil: 'load' });
    // An episode's subtitles are behind its row's "⋯" (a small sheet; it takes no tap in its first 400 ms).
    await page.locator('#ep-3-1 [data-episode-more]').click();
    await page.waitForTimeout(450);
    await page.getByRole('dialog').getByRole('button', { name: en.detail.subtitles, exact: true }).click();
    await page.getByRole('button', { name: en.subs.search, exact: true }).first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(800);
    await offersNothing(page);
    assert.equal(await page.locator('[data-trial]').count(), 0);
  } finally {
    await context.close();
  }
});
