import { ArrClient } from './arr.ts';
import { QbitClient } from './qbittorrent.ts';
import { waitFor } from './http.ts';
import { buildProfileItems, CUSTOM_FORMATS, CUTOFF_FORMAT_SCORE, formatScores, QUALITY_GROUPS, type ProfileItem } from './profiles.ts';
import { addresses, CONTAINER_PORTS, diskMount, GLUETUN_PROXY_PORT, LIBRARY } from '../stack/layout.ts';
import { PLEX_FROM_CONTAINERS } from '../plex/plex.ts';
import { keepDataInPlace, type PrefsOutcome } from './qbitprefs.ts';
import { PRIVATE_PROFILE } from '../sites/site.ts';
import { provisionDiskDownloads, type DiskProvisionOutcome, type DownloadDisk } from './diskdownloads.ts';
import { sites } from '../sites/index.ts';
import type { Secrets } from '../secrets.ts';
import type { Settings } from '../settings.ts';


/**
 * File names qBittorrent never downloads (its "excluded file names"): fake releases on public sites ship a program
 * instead of the episode. qBittorrent switches such a file off by itself, so a file switched off for this reason says
 * nothing about what CineHarbor chose (partialpack.ts).
 * qBittorrent matches each pattern against every folder of a file's path, the torrent's top folder too (measured on
 * 5.3.0 by the release gate of 0.9.234): a release named "…-www.site.com" had every file switched off and sat at 0 %
 * for ever. So "*.com" (an old program type nobody ships; a site's name ends with it often) is not on the list.
 * An install gets this list at the next start of the engines (`provision`, from `stack.apply()`); torrents whose
 * files the old list already switched off keep them off.
 */
export const NEVER_DOWNLOAD = ['*.exe', '*.scr', '*.bat', '*.cmd', '*.lnk', '*.msi', '*.vbs', '*.ps1', '*.jar', '*.apk', '*.pif', '*.cpl'];
const NEVER_DOWNLOAD_RE = NEVER_DOWNLOAD.map((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'));
/**
 * Whether qBittorrent never downloads a file of this name (its path in the torrent, as qBittorrent lists it): as the
 * engine does, every part of the path is asked, the top folder, the folders below it and the file's own name, in any
 * letter case.
 */
export const neverDownloaded = (name: string) => name.split(/[\\/]/).some((part) => NEVER_DOWNLOAD_RE.some((r) => r.test(part)));

export const PROFILE_NAME = 'CineHarbor';
/** Same rules, plus DVD/SD quality: for shows that do not exist in HD. Chosen per show. */
export const PROFILE_NAME_SD = 'CineHarbor + DVD';
const QBIT_NAME = 'CineHarbor qBittorrent';

/**
 * Public indexers to enable, by Prowlarr definition name. Ones Prowlarr no longer ships are skipped.
 * `cf` = site sits behind Cloudflare and needs FlareSolverr.
 */
export const PUBLIC_INDEXERS: { definition: string; cf?: boolean }[] = [
  { definition: '1337x', cf: true },
  { definition: 'thepiratebay' },
  { definition: 'yts' },
  { definition: 'eztv', cf: true },
  { definition: 'limetorrents' },
  { definition: 'Knaben' }, // meta-search across many public trackers
  { definition: 'showrss' }, // reliable TV feed (new episodes of popular shows)
];

/** Sites removed from CineHarbor (they kept failing): deleted from Prowlarr where an older version added them. */
export const REMOVED_INDEXERS = ['uindex', 'kickasstorrents-ws', 'torrentdownloads'];

export interface Engines {
  sonarr: ArrClient;
  radarr: ArrClient;
  prowlarr: ArrClient;
  qbit: QbitClient;
}

export interface ProvisionOptions {
  vpn: boolean;
  devices: string[];
  /** False on exFAT etc.: stop seeding on completion so imports are instant moves, not copies. */
  hardlinks: boolean;
  /** When connected to Plex: Sonarr/Radarr tell it to rescan right after each import. */
  plex?: { token: string; libraryRoot: string };
  apiKeys: { sonarr: string; radarr: string; prowlarr: string };
  log: (msg: string) => void;
  /**
   * The private sites' accounts (credentials are entered in the app only): the secrets and settings as read when this
   * start began, for each installed site's own indexer. Not given: none (a site's indexer set up before is removed).
   */
  sitesNow?: { secrets: Partial<Secrets>; settings: Partial<Settings> };
  /** More library disks (slugs): each gets Movies/TV root folders at /disks/<slug>. */
  extraRoots?: string[];
  /**
   * The disk placement stage (docs 6.25): while it is on, qBittorrent's settings that keep data where it is are set and
   * read back first (`keepDataInPlace`), and the outcome handed to `noted`. Off or not given: nothing of it.
   */
  placement?: { on: boolean; noted: (o: PrefsOutcome) => void };
  /**
   * Each library disk's own downloads (docs 6.25, engines/diskdownloads.ts): the disks whose downloads are not off get
   * their folders, categories, tags and clients after Main's client is set; the others lose any left over. Not given:
   * nothing of it.
   */
  diskDownloads?: { disks: DownloadDisk[]; offDisks: string[]; makeDir: (dir: string) => Promise<void>; noted: (o: DiskProvisionOutcome) => void };
}

export async function waitForEngines(e: Engines, log: (m: string) => void) {
  log('Waiting for engines to start…');
  // A 401 will not fix itself by waiting; fail fast so the caller can recreate the containers.
  const ready = (check: () => Promise<unknown>) =>
    waitFor(async () => {
      try {
        await check();
      } catch (err) {
        if (/HTTP 401/.test(String(err))) throw Object.assign(new Error(String(err)), { fatal: true });
        throw err;
      }
    }, { stopOn: (err) => !!(err as { fatal?: boolean }).fatal });
  await Promise.all([ready(() => e.qbit.version()), ready(() => e.prowlarr.status()), ready(() => e.sonarr.status()), ready(() => e.radarr.status())]);
}

/** Idempotent: safe to run on every start / settings change. */
export async function provision(e: Engines, o: ProvisionOptions): Promise<void> {
  await waitForEngines(e, o.log);
  const ip = addresses(o.vpn);

  o.log('Configuring qBittorrent…');
  const prefs = o.placement?.on ? await keepDataInPlace(e.qbit, o.log) : null;
  if (prefs) o.placement!.noted(prefs);
  await e.qbit.setPreferences({
    save_path: `/data/${LIBRARY.downloads}`,
    temp_path_enabled: false,
    // Fake releases on public sites ship a program instead of the episode ("….exe"): never download those files.
    excluded_file_names_enabled: true,
    excluded_file_names: NEVER_DOWNLOAD.join('\n'),
    // No ".!qB" names for unfinished files: the rename on completion can fail on exFAT ("File exists"),
    // leaving qBittorrent and Sonarr/Radarr looking for a file name that does not exist.
    incomplete_files_ext: false,
    // No interface binding: inside gluetun every packet already goes through the tunnel (its
    // firewall is the kill switch), and a qBittorrent bound to tun0 never recovers when gluetun
    // re-creates the tunnel after a reconnect — downloads stall at 0 sources.
    current_network_interface: '',
    current_interface_address: '',
    queueing_enabled: true,
    max_active_downloads: 8,
    // Seeding is never queued: a queued seed is not announced, so a private tracker sees it as
    // "inactive" and its seeding time stops counting (hit-and-run risk). Only downloads are limited.
    max_active_uploads: -1,
    max_active_torrents: -1,
    // A torrent with no sources must not hold a queue slot while others wait behind it.
    dont_count_slow_torrents: true,
    slow_torrent_dl_rate_threshold: 30, // KiB/s
    slow_torrent_ul_rate_threshold: 30,
    slow_torrent_inactive_timer: 120, // seconds
    max_connec: 500,
    max_connec_per_torrent: 100,
    // Sonarr/Radarr move (instead of copy) a download once it has stopped seeding. Without
    // hardlinks a copy of a 4K file takes minutes and doubles disk use, so stop right away.
    max_ratio_enabled: true,
    max_ratio: o.hardlinks ? 1 : 0,
    max_seeding_time_enabled: true,
    max_seeding_time: o.hardlinks ? 1440 : 0,
    max_ratio_act: 0, // stop; Sonarr/Radarr then import and remove it
    bypass_local_auth: true,
    bypass_auth_subnet_whitelist_enabled: true,
    bypass_auth_subnet_whitelist: '0.0.0.0/0',
  });

  for (const [name, client, kind] of [
    ['Sonarr', e.sonarr, 'tv'],
    ['Radarr', e.radarr, 'movies'],
  ] as const) {
    o.log(`Configuring ${name}…`);
    await provisionArr(client, kind, ip.qbittorrent, o.devices, o.plex, o.log);
    // The other library disks' folders, so items can live there (and be moved there).
    const sub = kind === 'tv' ? LIBRARY.tv : LIBRARY.movies;
    const roots = await client.get<{ path: string }[]>('/rootfolder').catch(() => [] as { path: string }[]);
    for (const slug of o.extraRoots ?? []) {
      const folder = `${diskMount(slug)}/${sub}`;
      if (!roots.some((r) => r.path.replace(/\/$/, '') === folder)) await client.post('/rootfolder', { path: folder }).catch((err) => o.log(`${name}: could not add ${folder} (${err instanceof Error ? err.message : err})`));
    }
    await arrProxy(client, name, o.vpn ? ip.gluetun : null, o.log, [ip.sonarr, ip.radarr, 'sonarr', 'radarr', 'cineharbor-sonarr', 'cineharbor-radarr']);
  }

  // Each disk's own downloads: after Main's client (above), each category before the client that names it.
  if (o.diskDownloads && (o.diskDownloads.disks.length || o.diskDownloads.offDisks.length)) {
    const dd = o.diskDownloads;
    dd.noted(await provisionDiskDownloads(e, { disks: dd.disks, offDisks: dd.offDisks, triggersOff: prefs?.triggers === 'set', qbitHost: ip.qbittorrent, makeDir: dd.makeDir, log: o.log }));
  }

  o.log('Configuring indexers…');
  await provisionProwlarr(e.prowlarr, ip, o.apiKeys, o.log, o.sitesNow, o.vpn);
}

/**
 * With the VPN on, Sonarr/Radarr reach the internet (their metadata servers, TMDB, images) through
 * gluetun's HTTP proxy, so the VPN's address is used: some internet providers block Cloudflare addresses
 * (Radarr's metadata server among them) at times, e.g. during football matches. Local addresses
 * (qBittorrent, Prowlarr) are reached directly. Plex on the Mac is reached as host.docker.internal, which the
 * engines do not count as a local address: it is named in the bypass list, or their "update Plex" message goes
 * to the proxy and fails. An engine set before that (an empty list) is written again at the next set-up.
 * Without the VPN: no proxy.
 */
export async function arrProxy(c: ArrClient, name: string, gluetun: string | null, log: (m: string) => void = () => {}, hosts: string[] = []) {
  try {
    const host = await c.get<Record<string, unknown>>('/config/host');
    // Saving these settings needs "Allowed Hosts" (unless sign-in is required): the addresses the other
    // engines use to reach it. CineHarbor itself uses 127.0.0.1, which is always allowed.
    if (!String(host.allowedHosts ?? '').trim() && hosts.length) host.allowedHosts = hosts.join(',');
    const want = gluetun
      ? { proxyEnabled: true, proxyType: 'http', proxyHostname: gluetun, proxyPort: GLUETUN_PROXY_PORT, proxyUsername: '', proxyPassword: '', proxyBypassFilter: PLEX_FROM_CONTAINERS, proxyBypassLocalAddresses: true }
      : { proxyEnabled: false };
    if (Object.entries(want).every(([k, v]) => host[k] === v)) return;
    await c.put('/config/host', { ...host, ...want });
    if (gluetun) log(`${name}: reaches the internet through the VPN`);
  } catch (err) {
    log(`${name}: could not set the VPN proxy (${err instanceof Error ? err.message : err})`);
  }
}

export async function provisionArr(c: ArrClient, kind: 'tv' | 'movies', qbitHost: string, devices: string[], plex?: ProvisionOptions['plex'], log: (m: string) => void = () => {}) {
  const folder = `/data/${kind === 'tv' ? LIBRARY.tv : LIBRARY.movies}`;

  const roots = await c.get<{ path: string }[]>('/rootfolder');
  if (!roots.some((r) => r.path.replace(/\/$/, '') === folder)) await c.post('/rootfolder', { path: folder });

  await c.upsertProvider('downloadclient', {
    name: QBIT_NAME,
    implementation: 'QBittorrent',
    fields: {
      host: qbitHost,
      port: CONTAINER_PORTS.qbittorrent,
      useSsl: false,
      ...(kind === 'tv' ? { tvCategory: 'tv' } : { movieCategory: 'movies' }),
    },
    extra: { enable: true, protocol: 'torrent', priority: 1, removeCompletedDownloads: true, removeFailedDownloads: true },
  });

  const naming = await c.get<Record<string, unknown>>('/config/naming');
  await c.put(
    '/config/naming',
    kind === 'movies'
      ? {
          ...naming,
          renameMovies: true,
          replaceIllegalCharacters: true,
          movieFolderFormat: '{Movie CleanTitle} ({Release Year}) {imdb-{ImdbId}}',
          standardMovieFormat: '{Movie CleanTitle} ({Release Year}) {imdb-{ImdbId}} - {Quality Full}{ [MediaInfo VideoDynamicRangeType]}',
        }
      : {
          ...naming,
          renameEpisodes: true,
          replaceIllegalCharacters: true,
          seriesFolderFormat: '{Series TitleYear} {tvdb-{TvdbId}}',
          seasonFolderFormat: 'Season {season:00}',
          specialsFolderFormat: 'Specials',
          standardEpisodeFormat: '{Series TitleYear} - S{season:00}E{episode:00} - {Episode CleanTitle} [{Quality Full}]{[MediaInfo VideoDynamicRangeType]}',
          dailyEpisodeFormat: '{Series TitleYear} - {Air-Date} - {Episode CleanTitle} [{Quality Full}]',
          animeEpisodeFormat: '{Series TitleYear} - S{season:00}E{episode:00} - {Episode CleanTitle} [{Quality Full}]',
        },
  );

  const mm = await c.get<Record<string, unknown>>('/config/mediamanagement');
  await c.put('/config/mediamanagement', {
    ...mm,
    copyUsingHardlinks: true,
    importExtraFiles: true,
    extraFileExtensions: 'srt,ass,ssa,sub,idx',
    deleteEmptyFolders: true,
  });

  // Plex may be off right now; that must not block the engines. Retried on the next start.
  if (plex) await provisionPlexConnection(c, kind, plex).catch(() => {});

  // Custom formats (by name), then the quality profile that scores them.
  const existingCfs = await c.get<{ id: number; name: string }[]>('/customformat');
  const cfIds = new Map<string, number>();
  for (const def of CUSTOM_FORMATS) {
    const found = existingCfs.find((x) => x.name === def.name);
    const saved = found
      ? await c.put<{ id: number }>(`/customformat/${found.id}`, { ...def, id: found.id })
      : await c.post<{ id: number }>('/customformat', def);
    cfIds.set(def.name, saved.id);
  }
  // Sonarr: a whole-season pack gets a bonus, so with equal quality Sonarr takes the pack (many more
  // seeders, one download) instead of one torrent per episode — catching up on an old show otherwise
  // means hundreds of single-episode torrents with one seeder each. Only where Sonarr knows "release type".
  let seasonPackFormat = false;
  if (kind === 'tv') {
    try {
      type Field = { name: string; selectOptions?: { value: number; name: string }[] };
      const schema = await c.get<{ implementation: string; fields: Field[] }[]>('/customformat/schema');
      const spec = schema.find((x) => x.implementation === 'ReleaseTypeSpecification');
      const option = spec?.fields.find((f) => f.name === 'value')?.selectOptions?.find((o) => /season/i.test(o.name));
      if (spec && option) {
        const def = { name: SEASON_PACK, includeCustomFormatWhenRenaming: false, specifications: [{ name: 'Season pack', implementation: 'ReleaseTypeSpecification', negate: false, required: true, fields: [{ name: 'value', value: option.value }] }] };
        const found = existingCfs.find((x) => x.name === SEASON_PACK);
        const saved = found ? await c.put<{ id: number }>(`/customformat/${found.id}`, { ...def, id: found.id }) : await c.post<{ id: number }>('/customformat', def);
        const back = await c.get<{ specifications: { implementation: string; fields: { name: string; value: unknown }[] }[] }>(`/customformat/${saved.id}`);
        seasonPackFormat = back.specifications.some((x) => x.implementation === 'ReleaseTypeSpecification' && x.fields.some((f) => f.name === 'value' && f.value === option.value));
        if (!seasonPackFormat) await c.delete(`/customformat/${saved.id}`).catch(() => {});
      } else log('Sonarr: this version cannot tell season packs apart — no season pack preference');
    } catch (err) {
      log(`Sonarr: could not add the season pack preference (${err instanceof Error ? err.message : err})`);
    }
  }
  // Radarr: accept English or the movie's original language. Its default ("Original" only) rejects
  // every English release when the movie's metadata names another original language (e.g. an English
  // film listed as Spanish). Language "Any" plus a format that blocks releases in neither language.
  let anyLanguage = false;
  if (kind === 'movies') {
    const def = {
      name: FOREIGN_ONLY,
      includeCustomFormatWhenRenaming: false,
      specifications: [
        { name: 'Not English', implementation: 'LanguageSpecification', negate: false, required: true, fields: [{ name: 'value', value: 1 }, { name: 'exceptLanguage', value: true }] },
        { name: 'Not original', implementation: 'LanguageSpecification', negate: false, required: true, fields: [{ name: 'value', value: -2 }, { name: 'exceptLanguage', value: true }] },
        // A language Radarr could not read ("MULTI3", no tag) is not "foreign": leave it alone.
        { name: 'Not unknown', implementation: 'LanguageSpecification', negate: false, required: true, fields: [{ name: 'value', value: 0 }, { name: 'exceptLanguage', value: true }] },
      ],
    };
    try {
      const found = existingCfs.find((x) => x.name === def.name);
      const saved = found ? await c.put<{ id: number }>(`/customformat/${found.id}`, { ...def, id: found.id }) : await c.post<{ id: number }>('/customformat', def);
      // Only trust it if Radarr kept "except" on both conditions — without it the rule would block
      // exactly the releases it is meant to allow.
      const back = await c.get<{ specifications: { fields: { name: string; value: unknown }[] }[] }>(`/customformat/${saved.id}`);
      anyLanguage = back.specifications.length === 3 && back.specifications.every((x) => x.fields.some((f) => f.name === 'exceptLanguage' && f.value === true));
      if (!anyLanguage) {
        await c.delete(`/customformat/${saved.id}`).catch(() => {});
        log('Radarr: this version has no "except language" rule — keeping "original language only"');
      }
    } catch (err) {
      log(`Radarr: could not add the language rule (${err instanceof Error ? err.message : err}) — keeping "original language only"`);
    }
  }
  const allCfs = await c.get<{ id: number; name: string }[]>('/customformat');
  const scores: Record<string, number> = { ...formatScores(devices), [FOREIGN_ONLY]: -10000, ...(seasonPackFormat ? { [SEASON_PACK]: SEASON_PACK_SCORE } : {}) };

  const schema = await c.get<{ items: ProfileItem[]; [k: string]: unknown }>('/qualityprofile/schema');
  const profile = {
    ...schema,
    name: PROFILE_NAME,
    upgradeAllowed: true,
    cutoff: QUALITY_GROUPS.find((g) => g.name === '2160p')!.id,
    items: buildProfileItems(schema.items),
    minFormatScore: 0,
    cutoffFormatScore: CUTOFF_FORMAT_SCORE,
    minUpgradeFormatScore: 1,
    formatItems: allCfs.map((x) => ({ format: x.id, name: x.name, score: scores[x.name] ?? 0 })),
    ...(anyLanguage ? { language: { id: -1, name: 'Any' } } : {}),
  };
  const profiles = await c.get<{ id: number; name: string }[]>('/qualityprofile');
  const existing = profiles.find((p) => p.name === PROFILE_NAME);
  if (existing) await c.put(`/qualityprofile/${existing.id}`, { ...profile, id: existing.id });
  else await c.post('/qualityprofile', profile);
  if (kind === 'tv') {
    const sd = { ...profile, name: PROFILE_NAME_SD, items: buildProfileItems(schema.items, { sd: true }) };
    const existingSd = profiles.find((p) => p.name === PROFILE_NAME_SD);
    if (existingSd) await c.put(`/qualityprofile/${existingSd.id}`, { ...sd, id: existingSd.id });
    else await c.post('/qualityprofile', sd);
  }
}

const FOREIGN_ONLY = 'CH: Neither English nor original language';
const SEASON_PACK = 'CH: Season pack';
/**
 * Beats a single episode that is better only in audio (DD+ 10, Atmos 15), not one in HDR (50); and an
 * SDR pack, even with Atmos and DD+ (20+15+10 = 45), stays under the cutoff (50 = HDR), so the HDR upgrade still happens.
 */
export const SEASON_PACK_SCORE = 20;

async function provisionProwlarr(
  p: ArrClient,
  ip: ReturnType<typeof addresses>,
  keys: ProvisionOptions['apiKeys'],
  log: (m: string) => void,
  sitesNow: NonNullable<ProvisionOptions['sitesNow']> = { secrets: {}, settings: {} },
  vpn = false,
) {
  // Tag + FlareSolverr proxy for Cloudflare-protected sites.
  const tags = await p.get<{ id: number; label: string }[]>('/tag');
  const cfTag = tags.find((t) => t.label === 'flaresolverr') ?? (await p.post<{ id: number }>('/tag', { label: 'flaresolverr' }));
  await p.upsertProvider(
    'indexerProxy',
    {
      name: 'FlareSolverr',
      implementation: 'FlareSolverr',
      fields: { host: `http://${ip.flaresolverr}:${CONTAINER_PORTS.flaresolverr}/`, requestTimeout: 60 },
      extra: { tags: [cfTag.id] },
    },
    { forceSave: true },
  );

  const prowlarrUrl = `http://${ip.prowlarr}:${CONTAINER_PORTS.prowlarr}`;
  for (const [impl, host, port, apiKey] of [
    ['Sonarr', ip.sonarr, CONTAINER_PORTS.sonarr, keys.sonarr],
    ['Radarr', ip.radarr, CONTAINER_PORTS.radarr, keys.radarr],
  ] as const) {
    await p.upsertProvider(
      'applications',
      { name: impl, implementation: impl, fields: { prowlarrUrl, baseUrl: `http://${host}:${port}`, apiKey }, extra: { syncLevel: 'fullSync' } },
      { forceSave: true },
    );
  }

  // Public sites: a release with fewer than 3 seeders usually never finishes (stalled at "0 sources" for
  // days, e.g. single old episodes). The default app profile (public sites) asks for 3; a private site (
  // few but reliable seeders) gets its own profile with no minimum.
  const privateProfileId = await seedProfiles(p, log).catch((err) => {
    log(`Prowlarr: could not set the minimum seeders (${err instanceof Error ? err.message : err})`);
    return 1;
  });

  const schema = await p.get<{ definitionName: string }[]>('/indexer/schema');
  const available = new Set(schema.map((s) => s.definitionName));
  // Sites CineHarbor switched off (failing for a week) stay off across restarts until their retry.
  // Not read is not "none there": every site would be set up again, switched on. The failure goes up, and
  // the start of the engines tries again after a short wait.
  const existingIdx = await p.get<{ id: number; definitionName?: string; enable: boolean }[]>('/indexer');
  for (const gone of existingIdx.filter((x) => REMOVED_INDEXERS.includes(x.definitionName ?? ''))) {
    await p.delete(`/indexer/${gone.id}`).then(
      () => log(`Indexer ${gone.definitionName} removed (it kept failing)`),
      () => {},
    );
  }
  for (const idx of PUBLIC_INDEXERS) {
    const current = existingIdx.find((x) => x.definitionName === idx.definition);
    // Already set up: leave it (re-saving makes Prowlarr re-test the site, which takes minutes for
    // sites that are down and kept the engines "configuring" after every restart).
    if (current) continue;
    if (!available.has(idx.definition)) {
      log(`Indexer ${idx.definition} is not available in this Prowlarr version, skipping`);
      continue;
    }
    try {
      await p.upsertProvider(
        'indexer',
        {
          name: idx.definition,
          implementation: 'Cardigann',
          fields: {},
          extra: { definitionName: idx.definition, enable: true, appProfileId: 1, priority: 25, tags: idx.cf ? [cfTag.id] : [] },
          match: (x) => x.definitionName === idx.definition,
        },
        // Adding an indexer makes Prowlarr test the site, which can be slow (FlareSolverr).
        { forceSave: true, timeoutMs: 120_000 },
      );
    } catch (err) {
      // Sites go down or geo-block (HTTP 451) all the time; it is retried on the next start.
      const msg = err instanceof Error ? err.message : String(err);
      const detail = msg.match(/"errorMessage":\s*"([^"]+)"/)?.[1] ?? msg;
      log(`Indexer ${idx.definition} is unavailable right now (will retry later): ${detail}`);
    }
  }

  // Each installed private site's own indexer (sites/index.ts), set up here where the site's was before the split, with
  // its account as it was read when this start began (`sitesNow`).
  for (const site of sites()) await site.provision?.(p, { ...sitesNow, vpn, privateProfileId, available, log });
}

/** Sonarr/Radarr → Plex: refresh the library as soon as a file is imported, upgraded, renamed or deleted. */
export async function provisionPlexConnection(c: ArrClient, kind: 'tv' | 'movies', plex: { token: string; libraryRoot: string }) {
  const events =
    kind === 'movies'
      ? { onDownload: true, onUpgrade: true, onRename: true, onMovieDelete: true, onMovieFileDelete: true, onMovieFileDeleteForUpgrade: true }
      : { onDownload: true, onUpgrade: true, onImportComplete: true, onRename: true, onSeriesDelete: true, onEpisodeFileDelete: true, onEpisodeFileDeleteForUpgrade: true };
  await c.upsertProvider(
    'notification',
    {
      name: 'CineHarbor Plex',
      implementation: 'PlexServer',
      fields: {
        host: PLEX_FROM_CONTAINERS,
        port: 32400,
        useSsl: false,
        authToken: plex.token,
        updateLibrary: true,
        // Engines see the library as /data; Plex sees the real folder on the Mac.
        mapFrom: '/data',
        mapTo: plex.libraryRoot,
      },
      extra: events,
    },
    { forceSave: true },
  );
}

export const PUBLIC_MIN_SEEDERS = 3;

/** App profiles: the default one (public sites) needs 3 seeders; a private one has no minimum. */
async function seedProfiles(p: ArrClient, log: (m: string) => void): Promise<number> {
  type Prof = { id: number; name: string; enableRss: boolean; enableAutomaticSearch: boolean; enableInteractiveSearch: boolean; minimumSeeders: number };
  const list = await p.get<Prof[]>('/appprofile');
  const def = list.find((x) => x.id === 1) ?? list[0];
  if (def && def.minimumSeeders !== PUBLIC_MIN_SEEDERS) {
    await p.put(`/appprofile/${def.id}`, { ...def, minimumSeeders: PUBLIC_MIN_SEEDERS });
    log(`Prowlarr: public sites now need at least ${PUBLIC_MIN_SEEDERS} seeders (fewer usually never finish)`);
  }
  const priv = list.find((x) => x.name === PRIVATE_PROFILE);
  if (priv) {
    if (priv.minimumSeeders !== 1) await p.put(`/appprofile/${priv.id}`, { ...priv, minimumSeeders: 1 });
    return priv.id;
  }
  const made = await p.post<Prof>('/appprofile', { name: PRIVATE_PROFILE, enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, minimumSeeders: 1 });
  return made.id;
}
