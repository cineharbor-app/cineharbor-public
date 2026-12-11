import fs from 'node:fs';
import path from 'node:path';
import { http } from './http.ts';
import { configDir, CONTAINER_PORTS, GLUETUN_PROXY_PORT } from '../stack/layout.ts';

/** Bazarr writes its API key into config.yaml on first start; we adopt it. */
export function readBazarrApiKey(): string | null {
  const file = path.join(configDir('bazarr'), 'config', 'config.yaml');
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8').match(/^auth:\s*\n(?:\s+.*\n)*?\s+apikey:\s*'?([0-9a-f]{32})'?/m)?.[1] ?? null;
}

export interface SubtitleResult {
  provider: string;
  subtitle: string;
  language: string;
  hearing_impaired: string | boolean;
  forced: string | boolean;
  score: number;
  orig_score?: number;
  release_info: string[];
  uploader?: string;
  url?: string;
  matches?: string[];
  dont_matches?: string[];
  original_format?: string | boolean;
}

/** Bazarr API client (form-encoded writes, X-API-KEY auth). */
export class BazarrClient {
  constructor(
    public baseUrl: string,
    private apiKey: string,
  ) {}

  private headers() {
    return { 'X-API-KEY': this.apiKey };
  }

  get<T>(p: string, timeoutMs?: number) {
    return http<T>(`${this.baseUrl}/api${p}`, { headers: this.headers(), timeoutMs });
  }

  /** Bazarr expects repeated keys for lists ("languages-enabled=he&languages-enabled=en"). */
  post<T>(p: string, form: Record<string, string | number | boolean | string[]>, timeoutMs?: number) {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (Array.isArray(v)) v.forEach((x) => body.append(k, x));
      else body.append(k, String(v));
    }
    return http<T>(`${this.baseUrl}/api${p}`, { method: 'POST', body, headers: this.headers(), timeoutMs });
  }

  /** DELETE with its parameters in the query (e.g. one subtitle file). */
  del<T>(p: string, params: Record<string, string | number>, timeoutMs?: number) {
    const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    return http<T>(`${this.baseUrl}/api${p}?${q}`, { method: 'DELETE', headers: this.headers(), timeoutMs });
  }

  /** PATCH with its parameters in the query (Bazarr's subtitle tools: translate, sync…). */
  patch<T>(p: string, params: Record<string, string | number>, timeoutMs?: number) {
    const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    return http<T>(`${this.baseUrl}/api${p}?${q}`, { method: 'PATCH', headers: this.headers(), timeoutMs });
  }

  /** `start_time`: when the engine's process started (seconds), new at each restart (engines/wizdomname.ts). */
  status() {
    return this.get<{ data: { bazarr_version: string; start_time?: number } }>('/system/status');
  }
}

export interface SubtitleCredentials {
  opensubtitlesUsername?: string;
  opensubtitlesPassword?: string;
  ktuvitEmail?: string;
  ktuvitHashedPassword?: string;
  subdlApiKey?: string;
  subsourceApiKey?: string;
  geminiApiKey?: string;
  geminiModel?: string;
}

/**
 * Hebrew + English for everything. Embedded subtitles count (no extra download when present).
 * Subtitles that are not an exact release match are re-timed to the audio (ffsubsync) and checked.
 */
export async function provisionBazarr(
  b: BazarrClient,
  o: { sonarr: { host: string; apiKey: string }; radarr: { host: string; apiKey: string }; creds: SubtitleCredentials; proxy?: string | null },
) {
  const providers = ['embeddedsubtitles', 'wizdom', 'yifysubtitles'];
  if (o.creds.opensubtitlesUsername && o.creds.opensubtitlesPassword) providers.push('opensubtitlescom');
  if (o.creds.subdlApiKey) providers.push('subdl');
  if (o.creds.subsourceApiKey) providers.push('subsource');

  const item = (id: number, language: string) => ({ id, language, audio_exclude: 'False', audio_only_include: 'False', hi: 'False', forced: 'False' });
  const profiles = [
    // Hebrew is the cutoff (the owner, 13 November 2026: English only when no Hebrew was found): once an item has Hebrew,
    // English is no longer missing, so no later search spends a site's daily downloads on it. Nothing on disk is deleted.
    { profileId: 1, name: 'Hebrew + English', items: [item(1, 'he'), item(2, 'en')], cutoff: 1, mustContain: [], mustNotContain: [], originalFormat: false, tag: null },
  ];

  await b.post(
    '/system/settings',
    {
      'languages-enabled': ['he', 'en'],
      'languages-profiles': JSON.stringify(profiles),
      'settings-general-enabled_providers': providers,
      'settings-general-serie_default_enabled': true,
      'settings-general-serie_default_profile': 1,
      'settings-general-movie_default_enabled': true,
      'settings-general-movie_default_profile': 1,
      'settings-general-use_embedded_subs': true,
      // Every track inside a video is listed, whatever its language. Bazarr's default hides those outside the
      // profile, so a file with eight tracks showed two. What is wanted (and so "missing") stays Hebrew and English.
      'settings-general-embedded_subs_show_desired': false,
      'settings-general-adaptive_searching': true,
      // An item not found is searched at every walk for a week after its first try (the engine's default is three), then
      // weekly: a show of hundreds of episodes that arrived at once no longer fills three weeks of walks. A new episode's
      // Hebrew, out a day or two after it airs, is still within its first week. 1w is the lowest the engine accepts.
      'settings-general-adaptive_searching_delay': '1w',
      'settings-general-adaptive_searching_delta': '1w',
      'settings-general-upgrade_subs': true,
      'settings-general-days_to_upgrade_subs': 14,
      'settings-general-wanted_search_frequency': 6,
      'settings-general-wanted_search_frequency_movie': 6,
      'settings-general-minimum_score': 80,
      'settings-general-minimum_score_movie': 60,
      'settings-general-use_sonarr': true,
      'settings-sonarr-ip': o.sonarr.host,
      'settings-sonarr-port': CONTAINER_PORTS.sonarr,
      'settings-sonarr-apikey': o.sonarr.apiKey,
      'settings-general-use_radarr': true,
      'settings-radarr-ip': o.radarr.host,
      'settings-radarr-port': CONTAINER_PORTS.radarr,
      'settings-radarr-apikey': o.radarr.apiKey,
      // Re-time non-perfect matches to the audio, and verify the result.
      'settings-subsync-use_subsync': true,
      'settings-subsync-use_subsync_threshold': true,
      'settings-subsync-subsync_threshold': 96,
      'settings-subsync-use_subsync_movie_threshold': true,
      'settings-subsync-subsync_movie_threshold': 86,
      'settings-subsync-max_offset_seconds': 120,
      'settings-opensubtitlescom-username': o.creds.opensubtitlesUsername ?? '',
      'settings-opensubtitlescom-password': o.creds.opensubtitlesPassword ?? '',
      'settings-opensubtitlescom-include_machine_translated': false,
      'settings-opensubtitlescom-include_ai_translated': false,
      'settings-ktuvit-email': o.creds.ktuvitEmail ?? '',
      'settings-ktuvit-hashed_password': o.creds.ktuvitHashedPassword ?? '',
      'settings-subdl-api_key': o.creds.subdlApiKey ?? '',
      'settings-subsource-apikey': o.creds.subsourceApiKey ?? '',
      // Translation (only when asked for, per movie/episode): Gemini when a key is set.
      ...(o.creds.geminiApiKey
        ? { 'settings-translator-translator_type': 'gemini', 'settings-translator-gemini_keys': [o.creds.geminiApiKey], 'settings-translator-gemini_model': o.creds.geminiModel || 'gemini-2.5-flash' }
        : {}),
      // With the VPN on, the subtitle sites are reached through it (gluetun's proxy): some internet providers
      // block Cloudflare addresses at times, e.g. during football matches (Wizdom among them). Sonarr, Radarr and
      // local addresses directly, and Google (Gemini translation: not blocked, and better without the extra hop).
      ...(o.proxy
        ? {
            'settings-proxy-type': 'http',
            'settings-proxy-url': o.proxy,
            'settings-proxy-port': GLUETUN_PROXY_PORT,
            'settings-proxy-exclude': ['localhost', '127.0.0.1', o.sonarr.host, o.radarr.host, '172.29.0.0/16', '192.168.0.0/16', '10.0.0.0/8', 'host.docker.internal', 'googleapis.com'],
          }
        : { 'settings-proxy-type': 'None' }), // Bazarr reads "None" as no proxy
      'settings-analytics-enabled': false,
      'settings-general-auto_update': false,
    },
    60_000,
  );
}
