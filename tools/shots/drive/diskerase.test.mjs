// Drives the built page (core/public) through "Erase and make ready for the library" in the Library disks card of
// Settings (web/src/components/DiskEraseSheet.tsx, LibraryDisksPanel.tsx), with every /api answer mocked by the shots
// harness, in Playwright. What the sheet sends is what Core erases by (core/src/system/diskerase.ts `start`), so the
// wiring is checked here: the look before the question, the red button dead until the disk's present name is typed
// exactly, one answer with the token and nothing that names a disk, what is said during and after, and the one Add
// with the mount and the id. docs/STATE-MACHINES.md 13.8 and 13.22.
// English at 412 x 915. Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply, drop } from '../mocks.mjs';
import { baseFixtures, disks } from '../fixtures/base.mjs';
import { fakeCore, job, jobDone, oldRow, refusal, row, shown, shownAsked, LOOK, NEW_ID, OLD_ID, SSD_ID, TOKEN } from '../fixtures/diskerase.mjs';
import { onPage } from './moves.mjs';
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
const aMoment = () => new Promise((r) => setTimeout(r, 700));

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

const NOW = Date.now();

/** A tab of its own on Settings, English, a phone, over the calm install and a made-up Core for the erase; every POST is kept. */
async function open(own, core, more = {}) {
  const ctx = { lang: 'en', width: 412, now: NOW };
  const sent = [];
  const answers = { ...core.answers, ...more };
  const keep = (key, fn) => [key, (req, c) => (sent.push({ key: key.replace('POST /api/library-disks/', ''), body: req.body }), fn(req, c))];
  mocks = createMocks(layer(baseFixtures(ctx), Object.fromEntries(Object.entries(answers).map(([k, v]) => (k.startsWith('POST ') ? keep(k, typeof v === 'function' ? v : () => v) : [k, v])))), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = own(await context.newPage());
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  await onPage(page, 'settings');
  return { page, sent, of: (key) => sent.filter((s) => s.key === key) };
}

// Hebrew and English marks that set a name apart are not part of the words.
const clean = (s) => s.replace(/[⁦-⁩]/g, '');
const main = (page) => page.locator('main');
const sheet = (page) => page.getByRole('dialog');
const rowButton = (page) => main(page).getByRole('button', { name: en.disks.erase.button, exact: true });
const red = (page) => sheet(page).getByRole('button', { name: /^Erase /, exact: false });
const typed = (page) => sheet(page).locator('[data-erase-typed]');
const said = async (where, words) => assert.ok(await until(async () => clean(await where.innerText()).includes(words)), `not said: ${words}\n--- on the screen:\n${clean(await where.innerText())}`);
const openSheet = async (page) => {
  await rowButton(page).first().click();
  await sheet(page).waitFor();
};
const ready = async (page) => {
  await openSheet(page);
  await red(page).waitFor();
};

drive('the row\'s button asks Core first (a look, with the id of its own row), and only then shows the question; nothing in it is filled in for the owner', async (own) => {
  const core = fakeCore(NOW, { candidates: [row({ name: 'Other Disk', mount: '/Volumes/Other Disk', erase: { key: 'EEEEEEEE-5555-4555-8555-EEEEEEEEEEEE' } }), row()] });
  const { page, sent } = await open(own, core);
  await rowButton(page).nth(1).waitFor();
  assert.equal(await rowButton(page).count(), 2);
  await rowButton(page).nth(1).click();
  await red(page).waitFor();
  assert.deepEqual(sent, [{ key: 'erase/look', body: { key: SSD_ID } }]);
  await said(sheet(page), 'Erase "Spare SSD"?');
  await said(sheet(page), en.disks.erase.forGood);
  await said(sheet(page), en.disks.erase.formatSsd);
  await said(sheet(page), en.disks.erase.almostEmpty);
  // The name to type is never typed for him; the new name is the one Core proposes.
  assert.equal(await typed(page).inputValue(), '');
  assert.equal(await sheet(page).locator('input').first().inputValue(), 'Library 2');
  assert.equal(await red(page).isDisabled(), true);
  assert.equal(clean(await red(page).innerText()), 'Erase "Spare SSD"');
  // The safe button holds the focus.
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), en.disks.erase.no);
  // "Keep it" closes, and nothing more was sent.
  await sheet(page).getByRole('button', { name: en.disks.erase.no, exact: true }).click();
  await sheet(page).waitFor({ state: 'detached' });
  assert.equal(sent.length, 1);
});

drive('while Core reads the disk the sheet says so and how long it can take; the page behind does not scroll', async (own) => {
  const core = fakeCore(NOW, { look: { state: 'reading' } });
  const { page } = await open(own, core);
  await openSheet(page);
  await said(sheet(page), en.disks.erase.reading);
  assert.equal(await red(page).count(), 0);
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowY), 'hidden');
});

drive('the third "ask again in a few minutes" in a row also says that waiting will not mend it', async (own) => {
  const { page } = await open(own, fakeCore(NOW, { look: { state: 'refused', code: 'erase_mac_silent', repeated: true } }));
  await openSheet(page);
  await said(sheet(page), en.disks.err.erase_mac_silent);
  await said(sheet(page), en.disks.erase.wontMend);
});

drive('the red button stays dead until the disk\'s present name is typed exactly; then one answer goes out, with the token, the typed name and the new name, and nothing that names a disk', async (own) => {
  const core = fakeCore(NOW);
  const { page, sent, of } = await open(own, core);
  await ready(page);
  for (const miss of ['spare ssd', 'Spare SSDs', 'Spare SS', 'Spare  SSD', 'Library 2']) {
    await typed(page).fill(miss);
    assert.equal(await red(page).isDisabled(), true, miss);
  }
  await typed(page).fill('Spare SSD');
  assert.equal(await red(page).isDisabled(), false);
  // A new name Core would refuse for its letters: said under the field, and the button is dead again.
  await sheet(page).locator('input').first().fill('ספרייה');
  await said(sheet(page), en.disks.err.erase_name_bad);
  assert.equal(await red(page).isDisabled(), true);
  await sheet(page).locator('input').first().fill('Films 2');
  assert.equal(await red(page).isDisabled(), false);
  // A double tap: one answer.
  await red(page).dblclick();
  await said(sheet(page), 'Checking "Spare SSD" once more before it is erased');
  await aMoment();
  assert.deepEqual(of('erase'), [{ key: 'erase', body: { token: TOKEN, typed: 'Spare SSD', name: 'Films 2' } }]);
  assert.deepEqual(sent.map((s) => s.key), ['erase/look', 'erase']);
  assert.equal(await red(page).count(), 0);
});

drive('a disk the Mac does not call an SSD: the owner says which kind it is before the button comes alive, and his answer is sent', async (own) => {
  const core = fakeCore(NOW, { candidates: [row({ name: 'Old Disk', mount: '/Volumes/Old Disk', fsType: 'exfat', sizeBytes: 24e12 })], show: shownAsked() });
  const { page, of } = await open(own, core);
  await ready(page);
  await said(sheet(page), en.disks.erase.kindAsk);
  await said(sheet(page), '24.00 TB · disk · exfat');
  await typed(page).fill('Old Disk');
  assert.equal(await red(page).isDisabled(), true, 'the kind is not answered yet');
  const kinds = sheet(page).getByRole('radio');
  // The likelier answer first.
  assert.deepEqual(await kinds.allInnerTexts(), [en.disks.erase.kindAskHdd, en.disks.erase.kindAskSsd]);
  await kinds.nth(0).click();
  await said(sheet(page), en.disks.erase.formatHdd);
  await said(sheet(page), '24.00 TB · hard disk · exfat');
  assert.equal(await red(page).isDisabled(), false);
  await red(page).click();
  assert.ok(await until(() => of('erase').length === 1));
  assert.deepEqual(of('erase')[0].body, { token: TOKEN, typed: 'Old Disk', name: 'Library 2', kind: 'hdd' });
});

drive('an APFS disk the owner calls a hard disk is told at once that the app does not change its format, and the button stays dead', async (own) => {
  const show = shownAsked({ fsType: 'apfs', kindLikely: 'ssd', formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { why: 'erase_shape_apfs' } } });
  const { page, sent } = await open(own, fakeCore(NOW, { show }));
  await ready(page);
  await typed(page).fill('Old Disk');
  await sheet(page).getByRole('radio', { name: en.disks.erase.kindAskHdd, exact: true }).click();
  await said(sheet(page), en.disks.err.erase_shape_apfs);
  assert.equal(await red(page).isDisabled(), true);
  await sheet(page).getByRole('radio', { name: en.disks.erase.kindAskSsd, exact: true }).click();
  assert.equal(await red(page).isDisabled(), false);
  assert.deepEqual(sent.map((s) => s.key), ['erase/look']);
});

drive('a disk that holds a copy of a library is erased only with its box ticked, and the tick is sent', async (own) => {
  const show = shown({ name: 'Library Disk old', mount: '/Volumes/Library Disk old', size: 24e12, fsType: 'exfat', kind: null, kindLikely: 'hdd', formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { format: 'Journaled HFS+', reason: 'hdd' } }, used: 9.1e12, almostEmpty: false, holdsCopy: true, libHolds: 9.3e12, moveEnded: new Date(NOW - 5 * 86400e3).toISOString() });
  const { page, of } = await open(own, fakeCore(NOW, { candidates: [oldRow()], show }));
  await ready(page);
  await said(sheet(page), en.disks.erase.holdsCopy);
  await said(sheet(page), 'Your library\'s disks hold 9.30 TB now.');
  await typed(page).fill('Library Disk old');
  await sheet(page).getByRole('radio').first().click();
  assert.equal(await red(page).isDisabled(), true, 'the box is not ticked');
  await sheet(page).getByRole('checkbox').check();
  await red(page).click();
  assert.ok(await until(() => of('erase').length === 1));
  assert.deepEqual(of('erase')[0].body, { token: TOKEN, typed: 'Library Disk old', name: 'Library 2', kind: 'hdd', knowsCopy: true });
});

drive('a disk with no name: its size in the question, and the word to type', async (own) => {
  const { page, of } = await open(own, fakeCore(NOW, { show: shown({ name: null }) }));
  await ready(page);
  await said(sheet(page), 'Erase this disk (4.00 TB)?');
  await said(sheet(page), en.disks.erase.typeWord);
  await typed(page).fill('eras');
  assert.equal(await red(page).isDisabled(), true);
  await typed(page).fill('מחק');
  assert.equal(await red(page).isDisabled(), false);
  await red(page).click();
  assert.ok(await until(() => of('erase').length === 1));
  assert.equal(of('erase')[0].body.typed, 'מחק');
});

drive('during the erase the sheet and the card say the same; the sheet can be closed and opened again, and nothing more is asked or sent', async (own) => {
  const core = fakeCore(NOW);
  const { page, sent } = await open(own, core);
  await ready(page);
  await typed(page).fill('Spare SSD');
  await red(page).click();
  const checking = 'Checking "Spare SSD" once more before it is erased… This takes up to 4 minutes. You can close this page.';
  await said(sheet(page), checking);
  // Closed: the card behind says the same.
  await sheet(page).getByRole('button', { name: en.disks.erase.close, exact: true }).click();
  await sheet(page).waitFor({ state: 'detached' });
  await said(main(page), checking);
  // The Mac erases: the card follows Core's record by itself.
  core.st.job = job('erasing', NOW);
  const erasing = 'The Mac is erasing "Spare SSD" and naming it "Library 2". I wait for the Mac up to 10 minutes. You can close this page. Do not unplug the disk.';
  await said(main(page), erasing);
  // Opened again from a row: the running erase, no new question.
  await openSheet(page);
  await said(sheet(page), erasing);
  assert.equal(await red(page).count(), 0);
  core.st.job = job('looking', NOW, { sentence: 'looking' });
  await said(sheet(page), 'Checking that the disk came up under its new name. I look again every minute, until');
  core.st.job = job('looking', NOW, { sentence: 'lookingUnseen', toolSeen: false, startMeanwhile: true });
  await said(sheet(page), 'I did not see the Mac finish erasing "Spare SSD", so I keep looking, until');
  await said(sheet(page), en.disks.erase.startMeanwhile);
  await aMoment();
  assert.deepEqual(sent.map((s) => s.key), ['erase/look', 'erase'], 'a second look or a second erase was sent');
});

drive('a second device (or a second tap) while a disk is being erased is shown that erase, and asks nothing', async (own) => {
  const core = fakeCore(NOW, { job: job('erasing', NOW) });
  const { page, sent } = await open(own, core);
  await said(main(page), 'The Mac is erasing "Spare SSD" and naming it "Library 2".');
  await openSheet(page);
  await said(sheet(page), 'The Mac is erasing "Spare SSD" and naming it "Library 2".');
  await aMoment();
  assert.equal(await red(page).count(), 0);
  assert.deepEqual(sent, []);
});

drive('after success the one button adds the disk with its place AND the id of the very volume that was made', async (own) => {
  const core = fakeCore(NOW, { job: jobDone(NOW), candidates: [] });
  const { page, sent } = await open(own, core);
  await said(main(page), 'The disk is erased. Its name is now "Library 2" (APFS). It is ready for the library.');
  const add = main(page).getByRole('button', { name: /^Add .*Library 2.* to the library$/ });
  await add.dblclick();
  await said(main(page), '"Library 2" was added to the library.');
  assert.deepEqual(sent, [{ key: 'add', body: { mount: '/Volumes/Library 2', uuid: NEW_ID } }]);
  assert.ok(await until(async () => (await add.count()) === 0), 'the card stayed after the disk was added');
});

drive('an Add that Core refuses after an erase says why, and the card keeps its button', async (own) => {
  const core = fakeCore(NOW, { job: jobDone(NOW), candidates: [], add: () => reply(400, { error: 'not_that_disk' }) });
  const { page } = await open(own, core);
  await main(page).getByRole('button', { name: /^Add .*Library 2.* to the library$/ }).click();
  await said(main(page), en.disks.err.not_that_disk);
  assert.equal(await main(page).getByRole('button', { name: /^Add .*Library 2.* to the library$/ }).count(), 1);
});

drive('"Not now" closes the card of a finished erase by its id', async (own) => {
  const core = fakeCore(NOW, { job: jobDone(NOW), candidates: [] });
  const { page, sent } = await open(own, core);
  await main(page).getByRole('button', { name: en.disks.erase.notNow, exact: true }).click();
  assert.ok(await until(() => sent.length === 1));
  assert.deepEqual(sent, [{ key: 'erase/close', body: { id: 'a1b2c3d4e5f6' } }]);
  assert.ok(await until(async () => !clean(await main(page).innerText()).includes('The disk is erased.')));
});

drive('an erased disk that cannot be added now has no Add button, and says when it can', async (own) => {
  const core = fakeCore(NOW, { job: jobDone(NOW, { mode: 'stopped', sentence: 'doneStopped', add: null, addWhy: 'stop_everything_on' }), candidates: [] });
  const { page } = await open(own, core);
  await said(main(page), 'Add it to the library after you start everything again.');
  assert.equal(await main(page).getByRole('button', { name: /^Add .*Library 2/ }).count(), 0);
  // Mounted at another place than its name promises: where, and what to do.
  core.st.job = jobDone(NOW, { sentence: 'doneOtherMount', add: null, addWhy: 'other_mount', result: { uuid: NEW_ID, mount: '/Volumes/Library 2 1', name: 'Library 2', fsType: 'apfs', partKept: 'yes' } });
  await said(main(page), 'but the Mac opened it at "/Volumes/Library 2 1" because something else holds its place.');
  assert.equal(await main(page).getByRole('button', { name: /^Add .*Library 2/ }).count(), 0);
});

for (const [name, record, words, details] of [
  ['the Mac would not erase it: in use', (now) => job('failed', now, { sentence: 'failedInUse', said: 'Error: -69888: Couldn\'t unmount disk' }), 'The Mac did not erase "Spare SSD": something on the Mac is using it. Nothing on it was changed. Close any Finder window or app that shows it, then ask again.', 'Error: -69888: Couldn\'t unmount disk'],
  ['the end is not known', (now) => job('unknown', now, { sentence: 'unknown' }), 'I do not know whether "Spare SSD" was erased: the Mac gave no clear answer. Do not use the disk and do not put files on it.', null],
  ['the check refused', (now) => job('refused', now, { code: 'erase_disk_changed' }), en.disks.err.erase_disk_changed, null],
  ['Core restarted before the erase began', (now) => job('refused', now, { code: 'erase_interrupted' }), en.disks.err.erase_interrupted, null],
]) {
  drive(`an erase that did not end well (${name}) says what happened and what to do next, and "OK" closes its card`, async (own) => {
    const core = fakeCore(NOW, { job: record(NOW) });
    const { page, sent } = await open(own, core);
    await said(main(page), words);
    if (details) {
      await main(page).getByText(en.failure.details, { exact: true }).last().click();
      await said(main(page), details);
    }
    assert.equal(await main(page).getByRole('button', { name: /^Add .*to the library$/ }).count(), 0);
    await main(page).getByRole('button', { name: en.disks.erase.close, exact: true }).click();
    assert.ok(await until(() => sent.length === 1));
    assert.deepEqual(sent, [{ key: 'erase/close', body: { id: 'a1b2c3d4e5f6' } }]);
  });
}

drive('an answer Core refuses is said in words, the button to erase is gone, and it comes back only after Core was asked again', async (own) => {
  let n = 0;
  const core = fakeCore(NOW, { erase: () => (n++, refusal('erase_name_library', { name: 'Library Disk' })) });
  const { page, sent, of } = await open(own, core);
  await ready(page);
  await typed(page).fill('Spare SSD');
  await sheet(page).locator('input').first().fill('Library Disk');
  await red(page).click();
  await said(sheet(page), '"Library Disk" is the name of one of your library\'s disks, or too close to it. Choose another name.');
  assert.equal(await red(page).count(), 0);
  assert.equal(await typed(page).count(), 0);
  await sheet(page).getByRole('button', { name: en.disks.erase.close, exact: true }).click();
  await sheet(page).waitFor({ state: 'detached' });
  assert.equal(n, 1);
  // Again from the row: a new look, and a sheet with nothing typed.
  await ready(page);
  assert.equal(of('erase/look').length, 2);
  assert.equal(await typed(page).inputValue(), '');
  assert.deepEqual(sent.map((s) => s.key), ['erase/look', 'erase', 'erase/look']);
});

drive('an answer that got no reply is not sent again: the sheet reads Core\'s record and shows the erase that began', async (own) => {
  const core = fakeCore(NOW, { erase: (_req, _ctx, st) => ((st.job = job('checking', NOW)), drop()) });
  const { page, of } = await open(own, core);
  await ready(page);
  await typed(page).fill('Spare SSD');
  await red(page).click();
  await said(sheet(page), 'Checking "Spare SSD" once more before it is erased');
  await aMoment();
  assert.ok(of('erase').length >= 1);
  assert.equal(await red(page).count(), 0);
});

drive('an answer that got no reply and began nothing says that it is not known, and offers no button to erase', async (own) => {
  const core = fakeCore(NOW, { erase: () => drop() });
  const { page } = await open(own, core);
  await ready(page);
  await typed(page).fill('Spare SSD');
  await red(page).click();
  await said(sheet(page), en.disks.err.not_answered);
  assert.equal(await red(page).count(), 0);
});

drive('a lost answer that began nothing, while the card of an EARLIER erase still stands: the sheet does not show that earlier erase as the answer', async (own) => {
  // The spare disk was erased an hour ago and its card ("The disk is erased… Add") was never closed. Now another disk.
  const other = row({ name: 'Other Disk', mount: '/Volumes/Other Disk', erase: { key: 'EEEEEEEE-5555-4555-8555-EEEEEEEEEEEE' } });
  const core = fakeCore(NOW, { job: jobDone(NOW), candidates: [other], show: shown({ name: 'Other Disk', mount: '/Volumes/Other Disk', proposedName: 'Library 3' }), erase: () => drop() });
  const { page } = await open(own, core);
  await ready(page);
  await typed(page).fill('Other Disk');
  await red(page).click();
  await said(sheet(page), en.disks.err.not_answered);
  await aMoment();
  const words = clean(await sheet(page).innerText());
  assert.ok(!words.includes('The disk is erased'), `the earlier erase's card answered the tap:\n${words}`);
  assert.equal(await sheet(page).getByRole('button', { name: /^Add .*to the library$/ }).count(), 0);
  assert.equal(await red(page).count(), 0);
});

drive('a lost answer while another device\'s erase ended meanwhile: an ended record is not this tap\'s erase either', async (own) => {
  const core = fakeCore(NOW, { erase: (_req, _ctx, st) => ((st.job = { ...job('refused', NOW, { code: 'erase_disk_changed' }), id: 'ffffffffffff' }), drop()) });
  const { page } = await open(own, core);
  await ready(page);
  await typed(page).fill('Spare SSD');
  await red(page).click();
  await said(sheet(page), en.disks.err.not_answered);
  assert.ok(!clean(await sheet(page).innerText()).includes(en.disks.err.erase_disk_changed));
});

drive('a lost answer while an erase that ANOTHER device began a moment before is running: that erase is not shown as this tap\'s answer', async (own) => {
  const core = fakeCore(NOW, { erase: () => drop() });
  const { page } = await open(own, core);
  await ready(page);
  await typed(page).fill('Spare SSD');
  // Since this sheet was opened another device began an erase of another disk: a running record stands before the tap.
  // Core refuses this tap for it, and the refusal is lost on the way.
  core.st.job = { ...job('erasing', NOW, { disk: { name: 'Other Disk', size: 4e12 }, newName: 'Library 3' }), id: 'ffffffffffff' };
  await red(page).click();
  await said(sheet(page), en.disks.err.not_answered);
  await aMoment();
  const words = clean(await sheet(page).innerText());
  assert.ok(!words.includes('The Mac is erasing'), `the other device's erase answered the tap:\n${words}`);
  assert.equal(await red(page).count(), 0);
});

drive('Core took the answer and the read of its record got none: the sheet says so and that the card below will show the erase — it does not close without a word', async (own) => {
  const core = fakeCore(NOW);
  const read = core.answers['/api/library-disks/erase'];
  // From the moment the erase began, the record's reads are cut.
  const { page, of } = await open(own, core, { '/api/library-disks/erase': (req) => (core.st.job ? drop() : read(req)) });
  await ready(page);
  await typed(page).fill('Spare SSD');
  await red(page).click();
  await said(sheet(page), en.disks.err.not_answered);
  await said(sheet(page), en.disks.erase.seeCard);
  assert.equal(of('erase').length, 1);
  assert.equal(await red(page).count(), 0);
});

drive('a disk whose name is only a space is a disk with no name: the red button is dead with nothing typed, and the word is asked for', async (own) => {
  const core = fakeCore(NOW, { candidates: [row({ name: ' ' })], show: shown({ name: ' ' }) });
  const { page, of } = await open(own, core);
  await openSheet(page);
  await typed(page).waitFor();
  const btn = sheet(page).locator('button.bg-red-500');
  await btn.waitFor();
  await said(sheet(page), en.disks.erase.typeWord);
  assert.equal(await typed(page).inputValue(), '');
  assert.equal(await btn.isEnabled(), false, 'the red button is alive with nothing typed');
  await typed(page).fill(' ');
  assert.equal(await btn.isEnabled(), false);
  await typed(page).fill('erase');
  assert.equal(await btn.isEnabled(), true);
  await btn.click();
  assert.ok(await until(() => of('erase').length === 1));
  assert.equal(of('erase')[0].body.typed, 'erase');
});

drive('a look Core no longer has (it restarted) is a question too old, not an endless wait', async (own) => {
  const core = fakeCore(NOW);
  const { page } = await open(own, core, { '/api/library-disks/erase': (req) => ({ job: null, pending: [], ...(req.query ? { look: null } : {}) }) });
  await openSheet(page);
  await said(sheet(page), en.disks.err.erase_question_old);
  assert.equal(await red(page).count(), 0);
});

drive('a disk with an erase pending has neither Add nor the button, and says what to do', async (own) => {
  const core = fakeCore(NOW, { candidates: [row({ erase: { why: 'erase_pending' } })] });
  const { page } = await open(own, core);
  await said(main(page), en.disks.err.erase_pending);
  assert.equal(await rowButton(page).count(), 0);
  assert.equal(await main(page).getByRole('button', { name: en.disks.add, exact: true }).count(), 0);
});

drive('the row of a copy of a library has the erase button, by its own id, and never says "from the next version"; it has no Add', async (own) => {
  const core = fakeCore(NOW, { candidates: [oldRow()] });
  const { page, sent } = await open(own, core);
  await rowButton(page).waitFor();
  await said(main(page), 'Before it can be added it must be erased.');
  assert.ok(!clean(await main(page).innerText()).includes(en.disks.err.erase_copy_later));
  assert.equal(await main(page).getByRole('button', { name: en.disks.add, exact: true }).count(), 0);
  // The button asks Core about this very row, by its id.
  await rowButton(page).click();
  await sheet(page).waitFor();
  assert.ok(await until(() => sent.length === 1));
  assert.deepEqual(sent, [{ key: 'erase/look', body: { key: OLD_ID } }]);
});

drive('a row that can be added and whose erase Core refuses says why there is no erase, under the row, and keeps its Add', async (own) => {
  // What is on the disk could not be read; and (an older Core only) a copy that was not erased yet.
  const core = fakeCore(NOW, { candidates: [oldRow({ holdsLibrary: false, reason: null, erase: { why: 'erase_copy_later' } }), row({ erase: { why: 'erase_unknown' } })] });
  const { page, sent } = await open(own, core);
  await said(main(page), en.disks.err.erase_copy_later);
  await said(main(page), en.disks.erase.rowUnread);
  assert.ok(!clean(await main(page).innerText()).includes(en.disks.err.erase_unknown));
  assert.equal(await main(page).getByRole('button', { name: en.disks.add, exact: true }).count(), 2);
  assert.equal(await rowButton(page).count(), 0);
  // Neither sentence stands in for the warning of a disk that cannot be added.
  assert.ok(!clean(await main(page).innerText()).includes('Before it can be added it must be erased.'));
  assert.deepEqual(sent, []);
});

drive('after an erase whose end is not known, with another disk missing from the Mac\'s list, the card says that one sentence and not two', async (own) => {
  const core = fakeCore(NOW, { job: job('unknown', NOW, { sentence: 'unknownOthers', missing: ['Photos Disk'] }), candidates: [] });
  const { page } = await open(own, core);
  await said(main(page), 'After the erase the Mac no longer lists: Photos Disk.');
  await said(main(page), 'Do not use the disk you chose and do not put files on it. Until the Mac is restarted, the app will not add, rename or erase this disk. Restart the Mac, then look at the disk\'s row: it shows what the disk is now.');
  const words = clean(await main(page).innerText());
  assert.ok(!words.includes('I do not know whether'), words);
  assert.equal(words.split('Until the Mac is restarted').length, 2, 'the restart words are said twice');
});

drive('a disk the Mac opened for reading only has no Add, says why, and offers the erase', async (own) => {
  const core = fakeCore(NOW, { candidates: [row({ name: 'Windows Disk', mount: '/Volumes/Windows Disk', fsType: 'ntfs', reason: 'read_only', readOnly: true })] });
  const { page } = await open(own, core);
  await said(main(page), en.disks.erase.readOnlyWindows);
  assert.equal(await rowButton(page).count(), 1);
  assert.equal(await main(page).getByRole('button', { name: en.disks.add, exact: true }).count(), 0);
});

drive('an older Core, with no erase on its rows and no erase route, shows the row as before: Add, no button, no card, no error line', async (own) => {
  const plain = { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.99e12, sizeBytes: 4e12, holdsLibrary: false };
  const { page, sent } = await open(own, { answers: {} }, { '/api/library-disks': disks({ candidates: [plain] }), '/api/library-disks/erase': reply(404, { message: 'Route GET:/api/library-disks/erase not found', error: 'Not Found', statusCode: 404 }) });
  await main(page).getByRole('button', { name: en.disks.add, exact: true }).waitFor();
  await aMoment();
  assert.equal(await rowButton(page).count(), 0);
  const text = clean(await main(page).innerText());
  for (const never of ['disks.erase', 'disks.err', 'Not Found', en.disks.err.otherPlain, en.disks.err.failed]) assert.ok(!text.includes(never), never);
  assert.deepEqual(sent, []);
});
