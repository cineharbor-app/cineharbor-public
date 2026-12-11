import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCompose } from '../src/stack/compose.ts';
import { buildProfileItems, formatScores, CUSTOM_FORMATS } from '../src/engines/profiles.ts';

const base = { libraryRoot: '/Volumes/Media/CineHarbor', uid: 501, gid: 20, timezone: 'Europe/London' };

test('with VPN, torrent traffic only goes through gluetun', () => {
  const c = buildCompose({ ...base, vpn: { provider: 'nordvpn', wireguardPrivateKey: 'k' } });
  for (const s of ['qbittorrent', 'prowlarr', 'flaresolverr']) {
    assert.equal(c.services[s].network_mode, 'service:gluetun', s);
    assert.equal(c.services[s].ports, undefined, `${s} must not publish its own ports`);
  }
  const g = c.services.gluetun as { environment: Record<string, string>; ports: string[] };
  assert.equal(g.environment.VPN_SERVICE_PROVIDER, 'nordvpn');
  assert.ok(g.ports.every((p) => p.startsWith('127.0.0.1:')), 'ports bound to localhost only');
});

test('without VPN, no gluetun and every service has its own address', () => {
  const c = buildCompose({ ...base, vpn: null });
  assert.equal(c.services.gluetun, undefined);
  assert.equal(c.services.qbittorrent.network_mode, undefined);
  assert.deepEqual(c.services.qbittorrent.ports, ['127.0.0.1:18080:8080']);
});

test('library mounted as a single /data volume (hardlinks) even with spaces in the path', () => {
  const c = buildCompose({ ...base, vpn: null });
  assert.ok((c.services.radarr.volumes as string[]).includes('/Volumes/Media/CineHarbor:/data'));
});

test('Dolby Vision Profile 5 is blocked only when a non-DV TV is selected', () => {
  assert.equal(formatScores(['appletv', 'lg_led', 'chromecast'])['CH: DV without HDR fallback'], -10000);
  assert.ok(formatScores(['appletv'])['CH: DV without HDR fallback'] > 0);
});

test('custom format regexes match real release names', () => {
  const re = (name: string) => CUSTOM_FORMATS.find((c) => c.name === name)!.specifications.map((s) => ({ re: new RegExp(s.fields[0].value, 'i'), negate: s.negate }));
  const matches = (name: string, title: string) => re(name).every(({ re, negate }) => re.test(title) !== negate);
  assert.ok(matches('CH: DV without HDR fallback', 'Movie.2025.2160p.WEB-DL.DDP5.1.DV.H.265-GRP'));
  assert.ok(!matches('CH: DV without HDR fallback', 'Movie.2025.2160p.WEB-DL.DDP5.1.DV.HDR.H.265-GRP'));
  assert.ok(matches('CH: DV with HDR fallback', 'Movie.2025.2160p.BluRay.DoVi.HDR10.x265-GRP'));
  assert.ok(matches('CH: DD+', 'Show.S01E01.1080p.WEB-DL.DDP5.1.H.264-GRP'));
  assert.ok(matches('CH: Remux', 'Movie.2025.2160p.BluRay.REMUX.HEVC-GRP'));
});

test('profile items: 2160p is highest priority, unknown qualities kept but disallowed', () => {
  const q = (id: number, name: string) => ({ quality: { id, name }, items: [], allowed: false });
  const schema = [q(1, 'SDTV'), q(3, 'WEBDL-1080p'), { name: 'WEB 2160p', items: [q(18, 'WEBDL-2160p'), q(17, 'WEBRip-2160p')], allowed: false }, q(31, 'Remux-2160p')];
  const items = buildProfileItems(schema);
  assert.equal(items.at(-1)!.name, '2160p');
  assert.deepEqual(items.at(-1)!.items.map((i) => i.quality!.name), ['WEBRip-2160p', 'WEBDL-2160p']);
  const remux = items.find((i) => i.quality?.name === 'Remux-2160p')!;
  assert.equal(remux.allowed, false);
});

test('NordVPN with a resolved server uses gluetun custom provider with NordLynx address', () => {
  const c = buildCompose({
    ...base,
    vpn: { provider: 'nordvpn', wireguardPrivateKey: 'k', endpoint: { ip: '203.0.113.10', port: 51820, publicKey: 'PUB=' } },
  });
  const env = (c.services.gluetun as { environment: Record<string, string> }).environment;
  assert.equal(env.VPN_SERVICE_PROVIDER, 'custom');
  assert.equal(env.WIREGUARD_ENDPOINT_IP, '203.0.113.10');
  assert.equal(env.WIREGUARD_PUBLIC_KEY, 'PUB=');
  assert.equal(env.WIREGUARD_ADDRESSES, '10.5.0.2/32');
  assert.equal(env.SERVER_COUNTRIES, undefined);
});

test('a provider that can no longer be chosen (Private Internet Access) has no port-forwarding rule left', async () => {
  const { PORT_FORWARDING_PROVIDERS } = await import('../src/stack/compose.ts');
  assert.ok(!PORT_FORWARDING_PROVIDERS.has('private internet access'));
  assert.ok(PORT_FORWARDING_PROVIDERS.has('protonvpn'), 'Proton keeps its open port');
  const c = buildCompose({ ...base, vpn: { provider: 'private internet access', wireguardPrivateKey: 'k' } });
  assert.equal((c.services.gluetun as { environment: Record<string, string> }).environment.VPN_PORT_FORWARDING, undefined);
});

test('remote access adds a cloudflared connector that can reach the Mac', () => {
  const without = buildCompose({ ...base, vpn: null });
  assert.equal(without.services.cloudflared, undefined);
  const c = buildCompose({ ...base, vpn: null, tunnelToken: 'tok' });
  const cf = c.services.cloudflared as { environment: Record<string, string>; extra_hosts: string[]; ports?: unknown };
  assert.equal(cf.environment.TUNNEL_TOKEN, 'tok');
  assert.deepEqual(cf.extra_hosts, ['host.docker.internal:host-gateway']);
  assert.equal(cf.ports, undefined, 'nothing published on the Mac');
});

test('profile items with DVD: SD allowed at the lowest priority, HD still above it', () => {
  const q = (id: number, name: string) => ({ quality: { id, name }, items: [], allowed: false });
  const schema = [q(1, 'SDTV'), q(2, 'DVD'), q(3, 'WEBDL-1080p'), q(18, 'WEBDL-2160p')];
  const hd = buildProfileItems(schema);
  assert.equal(hd.find((i) => i.quality?.name === 'DVD')!.allowed, false);
  const sd = buildProfileItems(schema, { sd: true });
  const groups = sd.filter((i) => i.name).map((i) => i.name);
  assert.deepEqual(groups, ['SD (DVD)', '720p', '1080p', '2160p']);
  assert.deepEqual(sd.find((i) => i.name === 'SD (DVD)')!.items.map((i) => i.quality!.name), ['SDTV', 'DVD']);
});

test('engine errors worth trying again: busy or not up yet — not wrong keys or bad settings', async () => {
  const { transientEngineError } = await import('../src/stack/manager.ts');
  assert.ok(transientEngineError(new Error('The operation was aborted due to timeout')));
  assert.ok(transientEngineError(new Error('fetch failed')));
  assert.ok(transientEngineError(new Error('connect ECONNREFUSED 127.0.0.1:8989')));
  assert.ok(transientEngineError(new Error('HTTP 503 http://x: Service Unavailable')));
  assert.ok(transientEngineError(new Error('SQLite error: database is locked')));
  assert.ok(!transientEngineError(new Error('HTTP 401 http://x: Unauthorized')));
  assert.ok(!transientEngineError(new Error('HTTP 400 http://x: validation failed')));
  assert.ok(!transientEngineError(new Error('vpn_connect_failed')));
});

test('another VPN server is asked for only when the VPN container itself is the one that is down', async () => {
  const { vpnContainerDown } = await import('../src/stack/manager.ts');
  const c = (service: string, state: string, health: string) => ({ service, state, health });
  assert.equal(vpnContainerDown([c('gluetun', 'running', 'unhealthy'), c('sonarr', 'created', '')]), true);
  assert.equal(vpnContainerDown([c('gluetun', 'exited', '')]), true);
  assert.equal(vpnContainerDown([c('gluetun', 'running', 'starting')]), true, 'never became healthy within the wait');
  // The VPN is fine and another engine failed the start: the remembered server stays.
  assert.equal(vpnContainerDown([c('gluetun', 'running', 'healthy'), c('radarr', 'running', 'unhealthy')]), false);
  // Docker did not answer: nothing known, nothing changed.
  assert.equal(vpnContainerDown([]), false);
});

// Made-up keys: never a real one in a test.
const PRESHARED = `${'B'.repeat(43)}=`;

test('AirVPN with a stored preshared key: the VPN engine gets it under the name it reads (WIREGUARD_PRESHARED_KEY)', () => {
  const c = buildCompose({ ...base, vpn: { provider: 'airvpn', wireguardPrivateKey: 'k', wireguardPresharedKey: PRESHARED, wireguardAddresses: '10.99.99.99/32' } });
  const env = (c.services.gluetun as { environment: Record<string, string> }).environment;
  assert.equal(env.WIREGUARD_PRESHARED_KEY, PRESHARED);
  assert.equal(env.WIREGUARD_PRIVATE_KEY, 'k');
  assert.equal(env.VPN_SERVICE_PROVIDER, 'airvpn');
});

test('with no preshared key stored the engine settings are exactly as before it existed, so no engine restarts', () => {
  const c = buildCompose({ ...base, vpn: { provider: 'airvpn', wireguardPrivateKey: 'k', wireguardAddresses: '10.99.99.99/32', serverCountries: 'Netherlands' } });
  // The gluetun environment this setup produced before the preshared key was added (same keys, same order:
  // the file is compared as written, and any change recreates the VPN engine and everything behind it).
  const before = {
    TZ: 'Europe/London', VPN_TYPE: 'wireguard', WIREGUARD_PRIVATE_KEY: 'k', VPN_SERVICE_PROVIDER: 'airvpn',
    WIREGUARD_ADDRESSES: '10.99.99.99/32', SERVER_COUNTRIES: 'Netherlands', FIREWALL_OUTBOUND_SUBNETS: '172.29.0.0/24',
    HTTPPROXY: 'on', HTTPPROXY_LOG: 'off', HTTPPROXY_LISTENING_ADDRESS: ':8888', DOT: 'off', UPDATER_PERIOD: '24h',
  };
  assert.equal(JSON.stringify((c.services.gluetun as { environment: object }).environment), JSON.stringify(before));
  const empty = buildCompose({ ...base, vpn: { provider: 'airvpn', wireguardPrivateKey: 'k', wireguardPresharedKey: '', wireguardAddresses: '10.99.99.99/32', serverCountries: 'Netherlands' } });
  assert.deepEqual(empty, c, 'an empty one counts as none');
});

test('a NordVPN server picked by CineHarbor never gets a preshared key', () => {
  const c = buildCompose({ ...base, vpn: { provider: 'nordvpn', wireguardPrivateKey: 'k', wireguardPresharedKey: PRESHARED, endpoint: { ip: '203.0.113.10', port: 51820, publicKey: 'PUB=' } } });
  assert.equal((c.services.gluetun as { environment: Record<string, string> }).environment.WIREGUARD_PRESHARED_KEY, undefined);
});

test('every library bind of every service is written in the long form with no folder made for a missing source', async () => {
  const { isLibraryTarget } = await import('../src/stack/compose.ts');
  const disks = [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor' }];
  const c = buildCompose({ ...base, vpn: null, libraryDisks: disks, longBinds: true, caBundle: '/etc/made-up-ca.pem' });
  for (const s of ['qbittorrent', 'sonarr', 'radarr', 'bazarr']) {
    const vols = c.services[s].volumes as unknown[];
    const lib = vols.filter((v) => (typeof v === 'string' ? isLibraryTarget(v.split(':')[1]) : true));
    assert.ok(lib.length >= 1, s);
    for (const v of lib) {
      assert.equal(typeof v, 'object', `${s}: ${JSON.stringify(v)} is in the short form`);
      assert.deepEqual((v as { bind: unknown }).bind, { create_host_path: false });
      assert.equal((v as { type: string }).type, 'bind');
    }
    assert.ok(vols.some((v) => typeof v === 'object' && (v as { target: string }).target === '/data' && (v as { source: string }).source === base.libraryRoot), `${s}: /data`);
    // Core's own folders are not library binds: they keep the short form.
    assert.ok(vols.some((v) => typeof v === 'string' && v.endsWith(':/config')), `${s}: /config`);
  }
  for (const s of ['sonarr', 'radarr', 'bazarr']) assert.ok((c.services[s].volumes as unknown[]).some((v) => typeof v === 'object' && (v as { target: string }).target === '/disks/birch-disk'));
  // Not asked for: the short form, exactly as before (no engine is made again by an update).
  const before = buildCompose({ ...base, vpn: null, libraryDisks: disks });
  assert.ok((before.services.radarr.volumes as string[]).includes('/Volumes/Birch/CineHarbor:/disks/birch-disk'));
});

test('`changedServices` names the four services once, then nothing on the next start', async () => {
  const { changedServices } = await import('../src/stack/compose.ts');
  const disks = [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor' }];
  const vpn = { provider: 'nordvpn', wireguardPrivateKey: 'k' };
  const short = buildCompose({ ...base, vpn, libraryDisks: disks });
  const long = buildCompose({ ...base, vpn, libraryDisks: disks, longBinds: true });
  assert.deepEqual(changedServices(short, long), ['bazarr', 'qbittorrent', 'radarr', 'sonarr']);
  assert.deepEqual(changedServices(long, buildCompose({ ...base, vpn, libraryDisks: disks, longBinds: true })), []);
});
