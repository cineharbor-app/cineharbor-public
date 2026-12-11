// The VPN's container ran its image's own health check every 5 seconds (about 720 programs an hour started inside
// it), and every start of a program inside a container is a chance for the engines' host to stall (OrbStack, about
// once a day). Core reads the VPN's state itself; docker's health only has to say "up" at the start (the three engines
// that use the VPN's network wait for it) and "unwell" within minutes. A changed health check makes docker make the
// VPN's container again, and the three beside it: so it is written only when they are made again anyway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCompose, changedServices, healthOnlyWhenRemade, VPN_HEALTHCHECK } from '../src/stack/compose.ts';

const base = { libraryRoot: '/Volumes/Media/CineHarbor', uid: 501, gid: 20, timezone: 'Asia/Jerusalem' };
const vpn = { provider: 'nordvpn', wireguardPrivateKey: 'made-up-key', endpoint: { ip: '192.0.2.10', port: 51820, publicKey: 'made-up-public' } };
const build = (o: Partial<typeof vpn['endpoint']> = {}) => buildCompose({ ...base, vpn: { ...vpn, endpoint: { ...vpn.endpoint, ...o } } }) as unknown as { services: Record<string, Record<string, unknown>> };
/** The definition the version before wrote: the same, without the health check. */
const older = (o: Partial<typeof vpn['endpoint']> = {}) => {
  const c = build(o);
  delete c.services.gluetun.healthcheck;
  return JSON.parse(JSON.stringify(c));
};

test("the VPN container's own health check runs every two minutes, every five seconds only while it starts, with the image's own test", () => {
  const h = build().services.gluetun.healthcheck as Record<string, unknown>;
  assert.equal(h.test, undefined, "no test of its own: the image's test is kept");
  assert.equal(h.interval, '2m');
  assert.equal(h.start_interval, '5s');
  assert.deepEqual(h, VPN_HEALTHCHECK);
  assert.equal(buildCompose({ ...base, vpn: null }).services.gluetun, undefined);
});

test('a start that would make the VPN\'s container again only for its quieter health check keeps the old definition: no engine is made again by surprise', () => {
  const before = older();
  const after = build();
  healthOnlyWhenRemade(before, after);
  assert.deepEqual(changedServices(before, after), []);
  assert.equal(after.services.gluetun.healthcheck, undefined);
});

test('a start that makes the VPN\'s container again anyway (another server, a fresh install, another network) writes the quieter health check with it', () => {
  const moved = build({ ip: '192.0.2.99' });
  healthOnlyWhenRemade(older(), moved);
  assert.deepEqual(moved.services.gluetun.healthcheck, VPN_HEALTHCHECK);
  const fresh = build();
  healthOnlyWhenRemade(null, fresh);
  assert.deepEqual(fresh.services.gluetun.healthcheck, VPN_HEALTHCHECK);
  // Another network (the outside of the services): every engine is made again.
  const net = build();
  (net as unknown as { networks: unknown }).networks = { cineharbor: { driver: 'bridge' } };
  healthOnlyWhenRemade(older(), net);
  assert.deepEqual(net.services.gluetun.healthcheck, VPN_HEALTHCHECK);
});

test('once written, the quieter health check stays at the next starts', () => {
  const before = build();
  const after = build();
  healthOnlyWhenRemade(JSON.parse(JSON.stringify(before)), after);
  assert.deepEqual(after.services.gluetun.healthcheck, VPN_HEALTHCHECK);
  assert.deepEqual(changedServices(JSON.parse(JSON.stringify(before)), after), []);
});
