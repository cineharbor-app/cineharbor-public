import path from 'node:path';
import { DATA_DIR } from '../config.ts';

/** Fixed private network so containers can reach each other by IP (gluetun replaces DNS). */
export const SUBNET = '172.29.0.0/24';

/** Ports published on the Mac (127.0.0.1 only). Unusual numbers to avoid clashing with other apps. */
export const HOST_PORTS = {
  qbittorrent: 18080,
  prowlarr: 19696,
  sonarr: 18989,
  radarr: 17878,
  bazarr: 16767,
} as const;

/** Ports inside the containers (engine defaults). */
export const CONTAINER_PORTS = {
  qbittorrent: 8080,
  prowlarr: 9696,
  flaresolverr: 8191,
  sonarr: 8989,
  radarr: 7878,
  bazarr: 6767,
} as const;

export interface Addresses {
  qbittorrent: string;
  prowlarr: string;
  flaresolverr: string;
  sonarr: string;
  radarr: string;
  bazarr: string;
  gluetun: string | null;
}

/**
 * With a VPN, qBittorrent/Prowlarr/FlareSolverr live inside gluetun's network namespace,
 * so they share its IP. Without a VPN each gets its own.
 */
export function addresses(vpn: boolean): Addresses {
  return vpn
    ? { gluetun: '172.29.0.10', qbittorrent: '172.29.0.10', prowlarr: '172.29.0.10', flaresolverr: '172.29.0.10', sonarr: '172.29.0.20', radarr: '172.29.0.21', bazarr: '172.29.0.22' }
    : { gluetun: null, qbittorrent: '172.29.0.11', prowlarr: '172.29.0.12', flaresolverr: '172.29.0.13', sonarr: '172.29.0.20', radarr: '172.29.0.21', bazarr: '172.29.0.22' };
}

/** Proxy that reaches the internet directly (not through the VPN). */
export const DIRECT_PROXY = { ip: '172.29.0.31', port: 8888 };

export const STACK_DIR = path.join(DATA_DIR, '..', 'stack');
export const COMPOSE_FILE = path.join(STACK_DIR, 'compose.json');
export const configDir = (service: string) => path.join(STACK_DIR, 'config', service);

/** Library sub-folders, inside the container they are all under /data (one mount → hardlinks work). */
export const LIBRARY = {
  movies: 'Movies',
  tv: 'TV',
  downloads: '.downloads',
} as const;

/** gluetun's HTTP proxy (through the VPN). */
export const GLUETUN_PROXY_PORT = 8888;

/** Where an extra library disk is mounted inside the engines. */
export const diskMount = (slug: string) => `/disks/${slug}`;

/**
 * Another library disk's downloads folder (docs 6.25), beside its Movies and TV. Not `.downloads`: a CineHarbor folder
 * with `.downloads` and `Movies` reads as a copy of the library (`libraryCopiesIn`), and a disk back as `<name> 1` would
 * then stop the engines. A dot first, so Finder hides it; outside Movies and TV, so no Plex section and no engine root
 * holds it.
 */
export const DISK_DOWNLOADS = '.disk-downloads';
/** Core's own folder on every library disk (mount checks, link probes): outside every downloads folder and section. */
export const CORE_DISK_DIR = '.cineharbor';
/** A disk's downloads folder as qBittorrent and the engines see it: Main's `/data/.downloads`, another's `/disks/<slug>/.disk-downloads`. */
export const downloadsDir = (slug: string) => (slug === 'main' ? `/data/${LIBRARY.downloads}` : `${diskMount(slug)}/${DISK_DOWNLOADS}`);

/** A short id for a disk from its name ("Fast SSD 2" → "fast-ssd-2"). */
export const diskSlug = (name: string, taken: string[] = []) => {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'disk';
  let slug = base;
  for (let i = 2; taken.includes(slug) || slug === 'main'; i++) slug = `${base}-${i}`;
  return slug;
};
