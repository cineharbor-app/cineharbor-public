import { fromSite, siteTracker } from '../sites/index.ts';
import type { QbitClient } from './qbittorrent.ts';

/**
 * "Share" on a title's page: a short text with the title and a magnet link of its torrent, for the phone's share sheet.
 *
 * A private torrent is never shared. the private site's tracker address holds the owner's passkey, and a magnet of a private
 * site's torrent handed around can cost the account. Private is told by the torrent itself: its trackers (`fromSite`,
 * and any tracker address that carries a key) and qBittorrent's private flag (`private` in the list, `is_private` in
 * the torrent's properties). When any of these cannot be read, nothing is shared ("could not find out" means "do not").
 *
 * A public torrent's magnet is its info-hash only: no name and no tracker goes out (`buildMagnet`).
 */

/** What qBittorrent tells of one torrent, as far as the share reads it (qBittorrent 5: `private`; 4.x: not there). */
export interface ShareRow {
  hash: string;
  name?: string;
  tracker?: string;
  infohash_v1?: string;
  infohash_v2?: string;
  private?: boolean;
}

export type ShareAnswer =
  | { ok: true; title: string; magnet: string; text: string }
  /** From a private site (a private site's or any private torrent): never shared. */
  | { ok: false; why: 'private' }
  /** Its torrent is no longer in the download program (only the library file is left), or none is known for it. */
  | { ok: false; why: 'gone' }
  /** The download program did not answer: whether it is private cannot be told now, so nothing is shared. */
  | { ok: false; why: 'unknown' };

const HEX40 = /^[0-9a-f]{40}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * A tracker address that may go into a shared magnet: http(s) or udp, no user or password, no query, no fragment, and a
 * path that is only the usual announce (or nothing). Anything else may carry a key ("/<passkey>/announce",
 * "?passkey=…", "/announce/<key>", "/a/<key>") and is left out. Never a private site's address, whatever its shape.
 */
export function publicTracker(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/^(https?|udp):$/.test(u.protocol)) return false;
  if (u.username || u.password || u.search || u.hash) return false;
  if (siteTracker(u.hostname)) return false;
  // What goes into the magnet is the address as written, so it must be what was read: a folder step ("/<key>/../"), a
  // backslash or an encoded dot is folded away by the parser and would carry a key past the path check below.
  if (u.href !== url && u.href !== `${url}/`) return false;
  if (tokenHost(u.hostname)) return false;
  return /^\/?(announce(\.php)?)?\/?$/i.test(u.pathname);
}

/** A host name with a long token in it ("<passkey>.tracker.example"): a key, not a name. */
const tokenHost = (host: string) => host.split('.').some((l) => l.length >= 16 && /\d/.test(l) && /[a-z]/i.test(l));

/**
 * A tracker address that carries a key (a user and password, a query, or a long token in its path): the mark of a
 * private site, even on a torrent with no private flag. Such a torrent is not shared at all.
 */
export function keyedTracker(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/^(https?|udp):$/.test(u.protocol)) return false;
  // The address as written, too: a token the parser folds away ("/<key>/../announce") is still a key.
  const written = url.replace(/^[a-z]+:\/\/[^/\\?#]*/i, '');
  return !!(u.username || u.password || u.search) || tokenHost(u.hostname) || /\/[0-9a-z_-]{16,}(\/|$)/i.test(u.pathname) || /[/\\][0-9a-z_-]{16,}([/\\]|$)/i.test(written);
}

/**
 * The magnet: its info-hash only (v1 as btih; a v2-only torrent as btmh). The owner asked for the shortest link that
 * still works (Nov 30): a client finds the peers of a public torrent by itself (DHT), so no name and no tracker is
 * sent. The trackers are still read, but only to refuse a private torrent (`shareTorrent`). Null when no info-hash can
 * be told (then nothing is shared).
 */
export function buildMagnet(row: ShareRow, _trackers: string[]): string | null {
  // qBittorrent 4.4 and later name both hashes (v1 empty for a v2-only torrent, whose `hash` is its v2 hash cut short);
  // older ones name only `hash`, which is then the v1 hash.
  const v1 = typeof row.infohash_v1 === 'string' ? (HEX40.test(row.infohash_v1) ? row.infohash_v1 : null) : HEX40.test(row.hash) ? row.hash : null;
  const v2 = row.infohash_v2 && HEX64.test(row.infohash_v2) ? row.infohash_v2 : null;
  const parts: string[] = [];
  if (v1) parts.push(`xt=urn:btih:${v1.toLowerCase()}`);
  else if (v2) parts.push(`xt=urn:btmh:1220${v2.toLowerCase()}`);
  else return null;
  return `magnet:?${parts.join('&')}`;
}

/** The share text: the title on the first line (an episode with its season and episode), the magnet on the second. */
export const shareText = (title: string, magnet: string) => `${title}\n${magnet}`;

/** "Show S01E02 · Its Title" for an episode; a film's own title (with its year when known). */
export function shareTitle(o: { kind: 'movie'; title: string; year?: number | null } | { kind: 'tv'; title: string; season: number; episode: number; episodeTitle?: string | null }): string {
  if (o.kind === 'movie') return o.year ? `${o.title} (${o.year})` : o.title;
  const se = `S${String(o.season).padStart(2, '0')}E${String(o.episode).padStart(2, '0')}`;
  return [`${o.title} ${se}`, o.episodeTitle && !/^TBA$/i.test(o.episodeTitle) ? o.episodeTitle : null].filter(Boolean).join(' · ');
}

type Qbit = Pick<QbitClient, 'trackers' | 'torrent' | 'properties'>;

/**
 * The answer for one torrent, by its hash. Asked in this order, each answer read before the next question: is the
 * torrent there; its trackers (a private site's, or a key in an address: private); its private flag, from the list or else
 * from its properties. Only a torrent that is surely not private gets a magnet.
 */
export async function shareTorrent(q: Qbit, hash: string, title: string): Promise<ShareAnswer> {
  const rows = await q.torrent(hash).catch(() => null);
  if (!rows) return { ok: false, why: 'unknown' };
  const row = rows.find((r) => r.hash.toLowerCase() === hash.toLowerCase());
  if (!row) return { ok: false, why: 'gone' };
  // The torrent's own trackers, asked every time (not the cached list of `fromSite`): what goes into the magnet.
  const trackers = await q.trackers(row.hash).catch(() => null);
  if (!trackers) return { ok: false, why: 'unknown' };
  const own = await fromSite(q, { hash: row.hash, tracker: row.tracker });
  if (own === null) return { ok: false, why: 'unknown' };
  if (own || trackers.some((u) => siteTracker(u)) || trackers.some(keyedTracker)) return { ok: false, why: 'private' };
  let flag = typeof row.private === 'boolean' ? row.private : undefined;
  if (flag === undefined) {
    const p = await q.properties(row.hash).catch(() => null);
    flag = typeof p?.is_private === 'boolean' ? p.is_private : undefined;
  }
  // Neither qBittorrent's list nor the torrent's properties told: not known, so not shared.
  if (flag === undefined) return { ok: false, why: 'unknown' };
  if (flag) return { ok: false, why: 'private' };
  const magnet = buildMagnet(row, trackers);
  if (!magnet) return { ok: false, why: 'unknown' };
  return { ok: true, title, magnet, text: shareText(title, magnet) };
}

/**
 * Which torrent to share, from the hashes known for the title (its download now first, then the imports from newest):
 * the first one qBittorrent still has. None there: `gone`. A list that did not answer: `unknown`.
 */
export async function shareFirstListed(q: Qbit, hashes: string[], title: string): Promise<ShareAnswer> {
  const seen = new Set<string>();
  let unknown = false;
  for (const h of hashes) {
    const key = h.toLowerCase();
    if (seen.has(key) || !(HEX40.test(key) || HEX64.test(key))) continue;
    seen.add(key);
    const a = await shareTorrent(q, h, title);
    if (a.ok || a.why === 'private') return a;
    if (a.why === 'unknown') unknown = true;
  }
  return { ok: false, why: unknown ? 'unknown' : 'gone' };
}
