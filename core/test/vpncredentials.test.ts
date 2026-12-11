// The VPN keys the form saves (POST /api/vpn/credentials) and what reaches the VPN engine's settings.
// Every key here is made up.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-vpnkeys-')) + '/data';

const PRIVATE = `${'A'.repeat(43)}=`;
const PRESHARED = `${'B'.repeat(43)}=`;
const OTHER_PRIVATE = `${'E'.repeat(43)}=`;

async function setup(vpn: object) {
  const Fastify = (await import('fastify')).default;
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update({ vpn } as never);
  const secrets = new SecretsStore(db);
  const app = Fastify();
  await app.register(stackRoutes, { stack: { holds: () => [] } as never, secrets, settings, state: new StateStore(db), db });
  const save = (payload: object) => app.inject({ method: 'POST', url: '/api/vpn/credentials', payload });
  const stored = () => app.inject({ method: 'GET', url: '/api/vpn/credentials' });
  return { app, settings, secrets, save, stored };
}

test('a preshared key is saved together with the private key, and the API says only that one is stored', async () => {
  const { app, secrets, save, stored } = await setup({ provider: 'other', otherProvider: 'airvpn' });
  const res = await save({ wireguardPrivateKey: ` ${PRIVATE} `, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: ` ${PRESHARED}\n` });
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes(PRESHARED) && !res.body.includes(PRIVATE), 'the answer never carries a key');
  assert.equal(secrets.get().wireguardPresharedKey, PRESHARED);
  assert.equal(secrets.get().wireguardPrivateKey, PRIVATE);
  const r = await stored();
  const read = r.json() as Record<string, unknown>;
  assert.deepEqual({ ...read, tag: typeof read.tag }, { vpn: { provider: 'other', otherProvider: 'airvpn' }, hasKey: true, hasPresharedKey: true, hasNordToken: false, keyFor: 'unknown', tag: 'string', held: [] });
  assert.ok(!r.body.includes(PRESHARED));
  await app.close();
});

test("a new private key saved without a preshared key clears the old one: one provider's preshared key never goes with another's key", async () => {
  const { app, settings, secrets, save, stored } = await setup({ provider: 'other', otherProvider: 'airvpn' });
  await save({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED });
  settings.update({ vpn: { provider: 'other', otherProvider: 'mullvad' } } as never);
  await save({ wireguardPrivateKey: OTHER_PRIVATE, wireguardAddresses: '10.64.0.2/32' });
  assert.equal(secrets.get().wireguardPrivateKey, OTHER_PRIVATE);
  assert.equal(secrets.get().wireguardPresharedKey, undefined);
  assert.equal((await stored()).json().hasPresharedKey, false);
  await app.close();
});

test('switching to NordVPN clears the preshared key, as it clears the WireGuard address', async () => {
  const { app, settings, secrets, save } = await setup({ provider: 'other', otherProvider: 'windscribe' });
  await save({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.64.222.21/32', wireguardPresharedKey: PRESHARED });
  settings.update({ vpn: { provider: 'nordvpn' } } as never);
  // NordVPN's own server answers the token with a (made-up) key; nothing leaves the test.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ nordlynx_private_key: OTHER_PRIVATE }), { status: 200 })) as typeof fetch;
  try {
    assert.equal((await save({ nordvpnToken: 'made-up-token' })).statusCode, 200);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(secrets.get().wireguardPrivateKey, OTHER_PRIVATE);
  assert.equal(secrets.get().wireguardAddresses, undefined);
  assert.equal(secrets.get().wireguardPresharedKey, undefined);
  await app.close();
});

test('the stored preshared key reaches the VPN engine for another provider, never for NordVPN or with no VPN', async () => {
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StackManager } = await import('../src/stack/manager.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  const secrets = new SecretsStore(db);
  secrets.set({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED });
  const sm = new StackManager(settings, secrets) as unknown as { vpnConfig: () => Promise<Record<string, unknown> | null> };

  settings.update({ vpn: { provider: 'other', otherProvider: 'airvpn', serverCountries: 'Netherlands' } } as never);
  const airvpn = await sm.vpnConfig();
  assert.equal(airvpn?.wireguardPresharedKey, PRESHARED);
  assert.equal(airvpn?.provider, 'airvpn');

  // No VPN: nothing reaches an engine at all.
  settings.update({ vpn: { provider: 'none' } } as never);
  assert.equal(await sm.vpnConfig(), null);

  // NordVPN with a remembered server (no network): the key stays out.
  secrets.set({ vpnEndpoint: JSON.stringify({ hostname: 'x', ip: '203.0.113.10', port: 51820, publicKey: 'PUB=', country: 'NL', city: 'A', load: 1 }) });
  settings.update({ vpn: { provider: 'nordvpn' } } as never);
  const nord = await sm.vpnConfig();
  assert.equal(nord?.wireguardPresharedKey, undefined);
});

test('a typed WireGuard key is read clean: the whole line, spaces and quotes come off, and only a 32-byte key passes', async () => {
  const { readWgKey } = await import('../src/stack/wgkey.ts');
  assert.equal(readWgKey(PRESHARED, 'PresharedKey'), PRESHARED);
  assert.equal(readWgKey(`  PresharedKey = ${PRESHARED}  \n`, 'PresharedKey'), PRESHARED);
  assert.equal(readWgKey(`presharedkey=${PRESHARED}`, 'PresharedKey'), PRESHARED);
  assert.equal(readWgKey(`PRESHAREDKEY\t =  "${PRESHARED}"`, 'PresharedKey'), PRESHARED);
  assert.equal(readWgKey(`'${PRIVATE}'`, 'PrivateKey'), PRIVATE);
  assert.equal(readWgKey(`PrivateKey = ${PRIVATE}`, 'PrivateKey'), PRIVATE);
  // A key one character short, a space inside, text that is not base64, the other key's line, nothing at all.
  assert.equal(readWgKey(`${'B'.repeat(42)}=`, 'PresharedKey'), null);
  assert.equal(readWgKey(`${'B'.repeat(20)} ${'B'.repeat(22)}=`, 'PresharedKey'), null);
  assert.equal(readWgKey(`${'B'.repeat(42)}!=`, 'PresharedKey'), null);
  assert.equal(readWgKey(`${'B'.repeat(44)}`, 'PresharedKey'), null);
  assert.equal(readWgKey(`PrivateKey = ${PRESHARED}`, 'PresharedKey'), null);
  assert.equal(readWgKey('PresharedKey =', 'PresharedKey'), null);
  assert.equal(readWgKey('', 'PresharedKey'), null);
});

test('a private key or a preshared key that is not a WireGuard key is refused when saved, and the stored pair stays as it was', async () => {
  const { app, secrets, save } = await setup({ provider: 'other', otherProvider: 'airvpn' });
  await save({ wireguardPrivateKey: PRIVATE, wireguardAddresses: '10.99.99.99/32', wireguardPresharedKey: PRESHARED });

  const badPsk = await save({ wireguardPrivateKey: OTHER_PRIVATE, wireguardAddresses: '10.99.99.98/32', wireguardPresharedKey: `${'C'.repeat(42)}=` });
  assert.equal(badPsk.statusCode, 400);
  assert.deepEqual(badPsk.json(), { error: 'preshared_key_invalid' });

  const badKey = await save({ wireguardPrivateKey: `PrivateKey = ${'E'.repeat(40)}`, wireguardAddresses: '10.99.99.98/32', wireguardPresharedKey: PRESHARED });
  assert.equal(badKey.statusCode, 400);
  assert.deepEqual(badKey.json(), { error: 'private_key_invalid' });

  assert.equal(secrets.get().wireguardPrivateKey, PRIVATE);
  assert.equal(secrets.get().wireguardPresharedKey, PRESHARED);
  assert.equal(secrets.get().wireguardAddresses, '10.99.99.99/32');
  await app.close();
});

test("a pasted whole line ('PresharedKey = …', 'PrivateKey = …') is stored as the key alone", async () => {
  const { app, secrets, save } = await setup({ provider: 'other', otherProvider: 'windscribe' });
  const res = await save({ wireguardPrivateKey: `PrivateKey = ${PRIVATE}`, wireguardAddresses: '10.64.222.21/32', wireguardPresharedKey: `PresharedKey = ${PRESHARED}` });
  assert.equal(res.statusCode, 200);
  assert.equal(secrets.get().wireguardPrivateKey, PRIVATE);
  assert.equal(secrets.get().wireguardPresharedKey, PRESHARED);
  await app.close();
});

test('a key the VPN engine refuses at start reads as "check your VPN details", not as raw Docker text', async () => {
  const { VPN_FAILED_WORDS } = await import('../src/stack/manager.ts');
  // The VPN engine's own lines (gluetun v3.41.3) for a stored key it refuses, then it stops.
  assert.ok(VPN_FAILED_WORDS.test('ERROR VPN settings: Wireguard settings: pre-shared key is not valid: wgtypes: failed to parse base64-encoded key: illegal base64 data at input byte 12'));
  assert.ok(VPN_FAILED_WORDS.test('ERROR VPN settings: provider settings: Wireguard settings: pre-shared key is not set'));
  assert.ok(VPN_FAILED_WORDS.test('ERROR VPN settings: Wireguard settings: private key is not valid: wgtypes: incorrect key size: 31'));
  // What counted before still counts.
  assert.ok(VPN_FAILED_WORDS.test('INFO [healthcheck] program has been unhealthy for 6s'));
  assert.ok(!VPN_FAILED_WORDS.test('INFO [routing] default route found: interface eth0'));
});
