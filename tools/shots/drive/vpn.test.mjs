// Drives the built page (core/public) through the VPN form (the Settings card and the wizard's step), the country
// picker and the page's picture of the VPN, with every /api answer mocked by the shots harness and home's VPN routes
// answered as Core answers them (./home.mjs), in Playwright. These guard the wiring of web/src/pages/Setup.tsx,
// SettingsPage.tsx and VpnLocationPicker.tsx (what goes home when, what is said where), which the plain tests of their
// helpers cannot see (docs/STATE-MACHINES.md 13.3).
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
// Every key here is made up (one letter repeated). None is ever printed: a failed check names what it expected,
// never a key. Every test closes its page in a `finally`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { vpnHome } from './home.mjs';
import { toHome, toSettings } from './moves.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';

const BUILD = fileURLToPath(new URL('../../../core/public', import.meta.url));
const words = en.setup.vpn;

// Playwright is not a dependency of CineHarbor: it comes from the machine (require() honours NODE_PATH).
let playwright = null;
try {
  playwright = createRequire(import.meta.url)('playwright');
} catch {
  console.log('Playwright is not available, so the driving tests are skipped (tools/shots/README.md says how to get it).');
}
const skip = playwright ? false : 'Playwright is not available';

const PRIVATE = `${'A'.repeat(43)}=`;
const PRESHARED = `${'B'.repeat(43)}=`;
const PUBLIC = `${'C'.repeat(43)}=`;
const OTHER_PRIVATE = `${'D'.repeat(43)}=`;
const TOKEN = 'e'.repeat(64);
const PROTON_FILE = `[Interface]
# NAT-PMP (Port Forwarding) = on
PrivateKey = ${PRIVATE}
Address = 10.2.0.2/32
DNS = 10.2.0.1

[Peer]
# NL#123
PublicKey = ${PUBLIC}
AllowedIPs = 0.0.0.0/0
Endpoint = 198.51.100.7:51820
`;
/** An AirVPN file (no country in it), with this private key. */
const airvpnFile = (privateKey = PRIVATE) => `[Interface]
PrivateKey = ${privateKey}
Address = 10.99.99.99/32

[Peer]
PublicKey = ${PUBLIC}
PresharedKey = ${PRESHARED}
Endpoint = 198.51.100.7:1637
`;
const MULLVAD_FILE = `[Interface]\nPrivateKey = ${OTHER_PRIVATE}\nAddress = 10.64.0.2/32\n\n[Peer]\nPublicKey = ${PUBLIC}\nEndpoint = 198.51.100.7:51820\n`;

const START = 'tag-start-0001';
const AIRVPN = { provider: 'other', otherProvider: 'airvpn', serverCountries: 'Sweden' };
const MULLVAD = { provider: 'other', otherProvider: 'mullvad', serverCountries: 'Sweden' };
const PROTON = { provider: 'other', otherProvider: 'protonvpn', serverCountries: 'Netherlands' };
const NORD = { provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Zurich' };
/** AirVPN stored with its pair (and the address of its file), as the new route stores it. */
const AIRVPN_STORED = { vpn: AIRVPN, secrets: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED }, keyFor: 'other:airvpn' };
const NORD_STORED = { vpn: NORD, secrets: { wireguardPrivateKey: `${'N'.repeat(43)}=`, nordvpnToken: TOKEN }, keyFor: 'nordvpn' };
const PROTON_STORED = { vpn: PROTON, secrets: { wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.2.0.2/32' }, keyFor: 'other:protonvpn' };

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
/** Waits (up to `ms`) until `ok()` holds (it may be async). */
async function until(ok, ms = LONG) {
  const end = Date.now() + ms;
  while (!(await ok()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
}
/** Waits a little to be sure something does NOT happen. */
const aMoment = () => new Promise((r) => setTimeout(r, 600));

/** Every request the page sends to /api, with its body. `writes()`: all but the reads. */
function traffic(page) {
  const list = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!u.pathname.startsWith('/api/')) return;
    let body = null;
    try {
      body = r.postDataJSON();
    } catch {
      /* no JSON body */
    }
    list.push({ method: r.method(), path: u.pathname, body });
  });
  // The Apple TV card asks for a look at the home network when Settings opens (a question on the network, nothing
  // stored, nothing shown on a TV): it is no write of the VPN form, so it is not counted here.
  const look = (r) => r.method === 'POST' && r.path === '/api/appletvs/look';
  return { writes: () => list.filter((r) => r.method !== 'GET' && !look(r)), uses: () => list.filter((r) => r.path === '/api/vpn/use').map((r) => r.body), reads: () => list.filter((r) => r.method === 'GET' && r.path === '/api/vpn/credentials').length };
}

/** A new browser tab of its own (412 px, English), with the browser's fake clock when asked (time flows until a test jumps). */
async function newPage(clock) {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en' });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  if (clock) await page.clock.install();
  return page;
}

/** Home with this VPN stored; the page opened at `route`. Returns the page, home and what the page sent. */
async function openHome(route, { vpn, secrets = {}, keyFor = null, tag = START, held = [], phase = 'ready', nord, clock = false, extra = {}, setupComplete = true }) {
  const now = Date.now();
  const base = baseFixtures({ lang: 'en', now });
  const disks = {
    disks: [{ device: '/dev/disk4s1', mountPoint: '/Volumes/Library Disk', name: 'Library Disk', sizeBytes: 4e12, usedBytes: 1.5e12, availableBytes: 2.5e12, external: true, libraryRoot: base['/api/settings'].libraryRoot, fsType: 'apfs', readOnly: false }],
    suggestedMountPoint: '/Volumes/Library Disk',
    suggestedLibraryRoot: base['/api/settings'].libraryRoot,
  };
  const h = vpnHome(
    { ...base, '/api/system/disks': disks, '/api/vpn/status': { enabled: true, connected: false }, '/api/tmdb/key': { hasKey: false }, ...extra },
    { settings: { ...base['/api/settings'], vpn, setupComplete }, secrets, keyFor, tag, held, phase, nord },
  );
  mocks = createMocks(h.fixtures, { now, lang: 'en' });
  const page = await newPage(clock);
  const net = traffic(page);
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, net, ...h };
}

const changeButton = (page) => page.getByRole('button', { name: en.settings.vpnChange, exact: true });
const applyButton = (page) => page.getByRole('button', { name: en.settings.vpnApply, exact: true });
const closeButton = (page) => page.getByRole('button', { name: en.settings.close, exact: true });
const nextButton = (page) => page.getByRole('button', { name: en.common.next, exact: true });
const backButton = (page) => page.getByRole('button', { name: en.common.back, exact: true });
/** The wizard's Back, also while it is off (then it is hidden, and out of the page's roles). */
const backInFooter = (page) => page.locator('footer button').first();
const card = (page, name) => page.locator('button', { has: page.getByText(name, { exact: true }) });
const said = (page, text) => page.getByText(text, { exact: true });
const verifiedLabel = (page) => said(page, `✓ ${words.verified}`);
const tokenBox = (page) => page.locator(`xpath=//label[normalize-space()="${words.nordToken}"]/following-sibling::div[1]/input`);
const privateBox = (page) => page.locator(`xpath=//label[normalize-space()="${words.privateKey}"]/following-sibling::input[1]`);
const addressBox = (page) => page.locator(`xpath=//label[normalize-space()="${words.addresses}"]/following-sibling::div[1]/input`);
const presharedBox = (page) => page.locator(`xpath=//label[normalize-space()="${words.presharedKey}"]/following-sibling::div[1]/input`);
/** The line right under the private key box (before the address label), or under the preshared key box. */
const underPrivate = (page) => page.locator(`xpath=//label[normalize-space()="${words.privateKey}"]/following-sibling::input[1]/following-sibling::*[1][self::p]`);
const underPreshared = (page) => page.locator(`xpath=//label[normalize-space()="${words.presharedKey}"]/following-sibling::div[1]/following-sibling::*[1][self::p]`);
const uploadLine = (page) => page.locator('input[accept=".conf,text/plain"] ~ p.text-xs:not(.text-muted)');
const upload = (page, name, text) => page.locator('input[accept=".conf,text/plain"]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
const providerList = (page) => page.locator('select').filter({ has: page.locator('option[value="airvpn"]') });
const countryPicker = (page) => page.locator('select').filter({ has: page.locator('option[value="auto"]') }).first();
/** The closed Settings row: the provider's name next to "Change" (null while the form is open). */
async function rowName(page) {
  const change = changeButton(page);
  if (!(await change.count())) return null;
  return change.locator('xpath=preceding-sibling::bdi[1]').innerText();
}
const applied = (page) => said(page, `✓ ${en.settings.vpnApplied}`);

/** The Settings page with the VPN form open, once the page's VPN read is in (Change is on only then). */
async function openForm(stored, opts = {}) {
  const h = await openHome('/settings', { ...stored, ...opts });
  await until(() => changeButton(h.page).isEnabled());
  await changeButton(h.page).click();
  await said(h.page, words.none).waitFor();
  return h;
}

/** The wizard (setup not finished) brought to its VPN step. */
async function openWizard(stored, opts = {}) {
  const h = await openHome('/', { ...stored, ...opts, setupComplete: false });
  for (const title of [en.setup.welcome.title, en.setup.disk.title, en.setup.devices.title]) {
    await said(h.page, title).first().waitFor();
    await nextButton(h.page).click();
  }
  await said(h.page, words.title).waitFor();
  await said(h.page, words.none).waitFor();
  return h;
}

/** Runs a driving test and always closes its page. */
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

/**
 * Answers the first POST /api/vpn/use as `how` says, the rest as home does: 'cut' (never reaches home), 'took-cut'
 * (home takes it, the answer is cut), 'took-502' (home takes it, a bare 502 comes back), '502-body' (a 502 with a body,
 * home took nothing), 'hold' (held until `release()`; the page gives up after its 30 seconds), or { status, error }.
 */
async function firstUse(page, how) {
  let n = 0;
  let open;
  const gate = new Promise((r) => (open = r));
  await page.route('**/api/vpn/use', async (route) => {
    if (route.request().method() !== 'POST' || ++n > 1) return route.fallback();
    try {
      if (how === 'cut') return await route.abort('connectionreset');
      if (how === 'took-cut') {
        await route.fetch();
        return await route.abort('connectionreset');
      }
      if (how === 'took-502') {
        await route.fetch();
        return await route.fulfill({ status: 502, body: '' });
      }
      if (how === '502-body') return await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Bad Gateway' }) });
      if (how === 'hold') {
        await gate;
        return await route.fallback();
      }
      return await route.fulfill({ status: how.status, contentType: 'application/json', body: JSON.stringify({ error: how.error }) });
    } catch {
      /* the page gave up on it already */
    }
  });
  return { release: () => open(), sent: () => n };
}

/** Holds back the answers to GET /api/vpn/credentials that home has already given (home read now, the page told later). */
async function holdReads(page) {
  let open;
  let held = 0;
  const gate = new Promise((r) => (open = r));
  await page.route('**/api/vpn/credentials', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const resp = await route.fetch();
    held++;
    await gate;
    await route.fulfill({ response: resp }).catch(() => {});
  });
  return { release: () => open(), held: () => held };
}

// --- 1. A draft: nothing goes home before Apply -------------------------------------------------------------------

drive('cards, the list, a file and typed keys send nothing home; Close drops the draft, and the form opened again shows what is stored with empty boxes', async (own) => {
  const { page, net } = own(await openForm(AIRVPN_STORED));
  await card(page, words.nordvpn).click();
  await tokenBox(page).fill(TOKEN);
  await card(page, words.other).click();
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await privateBox(page).fill(OTHER_PRIVATE);
  await said(page, en.settings.vpnDraft).waitFor();
  await aMoment();
  assert.deepEqual(net.writes(), [], 'only reads left the page');
  await closeButton(page).click();
  assert.equal(await rowName(page), 'AirVPN', 'the row shows what is stored');
  await aMoment();
  assert.deepEqual(net.writes(), [], 'Close sent nothing');
  await changeButton(page).click();
  assert.equal(await providerList(page).inputValue(), 'airvpn');
  assert.equal(await privateBox(page).inputValue(), '');
  assert.equal(await presharedBox(page).inputValue(), '');
  await verifiedLabel(page).waitFor();
  assert.equal(await said(page, en.settings.vpnDraft).count(), 0, 'nothing to save');
});

// --- 2. Apply: one request ----------------------------------------------------------------------------------------

drive('Apply sends one request with the whole choice, what was typed, its own tag and the tag it was made on; answered, the form closes and the row says it reconnects', async (own) => {
  const { page, net, home } = own(await openForm(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await applyButton(page).click();
  await applied(page).waitFor();
  assert.equal(await rowName(page), 'Mullvad');
  const writes = net.writes();
  assert.equal(writes.length, 1, 'one request, no second one for the keys or a start');
  const [body] = net.uses();
  assert.match(body.tag, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal(body.on, START);
  assert.deepEqual(body.vpn, MULLVAD);
  assert.ok(body.wireguardPrivateKey === OTHER_PRIVATE, 'the file\'s key was sent');
  assert.equal(body.wireguardAddresses, '10.64.0.2/32');
  assert.ok(!('wireguardPresharedKey' in body) && !('apply' in body) && !('nordvpnToken' in body));
  assert.deepEqual(home.settings.vpn, MULLVAD);
  assert.equal(home.keyFor, 'other:mullvad');
  assert.ok(home.secrets.wireguardPrivateKey === OTHER_PRIVATE);
  assert.equal(home.starts, 1);
  assert.equal(home.applies, 0, 'no start of the engines asked apart');
});

drive('held engines: the request is answered with the holds, and the row says the VPN connects when everything starts again', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { held: ['stop_everything'] }));
  await applyButton(page).click();
  await said(page, en.settings.vpnAppliedLater).waitFor();
  assert.equal(await applied(page).count(), 0);
  assert.equal(home.stored, 1, 'the choice is stored');
});

// --- 3. Nothing changed --------------------------------------------------------------------------------------------

drive('Apply with nothing changed sends the stored choice and no key; a stored Proton key is "Verified" with its address filled in, and no address is sent', async (own) => {
  const { page, net, home } = own(await openForm(PROTON_STORED));
  await verifiedLabel(page).waitFor();
  assert.equal(await addressBox(page).inputValue(), '10.2.0.2/32');
  assert.equal(await said(page, en.settings.vpnDraft).count(), 0, 'Proton\'s address is not typed');
  assert.equal(await applyButton(page).isEnabled(), true);
  await applyButton(page).click();
  await applied(page).waitFor();
  const [body] = net.uses();
  assert.deepEqual(Object.keys(body).sort(), ['on', 'tag', 'vpn']);
  assert.deepEqual(body.vpn, PROTON);
  assert.equal(home.stored, 1);
});

// --- 4. Another provider in the draft -----------------------------------------------------------------------------

drive('another provider in the draft: Apply is off until its boxes are filled, "Verified" never stands for another provider\'s key, and the country stays while the city goes', async (own) => {
  const { page, net, home } = own(await openForm(NORD_STORED));
  await verifiedLabel(page).waitFor();
  await card(page, words.other).click();
  assert.equal(await applyButton(page).isEnabled(), false, 'no provider picked');
  await providerList(page).selectOption('airvpn');
  assert.equal(await verifiedLabel(page).count(), 0, 'NordVPN\'s key is not AirVPN\'s');
  assert.equal(await applyButton(page).isEnabled(), false);
  await privateBox(page).fill(PRIVATE);
  assert.equal(await applyButton(page).isEnabled(), false, 'AirVPN needs its preshared key too');
  await presharedBox(page).fill(PRESHARED);
  assert.equal(await applyButton(page).isEnabled(), true);
  await card(page, words.nordvpn).click();
  await verifiedLabel(page).waitFor();
  await card(page, words.other).click();
  await applyButton(page).click();
  await until(async () => (await rowName(page)) === 'AirVPN');
  const [body] = net.uses();
  assert.deepEqual(body.vpn, { provider: 'other', otherProvider: 'airvpn', serverCountries: 'Switzerland' }, 'the country kept, the city dropped');
  assert.ok(body.wireguardPrivateKey === PRIVATE && body.wireguardPresharedKey === PRESHARED);
  assert.equal(home.keyFor, 'other:airvpn');
});

drive('only the chosen provider\'s own boxes are sent: keys typed under another provider stay in their boxes and never go with NordVPN\'s token, nor a token with another provider\'s keys', async (own) => {
  {
    const { page, net, home } = own(await openForm(AIRVPN_STORED));
    await privateBox(page).fill(OTHER_PRIVATE);
    await presharedBox(page).fill(PRESHARED);
    await card(page, words.nordvpn).click();
    await tokenBox(page).fill(TOKEN);
    await applyButton(page).click();
    await applied(page).waitFor();
    const [body] = net.uses();
    assert.deepEqual(Object.keys(body).sort(), ['nordvpnToken', 'on', 'tag', 'vpn'], 'no private key, address or preshared key with the token');
    assert.equal(home.keyFor, 'nordvpn');
  }
  const { page, net } = own(await openForm(NORD_STORED));
  await tokenBox(page).fill('f'.repeat(64));
  await card(page, words.other).click();
  await providerList(page).selectOption('mullvad');
  await privateBox(page).fill(OTHER_PRIVATE);
  await applyButton(page).click();
  await applied(page).waitFor();
  const [body] = net.uses();
  assert.ok(!('nordvpnToken' in body), 'no token with another provider\'s key');
  assert.ok(body.wireguardPrivateKey === OTHER_PRIVATE);
});

drive('a new private key typed over stored AirVPN keys: no "Verified", Apply off, and the empty box says both are needed; a preshared key alone says the same of the private key box', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED));
  await verifiedLabel(page).waitFor();
  await privateBox(page).fill(OTHER_PRIVATE);
  assert.equal(await verifiedLabel(page).count(), 0);
  assert.equal(await applyButton(page).isEnabled(), false);
  assert.deepEqual(await underPreshared(page).allInnerTexts(), [words.bothKeys]);
  assert.deepEqual(await underPrivate(page).allInnerTexts(), []);
  await presharedBox(page).fill(PRESHARED);
  assert.equal(await applyButton(page).isEnabled(), true);
  await privateBox(page).fill('');
  assert.deepEqual(await underPrivate(page).allInnerTexts(), [words.bothKeys]);
});

// --- 5. Home's refusals --------------------------------------------------------------------------------------------

drive('a key home refuses is said under its own box, and the line goes when either key box or the provider changes; nothing is stored', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED));
  await privateBox(page).fill(OTHER_PRIVATE);
  await presharedBox(page).fill('not a key');
  await applyButton(page).click();
  await until(async () => (await underPreshared(page).allInnerTexts()).includes(words.keyErrors.preshared_key_invalid));
  assert.deepEqual(await underPreshared(page).allInnerTexts(), [words.keyErrors.preshared_key_invalid]);
  await privateBox(page).fill(PRIVATE);
  assert.deepEqual(await underPreshared(page).allInnerTexts(), [], 'the other box changed: the line went');
  await privateBox(page).fill('not a key either');
  await presharedBox(page).fill(PRESHARED);
  await applyButton(page).click();
  await until(async () => (await underPrivate(page).allInnerTexts()).includes(words.keyErrors.private_key_invalid));
  await providerList(page).selectOption('windscribe');
  assert.deepEqual(await underPrivate(page).allInnerTexts(), [], 'the provider changed: the line went');
  assert.equal(home.stored, 0);
  assert.deepEqual(home.settings.vpn, AIRVPN);
});

drive('NordVPN refusing the token says so under the token box; NordVPN not answering is said in its own words, never as a refused token', async (own) => {
  let nord = 'refused';
  const { page, home } = own(await openForm(NORD_STORED, { nord: () => nord }));
  await tokenBox(page).fill('f'.repeat(64));
  await applyButton(page).click();
  await said(page, words.invalid).waitFor();
  nord = 'unreachable';
  await applyButton(page).click();
  await said(page, words.nordUnreachable).waitFor();
  assert.equal(await said(page, words.invalid).count(), 0);
  assert.equal(home.stored, 0);
  assert.ok(home.secrets.nordvpnToken === TOKEN, 'the stored token is untouched');
});

/**
 * The first copy of a NordVPN request reaches home, which waits for NordVPN (until `release()`), and the page's
 * connection is cut; every later copy goes to home, where NordVPN does not answer (503 nordvpn_unreachable). With
 * `holdSecond`, the second copy is held on its way until `second()` lets it go.
 */
async function firstCopyWaitsAtHome(stored, { holdSecond = false } = {}) {
  let release;
  const first = new Promise((r) => (release = r));
  let calls = 0;
  const h = await openForm(stored, { clock: true, nord: () => (++calls === 1 ? first : 'unreachable') });
  let n = 0;
  let letSecond;
  const gate = new Promise((r) => (letSecond = r));
  await h.page.route('**/api/vpn/use', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    n++;
    if (n === 1) {
      route.fetch().catch(() => {});
      await until(() => calls === 1);
      return route.abort('connectionreset').catch(() => {});
    }
    if (n === 2 && holdSecond) await gate;
    return route.fallback().catch(() => {});
  });
  return { ...h, release: () => release('ok'), second: () => letSecond(), calls: () => calls };
}

drive('the same request again refused "NordVPN did not answer" while the first copy still waits for NordVPN at home: the form says only that it is not known, and the read that shows the first copy stored closes it', async (own) => {
  const h = own(await firstCopyWaitsAtHome(NORD_STORED));
  const { page, home, net } = h;
  await tokenBox(page).fill('f'.repeat(64));
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await applyButton(page).click();
  await until(() => h.calls() === 2);
  await aMoment();
  assert.equal(net.uses().length, 2);
  assert.equal(net.uses()[1].tag, net.uses()[0].tag, 'the very same request');
  assert.equal(await said(page, words.nordUnreachable).count(), 0, 'NordVPN not answering this copy says nothing of the first copy, which still waits');
  assert.equal(await said(page, en.updates.noAnswer).count(), 1, 'the "not known" line stands alone');
  // Home stores the first copy; the next read shows its tag.
  h.release();
  await until(() => home.stored === 1);
  await page.clock.fastForward(10_000);
  await until(async () => (await applyButton(page).count()) === 0);
  await applied(page).waitFor();
  assert.equal(await rowName(page), 'NordVPN');
  assert.equal(await said(page, words.nordUnreachable).count(), 0);
});

drive('the same request again refused "NordVPN did not answer" while Settings was left: nothing is kept for the row, and once the first copy is stored the row says nothing untrue', async (own) => {
  const h = own(await firstCopyWaitsAtHome(NORD_STORED, { holdSecond: true }));
  const { page, home } = h;
  await tokenBox(page).fill('f'.repeat(64));
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await applyButton(page).click();
  await said(page, words.waiting).waitFor();
  // Settings is left; the copy sent again is refused, then home stores the first copy and a read shows it.
  await toHome(page);
  h.second();
  await until(() => h.calls() === 2);
  await aMoment();
  h.release();
  await until(() => home.stored === 1);
  await page.clock.fastForward(10_000);
  await aMoment();
  await toSettings(page);
  await said(page, en.settings.vpnProvider).first().waitFor();
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await rowName(page), 'NordVPN');
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 0);
  assert.equal(await said(page, words.nordUnreachable).count(), 0, 'never "nothing was changed": the first copy was stored');
});

drive('the same request again refused "NordVPN did not answer" while Settings was left, and still not known: the row says only that it is not known', async (own) => {
  const h = own(await firstCopyWaitsAtHome(NORD_STORED, { holdSecond: true }));
  const { page } = h;
  await tokenBox(page).fill('f'.repeat(64));
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await applyButton(page).click();
  await said(page, words.waiting).waitFor();
  await leaveAndComeBack(page);
  h.second();
  await until(() => h.calls() === 2);
  await aMoment();
  assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnUnknown], 'only "not known" under the row');
  assert.equal(await said(page, words.nordUnreachable).count(), 0);
  h.release();
});

drive('the same request again refused for what it holds (a token NordVPN refused) speaks for both copies: the form says so', async (own) => {
  let nord = 'refused';
  const { page, home, net } = own(await openForm(NORD_STORED, { clock: true, nord: () => nord }));
  await tokenBox(page).fill('f'.repeat(64));
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await applyButton(page).click();
  await said(page, words.invalid).waitFor();
  assert.equal(net.uses().length, 2);
  assert.equal(net.uses()[1].tag, net.uses()[0].tag, 'the very same request');
  assert.equal(home.stored, 0);
  nord = 'ok';
});

drive('changed from somewhere else: the form shows what is stored, with empty boxes, says so, and the next Apply goes through', async (own) => {
  const { page, elsewhere, home } = own(await openForm(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  elsewhere(PROTON, 'other:protonvpn');
  await applyButton(page).click();
  await said(page, words.changed).waitFor();
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the draft is what is stored now');
  assert.equal(await privateBox(page).inputValue(), '');
  assert.equal(await uploadLine(page).count(), 0, 'the file\'s line went with its draft');
  assert.equal(home.stored, 0);
  await applyButton(page).click();
  await applied(page).waitFor();
  assert.equal(home.stored, 1);
  assert.equal(await rowName(page), 'Proton VPN');
});

drive('"key missing": the read shows the key is not stored, and the provider\'s boxes must be filled; any other refusal says home could not do it', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED));
  await firstUse(page, { status: 409, error: 'key_missing' });
  // What the read after it shows: the key is not stored any more (another device, a page from before).
  home.keyFor = null;
  await applyButton(page).click();
  await until(async () => !(await applyButton(page).isEnabled()) && (await verifiedLabel(page).count()) === 0);
  assert.equal(await applyButton(page).isEnabled(), false, 'the boxes must be filled');
  await page.unroute('**/api/vpn/use');
  await firstUse(page, { status: 400, error: 'provider_required' });
  await privateBox(page).fill(PRIVATE);
  await presharedBox(page).fill(PRESHARED);
  await applyButton(page).click();
  await said(page, en.settings.vpnNotDone).waitFor();
  assert.equal(home.stored, 0);
});

// --- 6. No answer --------------------------------------------------------------------------------------------------

for (const way of ['cut', 'took-cut', 'took-502', '502-body', 'hold']) {
  for (const kind of ['choice', 'key']) {
    drive(`no answer (${way}) to a change of the ${kind}: the form stays and says so, and Apply sends the very same request again, answered as one`, async (own) => {
      const { page, net, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
      if (kind === 'choice') {
        await providerList(page).selectOption('mullvad');
        await upload(page, 'mullvad.conf', MULLVAD_FILE);
      } else {
        await upload(page, 'airvpn.conf', airvpnFile(OTHER_PRIVATE));
      }
      await said(page, words.conf.read).waitFor();
      const first = await firstUse(page, way);
      await applyButton(page).click();
      if (way === 'hold') {
        await said(page, words.waiting).waitFor();
        await page.clock.fastForward(30_000);
      }
      await said(page, en.updates.noAnswer).waitFor();
      assert.equal(await rowName(page), null, 'the form stays open');
      assert.equal(await said(page, en.settings.vpnDraft).count(), 0, 'no draft line next to the no-answer line');
      assert.equal(await applyButton(page).isEnabled(), true);
      await applyButton(page).click();
      await applied(page).waitFor();
      const [one, two] = net.uses();
      assert.deepEqual(two, one, 'the very same request: same tag, same "on", same body');
      assert.equal(home.stored, 1, 'stored once');
      assert.equal(await rowName(page), kind === 'choice' ? 'Mullvad' : 'AirVPN');
      first.release();
    });
  }
}

drive('after no answer, a changed draft turns Apply off until it is known; a read that shows the request\'s tag closes the form as answered', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await upload(page, 'airvpn.conf', airvpnFile(OTHER_PRIVATE));
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await presharedBox(page).fill(`${'F'.repeat(43)}=`);
  assert.equal(await applyButton(page).isEnabled(), false, 'not the same request');
  await page.clock.fastForward(10_000);
  await applied(page).waitFor();
  assert.equal(await rowName(page), 'AirVPN');
  assert.equal(home.stored, 1);
});

drive('after no answer, a read before 20 seconds that shows another tag decides nothing; one after them says the change was not saved, and Apply is a new request', async (own) => {
  const { page, net, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  const reads = net.reads();
  await page.clock.fastForward(10_000);
  await until(() => net.reads() > reads);
  await aMoment();
  assert.equal(await said(page, en.settings.vpnNotSaved).count(), 0, 'decides nothing yet');
  assert.equal(await said(page, en.updates.noAnswer).count(), 1);
  await page.clock.fastForward(10_000);
  await said(page, en.settings.vpnNotSaved).waitFor();
  assert.equal(await said(page, en.updates.noAnswer).count(), 0);
  await applyButton(page).click();
  await applied(page).waitFor();
  const [one, two] = net.uses();
  assert.notEqual(two.tag, one.tag, 'a new request');
  assert.equal(two.on, START);
  assert.equal(home.stored, 1);
});

drive('Close after no answer: the row says it is not known, Change and the picker are off, and then the row shows the truth (taken or not)', async (own) => {
  for (const way of ['cut', 'took-cut']) {
    const { page } = own(await openForm({ ...NORD_STORED }, { clock: true }));
    await tokenBox(page).fill('f'.repeat(64));
    await card(page, words.other).click();
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    await firstUse(page, way);
    await applyButton(page).click();
    await said(page, en.updates.noAnswer).waitFor();
    await closeButton(page).click();
    await said(page, en.settings.vpnUnknown).waitFor();
    assert.equal(await rowName(page), 'NordVPN');
    assert.equal(await changeButton(page).isEnabled(), false);
    assert.equal(await countryPicker(page).isEnabled(), false);
    await page.clock.fastForward(10_000);
    if (way === 'cut') {
      await aMoment();
      assert.equal(await said(page, en.settings.vpnUnknown).count(), 1, 'a read before the 20 seconds decides nothing');
      await page.clock.fastForward(10_000);
      await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
      assert.equal(await rowName(page), 'NordVPN');
      assert.equal(await applied(page).count(), 0);
    } else {
      await applied(page).waitFor();
      assert.equal(await rowName(page), 'Mullvad');
    }
    assert.equal(await changeButton(page).isEnabled(), true);
  }
});

drive('a form request with no answer, Close, decided "not taken" by a read: the row says the last change was not saved, once', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await closeButton(page).click();
  await said(page, en.settings.vpnUnknown).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
  await said(page, en.settings.vpnLastNotSaved).waitFor();
  assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastNotSaved], 'said under the row');
  assert.equal(await rowName(page), 'AirVPN');
  assert.equal(home.stored, 0);
  // Once: Change then Close do not bring it back, nor does a later visit.
  await changeButton(page).click();
  await closeButton(page).click();
  await aMoment();
  assert.equal(await said(page, en.settings.vpnLastNotSaved).count(), 0, 'not again after Change and Close');
  await leaveAndComeBack(page);
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await said(page, en.settings.vpnLastNotSaved).count(), 0, 'not again on a later visit');
});

drive('a form request with no answer decided "not taken" while Settings was left: the row says the last change was not saved when Settings is opened next, an hour later too', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await toHome(page);
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(3_600_000);
  await toSettings(page);
  await until(() => changeButton(page).isEnabled());
  await said(page, en.settings.vpnLastNotSaved).waitFor();
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 0);
  assert.equal(await rowName(page), 'AirVPN');
});

drive('the wizard: a request decided "not taken" while another step was on the screen is said once when the VPN step is entered again', async (own) => {
  const { page, net } = own(await openWizard(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await nextButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await backButton(page).click();
  await said(page, en.setup.devices.title).first().waitFor();
  // Decided while the step before is on the screen.
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await aMoment();
  await nextButton(page).click();
  await said(page, words.title).waitFor();
  await said(page, words.notSavedChoose).waitFor();
  assert.equal(await said(page, words.notSaved).count(), 0, 'not "press Next again": the step shows what is stored');
  assert.equal(await said(page, en.updates.noAnswer).count(), 0);
  assert.equal(await providerList(page).inputValue(), 'airvpn', 'the step shows what is stored');
  // Once: Back and the step entered again say nothing more.
  await backButton(page).click();
  await said(page, en.setup.devices.title).first().waitFor();
  await nextButton(page).click();
  await said(page, words.title).waitFor();
  await aMoment();
  assert.equal(await said(page, words.notSavedChoose).count(), 0, 'said once');
  assert.equal(net.uses().length, 1);
});

// The form and the wizard's step tell the picture they are on the screen (`attach`): a decision they say themselves is
// not kept for the row, nor said again when the step is entered again (the page checker's K70p and K70w).
drive('a "not taken" decided while the form is open is said by the form, and not again under the row after Close', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await said(page, en.settings.vpnNotSaved).waitFor();
  await closeButton(page).click();
  await aMoment();
  assert.deepEqual(await rowLine(page).allInnerTexts(), [], 'said by the form already: not again under the row');
  assert.equal(await said(page, en.settings.vpnLastNotSaved).count(), 0);
});

drive('the wizard: a "not taken" decided while the VPN step is on the screen is said there, and not again when the step is entered again', async (own) => {
  const { page } = own(await openWizard(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await nextButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await said(page, words.notSaved).waitFor();
  await backButton(page).click();
  await said(page, en.setup.devices.title).first().waitFor();
  await nextButton(page).click();
  await said(page, words.title).waitFor();
  await aMoment();
  assert.equal(await said(page, words.notSavedChoose).count(), 0, 'said once');
  assert.equal(await said(page, words.notSaved).count(), 0, 'said once');
});

// A "changed" decided by a read while no card of its kind is on the screen: another device wrote while it was not known
// whether home took his request (home may have dropped it, or stored it before the other write). Kept with the picture
// as a "not taken" is, and said once (13.3, the table of endings).
for (const [took, where] of [['cut', 'closed'], ['cut', 'left'], ['cut', 'reload'], ['took-cut', 'closed'], ['took-cut', 'left'], ['took-cut', 'reload']]) {
  const tookIt = took === 'took-cut' ? 'that home took' : 'that home never got';
  drive(`a form request with no answer ${tookIt}, then another device wrote, decided with the form gone (${where}): the row says the VPN settings were changed meanwhile, once`, async (own) => {
    const { page, home, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: true }));
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    await firstUse(page, took);
    await applyButton(page).click();
    await said(page, en.updates.noAnswer).waitFor();
    if (where === 'closed') await closeButton(page).click();
    if (where === 'left') await toHome(page);
    if (where === 'reload') await page.reload();
    elsewhere(PROTON, 'other:protonvpn');
    await page.clock.fastForward(10_000);
    await aMoment();
    if (where === 'left') {
      await toSettings(page);
      await said(page, en.settings.vpnProvider).first().waitFor();
    }
    await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
    await until(() => changeButton(page).isEnabled());
    await said(page, en.settings.vpnLastChanged).waitFor({ timeout: 5_000 }).catch(() => {});
    assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'said under the row');
    assert.equal(await rowName(page), 'Proton VPN', 'the row shows what is stored');
    assert.equal(home.stored, took === 'took-cut' ? 1 : 0);
    assert.equal(await said(page, en.settings.vpnLastNotSaved).count(), 0, 'never "not saved": whether it was is not known');
    // Once: Change then Close do not bring it back, nor does a later visit.
    await changeButton(page).click();
    await closeButton(page).click();
    await aMoment();
    assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'not again after Change and Close');
    await leaveAndComeBack(page);
    await until(() => changeButton(page).isEnabled());
    await aMoment();
    assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'not again on a later visit');
  });
}

for (const reload of [false, true]) {
  drive(`a pick with no answer, then another device wrote, decided while Settings was left${reload ? ' (after a reload)' : ''}: the row says the VPN settings were changed meanwhile, once`, async (own) => {
    const { page, home, elsewhere } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
    await until(() => countryPicker(page).isEnabled());
    await firstUse(page, 'cut');
    await countryPicker(page).selectOption('Israel');
    await said(page, en.updates.noAnswer).waitFor();
    if (reload) await page.reload();
    await toHome(page);
    elsewhere({ provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Geneva' });
    await page.clock.fastForward(10_000);
    await aMoment();
    await page.clock.fastForward(10_000);
    await aMoment();
    await toSettings(page);
    await said(page, en.settings.vpnProvider).first().waitFor();
    await until(() => changeButton(page).isEnabled());
    await said(page, en.settings.vpnLastChanged).waitFor({ timeout: 5_000 }).catch(() => {});
    assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'said under the row');
    assert.equal(await said(page, en.settings.vpnPlaceNotSaved).count(), 0);
    assert.equal(home.settings.vpn.serverCity, 'Geneva');
    await leaveAndComeBack(page);
    await until(() => changeButton(page).isEnabled());
    await aMoment();
    assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'said once');
  });
}

for (const reload of [false, true]) {
  drive(`the wizard: a request with no answer, then another device wrote, decided while another step was on the screen${reload ? ' (after a reload)' : ''}: the VPN step says the settings changed meanwhile, once`, async (own) => {
    const { page, net, elsewhere } = own(await openWizard(AIRVPN_STORED, { clock: true }));
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    await firstUse(page, 'cut');
    await nextButton(page).click();
    await said(page, en.updates.noAnswer).waitFor();
    if (reload) {
      await page.reload();
      await said(page, en.setup.welcome.title).first().waitFor();
    } else {
      await backButton(page).click();
      await said(page, en.setup.devices.title).first().waitFor();
    }
    elsewhere(PROTON, 'other:protonvpn');
    // Decided while that step is on the screen.
    await page.clock.fastForward(10_000);
    await aMoment();
    const steps = reload ? [en.setup.welcome.title, en.setup.disk.title, en.setup.devices.title] : [en.setup.devices.title];
    for (const title of steps) {
      await said(page, title).first().waitFor();
      await nextButton(page).click();
    }
    await said(page, words.title).waitFor();
    await said(page, words.changedUnknown).waitFor({ timeout: 5_000 }).catch(() => {});
    assert.equal(await said(page, words.changedUnknown).count(), 1, 'the settings changed meanwhile');
    assert.equal(await said(page, words.notSavedChoose).count(), 0, 'never "not saved": whether it was is not known');
    assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the step shows what is stored');
    // Once: Back and the step entered again say nothing more.
    await backButton(page).click();
    await said(page, en.setup.devices.title).first().waitFor();
    await nextButton(page).click();
    await said(page, words.title).waitFor();
    await aMoment();
    assert.equal(await said(page, words.changedUnknown).count(), 0, 'said once');
    assert.equal(net.uses().length, 1);
  });
}

// --- 7. The picture outlives leaving Settings ---------------------------------------------------------------------

drive('a request with no answer, then Home and back to Settings: "not known" still stands until a read decides', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await toHome(page);
  await toSettings(page);
  // The read made as Settings opens comes before the 20 seconds: it decides nothing.
  await said(page, en.settings.vpnUnknown).waitFor();
  await aMoment();
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 1);
  assert.equal(await rowName(page), 'AirVPN');
  assert.equal(await changeButton(page).isEnabled(), false);
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
  assert.equal(await rowName(page), 'AirVPN', 'home did not take it');
  assert.equal(await changeButton(page).isEnabled(), true);
});

// --- 8. Taps in one go ---------------------------------------------------------------------------------------------

/** Taps buttons by their text in one task, before the screen is drawn again. */
async function tapsInOneGo(page, labels) {
  await page.evaluate((labels) => {
    for (const label of labels) [...document.querySelectorAll('button')].find((b) => b.textContent === label).click();
  }, labels);
}

drive('two taps on Apply before the screen is drawn again send one request; Apply and Close in one go leave the form open while it is out', async (own) => {
  const { page, net, home } = own(await openForm(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  const held = await firstUse(page, 'hold');
  await tapsInOneGo(page, [en.settings.vpnApply, en.settings.vpnApply, en.settings.close]);
  await said(page, words.waiting).waitFor();
  assert.equal(await rowName(page), null, 'Close did nothing while the request is out');
  assert.equal(await closeButton(page).isEnabled(), false);
  held.release();
  await applied(page).waitFor();
  await aMoment();
  assert.equal(net.uses().length, 1);
  assert.equal(home.stored, 1);
});

// --- 9. The country picker -----------------------------------------------------------------------------------------

drive('the country picker sends one request with a place only, says it waits, keeps Change off meanwhile, and is off while the form is open', async (own) => {
  const { page, net, home } = own(await openHome('/settings', NORD_STORED));
  await until(() => countryPicker(page).isEnabled());
  const held = await firstUse(page, 'hold');
  await countryPicker(page).selectOption('Israel');
  await said(page, words.waiting).waitFor();
  assert.equal(await changeButton(page).isEnabled(), false);
  assert.equal(await countryPicker(page).isEnabled(), false);
  held.release();
  await applied(page).waitFor();
  assert.deepEqual(net.writes().map((w) => w.path), ['/api/vpn/use'], 'no other request');
  const [body] = net.uses();
  assert.deepEqual(Object.keys(body).sort(), ['on', 'place', 'tag']);
  assert.deepEqual(body.place, { serverCountries: 'Israel' });
  assert.deepEqual(home.settings.vpn, { provider: 'nordvpn', serverCountries: 'Israel' }, 'the city of the country before went');
  await changeButton(page).click();
  assert.equal(await countryPicker(page).isEnabled(), false, 'off while the form is open');
});

drive('the picker on a stale tag: its own "changed" line, and the row shows what is stored; a provider without its key gets no picker and the "key not stored" line', async (own) => {
  const { page, elsewhere, home } = own(await openHome('/settings', NORD_STORED));
  await until(() => countryPicker(page).isEnabled());
  elsewhere({ provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Geneva' });
  await countryPicker(page).selectOption('Israel');
  await said(page, en.settings.vpnChangedElsewhere).waitFor();
  assert.equal(await page.locator('select').filter({ has: page.locator('option[value="Geneva"]') }).inputValue(), 'Geneva', 'the row shows what is stored');
  assert.equal(home.stored, 0);
  const other = own(await openHome('/settings', { ...NORD_STORED, keyFor: 'unknown' }));
  await said(other.page, en.settings.vpnNoKey).waitFor();
  assert.equal(await countryPicker(other.page).count(), 0, 'no picker');
});

// --- 10. The wizard ------------------------------------------------------------------------------------------------

drive('the wizard on a first install: Next sends one request with apply false and goes on when it is answered; nothing starts the engines', async (own) => {
  for (const kind of ['nordvpn', 'proton', 'none']) {
    const { page, net, home } = own(await openWizard({ vpn: { provider: null }, tag: null }, { phase: 'idle' }));
    assert.equal(await nextButton(page).isEnabled(), false);
    if (kind === 'nordvpn') {
      await card(page, words.nordvpn).click();
      await tokenBox(page).fill(TOKEN);
    } else if (kind === 'proton') {
      await card(page, words.other).click();
      await upload(page, 'proton.conf', PROTON_FILE);
      await said(page, words.conf.readCountry.replace('{{country}}', 'Netherlands')).waitFor();
    } else {
      await card(page, words.none).click();
      assert.equal(await nextButton(page).isEnabled(), false, '"no VPN" needs its tick');
      await said(page, words.noneConfirm).click();
    }
    await said(page, words.draft).waitFor();
    await nextButton(page).click();
    await said(page, en.setup.tmdb.title).waitFor();
    const uses = net.uses();
    assert.equal(uses.length, 1);
    assert.equal(uses[0].apply, false);
    assert.equal(uses[0].on, null);
    assert.equal(home.stored, 1);
    assert.equal(home.starts, 0, 'the engines step starts them');
    assert.equal(home.settings.vpn.provider, kind === 'proton' ? 'other' : kind);
    assert.deepEqual(net.writes().filter((w) => w.path !== '/api/vpn/use' && w.path !== '/api/app/log'), [], 'nothing else');
  }
});

drive('the wizard: a refusal and no answer stay on the step, Back is off while Next is out, and the step entered again and left unchanged sends nothing', async (own) => {
  const { page, net, home } = own(await openWizard(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await privateBox(page).fill('not a key');
  await nextButton(page).click();
  await said(page, words.keyErrors.private_key_invalid).waitFor();
  assert.equal(await said(page, en.setup.tmdb.title).count(), 0);
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  const held = await firstUse(page, 'hold');
  await nextButton(page).click();
  await said(page, words.waiting).waitFor();
  assert.equal(await backInFooter(page).isDisabled(), true, 'Back is off while Next is out');
  assert.equal(await nextButton(page).isEnabled(), false);
  held.release();
  await said(page, en.setup.tmdb.title).waitFor();
  assert.equal(home.stored, 1);
  await backButton(page).click();
  await said(page, words.title).waitFor();
  await verifiedLabel(page).waitFor();
  const before = net.uses().length;
  await nextButton(page).click();
  await said(page, en.setup.tmdb.title).waitFor();
  assert.equal(net.uses().length, before, 'unchanged: nothing sent');
  // No answer stays on the step.
  await backButton(page).click();
  await said(page, words.title).waitFor();
  await providerList(page).selectOption('ivpn');
  await privateBox(page).fill(PRIVATE);
  await firstUse(page, 'cut');
  await nextButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  assert.equal(await said(page, en.setup.tmdb.title).count(), 0);
  assert.equal(await nextButton(page).isEnabled(), true, 'the same request again');
});

// --- 11. Late answers ----------------------------------------------------------------------------------------------

drive('the answer of another setting\'s change arriving after Apply\'s does not take the row back; a VPN read begun before an Apply and answered after it writes nothing', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
  // A select of the Settings page whose answer (home's settings with AirVPN) comes after the VPN request's.
  let open;
  const gate = new Promise((r) => (open = r));
  let first = true;
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PATCH' || !first) return route.fallback();
    first = false;
    const resp = await route.fetch();
    await gate;
    await route.fulfill({ response: resp }).catch(() => {});
  });
  await page.locator('select').filter({ has: page.locator('option[value="he"]') }).nth(1).selectOption('en');
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  // The read 10 seconds on: home answers it now (AirVPN, its tag), the page is told after the Apply below.
  const reads = await holdReads(page);
  await page.clock.fastForward(10_000);
  await until(() => reads.held() > 0);
  await applyButton(page).click();
  await applied(page).waitFor();
  assert.equal(await rowName(page), 'Mullvad');
  open();
  reads.release();
  await aMoment();
  assert.equal(await rowName(page), 'Mullvad', 'neither late answer took the row back');
  assert.equal(await applied(page).count(), 1);
  assert.equal(home.stored, 1);
});

// --- 12. Files -----------------------------------------------------------------------------------------------------

drive('a Proton file while AirVPN is chosen makes the draft Proton\'s with its country and keys, sends nothing, and Apply sends Proton\'s whole pair', async (own) => {
  const { page, net, home } = own(await openForm(AIRVPN_STORED));
  await upload(page, 'proton.conf', PROTON_FILE);
  await said(page, words.conf.readCountry.replace('{{country}}', 'Netherlands')).waitFor();
  assert.equal(await providerList(page).inputValue(), 'protonvpn');
  await aMoment();
  assert.deepEqual(net.writes(), []);
  await applyButton(page).click();
  await applied(page).waitFor();
  const [body] = net.uses();
  assert.deepEqual(body.vpn, PROTON);
  assert.ok(body.wireguardPrivateKey === PRIVATE);
  assert.equal(body.wireguardAddresses, '10.2.0.2/32');
  assert.ok(!('wireguardPresharedKey' in body), 'Proton takes no preshared key');
  assert.equal(home.keyFor, 'other:protonvpn');
});

drive('two files picked one after the other: only the newer fills the draft, however slowly the first is read', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED));
  // The first file is read slowly (a phone reading it from cloud storage).
  await page.evaluate(() => {
    const text = File.prototype.text;
    File.prototype.text = function () {
      return this.name === 'slow.conf' ? new Promise((r) => setTimeout(() => r(text.call(this)), 800)) : text.call(this);
    };
  });
  await upload(page, 'slow.conf', PROTON_FILE);
  await upload(page, 'airvpn.conf', airvpnFile(OTHER_PRIVATE));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await providerList(page).inputValue(), 'airvpn');
  assert.ok((await privateBox(page).inputValue()) === OTHER_PRIVATE, 'the newer file\'s key');
  assert.deepEqual(await uploadLine(page).allInnerTexts(), [words.conf.read]);
});

/** Holds every file the page reads until `release()` (a phone reading a file slowly from cloud storage). */
async function slowFiles(page) {
  await page.evaluate(() => {
    const text = File.prototype.text;
    window.__heldFiles = [];
    File.prototype.text = function () {
      return new Promise((r) => window.__heldFiles.push(() => r(text.call(this))));
    };
  });
  return {
    held: () => page.evaluate(() => window.__heldFiles.length),
    release: () => page.evaluate(() => window.__heldFiles.splice(0).forEach((f) => f())),
  };
}

for (const how of ['refused as stale', 'decided "changed" by a read after no answer']) {
  drive(`a file read that ends after the draft was replaced (${how}) writes nothing: the form goes on showing what is stored, under its "changed" line`, async (own) => {
    const { page, net, home, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: how !== 'refused as stale' }));
    await verifiedLabel(page).waitFor();
    const files = await slowFiles(page);
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await until(async () => (await files.held()) === 1);
    if (how === 'refused as stale') {
      elsewhere(PROTON, 'other:protonvpn');
      await applyButton(page).click();
    } else {
      await firstUse(page, 'cut');
      await applyButton(page).click();
      await said(page, en.updates.noAnswer).waitFor();
      elsewhere(PROTON, 'other:protonvpn');
      await page.clock.fastForward(10_000);
    }
    const line = how === 'refused as stale' ? words.changed : words.changedUnknown;
    await said(page, line).waitFor();
    assert.equal(await providerList(page).inputValue(), 'protonvpn');
    await files.release();
    await aMoment();
    assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the file did not bring back the draft from before');
    assert.equal(await privateBox(page).inputValue(), '', 'nor its key');
    assert.equal(await uploadLine(page).count(), 0, 'nor its line');
    await said(page, line).waitFor();
    assert.equal(net.uses().length, 1);
    assert.deepEqual(home.settings.vpn, PROTON);
  });
}

drive('an edit made while a slow file is being read is kept when the read ends: the provider picked meanwhile stays, and the file fills its boxes', async (own) => {
  const { page, net } = own(await openForm(AIRVPN_STORED));
  await verifiedLabel(page).waitFor();
  const files = await slowFiles(page);
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await until(async () => (await files.held()) === 1);
  // Picked while the file is still being read.
  await providerList(page).selectOption('ivpn');
  await files.release();
  await said(page, words.conf.read).waitFor();
  assert.equal(await providerList(page).inputValue(), 'ivpn', 'the pick made while the file was read stays');
  assert.equal(await privateBox(page).inputValue(), OTHER_PRIVATE, 'the file filled its key');
  assert.equal(await addressBox(page).inputValue(), '10.64.0.2/32');
  assert.deepEqual(net.uses(), [], 'nothing sent');
});

drive('a slow AirVPN file across a refusal as stale: Apply then sends the stored choice on the tag its draft was made on, and AirVPN is never stored over the other device\'s choice', async (own) => {
  const { page, net, home, elsewhere } = own(await openForm(AIRVPN_STORED));
  await verifiedLabel(page).waitFor();
  const files = await slowFiles(page);
  await upload(page, 'airvpn.conf', airvpnFile(OTHER_PRIVATE));
  await until(async () => (await files.held()) === 1);
  elsewhere(PROTON, 'other:protonvpn');
  await applyButton(page).click();
  await said(page, words.changed).waitFor();
  await files.release();
  await aMoment();
  assert.equal(await providerList(page).inputValue(), 'protonvpn');
  await applyButton(page).click();
  await applied(page).waitFor();
  const uses = net.uses();
  assert.deepEqual(uses.map((u) => [u.vpn.otherProvider, u.on]), [['airvpn', START], ['protonvpn', 'other-device-1']], 'each request on the tag its own draft was made on');
  assert.ok(uses.every((u) => !('wireguardPrivateKey' in u)), 'the file\'s key was never sent');
  assert.deepEqual(home.settings.vpn, PROTON);
  assert.equal(home.keyFor, 'other:protonvpn');
});

drive('a read that shows another device\'s write while the form stays open (after "key missing"): the next Apply goes on the draft\'s own tag, is refused, and nothing is stored over that write', async (own) => {
  const { page, net, home, elsewhere } = own(await openForm(AIRVPN_STORED));
  await verifiedLabel(page).waitFor();
  await firstUse(page, { status: 409, error: 'key_missing' });
  // The read that follows the refusal finds another device's choice: the draft stays, made on the tag before.
  elsewhere(PROTON, 'other:protonvpn');
  await applyButton(page).click();
  await until(async () => (await verifiedLabel(page).count()) === 0);
  assert.equal(await providerList(page).inputValue(), 'airvpn', 'the draft stays as it was');
  await privateBox(page).fill(OTHER_PRIVATE);
  await presharedBox(page).fill(PRESHARED);
  await applyButton(page).click();
  await said(page, words.changed).waitFor();
  const uses = net.uses();
  assert.equal(uses.length, 2);
  assert.equal(uses[1].on, START, 'on the tag the draft was made on, never on the newest one the page read');
  assert.deepEqual(home.settings.vpn, PROTON, 'the other device\'s choice stays');
  assert.equal(home.stored, 0);
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the form shows what is stored');
});

drive('a file with no private key changes nothing; a Proton file with port forwarding off and an AirVPN file without its preshared key fill the boxes and say what is missing', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED));
  await upload(page, 'empty.conf', '[Interface]\nAddress = 10.0.0.2/32\n');
  await said(page, words.conf.noKey).waitFor();
  assert.equal(await privateBox(page).inputValue(), '');
  assert.equal(await said(page, en.settings.vpnDraft).count(), 0, 'the draft is unchanged');
  await upload(page, 'proton.conf', PROTON_FILE.replace('= on', '= off'));
  await said(page, words.conf.noPortForwarding).waitFor();
  assert.equal(await providerList(page).inputValue(), 'protonvpn');
  assert.ok((await privateBox(page).inputValue()) === PRIVATE);
  await providerList(page).selectOption('airvpn');
  await upload(page, 'airvpn.conf', airvpnFile().replace(/PresharedKey.*\n/, ''));
  await said(page, words.conf.noPresharedKey).waitFor();
  assert.equal(await presharedBox(page).inputValue(), '');
  await privateBox(page).fill(OTHER_PRIVATE);
  assert.equal(await uploadLine(page).count(), 0, 'a box the file filled changed: its line went');
});

// --- 13. The draft carries the tag it was made on, and is made only from this opening's own read ---------------------

drive('the wizard\'s step entered again after another device wrote starts from what is stored now and sends nothing over it; a draft made before a write is refused as stale and the step shows what is stored', async (own) => {
  const { page, net, home, elsewhere } = own(await openWizard(NORD_STORED));
  await verifiedLabel(page).waitFor();
  await backButton(page).click();
  await said(page, en.setup.devices.title).first().waitFor();
  elsewhere({ provider: 'nordvpn', serverCountries: 'Israel' }, 'nordvpn');
  await nextButton(page).click();
  await said(page, words.title).waitFor();
  await verifiedLabel(page).waitFor();
  await aMoment();
  assert.equal(await said(page, words.draft).count(), 0, 'the draft is what is stored now');
  await nextButton(page).click();
  await said(page, en.setup.tmdb.title).waitFor();
  assert.deepEqual(net.uses(), [], 'nothing sent over the other device\'s choice');
  assert.deepEqual(home.settings.vpn, { provider: 'nordvpn', serverCountries: 'Israel' });
  // Entered once more; the read is in; then another device writes, and the owner changes the draft.
  await backButton(page).click();
  await said(page, words.title).waitFor();
  await verifiedLabel(page).waitFor();
  elsewhere(PROTON_STORED.vpn, 'other:protonvpn');
  await card(page, words.none).click();
  await said(page, words.noneConfirm).click();
  await nextButton(page).click();
  await said(page, words.changed).waitFor();
  assert.equal(await said(page, en.setup.tmdb.title).count(), 0, 'stays on the step');
  assert.equal(net.uses().length, 1);
  assert.equal(net.uses()[0].on, 'other-device-1', 'sent on the tag its draft was made on (this entering\'s read)');
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the step shows what is stored');
  assert.deepEqual(home.settings.vpn, PROTON_STORED.vpn, 'the newer choice stays');
});

drive('the Settings form opened after another device wrote starts from what is stored now, not from the row read before', async (own) => {
  const { page, net, home, elsewhere } = own(await openHome('/settings', AIRVPN_STORED));
  await until(() => changeButton(page).isEnabled());
  elsewhere(PROTON, 'other:protonvpn');
  await changeButton(page).click();
  await until(async () => (await providerList(page).count()) > 0 && (await providerList(page).inputValue()) === 'protonvpn');
  assert.equal(await providerList(page).inputValue(), 'protonvpn');
  assert.equal(await said(page, en.settings.vpnDraft).count(), 0);
  await applyButton(page).click();
  await applied(page).waitFor();
  assert.equal(net.uses()[0].on, 'other-device-1', 'made on the tag this opening read');
  assert.deepEqual(home.settings.vpn, PROTON);
});

drive('after no answer, a read that shows another device\'s tag: the form shows what is stored with the "changed" line, and nothing is sent over it', async (own) => {
  const { page, net, home, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  elsewhere(PROTON, 'other:protonvpn');
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.updates.noAnswer).count()) === 0);
  await aMoment();
  assert.equal(await said(page, words.changed).count(), 0, 'not "so this change was not saved": whether it was is not known');
  await said(page, words.changedUnknown).waitFor();
  assert.equal(await said(page, en.settings.vpnNotSaved).count(), 0, 'not "press Apply again": something else is stored');
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the draft is what is stored now');
  assert.equal(await privateBox(page).inputValue(), '');
  await applyButton(page).click();
  await applied(page).waitFor();
  assert.ok(net.uses().slice(1).every((u) => u.vpn.otherProvider !== 'mullvad'), 'the old draft was never sent again');
  assert.deepEqual(home.settings.vpn, PROTON);
});

drive('home took the request with no answer and then another device wrote: the read that decides it says the settings changed meanwhile, never that this change was not saved', async (own) => {
  const { page, home, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  assert.deepEqual(home.settings.vpn, MULLVAD, 'home stored this change and started it');
  assert.equal(home.starts, 1);
  elsewhere(PROTON, 'other:protonvpn');
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.updates.noAnswer).count()) === 0);
  await aMoment();
  assert.equal(await said(page, words.changed).count(), 0, 'it was saved: the form must not say it was not');
  await said(page, words.changedUnknown).waitFor();
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the form shows what is stored');
});

drive('the same request again, refused as stale after home took the first copy and another device wrote: the form shows what is stored and says the settings changed meanwhile, never that this change was not saved', async (own) => {
  const { page, net, home, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  assert.deepEqual(home.settings.vpn, MULLVAD, 'home stored this change and started it');
  elsewhere(PROTON, 'other:protonvpn');
  // Before the next read: Apply sends the very same request again, and home refuses that copy as stale.
  await applyButton(page).click();
  await until(async () => (await said(page, words.changed).count()) + (await said(page, words.changedUnknown).count()) > 0);
  await aMoment();
  const [first, again] = net.uses();
  assert.equal(again.tag, first.tag, 'the same request again');
  assert.equal(await said(page, words.changed).count(), 0, 'home refused a copy, not his change: not "so this change was not saved"');
  await said(page, words.changedUnknown).waitFor();
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the form shows what is stored');
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 0, 'decided');
});

drive('the wizard: Next again (the same request) refused as stale after home took the first copy and another device wrote says the settings changed meanwhile, never that the choice was not saved', async (own) => {
  const { page, net, home, elsewhere } = own(await openWizard(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await nextButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  assert.deepEqual(home.settings.vpn, MULLVAD);
  elsewhere(PROTON, 'other:protonvpn');
  await nextButton(page).click();
  await until(async () => (await said(page, words.changed).count()) + (await said(page, words.changedUnknown).count()) > 0);
  await aMoment();
  assert.equal(net.uses()[1].tag, net.uses()[0].tag, 'the same request again');
  assert.equal(await said(page, words.changed).count(), 0, 'not "so this change was not saved"');
  await said(page, words.changedUnknown).waitFor();
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the step shows what is stored');
  assert.equal(await said(page, words.title).count(), 1, 'still on the VPN step');
});

drive('the same request again refused as stale after Settings was left: the row says the VPN settings were changed meanwhile, never that nothing was changed', async (own) => {
  const { page, home, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  elsewhere(PROTON, 'other:protonvpn');
  const held = await holdFirstUse(page);
  await applyButton(page).click();
  await said(page, words.waiting).waitFor();
  await leaveAndComeBack(page);
  held.end('home');
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await rowName(page), 'Proton VPN', 'the row shows what is stored');
  assert.equal(await said(page, en.settings.vpnNotDone).count(), 0, 'his change was stored before the other: not "nothing was changed"');
  assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'the settings changed meanwhile: said under the row');
  assert.deepEqual(home.settings.vpn, PROTON);
});

drive('"Change" and a country pick in one go open nothing and send one request; the other way round the form opens and the pick sends nothing', async (own) => {
  /** Taps Change and picks Israel in one task, in this order. */
  const both = (page, changeFirst) =>
    page.evaluate(([label, changeFirst]) => {
      const change = () => [...document.querySelectorAll('button')].find((b) => b.textContent === label).click();
      const pick = () => {
        const sel = [...document.querySelectorAll('select')].find((s) => s.querySelector('option[value="auto"]'));
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'Israel');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if (changeFirst) change(), pick();
      else pick(), change();
    }, [en.settings.vpnChange, changeFirst]);
  const one = own(await openHome('/settings', NORD_STORED));
  await until(() => countryPicker(one.page).isEnabled());
  await both(one.page, false);
  await applied(one.page).waitFor();
  await aMoment();
  assert.equal(await applyButton(one.page).count(), 0, 'the form did not open');
  assert.equal(one.net.uses().length, 1);
  assert.equal(one.home.settings.vpn.serverCountries, 'Israel');
  const two = own(await openHome('/settings', NORD_STORED));
  await until(() => countryPicker(two.page).isEnabled());
  await both(two.page, true);
  await said(two.page, words.none).waitFor();
  await aMoment();
  assert.deepEqual(two.net.uses(), [], 'the pick sent nothing: the form is open');
  assert.equal(two.home.settings.vpn.serverCountries, 'Switzerland');
});

// --- 14. A request that ends while Settings was left: the page's picture handles it ---------------------------------

/** Holds the first POST /api/vpn/use (home has not seen it); `end(answer)` lets it go: 'home' (home answers it) or { status, error }. */
async function holdFirstUse(page) {
  let n = 0;
  let open;
  const gate = new Promise((r) => (open = r));
  await page.route('**/api/vpn/use', async (route) => {
    if (route.request().method() !== 'POST' || ++n > 1) return route.fallback();
    const how = await gate;
    try {
      if (how === 'home') return await route.fallback();
      return await route.fulfill({ status: how.status, contentType: 'application/json', body: JSON.stringify({ error: how.error }) });
    } catch {
      /* the page gave up on it already */
    }
  });
  return { end: (how) => open(how) };
}
/** Home, then Settings again: the card that sent the request is gone, the page's picture is not. */
async function leaveAndComeBack(page) {
  await toHome(page);
  await toSettings(page);
  await said(page, en.settings.vpnProvider).first().waitFor();
}
/** The line under the closed provider row. */
const rowLine = (page) => changeButton(page).locator('xpath=following-sibling::span[1]');

for (const [refusal, line] of [
  [{ status: 503, error: 'nordvpn_unreachable' }, words.nordUnreachable],
  [{ status: 400, error: 'nordvpn_token_invalid' }, words.invalid],
  [{ status: 400, error: 'private_key_invalid' }, words.keyErrors.private_key_invalid],
  [{ status: 400, error: 'preshared_key_invalid' }, words.keyErrors.preshared_key_invalid],
  [{ status: 400, error: 'key_required' }, en.settings.vpnNotDone],
  [{ status: 409, error: 'vpn_changed' }, en.settings.vpnLastChanged],
]) {
  drive(`a refusal (${refusal.error}) that arrives after Settings was left and opened again: Change and the picker come back, and the row says it once`, async (own) => {
    const { page, home } = own(await openForm(NORD_STORED));
    await tokenBox(page).fill('f'.repeat(64));
    const held = await holdFirstUse(page);
    await applyButton(page).click();
    await said(page, words.waiting).waitFor();
    await leaveAndComeBack(page);
    held.end(refusal);
    await until(() => changeButton(page).isEnabled());
    assert.equal(await changeButton(page).isEnabled(), true, 'Change came back');
    assert.equal(await countryPicker(page).isEnabled(), true, 'the picker came back');
    assert.deepEqual(await rowLine(page).allInnerTexts(), [line], 'said under the row');
    assert.equal(home.stored, 0);
    await leaveAndComeBack(page);
    await until(() => changeButton(page).isEnabled());
    await aMoment();
    assert.equal(await said(page, line).count(), 0, 'said once: gone once Settings was left');
  });
}

drive('an Apply answered ok after Settings was left and opened again: the row shows the new choice and says it reconnects, and Change comes back', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { held: [] }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  const held = await holdFirstUse(page);
  await applyButton(page).click();
  await said(page, words.waiting).waitFor();
  await leaveAndComeBack(page);
  held.end('home');
  await applied(page).waitFor();
  assert.equal(await rowName(page), 'Mullvad');
  await until(() => changeButton(page).isEnabled());
  assert.equal(home.stored, 1);
  // Another request of the page begins: the line goes, and that request's own ending is said.
  home.held = ['stop_everything'];
  await countryPicker(page).selectOption('Israel');
  await said(page, en.settings.vpnAppliedLater).waitFor();
  assert.equal(await applied(page).count(), 0, 'the earlier line went');
});

drive('the row says how a request ended once, and only while it is true: no "Reconnecting" an hour later, not again after Change and Close, a refusal an hour later said once', async (own) => {
  const away = async (page, home, how) => {
    const held = await holdFirstUse(page);
    await applyButton(page).click();
    await said(page, words.waiting).waitFor();
    await toHome(page);
    const before = home.uses.length;
    held.end(how);
    await until(() => home.uses.length > before || how !== 'home');
    await page.waitForTimeout(800);
  };
  const back = async (page) => {
    await toSettings(page);
    await until(() => changeButton(page).isEnabled());
    await aMoment();
  };
  const changeAndClose = async (page) => {
    await changeButton(page).click();
    await closeButton(page).click();
    await until(() => changeButton(page).isEnabled());
    await aMoment();
  };
  // Answered ok while he was on Home; back an hour later: the VPN reconnected long ago.
  {
    const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    await away(page, home, 'home');
    assert.equal(home.stored, 1);
    await page.clock.fastForward(3_600_000);
    await back(page);
    assert.equal(await rowName(page), 'Mullvad');
    assert.equal(await applied(page).count(), 0, 'no "Reconnecting" an hour later');
  }
  // Back at once: said; Change then Close does not bring it back.
  {
    const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
    await away(page, home, 'home');
    await back(page);
    assert.equal(await applied(page).count(), 1, 'said within two minutes');
    await changeAndClose(page);
    assert.equal(await applied(page).count(), 0, 'not again after Change and Close');
  }
  // A refusal while he was on Home, back an hour later: said, once.
  {
    const { page, home } = own(await openForm(NORD_STORED, { clock: true }));
    await tokenBox(page).fill('f'.repeat(64));
    await away(page, home, { status: 503, error: 'nordvpn_unreachable' });
    await page.clock.fastForward(3_600_000);
    await back(page);
    assert.equal(await said(page, words.nordUnreachable).count(), 1, 'what happened to his change is said');
    await changeAndClose(page);
    assert.equal(await said(page, words.nordUnreachable).count(), 0, 'once');
  }
});

drive('a country pick answered ok after Settings was left and opened again: the held line under the row', async (own) => {
  const { page, home } = own(await openHome('/settings', { ...NORD_STORED, held: ['stop_everything'] }));
  await until(() => countryPicker(page).isEnabled());
  const held = await holdFirstUse(page);
  await countryPicker(page).selectOption('Israel');
  await said(page, words.waiting).waitFor();
  await leaveAndComeBack(page);
  held.end('home');
  await said(page, en.settings.vpnAppliedLater).waitFor();
  assert.equal(home.settings.vpn.serverCountries, 'Israel');
  await until(() => changeButton(page).isEnabled());
});

drive('a "taken" decided while its card was gone (Settings left): the row shows the stored choice and has no line about a request that was not done', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await toHome(page);
  await page.clock.fastForward(10_000);
  await aMoment();
  await toSettings(page);
  await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(home.stored, 1, 'home took it');
  assert.equal(await rowName(page), 'Mullvad', 'the row shows the stored choice');
  assert.deepEqual((await rowLine(page).allInnerTexts()).filter(Boolean), [], 'no line under the row');
  assert.equal(await said(page, en.settings.vpnNotDone).count(), 0, 'never "nothing was changed"');
});

// --- 15. A reload while home still works on the request ---------------------------------------------------------------

/** Everything the page keeps in the browser's session storage, as text. */
const sessionText = (page) => page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));

drive('a reload while home still waits for NordVPN: the row says "not known", then the new provider once home stored it; only the tag, the time, who sent it and the tag it was made on are kept', async (own) => {
  let nordAnswers;
  const nordWaits = new Promise((r) => (nordAnswers = r));
  const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true, nord: () => nordWaits }));
  await card(page, words.nordvpn).click();
  await tokenBox(page).fill(TOKEN);
  await applyButton(page).click();
  await said(page, words.waiting).waitFor();
  await until(() => home.uses.length === 1);
  const kept = await sessionText(page);
  assert.ok(kept.includes(home.uses[0].tag), 'the tag of the request that is out is kept');
  assert.ok(!kept.includes(TOKEN) && !kept.includes('nordvpn') && !kept.includes('airvpn'), 'never a token or the draft');
  await page.reload();
  await said(page, en.settings.vpnUnknown).waitFor();
  assert.equal(await rowName(page), 'AirVPN');
  assert.equal(await changeButton(page).isEnabled(), false, 'not known: Change is off');
  // Home now has NordVPN's key and stores the request it was still working on.
  nordAnswers('ok');
  await until(() => home.stored === 1);
  await page.clock.fastForward(10_000);
  await applied(page).waitFor();
  assert.equal(await rowName(page), 'NordVPN');
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 0);
  assert.equal(await sessionText(page), '[]', 'decided: nothing kept');
});

drive('a reload after no answer: "not known" stands, and a read past the 20 seconds that shows the stored tag ends it', async (own) => {
  const { page, home } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  const kept = await sessionText(page);
  assert.ok(!kept.includes(OTHER_PRIVATE) && !kept.includes('mullvad'), 'never a key or the draft');
  await page.reload();
  await said(page, en.settings.vpnUnknown).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 1, 'a read before the 20 seconds decides nothing');
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
  assert.equal(await rowName(page), 'AirVPN');
  assert.equal(await changeButton(page).isEnabled(), true);
  assert.equal(home.stored, 0);
});

drive('a request kept hours ago (the app moved the page to home\'s other address and back) is not brought back: Settings opens with Change on at once, the row says nothing about it, and nothing is kept', async (own) => {
  const { page, net } = own(await openHome('/settings', AIRVPN_STORED));
  await until(() => changeButton(page).isEnabled());
  const HOURS_5 = 5 * 3600_000;
  // What a request sent five hours ago left: one home took (its tag is stored), one made on what is stored and never
  // taken, one made before another write.
  for (const [what, entry] of [
    ['taken', { tag: START, on: 'tag-before-0001' }],
    ['not taken', { tag: 'tag-hours-0001', on: START }],
    ['changed meanwhile', { tag: 'tag-hours-0002', on: 'tag-before-0001' }],
  ]) {
    await page.evaluate((k) => sessionStorage.setItem('cineharbor.vpn.request', JSON.stringify(k)), { ...entry, at: null, sent: Date.now() - HOURS_5, who: 'form' });
    const reads = net.reads();
    await page.reload();
    await until(() => net.reads() > reads);
    await until(() => changeButton(page).isEnabled(), 5_000);
    assert.equal(await changeButton(page).isEnabled(), true, `${what}: Change on at once`);
    assert.equal(await rowName(page), 'AirVPN');
    await aMoment();
    for (const line of [en.settings.vpnUnknown, `✓ ${en.settings.vpnApplied}`, en.settings.vpnLastNotSaved, en.settings.vpnLastChanged]) {
      assert.equal(await said(page, line).count(), 0, `${what}: the row says nothing about it ("${line}")`);
    }
    assert.equal(await changeButton(page).isEnabled(), true, `${what}: Change stays on`);
    assert.equal(await sessionText(page), '[]', `${what}: nothing kept`);
  }
});

// --- 16. Close and Apply in one task ----------------------------------------------------------------------------------

drive('Close then Apply in one go: the form closes and nothing is sent; Apply then Close: one request, and the form stays open while it is out', async (own) => {
  const { page, net, home } = own(await openForm(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await tapsInOneGo(page, [en.settings.close, en.settings.vpnApply]);
  await aMoment();
  assert.deepEqual(net.uses(), [], 'after Close nothing is sent');
  assert.equal(await rowName(page), 'AirVPN', 'the form closed');
  assert.equal(home.stored, 0);
  await changeButton(page).click();
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  const held = await firstUse(page, 'hold');
  await tapsInOneGo(page, [en.settings.vpnApply, en.settings.close]);
  await said(page, words.waiting).waitFor();
  assert.equal(await rowName(page), null, 'Close did nothing while the request is out');
  held.release();
  await applied(page).waitFor();
  assert.equal(net.uses().length, 1);
  assert.equal(home.stored, 1);
});

// --- 17. The picker's request with no answer, decided -----------------------------------------------------------------

drive('the picker\'s pick with no answer, decided "not taken" by a read past the 20 seconds: the select shows what is stored and says the location was not saved', async (own) => {
  const { page, home } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
  await until(() => countryPicker(page).isEnabled());
  await firstUse(page, 'cut');
  await countryPicker(page).selectOption('Israel');
  await said(page, en.updates.noAnswer).waitFor();
  await said(page, en.settings.vpnUnknown).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  assert.equal(await said(page, en.settings.vpnPlaceNotSaved).count(), 0, 'a read before the 20 seconds decides nothing');
  await page.clock.fastForward(10_000);
  await said(page, en.settings.vpnPlaceNotSaved).waitFor();
  assert.equal(await countryPicker(page).inputValue(), 'Switzerland');
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 0);
  assert.equal(await countryPicker(page).isEnabled(), true, 'pick it again');
  // Picked again: the line goes with the new request.
  await countryPicker(page).selectOption('Israel');
  await applied(page).waitFor();
  assert.equal(await said(page, en.settings.vpnPlaceNotSaved).count(), 0);
  assert.equal(home.settings.vpn.serverCountries, 'Israel');
});

drive('a pick restored after a reload and decided "not taken" says the picker\'s line: session storage keeps who sent it, with the tag, the time and the tag it was made on only', async (own) => {
  const { page, home } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
  await until(() => countryPicker(page).isEnabled());
  // Home never gets the pick (held on the way for good), and the page is loaded again while it is out.
  await page.route('**/api/vpn/use', () => new Promise(() => {}));
  await countryPicker(page).selectOption('Israel');
  await said(page, words.waiting).waitFor();
  const kept = JSON.parse(JSON.parse(await sessionText(page))[0][1]);
  assert.deepEqual(Object.keys(kept).sort(), ['at', 'on', 'sent', 'tag', 'who']);
  assert.equal(kept.who, 'picker');
  assert.equal(kept.on, START);
  await page.reload();
  await said(page, en.settings.vpnUnknown).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.settings.vpnUnknown).count()) === 0);
  await said(page, en.settings.vpnPlaceNotSaved).waitFor();
  assert.equal(await countryPicker(page).inputValue(), 'Switzerland');
  assert.equal(await said(page, en.settings.vpnLastNotSaved).count(), 0, 'the picker is there: it says it, not the row');
  assert.equal(home.stored, 0);
});

drive('a pick restored after a reload that home took, then another device wrote: the picker says the settings changed meanwhile at once, never that the location was not saved', async (own) => {
  const { page, home, elsewhere } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
  await until(() => countryPicker(page).isEnabled());
  // Home takes the pick; its answer never comes back, and the page is loaded again meanwhile.
  await page.route('**/api/vpn/use', async (route) => {
    await route.fetch();
    await new Promise(() => {});
  });
  await countryPicker(page).selectOption('Israel');
  await said(page, words.waiting).waitFor();
  await until(() => home.stored === 1);
  assert.equal(home.settings.vpn.serverCountries, 'Israel');
  // Another device stores a choice; the page is loaded again before it heard of either.
  elsewhere({ provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Geneva' });
  await page.reload();
  // The reads after the reload, long before the 20 seconds, show another device's tag: decided at once, as without
  // a reload (a page that knew only the request's tag would wait for the 20 seconds and then say "not saved").
  await until(() => changeButton(page).count());
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.settings.vpnPlaceChangedUnknown).count()) > 0, 5_000);
  assert.equal(await said(page, en.settings.vpnPlaceChangedUnknown).count(), 1, 'the settings changed meanwhile');
  assert.equal(await said(page, en.settings.vpnPlaceNotSaved).count(), 0, 'the pick was saved and started: never "not saved"');
  assert.equal(await said(page, en.settings.vpnUnknown).count(), 0);
  assert.equal(await countryPicker(page).inputValue(), 'Switzerland', 'the picker shows what is stored');
});

drive('the wizard reloaded while Next was out, home took it, then another device wrote: the step shows what is stored and says the settings changed meanwhile at once, never "choose it again"', async (own) => {
  const { page, home, elsewhere } = own(await openWizard(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await page.route('**/api/vpn/use', async (route) => {
    await route.fetch();
    await new Promise(() => {});
  });
  await nextButton(page).click();
  await said(page, words.waiting).waitFor();
  await until(() => home.stored === 1);
  assert.deepEqual(home.settings.vpn, MULLVAD);
  // Another device stores a choice; the page is loaded again before it heard of either.
  elsewhere(PROTON, 'other:protonvpn');
  await page.reload();
  for (const title of [en.setup.welcome.title, en.setup.disk.title, en.setup.devices.title]) {
    await said(page, title).first().waitFor();
    await nextButton(page).click();
  }
  await said(page, words.title).waitFor();
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, words.changedUnknown).count()) > 0, 5_000);
  assert.equal(await said(page, words.changedUnknown).count(), 1, 'the settings changed meanwhile');
  assert.equal(await said(page, words.notSavedChoose).count(), 0, 'his choice was saved: never "choose it again"');
  assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the step shows what is stored');
});

drive('the picker\'s pick with no answer while another device stored a choice: the row shows what is stored and the picker says so', async (own) => {
  const { page, elsewhere } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
  await until(() => countryPicker(page).isEnabled());
  await firstUse(page, 'cut');
  await countryPicker(page).selectOption('Israel');
  await said(page, en.updates.noAnswer).waitFor();
  elsewhere({ provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Geneva' });
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.updates.noAnswer).count()) === 0);
  await aMoment();
  assert.equal(await said(page, en.settings.vpnChangedElsewhere).count(), 0, 'not "so this change was not saved": whether it was is not known');
  await said(page, en.settings.vpnPlaceChangedUnknown).waitFor();
  assert.equal(await page.locator('select').filter({ has: page.locator('option[value="Geneva"]') }).inputValue(), 'Geneva');
});

// --- 18. Guards no other test held (the page checker's mutants) -------------------------------------------------------

drive('the answer of another setting\'s change arriving after an Apply does not bring back the page\'s copy of the old choice (the Proton port line)', async (own) => {
  const { page } = own(await openForm(PROTON_STORED, { extra: { '/api/vpn/status': { enabled: true, connected: true, ip: '198.51.100.9', country: 'Netherlands' } } }));
  await said(page, en.settings.portWaiting).waitFor();
  // A select of the Settings page whose answer (home's settings with Proton) comes after the VPN request's.
  let open;
  const gate = new Promise((r) => (open = r));
  let first = true;
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PATCH' || !first) return route.fallback();
    first = false;
    const resp = await route.fetch();
    await gate;
    await route.fulfill({ response: resp }).catch(() => {});
  });
  await page.locator('select').filter({ has: page.locator('option[value="he"]') }).nth(1).selectOption('en');
  await providerList(page).selectOption('airvpn');
  await upload(page, 'airvpn.conf', airvpnFile());
  await said(page, words.conf.read).waitFor();
  await applyButton(page).click();
  await applied(page).waitFor();
  await until(async () => (await said(page, en.settings.portWaiting).count()) === 0);
  assert.equal(await said(page, en.settings.portWaiting).count(), 0, 'AirVPN: no Proton port line');
  open();
  await aMoment();
  await aMoment();
  assert.equal(await said(page, en.settings.portWaiting).count(), 0, 'the late answer did not bring Proton back');
});

drive('Settings opened again: Change stays off until this visit\'s read is in', async (own) => {
  const { page } = own(await openHome('/settings', AIRVPN_STORED));
  await until(() => changeButton(page).isEnabled());
  await toHome(page);
  const reads = await holdReads(page);
  await toSettings(page);
  await until(() => reads.held() > 0);
  await aMoment();
  const on = await changeButton(page).isEnabled();
  reads.release();
  assert.equal(on, false);
  await until(() => changeButton(page).isEnabled());
});

drive('the wizard\'s "not saved" says "press Next again" only while the step shows the choice that was sent; entered again while it was not known, it says to choose it again', async (own) => {
  // Not entered again: the step shows the choice sent, and Next sends it anew.
  {
    const { page } = own(await openWizard(AIRVPN_STORED, { clock: true }));
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    await firstUse(page, 'cut');
    await nextButton(page).click();
    await said(page, en.updates.noAnswer).waitFor();
    await page.clock.fastForward(10_000);
    await aMoment();
    await page.clock.fastForward(10_000);
    await said(page, words.notSaved).waitFor();
    assert.equal(await said(page, words.notSavedChoose).count(), 0);
    assert.equal(await providerList(page).inputValue(), 'mullvad');
  }
  // Back, and the step entered again while it is not known: it shows what is stored, and Next would send nothing.
  const { page, net, home } = own(await openWizard(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await nextButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await backButton(page).click();
  await said(page, en.setup.devices.title).first().waitFor();
  await nextButton(page).click();
  await said(page, words.title).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  // Decided: the no-answer line went.
  await until(async () => (await said(page, en.updates.noAnswer).count()) === 0);
  await aMoment();
  assert.equal(await said(page, words.notSaved).count(), 0, 'not "press Next again": the step no longer shows that choice');
  await said(page, words.notSavedChoose).waitFor();
  assert.equal(await providerList(page).inputValue(), 'airvpn', 'the step shows what is stored');
  assert.equal(net.uses().length, 1);
  assert.deepEqual(home.settings.vpn, AIRVPN);
});

drive('the wizard on a first install reloaded while Next was out: the empty step says the choice was not saved and to choose it again', async (own) => {
  const { page, net } = own(await openWizard({ vpn: { provider: null }, tag: null }, { phase: 'idle', clock: true }));
  await card(page, words.nordvpn).click();
  await tokenBox(page).fill('f'.repeat(64));
  await page.route('**/api/vpn/use', () => new Promise(() => {}));
  await nextButton(page).click();
  await said(page, words.waiting).waitFor();
  await page.reload();
  for (const title of [en.setup.welcome.title, en.setup.disk.title, en.setup.devices.title]) {
    await said(page, title).first().waitFor();
    await nextButton(page).click();
  }
  await said(page, words.title).waitFor();
  await page.clock.fastForward(10_000);
  await aMoment();
  await page.clock.fastForward(10_000);
  await until(async () => (await said(page, en.updates.noAnswer).count()) === 0);
  await aMoment();
  assert.equal(await said(page, words.notSaved).count(), 0, 'not "press Next again": no choice is on the step');
  await said(page, words.notSavedChoose).waitFor();
  assert.equal(await tokenBox(page).count(), 0, 'the step is empty');
  assert.equal(net.uses().length, 1);
});

drive('the wizard: Next twice in one go sends one request, and Back and Next stay off while it is out', async (own) => {
  const { page, net } = own(await openWizard(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  const held = await firstUse(page, 'hold');
  await tapsInOneGo(page, [en.common.next, en.common.next]);
  await said(page, words.waiting).waitFor();
  await aMoment();
  assert.equal(await backInFooter(page).isDisabled(), true, 'Back is off while Next is out');
  assert.equal(await nextButton(page).isEnabled(), false);
  held.release();
  await said(page, en.setup.tmdb.title).waitFor();
  assert.equal(net.uses().length, 1);
});

drive('the wizard: Next then Back in one go sends one request and lands on the next step', async (own) => {
  const { page, net } = own(await openWizard(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  const held = await firstUse(page, 'hold');
  await tapsInOneGo(page, [en.common.next, en.common.back]);
  await said(page, words.waiting).waitFor();
  held.release();
  await said(page, en.setup.tmdb.title).waitFor();
  await aMoment();
  assert.equal(net.uses().length, 1);
  assert.equal(await page.locator('h1').innerText(), en.setup.tmdb.title);
});

drive('the wizard: Back then Next in one go sends nothing and lands on the step before; home keeps what it had', async (own) => {
  const { page, net, home } = own(await openWizard(AIRVPN_STORED, { phase: 'ready' }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await tapsInOneGo(page, [en.common.back, en.common.next]);
  await said(page, en.setup.devices.title).first().waitFor();
  await aMoment();
  assert.deepEqual(net.uses(), [], 'after Back nothing is sent');
  assert.equal(await page.locator('h1').innerText(), en.setup.devices.title);
  assert.deepEqual(home.settings.vpn, AIRVPN);
  assert.equal(home.starts, 0);
});

drive('the wizard: a request with no answer that home took moves the step on when a read shows its tag', async (own) => {
  const { page, home } = own(await openWizard(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'took-cut');
  await nextButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  await page.clock.fastForward(10_000);
  await said(page, en.setup.tmdb.title).waitFor();
  assert.equal(home.stored, 1);
});

drive('while Apply is out the draft line gives way to the waiting line', async (own) => {
  const { page } = own(await openForm(AIRVPN_STORED));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, en.settings.vpnDraft).waitFor();
  const held = await firstUse(page, 'hold');
  await applyButton(page).click();
  await said(page, words.waiting).waitFor();
  assert.equal(await said(page, en.settings.vpnDraft).count(), 0, 'no draft line while it is sent');
  held.release();
  await applied(page).waitFor();
});

// --- 19. "Somebody else changed the VPN meanwhile" is said once, by somebody (13.3, the tables of endings) -----------
// The card that sent the request says it when it is on the screen with the picture that follows; otherwise the row
// says settings.vpnLastChanged, once. The picker is taken away by a picture whose choice offers no place.

/** Waits until a read has decided, the screen is drawn again and Change is back. */
async function settled(page) {
  await until(async () => (await said(page, en.updates.noAnswer).count()) === 0);
  await until(() => changeButton(page).isEnabled());
  await aMoment();
}
/** How often a sentence is on the whole page now. */
const times = async (page, text) => (await page.locator('body').innerText()).split(text).length - 1;
/** Said once: Change then Close, and a later visit, do not bring it back. */
async function notAgain(page, text) {
  await changeButton(page).click();
  await closeButton(page).click();
  await aMoment();
  assert.equal(await said(page, text).count(), 0, 'not again after Change and Close');
  await leaveAndComeBack(page);
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await said(page, text).count(), 0, 'not again on a later visit');
}

for (const [what, vpn, keyFor] of [['"no VPN"', { provider: 'none' }, 'nordvpn'], ['a provider whose key is not stored', MULLVAD, 'nordvpn']]) {
  drive(`a pick with no answer, then another device chose ${what}, decided while Settings is on the screen: the picker goes and the row says the VPN settings were changed meanwhile, once`, async (own) => {
    const { page, elsewhere } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
    await until(() => countryPicker(page).isEnabled());
    await firstUse(page, 'cut');
    await countryPicker(page).selectOption('Israel');
    await said(page, en.updates.noAnswer).waitFor();
    elsewhere(vpn, keyFor);
    await page.clock.fastForward(10_000);
    await settled(page);
    assert.equal(await countryPicker(page).count(), 0, 'the stored choice offers no place: no picker');
    assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'said under the row');
    assert.equal(await times(page, en.settings.vpnLastChanged), 1, 'once on the screen');
    assert.equal(await said(page, en.settings.vpnLastNotSaved).count(), 0);
    await notAgain(page, en.settings.vpnLastChanged);
  });
}

drive('a pick with no answer, then another device chose another city, decided while Settings is on the screen: the picker says so and the row says nothing', async (own) => {
  const { page, elsewhere } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
  await until(() => countryPicker(page).isEnabled());
  await firstUse(page, 'cut');
  await countryPicker(page).selectOption('Israel');
  await said(page, en.updates.noAnswer).waitFor();
  elsewhere({ ...NORD, serverCity: 'Geneva' });
  await page.clock.fastForward(10_000);
  await settled(page);
  await said(page, en.settings.vpnPlaceChangedUnknown).waitFor();
  assert.deepEqual(await rowLine(page).allInnerTexts(), [], 'the picker says it: not the row too');
  await leaveAndComeBack(page);
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'nor on the next visit');
});

for (const [what, vpn, stays] of [['"no VPN"', { provider: 'none' }, false], ['another city', { ...NORD, serverCity: 'Geneva' }, true], ['a provider whose own key is not stored', MULLVAD, false]]) {
  drive(`a pick refused as stale, and the read that follows shows ${what}: ${stays ? 'the picker says it and the row says nothing' : 'the picker goes and the row says the VPN settings were changed meanwhile, once'}`, async (own) => {
    const { page, elsewhere, home } = own(await openHome('/settings', NORD_STORED));
    await until(() => countryPicker(page).isEnabled());
    elsewhere(vpn);
    await countryPicker(page).selectOption('Israel');
    await until(() => changeButton(page).isEnabled());
    await aMoment();
    assert.equal(home.stored, 0);
    if (stays) {
      assert.equal(await said(page, en.settings.vpnChangedElsewhere).count(), 1, 'the picker says it');
      assert.deepEqual(await rowLine(page).allInnerTexts(), [], 'not the row too');
      await leaveAndComeBack(page);
      await until(() => changeButton(page).isEnabled());
      await aMoment();
      assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'nor on the next visit');
    } else {
      assert.equal(await countryPicker(page).count(), 0, 'no picker');
      assert.equal(await said(page, en.settings.vpnChangedElsewhere).count(), 0, 'gone with the picker');
      assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'said under the row');
      assert.equal(await times(page, en.settings.vpnLastChanged), 1);
      await notAgain(page, en.settings.vpnLastChanged);
    }
  });
}

/** Lets the next `n` reads (GET /api/vpn/credentials) fail as an unreachable home does (connection refused). */
async function failReads(page, n) {
  let failed = 0;
  await page.route('**/api/vpn/credentials', (route) => {
    if (route.request().method() !== 'GET' || failed >= n) return route.fallback();
    failed++;
    return route.abort('connectionrefused').catch(() => {});
  });
  return { failed: () => failed };
}

for (const restarting of [false, true]) {
  drive(`a pick refused as stale, and the read that follows fails${restarting ? ' three times (home restarting)' : ''} before one is in that shows "no VPN": the row says meanwhile that it could not read, then that the VPN settings were changed meanwhile, once`, async (own) => {
    const fails = restarting ? 3 : 1;
    const { page, net, home, elsewhere } = own(await openHome('/settings', { ...NORD_STORED, clock: true }));
    await until(() => countryPicker(page).isEnabled());
    elsewhere({ provider: 'none' });
    const reads = await failReads(page, fails);
    await countryPicker(page).selectOption('Israel');
    await until(() => net.uses().length === 1);
    await said(page, en.settings.vpnNoRead).waitFor();
    assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnNoRead], 'meanwhile the row says it could not read');
    assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'not yet');
    for (let i = 0; i < fails; i++) {
      await page.clock.fastForward(10_000);
      await aMoment();
    }
    await until(async () => (await said(page, en.settings.vpnNoRead).count()) === 0);
    await settled(page);
    assert.equal(reads.failed(), fails);
    assert.equal(home.stored, 0);
    assert.equal(await countryPicker(page).count(), 0, 'no picker');
    assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'said under the row');
    assert.equal(await times(page, en.settings.vpnLastChanged), 1, 'once on the screen');
    await notAgain(page, en.settings.vpnLastChanged);
  });
}

drive('a pick refused as the key not stored, when the read that follows takes the picker away: the row\'s own line says the key is not stored, and nothing is kept', async (own) => {
  const { page, home } = own(await openHome('/settings', NORD_STORED));
  await until(() => countryPicker(page).isEnabled());
  // The key is no longer NordVPN's (written without moving the tag, as Core's start may).
  home.keyFor = 'unknown';
  await countryPicker(page).selectOption('Israel');
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await countryPicker(page).count(), 0, 'no picker');
  assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnNoKey], 'the row\'s own line');
  for (const s of [en.settings.vpnNotDone, en.settings.vpnLastChanged, en.settings.vpnLastNotSaved]) assert.equal(await said(page, s).count(), 0);
  await changeButton(page).click();
  await closeButton(page).click();
  await aMoment();
  assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnNoKey], 'still the truth');
});

for (const copy of ['a first copy', 'the same request sent again']) {
  drive(`a request refused as stale after Settings was left (${copy}): the row says the VPN settings were changed meanwhile when Settings is opened next, once, never that nothing was changed`, async (own) => {
    const { page, home, elsewhere, net } = own(await openForm(AIRVPN_STORED, { clock: true }));
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    if (copy !== 'a first copy') {
      await firstUse(page, 'cut');
      await applyButton(page).click();
      await said(page, en.updates.noAnswer).waitFor();
    }
    elsewhere(PROTON, 'other:protonvpn');
    const held = await holdFirstUse(page);
    await applyButton(page).click();
    await said(page, words.waiting).waitFor();
    await toHome(page);
    held.end('home');
    await until(() => net.uses().length === (copy === 'a first copy' ? 1 : 2));
    await aMoment();
    await toSettings(page);
    await said(page, en.settings.vpnProvider).first().waitFor();
    await settled(page);
    if (copy !== 'a first copy') assert.equal(net.uses()[1].tag, net.uses()[0].tag, 'the same request again');
    assert.equal(home.stored, 0);
    assert.equal(await rowName(page), 'Proton VPN', 'the row shows what is stored');
    assert.deepEqual(await rowLine(page).allInnerTexts(), [en.settings.vpnLastChanged], 'said under the row');
    for (const s of [en.settings.vpnNotDone, en.settings.vpnLastNotSaved]) assert.equal(await said(page, s).count(), 0, 'never "nothing was changed" or "not saved"');
    await notAgain(page, en.settings.vpnLastChanged);
  });
}

drive('a "changed" decided while the form is open is said by the form, and not again under the row after Close', async (own) => {
  const { page, elsewhere } = own(await openForm(AIRVPN_STORED, { clock: true }));
  await providerList(page).selectOption('mullvad');
  await upload(page, 'mullvad.conf', MULLVAD_FILE);
  await said(page, words.conf.read).waitFor();
  await firstUse(page, 'cut');
  await applyButton(page).click();
  await said(page, en.updates.noAnswer).waitFor();
  elsewhere(PROTON, 'other:protonvpn');
  await page.clock.fastForward(10_000);
  await said(page, words.changedUnknown).waitFor();
  assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0);
  await closeButton(page).click();
  await aMoment();
  assert.deepEqual(await rowLine(page).allInnerTexts(), [], 'said by the form already: not again under the row');
  await leaveAndComeBack(page);
  await until(() => changeButton(page).isEnabled());
  await aMoment();
  assert.equal(await said(page, en.settings.vpnLastChanged).count(), 0, 'nor on the next visit');
});

for (const when of ['while the step before is on the screen', 'after the VPN step was entered again']) {
  drive(`the wizard: Next refused as stale, and Back before the read that follows is in; that read in ${when}: the VPN step says the settings changed meanwhile, once`, async (own) => {
    const { page, net, elsewhere } = own(await openWizard(AIRVPN_STORED));
    await providerList(page).selectOption('mullvad');
    await upload(page, 'mullvad.conf', MULLVAD_FILE);
    await said(page, words.conf.read).waitFor();
    elsewhere(PROTON, 'other:protonvpn');
    const reads = await holdReads(page);
    await nextButton(page).click();
    // Refused as stale: the read that follows has reached home, and its answer is held back.
    await until(() => reads.held() === 1);
    await backButton(page).click();
    await said(page, en.setup.devices.title).first().waitFor();
    if (when.startsWith('while')) {
      reads.release();
      await aMoment();
    }
    await nextButton(page).click();
    await said(page, words.title).waitFor();
    if (!when.startsWith('while')) reads.release();
    await said(page, words.changedUnknown).waitFor({ timeout: 5_000 }).catch(() => {});
    await aMoment();
    assert.equal(await said(page, words.changedUnknown).count(), 1, 'the settings changed meanwhile');
    assert.equal(await said(page, words.changed).count(), 0);
    assert.equal(await providerList(page).inputValue(), 'protonvpn', 'the step shows what is stored');
    await backButton(page).click();
    await said(page, en.setup.devices.title).first().waitFor();
    await nextButton(page).click();
    await said(page, words.title).waitFor();
    await aMoment();
    assert.equal(await said(page, words.changedUnknown).count(), 0, 'said once');
    assert.equal(net.uses().length, 1);
  });
}
