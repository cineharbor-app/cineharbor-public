// The VPN providers the screens offer (web/src/vpnproviders.ts). CineHarbor connects only over WireGuard, so a
// provider the VPN engine cannot reach over WireGuard can never connect and must not be offered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OTHER_PROVIDERS } from '../../web/src/vpnproviders.ts';

// The providers the VPN engine (gluetun v3.41.3, core/src/stack/versions.ts) checks WireGuard settings for: its
// internal/configuration/settings/wireguard.go. Every other provider is OpenVPN only there.
const ENGINE_WIREGUARD = ['airvpn', 'custom', 'fastestvpn', 'ivpn', 'mullvad', 'nordvpn', 'protonvpn', 'surfshark', 'windscribe'];

test('the list offers no provider the VPN engine cannot reach over WireGuard', () => {
  const offered = OTHER_PROVIDERS.map(([id]) => id);
  assert.deepEqual(offered.filter((id) => !ENGINE_WIREGUARD.includes(id)), []);
  assert.ok(!offered.includes('private internet access') && !offered.includes('cyberghost'));
});

test('settings that still name a provider no longer offered show no provider chosen, so the owner picks another', async () => {
  const { offeredProvider } = await import('../../web/src/vpnproviders.ts');
  assert.equal(offeredProvider('private internet access'), '');
  assert.equal(offeredProvider('cyberghost'), '');
  assert.equal(offeredProvider(undefined), '');
  assert.equal(offeredProvider('airvpn'), 'airvpn');
});

test('only AirVPN and Windscribe ask for a preshared key', async () => {
  const { needsPresharedKey } = await import('../../web/src/vpnproviders.ts');
  assert.deepEqual(OTHER_PROVIDERS.map(([id]) => id).filter(needsPresharedKey).sort(), ['airvpn', 'windscribe']);
  assert.equal(needsPresharedKey(undefined), false);
});

test('the setup guide names no provider the screens no longer offer, and sends AirVPN and Windscribe users to their file', async () => {
  const fs = await import('node:fs');
  const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  for (const doc of ['docs/MAC-SETUP-HE.md', 'docs/ARCHITECTURE.md']) {
    for (const gone of ['Private Internet Access', 'PIA', 'CyberGhost']) assert.ok(!read(doc).includes(gone), `${doc} still names ${gone}`);
  }
  const vpn = read('docs/MAC-SETUP-HE.md').split('### איזה VPN לבחור')[1].split('\n### ')[0];
  const line = vpn.split('\n').find((l) => l.includes('AirVPN'));
  assert.ok(line && line.includes('Windscribe') && line.includes('PresharedKey'), 'AirVPN and Windscribe: upload the file, its three details are read');
});

test('an uploaded file is judged by the provider it is for: a Proton file uploaded while AirVPN is chosen is not asked for a preshared key', async () => {
  const { confLacksPresharedKey } = await import('../../web/src/vpnproviders.ts');
  const proton = { proton: true, presharedKey: null };
  const plain = { proton: false, presharedKey: null };
  const withPsk = { proton: false, presharedKey: `${'B'.repeat(43)}=` };
  assert.equal(confLacksPresharedKey('airvpn', proton), false, 'the file switches the list to Proton, which needs none');
  assert.equal(confLacksPresharedKey('windscribe', proton), false);
  // Its pair: a file that is not Proton's, for AirVPN or Windscribe, without a PresharedKey is still refused.
  assert.equal(confLacksPresharedKey('airvpn', plain), true);
  assert.equal(confLacksPresharedKey('windscribe', plain), true);
  assert.equal(confLacksPresharedKey('airvpn', withPsk), false);
  assert.equal(confLacksPresharedKey('mullvad', plain), false);
  assert.equal(confLacksPresharedKey(undefined, plain), false);
});

test('a key typed over stored AirVPN or Windscribe keys gets its button back, on once both boxes are filled, and the empty box says what is missing', async () => {
  const { keyBoxes } = await import('../../web/src/vpnproviders.ts');
  const K = `${'D'.repeat(43)}=`;
  const stored = { needsPsk: true, hasKey: true, hasPsk: true };
  // Nothing typed: the stored keys show as verified.
  assert.deepEqual(keyBoxes({ ...stored, key: '', psk: '' }), { verified: true, canVerify: false, missing: null });
  // A new private key typed, the preshared key box empty (Core never sends a stored key back).
  assert.deepEqual(keyBoxes({ ...stored, key: K, psk: '' }), { verified: false, canVerify: false, missing: 'psk' });
  assert.deepEqual(keyBoxes({ ...stored, key: '', psk: K }), { verified: false, canVerify: false, missing: 'key' });
  assert.deepEqual(keyBoxes({ ...stored, key: K, psk: K }), { verified: false, canVerify: true, missing: null });
  // Spaces alone are nothing typed.
  assert.equal(keyBoxes({ ...stored, key: '  ', psk: '' }).verified, true);
  // Nothing stored yet: no "replace" sentence; the box's own hint says it is needed.
  assert.deepEqual(keyBoxes({ needsPsk: true, hasKey: false, hasPsk: false, key: K, psk: '' }), { verified: false, canVerify: false, missing: null });
  // A provider without a preshared key: as before, one box.
  assert.deepEqual(keyBoxes({ needsPsk: false, hasKey: true, hasPsk: false, key: '', psk: '' }), { verified: true, canVerify: false, missing: null });
  assert.deepEqual(keyBoxes({ needsPsk: false, hasKey: true, hasPsk: false, key: K, psk: '' }), { verified: false, canVerify: true, missing: null });
});

test('the words say what is true: the upload hint promises provider and country only for Proton files, and the Hebrew list of English names keeps its order', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  assert.equal(en.setup.vpn.conf.hint, 'The keys and the address are read from the file. From a Proton VPN file, the provider and the country too.');
  assert.equal(he.setup.vpn.conf.hint, 'המפתחות והכתובת נקראים מהקובץ. בקובץ של Proton VPN גם הספק והמדינה.');
  // Inside Hebrew, "Proton, Surfshark, Mullvad" split at its commas comes out right to left: one left-to-right piece.
  assert.ok(he.setup.vpn.otherHint.startsWith('⁦Proton, Surfshark, Mullvad⁩'), JSON.stringify(he.setup.vpn.otherHint));
});

test('the guide and the document say Verify checks only the shape of another provider\'s key', async (t) => {
  const fs = await import('node:fs');
  const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const vpn = read('docs/MAC-SETUP-HE.md').split('### איזה VPN לבחור')[1].split('\n### ')[0];
  const first = vpn.trim().split('\n')[0];
  assert.ok(!first.includes('אם הפרטים נכונים'), 'Next turns on "if the details are right" for every option');
  assert.ok(first.includes('WireGuard') && first.includes('מתקין את מנועי ההורדה'), first);
  // (The public copy has the short document, with no section of the form: the guide alone is read there.)
  const doc = read('docs/STATE-MACHINES.md');
  if (/^# .*state machines, in short$/m.test(doc)) return t.skip('the short document has no section of the form');
  const form = doc.split('### 13.3 ')[1].split('\n### ')[0];
  const i3 = form.split('\n').find((l) => l.startsWith('- I3. '));
  assert.ok(i3 && /shape/.test(i3) && !/only after Core checked it/.test(i3), i3);
});
