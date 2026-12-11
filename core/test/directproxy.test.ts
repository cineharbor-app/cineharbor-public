// The small proxy outside the VPN (stack/compose.ts) is a generic option of the stack, there only for an installed private
// site that asks for it. In the public copy, with no site, it is off and nothing can switch it on (the owner's answer of
// 9 Dec 2026: kept in the copy, off by default).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCompose } from '../src/stack/compose.ts';
import { directProxyWanted, useSitesForTest } from '../src/sites/index.ts';

const base = { libraryRoot: '/Volumes/Media/CineHarbor', uid: 501, gid: 20, timezone: 'Europe/London' };
const vpn = { provider: 'nordvpn', wireguardPrivateKey: 'k' };

test('with no private site the stack starts no proxy outside the VPN, whatever the secrets hold', () => {
  const undo = useSitesForTest([]);
  try {
    assert.equal(directProxyWanted({} as never), false);
    assert.equal(directProxyWanted({ anything: 'x' } as never), false);
  } finally {
    undo();
  }
  assert.equal(buildCompose({ ...base, vpn }).services.directproxy, undefined, 'off unless asked');
});

test('a made-up site that asks for the proxy gets it, behind the VPN only, and one that does not ask leaves it off', () => {
  const asks = { id: 'examplesite', label: 'Examplesite', names: {}, directProxy: (s: { token?: string }) => !!s.token } as never;
  const quiet = { id: 'othersite', label: 'Othersite', names: {} } as never;
  const undo = useSitesForTest([quiet, asks]);
  try {
    assert.equal(directProxyWanted({ token: 't' } as never), true);
    assert.equal(directProxyWanted({} as never), false);
  } finally {
    undo();
  }
  assert.ok(buildCompose({ ...base, vpn, directProxy: true }).services.directproxy);
  assert.equal(buildCompose({ ...base, vpn: null, directProxy: true }).services.directproxy, undefined, 'without a VPN there is nothing to go around');
});
