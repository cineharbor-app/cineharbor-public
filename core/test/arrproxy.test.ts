import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrProxy } from '../src/engines/provision.ts';

test('VPN proxy for Sonarr/Radarr: allowed hosts filled when empty, proxy set once, off without VPN', async () => {
  let cfg: Record<string, unknown> = { id: 1, allowedHosts: '', authenticationMethod: 'external', proxyEnabled: false };
  const puts: Record<string, unknown>[] = [];
  const c = { get: async () => ({ ...cfg }), put: async (_p: string, b: Record<string, unknown>) => (puts.push(b), (cfg = b)) };
  await arrProxy(c as never, 'Radarr', '172.29.0.10', () => {}, ['172.29.0.20', '172.29.0.21']);
  assert.equal(puts.length, 1);
  assert.equal(cfg.allowedHosts, '172.29.0.20,172.29.0.21');
  assert.equal(cfg.proxyEnabled, true);
  assert.equal(cfg.proxyHostname, '172.29.0.10');
  assert.equal(cfg.proxyPort, 8888);
  assert.equal(cfg.proxyBypassLocalAddresses, true);
  await arrProxy(c as never, 'Radarr', '172.29.0.10', () => {}, ['x']);
  assert.equal(puts.length, 1); // already set: nothing saved
  assert.equal(cfg.allowedHosts, '172.29.0.20,172.29.0.21'); // a set list is kept
  await arrProxy(c as never, 'Radarr', null);
  assert.equal(cfg.proxyEnabled, false);
});

test("the engines' messages to Plex on the Mac skip the VPN's proxy: host.docker.internal is in the bypass list", async () => {
  let cfg: Record<string, unknown> = { id: 1, allowedHosts: 'x', proxyEnabled: false };
  const c = { get: async () => ({ ...cfg }), put: async (_p: string, b: Record<string, unknown>) => (cfg = b) };
  await arrProxy(c as never, 'Sonarr', '172.29.0.10');
  assert.equal(cfg.proxyBypassFilter, 'host.docker.internal');
  assert.equal(cfg.proxyBypassLocalAddresses, true);
});

test('an engine set the old way (an empty bypass list) is written again; one already right is left alone', async () => {
  const old = { id: 1, allowedHosts: 'x', proxyEnabled: true, proxyType: 'http', proxyHostname: '172.29.0.10', proxyPort: 8888, proxyUsername: '', proxyPassword: '', proxyBypassFilter: '', proxyBypassLocalAddresses: true };
  let cfg: Record<string, unknown> = { ...old };
  const puts: Record<string, unknown>[] = [];
  const c = { get: async () => ({ ...cfg }), put: async (_p: string, b: Record<string, unknown>) => (puts.push(b), (cfg = b)) };
  await arrProxy(c as never, 'Radarr', '172.29.0.10');
  assert.equal(puts.length, 1);
  assert.equal(cfg.proxyBypassFilter, 'host.docker.internal');
  assert.equal(cfg.proxyHostname, '172.29.0.10');
  await arrProxy(c as never, 'Radarr', '172.29.0.10');
  assert.equal(puts.length, 1); // already right: nothing saved
});
