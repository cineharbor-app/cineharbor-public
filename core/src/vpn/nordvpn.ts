import { HttpError, http } from '../engines/http.ts';

/**
 * How long home asks NordVPN for a token's key: well under the page's own limit of 30 seconds, so that a request
 * whose answer the page gave up on has ended at home by the time the page reads again.
 */
export const NORDVPN_KEY_LIMIT_MS = 15_000;

/**
 * Exchanges a NordVPN access token (Nord Account → Services → NordVPN → "Set up NordVPN manually"
 * → Generate new token) for the NordLynx (WireGuard) private key gluetun needs.
 */
export async function nordlynxPrivateKey(token: string): Promise<string> {
  const auth = Buffer.from(`token:${token.trim()}`).toString('base64');
  let res: unknown;
  try {
    res = await http<unknown>('https://api.nordvpn.com/v1/users/services/credentials', {
      headers: { Authorization: `Basic ${auth}` },
      timeoutMs: NORDVPN_KEY_LIMIT_MS,
    });
  } catch (err) {
    // A 401 is NordVPN's; a 403 only with NordVPN's own JSON (a challenge page in front of it answers 403 too).
    if (err instanceof HttpError && (err.status === 401 || (err.status === 403 && jsonObject(err.body)))) throw new Error(NORDVPN_REFUSED);
    throw err;
  }
  // An answer that is not a JSON object is somebody else's page (a portal, a proxy): NordVPN has said nothing.
  if (!isObject(res)) throw new Error('nordvpn_not_its_answer');
  const key = res.nordlynx_private_key;
  if (typeof key !== 'string' || !key) throw new Error(NORDVPN_REFUSED);
  return key;
}

/** NordVPN itself refused the token (only then is it "the token was refused"; anything else told nothing about it). */
export const NORDVPN_REFUSED = 'nordvpn_token_refused';
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const jsonObject = (text: string) => {
  try {
    return isObject(JSON.parse(text));
  } catch {
    return false;
  }
};

export interface WireguardEndpoint {
  hostname: string;
  ip: string;
  port: number;
  publicKey: string;
  country: string;
  city: string;
  load: number;
}

interface NordServer {
  hostname: string;
  station: string;
  load: number;
  status?: string;
  groups?: { identifier: string }[];
  locations: { country: { name: string; code: string; city?: { name: string } } }[];
  technologies: { identifier: string; metadata: { name: string; value: string }[] }[];
}

export interface NordCountry {
  id: number;
  name: string;
  code: string;
  cities: { id: number; name: string }[];
}

const API = 'https://api.nordvpn.com/v1';
const P2P = 'legacy_p2p';
const WG = 'wireguard_udp';

let countriesCache: { at: number; data: NordCountry[] } | null = null;

/** All NordVPN countries and cities (cached for a day). */
export async function nordCountries(): Promise<NordCountry[]> {
  if (countriesCache && Date.now() - countriesCache.at < 86_400_000) return countriesCache.data;
  const data = (await http<NordCountry[]>(`${API}/servers/countries`)).map((c) => ({
    id: c.id,
    name: c.name,
    code: c.code,
    cities: c.cities.map((x) => ({ id: x.id, name: x.name })),
  }));
  countriesCache = { at: Date.now(), data };
  return data;
}

function toEndpoint(s: NordServer): WireguardEndpoint | null {
  const key = s.technologies.find((t) => t.identifier === WG)?.metadata.find((m) => m.name === 'public_key')?.value;
  if (!key || !s.station || (s.status && s.status !== 'online')) return null;
  const loc = s.locations[0]?.country;
  return { hostname: s.hostname, ip: s.station, port: 51820, publicKey: key, country: loc?.name ?? '', city: loc?.city?.name ?? '', load: s.load };
}

const p2pFilters = () => new URLSearchParams({ 'filters[servers_technologies][identifier]': WG, 'filters[servers_groups][identifier]': P2P });

/**
 * Picks a live NordVPN P2P server with WireGuard (NordLynx):
 *  - city given  → least-loaded P2P server in that city
 *  - country     → NordVPN's recommendation in that country
 *  - neither     → NordVPN's recommendation nearest to this Mac (the Mac's own traffic is not tunneled),
 *                  skipping the UK, where many torrent sites are blocked by court order.
 * gluetun's built-in NordVPN list goes stale (servers move), so we always resolve live servers.
 */
export async function recommendedNordServer(country?: string, city?: string): Promise<WireguardEndpoint> {
  const countries = country || city ? await nordCountries() : [];
  const c = country ? countries.find((x) => x.name.toLowerCase() === country.toLowerCase() || x.code.toLowerCase() === country.toLowerCase()) : undefined;
  if (country && !c) throw new Error(`nordvpn_unknown_country: ${country}`);

  if (c && city) {
    const cityId = c.cities.find((x) => x.name.toLowerCase() === city.toLowerCase())?.id;
    if (cityId) {
      const q = p2pFilters();
      q.set('filters[country_city_id]', String(cityId));
      q.set('limit', '100');
      const servers = (await http<NordServer[]>(`${API}/servers?${q}`))
        .filter((s) => s.groups?.some((g) => g.identifier === P2P) ?? true)
        .map(toEndpoint)
        .filter((x): x is WireguardEndpoint => !!x)
        .sort((a, b) => a.load - b.load);
      if (servers.length) return servers[0];
    }
    // No P2P server in that city right now: fall back to the country.
  }

  const q = p2pFilters();
  q.set('limit', '10');
  if (c) q.set('filters[country_id]', String(c.id));
  const recs = (await http<NordServer[]>(`${API}/servers/recommendations?${q}`)).map(toEndpoint).filter((x): x is WireguardEndpoint => !!x);
  const pick = c ? recs[0] : recs.find((r) => r.country !== 'United Kingdom');
  if (pick) return pick;
  if (!c) return recommendedNordServer('Netherlands');
  throw new Error('nordvpn_no_server');
}
