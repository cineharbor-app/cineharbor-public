import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../src/routes/api.ts';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { SettingsStore, type Settings } from '../src/settings.ts';

async function setup(stored: Partial<Settings>) {
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update(stored);
  const app = Fastify();
  await app.register(apiRoutes, { settings, state: new StateStore(db) });
  const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/settings', payload });
  return { app, settings, patch };
}

test('a VPN country picked on a page that loaded before the provider changed does not put the old provider back', async () => {
  // The phone switched to Proton VPN; the laptop's page still shows NordVPN and only sends the country.
  const { app, settings, patch } = await setup({ vpn: { provider: 'other', otherProvider: 'protonvpn', serverCountries: 'Switzerland' } });
  assert.equal((await patch({ vpn: { serverCountries: 'Netherlands', serverCity: null } })).statusCode, 200);
  assert.deepEqual(settings.get().vpn, { provider: 'other', otherProvider: 'protonvpn', serverCountries: 'Netherlands' });
  await app.close();
});

test('a VPN city sent as empty (null) is removed, and the VPN fields not sent are kept', async () => {
  const { app, settings, patch } = await setup({ vpn: { provider: 'nordvpn', serverCountries: 'Netherlands', serverCity: 'Amsterdam' } });
  await patch({ vpn: { serverCity: null } });
  assert.deepEqual(settings.get().vpn, { provider: 'nordvpn', serverCountries: 'Netherlands' });
  await patch({ vpn: { provider: 'none' } });
  assert.deepEqual(settings.get().vpn, { provider: 'none', serverCountries: 'Netherlands' });
  await patch({ vpn: { provider: null } });
  assert.equal(settings.get().vpn.provider, null);
  await app.close();
});

test("the lead's kill switch of the disk placement is kept when sent through the settings, and is on by default", async () => {
  const { app, settings, patch } = await setup({});
  assert.equal(settings.get().diskDownloads, true);
  assert.equal((await patch({ diskDownloads: false })).statusCode, 200);
  assert.equal(settings.get().diskDownloads, false);
  await app.close();
});

test("the stuck limit's off switch is kept when sent through the settings", async () => {
  const { app, settings, patch } = await setup({});
  assert.equal(settings.get().stuckLimit, true);
  assert.equal((await patch({ stuckLimit: false })).statusCode, 200);
  assert.equal(settings.get().stuckLimit, false);
  assert.equal((await patch({ stuckLimit: true })).statusCode, 200);
  assert.equal(settings.get().stuckLimit, true);
  await app.close();
});
