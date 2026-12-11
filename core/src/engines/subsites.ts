import fs from 'node:fs';
import path from 'node:path';
import { COMPOSE_FILE, configDir } from '../stack/layout.ts';
import type { BazarrClient } from './bazarr.ts';

/**
 * The subtitle sites now: which of them the subtitle engine asks, and which rest, why and until when.
 *
 * The engine's own answer (`GET /api/providers`) names each enabled site, its state ("Good" or the name of the refusal
 * that made it rest) and when it is tried again in relative words only ("in 5 hours"). The exact end of a rest is kept
 * by the engine in a file of its own (`config/throttled_providers.dat`, Bazarr's `set_throttled_providers`): Python's
 * printout of a dict, `{'opensubtitlescom': ('DownloadLimitExceeded', datetime.datetime(2026, 11, 13, 20, 15, 3, 120000),
 * '6 hours')}`, the time a naive one on the container's clock (its `TZ`, which Core writes into the compose file). An hour
 * is shown only when that record, its clock and the engine's answer agree: an hour that is a guess is never shown.
 */

export type SiteWhy = 'limit' | 'busy' | 'signin' | 'site_error' | 'other';

export interface SiteNow {
  /** The engine's own name of the site (`opensubtitlescom`). */
  id: string;
  /** Its name for the screen. */
  name: string;
  state: 'ok' | 'resting';
  why?: SiteWhy;
  /** When the rest ends (ISO, UTC), only when it is known exactly. */
  until?: string;
}

/** The sites CineHarbor can switch on, by their names on the screen. A site not in the table keeps the engine's name. */
export const SITE_NAMES: Record<string, string> = {
  opensubtitlescom: 'OpenSubtitles',
  subdl: 'SubDL',
  subsource: 'SubSource',
  wizdom: 'Wizdom',
  yifysubtitles: 'YIFY',
  ktuvit: 'Ktuvit',
};

/** "Providers" of the engine that are no site: the tracks inside the video file. */
export const NOT_A_SITE = new Set(['embeddedsubtitles']);

/** The engine's refusal names (Bazarr's throttle table and the sites' own exceptions), in the window's five words. */
const WHY: Record<string, SiteWhy> = {
  DownloadLimitExceeded: 'limit',
  SearchLimitReached: 'limit',
  TooManyRequests: 'busy',
  APIThrottled: 'busy',
  AuthenticationError: 'signin',
  ConfigurationError: 'signin',
  PaymentRequired: 'signin',
  ServiceUnavailable: 'site_error',
  HTTPError: 'site_error',
  SSLError: 'site_error',
  ProviderError: 'site_error',
  ParseResponseError: 'site_error',
  ConnectionError: 'site_error',
  ConnectTimeout: 'site_error',
  ReadTimeout: 'site_error',
  Timeout: 'site_error',
  timeout: 'site_error',
  ProxyError: 'site_error',
};

export const whyOf = (reason: string): SiteWhy => WHY[reason] ?? 'other';

export const siteName = (id: string) => SITE_NAMES[id] ?? id;

type Local = [number, number, number, number, number, number];

/** The rests in the engine's record: per site its reason and the end as the container's clock writes it. */
export function parseRests(text: string | null): Record<string, { reason: string; local: Local }> {
  const out: Record<string, { reason: string; local: Local }> = {};
  if (!text) return out;
  const re = /'([\w.-]+)'\s*:\s*\(\s*'([\w.]+)'\s*,\s*datetime\.datetime\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d+))?(?:\s*,\s*(\d+))?(?:\s*,\s*(\d+))?(?:\s*,\s*\d+)?\s*\)/g;
  for (const m of text.matchAll(re)) {
    out[m[1]] = { reason: m[2], local: [Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0), Number(m[7] ?? 0), Number(m[8] ?? 0)] };
  }
  return out;
}

/** The wall clock of `ms` in a time zone, as numbers (null: the zone is not known). */
function wall(ms: number, zone: string): Local | null {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms));
    const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    return [n('year'), n('month'), n('day'), n('hour'), n('minute'), n('second')];
  } catch {
    return null;
  }
}

/**
 * The moment a wall-clock time of a zone names; null when the zone is not known, or the time is not one moment (the
 * hour a clock goes back names two, the hour it skips names none).
 */
export function zonedToEpoch(local: Local, zone: string): number | null {
  const asUtc = Date.UTC(local[0], local[1] - 1, local[2], local[3], local[4], local[5]);
  const same = (ms: number) => {
    const w = wall(ms, zone);
    return !!w && w.every((x, i) => x === local[i]);
  };
  // Every offset the zone could have that day: the candidates are the wall time minus each.
  const found = new Set<number>();
  for (const probe of [asUtc - 36e5 * 14, asUtc, asUtc + 36e5 * 14]) {
    const w = wall(probe, zone);
    if (!w) return null;
    const offset = Date.UTC(w[0], w[1] - 1, w[2], w[3], w[4], w[5]) - Math.floor(probe / 1000) * 1000;
    const ms = asUtc - offset;
    if (same(ms)) found.add(ms);
  }
  return found.size === 1 ? [...found][0] : null;
}

/** A rest longer than this is not one the engine's table gives (its longest is 12 hours; SubDL's until midnight GMT). */
const LONGEST_REST_MS = 26 * 3600e3;

/**
 * The sites as the engine answers them, with an exact end where its record, its clock and its answer agree: the record
 * names the same reason the answer gives, the zone is known, and the end is ahead and not further than any rest.
 */
export function sitesNow(providers: { name: string; status?: string | null }[], restsText: string | null, zone: string | null, now: number): SiteNow[] {
  const rests = parseRests(restsText);
  return providers
    .filter((p) => p && typeof p.name === 'string' && !NOT_A_SITE.has(p.name))
    .map((p) => {
      const status = p.status ?? 'Good';
      if (status === 'Good') return { id: p.name, name: siteName(p.name), state: 'ok' as const };
      const r = rests[p.name];
      const end = r && r.reason === status && zone ? zonedToEpoch(r.local, zone) : null;
      const exact = end != null && end > now && end - now <= LONGEST_REST_MS;
      return { id: p.name, name: siteName(p.name), state: 'resting' as const, why: whyOf(status), ...(exact ? { until: new Date(end).toISOString() } : {}) };
    });
}

/** The rests in the engine's record alone (State now: asks no engine), those still ahead. */
export function restsFromRecord(restsText: string | null, zone: string | null, now: number): { id: string; name: string; why: SiteWhy; until: string | null }[] {
  const out: { id: string; name: string; why: SiteWhy; until: string | null }[] = [];
  for (const [id, r] of Object.entries(parseRests(restsText))) {
    if (NOT_A_SITE.has(id) || !zone) continue;
    const end = zonedToEpoch(r.local, zone);
    // An end that is not one moment is not known: the rest is said without it, unless it is plainly over.
    if (end != null && end <= now) continue;
    out.push({ id, name: siteName(id), why: whyOf(r.reason), until: end != null && end - now <= LONGEST_REST_MS ? new Date(end).toISOString() : null });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The engine's record of rests on the Mac (null: none written yet, or not readable). */
export function readRestsFile(): string | null {
  try {
    return fs.readFileSync(path.join(configDir('bazarr'), 'config', 'throttled_providers.dat'), 'utf8');
  } catch {
    return null;
  }
}

/** The subtitle engine's clock: the `TZ` Core wrote for its container (null: not written, or not readable). */
export function readEngineZone(): string | null {
  try {
    const c = JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8')) as { services?: { bazarr?: { environment?: { TZ?: unknown } } } };
    const tz = c.services?.bazarr?.environment?.TZ;
    return typeof tz === 'string' && tz ? tz : null;
  } catch {
    return null;
  }
}

/** One read of the engine's answer (10 s) and its record; nothing is saved. A failed read throws (the routes' own answers). */
export async function readSites(b: BazarrClient, o: { restsFile?: () => string | null; zone?: () => string | null; now?: number } = {}): Promise<{ sites: SiteNow[]; raw: { name: string; status: string; retry: string }[] }> {
  const r = await b.get<{ data: { name: string; status: string; retry: string }[] }>('/providers', 10_000);
  const raw = Array.isArray(r?.data) ? r.data : [];
  return { sites: sitesNow(raw, (o.restsFile ?? readRestsFile)(), (o.zone ?? readEngineZone)(), o.now ?? Date.now()), raw };
}

/** A search by hand that the engine refused because every site rests (its 500 with these words). */
export const allResting = (err: unknown) => {
  const e = err as { status?: number; body?: string } | null;
  return !!e && e.status === 500 && typeof e.body === 'string' && /All providers are throttled/i.test(e.body);
};

/** The report's section "Subtitle sites now": each enabled site, its state, why, until, and the engine's own words. */
export function sitesSection(r: Awaited<ReturnType<typeof readSites>>): string {
  if (!r.sites.length) return '(no site is enabled)';
  return r.sites
    .map((s) => {
      const own = r.raw.find((x) => x.name === s.id);
      const words = own ? `  (engine: ${own.status}${own.retry && own.retry !== '-' ? `, ${own.retry}` : ''})` : '';
      return `${s.name.padEnd(14)} ${s.state === 'ok' ? 'asked' : `resting: ${s.why}${s.until ? `, until ${s.until}` : ', until not known exactly'}`}${s.state === 'ok' ? '' : words}`;
    })
    .join('\n');
}
