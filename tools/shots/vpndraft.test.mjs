// The VPN form's draft (web/src/vpndraft.ts): what a request sends, when Apply or Next is on, when "Verified" stands.
// Every key here is made up (one letter repeated).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftOf, pickProvider, bodyContent, holdsText, kept, ready, verified, changed } from '../../web/src/vpndraft.ts';

const K = `${'A'.repeat(43)}=`;
const P = `${'B'.repeat(43)}=`;
const T = 'e'.repeat(64);
const pic = (vpn, keyFor, extra = {}) => ({ vpn, hasKey: true, hasPresharedKey: false, hasNordToken: false, keyFor, tag: 'tag-0000-0000', held: [], ...extra });
const AIRVPN = { provider: 'other', otherProvider: 'airvpn', serverCountries: 'Netherlands' };
const PROTON = { provider: 'other', otherProvider: 'protonvpn', serverCountries: 'Netherlands' };
const NORD = { provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Zurich' };

test('the draft starts from the read with empty key boxes and holds the tag of that read; Proton\'s address is filled in and never counts as typed', () => {
  const d = draftOf(pic(PROTON, 'other:protonvpn'));
  assert.deepEqual(d, { vpn: PROTON, on: 'tag-0000-0000', token: '', key: '', addresses: '10.2.0.2/32', psk: '' });
  assert.equal(pickProvider(d, { provider: 'nordvpn' }).on, 'tag-0000-0000', 'a change of the draft keeps the tag it was made on');
  assert.equal(holdsText(d), false);
  assert.deepEqual(bodyContent(d), { vpn: PROTON }, 'no address is sent without a private key');
  assert.equal(verified(d, pic(PROTON, 'other:protonvpn')), true);
  assert.equal(ready(d, pic(PROTON, 'other:protonvpn'), false), true);
});

test('a change of the provider keeps the country and drops the city', () => {
  const d = pickProvider(draftOf(pic(NORD, 'nordvpn')), { provider: 'other', otherProvider: 'mullvad' });
  assert.deepEqual(d.vpn, { provider: 'other', otherProvider: 'mullvad', serverCountries: 'Switzerland' });
  const p = pickProvider(d, { otherProvider: 'protonvpn' });
  assert.equal(p.addresses, '10.2.0.2/32', 'Proton\'s address is filled in');
  assert.deepEqual(pickProvider(d, { provider: 'none' }).vpn, { provider: 'none', otherProvider: 'mullvad', serverCountries: 'Switzerland' });
});

test('only the draft provider\'s own boxes are sent and count: a token typed, then another provider, sends no token', () => {
  const p = pic(NORD, 'nordvpn');
  const withToken = { ...draftOf(p), token: T };
  assert.deepEqual(bodyContent(withToken), { vpn: NORD, nordvpnToken: T });
  const other = pickProvider(withToken, { provider: 'other', otherProvider: 'mullvad' });
  assert.equal(other.token, T, 'the token stays in its box');
  assert.equal(holdsText(other), false);
  assert.deepEqual(bodyContent(other), { vpn: other.vpn });
  const typed = { ...other, key: K, addresses: '10.64.0.2/32', psk: P };
  assert.deepEqual(bodyContent(typed), { vpn: other.vpn, wireguardPrivateKey: K, wireguardAddresses: '10.64.0.2/32' }, 'Mullvad takes no preshared key');
  const air = pickProvider(typed, { otherProvider: 'airvpn' });
  assert.deepEqual(bodyContent(air), { vpn: air.vpn, wireguardPrivateKey: K, wireguardAddresses: '10.64.0.2/32', wireguardPresharedKey: P });
  const back = pickProvider(typed, { provider: 'nordvpn' });
  assert.deepEqual(bodyContent(back), { vpn: back.vpn, nordvpnToken: T });
});

test('"Verified" stands only for a key stored for the draft\'s own provider, with every key it needs, and nothing typed', () => {
  const stored = pic(AIRVPN, 'other:airvpn', { hasPresharedKey: true });
  const d = draftOf(stored);
  assert.equal(verified(d, stored), true);
  assert.equal(verified({ ...d, psk: P }, stored), false, 'a key box holds text');
  assert.equal(verified(d, { ...stored, hasPresharedKey: false }), false, 'AirVPN needs its preshared key too');
  const mullvad = pickProvider(d, { otherProvider: 'mullvad' });
  assert.equal(verified(mullvad, stored), false, 'the key stored is AirVPN\'s');
  assert.equal(kept(stored, mullvad.vpn), false);
  assert.equal(verified(draftOf(pic(NORD, 'unknown')), pic(NORD, 'unknown')), false, 'a key whose owner is not known');
  assert.equal(verified(draftOf(pic(NORD, 'nordvpn', { hasKey: false })), pic(NORD, 'nordvpn', { hasKey: false })), false, 'no key stored');
});

test('Apply or Next is on for "no VPN" with its tick, a typed key or token, or a key kept; never for a provider not offered', () => {
  const none = { provider: 'none' };
  assert.equal(ready(draftOf(pic(none, null)), pic(none, null), false), false);
  assert.equal(ready(draftOf(pic(none, null)), pic(none, null), true), true);
  const nord = pic(NORD, 'nordvpn', { hasKey: false });
  assert.equal(ready(draftOf(nord), nord, false), false);
  assert.equal(ready({ ...draftOf(nord), token: T }, nord, false), true);
  const air = pic(AIRVPN, null, { hasKey: false });
  assert.equal(ready({ ...draftOf(air), key: K }, air, false), false, 'AirVPN needs its preshared key typed too');
  assert.equal(ready({ ...draftOf(air), key: K, psk: P }, air, false), true);
  const both = pic(AIRVPN, 'other:airvpn', { hasPresharedKey: true });
  assert.equal(ready({ ...draftOf(both), psk: P }, both, false), false, 'a preshared key alone over stored keys: both boxes');
  const old = { provider: 'other', otherProvider: 'private internet access' };
  assert.equal(ready({ ...draftOf(pic(old, 'other:private internet access')), key: K }, pic(old, 'other:private internet access'), false), false);
  assert.equal(ready(draftOf(pic({ provider: null }, null)), pic({ provider: null }, null), true), false);
});

test('the draft differs from what is stored when its choice does or a key box of its provider holds text', () => {
  const p = pic(NORD, 'nordvpn');
  assert.equal(changed(draftOf(p), p), false);
  assert.equal(changed({ ...draftOf(p), key: K }, p), false, 'a box of the other kind of provider');
  assert.equal(changed({ ...draftOf(p), token: T }, p), true);
  assert.equal(changed(pickProvider(draftOf(p), { provider: 'nordvpn' }), p), false, 'the same card again changes nothing');
  assert.equal(changed(pickProvider(draftOf(p), { provider: 'other', otherProvider: 'mullvad' }), p), true);
  assert.equal(changed(draftOf(pic(PROTON, 'other:protonvpn')), pic(PROTON, 'other:protonvpn')), false, 'Proton\'s address is not typed');
});
