import type { Db } from './db.ts';
import { sites } from './sites/index.ts';

export interface LibraryDisk {
  /** Stable id, used in the engines' paths (/disks/<slug>). */
  slug: string;
  /** Volume name, as shown. */
  name: string;
  /** Library folder on the Mac, e.g. /Volumes/Fast SSD/CineHarbor. */
  root: string;
  /**
   * Its downloads (docs 6.25): `off` (missing = off: no mount in qBittorrent, no client, no category), `on` (mounted in
   * qBittorrent, its categories and two clients), `closed` (on, but no new title homed there), `draining` (clients
   * parked, the mount kept while a torrent is saved on it; turns off by itself on a list really read that holds none).
   */
  downloads?: DiskDownloads;
  /**
   * Core's own: its clients carry `park-<slug>` (no title carries it, so no new grab goes there) instead of `disk-<slug>`. `films-only`: its link proof passed, Radarr's client is
   * open (`open: ['radarr']`, the canary's way there), Sonarr's stays parked until stage (b).
   */
  parked?: { since: number; why: 'draining' | 'link-proof' | 'films-only'; open?: ('sonarr' | 'radarr')[] } | null;
}

export type DiskDownloads = 'off' | 'on' | 'closed' | 'draining';

/** User-facing settings. Everything has a sensible default so the app works out of the box. */
export interface Settings {
  setupComplete: boolean;
  language: 'he' | 'en';
  /** Language of movie/show titles and summaries (independent of the interface language). */
  contentLanguage: 'he' | 'en';
  libraryRoot: string | null;
  /**
   * More library disks besides the main one (which also holds the downloads). Each is mounted into the
   * engines at /disks/<slug>, with its own Movies and TV folders; items can be moved between disks.
   */
  libraryDisks?: LibraryDisk[];
  /** Where new movies/shows go: 'main' or a library disk's slug. */
  newItemsDisk?: string;
  vpn: {
    provider: 'nordvpn' | 'other' | 'none' | null;
    /** gluetun provider id when provider is 'other' (e.g. "protonvpn"). */
    otherProvider?: string;
    /** Exit country (NordVPN country name, e.g. "Netherlands"). Unset or 'auto' = nearest P2P server. */
    serverCountries?: string;
    /** Optional city within the country (e.g. "Amsterdam"). */
    serverCity?: string;
  };
  devices: string[];
  rules: Rules;
  /**
   * The stuck limit (engines/stucklimit.ts): at most 30 downloads with no source try at once, the others take turns.
   * On unless false (PATCH /api/settings `{ "stuckLimit": false }`); turned off, it starts every download it stopped.
   */
  stuckLimit?: boolean;
  /**
   * The lead's kill switch of the disk placement work (docs 6.25): `PATCH /api/settings { "diskDownloads": false }` stops
   * every step of the stage (nothing is restarted for it, nothing is undone). On unless false.
   */
  diskDownloads?: boolean;
  /** Send the system log to the diagnostics repo every 12 hours. */
  autoDiagnostics?: boolean;
  /** Viewing mode: slower downloads and seeding while somebody watches through Plex (see system/viewing.ts). */
  viewing?: ViewingSettings;
  /** English sound by default: when a file would start in another language and has an English track (see plex/sound.ts). */
  plexSound?: SoundSettings;
}

export type SoundSettings = { english: boolean };

/** `up` / `down` in bytes per second, 0 = that direction is not slowed. */
export type ViewingSettings = { enabled: boolean; up: number; down: number };
/**
 * The only speeds that can be chosen. A fixed list: a typed 0 would mean "no limit at all" to qBittorrent,
 * and it keeps its limits in whole KiB, so every value is a multiple of 1024.
 */
export const VIEWING_UP = [0, 256000, 512000, 1048576, 2097152];
export const VIEWING_DOWN = [0, 1048576, 2097152, 5242880, 10485760];

export interface Rules {
  movies: {
    enabled: boolean;
    minImdbRating: number;
    minImdbVotes: number;
    /** TMDB genre ids that are not downloaded automatically (shown in "Not downloaded"). */
    excludedGenres: number[];
    /** TMDB original-language codes ("zh", "hi") that are not downloaded automatically (shown in "Not downloaded"). */
    excludedLanguages: string[];
    /** How far back (days since digital release) to look for new movies. */
    lookbackDays: number;
  };
  tv: {
    enabled: boolean;
    minImdbRating: number;
    minImdbVotes: number;
    excludedGenres: number[];
    excludedLanguages: string[];
    /** TMDB network ids whose new shows are followed automatically. */
    networks: number[];
    /** How long after the premiere a show is still considered "new". */
    lookbackDays: number;
  };
}

/** Big streaming services / premium networks. TMDB network ids. */
export const DEFAULT_NETWORKS = [
  49, // HBO
  3186, // Max
  213, // Netflix
  2552, // Apple TV+
  2739, // Disney+
  1024, // Prime Video
  453, // Hulu
  88, // FX
  174, // AMC
  67, // Showtime
  4330, // Paramount+
  3353, // Peacock
  4, // BBC One
  332, // BBC Two
  318, // Starz
];

export const DEFAULT_RULES: Rules = {
  // No language is excluded by default: the app is shared, and nobody's taste is the default.
  movies: { enabled: true, minImdbRating: 6.5, minImdbVotes: 1000, excludedGenres: [27, 99], excludedLanguages: [], lookbackDays: 60 },
  tv: {
    enabled: true,
    minImdbRating: 7.0,
    minImdbVotes: 1000,
    // Documentary, Reality, Talk, News, Soap, Kids
    excludedGenres: [99, 10764, 10767, 10763, 10766, 10762],
    excludedLanguages: [],
    networks: DEFAULT_NETWORKS,
    lookbackDays: 60,
  },
}

/**
 * The shared settings' defaults. An installed private site adds its own (its `settingsDefaults`, whose keys its folder
 * adds to `Settings`), each at the place its keys had before the split: the stored settings and the answers keep their
 * order.
 */
const SHARED_DEFAULTS: Settings = {
  setupComplete: false,
  language: 'he',
  contentLanguage: 'he',
  libraryRoot: null,
  libraryDisks: [],
  newItemsDisk: 'main',
  vpn: { provider: null },
  devices: [],
  rules: DEFAULT_RULES,
  // Every setting needs a default here: update() only stores known keys.
  // The disk placement's kill switch (docs 6.25): on unless the lead sets it false.
  diskDownloads: true,
  // On unless false (engines/stucklimit.ts); without this key, PATCH `{ "stuckLimit": false }` was dropped.
  stuckLimit: true,
  autoDiagnostics: true,
  // On by default: the owner asked for no button to press before a film.
  viewing: { enabled: true, up: 512000, down: 2097152 },
  // On by default: the owner asked for the behaviour.
  plexSound: { english: true },
};

/** `base` with each site's defaults put after the key it names, in the sites' order (a key named by none: at the end). */
export function withSiteDefaults(base: Settings, extra: readonly { after: keyof Settings; values: Partial<Settings> }[]): Settings {
  const out: Record<string, unknown> = {};
  const put = (values: Partial<Settings>) => Object.assign(out, values);
  for (const [k, v] of Object.entries(base)) {
    out[k] = v;
    for (const e of extra) if (e.after === k) put(e.values);
  }
  for (const e of extra) if (!(e.after in base)) put(e.values);
  return out as unknown as Settings;
}

export const DEFAULT_SETTINGS: Settings = withSiteDefaults(SHARED_DEFAULTS, sites().flatMap((s) => s.settingsDefaults ?? []));

const VIEWING_DEFAULT = DEFAULT_SETTINGS.viewing as ViewingSettings;

/** The only reader of the viewing settings: fields added later get their defaults (get() merges top-level keys only). */
export const viewingSettings = (s: SettingsStore): ViewingSettings => ({ ...VIEWING_DEFAULT, ...s.get().viewing });

/**
 * The only writer: changes just the fields sent, in one synchronous read-modify-write, so a second device
 * that changes another field does not write back the old value of this one. Nothing is saved when any
 * field is wrong.
 */
export function changeViewingSettings(s: SettingsStore, body: unknown): { ok: ViewingSettings } | { error: 'bad_speed' | 'bad_request' } {
  if (!body || typeof body !== 'object') return { error: 'bad_request' };
  const b = body as Record<string, unknown>;
  if (b.enabled === undefined && b.up === undefined && b.down === undefined) return { error: 'bad_request' };
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return { error: 'bad_request' };
  if (b.up !== undefined && !VIEWING_UP.includes(b.up as number)) return { error: 'bad_speed' };
  if (b.down !== undefined && !VIEWING_DOWN.includes(b.down as number)) return { error: 'bad_speed' };
  const next: ViewingSettings = { ...viewingSettings(s) };
  if (b.enabled !== undefined) next.enabled = b.enabled as boolean;
  if (b.up !== undefined) next.up = b.up as number;
  if (b.down !== undefined) next.down = b.down as number;
  s.update({ viewing: next });
  return { ok: next };
}

const SOUND_DEFAULT = DEFAULT_SETTINGS.plexSound as SoundSettings;
/** The only reader of the sound's switch (made the way the viewing switch is: fields added later get their defaults). */
export const soundSettings = (s: SettingsStore): SoundSettings => ({ ...SOUND_DEFAULT, ...s.get().plexSound });
/** The only writer: `{ enabled }` from the Settings card. Nothing is saved when it is not a yes or a no. */
export function changeSoundSettings(s: SettingsStore, body: unknown): { ok: SoundSettings } | { error: 'bad_request' } {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (!b || typeof b.enabled !== 'boolean') return { error: 'bad_request' };
  const next: SoundSettings = { ...soundSettings(s), english: b.enabled };
  s.update({ plexSound: next });
  return { ok: next };
}

export class SettingsStore {
  constructor(private db: Db) {}

  get(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const stored: Record<string, unknown> = {};
    for (const r of rows) stored[r.key] = JSON.parse(r.value);
    const merged = { ...DEFAULT_SETTINGS, ...stored } as Settings;
    // Deep-merge rules so new rule fields added in later versions get their defaults.
    const r = (stored.rules ?? {}) as Partial<Rules>;
    merged.rules = { movies: { ...DEFAULT_RULES.movies, ...r.movies }, tv: { ...DEFAULT_RULES.tv, ...r.tv } };
    return merged;
  }

  update(patch: Partial<Settings>): Settings {
    const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
    const upsert = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.has(key) || value === undefined) continue;
      upsert.run(key, JSON.stringify(value));
    }
    return this.get();
  }
}
