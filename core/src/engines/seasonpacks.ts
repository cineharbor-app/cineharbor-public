/**
 * Season packs instead of stuck single episodes.
 *
 * Catching up on an old show, Sonarr often grabs every episode on its own — single-episode torrents
 * of a 20-year-old show have one or two seeders, so hundreds of them wait in the queue or sit at
 * "0 sources" for days. A whole-season pack usually has many more. So, every few hours: for a season
 * (already fully aired) with several such stuck episodes, ask Sonarr for the season's releases, take a
 * well-seeded pack Sonarr would accept, and drop the stuck single episodes it replaces (without
 * blocklisting them — they were fine, just slow). a private site's downloads past the part its site counts (`dropFrom`) are never dropped
 * (hit-and-run rules); nearly finished ones are left to finish.
 */
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { dropFrom, fromSite, siteIndexer, siteOfIndexer } from '../sites/index.ts';
import { newOnlyOn } from './newonly.ts';
import { movedLately } from '../system/movedlately.ts';
import { roomForGrab } from './roomcheck.ts';
import { diskOfContainerPath } from '../notify/imports.ts';
import { slowedLately } from '../system/viewingslow.ts';
import { isAv1 } from './av1name.ts';
import { av1Preferred } from '../tv/av1lesson.ts';
import { otherShowYear, showYear } from './namesake.ts';

export interface QueueItem {
  id: number;
  seriesId?: number;
  episodeId?: number;
  episode?: { seasonNumber?: number; episodeNumber?: number };
  seasonNumber?: number;
  downloadId?: string;
  indexer?: string;
  title?: string;
}
export interface TorrentInfo {
  hash: string;
  state: string;
  progress: number;
  dlspeed: number;
  num_complete: number;
  tracker?: string;
}
export interface Release {
  guid: string;
  indexerId: number;
  indexer?: string;
  title: string;
  seeders?: number;
  size?: number;
  fullSeason?: boolean;
  protocol?: string;
  approved?: boolean;
  rejected?: boolean;
  rejections?: (string | { reason?: string })[];
  customFormatScore?: number;
  quality?: { quality?: { resolution?: number } };
  /** The engine's own rank of the release's quality in the show's profile (higher is better; a proper or repack adds less than 100). */
  qualityWeight?: number;
}

export interface StuckSeason {
  seriesId: number;
  season: number;
  /** Queue entries to drop once a pack is grabbed (one per stuck single-episode torrent). */
  queueIds: number[];
  /** Most seeders any of the stuck ones has (the pack must do clearly better). */
  bestSeeds: number;
}

const MIN_STUCK = 4;
const SLOW = 50 * 1024; // bytes/s

/** A single-episode download that is not getting anywhere: waiting in line, stalled, or crawling. */
export function stuck(t: TorrentInfo, indexer?: string): boolean {
  if (t.progress >= 0.5) return false; // half done: let it finish
  if (siteIndexer(indexer ?? '') && t.progress >= dropFrom(indexer)) return false; // a private site's hit-and-run rules
  return t.state === 'queuedDL' || t.state === 'stalledDL' || t.state === 'metaDL' || (t.state === 'downloading' && t.dlspeed < SLOW);
}

/** Seasons with several stuck single-episode torrents (a season already being fetched as a pack is left alone). */
export function stuckSeasons(queue: QueueItem[], torrents: TorrentInfo[]): StuckSeason[] {
  const byHash = new Map(torrents.map((t) => [t.hash.toLowerCase(), t]));
  // How many episodes each torrent covers: more than one = already a pack.
  const perTorrent = new Map<string, number>();
  for (const q of queue) if (q.downloadId) perTorrent.set(q.downloadId.toLowerCase(), (perTorrent.get(q.downloadId.toLowerCase()) ?? 0) + 1);
  const groups = new Map<string, StuckSeason & { hasPack: boolean }>();
  for (const q of queue) {
    const season = q.episode?.seasonNumber ?? q.seasonNumber;
    if (!q.seriesId || season == null || season < 1 || !q.downloadId) continue;
    const key = `${q.seriesId}:${season}`;
    const g = groups.get(key) ?? { seriesId: q.seriesId, season, queueIds: [], bestSeeds: 0, hasPack: false };
    groups.set(key, g);
    const h = q.downloadId.toLowerCase();
    if ((perTorrent.get(h) ?? 0) > 1) {
      g.hasPack = true;
      continue;
    }
    const t = byHash.get(h);
    if (!t || !stuck(t, q.indexer)) continue;
    g.queueIds.push(q.id);
    g.bestSeeds = Math.max(g.bestSeeds, t.num_complete > 0 ? t.num_complete : 0);
  }
  return [...groups.values()].filter((g) => !g.hasPack && g.queueIds.length >= MIN_STUCK).sort((a, b) => b.queueIds.length - a.queueIds.length).map(({ hasPack: _h, ...g }) => g);
}

const reasons = (r: Release) => (r.rejections ?? []).map((x) => (typeof x === 'string' ? x : (x.reason ?? '')));

/**
 * The pack to take: a whole-season torrent Sonarr accepts (quality, language, size…) — the only
 * objection allowed is that its episodes are already in the queue (the stuck singles it replaces) —
 * with at least 5 seeders and clearly more than the stuck ones. The quality the show's profile ranks highest
 * first (Dec 9), then the best format score, then resolution, then seeders.
 * `notAv1` (while a TV of the home is known not to play AV1 as it is, tv/av1lesson.ts): the pack is chosen as
 * ever; only when that pack is AV1 by its name, the best pack by the same order among those that are not AV1 and
 * whose resolution is not lower, from the same kind of site (private or public), is taken instead, if there is
 * one. So the preference never costs quality, never changes the kind of site, never
 * makes a pack acceptable, and an AV1 pack is still taken when nothing as good is there. `byPreference` says that
 * the preference decided.
 */
export function packChoice(releases: Release[], bestSeeds: number, notAv1 = false, show?: { title: string; year?: number | null }): { pack: Release; byPreference: boolean } | null {
  return packChoices(releases, bestSeeds, notAv1, show)[0] ?? null;
}

/**
 * Every pack that may be taken, in the order of choice: `packChoice`'s first, then the others as they rank. A caller
 * that checks room before a take goes down the list (`firstThatFits`), so the best-quality pack that does not fit on
 * the disk never costs a pack that would have.
 */
export function packChoices(releases: Release[], bestSeeds: number, notAv1 = false, show?: { title: string; year?: number | null }): { pack: Release; byPreference: boolean }[] {
  const ok = releases.filter((r) => {
    if (!r.fullSeason || (r.protocol && r.protocol !== 'torrent')) return false;
    // Another show of the same name, by the year in its name (engines/namesake.ts): never taken by itself.
    if (show && otherShowYear(r.title, showYear(show.title, show.year), show.title)) return false;
    const seeders = r.seeders ?? 0;
    if (seeders < Math.max(5, bestSeeds * 3)) return false;
    if (r.approved || !r.rejected) return true;
    const why = reasons(r);
    return why.length > 0 && why.every((w) => /queue/i.test(w));
  });
  const resolution = (r: Release) => r.quality?.quality?.resolution ?? 0;
  // The quality first (the owner, Dec 9: "take the final quality from the start"; a 1080p pack with the better format
  // score was taken, and hours later the engine upgraded the season to 2160p: two downloads and two seeding duties):
  // the engine's own rank of each quality in the show's profile. Only among the packs that passed above, so well
  // seeded and of a quality the profile takes. When the engine says no rank for even one of them, the order is exactly
  // the old one (review, Dec 9: nothing moves ahead of the format score on a guess).
  const ranked = ok.every((r) => typeof r.qualityWeight === 'number');
  const rank = (r: Release) => (ranked ? Math.floor(r.qualityWeight! / 100) : 0);
  ok.sort((a, b) => rank(b) - rank(a) || (b.customFormatScore ?? 0) - (a.customFormatScore ?? 0) || resolution(b) - resolution(a) || (b.seeders ?? 0) - (a.seeders ?? 0));
  const best = ok[0];
  if (!best) return [];
  const rest = (head: Release) => ok.filter((r) => r !== head).map((pack) => ({ pack, byPreference: false }));
  if (!notAv1 || !isAv1(best.title ?? '')) return [{ pack: best, byPreference: false }, ...rest(best)];
  // A resolution the engine does not say, of either pack: nothing is known to be as good, so nothing is taken instead
  // (the chosen pack's is asked here; the other's counts as 0, which is never "not lower" than a known one).
  if (!(resolution(best) > 0)) return [{ pack: best, byPreference: false }, ...rest(best)];
  // And never from another site: a private site's pack is replaced only by a pack of that site (it is the site of last
  // resort for a reason), a public one only by a public one (a private site's torrent must be seeded and spends the day's
  // count).
  const siteOf = (r: Release) => siteOfIndexer(r.indexer ?? '')?.id ?? null;
  const other = ok.find((r) => !isAv1(r.title ?? '') && resolution(r) >= resolution(best) && siteOf(r) === siteOf(best));
  return other ? [{ pack: other, byPreference: true }, ...rest(other)] : [{ pack: best, byPreference: false }, ...rest(best)];
}

/** At most this many packs are asked about room, one after another (each question may ask the engine). */
const FITS_MAX = 8;
type Refusal = { ok: false; disk?: string; why?: string };
/**
 * The first pack of the list that has room (`room`: engines/roomcheck.ts `roomForGrab`, which asks only for the private
 * site's). `skipped`: how many better-placed packs did not fit. None fits: the first one's refusal, as before.
 */
export async function firstThatFits<T extends { pack: Release }>(choices: T[], room: (r: Release) => Promise<{ ok: true } | Refusal>): Promise<{ choice: T; skipped: number; refusal?: undefined } | { choice: null; skipped: number; refusal: Refusal | null }> {
  let first: Refusal | null = null;
  let n = 0;
  for (const c of choices.slice(0, FITS_MAX)) {
    const a = await room(c.pack);
    if (a.ok) return { choice: c, skipped: n };
    first ??= a;
    n++;
  }
  return { choice: null, skipped: n, refusal: first };
}

export const choosePack = (releases: Release[], bestSeeds: number, notAv1 = false, show?: { title: string; year?: number | null }): Release | null => packChoice(releases, bestSeeds, notAv1, show)?.pack ?? null;

/** All of the season has aired (a day ago at least): a pack can exist. */
export function seasonAired(episodes: { seasonNumber: number; airDateUtc?: string }[], season: number, now = Date.now()): boolean {
  const eps = episodes.filter((e) => e.seasonNumber === season);
  return eps.length > 0 && eps.every((e) => !!e.airDateUtc && Date.parse(e.airDateUtc) < now - 86_400_000);
}

/**
 * Takes stuck single-episode downloads off Sonarr's queue (and out of qBittorrent), for something that brings
 * the same episodes: a season pack (the swap below) or a whole-show pack (seriespacks.ts).
 * Sonarr's queue and qBittorrent's list are read right now, and a candidate goes only if its record and its
 * torrent are on that reading and it is `stuck` there. Never a private site's single past the part its site counts (`dropFrom`): Sonarr
 * names no indexer for one added straight to qBittorrent, so its own trackers are asked too, and one that
 * cannot be told is kept.
 * `held` is asked before the reading, right after it, and before each delete (also after a single's trackers
 * were read, the last wait before its delete): true (slowed for a viewing, now or until a few minutes ago —
 * every single looks stuck then) means none goes, or no more go.
 * 'held' or 'unread' (a reading failed: not an empty one): nothing was judged. Otherwise how many deletes were
 * sent (`sent`, failed ones included), how many of them failed, and whether a hold cut the deletes short.
 */
export async function dropStuckSingles(
  e: Pick<ReturnType<StackManager['engines']>, 'sonarr' | 'qbit'>,
  held: () => boolean,
  candidates: (records: QueueItem[]) => number[],
): Promise<'held' | 'unread' | { sent: number; failed: number; cut: boolean }> {
  if (held()) return 'held';
  const [q, list] = await Promise.all([
    e.sonarr.get<{ records: QueueItem[] }>('/queue?pageSize=1000&includeEpisode=true', 120_000).catch(() => null),
    (e.qbit.torrents() as unknown as Promise<TorrentInfo[]>).catch(() => null),
  ]);
  // An answer that is not a queue or a list is not an empty one either.
  if (!Array.isArray(q?.records) || !Array.isArray(list)) return 'unread';
  // Asked again right after (rule 3): a viewing that began, or began and ended, during the reading.
  if (held()) return 'held';
  const now = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
  let sent = 0;
  let failed = 0;
  for (const id of candidates(q.records)) {
    if (held()) return { sent, failed, cut: true }; // a viewing began during the last delete
    const r = q.records.find((x) => x.id === id);
    const t = r?.downloadId ? now.get(r.downloadId.toLowerCase()) : undefined;
    if (!r || !t || !stuck(t)) continue;
    // A private site's single past the point where dropping it counts on the site: by its indexer, else by its trackers
    // (one that cannot be told is kept).
    if ((siteIndexer(r.indexer ?? '') && t.progress >= dropFrom(r.indexer)) || (t.progress >= dropFrom() && (await fromSite(e.qbit, t)) !== false)) continue;
    // Asked again after the trackers were read (rule 3): a hold that began meanwhile stops this delete too.
    if (held()) return { sent, failed, cut: true };
    await e.sonarr.delete(`/queue/${id}?removeFromClient=true&blocklist=false&skipRedownload=true`).catch(() => void failed++);
    sent++;
  }
  return { sent, failed, cut: false };
}

export function startSeasonPacks(stack: StackManager, settings: SettingsStore, state: StateStore, log: (m: string) => void, { everyMs = 3 * 3_600_000, firstDelayMs = 20 * 60_000, perRun = 2 } = {}) {
  let running = false;
  const run = async () => {
    // Not while "new only" / "finish what started" holds new downloads: the pack would be held stopped,
    // and the singles it replaces gone. Not while downloads are slowed for a viewing, or were until a few
    // minutes ago, either (viewing mode, system/viewingslow.ts): every single looks stuck then, and would be
    // dropped for a pack. Asked again after every wait that comes before a judgement (rule 3).
    if (running || !settings.get().setupComplete || state.get<{ at?: string }>('downloads.paused')?.at || newOnlyOn(state) || slowedLately(state) || (await stack.status()).phase !== 'ready') return;
    running = true;
    try {
      if (slowedLately(state)) return;
      const e = stack.engines();
      const [q, torrents] = await Promise.all([
        e.sonarr.get<{ records: QueueItem[] }>('/queue?pageSize=1000&includeEpisode=true', 120_000),
        e.qbit.torrents() as unknown as Promise<TorrentInfo[]>,
      ]);
      if (slowedLately(state)) return;
      const tried = state.get<Record<string, number>>('packs.tried') ?? {};
      for (const [k, at] of Object.entries(tried)) if (Date.now() - at > 7 * 86_400_000) delete tried[k];
      let done = 0;
      // Shows with a whole-show pack on its way: that pack brings these episodes.
      const showPacks = new Set((state.get<{ seriesId: number }[]>('packs.series') ?? []).map((j) => j.seriesId));
      for (const g of stuckSeasons(q.records, torrents)) {
        if (done >= perRun) break;
        if (showPacks.has(g.seriesId)) continue;
        const key = `${g.seriesId}:${g.season}`;
        // Once a day per season at most (a search asks every site).
        if (Date.now() - (tried[key] ?? 0) < 86_400_000) continue;
        tried[key] = Date.now();
        state.set('packs.tried', tried);
        const eps = await e.sonarr.get<{ seasonNumber: number; airDateUtc?: string }[]>(`/episode?seriesId=${g.seriesId}`, 60_000).catch(() => []);
        if (!seasonAired(eps, g.season)) continue;
        done++;
        const series = await e.sonarr.get<{ title?: string; year?: number }>(`/series/${g.seriesId}`).catch(() => null);
        const name = `${series?.title ?? `series ${g.seriesId}`} season ${g.season}`;
        const releases = await e.sonarr.get<Release[]>(`/release?seriesId=${g.seriesId}&seasonNumber=${g.season}`, 180_000).catch(() => []);
        const choices = packChoices(releases, g.bestSeeds, av1Preferred(state), series?.title ? { title: series.title, year: series.year } : undefined);
        if (!choices.length) {
          log(`Season packs: ${name} — ${g.queueIds.length} episodes stuck, no well-seeded pack found (${releases.filter((r) => r.fullSeason).length} packs checked)`);
          continue;
        }
        // The show moved to another disk lately: its cached release carries the old disk's tag (docs 6.25).
        if (movedLately(state, 'tv', g.seriesId)) {
          log(`Season packs: ${name} — the show was moved to another disk lately; the pack is looked for again later`);
          continue;
        }
        // A pack of the private site: room on the show's disk first (stage (b), engines/roomcheck.ts).
        // The best pack that does not fit is passed over for the next that does.
        const fit = await firstThatFits(choices, (r) => roomForGrab(e.sonarr as never, { indexer: r.indexer, indexerId: r.indexerId, size: r.size, seriesId: g.seriesId }, diskOfContainerPath));
        if (!fit.choice) {
          log(`Season packs: ${name} — not taken: ${fit.refusal?.disk} has too little room (${fit.refusal?.why}); nothing was taken from the private site`);
          continue;
        }
        const choice = fit.choice;
        const pack = choice.pack;
        if (fit.skipped) log(`Season packs: ${name} — ${fit.skipped} better pack(s) did not fit on the disk; the next that fits is taken`);
        try {
          await e.sonarr.post('/release', { guid: pack.guid, indexerId: pack.indexerId }, 60_000);
        } catch (err) {
          log(`Season packs: ${name} — could not grab the pack: ${err instanceof Error ? err.message : err}`);
          continue;
        }
        // Minutes went by (every site was asked): the singles are read again, and only those still stuck go.
        const drop = await dropStuckSingles(e, () => slowedLately(state), () => g.queueIds);
        if (drop === 'held') {
          log(`Season packs: ${name} — took the season pack, but downloads are (or were just now) slowed for a viewing: the single episodes are left as they are: ${pack.title}`);
          continue;
        }
        if (drop === 'unread') {
          log(`Season packs: ${name} — took the season pack, but could not read the downloads again: the single episodes are left as they are: ${pack.title}`);
          continue;
        }
        log(`Season packs: ${name} — took the season pack (${pack.seeders} seeders) instead of ${drop.sent} stuck single episodes: ${pack.title}${choice.byPreference ? ' — not AV1, because a TV here does not play it' : ''}`);
      }
    } catch (err) {
      log(`Season packs: check failed (${err instanceof Error ? err.message : err})`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void run(), firstDelayMs);
  const timer = setInterval(() => void run(), everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
