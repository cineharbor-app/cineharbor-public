// Drives the built page (core/public) through the pairing dialog of Settings → TVs → Apple TV
// (web/src/components/AppleTvPanel.tsx): the tap on Pair, the four boxes of the code, a wrong code and the new
// try, Cancel, a second device, and Core restarting in the middle. Every /api answer is mocked by the shots
// harness (here: a small pretend Core that moves a pairing along), in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures, APPLE_TV, APPLE_TV_2, appleTvs } from '../fixtures/base.mjs';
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

const DEN = APPLE_TV().id;
/**
 * A pretend Core for one box: it keeps the try going on and its end, as `list` of core/src/tv/appletv/pairing.ts
 * says them, and takes the page's requests. `right` is the code "on the TV".
 */
function pretendCore(right = '7391') {
  const core = { pairing: null, last: null, paired: false, tries: 0, codes: [], cancels: 0, forgets: 0, checks: 0, check: null, checking: false, pairedAt: null, asks: 0, asking: false, asked: null, askFailed: undefined, orders: [], acting: null, act: null, power: null, plexKept: true, accounts: null, profile: null, profileLost: null, profiles: [], remote: { opens: 0, closes: 0, keys: [], fail: null, slowMs: 0, inFlight: 0, most: 0 }, powerReads: 0 };
  const list = () => {
    const now = Date.now();
    const box = APPLE_TV({ paired: core.paired, pairedAt: core.paired ? (core.pairedAt ?? now - 5 * 86400e3) : null, check: core.paired ? (core.check ?? { at: now - 86400e3, result: 'good' }) : null, checking: core.checking, asking: core.asking, acting: core.acting, act: core.act, power: core.power, plexKept: core.plexKept, accounts: core.accounts, profile: core.profile, profileLost: core.profileLost, asked: core.asked, askFailed: core.askFailed, pairing: core.pairing, last: core.last });
    return appleTvs(now, [box, APPLE_TV_2()], { pairing: core.pairing ? { box: DEN, state: core.pairing.state } : null });
  };
  const answers = {
    '/api/appletvs': () => list(),
    [`POST /api/appletvs/${DEN}/pair`]: () => {
      if (core.pairing) return { ok: true, try: core.pairing.try, state: core.pairing.state, joined: true };
      const now = Date.now();
      core.tries++;
      core.last = null;
      // The code is "on the TV" at once: the page's asking state is covered by its own test below.
      core.pairing = { try: `try${core.tries}`, state: core.asking ? 'asking' : 'code', since: now, until: now + 180_000 };
      return { ok: true, try: core.pairing.try, state: core.pairing.state, joined: false };
    },
    [`POST /api/appletvs/${DEN}/code`]: (req) => {
      core.codes.push(req.body);
      if (!core.pairing || (req.body.try && req.body.try !== core.pairing.try)) return reply(409, { ok: false, error: 'gone' });
      const tried = core.pairing.try;
      core.pairing = null;
      if (req.body.code === right) (core.paired = true), (core.pairedAt = Date.now()), (core.last = { try: tried, end: 'paired', at: Date.now() });
      else core.last = { try: tried, end: 'failed', error: 'wrong_code', at: Date.now() };
      return { ok: true, state: 'verifying' };
    },
    [`POST /api/appletvs/${DEN}/cancel`]: () => {
      core.cancels++;
      if (core.pairing) core.last = { try: core.pairing.try, end: 'cancelled', at: Date.now() };
      core.pairing = null;
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/check`]: () => {
      core.checks++;
      core.checking = true;
      // The box answers in a moment.
      setTimeout(() => ((core.checking = false), (core.check = { at: Date.now(), result: core.answer ?? 'good' })), 700);
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/ask`]: () => {
      if (core.asking) return reply(409, { ok: false, error: 'busy' });
      core.asks++;
      core.asking = true;
      core.askFailed = undefined;
      // The box answers in a moment (or the asking fails, when the test says so).
      setTimeout(() => {
        core.asking = false;
        if (core.askFails) core.askFailed = core.askFails;
        else core.asked = { at: Date.now(), woke: false, plexAt: null, ...(core.says ?? { power: 'awake', plex: 'yes' }) };
      }, 900);
      return { ok: true };
    },
    // The orders: taken once, running a moment, then what the box said after it (or how it failed, when the test says so).
    [`POST /api/appletvs/power`]: () => {
      core.powerReads++;
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/order`]: (req) => {
      if (core.acting || core.asking) return reply(409, { ok: false, error: 'busy' });
      const what = req.body?.what;
      if (what === 'plex' && !core.plexKept) return reply(409, { ok: false, error: 'ask_first' });
      core.orders.push(what);
      core.acting = what;
      setTimeout(() => {
        const at = Date.now();
        const after = what === 'sleep' ? 'asleep' : 'awake';
        core.acting = null;
        core.act = { at, what, code: core.orderFails ?? 'done', after: core.orderFails ? null : (core.stays ?? after) };
        if (!core.orderFails) core.power = { at, state: core.stays ?? after, source: 'order' };
      }, 800);
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/profile`]: (req) => {
      const account = req.body?.account ?? null;
      if (account !== null && !(core.accounts ?? []).some((a) => a.key === account)) return reply(409, { ok: false, error: 'not_listed' });
      core.profiles.push(account);
      core.profile = account;
      core.profileLost = null;
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/remote/open`]: () => {
      core.remote.opens++;
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/remote/key`]: async (req) => {
      core.remote.inFlight++;
      core.remote.most = Math.max(core.remote.most, core.remote.inFlight);
      try {
        if (core.remote.slowMs) await new Promise((r) => setTimeout(r, core.remote.slowMs));
        if (core.remote.fail) return reply(core.remote.fail === 'busy' ? 409 : 502, { ok: false, error: core.remote.fail });
        core.remote.keys.push(req.body?.key);
        return { ok: true };
      } finally {
        core.remote.inFlight--;
      }
    },
    [`POST /api/appletvs/${DEN}/remote/close`]: () => {
      core.remote.closes++;
      return { ok: true };
    },
    [`POST /api/appletvs/${DEN}/forget`]: () => {
      core.forgets++;
      core.paired = false;
      return { ok: true };
    },
  };
  return { core, answers };
}

/** A new tab (a phone) on Settings, with the calm install's answers and `more` over them. */
async function open(more = {}, lang = 'en') {
  const ctx = { lang, width: 412, now: Date.now() };
  mocks = createMocks(layer(baseFixtures(ctx), more), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: lang, hasTouch: true });
  await context.addInitScript((l) => localStorage.setItem('cineharbor.lang', l), lang);
  const page = await context.newPage();
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  await page.locator('[data-atv-panel]').waitFor({ timeout: LONG });
  return { page, mocks };
}
const den = (page) => page.locator('[data-atv-box]').first();
const dialog = (page) => page.locator('[data-atv-dialog]');
const digit = (page, n) => page.getByLabel(en.atv.digit.replace('{{n}}', String(n)));
const calls = (what) => mocks.calls.filter((c) => c.startsWith(what));

drive('opening Settings looks for the Apple TVs once and asks no box for a code', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).waitFor({ timeout: LONG });
  assert.match(await den(page).innerText(), /Den Apple TV/);
  assert.match(await den(page).innerText(), new RegExp(en.atv.notPaired));
  await aMoment();
  assert.equal(calls('POST /api/appletvs/look').length, 1);
  assert.equal(core.tries, 0, 'a code was asked for without a tap');
  assert.equal(await dialog(page).count(), 0);
});

drive('Pair, the four digits typed one by one, Pair: the code is sent once with its try, and the dialog ends on "Paired"', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-pair]').tap();
  assert.ok(await until(async () => (await dialog(page).getAttribute('data-atv-dialog').catch(() => null)) === 'code'), 'the dialog did not ask for the code');
  assert.equal(core.tries, 1);
  assert.match(await dialog(page).innerText(), new RegExp(en.atv.code));
  // The countdown shows minutes and seconds of the three minutes.
  assert.match((await dialog(page).innerText()).replace(/[\u2066-\u2069]/g, ''), /another [0-3]:[0-5]\d\./);
  // The send button waits for four digits; each digit moves on to the next box.
  assert.equal(await page.locator('[data-atv-send]').isDisabled(), true);
  await page.waitForTimeout(450);
  await digit(page, 1).focus();
  await page.keyboard.type('739');
  assert.equal(await page.locator('[data-atv-send]').isDisabled(), true);
  await page.keyboard.type('1');
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map((n) => digit(page, n).inputValue())), ['7', '3', '9', '1']);
  await page.locator('[data-atv-send]').tap();
  assert.ok(await until(async () => (await dialog(page).getAttribute('data-atv-dialog').catch(() => null)) === 'paired'), 'the dialog did not end on Paired');
  assert.deepEqual(core.codes, [{ code: '7391', try: 'try1' }]);
  assert.match(await dialog(page).innerText(), /✓ Paired\./);
  await dialog(page).getByRole('button', { name: en.atv.close }).tap();
  assert.ok(await until(async () => (await dialog(page).count()) === 0));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  assert.equal(core.tries, 1);
});

drive('letters are not taken, a pasted code fills the four boxes, and Enter sends it', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-pair]').tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  await page.waitForTimeout(450);
  await digit(page, 1).focus();
  await page.keyboard.type('a');
  assert.equal(await digit(page, 1).inputValue(), '');
  await digit(page, 1).fill('7391');
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map((n) => digit(page, n).inputValue())), ['7', '3', '9', '1']);
  await page.keyboard.press('Enter');
  assert.ok(await until(() => core.codes.length === 1), 'Enter did not send the code');
  assert.equal(core.codes[0].code, '7391');
});

drive('a wrong code says so and offers a new try; only the tap on it asks the TV for a new code', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-pair]').tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  await page.waitForTimeout(450);
  await digit(page, 1).fill('0000');
  await page.locator('[data-atv-send]').tap();
  assert.ok(await until(async () => (await dialog(page).innerText().catch(() => '')).includes(en.atv.err.wrong_code)), 'the wrong code was not said');
  await aMoment();
  assert.equal(core.tries, 1, 'a new code was asked for without a tap');
  await page.locator('[data-atv-again]').tap();
  assert.ok(await until(async () => (await dialog(page).getAttribute('data-atv-dialog').catch(() => null)) === 'code'), 'the dialog did not ask for the new code');
  assert.equal(core.tries, 2);
  // The boxes are empty again, and the right code now pairs.
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map((n) => digit(page, n).inputValue())), ['', '', '', '']);
  await digit(page, 1).fill('7391');
  await page.locator('[data-atv-send]').tap();
  assert.ok(await until(async () => (await dialog(page).getAttribute('data-atv-dialog').catch(() => null)) === 'paired'));
  assert.deepEqual(core.codes.map((c) => c.try), ['try1', 'try2']);
});

drive('Cancel tells Core, closes the dialog and leaves the box not paired, with no failure shown', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-pair]').tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  await page.waitForTimeout(450);
  await dialog(page).getByRole('button', { name: en.common.cancel }).tap();
  assert.ok(await until(async () => (await dialog(page).count()) === 0), 'the dialog stayed');
  assert.equal(core.cancels, 1);
  assert.equal(await den(page).getAttribute('data-atv-box'), 'not-paired');
  assert.equal(await den(page).locator('.text-red-400').count(), 0);
});

drive('Core restarting while the code waits: the dialog says to start again, and sends nothing by itself', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-pair]').tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  // The new Core knows of no try.
  core.pairing = null;
  assert.ok(await until(async () => (await dialog(page).innerText().catch(() => '')).includes(en.atv.err.restarted)), 'the restart was not said');
  await aMoment();
  assert.equal(core.tries, 1);
  assert.equal(core.codes.length, 0);
});

drive('a pairing started on another device shows on this one, which can type the code into the same try', async (own) => {
  const { core, answers } = pretendCore();
  const now = Date.now();
  core.tries = 1;
  core.pairing = { try: 'try1', state: 'code', since: now, until: now + 150_000 };
  const { page } = own(await open(answers));
  await den(page).getByRole('button', { name: en.atv.typeCode }).tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  assert.equal(core.tries, 1, 'a second code was asked for');
  await page.waitForTimeout(450);
  await digit(page, 1).fill('7391');
  await page.locator('[data-atv-send]').tap();
  assert.ok(await until(async () => (await dialog(page).getAttribute('data-atv-dialog').catch(() => null)) === 'paired'));
  assert.deepEqual(core.codes, [{ code: '7391', try: 'try1' }]);
});

drive('Core refusing the tap (another Apple TV is being paired) is said under the box, with no dialog', async (own) => {
  const { answers } = pretendCore();
  const { page } = own(await open({ ...answers, [`POST /api/appletvs/${DEN}/pair`]: reply(409, { ok: false, error: 'busy_other' }) }));
  await den(page).locator('[data-atv-pair]').tap();
  assert.ok(await until(async () => (await den(page).innerText()).includes(en.atv.err.busy_other)), 'the refusal was not said');
  assert.equal(await dialog(page).count(), 0);
});

drive('Forget asks first, and only "Forget" removes the pairing', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  await den(page).getByRole('button', { name: en.atv.forget }).tap();
  const ask = page.getByRole('alertdialog');
  await ask.waitFor({ timeout: LONG });
  assert.match((await ask.innerText()).replace(/[⁦-⁩]/g, ''), /Forget Den Apple TV\?/);
  // It says what Forget does not do: the Apple TV keeps CineHarbor in its own list.
  assert.ok((await ask.innerText()).includes('The Apple TV itself will still list CineHarbor among its devices until you remove it there.'));
  await ask.getByRole('button', { name: en.common.cancel }).tap().catch(async () => ask.getByRole('button').first().tap());
  await aMoment();
  assert.equal(core.forgets, 0);
  await den(page).getByRole('button', { name: en.atv.forget }).tap();
  await page.getByRole('alertdialog').getByRole('button', { name: en.atv.forgetYes }).tap();
  assert.ok(await until(() => core.forgets === 1), 'the box was not forgotten');
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'not-paired'));
});

drive('boxes that say pairing is switched off have no Pair button, and the way to switch it on is said once; in Hebrew the menu names stay whole', async (own) => {
  const off = ({ now }) => appleTvs(now ?? Date.now(), [APPLE_TV({ canPair: 'off' }), APPLE_TV_2({ canPair: 'off' })]);
  const { page } = own(await open({ '/api/appletvs': off({}) }, 'he'));
  await den(page).waitFor({ timeout: LONG });
  assert.equal(await page.locator('[data-atv-pair]').count(), 0);
  assert.equal(await page.locator('[data-atv-off]').count(), 1);
  // Without the marks that keep Latin words in place inside Hebrew.
  assert.equal((await page.locator('[data-atv-off]').innerText()).replace(/[\u2066-\u2069]/g, '').trim(), he.atv.pairOff);
  // Each menu name of the Apple TV is one piece, read left to right, so its words do not change places.
  const html = await page.locator('[data-atv-off]').innerHTML();
  for (const name of ['AirPlay and HomeKit', 'Allow Access', 'Anyone on the Same Network']) assert.ok(html.includes(`\u2066${name}\u2069`), `"${name}" is not kept whole`);
  assert.equal(await den(page).getAttribute('data-atv-box'), 'cannot');
  // The box's name is kept apart from the Hebrew around it.
  assert.equal((await den(page).locator('bdi[dir="ltr"]').first().innerText()).trim(), 'Den Apple TV');
});

drive('"Check the connection" contacts the box only on the tap: the sentence that it may wake stands under it until it was used once, and the result is said', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  assert.equal((await page.locator('[data-atv-check-note]').innerText()).trim(), `${en.atv.check}: ${en.atv.checkNote}`);
  await aMoment();
  assert.equal(core.checks, 0, 'the connection was checked without a tap');
  await den(page).locator('[data-atv-check]').tap();
  assert.ok(await until(async () => (await den(page).innerText()).includes(en.atv.checkRunning)), 'the running check was not said');
  assert.ok(await until(async () => (await den(page).locator('[data-atv-check-good]').count()) === 1), 'the good result was not said');
  assert.equal(core.checks, 1);
  assert.equal(await page.locator('[data-atv-check-note]').count(), 0, 'the sentence stayed after the first use');
  // A box that then refuses: the red line, and no green "Paired" beside it.
  core.answer = 'refused';
  await den(page).locator('[data-atv-check]').tap();
  assert.ok(await until(async () => (await den(page).innerText()).includes(en.atv.checkRefused)), 'the refusal was not said');
  assert.ok(!(await den(page).innerText()).includes(en.atv.paired));
  assert.equal(await den(page).locator('[data-atv-check-good]').count(), 0);
  assert.equal(core.checks, 2);
});

drive('a dialog left open on "Paired" still says "Paired" after Core no longer keeps how the try ended (ten minutes, or a restart)', async (own) => {
  const { core, answers } = pretendCore();
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-pair]').tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  await page.waitForTimeout(450);
  await digit(page, 1).fill('7391');
  await page.locator('[data-atv-send]').tap();
  assert.ok(await until(async () => (await dialog(page).getAttribute('data-atv-dialog').catch(() => null)) === 'paired'));
  core.last = null;
  await page.waitForTimeout(3500);
  assert.equal(await dialog(page).getAttribute('data-atv-dialog'), 'paired');
  assert.match(await dialog(page).innerText(), /✓ Paired\./);
  assert.ok(!(await dialog(page).innerText()).includes(en.atv.err.restarted));
});

drive('"Pair again" on a box paired long ago, the try cut by a restart of Core: the dialog says "start again", never "Paired"', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  await den(page).locator('[data-atv-pair]').tap();
  await digit(page, 1).waitFor({ timeout: LONG });
  assert.equal(core.tries, 1);
  // Core restarts: the try is gone, and the box is still paired by its old record.
  core.pairing = null;
  assert.ok(await until(async () => (await dialog(page).innerText().catch(() => '')).includes(en.atv.err.restarted)), 'the restart was not said');
  await page.waitForTimeout(3000);
  assert.equal(await dialog(page).getAttribute('data-atv-dialog'), 'gone');
  assert.ok(!(await dialog(page).innerText()).includes('✓ Paired.'));
  assert.equal(core.tries, 1);
});

drive('"Ask the Apple TV" asks only on the tap, says what asking does until it was used once, shows that it runs, and then what the box said in plain words', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  assert.equal((await page.locator('[data-atv-ask-note]').innerText()).trim(), `${en.atv.ask}: ${en.atv.askNote}`);
  await aMoment();
  assert.equal(core.asks, 0, 'the box was asked without a tap');
  assert.equal(await den(page).locator('[data-atv-asked]').count(), 0);
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await until(async () => (await den(page).innerText()).includes(en.atv.askRunning)), 'the running asking was not said');
  // While it runs the action cannot be tapped again.
  assert.equal(await den(page).locator('[data-atv-ask]').isDisabled(), true);
  assert.ok(await until(async () => (await den(page).locator('[data-atv-asked]').count()) === 1), 'the result was not said');
  // In the past, with the time of the asking (hour and minute, since it was today).
  assert.match((await den(page).locator('[data-atv-asked]').innerText()).trim(), /^Asked at \d\d:\d\d: the box was awake · Plex is installed$/);
  assert.equal(core.asks, 1);
  assert.equal(await page.locator('[data-atv-ask-note]').count(), 0, 'the sentence stayed after the first use');
  // Asleep and without Plex, and a box that said neither.
  const saysNow = async (re) => until(async () => re.test((await den(page).locator('[data-atv-asked]').innerText().catch(() => '')).trim()));
  // A box the asking itself woke, without Plex.
  core.says = { power: 'asleep', woke: true, plex: 'no' };
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await saysNow(/^Asked at \d\d:\d\d: the box was asleep, and the asking woke it · Plex was not found$/));
  core.says = { power: 'asleep', plex: 'no' };
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await saysNow(/^Asked at \d\d:\d\d: the box was asleep · Plex was not found$/));
  // A box that said it is awake and nothing of its apps: Plex as it said three days ago, with that day.
  core.says = { power: 'awake', plex: 'yes', plexAt: Date.now() - 3 * 86400e3 };
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await saysNow(/^Asked at \d\d:\d\d: the box was awake · Plex is installed \(as it said on [A-Za-z0-9 .]+, \d\d:\d\d\)$/), await den(page).locator('[data-atv-asked]').innerText().catch(() => ''));
  // Said earlier today: "at" and the hour only.
  core.says = { power: 'awake', plex: 'yes', plexAt: Date.now() - 60_000 };
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await saysNow(/^Asked at \d\d:\d\d: the box was awake · Plex is installed \(as it said at \d\d:\d\d\)$/) || new Date().getHours() === 0, await den(page).locator('[data-atv-asked]').innerText().catch(() => ''));
  core.says = { power: 'unknown', plex: 'unknown' };
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await saysNow(/^Asked at \d\d:\d\d: the box did not say whether it was awake · the box did not say whether Plex is installed$/));
  assert.equal(core.asks, 6);
  // No pairing, no check and no forgetting came of it.
  assert.deepEqual([core.tries, core.checks, core.forgets], [0, 0, 0]);
});

drive('an asking that could not reach the box says so and what to do; Core refusing the tap because it is busy with that box is said too', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.askFails = 'box_no_answer';
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await until(async () => (await den(page).locator('[data-atv-ask-failed]').count()) === 1), 'the failure was not said');
  assert.equal((await den(page).locator('[data-atv-ask-failed]').innerText()).trim(), en.atv.askFail.box_no_answer);
  assert.equal(await den(page).locator('[data-atv-asked]').count(), 0);
  // A refusal during an asking sends the owner to the check (which believes a refusal only when said twice), not to pairing again.
  core.askFails = 'refused';
  core.asked = { at: Date.now() - 20 * 3600e3, power: 'awake', woke: false, plex: 'yes', plexAt: null };
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await until(async () => (await den(page).locator('[data-atv-ask-failed]').innerText().catch(() => '')).includes('Check the connection')), 'the refusal was not said');
  assert.ok(!(await den(page).locator('[data-atv-ask-failed]').innerText()).includes('Pair it again'));
  // The failure stands first, and what the box said 20 hours ago stands under it as older, with its time (and its
  // day when that was yesterday).
  const lines = await den(page).locator('[data-atv-ask-failed], [data-atv-asked]').evaluateAll((els) => els.map((e) => e.getAttribute('data-atv-asked') ?? 'failed'));
  assert.deepEqual(lines, ['failed', 'older']);
  assert.match((await den(page).locator('[data-atv-asked]').innerText()).trim(), /^The last answer, from (?:[A-Za-z0-9 .]+, )?\d\d:\d\d: the box was awake · Plex is installed$/);
  // What it said two days ago is no longer said at all: a past outcome is shown for a day (13.23).
  core.asked = { ...core.asked, at: Date.now() - 2 * 86400e3 };
  assert.ok(await until(async () => (await den(page).locator('[data-atv-asked]').count()) === 0), 'a two-day-old answer is still said');
  // A box that refused the questions (rather than was silent): said as that, with what to do.
  core.askFails = 'questions_refused';
  await den(page).locator('[data-atv-ask]').tap();
  assert.ok(await until(async () => (await den(page).locator('[data-atv-ask-failed]').innerText().catch(() => '')).trim() === en.atv.askFail.questions_refused), 'the refusal of the questions was not said');
  assert.match(en.atv.askFail.questions_refused, /refused the questions\. Send a report/);
  // Busy: the pretend Core is still asking when a second request comes from elsewhere.
  core.asking = true;
  const r = await page.evaluate(async (id) => (await fetch(`/api/appletvs/${id}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, DEN);
  assert.equal(r, 409);
  core.asking = false;
});

drive('in Hebrew what the box said is the Hebrew sentence, with "Apple TV" and "Plex" kept in place', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.asked = { at: Date.now(), power: 'asleep', woke: true, plex: 'yes', plexAt: null };
  const { page } = own(await open(answers, 'he'));
  assert.ok(await until(async () => (await den(page).locator('[data-atv-asked]').count()) === 1));
  const said = (await den(page).locator('[data-atv-asked]').innerText()).replace(/[\u2066-\u2069]/g, '').trim();
  const expected = he.atv.asked.replace('{{power}}', he.atv.askPower.woke).replace('{{plex}}', he.atv.askPlex.yes);
  assert.match(said, new RegExp(`^${expected.replace('{{time}}', '\\d\\d:\\d\\d').replace(/[.()]/g, '\\$&')}$`));
  assert.equal((await page.locator('[data-atv-ask-note]').innerText()).replace(/[\u2066-\u2069]/g, '').trim(), `${he.atv.ask}: ${he.atv.askNote}`);
});

// --- slice 2: the orders ---------------------------------------------------------------------------------------------------
const orderButton = (page, what) => den(page).locator(`[data-atv-order="${what}"]`);
const actLine = (page) => den(page).locator('[data-atv-act]');

drive('Wake, Put to sleep and Open Plex are sent only on the owner\'s tap, one at a time, and the row says what came of each, in the past with its time', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.asked = { at: Date.now() - 3600e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null };
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  // Nothing is sent by opening the card, and with no fresh power state both Wake and Put to sleep are offered.
  await aMoment();
  assert.deepEqual(core.orders, []);
  assert.equal(await orderButton(page, 'wake').count(), 1);
  assert.equal(await orderButton(page, 'sleep').count(), 1);
  assert.equal((await page.locator('[data-atv-wake-note]').innerText()).trim(), en.atv.wakeNote);
  await orderButton(page, 'wake').tap();
  assert.ok(await until(async () => (await den(page).innerText()).includes(en.atv.running.wake)), 'the running order was not said');
  // While it runs nothing else can be told to the box.
  for (const what of ['wake', 'sleep', 'plex']) assert.equal(await orderButton(page, what).isDisabled(), true, what);
  assert.equal(await den(page).locator('[data-atv-ask]').isDisabled(), true);
  assert.ok(await until(async () => (await actLine(page).getAttribute('data-atv-act').catch(() => null)) === 'done'), 'the result was not said');
  assert.match((await actLine(page).innerText()).trim(), /^At \d\d:\d\d it was asked to wake up: the Apple TV said it was awake$/);
  // Awake a moment ago: only Put to sleep is offered.
  assert.ok(await until(async () => (await orderButton(page, 'wake').count()) === 0 && (await orderButton(page, 'sleep').count()) === 1));
  await orderButton(page, 'sleep').tap();
  assert.ok(await until(async () => /it was asked to go to sleep: the Apple TV said it was asleep$/.test((await actLine(page).innerText().catch(() => '')).trim())));
  assert.ok(await until(async () => (await orderButton(page, 'sleep').count()) === 0 && (await orderButton(page, 'wake').count()) === 1));
  await orderButton(page, 'plex').tap();
  assert.ok(await until(async () => /^At \d\d:\d\d it was asked to open Plex\.$/.test((await actLine(page).innerText().catch(() => '')).trim())));
  // Plex opened: the box is on, so only Put to sleep is offered (never Wake right after Open Plex).
  assert.ok(await until(async () => (await orderButton(page, 'wake').count()) === 0 && (await orderButton(page, 'sleep').count()) === 1));
  assert.deepEqual(core.orders, ['wake', 'sleep', 'plex']);
  // No pairing, no check, no asking and no forgetting came of it.
  assert.deepEqual([core.tries, core.checks, core.asks, core.forgets], [0, 0, 0, 0]);
});

drive('Open Plex asks to ask first when Plex\'s id is not known here, says when Plex was not found, and sends nothing', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.plexKept = false;
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  assert.equal((await orderButton(page, 'plex').innerText()).trim(), en.atv.openPlexAskFirst);
  assert.equal(await orderButton(page, 'plex').isDisabled(), true);
  core.asked = { at: Date.now(), power: 'awake', woke: false, plex: 'no', plexAt: null };
  assert.ok(await until(async () => (await orderButton(page, 'plex').innerText()).trim() === en.atv.openPlexNotFound));
  await aMoment();
  assert.deepEqual(core.orders, []);
});

drive('an order that went wrong is said in plain words: refused, unanswered, cut by a restart; a box that still sleeps is said as that', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.asked = { at: Date.now() - 3600e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null };
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  for (const code of ['order_refused', 'order_unanswered']) {
    core.orderFails = code;
    await orderButton(page, 'wake').tap();
    assert.ok(await until(async () => (await actLine(page).getAttribute('data-atv-act').catch(() => null)) === code), code);
    // A failure carries its time like every other line.
    assert.match((await actLine(page).innerText()).trim(), new RegExp(`^At \\d\\d:\\d\\d: ${en.atv.actFail[code].replace(/[.()]/g, '\\$&')}$`));
  }
  core.orderFails = undefined;
  // After a switch the box did not take the second request to open Plex: said as that, not as a failure.
  core.act = { at: Date.now(), what: 'plex', code: 'plex_after_switch', after: 'awake', profile: 'switched' };
  const afterSwitch = new RegExp(`^${en.atv.actPlexAfterSwitch.replace('{{when}}', 'At \\d\\d:\\d\\d').replace(/[.()]/g, '\\$&')}$`);
  assert.ok(await until(async () => afterSwitch.test((await actLine(page).innerText().catch(() => '')).trim())));
  assert.match(await actLine(page).getAttribute('class'), /text-muted/);
  // A box that was woken first in the same tap says so after what came of it.
  core.act = { at: Date.now(), what: 'plex', code: 'done', after: 'awake', profile: 'switched', wokeFirst: true };
  assert.ok(await until(async () => (await actLine(page).innerText().catch(() => '')).trim().endsWith(`${en.atv.actPlexSwitched.split('{{when}} ')[1]} ${en.atv.actWokeFirst}`)));
  core.act = null;
  core.stays = 'asleep';
  await orderButton(page, 'wake').tap();
  assert.ok(await until(async () => /it was asked to wake up: the Apple TV said it was still asleep$/.test((await actLine(page).innerText().catch(() => '')).trim())));
  // An order a restart of Core cut off.
  core.act = { at: Date.now(), what: 'sleep', code: 'cut', after: null };
  assert.ok(await until(async () => (await actLine(page).innerText().catch(() => '')).trim().endsWith(`: ${en.atv.actFail.cut}`)));
  assert.equal(core.orders.length, 3);
});

drive('in Hebrew the orders, the note on waking and what came of an order are the Hebrew sentences, with "Apple TV" and "Plex" kept in place', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.asked = { at: Date.now() - 3600e3, power: 'asleep', woke: false, plex: 'yes', plexAt: null };
  core.act = { at: Date.now(), what: 'wake', code: 'done', after: 'awake' };
  const { page } = own(await open(answers, 'he'));
  assert.ok(await until(async () => (await actLine(page).count()) === 1));
  const plain = async (loc) => (await loc.innerText()).replace(/[\u2066-\u2069]/g, '').trim();
  const expected = he.atv.actWake.replace('{{when}}', he.atv.actAt).replace('{{after}}', he.atv.after.wake.awake);
  assert.match(await plain(actLine(page)), new RegExp(`^${expected.replace('{{time}}', '\\d\\d:\\d\\d')}$`));
  assert.equal(await plain(page.locator('[data-atv-wake-note]')), he.atv.wakeNote);
  assert.equal(await plain(orderButton(page, 'plex')), he.atv.openPlex);
});

// --- slice 3: the profile for Plex -------------------------------------------------------------------------------------------
const PROFILES = [{ key: 'a1b2c3d4e5f6', name: 'Den Profile' }, { key: 'b2c3d4e5f6a1', name: 'Kids Profile' }];
const picker = (page) => den(page).locator('[data-atv-profile] select');

drive('the profile for Plex is chosen from the box\'s own profiles by name, saved at once, and "None" undoes it; nothing is sent to the box', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.accounts = PROFILES;
  const { page } = own(await open(answers));
  await picker(page).waitFor({ timeout: LONG });
  assert.deepEqual(await picker(page).locator('option').allInnerTexts(), [en.atv.profileNone, 'Den Profile', 'Kids Profile']);
  assert.equal(await picker(page).inputValue(), '');
  await picker(page).selectOption('b2c3d4e5f6a1');
  assert.ok(await until(() => core.profiles.length === 1));
  assert.deepEqual(core.profiles, ['b2c3d4e5f6a1']);
  assert.ok(await until(async () => (await picker(page).inputValue()) === 'b2c3d4e5f6a1'));
  await picker(page).selectOption('');
  assert.ok(await until(() => core.profiles.length === 2));
  assert.deepEqual(core.profiles, ['b2c3d4e5f6a1', null]);
  assert.deepEqual([core.orders, core.asks, core.checks], [[], 0, 0]);
});

drive('with the profiles not known yet the card says to ask the Apple TV first, and an Open Plex that switched or could not switch says so', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).locator('[data-atv-profile="unknown"]').count()) === 1));
  assert.equal((await den(page).locator('[data-atv-profile="unknown"]').innerText()).trim(), en.atv.profileAskFirst);
  for (const [profile, key] of [['switched', 'actPlexSwitched'], ['refused', 'actPlexNoSwitch'], ['no_answer', 'actPlexNoSwitch'], ['not_listed', 'actPlexGone'], ['none', 'actPlex']]) {
    core.act = { at: Date.now(), what: 'plex', code: 'done', after: 'awake', profile };
    const want = new RegExp(`^${en.atv[key].replace('{{when}}', 'At \\d\\d:\\d\\d').replace(/[.()]/g, '\\$&')}$`);
    assert.ok(await until(async () => want.test((await den(page).locator('[data-atv-act]').innerText().catch(() => '')).trim())), profile);
  }
});

drive('a chosen profile the box no longer lists is said under the picker until the owner chooses again', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.accounts = PROFILES;
  core.profileLost = Date.now() - 60e3;
  const { page } = own(await open(answers));
  const lost = den(page).locator('[data-atv-profile-lost]');
  assert.ok(await until(async () => (await lost.count()) === 1));
  assert.equal((await lost.innerText()).trim(), en.atv.profileLost);
  await picker(page).selectOption('a1b2c3d4e5f6');
  assert.ok(await until(() => core.profiles.length === 1));
  assert.ok(await until(async () => (await lost.count()) === 0));
});

// --- the remote (slice 3, pass 2) ------------------------------------------------------------------------------------------
const REMOTE_KEYS = ['up', 'left', 'select', 'right', 'down', 'menu', 'home', 'play_pause'];

drive('the Remote button opens a remote on the card: every key is one tap sent once by its name, every key is at least 44 px, and closing it lets the box go', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  const button = den(page).locator('[data-atv-remote-open]');
  await button.waitFor({ timeout: LONG });
  assert.equal(await den(page).locator('[data-atv-key]').count(), 0, 'the remote was shown before the tap');
  await button.tap();
  assert.ok(await until(() => core.remote.opens === 1), 'the remote did not ask Core to connect');
  for (const k of REMOTE_KEYS) {
    const key = den(page).locator(`[data-atv-key="${k}"]`);
    const box = await key.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, `${k} is ${box?.width}x${box?.height}`);
    await key.tap();
  }
  assert.ok(await until(() => core.remote.keys.length === REMOTE_KEYS.length));
  await aMoment();
  assert.deepEqual(core.remote.keys, REMOTE_KEYS, 'a key was sent twice, or not in the order tapped');
  await button.tap();
  assert.ok(await until(() => core.remote.closes === 1), 'closing the remote did not let the box go');
  assert.equal(await den(page).locator('[data-atv-key]').count(), 0);
  assert.deepEqual([core.orders, core.asks, core.checks], [[], 0, 0]);
});

drive('a key refused because the Apple TV is busy, or not reached, is said in plain words on the remote', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-remote-open]').tap();
  const msg = den(page).locator('[data-atv-remote-msg]');
  for (const fail of ['busy', 'no_connection', 'no_answer']) {
    core.remote.fail = fail;
    await den(page).locator('[data-atv-key="up"]').tap();
    assert.ok(await until(async () => (await msg.innerText().catch(() => '')).trim() === en.atv.remote.fail[fail]), fail);
  }
  // The next key that goes through clears the sentence.
  core.remote.fail = null;
  await den(page).locator('[data-atv-key="down"]').tap();
  assert.ok(await until(async () => (await msg.count()) === 0));
});

drive('quick taps are sent one at a time, each after the answer to the one before, in the order tapped', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.remote.slowMs = 300;
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-remote-open]').tap();
  for (const k of ['right', 'right', 'down', 'select']) await den(page).locator(`[data-atv-key="${k}"]`).tap();
  assert.ok(await until(() => core.remote.keys.length === 4));
  assert.deepEqual(core.remote.keys, ['right', 'right', 'down', 'select']);
  assert.equal(core.remote.most, 1, 'two key requests were under way at once');
});

// --- the power of each box (P1 to P5) ---------------------------------------------------------------------------------------
drive('a power known under five minutes ago offers only the button that changes it; older, or not known, both; the card asks Core for one power read', async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.power = { at: Date.now() - 4 * 60_000, state: 'awake', source: 'read' };
  const { page } = own(await open(answers));
  assert.ok(await until(async () => (await den(page).getAttribute('data-atv-box')) === 'paired'));
  assert.ok(await until(async () => (await orderButton(page, 'wake').count()) === 0 && (await orderButton(page, 'sleep').count()) === 1), 'awake 4 min ago');
  core.power = { at: Date.now() - 6 * 60_000, state: 'awake', source: 'read' };
  assert.ok(await until(async () => (await orderButton(page, 'wake').count()) === 1 && (await orderButton(page, 'sleep').count()) === 1), 'awake 6 min ago');
  core.power = { at: Date.now(), state: 'unknown', source: 'order' };
  assert.ok(await until(async () => (await orderButton(page, 'wake').count()) === 1 && (await orderButton(page, 'sleep').count()) === 1), 'not known');
  core.power = { at: Date.now(), state: 'asleep', source: 'plex' };
  assert.ok(await until(async () => (await orderButton(page, 'wake').count()) === 1 && (await orderButton(page, 'sleep').count()) === 0), 'asleep now');
  // Shown once, read asked once, however often the card asks for the list.
  await aMoment();
  assert.equal(core.powerReads, 1);
  assert.deepEqual(core.orders, []);
});

drive("the card's remote keeps its keys still while a tap is sent and after it", async (own) => {
  const { core, answers } = pretendCore();
  core.paired = true;
  core.remote.slowMs = 900;
  const { page } = own(await open(answers));
  await den(page).locator('[data-atv-remote-open]').tap();
  const up = den(page).locator('[data-atv-key="up"]');
  await up.waitFor({ timeout: LONG });
  await aMoment();
  const before = (await up.boundingBox()).y;
  await up.tap();
  assert.ok(await until(async () => (await den(page).innerText()).includes(en.atv.remote.sending)));
  assert.equal((await up.boundingBox()).y, before, 'the keys moved while the tap was sent');
  assert.ok(await until(async () => !(await den(page).innerText()).includes(en.atv.remote.sending)));
  assert.equal((await up.boundingBox()).y, before, 'the keys moved after the tap');
});
