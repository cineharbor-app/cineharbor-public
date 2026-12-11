/**
 * Engine images, pinned to versions tested with this CineHarbor release.
 * Bumping a version here (and shipping a release) is the only way engines get updated,
 * so an upstream change can never break a running install by surprise.
 */
export const IMAGES = {
  gluetun: 'qmcgaw/gluetun:v3.41.3',
  qbittorrent: 'lscr.io/linuxserver/qbittorrent:5.3.0',
  prowlarr: 'lscr.io/linuxserver/prowlarr:2.7.0',
  flaresolverr: 'ghcr.io/flaresolverr/flaresolverr:v3.5.2',
  sonarr: 'lscr.io/linuxserver/sonarr:4.0.20',
  radarr: 'lscr.io/linuxserver/radarr:6.4.4',
  bazarr: 'lscr.io/linuxserver/bazarr:1.6.2',
  cloudflared: 'cloudflare/cloudflared:2026.10.7',
  /** Tiny HTTP proxy outside the VPN (sites that forbid VPN access: an installed private site's `directProxy`). */
  directproxy: 'alpine:3.20.3',
} as const;

export type ServiceName = keyof typeof IMAGES;
