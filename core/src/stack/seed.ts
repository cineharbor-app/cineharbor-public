import fs from 'node:fs';
import path from 'node:path';
import { configDir, CONTAINER_PORTS } from './layout.ts';

/**
 * Engines read their config on first start. Writing it beforehand lets CineHarbor choose the
 * API keys and disable the engines' own login screens (they are only reachable from this Mac).
 */

const ARR_PORTS = { sonarr: CONTAINER_PORTS.sonarr, radarr: CONTAINER_PORTS.radarr, prowlarr: CONTAINER_PORTS.prowlarr };
export type ArrName = keyof typeof ARR_PORTS;

export function arrConfigXml(name: ArrName, apiKey: string): string {
  return `<Config>
  <BindAddress>*</BindAddress>
  <Port>${ARR_PORTS[name]}</Port>
  <SslPort>${ARR_PORTS[name] + 1000}</SslPort>
  <EnableSsl>False</EnableSsl>
  <LaunchBrowser>False</LaunchBrowser>
  <ApiKey>${apiKey}</ApiKey>
  <AuthenticationMethod>External</AuthenticationMethod>
  <AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired>
  <Branch>main</Branch>
  <LogLevel>info</LogLevel>
  <UrlBase></UrlBase>
  <InstanceName>${name[0].toUpperCase()}${name.slice(1)}</InstanceName>
  <UpdateMechanism>Docker</UpdateMechanism>
  <AnalyticsEnabled>False</AnalyticsEnabled>
</Config>
`;
}

/**
 * Ensures config.xml exists with an API key. If the engine already has a config (e.g. reinstall),
 * its existing key is kept and returned so we never lock ourselves out.
 */
export function seedArr(name: ArrName, proposedKey: string): string {
  const dir = configDir(name);
  const file = path.join(dir, 'config.xml');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').match(/<ApiKey>([^<]+)<\/ApiKey>/)?.[1];
    if (existing) return existing;
  }
  fs.writeFileSync(file, arrConfigXml(name, proposedKey));
  return proposedKey;
}

export function qbittorrentConf(opts: { vpn: boolean }): string {
  return `[LegalNotice]
Accepted=true

[BitTorrent]
Session\\DefaultSavePath=/data/.downloads
Session\\TempPathEnabled=false
Session\\Port=6881
Session\\QueueingSystemEnabled=true
Session\\MaxActiveDownloads=5
Session\\MaxActiveTorrents=10
Session\\MaxActiveUploads=5
Session\\GlobalMaxRatio=1
Session\\GlobalMaxSeedingMinutes=1440
Session\\ShareLimitAction=Stop
Session\\AddExtensionToIncompleteFiles=true

[Preferences]
WebUI\\Port=${CONTAINER_PORTS.qbittorrent}
WebUI\\LocalHostAuth=false
WebUI\\AuthSubnetWhitelistEnabled=true
WebUI\\AuthSubnetWhitelist=0.0.0.0/0
WebUI\\HostHeaderValidation=false
WebUI\\CSRFProtection=false
General\\Locale=en
`;
}

/**
 * Written only on first install. qBittorrent rewrites this file on shutdown, so settings that must
 * track the current setup (e.g. VPN interface binding) are enforced through its API during provisioning.
 */
export function seedQbittorrent(opts: { vpn: boolean }): void {
  const dir = path.join(configDir('qbittorrent'), 'qBittorrent');
  const file = path.join(dir, 'qBittorrent.conf');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, qbittorrentConf(opts));
}
