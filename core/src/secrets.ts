import crypto from 'node:crypto';
import type { Db } from './db.ts';

/**
 * Credentials and API keys. Kept in their own table and never returned by /api/settings.
 * (Moving these into the macOS Keychain is planned; the interface stays the same.)
 */
export interface Secrets {
  sonarrApiKey: string;
  radarrApiKey: string;
  prowlarrApiKey: string;
  bazarrApiKey: string;
  nordvpnToken?: string;
  wireguardPrivateKey?: string;
  wireguardAddresses?: string;
  /** WireGuard preshared key (AirVPN, Windscribe): saved, replaced and cleared together with the private key. */
  wireguardPresharedKey?: string;
  tmdbApiKey?: string;
  opensubtitlesUsername?: string;
  opensubtitlesPassword?: string;
  ktuvitEmail?: string;
  ktuvitHashedPassword?: string;
  /** SubDL / SubSource API keys (free accounts): large catalogs with Hebrew. */
  subdlApiKey?: string;
  subsourceApiKey?: string;
  /** Google AI Studio key: Gemini translates subtitles into Hebrew when asked, and the model it picked. */
  geminiApiKey?: string;
  geminiModel?: string;
  plexToken?: string;
  plexClientId?: string;
  /** JSON of the NordVPN server in use, kept across restarts (see StackManager.vpnConfig). */
  vpnEndpoint?: string;
  telegramToken?: string;
  telegramChatId?: string;
  /** cloudflared connector token for remote access. */
  tunnelToken?: string;
  /** GitHub fine-grained token that can only write to the private diagnostics repo. */
  diagnosticsToken?: string;
  /** owner/repo the diagnostics token writes to (detected from the token). */
  diagnosticsRepo?: string;
  // An installed private site adds its own (its folder declares them on this interface).
  /**
   * Apple TV pairing (tv/appletv/pairing.ts). The keys of each paired Apple TV, as JSON by the box's mark; and the
   * random value the marks are made with (a mark names a box to this Mac only). Never in the state store, a log,
   * a report or an answer of the API.
   */
  appleTvPairings?: string;
  appleTvSalt?: string;
  /**
   * Video by AirPlay (tv/airplay/manager.ts): the keys of each Apple TV paired for AirPlay with a code, as JSON by
   * the box's mark. Kept like the Apple TV keys above: never in the state store, a log, a report or an answer.
   */
  airplayPairings?: string;
  /**
   * The Google TV Streamer's remote (tv/googletv/remote.ts): this Mac's own certificate and its key (PEM), and the
   * value the marks of a TV's key are made with, as JSON. The TV knows this remote by the certificate: a key, kept
   * like the Apple TV keys above, never in the state store, a log, a report or an answer.
   */
  googleTvClient?: string;
}

const newKey = () => crypto.randomBytes(16).toString('hex');

export class SecretsStore {
  constructor(private db: Db) {}

  private read(): Partial<Secrets> {
    const rows = this.db.prepare('SELECT key, value FROM secrets').all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  /** Returns all secrets, generating engine API keys on first use. */
  get(): Secrets {
    const s = this.read();
    const missing: Partial<Secrets> = {};
    for (const k of ['sonarrApiKey', 'radarrApiKey', 'prowlarrApiKey', 'bazarrApiKey'] as const) {
      if (!s[k]) missing[k] = newKey();
    }
    if (Object.keys(missing).length) this.set(missing);
    return { ...s, ...missing } as Secrets;
  }

  set(patch: Partial<Secrets>): void {
    const upsert = this.db.prepare(
      'INSERT INTO secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const del = this.db.prepare('DELETE FROM secrets WHERE key = ?');
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null || v === '') del.run(k);
      else upsert.run(k, String(v));
    }
  }
}
