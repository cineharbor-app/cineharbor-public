// Drives the built page (core/public) through the library disk guards in Settings, with every /api answer mocked by
// the shots harness, in Playwright: "This is the library disk now" on the engines' card (web/src/components/
// EnginesPanel.tsx) and "Connect" in the Library disks card (LibraryDisksPanel.tsx). What they send is what Core acts
// on (core/src/stack/manager.ts adoptDisk, core/src/system/librarydisks.ts connect), so the wiring is checked here:
// the id the screen showed, only after the question, and the refusal said. docs/STATE-MACHINES.md 13.4 and 13.8.
// English at 412 x 915. Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, hang, layer, reply } from '../mocks.mjs';
import { baseFixtures, disks, healthCalm } from '../fixtures/base.mjs';
import { fakeCore, plexEnded, plexRefusal, shown, SSD_ID, TOKEN } from '../fixtures/diskerase.mjs';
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
const aMoment = () => new Promise((r) => setTimeout(r, 600));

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

// What Core sends while its start refuses another disk at the library's place (as in tools/shots/states/settings.mjs).
const ROOT = '/Volumes/Library Disk/CineHarbor';
const SHOWN = '0A1B2C3D-0000-4000-8000-00000000000A';
const refusing = {
  phase: 'error', message: '', error: 'library_disk_changed: Library Disk', dockerInstalled: true, dockerRunning: true, holds: [], enginesUp: false, applying: false, log: [],
  containers: ['qbittorrent', 'sonarr'].map((service) => ({ service, state: 'exited', health: '' })),
  diskChanged: { root: ROOT, name: 'Library Disk', uuid: SHOWN, sizeBytes: 24e12, usedBytes: 0.4e12, holdsLibrary: false },
};
const unmounted = [
  { device: 'disk8s2', name: 'Spare Disk', uuid: '0A1B2C3D-0000-4000-8000-00000000000B', sizeBytes: 24e12, fsType: 'exfat' },
  { device: 'disk9s1', name: 'Fast SSD', uuid: '0A1B2C3D-0000-4000-8000-00000000000C', sizeBytes: 4e12, fsType: 'apfs' },
];

/** A tab of its own on Settings (or `where`: Home), English, a phone, with `own` answers over the calm install; every POST body is kept. */
async function open(own, answers, where = 'settings') {
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  const sent = [];
  const keep = (key, fn) => [key, (req, c) => (sent.push({ key, body: req.body }), fn(req, c))];
  mocks = createMocks(layer(baseFixtures(ctx), Object.fromEntries(Object.entries(answers).map(([k, v]) => (k.startsWith('POST ') ? keep(k, typeof v === 'function' ? v : () => v) : [k, v])))), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = own(await context.newPage());
  await page.goto(`${server.url}${where === 'home' ? '/' : '/settings'}`, { waitUntil: 'load' });
  await onPage(page, where);
  return { page, sent };
}

const main = (page) => page.locator('main');
const question = (page) => page.getByRole('alertdialog');
const adoptButton = (page) => main(page).getByRole('button', { name: en.setup.engines.diskChanged.adopt, exact: true });

drive('"This is the library disk now" sends the root and the id the card showed, and only after a yes to its question', async (own) => {
  const { page, sent } = await open(own, { '/api/stack/status': refusing, 'POST /api/stack/adopt-disk': { ok: true } });
  await adoptButton(page).click();
  await question(page).waitFor();
  assert.match(await question(page).innerText(), /On the disk: .*400 GB.* of .*24\.00 TB/s, 'the question says how much is on the disk');
  await question(page).getByRole('button', { name: en.common.cancel, exact: true }).click();
  await aMoment();
  assert.deepEqual(sent, [], 'no answer, nothing sent');

  await adoptButton(page).click();
  await question(page).getByRole('button', { name: en.setup.engines.diskChanged.adopt, exact: true }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual(sent[0].body, { root: ROOT, uuid: SHOWN });
  await main(page).getByText(en.setup.engines.diskChanged.adopted, { exact: true }).waitFor();
});

drive('a refused "This is the library disk now" says that nothing was done, in words', async (own) => {
  const { page } = await open(own, { '/api/stack/status': refusing, 'POST /api/stack/adopt-disk': reply(409, { error: 'not_that_disk' }) });
  await adoptButton(page).click();
  await question(page).getByRole('button', { name: en.setup.engines.diskChanged.adopt, exact: true }).click();
  await main(page).getByText(en.setup.engines.diskChanged.err.not_that_disk, { exact: true }).waitFor();
});

drive('with no id from the Mac there is no button to make the disk the library disk', async (own) => {
  const { page } = await open(own, { '/api/stack/status': { ...refusing, diskChanged: { ...refusing.diskChanged, uuid: null } } });
  await main(page).getByText(en.setup.engines.diskChanged.noId, { exact: true }).waitFor();
  assert.equal(await adoptButton(page).count(), 0);
});

drive('"Connect" sends the id of its own row, says the disk is connected, and the list is read again', async (own) => {
  let connected = false;
  const { page, sent } = await open(own, {
    '/api/library-disks/unmounted': () => (connected ? unmounted.slice(1) : unmounted),
    'POST /api/library-disks/connect': () => ((connected = true), { ok: true, name: 'Fast SSD' }),
  });
  const card = main(page);
  await card.getByText(en.disks.unmountedTitle, { exact: true }).waitFor();
  const rows = card.getByRole('button', { name: en.disks.connect, exact: true });
  assert.equal(await rows.count(), 2);
  // The second row: Fast SSD.
  await rows.nth(1).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual(sent[0].body, { uuid: unmounted[1].uuid });
  await card.getByText('is connected now.').waitFor();
  assert.match(await card.getByText('is connected now.').innerText(), /Fast SSD/);
  assert.ok(await until(async () => (await rows.count()) === 1), 'the list read again has one disk left');
});

drive('a refused "Connect" says why, and the Mac\'s own failure names the disk', async (own) => {
  let n = 0;
  const { page } = await open(own, {
    '/api/library-disks/unmounted': unmounted,
    'POST /api/library-disks/connect': () => reply(400, { error: n++ === 0 ? 'stop_everything_on' : 'mount_failed' }),
  });
  const card = main(page);
  const first = card.getByRole('button', { name: en.disks.connect, exact: true }).first();
  await first.click();
  await card.getByText(en.disks.err.stop_everything_on, { exact: true }).waitFor();
  await first.click();
  await card.getByText(/^I could not connect .*Spare Disk.*\. Check that its cable/).waitFor();
});

drive('a disk that holds a library already has no Add button, and its reason stands in its place', async (own) => {
  const { page } = await open(own, {
    '/api/library-disks': disks({
      candidates: [
        { name: 'Spare Disk old', mount: '/Volumes/Spare Disk old', fsType: 'exfat', freeBytes: 13e12, sizeBytes: 24e12, holdsLibrary: true },
        { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false },
      ],
    }),
  });
  const card = main(page);
  await card.getByText(en.disks.err.disk_has_library, { exact: true }).waitFor();
  assert.equal(await card.getByRole('button', { name: en.disks.add, exact: true }).count(), 1, 'one Add: the fresh SSD only');
});

// ---------- Third pass: the wiring the plain tests of npm run check cannot see (FIXES-DISKS-3.md, Q6) ----------

drive('every "Connect" is off while a connect runs, and on again once it answered', async (own) => {
  let answer;
  const { page, sent } = await open(own, {
    '/api/library-disks/unmounted': unmounted,
    'POST /api/library-disks/connect': () => new Promise((r) => (answer = r)),
  });
  const card = main(page);
  const rows = card.getByRole('button', { name: en.disks.connect, exact: true });
  await card.getByText(en.disks.unmountedTitle, { exact: true }).waitFor();
  await rows.nth(1).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.ok(await until(async () => (await rows.nth(0).isDisabled()) && (await rows.nth(1).isDisabled())), 'a Connect could be tapped while one runs');
  answer({ ok: true, name: 'Fast SSD' });
  assert.ok(await until(async () => !(await rows.nth(0).isDisabled())), 'Connect stayed off after the answer');
  assert.equal(sent.length, 1);
});

drive('the card of another disk whose sizes could not be read shows no amount line, and its question none either', async (own) => {
  const { page } = await open(own, { '/api/stack/status': { ...refusing, diskChanged: { ...refusing.diskChanged, sizeBytes: null, usedBytes: null } } });
  await adoptButton(page).waitFor();
  assert.ok(!/On the disk:/.test(await main(page).innerText()), 'an amount line for sizes not read');
  await adoptButton(page).click();
  await question(page).waitFor();
  assert.ok(!/On the disk:/.test(await question(page).innerText()), 'the question names amounts not read');
  assert.match(await question(page).innerText(), new RegExp(en.setup.engines.diskChanged.confirmAdoptNoAmounts.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

drive('each answer of "Connect" for a library disk shows its own sentence', async (own) => {
  for (const [body, words] of [
    [{ ok: true, name: 'Fast SSD', next: 'reconnect' }, en.disks.connectedReconnect],
    [{ ok: true, name: 'Fast SSD', next: 'engines' }, en.disks.connectedEngines],
    [{ ok: true, name: 'Fast SSD', enginesStopped: true }, en.disks.connected + en.disks.connectedEnginesStopped],
    [{ ok: true, name: 'Fast SSD' }, en.disks.connected],
  ]) {
    const { page } = await open(own, { '/api/library-disks/unmounted': unmounted, 'POST /api/library-disks/connect': body });
    const card = main(page);
    await card.getByText(en.disks.unmountedTitle, { exact: true }).waitFor();
    await card.getByRole('button', { name: en.disks.connect, exact: true }).nth(1).click();
    // The disk's name is set apart (it may sit inside a Hebrew sentence): compared without the marks.
    const want = words.replace('{{name}}', 'Fast SSD');
    assert.ok(await until(async () => (await card.innerText()).replace(/[\u2066-\u2069]/g, '').includes(want)), `not said: ${want}`);
  }
});

drive("Home's health line for a library disk's case points to the Download engines card", async (own) => {
  for (const [disk, words] of [
    ['library_disk_changed', en.health.engines.diskChanged],
    ['library_disk_unknown', en.health.engines.diskAway],
    ['library_disk_missing', en.health.engines.diskAway],
  ]) {
    const item = { id: 'engines', level: 'error', params: { phase: 'error', disk } };
    const { page } = await open(own, { '/api/health/summary': [item, ...healthCalm().filter((i) => i.id !== 'engines')] }, 'home');
    // The line is followed by its "Fix" link to Settings, in the same line.
    assert.ok(await until(async () => (await main(page).innerText()).includes(words)), `not said for ${disk}: ${words}`);
    assert.ok(!(await main(page).innerText()).includes(en.health.engines.error), `the restart advice for ${disk}`);
  }
});

drive('a disk named like the library disk has no Add button, and says which library disk it is named like', async (own) => {
  const { page } = await open(own, {
    '/api/library-disks': disks({
      candidates: [
        { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: 'Library Disk' },
        { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null },
      ],
    }),
  });
  const card = main(page);
  const want = en.disks.err.disk_same_name.replace('{{name}}', 'Library Disk');
  assert.ok(await until(async () => (await card.innerText()).replace(/[\u2066-\u2069]/g, '').includes(want)), 'the reason is not said');
  assert.equal(await card.getByRole('button', { name: en.disks.add, exact: true }).count(), 1, 'one Add: the fresh SSD only');
});

// ---------- Fourth pass (FIXES-DISKS-4.md, V1 and V7) ----------

const plain = (s) => s.replace(/[⁦-⁩]/g, '');

drive('the library disk under another name, and a disk whose id the Mac did not say, have no Add, and neither is told to erase or rename it', async (own) => {
  const { page } = await open(own, {
    '/api/library-disks': disks({
      candidates: [
        // Core's reasons (system/librarydisks.ts list): both hold a library and are named like the library disk.
        { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_is_library' },
        { name: 'Spare Disk', mount: '/Volumes/Spare Disk', fsType: 'exfat', freeBytes: 13e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: null, reason: 'disk_unknown' },
        { name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null },
      ],
    }),
  });
  const card = main(page);
  await card.getByText(en.disks.err.disk_is_library, { exact: true }).waitFor();
  await card.getByText(en.disks.err.disk_unknown, { exact: true }).waitFor();
  const text = plain(await card.innerText());
  assert.ok(!text.includes(en.disks.err.disk_has_library), 'told to erase a disk not known to be another one');
  assert.ok(!text.includes(en.disks.err.disk_same_name.split('({{name}})')[0]), 'told to rename a disk not known to be another one');
  assert.equal(await card.getByRole('button', { name: en.disks.add, exact: true }).count(), 1, 'one Add: the fresh SSD only');
});

drive('a disk the Mac has said nothing about for ten minutes says so and what to do, never that CineHarbor checks again by itself, and has no button', async (own) => {
  const { page } = await open(own, {
    '/api/library-disks': disks({
      candidates: [
        // Core's reason after ten minutes of the Mac's silence about this disk (system/librarydisks.ts list): no name to give.
        { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_unknown_long', renameTo: null },
      ],
    }),
  });
  const card = main(page);
  await card.getByText(en.disks.err.disk_unknown_long, { exact: true }).waitFor();
  const text = plain(await card.innerText());
  assert.ok(!text.includes(en.disks.err.disk_unknown), 'still says that CineHarbor checks again by itself');
  assert.ok(!text.includes(en.disks.err.failed), 'the general words, not the row\'s own');
  assert.equal(await card.getByRole('button', { name: en.disks.add, exact: true }).count(), 0);
  assert.equal(await card.getByRole('button', { name: /Rename/ }).count(), 0, 'a button on a disk that cannot be told');
});

drive('a refused Add says its reason in words, with the disk\'s name where the sentence has one, and never a raw placeholder', async (own) => {
  const answers = [
    [{ error: 'disk_same_name: Library Disk' }, en.disks.err.disk_same_name.replace('{{name}}', 'Library Disk')],
    [{ error: 'disk_is_library' }, en.disks.err.disk_is_library],
    [{ error: 'disk_unknown' }, en.disks.err.disk_unknown],
  ];
  let n = 0;
  const { page, sent } = await open(own, {
    '/api/library-disks': disks({ candidates: [{ name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null }] }),
    // routes/disks.ts answers a refused add with 400 and Core's code (the list was read before the other disk came).
    'POST /api/library-disks/add': () => reply(400, answers[n++][0]),
  });
  const card = main(page);
  for (const [i, [, words]] of answers.entries()) {
    await card.getByRole('button', { name: en.disks.add, exact: true }).click();
    await question(page).getByRole('button', { name: en.common.ok, exact: true }).click();
    assert.ok(await until(() => sent.length === i + 1), 'one request');
    assert.ok(await until(async () => plain(await card.innerText()).includes(words)), `not said: ${words}`);
    assert.ok(!(await card.innerText()).includes('{{'), 'a raw placeholder on the screen');
  }
});

// ---------- Fifth pass (FIXES-DISKS-5.md, P4) ----------

drive('while the library disk itself is connected under another name, the card says where and what brings it back, and offers no "This is the library disk now"', async (own) => {
  // (Sixth pass: the rename-back takes it once its place is free; the other disk is disconnected from the Library disks card.)
  const away = { root: ROOT, mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true };
  const { page, sent } = await open(own, { '/api/stack/status': { ...refusing, diskElsewhere: away }, 'POST /api/stack/adopt-disk': { ok: true } });
  const card = main(page);
  const said = en.setup.engines.diskElsewhere.connected.replace('{{mount}}', 'Library Disk 1') + en.setup.engines.diskElsewhere.otherDisk.replaceAll('{{other}}', 'Library Disk');
  assert.ok(await until(async () => plain(await card.innerText()).includes(said)), 'where the library disk is, and what to do, are not said');
  assert.ok(!plain(await card.innerText()).includes(en.setup.engines.errors.library_disk_changed.split('"{{name}}"')[1]), 'the usual sentence is said too');
  // The card still says what is on the other disk; no button to take it, and no sentence about the Mac's answer.
  assert.ok(await until(async () => (await card.innerText()).includes(en.setup.engines.diskChanged.noLibrary)), 'what is on the other disk is not said');
  assert.equal(await adoptButton(page).count(), 0, 'the other disk can be taken as the library disk');
  assert.equal(await card.getByText(en.setup.engines.diskChanged.noId, { exact: true }).count(), 0);
  assert.ok(!(await card.innerText()).includes('{{'), 'a raw placeholder on the screen');
  assert.deepEqual(sent, []);
  // Only a folder left in its place (nothing mounted there): CineHarbor gives it its name back.
  const left = await open(own, { '/api/stack/status': { ...refusing, error: 'library_disk_missing: Library Disk', diskChanged: null, diskElsewhere: { ...away, other: null, renamesBack: true } } });
  const words = en.setup.engines.diskElsewhere.connected.replace('{{mount}}', 'Library Disk 1') + en.setup.engines.diskElsewhere.leftover.replace('{{name}}', 'Library Disk');
  assert.ok(await until(async () => plain(await main(left.page).innerText()).includes(words)), 'the leftover folder\'s words are not said');
  // Core says nothing about elsewhere (the Mac silent about the ids): the usual card, with its button.
  const usual = await open(own, { '/api/stack/status': { ...refusing, diskElsewhere: null } });
  await adoptButton(usual.page).waitFor();
});

// ---------- Sixth pass (FIXES-DISKS-6.md, G2, G3) ----------

drive('while another disk that may be the library disk has no id from the Mac, the card offers no "This is the library disk now" and says why, naming that disk', async (own) => {
  const { page, sent } = await open(own, { '/api/stack/status': { ...refusing, diskMaybeElsewhere: { root: ROOT, mount: 'Library Disk 1' } }, 'POST /api/stack/adopt-disk': { ok: true } });
  const card = main(page);
  const words = en.setup.engines.diskChanged.err.library_disk_maybe_elsewhere.replace('{{mount}}', 'Library Disk 1');
  assert.ok(await until(async () => plain(await card.innerText()).includes(words)), 'why nothing is offered is not said');
  assert.equal(await adoptButton(page).count(), 0, 'the other disk can be taken as the library disk');
  assert.ok(!(await card.innerText()).includes('{{'), 'a raw placeholder on the screen');
  assert.deepEqual(sent, []);
  // A page from before, refused by Core: the same words.
  const old = await open(own, { '/api/stack/status': refusing, 'POST /api/stack/adopt-disk': reply(409, { error: 'library_disk_maybe_elsewhere: Library Disk 1' }) });
  await adoptButton(old.page).click();
  await question(old.page).getByRole('button', { name: en.setup.engines.diskChanged.adopt, exact: true }).click();
  assert.ok(await until(async () => plain(await main(old.page).innerText()).includes(words)), 'the refusal is not said in its words');
});

drive('a start that did not note the disk at the library\'s place shows that disk and lets the owner say it is the library disk, with its own sentence and question', async (own) => {
  const unnoted = { ...refusing, error: 'library_disk_unknown: Library Disk', diskUnnoted: true, diskChanged: { ...refusing.diskChanged, holdsLibrary: true } };
  const { page, sent } = await open(own, { '/api/stack/status': unnoted, 'POST /api/stack/adopt-disk': { ok: true } });
  const card = main(page);
  const words = en.setup.engines.errors.library_disk_unnoted.replace('{{name}}', 'Library Disk');
  assert.ok(await until(async () => plain(await card.innerText()).includes(words)), 'its sentence is not said');
  assert.ok(!plain(await card.innerText()).includes(en.setup.engines.errors.library_disk_unknown.split('"{{name}}"')[1]), 'the usual sentence is said too');
  await adoptButton(page).click();
  await question(page).waitFor();
  assert.ok(plain(await question(page).innerText()).includes(en.setup.engines.diskChanged.confirmAdoptUnnoted), 'its own question is not asked');
  await question(page).getByRole('button', { name: en.setup.engines.diskChanged.adopt, exact: true }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual(sent[0].body, { root: ROOT, uuid: SHOWN });
});

// ---------- Seventh pass (FIXES-DISKS-7.md) ----------

drive('with the rename-back not able to take the library disk, the card says to plug it in again, and never that it goes back by itself', async (own) => {
  const away = { root: ROOT, mount: 'Library Disk 1', other: 'Library Disk', renamesBack: false };
  const { page } = await open(own, { '/api/stack/status': { ...refusing, diskElsewhere: away } });
  const card = main(page);
  const said = en.setup.engines.diskElsewhere.connected.replace('{{mount}}', 'Library Disk 1') + en.setup.engines.diskElsewhere.otherDiskReplug.replaceAll('{{other}}', 'Library Disk');
  assert.ok(await until(async () => plain(await card.innerText()).includes(said)), 'plugging the library disk in again is not said');
  assert.ok(!plain(await card.innerText()).includes(en.setup.engines.diskElsewhere.otherDisk.split(': ')[1]), 'the card says the library disk goes back by itself');
  // Only a folder in its place, and the rename-back would not take it: eject it in Finder and plug it in again.
  const left = await open(own, { '/api/stack/status': { ...refusing, error: 'library_disk_missing: Library Disk', diskChanged: null, diskElsewhere: { ...away, other: null } } });
  const words = en.setup.engines.diskElsewhere.connected.replace('{{mount}}', 'Library Disk 1') + en.setup.engines.diskElsewhere.leftoverReplug;
  assert.ok(await until(async () => plain(await main(left.page).innerText()).includes(words)), 'the leftover folder\'s words without the rename-back are not said');
  assert.ok(!plain(await main(left.page).innerText()).includes(en.setup.engines.diskElsewhere.leftover.split('.')[0]), 'the rename-back is promised');
});

// The button's words with the new name set apart (invisible marks around it, for a Hebrew sentence).
const renameLabel = new RegExp(`^${en.disks.renameTwin.replace('{{to}}', '\u2068?Library old\u2069?')}$`);

drive('a disk that bears the library disk\'s name is never told to be erased: "Rename it" sends its own mount, says the new name, and the list is read again', async (own) => {
  const twin = { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_has_library_same_name', renameTo: 'Library old' };
  let done = false;
  let reads = 0;
  const { page, sent } = await open(own, {
    '/api/library-disks': () => (reads++, disks({ candidates: [done ? { ...twin, name: 'Library old', mount: '/Volumes/Library old', sameNameAs: null, reason: 'disk_has_library', renameTo: null } : twin] })),
    'POST /api/library-disks/rename': () => ((done = true), { ok: true, to: 'Library old' }),
  });
  const card = main(page);
  await card.getByText(en.disks.err.disk_has_library_same_name, { exact: true }).waitFor();
  assert.ok(!plain(await card.innerText()).includes(en.disks.err.disk_has_library), 'the advice to erase it is given');
  const before = reads;
  await card.getByRole('button', { name: renameLabel }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  // Its own mount, and the name the row offered: Core gives that one or refuses.
  assert.deepEqual(sent[0].body, { mount: '/Volumes/Library Disk 1', to: 'Library old' });
  assert.ok(await until(async () => plain(await card.innerText()).includes(en.disks.renamedTwin.replace('{{to}}', 'Library old'))), 'the new name is not said');
  assert.ok(await until(() => reads > before), 'the list is not read again');
  // Refused by the Mac: its words, and the Mac's own under them; no raw code.
  const refused = await open(own, { '/api/library-disks': disks({ candidates: [twin] }), 'POST /api/library-disks/rename': reply(400, { error: 'rename_failed: Failed to rename volume' }) });
  await main(refused.page).getByRole('button', { name: renameLabel }).click();
  assert.ok(await until(async () => plain(await main(refused.page).innerText()).includes(en.disks.err.rename_failed)), 'the refusal is not said');
  assert.ok((await main(refused.page).innerText()).includes('Failed to rename volume'), 'the Mac\'s words are not shown');
  assert.ok(!(await main(refused.page).innerText()).includes('rename_failed'), 'a raw code on the screen');
});

drive('a look at the other disks that failed as a whole offers no "This is the library disk now", and says why', async (own) => {
  const { page, sent } = await open(own, { '/api/stack/status': { ...refusing, diskLookFailed: true }, 'POST /api/stack/adopt-disk': { ok: true } });
  const card = main(page);
  await card.getByText(en.setup.engines.diskChanged.err.library_disk_look_failed, { exact: true }).waitFor();
  assert.equal(await adoptButton(page).count(), 0);
  assert.deepEqual(sent, []);
});

drive('a start that noted no disk names the button only when it is shown, and the other disk as the Library disks card names it', async (own) => {
  const unnoted = { ...refusing, error: 'library_disk_unknown: Library Disk', diskUnnoted: true, diskUnnotedCopy: 'Library Disk 1', diskChanged: { ...refusing.diskChanged, holdsLibrary: true, uuid: null } };
  const { page } = await open(own, { '/api/stack/status': unnoted });
  const card = main(page);
  const fill = (s) => s.replaceAll('{{name}}', 'Library Disk').replaceAll('{{other}}', 'Library Disk 1');
  const words = en.setup.engines.errors.library_disk_unnoted + fill(en.setup.engines.diskUnnoted.wait) + fill(en.setup.engines.diskUnnoted.notItReplug);
  assert.ok(await until(async () => plain(await card.innerText()).includes(words)), 'its sentence is not said');
  assert.ok(!plain(await card.innerText()).includes(en.setup.engines.diskChanged.adopt), 'a button that is not there is named');
  assert.equal(await adoptButton(page).count(), 0);
});

drive('disconnecting the disk that only holds the library disk\'s place asks with what comes next, never "after you connect it again"', async (own) => {
  const away = { root: ROOT, mount: 'Library Disk 1', other: 'Library Disk', renamesBack: true };
  const { page, sent } = await open(own, { '/api/stack/status': { ...refusing, diskElsewhere: away }, '/api/quiet-all': { phase: 'idle', owing: [], working: false }, 'POST /api/library-disks/disconnect': { ok: true } });
  const card = main(page);
  await card.getByRole('button', { name: en.disks.disconnect, exact: true }).first().click();
  await question(page).waitFor();
  const asked = plain(await question(page).innerText());
  assert.ok(asked.includes((en.disks.placeConfirm + en.disks.placeThen.back).replace('{{name}}', 'Library Disk')), `the question: ${asked}`);
  assert.ok(!/connect it again/i.test(asked));
  await question(page).getByRole('button', { name: en.common.ok, exact: true }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.ok(await until(async () => plain(await card.innerText()).includes((en.disks.placeUnplug + en.disks.placeThen.back).replace('{{name}}', 'Library Disk'))), 'the toast');
  // Another disk at the place, the library disk not known anywhere: connect it, then "Connected, start everything".
  const other = await open(own, { '/api/stack/status': refusing, '/api/quiet-all': { phase: 'idle', owing: [], working: false } });
  await main(other.page).getByRole('button', { name: en.disks.disconnect, exact: true }).first().click();
  await question(other.page).waitFor();
  assert.ok(plain(await question(other.page).innerText()).includes((en.disks.placeConfirm + en.disks.placeThen.connect).replace('{{name}}', 'Library Disk')));
  // The engines running: as before, letter for letter.
  const calm = await open(own, { '/api/quiet-all': { phase: 'idle', owing: [], working: false } });
  await main(calm.page).getByRole('button', { name: en.disks.disconnect, exact: true }).first().click();
  await question(calm.page).waitFor();
  assert.ok(plain(await question(calm.page).innerText()).includes(en.disks.confirmDisconnect.replace('{{name}}', 'Library Disk')));
});

// ---------- Eighth pass (FIXES-DISKS-8.md, N2 and N3) ----------

const renameTo = (to) => new RegExp(`^${en.disks.renameTwin.replace('{{to}}', `⁨?${to}⁩?`)}$`);
const twin8 = { name: 'Library Disk 1', mount: '/Volumes/Library Disk 1', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, sameNameAs: 'Library Disk', reason: 'disk_has_library_same_name', renameTo: 'Library old' };

drive('with the usual names taken the row offers the numbered name and the tap sends it; a name taken meanwhile is said in words and the row, read again, offers the next one', async (own) => {
  let tapped = false;
  let reads = 0;
  const { page, sent } = await open(own, {
    '/api/library-disks': () => (reads++, disks({ candidates: [{ ...twin8, renameTo: tapped ? 'Libra old 3' : 'Libra old 2' }] })),
    'POST /api/library-disks/rename': () => ((tapped = true), reply(400, { error: 'rename_no_name' })),
  });
  const card = main(page);
  const before = reads;
  await card.getByRole('button', { name: renameTo('Libra old 2') }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual(sent[0].body, { mount: '/Volumes/Library Disk 1', to: 'Libra old 2' });
  assert.ok(await until(async () => plain(await card.innerText()).includes(en.disks.err.rename_no_name)), 'the refusal is not said in its own words');
  assert.ok(!(await card.innerText()).includes('rename_no_name'), 'a raw code on the screen');
  assert.ok(await until(() => reads > before), 'the list is not read again');
  await card.getByRole('button', { name: renameTo('Libra old 3') }).waitFor();
});

drive('with every name taken the row has no button and says to leave both disks as they are, never to give one a name in Finder', async (own) => {
  const { page } = await open(own, { '/api/library-disks': disks({ candidates: [{ ...twin8, renameTo: null }] }) });
  const card = main(page);
  await card.getByText(en.disks.err.disk_twin_no_name, { exact: true }).waitFor();
  assert.equal(await card.getByRole('button', { name: /^Rename it/ }).count(), 0);
  const text = plain(await card.innerText());
  assert.ok(!text.includes(en.disks.err.disk_has_library_same_name), 'told to give it another name with no button to do it');
  assert.ok(!text.includes(en.disks.err.disk_has_library), 'the advice to erase it is given');
});

drive('an empty disk that bears the library disk\'s name gets "Rename it" on its row, and the tap sends its own mount and that name', async (own) => {
  const empty = { ...twin8, fsType: 'apfs', holdsLibrary: false, reason: 'disk_same_name', renameTo: 'Library Disk old' };
  const { page, sent } = await open(own, { '/api/library-disks': disks({ candidates: [empty] }), 'POST /api/library-disks/rename': { ok: true, to: 'Library Disk old' } });
  const card = main(page);
  const want = en.disks.err.disk_same_name.replace('{{name}}', 'Library Disk');
  assert.ok(await until(async () => plain(await card.innerText()).includes(want)), 'the reason is not said');
  assert.ok(!plain(await card.innerText()).includes('Finder'), 'sent to Finder');
  assert.equal(await card.getByRole('button', { name: en.disks.add, exact: true }).count(), 0, 'Add is offered');
  await card.getByRole('button', { name: renameTo('Library Disk old') }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual(sent[0].body, { mount: '/Volumes/Library Disk 1', to: 'Library Disk old' });
  assert.ok(await until(async () => plain(await card.innerText()).includes(en.disks.renamedTwin.replace('{{to}}', 'Library Disk old'))), 'the new name is not said');
});

drive('the lasting line after a disconnect says everything is stopped until "Connected, start everything" is pressed, not until the disk is connected again', async (own) => {
  const { page } = await open(own, {
    '/api/library-disks': disks({ disconnected: { slug: 'main', name: 'Library Disk', at: Date.now() - 60e3, stage: 'stopped' } }),
    '/api/stack/status': { phase: 'idle', message: '', error: null, log: [], dockerInstalled: true, dockerRunning: true, holds: ['disk_disconnected:main'], containers: [] },
  });
  const card = main(page);
  const want = en.disks.disconnectedNow.replace('{{name}}', 'Library Disk');
  assert.ok(await until(async () => plain(await card.innerText()).includes(want)), 'the lasting line is not said');
  assert.ok(!plain(await card.innerText()).includes('connected again'), 'told to connect the disk again');
  assert.equal(await card.getByRole('button', { name: en.disks.reconnect, exact: true }).count(), 1);
});

// ---------- A Plex folder on a disk that is gone (core/src/plex/gonefolders.ts) ----------

const goneLook = {
  state: 'found',
  folders: [
    { section: '1', sectionTitle: 'Movies', kind: 'movie', folder: '/Volumes/Old Disk/CineHarbor/Movies', disk: 'Old Disk' },
    { section: '2', sectionTitle: 'TV Shows', kind: 'show', folder: '/Volumes/Old Disk/CineHarbor/TV', disk: 'Old Disk' },
  ],
};
const removeFromPlex = (page) => main(page).getByRole('button', { name: en.disks.plexGone.remove, exact: true });

drive('"Remove it from Plex" sends its own folder only after a yes, and the card says it is done and drops that line', async (own) => {
  let removed = false;
  const { page, sent } = await open(own, {
    '/api/library-disks/plex-gone': () => (removed ? { ...goneLook, folders: goneLook.folders.slice(1) } : goneLook),
    'POST /api/library-disks/plex-gone/remove': () => ((removed = true), { ok: true, outcome: 'done', scanAsked: true, look: { ...goneLook, folders: goneLook.folders.slice(1) } }),
  });
  await main(page).getByText(en.disks.plexGone.title, { exact: true }).waitFor();
  assert.equal(await removeFromPlex(page).count(), 2);
  await removeFromPlex(page).first().click();
  await question(page).waitFor();
  assert.match(await question(page).innerText(), /Nothing on any disk is deleted/);
  await question(page).getByRole('button', { name: en.common.cancel, exact: true }).click();
  await aMoment();
  assert.deepEqual(sent, [], 'no answer, nothing sent');

  await removeFromPlex(page).first().click();
  await question(page).getByRole('button', { name: en.disks.plexGone.remove, exact: true }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual(sent[0].body, { section: '1', folder: '/Volumes/Old Disk/CineHarbor/Movies' });
  await main(page).getByText(en.disks.plexGone.done, { exact: true }).waitFor();
  assert.ok(await until(async () => (await removeFromPlex(page).count()) === 1), 'the line of the folder removed is gone');
});

drive("Plex not answering is said in words, and a calm install shows no such line", async (own) => {
  const { page } = await open(own, {
    '/api/library-disks/plex-gone': goneLook,
    'POST /api/library-disks/plex-gone/remove': { ok: true, outcome: 'plex_no_answer' },
  });
  await removeFromPlex(page).first().click();
  await question(page).getByRole('button', { name: en.disks.plexGone.remove, exact: true }).click();
  await main(page).getByText(en.disks.plexGone.plex_no_answer, { exact: true }).waitFor();

  const calm = await open(own, {});
  await main(calm.page).getByText(en.disks.title, { exact: true }).first().waitFor();
  await aMoment();
  assert.equal(await removeFromPlex(calm.page).count(), 0);
  assert.equal(await main(calm.page).getByText(en.disks.plexGone.title, { exact: true }).count(), 0);
});

drive("another change of Plex's folders going on is said as nothing changed, try again in a minute", async (own) => {
  // Core answers 400 { error: 'busy' } when the removal waited too long behind another writer of Plex's folder lists.
  const { page } = await open(own, {
    '/api/library-disks/plex-gone': goneLook,
    'POST /api/library-disks/plex-gone/remove': reply(400, { error: 'busy' }),
  });
  await removeFromPlex(page).first().click();
  await question(page).getByRole('button', { name: en.disks.plexGone.remove, exact: true }).click();
  await main(page).getByText(en.disks.plexGone.busy, { exact: true }).waitFor();
});

// ---------- Nov 23: the card reads again by itself after an action; "Remove it from Plex" on the erase sheet ----------

drive('after Connect, the disk moves from "Plugged in, but not mounted" to "Add a disk to the library" without leaving the page', async (own) => {
  // The Mac shows the mounted disk a few seconds after Connect answered: only a card that reads again by itself sees it.
  let at = 0;
  const mounted = () => at > 0 && Date.now() - at > 2500;
  const fast = { name: 'Fast SSD', mount: '/Volumes/Fast SSD', fsType: 'apfs', freeBytes: 3.9e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null };
  const { page } = await open(own, {
    '/api/library-disks/unmounted': () => (mounted() ? [] : unmounted.slice(1)),
    '/api/library-disks': () => disks({ candidates: mounted() ? [fast] : [] }),
    'POST /api/library-disks/connect': () => ((at = Date.now()), { ok: true, name: 'Fast SSD' }),
  });
  const card = main(page);
  await card.getByText(en.disks.unmountedTitle, { exact: true }).waitFor();
  await card.getByRole('button', { name: en.disks.connect, exact: true }).click();
  assert.ok(await until(async () => (await card.getByRole('button', { name: en.disks.add, exact: true }).count()) === 1, 12_000), 'the new disk was not offered to add');
  assert.ok(await until(async () => (await card.getByText(en.disks.unmountedTitle, { exact: true }).count()) === 0, 12_000), 'still listed as not mounted');
});

// "Remove it from Plex" works behind Core's saved phase (it used to wait inside the request, longer than a request lives
// away from home): the tap is answered at once, and the sheet follows the phase in the erase's status.
const PLEX_FOLDER = '/Volumes/Spare SSD/CineHarbor/Movies';
const plexRemoves = (sent) => sent.filter((x) => x.key === 'POST /api/library-disks/erase/plex-remove');
const looks = (sent) => sent.filter((x) => x.key === 'POST /api/library-disks/erase/look');
/** Settings with the erase sheet open on a disk whose look refuses for a Plex folder until Core's removal ended well. */
async function plexSheet(own, o = {}) {
  const core = fakeCore(Date.now(), { look: (st) => (st.plex?.phase === 'ended' && st.plex.end === 'done' ? { state: 'ready', token: TOKEN, show: shown() } : plexRefusal(PLEX_FOLDER)), ...o });
  const { page, sent } = await open(own, core.answers);
  await main(page).getByRole('button', { name: en.disks.erase.button, exact: true }).click();
  const sheet = page.getByRole('dialog');
  return { core, page, sent, sheet, button: (name) => sheet.getByRole('button', { name, exact: true }), says: async (text) => until(async () => plain(await sheet.innerText().catch(() => '')).includes(text)) };
}

drive('the erase sheet\'s "Remove it from Plex" sends the disk\'s id and that folder only, is answered at once, and asks the question again when home says the folder is out', async (own) => {
  const { core, sent, sheet, button, says } = await plexSheet(own);
  await button(en.disks.erase.plexRemove).waitFor();
  assert.ok(await says(en.disks.erase.plexOffered.replace('{{folder}}', PLEX_FOLDER)), 'the refusal is not said');
  await button(en.disks.erase.plexRemove).click();
  assert.ok(await until(() => plexRemoves(sent).length === 1), 'nothing sent');
  assert.deepEqual(plexRemoves(sent)[0].body, { key: SSD_ID, folder: PLEX_FOLDER });
  // Home works on it: the sheet says so, says that it can be closed, and asks nothing meanwhile.
  assert.ok(await says(en.disks.erase.plexRemoving), 'the sheet does not say that home is working');
  await button(en.disks.erase.close).waitFor();
  await aMoment();
  assert.equal(looks(sent).length, 1, 'the disk was asked about while the removal still works');
  // Home ends it: the question comes back, and the owner still answers it himself; nothing was erased.
  core.st.plex = plexEnded(Date.now(), 'done');
  await sheet.getByRole('button', { name: /^Erase /, exact: false }).waitFor();
  assert.equal(looks(sent).length, 2);
  assert.equal(plexRemoves(sent).length, 1);
  assert.ok(!sent.some((x) => x.key === 'POST /api/library-disks/erase'));
});

drive('a removal from Plex that still works is said again when the sheet is opened again, and nothing is sent twice', async (own) => {
  const { core, page, sent, sheet, button, says } = await plexSheet(own);
  await button(en.disks.erase.plexRemove).click();
  assert.ok(await says(en.disks.erase.plexRemoving));
  await button(en.disks.erase.close).click();
  await sheet.waitFor({ state: 'detached' });
  // Opened again (as after a lost connection, or on his other device): home's saved phase is read back.
  await main(page).getByRole('button', { name: en.disks.erase.button, exact: true }).click();
  assert.ok(await says(en.disks.erase.plexRemoving), 'the sheet opened again does not say that home still works');
  await aMoment();
  assert.equal(plexRemoves(sent).length, 1, 'sent again');
  assert.equal(looks(sent).length, 1, 'the disk was asked about while the removal still works');
  core.st.plex = plexEnded(Date.now(), 'done');
  await sheet.getByRole('button', { name: /^Erase /, exact: false }).waitFor();
});

drive('a Plex that did not answer is said as "may still be listed", never as nothing changed, and "Try again" sends the same folder once more', async (own) => {
  const { core, sent, button, says } = await plexSheet(own);
  await button(en.disks.erase.plexRemove).click();
  assert.ok(await until(() => plexRemoves(sent).length === 1));
  core.st.plex = plexEnded(Date.now(), 'no_answer');
  assert.ok(await says(en.disks.erase.plexNoAnswer), 'not said');
  assert.match(en.disks.erase.plexNoAnswer, /may still be listed/);
  await button(en.disks.erase.plexAgain).click();
  assert.ok(await until(() => plexRemoves(sent).length === 2), 'Try again sent nothing');
  assert.deepEqual(plexRemoves(sent)[1].body, { key: SSD_ID, folder: PLEX_FOLDER });
  // A restart of CineHarbor in the middle, with the folder still in Plex: said as that.
  core.st.plex = plexEnded(Date.now(), 'left', { why: 'cut', afterRestart: true });
  assert.ok(await says(en.disks.erase.plexCut));
});

drive('the only folder of its Plex library is said as that, with the library\'s name; the yes to give it the library disk\'s folder is sent as such', async (own) => {
  const give = '/Volumes/Library Disk/CineHarbor/Movies';
  const { core, sent, sheet, button, says } = await plexSheet(own);
  await button(en.disks.erase.plexRemove).click();
  assert.ok(await until(() => plexRemoves(sent).length === 1));
  core.st.plex = plexEnded(Date.now(), 'left', { why: 'only_folder', library: 'Old films', canGive: give });
  assert.ok(await says(en.disks.erase.plexOnly.replace('{{library}}', 'Old films')), 'the only folder is not said with its library');
  assert.ok(await says(en.disks.erase.plexOnlyGive.replace('{{folder}}', give)));
  assert.ok(!plain(await sheet.innerText()).includes(en.disks.erase.plexKept), '"Plex kept the folder" is said for a library\'s only folder');
  await button(en.disks.erase.plexGive).click();
  assert.ok(await until(() => plexRemoves(sent).length === 2), 'the yes sent nothing');
  assert.deepEqual(plexRemoves(sent)[1].body, { key: SSD_ID, folder: PLEX_FOLDER, give: true });
  assert.ok(await says(en.disks.erase.plexGiving));
  core.st.plex = plexEnded(Date.now(), 'done', { give: true });
  await sheet.getByRole('button', { name: /^Erase /, exact: false }).waitFor();
});

drive('a library\'s only folder with no folder to give says what to do in Plex, and "Check again" asks about the disk again: no dead end', async (own) => {
  const { core, sent, sheet, button, says } = await plexSheet(own);
  await button(en.disks.erase.plexRemove).click();
  assert.ok(await until(() => plexRemoves(sent).length === 1));
  core.st.plex = plexEnded(Date.now(), 'left', { why: 'only_folder', library: 'Old films', canGive: null });
  assert.ok(await says(en.disks.erase.plexOnlyElse), 'what to do is not said');
  assert.equal(await button(en.disks.erase.plexGive).count(), 0, 'a folder is offered that Core did not name');
  // He deleted that library in Plex: the look finds no Plex folder on the disk any more.
  core.st.plex = plexEnded(Date.now(), 'done');
  await button(en.disks.erase.plexCheck).click();
  await sheet.getByRole('button', { name: /^Erase /, exact: false }).waitFor();
  assert.equal(plexRemoves(sent).length, 1, 'Check again changed something in Plex');
  assert.equal(looks(sent).length, 2);
});

drive('a Plex folder found on the disk only through a link is said, with no "Remove it from Plex"', async (own) => {
  const core = fakeCore(Date.now(), { look: { state: 'refused', code: 'erase_used_by_plex', data: { folder: '/Volumes/Other/films' }, repeated: false } });
  const { page } = await open(own, core.answers);
  await main(page).getByRole('button', { name: en.disks.erase.button, exact: true }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: en.disks.erase.close, exact: true }).waitFor();
  assert.equal(await sheet.getByRole('button', { name: en.disks.erase.plexRemove, exact: true }).count(), 0);
});

// ---------- The red lines of moves that did not finish (the owner, Nov 23: they stayed for ever) ----------

const cutMove = (o = {}) => ({ id: 'm-cut', kind: 'movie', ids: [1, 2], titles: ['Alder', 'Birch'], to: 'second', toName: 'Second Disk', bytes: 9e9, startedAt: Date.now() - 2 * 3600e3, finishedAt: Date.now() - 3600e3, problem: 'interrupted', left: 423, ...o });

drive('the line of a move that did not finish names the disk by its name, and its "x" sends that move\'s id and takes the line away', async (own) => {
  // As Core does: a closed line is no longer sent (core/src/system/librarydisks.ts `shownMoves`).
  const closed = [];
  const { page, sent } = await open(own, {
    '/api/library-disks': () => disks({ moves: [cutMove(), cutMove({ id: 'm-two', left: 101 })].filter((m) => !closed.includes(m.id)) }),
    'POST /api/library-disks/move/close': (req) => (closed.push(req.body?.id), { ok: true }),
  });
  const lines = main(page).locator('[data-move-line]');
  assert.ok(await until(async () => (await lines.count()) === 2), 'the two lines are not shown');
  const first = main(page).locator('[data-move-line="m-cut"]');
  assert.match(plain(await first.innerText()), /The move to "Second Disk" did not finish\. Items not moved: 423/);
  assert.ok(!/"second"/.test(plain(await first.innerText())), 'the disk is said by its lower-case id');
  await first.getByRole('button', { name: en.disks.moveLineClose, exact: true }).click();
  assert.ok(await until(() => sent.length === 1), 'one request');
  assert.deepEqual([sent[0].key, sent[0].body], ['POST /api/library-disks/move/close', { id: 'm-cut' }]);
  assert.ok(await until(async () => (await lines.count()) === 1), 'the closed line is still there');
  assert.equal(await main(page).locator('[data-move-line="m-two"]').count(), 1, 'the other line was closed too');
});

// ---------- A read that home never answers (the card gave up on it after 30 seconds and left it on its way) ----------

drive('a read of the disks card that home never answers is ended after 30 seconds: one request is out at a time, not one more every half minute', async (own) => {
  let silent = false;
  const ctx = { lang: 'en', width: 412, now: Date.now() };
  // The card's read of the disks that are plugged in and not mounted (only the card asks it, every 30 seconds): home
  // answers it until the card is drawn; from then on it is taken and never answered.
  mocks = createMocks(layer(baseFixtures(ctx), { '/api/library-disks/unmounted': () => (silent ? hang() : unmounted) }), ctx);
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = own(await context.newPage());
  // The page's own clock, moved by the test: the card's half minutes pass in a moment.
  await page.clock.install();
  const out = { asked: 0, ended: 0, aborted: 0 };
  const mine = (r) => new URL(r.url()).pathname === '/api/library-disks/unmounted';
  page.on('request', (r) => mine(r) && out.asked++);
  page.on('requestfinished', (r) => mine(r) && out.ended++);
  page.on('requestfailed', (r) => mine(r) && (out.ended++, /abort/i.test(r.failure()?.errorText ?? '') && out.aborted++));
  await page.goto(`${server.url}/settings`, { waitUntil: 'load' });
  await onPage(page, 'settings');
  await main(page).getByText(en.disks.unmountedTitle, { exact: true }).waitFor();
  assert.ok(await until(() => out.asked === 1 && out.ended === 1), 'the first read did not come back');
  silent = true;
  // Half a minute on: the next read goes out and gets no answer.
  await page.clock.runFor(31_000);
  assert.ok(await until(() => out.asked === 2), 'the card did not read again');
  assert.equal(out.asked - out.ended, 1);
  // Half a minute more: that read is given up on, and its request is ended, not left on its way.
  await page.clock.runFor(31_000);
  assert.ok(await until(() => out.aborted === 1), 'the read given up on was left on its way');
  // Three more minutes of silence: the card keeps trying, and never has more than one request out.
  await page.clock.runFor(180_000);
  assert.ok(await until(() => out.asked >= 6), `the card stopped trying (${out.asked - 1} reads of a silent home)`);
  assert.ok(await until(() => out.asked - out.ended <= 1), `${out.asked - out.ended} requests are open at a home that does not answer`);
  assert.ok(out.aborted >= 4, `only ${out.aborted} of the reads given up on were ended`);
  // Home answers again: the card shows what it says, by itself.
  silent = false;
  await page.clock.runFor(35_000);
  assert.ok(await until(() => out.asked - out.ended === 0), 'the read after the silence did not come back');
});
