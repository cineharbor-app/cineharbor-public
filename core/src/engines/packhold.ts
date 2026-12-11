import type { ArrClient } from './arr.ts';
import type { QbitClient } from './qbittorrent.ts';
import { fromSite, siteFollowedKeys, siteIndexer, sitesLabel } from '../sites/index.ts';
import { HttpError } from './http.ts';
import { matchByTitle } from './placebytitle.ts';
import { countedSeasons, torrentFilesOnce } from './packcounted.ts';
import type { Episode } from './manualimport.ts';

/**
 * A private site's season pack numbered otherwise than the library is not imported over a season the library already has (Dec 9).
 *
 * The owner's season of 16 episodes had been put right ("Put each file in its own episode"). Nine days later the shows
 * engine took a pack of the same quality that counts the two-part pilot as one file (15 files, numbers only) and
 * imported it by its numbers: 13 episodes then held the next episode, and one episode was in no library file at all.
 * Nothing stood between a finished download and the engine's own import.
 *
 * So, while such a pack still downloads, its records are taken out of the engine's queue (the engine then never imports
 * it), when all of this is certain:
 *  - it is a pack of one season of one show (three records at least, every one still `downloading`);
 *  - nobody else owns it (rule 2): no job of CineHarbor follows its torrent (`followedKeys`), the owner picked no version of
 *    this show by hand in the last two days, and the engine's history says it took the release by itself (its RSS round
 *    or its own search; a release picked from a list, by the owner or by CineHarbor, is somebody's choice);
 *  - its torrent is listed and is known to be from a private site. A pack not known to be a private site's is left entirely
 *    alone (review, Dec 9): removing a public download rested on one question to qBittorrent, and is not done at all;
 *  - its own files say it numbers the season otherwise: by its count (`packCount`, the placement's own reading), or
 *    three files at least carry, for sure, the titles of episodes the same number of places away from their numbers;
 *  - the library has a file for every episode of that season, and the pack is not better than any of them by the
 *    engine's own measure: the place of its quality in the show's profile, then the format score. A better pack is an
 *    upgrade the profile asked for: it is imported, and Home's card then offers the placement.
 * Anything not read or not known holds nothing this round (rules 5 and 6); the next round asks again. The queue, the
 * episodes, the library's files and the profile are read again right before the engine is asked (rule 3), after every
 * slow question: a pack that finished meanwhile is the engine's.
 *
 * The pack goes on downloading and then seeding: only the queue records go (`removeFromClient=false`), with
 * `blocklist=true` so the engine does not take the same release again at its next round; nothing is searched, and the
 * seeding guard deletes it once it has seeded (`seed.released`, as for a pack the cleaner lets go). The intent is saved
 * first (`packs.heldImport`, rule 1). Home shows a held pack as its own card until it is gone (routes/library.ts).
 *
 * Not done here: a pack that IS wanted (the library lacks episodes, or it is a better quality), and any public pack,
 * is still imported by the engine's numbers first and repaired from its card.
 */

export const PACK_HOLD_KEY = 'packs.heldImport';
const KEEP_MS = 30 * 86_400_000;
/** A pack judged "not to be held" is not read again this long (its files do not change; the library may). */
const AGAIN_MS = 30 * 60_000;
/**
 * The stores of the jobs that follow a torrent by its hash: a pack one of them names is that job's, never held here.
 * Core's own, then each installed private site's (`Site.followedKeys`).
 */
export const followedKeys = (): string[] => ['packs.partial', 'packs.series', 'packs.none', 'imports.manual', 'imports.placed', 'library.seasonPlace', 'library.seasonWait', 'bring.searches', 'downloads.mend', 'downloads.startHeld', 'seed.partial', ...siteFollowedKeys()];
/** The owner's own pick of a version for a title counts this long (`downloads.pickedByHand`, engines/pause.ts). */
const PICKED_MS = 48 * 3_600_000;
/** How the engine says it came to a release it took by itself; anything else, or nothing said, is not held. */
const BY_ITSELF = /^(rss|search)$/i;

export interface HeldPack {
  hash: string;
  seriesId: number;
  season: number;
  /** The release's name, and the show's (for Home's card). */
  title: string;
  show?: string;
  at: number;
  /** How it is known to number the season otherwise: its own count, or the titles in its names. */
  why: 'count' | 'titles';
  /** This hold put the hash into `seed.released` (it was not there): only then is it taken back if the hold did not happen. */
  released?: true;
  /** When its records left the queue (absent: saved, and not every record has gone yet). */
  done?: number;
}

type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
type Q = { quality?: { id?: number } };
type QRec = { id: number; downloadId?: string; seriesId?: number; episodeId?: number; title?: string; indexer?: string; trackedDownloadState?: string; episode?: { seasonNumber?: number }; series?: { title?: string }; quality?: Q; customFormatScore?: number };
type LibFile = { id: number; quality?: Q; customFormatScore?: number };
type ProfileItem = { quality?: { id?: number }; items?: ProfileItem[] };
export interface PackHoldDeps {
  sonarr: Pick<ArrClient, 'get' | 'delete'>;
  qbit: Pick<QbitClient, 'torrents' | 'files' | 'trackers'>;
  store: Store;
  log: (m: string) => void;
  now?: () => number;
}

const notHeld = new Map<string, number>();
/** For tests: forget what was judged. */
export const forgetPackHold = () => notHeld.clear();
let running = false;

const held = (store: Store) => store.get<HeldPack[]>(PACK_HOLD_KEY) ?? [];

/**
 * Three files of the pack at least, each named for sure with the title of one episode, all the same number of places
 * away from their numbers, and no file shifted another way (review, Dec 9: one file with a borrowed title is no proof).
 */
export function titlesSayOtherwise(files: { name: string }[], eps: Episode[], season: number): boolean {
  const shifts = new Map<number, number>();
  for (const f of files) {
    const n = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})(?![ ._&-]*e\d)/i.exec(f.name);
    if (!n || Number(n[1]) !== season) continue;
    const m = matchByTitle(f.name, eps);
    if (!m.sure || m.episodes.length !== 1) continue;
    const d = m.episodes[0].episodeNumber - Number(n[2]);
    if (d) shifts.set(d, (shifts.get(d) ?? 0) + 1);
  }
  return shifts.size === 1 && [...shifts.values()][0] >= 3;
}

/** Somebody else's: a job that follows the torrent, or the owner's own pick of a version for this show. */
export function ownedByAnother(store: Store, hash: string, seriesId: number, now: number): boolean {
  const h = hash.toLowerCase();
  if (followedKeys().some((k) => JSON.stringify(store.get<unknown>(k) ?? null).toLowerCase().includes(h))) return true;
  return (store.get<{ kind?: string; id?: number; at?: number }[]>('downloads.pickedByHand') ?? []).some((p) => p.kind === 'tv' && p.id === seriesId && now - (p.at ?? 0) < PICKED_MS);
}

/** The place of each quality in a profile, by its id (the engine lists them from the lowest; a group's share one place). */
function places(items: ProfileItem[]): Map<number, number> {
  const out = new Map<number, number>();
  items.forEach((it, i) => {
    if (it.quality?.id != null) out.set(it.quality.id, i);
    for (const x of it.items ?? []) if (x.quality?.id != null) out.set(x.quality.id, i);
  });
  return out;
}

/**
 * The pack is no better than the library's file, by the engine's own measure: a lower place in the profile, or the same
 * place and a format score not higher. Null: one of the four figures is not told.
 */
function notBetter(pack: { quality?: Q; customFormatScore?: number }, lib: LibFile | undefined, place: Map<number, number>): boolean | null {
  const p = place.get(pack.quality?.quality?.id ?? -1);
  const l = place.get(lib?.quality?.quality?.id ?? -1);
  if (p == null || l == null || typeof pack.customFormatScore !== 'number' || typeof lib?.customFormatScore !== 'number') return null;
  return p < l || (p === l && pack.customFormatScore <= lib.customFormatScore);
}

const queueOf = (deps: PackHoldDeps) => deps.sonarr.get<{ records?: QRec[] }>('/queue?pageSize=2000&includeEpisode=true&includeSeries=true', 60_000).then((q) => (Array.isArray(q?.records) ? q.records : null), () => null);
const ofHash = (records: QRec[], hash: string) => records.filter((r) => r.downloadId?.toLowerCase() === hash);

/** Each record out of the queue; the torrent stays. A record already gone (404) has gone. How many would not go. */
async function letGo(deps: PackHoldDeps, recs: QRec[]): Promise<number> {
  let failed = 0;
  for (const r of recs) await deps.sonarr.delete(`/queue/${r.id}?removeFromClient=false&blocklist=true&skipRedownload=true`).catch((err: unknown) => void (err instanceof HttpError && err.status === 404 ? 0 : failed++));
  return failed;
}

/** Only this hold's record (rule 3: read again before each write). */
const change = (store: Store, h: Pick<HeldPack, 'hash' | 'at'>, to: (x: HeldPack) => HeldPack | null) =>
  store.set(PACK_HOLD_KEY, held(store).flatMap((x) => (x.hash === h.hash && x.at === h.at ? (to(x) ? [to(x)!] : []) : [x])));
/** The hold did not happen: its record goes, and the hash it put into `seed.released` comes back out (rule 2). */
function undo(store: Store, h: HeldPack) {
  change(store, h, () => null);
  if (h.released) store.set('seed.released', (store.get<string[]>('seed.released') ?? []).filter((x) => x !== h.hash));
}

/** One round (single flight, rule 4): every pack still downloading is asked once; see the top of this file. */
export async function packHoldRound(deps: PackHoldDeps): Promise<void> {
  if (running) return;
  running = true;
  try {
    const now = deps.now?.() ?? Date.now();
    const records = await queueOf(deps);
    if (!records) return;
    if (held(deps.store).some((h) => now - h.at > KEEP_MS)) deps.store.set(PACK_HOLD_KEY, held(deps.store).filter((h) => now - h.at <= KEEP_MS));
    // A hold begun and not finished (a restart, a record that would not go), and one the engine lists again.
    for (const h of held(deps.store)) {
      const left = ofHash(records, h.hash);
      if (!left.length) {
        // No record of it left: they went. The hold is done.
        if (!h.done) change(deps.store, h, (x) => ({ ...x, done: now }));
      } else if (!left.every((r) => r.trackedDownloadState === 'downloading')) {
        // It finished before every record went: it is the engine's again, and the hold did not happen.
        if (!h.done) undo(deps.store, h);
      } else {
        // What remains goes now, however few (the hold was decided with all of them).
        const failed = await letGo(deps, left);
        if (!failed && !h.done) change(deps.store, h, (x) => ({ ...x, done: now }));
        if (h.done) deps.log(`Season pack hold: the shows engine listed ${h.title} again; taken out of its queue again${failed ? ` (${failed} record(s) did not go)` : ''}`);
      }
    }
    const by = new Map<string, QRec[]>();
    for (const r of records) if (r.downloadId && r.seriesId) by.set(r.downloadId.toLowerCase(), [...(by.get(r.downloadId.toLowerCase()) ?? []), r]);
    let rows: { hash: string; tracker?: string }[] | null | undefined;
    for (const [hash, first] of by) {
      const pack = packOf(first);
      if (!pack || held(deps.store).some((h) => h.hash === hash)) continue;
      if (now - (notHeld.get(hash) ?? -Infinity) < AGAIN_MS) continue;
      const no = () => void notHeld.set(hash, now);
      if (ownedByAnother(deps.store, hash, pack.seriesId, now)) {
        no();
        continue;
      }
      const files = await torrentFilesOnce(deps.qbit, hash, now);
      if (!files) continue;
      // Its torrent, and that it is from a private site: not listed or not known, nothing this round; known public, left alone.
      if (rows === undefined) rows = ((await deps.qbit.torrents().catch(() => null)) as { hash: string; tracker?: string }[] | null) ?? null;
      const t = rows?.find((x) => x.hash.toLowerCase() === hash);
      if (!t) continue;
      const ofSite = first.some((r) => siteIndexer(r.indexer ?? '')) ? true : await fromSite(deps.qbit, t);
      if (ofSite === null) continue;
      if (!ofSite) {
        no();
        continue;
      }
      // Who took it: the engine's own record of the grab. Not read: nothing this round. Not said, or picked from a list: not ours.
      const grabs = await deps.sonarr.get<{ records?: { downloadId?: string; data?: { releaseSource?: string } }[] }>(`/history?page=1&pageSize=50&eventType=1&downloadId=${first[0].downloadId}`, 60_000).catch(() => null);
      if (!grabs || !Array.isArray(grabs.records)) continue;
      const sources = grabs.records.filter((g) => g.downloadId?.toLowerCase() === hash).map((g) => g.data?.releaseSource ?? '');
      if (!sources.length || !sources.every((s) => BY_ITSELF.test(s))) {
        no();
        continue;
      }
      // Everything it is judged by, read again now (rule 3): the queue, the season, the library's files, the profile.
      const [eps, lib, series] = await Promise.all([
        deps.sonarr.get<Episode[]>(`/episode?seriesId=${pack.seriesId}`, 60_000).catch(() => null),
        deps.sonarr.get<LibFile[]>(`/episodefile?seriesId=${pack.seriesId}`, 60_000).catch(() => null),
        deps.sonarr.get<{ title?: string; qualityProfileId?: number }>(`/series/${pack.seriesId}`, 60_000).catch(() => null),
      ]);
      const profile = series?.qualityProfileId != null ? await deps.sonarr.get<{ items?: ProfileItem[] }>(`/qualityprofile/${series.qualityProfileId}`, 60_000).catch(() => null) : null;
      if (!Array.isArray(eps) || !Array.isArray(lib) || !Array.isArray(profile?.items)) continue;
      // The queue last: nothing is waited for between this read and the deletes but the store.
      const again = await queueOf(deps);
      if (!again) continue;
      const recs = ofHash(again, hash);
      const now2 = packOf(recs);
      // Changed while it was asked about (finished, a record gone, another season): nothing this round.
      if (!now2 || now2.season !== pack.season || now2.seriesId !== pack.seriesId || recs.length !== first.length) continue;
      const season = pack.season;
      const why: HeldPack['why'] | null = countedSeasons(files, eps).includes(season) ? 'count' : titlesSayOtherwise(files, eps, season) ? 'titles' : null;
      const own = eps.filter((e) => e.seasonNumber === season);
      if (!why || !own.length || !own.every((e) => e.hasFile && e.episodeFileId)) {
        no();
        continue;
      }
      const place = places(profile!.items!);
      const fileOf = new Map(lib.map((f) => [f.id, f]));
      const verdicts = own.map((e) => notBetter(recs[0], fileOf.get(e.episodeFileId!), place));
      if (!verdicts.every((v) => v === true)) {
        no();
        continue;
      }
      // Asked again after the waits (rule 3): a job may have taken it meanwhile.
      if (ownedByAnother(deps.store, hash, pack.seriesId, deps.now?.() ?? Date.now())) continue;
      // The intent first (rule 1), and the seeding guard told before the engine lets it go.
      const title = recs[0].title ?? hash;
      const before = deps.store.get<string[]>('seed.released') ?? [];
      const rec: HeldPack = { hash, seriesId: pack.seriesId, season, title, ...(series?.title ? { show: series.title } : {}), at: now, why, ...(before.includes(hash) ? {} : { released: true as const }) };
      deps.store.set(PACK_HOLD_KEY, [...held(deps.store).filter((h) => h.hash !== hash), rec]);
      if (rec.released) deps.store.set('seed.released', [...before, hash].slice(-500));
      const failed = await letGo(deps, recs);
      if (failed === recs.length) {
        // Not one record went: the hold did not happen. Asked again at a later round.
        undo(deps.store, rec);
        deps.log(`Season pack hold: ${title} could not be taken out of the shows engine's queue (no record went); nothing changed, asked again later`);
        continue;
      }
      if (!failed) change(deps.store, rec, (x) => ({ ...x, done: now }));
      deps.log(
        `Season pack held from import: ${title} numbers season ${season} otherwise than the library (${why === 'count' ? 'it counts a two-part story as one file' : 'its names carry the titles of other episodes'}), and the library already has every episode of that season in a quality the pack does not better - ` +
          `taken out of the queue, so it is not imported and not taken again; it goes on downloading and seeding on ${sitesLabel()} and is deleted once seeded` +
          (failed ? ` (${failed} of its ${recs.length} records did not go; asked again at the next round)` : ''),
      );
    }
  } finally {
    running = false;
  }
}

/** A pack of one season (1 or later) of one show: three records at least, every record of the download still downloading. */
function packOf(recs: QRec[]): { seriesId: number; season: number } | null {
  if (recs.length < 3 || !recs.every((r) => r.trackedDownloadState === 'downloading')) return null;
  const seriesId = recs[0].seriesId;
  const seasons = new Set(recs.map((r) => r.episode?.seasonNumber));
  const season = [...seasons][0];
  if (seriesId == null || seasons.size !== 1 || season == null || season < 1 || recs.some((r) => r.seriesId !== seriesId)) return null;
  return { seriesId, season };
}

/** The held packs Home shows: let go from the queue (`done`), for as long as their torrent is in the download program. */
export const heldPacks = (get: <T>(key: string) => T | null): HeldPack[] => (get<HeldPack[]>(PACK_HOLD_KEY) ?? []).filter((h) => h.done);

/** State now's line: the holds of the last 30 days; `!!` for one written down that never let its pack go. */
export function packHoldLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const all = get<HeldPack[]>(PACK_HOLD_KEY) ?? [];
  const last = all.map((h) => h.at).sort((a, b) => b - a)[0];
  const stuck = all.filter((h) => !h.done && now - h.at > 30 * 60_000).length;
  return {
    machine: 'Season packs held from import (numbered otherwise than the library)',
    state: all.length ? `30 d: ${all.length} pack(s) held` : 'none in 30 d',
    ...(last ? { since: new Date(last).toISOString() } : {}),
    broken: stuck ? [`${stuck} pack(s) written down as held more than half an hour ago and still not let go from the queue`] : [],
  };
}

/** The report's lines. */
export function packHoldReport(get: <T>(key: string) => T | null): string {
  const all = [...(get<HeldPack[]>(PACK_HOLD_KEY) ?? [])].sort((a, b) => b.at - a.at);
  if (!all.length) return 'none in 30 days';
  return all.map((h) => `${new Date(h.at).toISOString().slice(0, 16)}Z show ${h.seriesId} S${String(h.season).padStart(2, '0')}: ${h.title} - ${h.why === 'count' ? 'counts a two-part story as one file' : 'names carry the titles of other episodes'}; left to download and seed, not imported${h.done ? '' : ' (not every record let go yet)'}`).join('\n');
}

/** Asked every minute: a pack must be let go before it finishes, and the engine imports within a minute of that. */
export function startPackHold(deps: () => Promise<PackHoldDeps | null>, everyMs = 60_000, log: (m: string) => void = () => {}) {
  const tick = () =>
    void deps()
      .then((d) => (d ? packHoldRound(d) : undefined))
      .catch((err: unknown) => log(`Season pack hold: the round failed (${err instanceof Error ? err.message : String(err)})`));
  const first = setTimeout(tick, 45_000);
  const id = setInterval(tick, everyMs);
  first.unref?.();
  id.unref?.();
  return () => (clearTimeout(first), clearInterval(id));
}
