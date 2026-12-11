/**
 * Packs of a whole show (several seasons: "S01-S10", "Complete Series").
 *
 * Sonarr cannot handle these: it imports only one season of a multi-season download (and may delete the
 * rest). So CineHarbor handles them itself, without Sonarr tracking them:
 *  1. found through Prowlarr (public sites only: a private tracker's pack must seed whole);
 *  2. added to qBittorrent in its own category (cineharbor-packs), which Sonarr does not watch;
 *  3. once its file list is known: only what is wanted downloads — the episodes still missing, one
 *     season, or everything;
 *  4. when done: Sonarr is asked to import that folder (DownloadedEpisodesScan, moving the files into the
 *     library — each file is matched by its own name), then the torrent is removed.
 * Jobs are kept in state, so they carry on across restarts.
 */
import { NoRoomError, roomForTake } from './roomcheck.ts';
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { LIBRARY } from '../stack/layout.ts';
import { episodesIn, norm } from './partialpack.ts';
import { seriesDvd, setSeriesDvd } from './library.ts';
import { fromSite, siteDefinition, siteIndexer, sitesLabel } from '../sites/index.ts';
import { infoHash } from './torrentinfo.ts';
import { dropStuckSingles } from './seasonpacks.ts';
import { newOnlyOn } from './newonly.ts';
import { slowedLately } from '../system/viewingslow.ts';
import { nameYear, otherShowYear, showYear } from './namesake.ts';

export const PACKS_CATEGORY = 'cineharbor-packs';
export const PACKS_PATH = `/data/${LIBRARY.downloads}/packs`;
const KEY = 'packs.series';
const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|mov|wmv|webm)$/i;
const SUBS = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
const SAMPLE = /(^|[\\/._ -])sample([\\/._ -]|$)/i;

/** The seasons a pack's name says it holds: a range, "all" (Complete Series), or null (not a multi-season pack). */
export function packSeasons(title: string): { from: number; to: number } | 'all' | null {
  const t = title.replace(/[._]/g, ' ');
  const r = /\bS(\d{1,2})\s*(?:-|–|~|to)\s*S?(\d{1,2})\b/i.exec(t) ?? /\bSeasons?\s*(\d{1,2})\s*(?:-|–|~|to|thru|through)\s*(\d{1,2})\b/i.exec(t);
  if (r) {
    const from = Number(r[1]);
    const to = Number(r[2]);
    return to > from ? { from, to } : null;
  }
  if (/\bcomplete\b.*\b(series|collection|seasons)\b|\b(series|collection)\b.*\bcomplete\b|\bcomplete\s+tv\s+series\b/i.test(t)) return 'all';
  return null;
}

/** The pack is DVD / standard-definition quality (no HD resolution in its name). */
export function packIsSd(title: string): boolean {
  const t = title.replace(/[._]/g, ' ');
  return !/\b(720p|1080p|2160p|4k|uhd)\b/i.test(t) && /\b(dvd ?rip|dvd(5|9)?|480p|576p|sdtv|pdtv|xvid|divx)\b/i.test(t);
}

/**
 * The release is about this show: its words come first in the name, before the season part, and no other year is there
 * (engines/namesake.ts: "<Show>.2023.S01" is the 2023 namesake of a 1993 show, never this one).
 */
export function aboutShow(title: string, show: string, year?: number | null): boolean {
  const words = norm(show.replace(/\(\d{4}\)/, ''));
  return words.length > 1 && norm(title).startsWith(words) && !otherShowYear(title, showYear(show, year), show);
}

/**
 * The seasons a pack's name covers, for "is anything missing in it?": one season (`S07`), a range (`S01-S03`, `S01S02`),
 * `all` (a complete series), or null when the name tells none (an episode release, a name with no season). The same
 * reading as the show page's list of season packs (`seasonPacks`, the site's hand pick).
 */
export function packCovers(name: string): number[] | 'all' | null {
  if (/S\d{1,2}E\d{1,3}/i.test(name)) return null;
  // A second season is written with its S ("S01S02", "S01.S02", "S01-S03") or right after a dash ("S01-03"). A bare
  // number after a dot is something else: "S01.10.Episodes" is season 1 (it was read as seasons 1 to 10).
  const m = name.match(/[ ._-]S(\d{1,2})(?:[ ._]?-[ ._]?S?(\d{1,2})|[ ._]?S(\d{1,2}))?[ ._-]/i);
  if (m) {
    const from = Number(m[1]);
    const second = m[2] ?? m[3];
    const to = second && Number(second) > from ? Number(second) : from;
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  }
  return /complete|full[ ._-]series/i.test(name) ? 'all' : null;
}

/**
 * The seasons a followed pack job still brings, or null: by its mode (one season), else by its name (`packCovers`); once
 * its files are chosen, only the seasons it takes an episode of (`wantedEps`). A pack kept with episodes left out, or
 * one switched to take nothing, brings nothing more.
 */
export function packBrings(j: Pick<SeriesPackJob, 'title' | 'mode' | 'kept' | 'takeNone' | 'selected' | 'wantedEps' | 'unparsed'>): number[] | 'all' | null {
  if (j.kept || j.takeNone !== undefined) return null;
  const named = j.mode.kind === 'season' ? [j.mode.season] : packCovers(j.title);
  // Its files chosen, each naming its episode: only the seasons it takes something of (a pack named S01-S10 that holds
  // nothing missing of season 4 does not cover season 4).
  if (!named || !j.selected || !j.wantedEps || (j.unparsed ?? 0) > 0) return named;
  const takes = new Set(j.wantedEps.map((k) => Number(k.split(':')[0])));
  const seasons = named === 'all' ? [...takes].sort((a, b) => a - b) : named.filter((s) => takes.has(s));
  return seasons.length ? seasons : null;
}

export type EpisodeRow = { seasonNumber: number; episodeNumber: number; hasFile?: boolean; airDateUtc?: string };

/**
 * The episodes a pack taken for "only what is missing" would take, as the round counts them: no file, a real season (not
 * the specials), aired or with no air date.
 */
export const missingEpisodes = (eps: EpisodeRow[], now = Date.now()) =>
  eps.filter((x) => !x.hasFile && x.seasonNumber > 0 && (!x.airDateUtc || Date.parse(x.airDateUtc) < now)).map((x) => ({ season: x.seasonNumber, episode: x.episodeNumber }));

/**
 * True only when it is known that a pack taken for "only what is missing" would take nothing: the shows engine lists
 * episodes of every season the pack's name covers, and none of them is missing (6 Dec 2026: two packs were taken so, and
 * sat at 0 % for ever). A season it does not list, or a name that tells no season, is not known: false.
 */
export function packNothingMissing(name: string, eps: EpisodeRow[], now = Date.now()): boolean {
  const covers = packCovers(name);
  if (!covers) return false;
  const listed = new Set(eps.filter((x) => x.seasonNumber > 0).map((x) => x.seasonNumber));
  const seasons = covers === 'all' ? [...listed] : covers;
  if (!seasons.length || seasons.some((s) => !listed.has(s))) return false;
  return !missingEpisodes(eps, now).some((m) => seasons.includes(m.season));
}

/**
 * The private site packs CineHarbor switched to take nothing (every file "do not download"): which show each was taken for, and
 * when its files were seen all off. Written only by the pack round (the job ends then); read by the seeding guard (a pack
 * that downloaded and uploaded nothing is removed half an hour after `at`, privateseed.ts) and by Home (the show's name
 * and poster, and why). At most 100, each kept 30 days.
 */
export const NONE_KEY = 'packs.none';
export type NoneRecord = { hash: string; seriesId: number; show: string; title: string; at: number; why: 'none-missing' | 'no-match' };
const NONE_KEEP_MS = 30 * 86_400_000;
function noteNone(state: StateStore, r: NoneRecord) {
  const list = (state.get<NoneRecord[]>(NONE_KEY) ?? []).filter((x) => x.hash.toLowerCase() !== r.hash.toLowerCase() && r.at - x.at < NONE_KEEP_MS);
  state.set(NONE_KEY, [...list, r].slice(-100));
}

/**
 * The show a pack's release is of, by its name alone (Home, for a pack no job follows and no record names: 6 Dec 2026, the
 * owner's two packs had no poster). The words before its season part, with or without the year there, must be the show's
 * whole name (`norm`, its own "(1993)" left out; "Harbor" is never "Harbor Lights"), and a year in the name must not be
 * another show's (`otherShowYear`). Exactly one show of the list fits, or none is said.
 */
export function showOfRelease<S extends { id?: number; title: string; year?: number | null }>(name: string, shows: S[]): S | null {
  const t = name.replace(/[._]/g, ' ');
  const parts = t.split(/\b(?:S\d{1,2}(?:E\d{1,3})?|Season|Seasons|Complete|\d{1,2}x\d{1,3})\b/i);
  if (parts.length < 2) return null;
  const before = parts[0];
  const y = nameYear(name);
  const words = new Set([norm(before), ...(y ? [norm(before.replace(new RegExp(`[\\s([-]*${y}[\\s)\\]-]*$`), ''))] : [])].filter((w) => w.length > 1));
  const fit = shows.filter((s) => words.has(norm(s.title.replace(/\(\d{4}\)/, ''))) && !otherShowYear(name, showYear(s.title, s.year), s.title));
  return fit.length === 1 ? fit[0] : null;
}

export type Mode = { kind: 'missing' } | { kind: 'all' } | { kind: 'season'; season: number };

/** Which files of the pack to download: wanted episodes' videos and subtitles (never samples). */
export function filesToGet(files: { name: string; index?: number }[], mode: Mode, missing: { season: number; episode: number }[]): number[] {
  const want = new Set(missing.map((m) => `${m.season}:${m.episode}`));
  return files
    .map((f, i) => ({ f, i: f.index ?? i }))
    .filter(({ f }) => {
      if (SAMPLE.test(f.name) || (!VIDEO.test(f.name) && !SUBS.test(f.name))) return false;
      if (mode.kind === 'all') return true;
      const e = episodesIn(f.name);
      if (!e) return false;
      if (mode.kind === 'season') return e.season === mode.season;
      return e.episodes.some((n) => want.has(`${e.season}:${n}`));
    })
    .map(({ i }) => i);
}

export interface SeriesPackJob {
  /** Stage (b): when its import first waited for nobody watching (its show on another disk; said once). */
  viewWaitAt?: number;
  seriesId: number;
  show: string;
  title: string;
  mode: Mode;
  at: number;
  hash?: string;
  /** A freeleech pack of the private site (as the site said at the take): kept at the top of the queue while it downloads. */
  free?: boolean;
  selected?: boolean;
  scanAt?: number;
  commandId?: number;
  /** DVD quality pack: the show was checked to accept DVD quality before the import. */
  sdReady?: boolean;
  /** The episodes ("season:episode") whose files were chosen: the import is checked against them. */
  wantedEps?: string[];
  /** Imported only in part: the torrent (and the files Sonarr did not take) stays, shown on Home. */
  kept?: boolean;
  /** How many of the chosen videos do not name their episode (an import of those cannot be checked). */
  unparsed?: number;
  /** The import was asked for a second time (the first one did not finish). */
  rescanned?: boolean;
  /** Kept: when it was last looked at again. */
  checkedAt?: number;
  /** Since when its torrent is missing from qBittorrent's list (let go after 10 minutes). */
  missingSince?: number;
  /** When the switch of a DVD-quality pack's show first failed (the log says it once). */
  dvdWaitAt?: number;
  /**
   * A private-tracker pack (a private site): it must keep seeding by the site's rules. Imported by copy (a
   * hardlink on the same disk, so no extra space), and the torrent stays; the seeding guard removes it
   * once the rules are met (privateseed.ts).
   */
  seed?: boolean;
  /**
   * A public pack: the stuck single episodes it brings were taken off Sonarr's queue (once per job; a pass
   * that could not judge does not count).
   */
  singlesFreed?: boolean;
  /**
   * A private site's pack with nothing to take (since, ms): every file of its torrent is to be set to "do not download", so it
   * stops downloading and counts as downloaded in part (the seeding guard seeds it to ratio 1 of what it did download,
   * then removes it). Saved before the call, so a restart in between still switches them off, without asking Sonarr
   * again. The job ends once qBittorrent lists every file off.
   */
  takeNone?: number;
  /** Since when qBittorrent refuses the file choice (or the switch-off): said once in the log. */
  chooseFailedAt?: number;
  /** Its files still not chosen an hour after it was taken (it downloads whole meanwhile): said once in the log. */
  wholeSaidAt?: number;
  /**
   * Kept: what CAN be told of the import, also when the rest cannot be checked (Dec 3, the owner's 1990 show: 46 episodes
   * left out, nobody told which). Of the episodes the chosen files name (`wantedEps`), how many the library has now and the
   * ones it lacks ("season:episode"). Counted when the job is kept and at each look again; Home names `lack`, and the bring
   * from the download (engines/bringfrom.ts) starts on it.
   */
  told?: { at: number; have: number; lack: string[] };
  /**
   * The shows engine's own answer to the folder import, as its command read when it ended (status, result, message), and
   * how long it waited in the engine's queue and then ran (ms, from the command's own times; Dec 6: an import that ended
   * two seconds after it started had looked at no file).
   */
  importSaid?: { status: string; result?: string; message?: string; waited?: number; ran?: number };
  /** Kept: when the engine's reasons for the pack's files were last asked (`PACK_WHY_KEY`; once an hour at most). */
  whyAskedAt?: number;
}

/** A pack whose files are still not chosen this long after it was taken downloads whole meanwhile: said and marked. */
export const CHOOSE_LATE_MS = 60 * 60_000;

/**
 * Where a pack CineHarbor takes downloads (7 Dec 2026: every pack went to Main, 79 % full, while the show's own disk took
 * downloads and had 22 TB free; its import was then a copy across disks). A show on a disk whose own downloads are on now
 * (stage (b), `diskTakesTitles`): that disk's downloads folder (`downloadsDir`, already there: no folder is made), so the
 * import is a link on the same disk. Still the packs category: everything that knows a pack by its category (the seeding
 * guard, Home, the verdicts, the report) knows it there too. Anything else (Main, a disk whose downloads are off, the show
 * not read): Main's packs folder, as always. Packs already in the download program stay where they are.
 */
export async function packHome(e: { sonarr: { get: <R>(p: string, ms?: number) => Promise<R> } }, seriesId: number): Promise<{ disk: string; savepath: string }> {
  const main = { disk: 'main', savepath: PACKS_PATH };
  try {
    const { listedDiskSlugs, diskTakesTitles } = await import('./disklist.ts');
    if (!listedDiskSlugs().some(diskTakesTitles)) return main;
    const show = await e.sonarr.get<{ path?: string }>(`/series/${Number(seriesId)}`, 20_000);
    const slug = /^\/disks\/([^/]+)\//.exec(show?.path ?? '')?.[1];
    if (!slug || !diskTakesTitles(slug)) return main;
    const { downloadsDir } = await import('../stack/layout.ts');
    return { disk: slug, savepath: downloadsDir(slug) };
  } catch {
    return main;
  }
}

/**
 * Stage (b) only: the pack's import waits while somebody watches when it is a copy across disks: its show is on another
 * disk than the pack's files (`content`, its path in the download program; not given: Main's packs folder). A show not
 * read: waits too (rule 6). A pack on its show's own disk is imported as a link and never waits.
 */
export async function packCopyWaits(e: { sonarr: { get: <R>(p: string) => Promise<R> } }, state: StateStore, seriesId: number, content?: string): Promise<boolean> {
  const { listedDiskSlugs, diskTakesTitles } = await import('./disklist.ts');
  if (!listedDiskSlugs().some(diskTakesTitles)) return false;
  const { nobodyWatching } = await import('../system/viewing.ts');
  if (nobodyWatching(state)) return false;
  const show = await e.sonarr.get<{ path?: string }>(`/series/${seriesId}`).catch(() => null);
  if (!show?.path) return true;
  const { diskOfContainerPath } = await import('../notify/imports.ts');
  const packDisk = diskOfContainerPath(content ?? PACKS_PATH) ?? 'main';
  return diskOfContainerPath(show.path) !== packDisk;
}

export function followSeriesPack(state: StateStore, job: Omit<SeriesPackJob, 'at'>) {
  const jobs = state.get<SeriesPackJob[]>(KEY) ?? [];
  state.set(KEY, [...jobs.filter((j) => !job.hash || j.hash !== job.hash), { ...job, at: Date.now() }]);
}

/** Hashes of the packs still followed (not to be removed by anyone else yet). */
export const followedPacks = (state: StateStore) => new Set((state.get<SeriesPackJob[]>(KEY) ?? []).flatMap((j) => (j.hash ? [j.hash.toLowerCase()] : [])));

export interface PackResult {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  size: number;
  seeders: number | null;
  seasons: { from: number; to: number } | 'all';
  /** DVD / standard-definition quality. */
  sd: boolean;
  downloadUrl?: string;
  magnetUrl?: string;
}

/**
 * Multi-season packs of a show on the public sites, best seeded first. Two ways, merged (by guid and torrent hash):
 *  - the public sites' text search (Prowlarr): the show's name, with "complete", and with its year (Dec 5: a 1993 show's
 *    100 answers were crowded out by its 2023 namesake);
 *  - the shows engine's own season search for one season of the show (`seriesId`, `season`): it finds packs the text
 *    search does not (Dec 5: "<Show> (1993) S01-11 …", 133 seeders); only its multi-season releases are taken here (the
 *    engine itself would import one season of them). It failing tells nothing (rule 6).
 * Never a private site's (its pack must seed whole), never another show (`aboutShow`, the year rule). `strict`: the text
 * search silent throws, so "no answer" is never read as "no pack".
 */
export async function searchSeriesPacks(stack: StackManager, show: string, o: { year?: number | null; seriesId?: number; season?: number; strict?: boolean; engineMs?: number } = {}): Promise<PackResult[]> {
  const e = stack.engines();
  const p = e.prowlarr;
  const indexers = await p.get<{ id: number; name?: string; privacy?: string; definitionName?: string }[]>('/indexer');
  const privList = indexers.filter((i) => i.privacy === 'private' || siteDefinition(i.definitionName ?? ''));
  const priv = new Set(privList.map((i) => i.id));
  // The shows engine names a site as the indexer manager does, with " (Prowlarr)" after it.
  const privName = (name?: string) => siteIndexer(name ?? '') || privList.some((i) => !!i.name && (name ?? '').toLowerCase().startsWith(i.name.toLowerCase()));
  const clean = show.replace(/\(\d{4}\)/, '').trim();
  const year = showYear(show, o.year);
  type R = { guid: string; indexerId: number; indexer: string; title: string; size: number; seeders?: number; downloadUrl?: string; magnetUrl?: string; infoHash?: string; protocol?: string };
  let silent = 0;
  const queries = [clean, `${clean} complete`, ...(year ? [`${clean} ${year}`] : [])];
  const fromSites = Promise.all(
    queries.map((q) =>
      p.get<R[]>(`/search?query=${encodeURIComponent(q)}&type=search&categories=5000&limit=100`, 120_000).catch(() => {
        silent++;
        return [] as R[];
      }),
    ),
  );
  const fromEngine =
    o.seriesId != null && o.season != null
      ? e.sonarr.get<(R & { indexer?: string })[]>(`/release?seriesId=${o.seriesId}&seasonNumber=${o.season}`, o.engineMs ?? 90_000).then(
          (l) => (Array.isArray(l) ? l.filter((r) => (!r.protocol || r.protocol === 'torrent') && !privName(r.indexer)) : []),
          () => [] as R[],
        )
      : Promise.resolve([] as R[]);
  const [lists, engine] = await Promise.all([fromSites, fromEngine]);
  if (o.strict && silent === queries.length) throw new Error('the public sites did not answer');
  const seen = new Set<string>();
  const out: PackResult[] = [];
  const hashOf = (r: R) => (r.infoHash ? r.infoHash.toLowerCase() : r.magnetUrl ? magnetHash(r.magnetUrl) : undefined);
  for (const [r, mine] of [...lists.flat().map((r) => [r, false] as const), ...engine.map((r) => [r, true] as const)]) {
    if ((!mine && priv.has(r.indexerId)) || !aboutShow(r.title, show, year)) continue;
    const h = hashOf(r);
    if (seen.has(r.guid) || (h && seen.has(h))) continue;
    const seasons = packSeasons(r.title);
    if (!seasons) continue;
    seen.add(r.guid);
    if (h) seen.add(h);
    out.push({ guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, title: r.title, size: r.size, seeders: r.seeders ?? null, seasons, sd: packIsSd(r.title), downloadUrl: r.downloadUrl, magnetUrl: r.magnetUrl });
  }
  return out.sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
}

/** The first season with an aired episode missing (1 when none is known): the season the shows engine is asked about. */
export function firstMissingSeason(eps: { seasonNumber: number; hasFile?: boolean; episodeFileId?: number; airDateUtc?: string | null }[], now = Date.now()): number {
  const s = eps.filter((x) => x.seasonNumber > 0 && !x.hasFile && !x.episodeFileId && !!x.airDateUtc && Date.parse(x.airDateUtc) <= now).map((x) => x.seasonNumber);
  return s.length ? Math.min(...s) : 1;
}

/**
 * Whether a release is from a private site (an installed one, or any site the indexer manager marks private), by its site's id
 * there or its name (the shows engine writes "<name> (Prowlarr)"). Throws when the manager's list cannot be read.
 */
export async function privateSite(stack: StackManager, indexer?: string, indexerId?: number): Promise<boolean> {
  if (siteIndexer(indexer ?? '')) return true;
  const list = await stack.engines().prowlarr.get<{ id: number; name?: string; privacy?: string; definitionName?: string }[]>('/indexer');
  const name = (indexer ?? '').replace(/\s*\(prowlarr\)\s*$/i, '').toLowerCase();
  return list.some((i) => (i.privacy === 'private' || siteDefinition(i.definitionName ?? '')) && ((!!name && (i.name ?? '').toLowerCase() === name) || (!name && i.id === indexerId)));
}

/** The info hash a magnet link names (lower-case hex, as qBittorrent shows it), or undefined. */
export function magnetHash(link: string): string | undefined {
  const v = /[?&]xt=urn:btih:([^&]+)/i.exec(link)?.[1];
  if (!v) return undefined;
  if (/^[0-9a-f]{40}$/i.test(v)) return v.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(v)) return undefined;
  // Base32 (the older form): 32 letters of 5 bits each are the same 20 bytes.
  const bits = [...v.toUpperCase()].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return bits.match(/.{4}/g)!.map((b) => parseInt(b, 2).toString(16)).join('');
}

/** Adds the pack to qBittorrent (its own category) and remembers the job. */
export async function takeSeriesPack(stack: StackManager, state: StateStore, r: PackResult, seriesId: number, show: string, mode: Mode): Promise<void> {
  // Its disk: the show's own when that disk takes downloads, else Main (`packHome`); room there before anything is
  // fetched (stage (b), engines/roomcheck.ts).
  const e = stack.engines();
  const home = await packHome(e, seriesId);
  const room = await roomForTake(home.disk, r.size ?? 0);
  if (!room.ok) throw NoRoomError.of(room);
  await e.qbit.createCategory(PACKS_CATEGORY, PACKS_PATH);
  const opts = { category: PACKS_CATEGORY, savepath: home.savepath };
  let added = false;
  // The torrent's own hash, known from the link or the file: the job follows that torrent from the start,
  // never one guessed by its name (a renamed torrent, or two packs taken close together).
  let hash: string | undefined;
  if (r.downloadUrl) {
    // Prowlarr's link may name its in-container address: ask it at the address CineHarbor uses.
    const url = new URL(r.downloadUrl);
    const base = new URL(e.prowlarr.baseUrl);
    url.protocol = base.protocol;
    url.host = base.host;
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
    const loc = res.headers.get('location');
    if (loc?.startsWith('magnet:')) {
      await e.qbit.addTorrentUrl(loc, opts);
      hash = magnetHash(loc);
      added = true;
    } else if (res.ok) {
      const b = Buffer.from(await res.arrayBuffer());
      if (b.length > 50 && b[0] === 0x64) {
        await e.qbit.addTorrentFile(b, `${norm(r.title)}.torrent`, { ...opts, ratioLimit: -2, seedingTimeLimit: -2 });
        try {
          hash = infoHash(b);
        } catch {
          // Not readable here: the round finds it by its name, as before.
        }
        added = true;
      }
    }
  }
  if (!added && r.magnetUrl) {
    await e.qbit.addTorrentUrl(r.magnetUrl, opts);
    hash = magnetHash(r.magnetUrl);
    added = true;
  }
  if (!added) throw new Error('pack_not_downloadable');
  const jobs = state.get<SeriesPackJob[]>(KEY) ?? [];
  // The same pack taken twice (a double tap): one job follows it.
  if (hash && jobs.some((j) => j.hash?.toLowerCase() === hash)) return;
  state.set(KEY, [...jobs, { seriesId, show, title: r.title, mode, at: Date.now(), ...(hash ? { hash } : {}) }]);
}

/**
 * The wanted episodes still without a file after the import; null when that cannot be checked — a video
 * whose name does not say its episode (Sonarr reports "completed" also when it took nothing), so the pack
 * is never deleted on a guess.
 */
function missingAfterImport(j: SeriesPackJob, eps: { seasonNumber: number; episodeNumber: number; hasFile?: boolean }[]): string[] | null {
  if (!(j.wantedEps ?? []).length || (j.unparsed ?? 0) > 0) return null;
  const has = new Set(eps.filter((x) => x.hasFile).map((x) => `${x.seasonNumber}:${x.episodeNumber}`));
  return (j.wantedEps ?? []).filter((k) => !has.has(k));
}

/** Of the episodes the chosen files name, which the library has now and which it lacks; null: no file named one. */
function tellImport(j: SeriesPackJob, eps: { seasonNumber: number; episodeNumber: number; hasFile?: boolean }[]): SeriesPackJob['told'] | undefined {
  const wanted = j.wantedEps ?? [];
  if (!wanted.length) return undefined;
  const has = new Set(eps.filter((x) => x.hasFile).map((x) => `${x.seasonNumber}:${x.episodeNumber}`));
  const lack = wanted.filter((k) => !has.has(k));
  return { at: Date.now(), have: wanted.length - lack.length, lack };
}

/** "1:2" as "S01E02". */
const epName = (k: string) => {
  const [s, e] = k.split(':').map(Number);
  return `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;
};
const epList = (keys: string[], most = 12) => keys.slice(0, most).map(epName).join(', ') + (keys.length > most ? `, … (${keys.length - most} more)` : '');

/** What `told` says in a line of the log or the report. */
function toldWords(t: NonNullable<SeriesPackJob['told']>, other: boolean): string {
  const n = t.have + t.lack.length;
  const whose = other ? 'its other files' : 'its files';
  if (!t.lack.length) return `every one of the ${n} episodes ${whose} name is in the library`;
  return `${t.lack.length} of the ${n} episodes ${whose} name are not in the library (${epList(t.lack)})`;
}

/** The engine's answer to the import, in a line: "completed, unsuccessful, "Failed to import"". */
const secs = (ms: number) => `${Math.round(ms / 1000)} s`;
const saidWords = (x: SeriesPackJob['importSaid']) =>
  x
    ? [x.status, x.result].filter(Boolean).join(', ') +
      (x.message ? `, "${x.message}"` : '') +
      (x.ran != null ? ` (it ${x.waited != null ? `waited ${secs(x.waited)} in its queue and ` : ''}ran ${secs(x.ran)})` : '')
    : 'no answer';
/** Milliseconds between two of the command's times; none when either is missing or unreadable. */
const between = (a?: string, b?: string) => {
  const d = a && b ? Date.parse(b) - Date.parse(a) : NaN;
  return Number.isFinite(d) && d >= 0 ? d : undefined;
};

/**
 * Why the shows engine took nothing, or not all, of a kept pack: its manual import's look at the pack's folder, file by
 * file, with its reasons (Dec 3: the owner's whole-series pack imported nothing, and nothing said why). Its own saved
 * value (only this look writes it), by the pack's hash. Asked by the folder only: with a show's id the engine answers that
 * show's library files instead (placeseason.ts). Kept a week.
 */
export const PACK_WHY_KEY = 'packs.importWhy';
export type PackWhy = { at: number; tries: number; title?: string; listed?: number; ok?: number; reasons?: { reason: string; files: number; examples: string[]; sizes?: (number | null)[] }[]; okSizes?: [number, number]; failed?: string };
const gb = (b: number) => (b / 1024 ** 3).toFixed(2);
/** One look can take long (the engine reads a 90 GB folder file by file); it runs beside the round, never in its way. */
const WHY_MS = 5 * 60_000;
const WHY_AGAIN_MS = 60 * 60_000;
const WHY_TRIES = 3;
const WHY_KEEP_MS = 7 * 86_400_000;
const whyAsking = new Set<string>();

function askWhy(e: ReturnType<StackManager['engines']>, state: StateStore, j: SeriesPackJob, folder: string | undefined, log: (m: string) => void) {
  const h = j.hash?.toLowerCase();
  if (!h || !folder || whyAsking.has(h)) return;
  const had = (state.get<Record<string, PackWhy>>(PACK_WHY_KEY) ?? {})[h];
  if (had?.reasons || (had && had.tries >= WHY_TRIES) || Date.now() - (j.whyAskedAt ?? 0) < WHY_AGAIN_MS) return;
  j.whyAskedAt = Date.now();
  whyAsking.add(h);
  type Item = { path: string; size?: number; rejections?: { reason?: string }[] };
  const name = `${j.show} pack`;
  void e.sonarr
    .get<Item[]>(`/manualimport?folder=${encodeURIComponent(folder)}&filterExistingFiles=false`, WHY_MS)
    .then(
      (items): PackWhy => {
        const list = Array.isArray(items) ? items : [];
        const by = new Map<string, Item[]>();
        for (const i of list) for (const r of new Set((i.rejections ?? []).map((x) => x.reason ?? '?'))) by.set(r, [...(by.get(r) ?? []), i]);
        const base = (i: Item) => i.path.split('/').pop() ?? i.path;
        const reasons = [...by].map(([reason, files]) => ({ reason, files: files.length, examples: files.slice(0, 3).map(base), sizes: files.slice(0, 3).map((i) => i.size ?? null) })).sort((a, b) => b.files - a.files);
        const okItems = list.filter((i) => !(i.rejections ?? []).length);
        const ok = okItems.length;
        // The sizes of the files with no reason against them: a "Sample" (the engine's reading of the running time) is said
        // beside them, so a file of a whole episode's size called so stands out (Dec 6, the owner's S02E01).
        const okS = okItems.map((i) => i.size).filter((x): x is number => typeof x === 'number');
        const okSizes: [number, number] | undefined = okS.length ? [Math.min(...okS), Math.max(...okS)] : undefined;
        const sizeOf = (i: Item) => (typeof i.size === 'number' ? ` ${gb(i.size)} GB` : '');
        const sample = (r: string, files: Item[]) => (/sample/i.test(r) ? `: ${files.slice(0, 3).map((i) => `${base(i)}${sizeOf(i)}`).join(', ')}${okSizes ? `; the others ${gb(okSizes[0])}-${gb(okSizes[1])} GB` : ''}` : '');
        log(`${name}: the shows engine's reasons for the pack's files: ${[...by].sort((a, b) => b[1].length - a[1].length).map(([r, files]) => `${r} (${files.length}${sample(r, files)})`).join('; ') || 'none'}; ${ok} of ${list.length} file(s) with no reason against them: ${j.title}`);
        return { at: Date.now(), tries: (had?.tries ?? 0) + 1, title: j.title, listed: list.length, ok, reasons, ...(okSizes ? { okSizes } : {}) };
      },
      (err: unknown): PackWhy => {
        const failed = err instanceof Error ? err.message.slice(0, 120) : String(err);
        log(`${name}: the shows engine's look at the pack's folder did not answer (${failed}) — asked again in an hour: ${j.title}`);
        return { at: Date.now(), tries: (had?.tries ?? 0) + 1, title: j.title, failed };
      },
    )
    .then((rec) => {
      // Written into the record as it is now (rule 3); old ones go.
      const now = Date.now();
      const all = Object.entries(state.get<Record<string, PackWhy>>(PACK_WHY_KEY) ?? {}).filter(([k, v]) => k !== h && now - v.at < WHY_KEEP_MS);
      state.set(PACK_WHY_KEY, Object.fromEntries([...all, [h, rec]]));
    })
    .catch(() => {})
    .finally(() => whyAsking.delete(h));
}

/** The report's lines: each whole-show pack job, what its import brought, the engine's answer and reasons, and its bring. */
export function packImportReport(get: <T>(key: string) => T | null): string {
  const jobs = get<SeriesPackJob[]>(KEY) ?? [];
  if (!jobs.length) return 'none followed';
  const why = get<Record<string, PackWhy>>(PACK_WHY_KEY) ?? {};
  // The bring from the download's own records (engines/bringfrom.ts, `bring.searches`), read by key: no import of it here.
  const brings = get<{ pack?: string; phase: string; at: number; after?: { placed: number[] }; why?: string }[]>('bring.searches') ?? [];
  return jobs
    .map((j) => {
      const phase = j.kept ? (!(j.wantedEps ?? []).length || (j.unparsed ?? 0) > 0 ? 'kept, not checked' : 'kept') : j.commandId ? 'importing' : j.selected ? 'downloading' : 'choosing';
      const lines = [`${new Date(j.at).toISOString().slice(0, 16)}Z ${j.show}: ${phase}${j.seed ? ` (${sitesLabel()})` : ''} · ${j.title}`];
      if (j.told) lines.push(`  what can be told (${new Date(j.told.at).toISOString().slice(0, 16)}Z): ${j.told.have} of ${j.told.have + j.told.lack.length} episodes its files name are in the library${j.told.lack.length ? `; not in the library: ${epList(j.told.lack, 60)}` : ''}${j.unparsed ? `; ${j.unparsed} video(s) name no episode` : ''}`);
      if (j.importSaid || j.kept) lines.push(`  the shows engine said: ${saidWords(j.importSaid)}`);
      const w = j.hash ? why[j.hash.toLowerCase()] : undefined;
      if (w?.reasons) {
        lines.push(`  the shows engine's look at the pack's folder: ${w.listed ?? 0} file(s), ${w.ok ?? 0} with no reason against them${w.okSizes ? ` (${gb(w.okSizes[0])}-${gb(w.okSizes[1])} GB)` : ''}`);
        for (const r of w.reasons) lines.push(`    ${r.reason}: ${r.files} file(s) (e.g. ${r.examples.map((x, i) => (r.sizes?.[i] != null ? `${x} ${gb(r.sizes[i]!)} GB` : x)).join(', ')})`);
      } else if (w?.failed) lines.push(`  the shows engine's look at the pack's folder did not answer (${w.failed}); asked ${w.tries} time(s)`);
      const b = j.hash ? brings.filter((x) => x.pack?.toLowerCase() === j.hash!.toLowerCase()).sort((x, y) => y.at - x.at)[0] : undefined;
      if (b) lines.push(`  brought from the download by itself: ${b.phase}${b.after ? `, ${b.after.placed.length} in their episodes` : ''}${b.why ? ` (${b.why})` : ''}`);
      return lines.join('\n');
    })
    .join('\n');
}

type T = { hash: string; name: string; category?: string; tracker?: string; added_on: number; progress: number; state: string; content_path?: string; priority?: number };

/**
 * The freeleech packs of the private site to put at the top of the download queue now (the owner, 7 Dec 2026: "prioritise
 * them in downloads", so they finish while freeleech lasts): followed, freeleech at the take, still downloading and in
 * line (`priority` > 0), when any of them is not among the first places (another download was put ahead of it, by its
 * engine's add or a hand request). Only the queue's order changes: nothing is started, stopped or removed, and no seeding
 * rule is touched. None: nothing to move (they are first already, or there are none).
 */
export function freeleechFirst(rows: Pick<T, 'hash' | 'progress' | 'priority'>[], jobs: Pick<SeriesPackJob, 'hash' | 'free' | 'kept'>[]): string[] {
  const free = new Set(jobs.filter((j) => j.free && j.hash && !j.kept).map((j) => j.hash!.toLowerCase()));
  const mine = rows.filter((r) => free.has(r.hash.toLowerCase()) && (r.progress ?? 0) < 1 && (r.priority ?? 0) > 0).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  return mine.some((r) => (r.priority ?? 0) > mine.length) ? mine.map((r) => r.hash.toLowerCase()) : [];
}
const DONE = /^(uploading|stalledUP|pausedUP|stoppedUP|queuedUP|forcedUP|checkingUP)$/;

export function startSeriesPacks(stack: StackManager, state: StateStore, log: (m: string) => void, everyMs = 30_000) {
  let running = false;
  const tick = async () => {
    const jobs = state.get<SeriesPackJob[]>(KEY) ?? [];
    if (!jobs.length || running) return;
    // Taken before the first wait: a slow status answer (Docker after the Mac wakes up) must not let the
    // next tick start a second round.
    running = true;
    try {
      if ((await stack.status()).phase !== 'ready') return;
      const e = stack.engines();
      const all = (await e.qbit.torrents()) as unknown as T[];
      // An empty list while packs are followed: qBittorrent has just restarted and not loaded them yet.
      // Nothing is decided on it at first. A list that stays empty for half an hour is real (the owner
      // removed everything in qBittorrent's own page): the packs are let go like any pack that is gone,
      // or their jobs would stay for ever (and keep their show's seasons taken).
      if (!all.length && jobs.some((j) => j.hash)) {
        const at = Date.now();
        const gone = new Set<string>();
        const since = new Map<string, number>();
        for (const j of jobs) {
          if (!j.hash) continue;
          const from = j.missingSince ?? at;
          since.set(`${j.title}|${j.at}`, from);
          if (at - from < 30 * 60_000) continue;
          gone.add(`${j.title}|${j.at}`);
          log(`${j.show} pack: the pack is no longer in qBittorrent — stopped following: ${j.title}`);
        }
        // Written into the list as it is now (a pack taken or cancelled while qBittorrent answered stays so).
        const list = state.get<SeriesPackJob[]>(KEY) ?? [];
        state.set(KEY, list.filter((x) => !gone.has(`${x.title}|${x.at}`)).map((x) => (since.has(`${x.title}|${x.at}`) ? { ...x, missingSince: since.get(`${x.title}|${x.at}`) } : x)));
        return;
      }
      const torrents = all.filter((t) => t.category === PACKS_CATEGORY);
      const keep: SeriesPackJob[] = [];
      // Every wanted episode has its file: a private site's pack seeds on (the seeding guard removes it later), a
      // public one goes with its files.
      // A pack not taken as a seed can still be a private site's one (an old job that claimed it by name or as the
      // only recent pack): its own trackers decide. False: cannot tell now, the job stays for a later round.
      const imported = async (j: SeriesPackJob, t: T): Promise<boolean> => {
        const own = j.seed || (await fromSite(e.qbit, t));
        if (own === null) return false;
        if (own) {
          log(`${j.show} pack: imported — the pack keeps seeding by the site's rules, then it is removed: ${j.title}`);
          return true;
        }
        await e.qbit.deleteTorrents([t.hash], true).catch(() => {});
        log(`${j.show} pack: imported — pack removed from qBittorrent: ${j.title}`);
        return true;
      };
      for (const j of jobs) {
        const name = `${j.show} pack`;
        if (!j.hash) {
          // Never a torrent another job already follows. The fallback (name differs from the release
          // title) only when exactly one unclaimed pack arrived since — with two packs taken close
          // together it would be a guess, and a wrong guess deletes the other pack.
          const free = (x: T) => !jobs.some((o) => o !== j && o.hash === x.hash);
          const recent = torrents.filter((x) => free(x) && x.added_on * 1000 >= j.at - 120_000);
          const t = torrents.find((x) => free(x) && norm(x.name) === norm(j.title)) ?? (recent.length === 1 ? recent[0] : undefined);
          if (t) j.hash = t.hash;
          else if (Date.now() - j.at > 60 * 60_000) {
            log(`${name}: the pack never reached qBittorrent — given up: ${j.title}`);
            continue;
          }
        }
        const t = j.hash ? torrents.find((x) => x.hash === j.hash) : undefined;
        // Missing from one listing is not gone (qBittorrent may still be loading after its own restart):
        // let go only once it has been missing for 10 minutes.
        if (j.hash && !t) {
          j.missingSince ??= Date.now();
          if (Date.now() - j.missingSince < 10 * 60_000) {
            keep.push(j);
            continue;
          }
          if (!j.scanAt) log(`${name}: the pack is no longer in qBittorrent — stopped following: ${j.title}`);
          continue;
        }
        delete j.missingSince;
        if (j.kept) {
          // Stays until cancelled on Home (or removed in qBittorrent) — but looked at again now and then: an
          // import that finished late, or episodes that got their files since, end the job as an import does.
          if (t && Date.now() - (j.checkedAt ?? 0) >= 30 * 60_000) {
            j.checkedAt = Date.now();
            const eps = await e.sonarr.get<{ seasonNumber: number; episodeNumber: number; hasFile?: boolean }[]>(`/episode?seriesId=${j.seriesId}`, 60_000).catch(() => null);
            // Counted anew (a bring from the download, a single, the owner): Home names only what is still missing.
            if (eps) j.told = tellImport(j, eps) ?? j.told;
            if (eps && missingAfterImport(j, eps)?.length === 0 && (await imported(j, t))) continue;
          }
          if (t) askWhy(e, state, j, t.content_path, log);
          keep.push(j);
          continue;
        }
        if (t && !j.selected) {
          const files = await e.qbit.files(t.hash).catch(() => []);
          // Until its files are chosen the pack downloads whole (no file list yet, Sonarr not answering, qBittorrent
          // refusing the choice). Tried again every round; an hour after it was taken that is said once (and State now
          // marks it), so a whole download is never silent.
          const late = () => {
            if (j.wholeSaidAt || Date.now() - j.at < CHOOSE_LATE_MS) return;
            j.wholeSaidAt = Date.now();
            log(`${name}: the pack's files are still not chosen an hour after it was taken${files.length ? '' : ' (its file list cannot be read)'} — it downloads whole meanwhile; tried again every round: ${j.title}`);
          };
          if (!files.length) late();
          if (files.length && j.takeNone === undefined) {
            const eps = await e.sonarr.get<{ seasonNumber: number; episodeNumber: number; hasFile?: boolean; monitored?: boolean; airDateUtc?: string }[]>(`/episode?seriesId=${j.seriesId}`, 60_000).catch(() => null);
            // Sonarr not answering is not "nothing is missing": decide on a later round (never delete on it).
            if (!eps) {
              late();
              keep.push(j);
              continue;
            }
            const missing = missingEpisodes(eps);
            // "Everything" from a private site's pack is every file of the torrent, samples and extras too: the private site counts
            // seeding hours only for a torrent downloaded whole (one in part must seed until ratio 1:1).
            const wanted = j.seed && j.mode.kind === 'all' ? files.map((f, i) => f.index ?? i) : filesToGet(files, j.mode, missing);
            if (!wanted.length) {
              const why = j.mode.kind === 'missing' ? 'none of its episodes is missing' : 'no matching files';
              // A private site's pack must seed by the site's rules (deleting it now is a hit and run). One that cannot be told
              // right now is asked about again next round.
              const own = j.seed || (await fromSite(e.qbit, t));
              if (own === null) {
                keep.push(j);
                continue;
              }
              if (!own) {
                log(`${name}: nothing to take from this pack (${why}) — removed: ${j.title}`);
                await e.qbit.deleteTorrents([t.hash], true).catch(() => {});
                continue;
              }
              // It must not go on downloading whole: every file is switched off below, so it stops at once and counts as
              // downloaded in part. The decision is saved first, in the stored list itself: a restart before the switch
              // still makes it (rule 1), with no need to ask Sonarr again.
              j.takeNone = Date.now();
              state.set(KEY, (state.get<SeriesPackJob[]>(KEY) ?? []).map((x) => (x.title === j.title && x.at === j.at ? { ...x, takeNone: j.takeNone } : x)));
              log(`${name}: nothing to take from this pack (${why}) — its files are switched off so it stops downloading; it seeds what it downloaded until ratio 1 by the site's rules, then it is removed: ${j.title}`);
            } else {
              const skip = files.map((f, i) => f.index ?? i).filter((i) => !wanted.includes(i));
              // One torrent qBittorrent refuses must not cost the other jobs this round's progress: tried again next round.
              try {
                if (skip.length) await e.qbit.setFilePriority(t.hash, skip, 0);
                await e.qbit.setFilePriority(t.hash, wanted, 1);
              } catch (err) {
                if (!j.chooseFailedAt) {
                  j.chooseFailedAt = Date.now();
                  log(`${name}: could not choose the pack's files (${err instanceof Error ? err.message : err}) — tried again every round: ${j.title}`);
                }
                late();
                keep.push(j);
                continue;
              }
              delete j.chooseFailedAt;
              j.selected = true;
              const chosen = files.filter((f, i) => wanted.includes(f.index ?? i));
              j.wantedEps = [...new Set(chosen.flatMap((f) => {
                const ep = episodesIn(f.name);
                return ep ? ep.episodes.map((n) => `${ep.season}:${n}`) : [];
              }))];
              j.unparsed = chosen.filter((f) => VIDEO.test(f.name) && !SAMPLE.test(f.name) && !episodesIn(f.name)).length;
              const what = j.mode.kind === 'missing' ? 'the missing episodes' : j.mode.kind === 'season' ? `season ${j.mode.season}` : 'everything';
              log(`${name}: downloading ${what} from the pack (${wanted.length} of ${files.length} files): ${j.title}`);
            }
          }
          if (files.length && j.takeNone !== undefined) {
            // Done only once qBittorrent lists every file off (an answer to the call is not proof it was applied). Then
            // the job ends: a pack-category the private site torrent no job follows is the seeding guard's, which removes it at
            // ratio 1. Never deleted here.
            if (files.every((f) => f.priority === 0)) {
              // Written down before the job ends (rule 1): the seeding guard and Home know it for one CineHarbor switched off.
              noteNone(state, { hash: t.hash.toLowerCase(), seriesId: j.seriesId, show: j.show, title: j.title, at: Date.now(), why: j.mode.kind === 'missing' ? 'none-missing' : 'no-match' });
              log(`${name}: every file of the pack is switched off — it seeds what it downloaded until ratio 1, then it is removed: ${j.title}`);
              continue;
            }
            try {
              await e.qbit.setFilePriority(t.hash, files.map((f, i) => f.index ?? i), 0);
              delete j.chooseFailedAt;
            } catch (err) {
              // Not answered: nothing was switched off (rule 6). Tried again next round; said once.
              if (!j.chooseFailedAt) {
                j.chooseFailedAt = Date.now();
                log(`${name}: could not switch off the pack's files (${err instanceof Error ? err.message : err}) — it downloads on meanwhile; tried again every round: ${j.title}`);
              }
              late();
            }
            keep.push(j);
            continue;
          }
        }
        // A public pack reserves nothing, so the single episodes already in Sonarr's queue keep downloading
        // beside it. The ones that are stuck are let go (the owner's choice): the pack brings them. A private site's
        // pack (`seed`) already reserves its seasons. (A kept pack never comes here: the singles may be the only
        // way left to the episodes it did not bring.)
        if (t && j.selected && !j.seed && !j.singlesFreed) {
          const wanted = new Set(j.wantedEps ?? []);
          // Paused or "new only": the singles are held stopped anyway. Slowed for a viewing (now or until a few
          // minutes ago): every single looks stuck. Cancelled on Home meanwhile (the queue read can take two
          // minutes): the pack is not coming, so its singles are the only copies left. Asked before each step of
          // the pass, which is tried again next round.
          const held = () =>
            !!state.get<{ at?: string }>('downloads.paused')?.at ||
            newOnlyOn(state) ||
            slowedLately(state) ||
            !(state.get<SeriesPackJob[]>(KEY) ?? []).some((x) => x.title === j.title && x.at === j.at);
          const drop = wanted.size
            ? await dropStuckSingles(e, held, (records) => {
                // A torrent that several queue records share is a pack: left alone.
                const perTorrent = new Map<string, number>();
                for (const r of records) if (r.downloadId) perTorrent.set(r.downloadId.toLowerCase(), (perTorrent.get(r.downloadId.toLowerCase()) ?? 0) + 1);
                return records
                  .filter((r) => r.seriesId === j.seriesId && r.downloadId && perTorrent.get(r.downloadId.toLowerCase()) === 1 && r.episode?.seasonNumber != null && r.episode.episodeNumber != null && wanted.has(`${r.episode.seasonNumber}:${r.episode.episodeNumber}`))
                  .map((r) => r.id);
              })
            : { sent: 0, failed: 0, cut: false };
          if (typeof drop === 'object') {
            // A delete that failed, or a hold that cut the pass short: the rest is judged again next round.
            if (!drop.failed && !drop.cut) j.singlesFreed = true;
            const went = drop.sent - drop.failed;
            if (went) log(`${name}: ${went} stuck single episodes the pack brings were taken off the queue: ${j.title}`);
          }
        }
        // Done: Sonarr imports the folder (moving the files into the library), then the torrent goes.
        if (t && j.selected && !j.commandId && (t.progress >= 1 || DONE.test(t.state)) && t.content_path) {
          // A DVD-quality pack: Sonarr would refuse every file of a show that takes HD only. The viewer chose
          // this pack, so the show now also accepts DVD quality (better releases still replace it later).
          // Sonarr not answering here is not "already DVD": no import before the show really takes DVD quality
          // (it would refuse every file, and the pack would be kept for good). Asked again next round.
          if (!j.sdReady && packIsSd(j.title)) {
            const s = await e.sonarr.get<{ qualityProfileId?: number }>(`/series/${j.seriesId}`).catch(() => null);
            const dvd = s ? await seriesDvd(e.sonarr, s.qualityProfileId).catch(() => null) : null;
            let ready = dvd === true;
            if (dvd === false) {
              ready = await setSeriesDvd(e, j.seriesId, true, false).then(() => true, () => false);
              if (ready) log(`${name}: the pack is DVD quality — the show now also accepts DVD quality (better releases still replace it later): ${j.title}`);
            }
            if (!ready) {
              // Said once: on Home the pack sits at 100% and nothing else tells why it is not imported.
              if (!j.dvdWaitAt) {
                j.dvdWaitAt = Date.now();
                log(`${name}: downloaded, but the show could not be switched to accept DVD quality yet — the import waits and this is tried again every round: ${j.title}`);
              }
              keep.push(j);
              continue;
            }
            j.sdReady = true;
          }
          // Stage (b) (docs 6.25): a show on another disk than the pack's gets a copy from disk to disk, not a link; it is
          // made only while nobody watches (a copy of tens of GB beside a film that plays from that disk stalls it).
          if (await packCopyWaits(e, state, j.seriesId, t.content_path)) {
            if (!j.viewWaitAt) {
              j.viewWaitAt = Date.now();
              log(`${name}: downloaded — its show is on another disk, so the copy into the library waits until nobody watches: ${j.title}`);
            }
            keep.push(j);
            continue;
          }
          const cmd = await e.sonarr.post<{ id: number }>('/command', { name: 'DownloadedEpisodesScan', path: t.content_path, importMode: j.seed ? 'Copy' : 'Move' }).catch(() => null);
          if (cmd) {
            j.commandId = cmd.id;
            j.scanAt = Date.now();
            log(`${name}: downloaded — Sonarr is importing it into the library: ${j.title}`);
          }
        }
        if (t && j.commandId) {
          const c = await e.sonarr.get<{ status?: string; result?: string; message?: string; queued?: string; started?: string; ended?: string }>(`/command/${j.commandId}`).catch(() => null);
          const ended = /^(completed|failed|aborted|cancelled|orphaned)$/.test(c?.status ?? '');
          // The engine's own words, kept for the log, the report and the next look (a "completed" that took nothing says so).
          if (ended && c) {
            const waited = between(c.queued, c.started);
            const ran = between(c.started, c.ended);
            j.importSaid = { status: c.status!, ...(c.result ? { result: c.result } : {}), ...(c.message ? { message: String(c.message).slice(0, 300) } : {}), ...(waited != null ? { waited } : {}), ...(ran != null ? { ran } : {}) };
          }
          if (ended || Date.now() - (j.scanAt ?? 0) > 3 * 3_600_000) {
            // "completed" also when Sonarr refused every file: check which wanted episodes really have a
            // file now. Only then are the downloaded files deleted with the torrent.
            const eps = await e.sonarr.get<{ seasonNumber: number; episodeNumber: number; hasFile?: boolean }[]>(`/episode?seriesId=${j.seriesId}`, 60_000).catch(() => null);
            if (!eps) {
              keep.push(j);
              continue;
            }
            const notImported = missingAfterImport(j, eps);
            if (notImported?.length === 0) {
              if (!(await imported(j, t))) keep.push(j);
              continue;
            }
            // An import cut short (Sonarr restarted, the disk went away, it never reported back) is asked for
            // once more before the pack is kept.
            if (c?.status !== 'completed' && !j.rescanned) {
              j.rescanned = true;
              j.commandId = undefined;
              j.scanAt = undefined;
              log(`${name}: the import did not finish (${c?.status ?? 'no answer'}) — asking Sonarr to import the rest again: ${j.title}`);
              keep.push(j);
              continue;
            }
            j.kept = true;
            j.checkedAt = Date.now();
            // What can be told is told (also when the rest cannot be checked), with the engine's own answer; its reasons
            // for each file are asked beside the round, and the bring from the download starts on `told` (bringfrom.ts).
            j.told = tellImport(j, eps);
            const told = j.told ? `${toldWords(j.told, !notImported && (j.unparsed ?? 0) > 0)}; ` : '';
            const said = `the shows engine said: ${c ? saidWords(j.importSaid) : 'no answer (timed out)'}`;
            // A private site's pack must seed by the site's rules first: the owner is not sent to delete it.
            const after = j.seed ? 'it keeps seeding by the site\'s rules' : 'cancel it on Home to delete them';
            if (!notImported) log(`${name}: ${j.unparsed ?? 'some'} of the pack's files do not say which episode they are, so the import cannot be checked — ${told}${said} — the pack stays in qBittorrent with its files; ${after}: ${j.title}`);
            else log(`${name}: Sonarr did not import ${notImported.length} of ${(j.wantedEps ?? []).length} episodes (${epList(notImported)}; import ${c?.status ?? 'timed out'}) — ${said} — the pack stays in qBittorrent with those files; ${after}: ${j.title}`);
            askWhy(e, state, j, t.content_path, log);
          }
        }
        keep.push(j);
      }
      // Freeleech packs of the private site first in the queue (`freeleechFirst`), as the list read at the round's start
      // shows them; a move that fails is tried again next round.
      const top = freeleechFirst(all, keep);
      if (top.length && e.qbit.move) {
        await e.qbit.move(top, 'top').then(
          () => log(`Freeleech packs of the private site put at the top of the download queue, so they finish while freeleech lasts: ${keep.filter((j) => top.includes(j.hash?.toLowerCase() ?? '')).map((j) => j.title).join(', ')}`),
          () => {},
        );
      }
      // The list as it is now decides: a job cancelled on Home (or replaced) while this round ran stays
      // gone; jobs added meanwhile are kept.
      const now = state.get<SeriesPackJob[]>(KEY) ?? [];
      const still = new Set(now.map((x) => `${x.title}|${x.at}`));
      const seen = new Set(jobs.map((x) => `${x.title}|${x.at}`));
      const added = now.filter((x) => !seen.has(`${x.title}|${x.at}`));
      state.set(KEY, [...keep.filter((x) => still.has(`${x.title}|${x.at}`)), ...added]);
    } catch (err) {
      log(`Series packs: check failed (${err instanceof Error ? err.message : err})`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  return () => clearInterval(timer);
}
