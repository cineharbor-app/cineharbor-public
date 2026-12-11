import { IMAGES } from './versions.ts';
import { addresses, CONTAINER_PORTS, DIRECT_PROXY, HOST_PORTS, SUBNET, configDir, GLUETUN_PROXY_PORT } from './layout.ts';

export interface VpnConfig {
  /** gluetun VPN_SERVICE_PROVIDER value, e.g. "nordvpn", "protonvpn", "surfshark". */
  provider: string;
  wireguardPrivateKey: string;
  /** Required by some providers (not NordVPN). */
  wireguardAddresses?: string;
  /** Required by AirVPN and Windscribe besides the private key; absent for the others. */
  wireguardPresharedKey?: string;
  serverCountries?: string;
  /** A specific live server (NordVPN: resolved via its API). Uses gluetun's "custom" provider. */
  endpoint?: { ip: string; port: number; publicKey: string };
}

export interface StackOptions {
  libraryRoot: string;
  /** More library disks: mounted at /disks/<slug> in Sonarr, Radarr and Bazarr. */
  libraryDisks?: { slug: string; root: string }[];
  vpn: VpnConfig | null;
  uid: number;
  gid: number;
  timezone: string;
  /** Extra trusted CA bundle (corporate/TLS-inspecting networks). Mounted as the system CA store. */
  caBundle?: string;
  /** Cloudflare Tunnel connector token (remote access). */
  tunnelToken?: string;
  /** Run a proxy outside the VPN for sites that must not be reached through it (an installed private site's `directProxy`). */
  directProxy?: boolean;
  /**
   * Every library bind in the long form with `create_host_path: false` (docs 6.25): Docker never makes a folder in a
   * missing disk's place, also when it starts a container by itself (`restart: unless-stopped`) before the disk is
   * mounted. Off until the disk placement stage writes it once, behind a wait for no viewing (it recreates the four
   * engines that bind the library).
   */
  longBinds?: boolean;
  /** The other library disks qBittorrent mounts (their downloads are not off), at /disks/<slug> like the engines. */
  downloadDisks?: { slug: string; root: string }[];
}

/** A library bind as docker compose's long form: no folder is ever made for a source that is missing. */
export type LibraryBind = { type: 'bind'; source: string; target: string; bind: { create_host_path: false } };
export const libraryBind = (source: string, target: string): LibraryBind => ({ type: 'bind', source, target, bind: { create_host_path: false } });
/** The targets of every library bind (Main's and every other disk's). */
export const isLibraryTarget = (target: string) => target === '/data' || /^\/disks\/[^/]+$/.test(target);

type Service = Record<string, unknown>;

/** VPN providers whose port forwarding gluetun supports (others can connect to us → real uploading). */
export const PORT_FORWARDING_PROVIDERS = new Set(['protonvpn', 'perfect privacy', 'privatevpn']);

/**
 * The VPN container's health check: the image's own test (none given here), every five seconds while it starts (the
 * engines that use its network wait for "healthy"), then every two minutes, "unhealthy" after two failures in a row.
 * The image's own ran every five seconds for ever: about 720 programs an hour started inside the container, and each
 * start is a chance for the engines' host to stall (OrbStack, about once a day; stack/execcount.ts). Core reads the
 * VPN's state itself (`vpnStatus`); docker's word "unhealthy" now comes within about four minutes instead of fifteen
 * seconds (the watchdog acts after fifteen minutes; gluetun mends its own tunnel without docker). A Docker that does
 * not know `start_interval` (before 25) checks every two minutes from the start: the start then waits up to two.
 */
export const VPN_HEALTHCHECK = { interval: '2m', timeout: '10s', retries: 2, start_period: '3m', start_interval: '5s' };

const local = (host: number, container: number) => `127.0.0.1:${host}:${container}`;

/**
 * Builds the docker compose project as a plain object (written as compose.json — JSON is valid YAML,
 * so no YAML dependency is needed).
 */
export function buildCompose(o: StackOptions) {
  const ip = addresses(!!o.vpn);
  const env = { PUID: String(o.uid), PGID: String(o.gid), TZ: o.timezone };
  /** A library bind, in the form asked for (the short `source:target`, or the long form of `libraryBind`). */
  const lib = (source: string, target: string): string | LibraryBind => (o.longBinds ? libraryBind(source, target) : `${source}:${target}`);
  const data = lib(o.libraryRoot, '/data');
  const net = (address: string) => ({ cineharbor: { ipv4_address: address } });
  const common = { restart: 'unless-stopped', logging: { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } } };

  // Services that must only ever talk to the internet through the VPN.
  const tunneled = (name: string): Service =>
    o.vpn ? { network_mode: 'service:gluetun', depends_on: { gluetun: { condition: 'service_healthy' } } } : { networks: net(ip[name as keyof typeof ip] as string) };

  const services: Record<string, Service> = {};

  if (o.vpn) {
    services.gluetun = {
      ...common,
      image: IMAGES.gluetun,
      container_name: 'cineharbor-gluetun',
      cap_add: ['NET_ADMIN'],
      devices: ['/dev/net/tun:/dev/net/tun'],
      environment: {
        TZ: o.timezone,
        VPN_TYPE: 'wireguard',
        WIREGUARD_PRIVATE_KEY: o.vpn.wireguardPrivateKey,
        ...(o.vpn.endpoint
          ? {
              VPN_SERVICE_PROVIDER: 'custom',
              WIREGUARD_ENDPOINT_IP: o.vpn.endpoint.ip,
              WIREGUARD_ENDPOINT_PORT: String(o.vpn.endpoint.port),
              WIREGUARD_PUBLIC_KEY: o.vpn.endpoint.publicKey,
              // NordLynx always assigns this tunnel address.
              WIREGUARD_ADDRESSES: o.vpn.wireguardAddresses || '10.5.0.2/32',
            }
          : {
              VPN_SERVICE_PROVIDER: o.vpn.provider,
              ...(o.vpn.wireguardAddresses ? { WIREGUARD_ADDRESSES: o.vpn.wireguardAddresses } : {}),
              // Only when one is stored: without one this line adds nothing to the file.
              ...(o.vpn.wireguardPresharedKey ? { WIREGUARD_PRESHARED_KEY: o.vpn.wireguardPresharedKey } : {}),
              ...(o.vpn.serverCountries ? { SERVER_COUNTRIES: o.vpn.serverCountries } : {}),
              ...(PORT_FORWARDING_PROVIDERS.has(o.vpn.provider)
                ? {
                    // Others can connect to us (uploading/seeding works): only servers that forward a
                    // port, and qBittorrent is told the port whenever the VPN assigns one.
                    VPN_PORT_FORWARDING: 'on',
                    VPN_PORT_FORWARDING_PROVIDER: o.vpn.provider,
                    PORT_FORWARD_ONLY: 'on',
                    VPN_PORT_FORWARDING_UP_COMMAND: `/bin/sh -c 'wget -O- --retry-connrefused --tries=60 --waitretry=5 --post-data "json={\\"listen_port\\":{{PORTS}},\\"random_port\\":false,\\"upnp\\":false}" http://127.0.0.1:${CONTAINER_PORTS.qbittorrent}/api/v2/app/setPreferences 2>&1'`,
                  }
                : {}),
            }),
        // Let tunneled apps reach Sonarr/Radarr on the private network; everything else goes via VPN.
        FIREWALL_OUTBOUND_SUBNETS: SUBNET,
        // An HTTP proxy through the VPN, for Sonarr/Radarr's metadata servers: some internet providers
        // block Cloudflare addresses at times, e.g. during football matches (Radarr's server among them).
        HTTPPROXY: 'on',
        HTTPPROXY_LOG: 'off',
        HTTPPROXY_LISTENING_ADDRESS: `:${GLUETUN_PROXY_PORT}`,
        DOT: 'off',
        UPDATER_PERIOD: '24h',
      },
      ports: [
        local(HOST_PORTS.qbittorrent, CONTAINER_PORTS.qbittorrent),
        local(HOST_PORTS.prowlarr, CONTAINER_PORTS.prowlarr),
      ],
      // Persist gluetun's server list updates across restarts.
      volumes: [`${configDir('gluetun')}:/gluetun`],
      healthcheck: VPN_HEALTHCHECK,
      networks: net(ip.gluetun!),
    };
  }

  services.qbittorrent = {
    ...common,
    image: IMAGES.qbittorrent,
    container_name: 'cineharbor-qbittorrent',
    environment: { ...env, WEBUI_PORT: String(CONTAINER_PORTS.qbittorrent), TORRENTING_PORT: '6881' },
    // A disk whose downloads are not off is mounted where the engines see it, so a download and its library folder are
    // in one bind and an import is a hard link (docs 6.25).
    volumes: [`${configDir('qbittorrent')}:/config`, data, ...(o.downloadDisks ?? []).map((d) => lib(d.root, `/disks/${d.slug}`))],
    ...(o.vpn ? {} : { ports: [local(HOST_PORTS.qbittorrent, CONTAINER_PORTS.qbittorrent)] }),
    ...tunneled('qbittorrent'),
  };

  services.flaresolverr = {
    ...common,
    image: IMAGES.flaresolverr,
    container_name: 'cineharbor-flaresolverr',
    environment: { TZ: o.timezone, LOG_LEVEL: 'info' },
    ...tunneled('flaresolverr'),
  };

  services.prowlarr = {
    ...common,
    image: IMAGES.prowlarr,
    container_name: 'cineharbor-prowlarr',
    environment: env,
    volumes: [`${configDir('prowlarr')}:/config`],
    ...(o.vpn ? {} : { ports: [local(HOST_PORTS.prowlarr, CONTAINER_PORTS.prowlarr)] }),
    ...tunneled('prowlarr'),
  };

  for (const name of ['sonarr', 'radarr', 'bazarr'] as const) {
    services[name] = {
      ...common,
      image: IMAGES[name],
      container_name: `cineharbor-${name}`,
      environment: env,
      volumes: [`${configDir(name)}:/config`, data, ...(o.libraryDisks ?? []).map((d) => lib(d.root, `/disks/${d.slug}`))],
      ports: [local(HOST_PORTS[name], CONTAINER_PORTS[name])],
      networks: net(ip[name]),
      // Lets Sonarr/Radarr reach Plex, which runs on the Mac itself.
      extra_hosts: ['host.docker.internal:host-gateway'],
    };
  }

  if (o.directProxy && o.vpn) {
    // tinyproxy reachable only from the engines' network; CONNECT limited to web ports; no Via header.
    const conf = [
      `Port ${DIRECT_PROXY.port}`,
      'Listen 0.0.0.0',
      `Allow ${SUBNET}`,
      'Timeout 600',
      'ConnectPort 443',
      'ConnectPort 80',
      'DisableViaHeader Yes',
      'LogLevel Warning',
      'User nobody',
      'Group nobody',
    ].join('\\n');
    services.directproxy = {
      ...common,
      image: IMAGES.directproxy,
      container_name: 'cineharbor-directproxy',
      command: ['sh', '-c', `apk add --no-cache tinyproxy >/dev/null && printf '${conf}\\n' > /tmp/tp.conf && exec tinyproxy -d -c /tmp/tp.conf`],
      networks: net(DIRECT_PROXY.ip),
    };
  }

  if (o.tunnelToken) {
    services.cloudflared = {
      ...common,
      image: IMAGES.cloudflared,
      container_name: 'cineharbor-cloudflared',
      command: ['tunnel', '--no-autoupdate', 'run'],
      environment: { TUNNEL_TOKEN: o.tunnelToken },
      extra_hosts: ['host.docker.internal:host-gateway'],
      networks: net('172.29.0.30'),
    };
  }

  if (o.caBundle) {
    for (const [name, svc] of Object.entries(services)) {
      if (name === 'gluetun') continue;
      svc.volumes = [...((svc.volumes as unknown[] | undefined) ?? []), `${o.caBundle}:/etc/ssl/certs/ca-certificates.crt:ro`];
      svc.environment = { ...(svc.environment as object), SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt', REQUESTS_CA_BUNDLE: '/etc/ssl/certs/ca-certificates.crt' };
    }
  }

  return {
    name: 'cineharbor',
    services,
    networks: { cineharbor: { driver: 'bridge', ipam: { config: [{ subnet: SUBNET }] } } },
  };
}

/**
 * A changed health check makes docker make the VPN's container again, and the three engines that use its network: so
 * the quieter one (`VPN_HEALTHCHECK`) is written only when they are made again anyway — no definition to compare with
 * (a fresh install), the VPN's container changed otherwise (another server, key, image...), or the network outside the
 * services changed. Otherwise the VPN's health check of the file before is kept as it was. Not even the owner's
 * "Restart & reconfigure engines": its first try makes again only what changed. Changes `after`.
 */
export function healthOnlyWhenRemade(before: unknown, after: { services: Record<string, Record<string, unknown>> }): void {
  const now = after.services.gluetun;
  const was = (before as { services?: Record<string, Record<string, unknown>> } | null)?.services?.gluetun;
  if (!now || !was || plain(was.healthcheck) === plain(now.healthcheck)) return;
  const kept = { ...now, ...(was.healthcheck === undefined ? {} : { healthcheck: was.healthcheck }) };
  if (was.healthcheck === undefined) delete kept.healthcheck;
  // Only the network outside the services changed too: every engine is made again anyway.
  const changed = changedServices(before, { ...after, services: { ...after.services, gluetun: kept } });
  if (changed === null || changed.includes('gluetun')) return;
  after.services.gluetun = kept;
}

/** A value written the same way whatever the order of its keys (docker reads the file's meaning, not its order). */
function plain(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(plain).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${plain((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/**
 * The services whose definition differs between two compose projects (added, removed or changed), by name; every
 * one when something outside the services changed (the network). Null: there is no project to compare with. Names
 * only: a definition holds keys and tokens.
 */
export function changedServices(before: unknown, after: unknown): string[] | null {
  const services = (p: unknown) => (p && typeof p === 'object' ? ((p as { services?: Record<string, unknown> }).services ?? null) : null);
  const [a, b] = [services(before), services(after)];
  if (!a || !b) return null;
  const rest = (p: unknown) => plain({ ...(p as object), services: null });
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return rest(before) !== rest(after) ? names : names.filter((n) => plain(a[n]) !== plain(b[n]));
}
