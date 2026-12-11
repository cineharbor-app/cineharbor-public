import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { StateStore } from '../discovery/candidates.ts';
import type { SecretsStore } from '../secrets.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import { DISK_DOWNLOADS, LIBRARY } from '../stack/layout.ts';
import { diskDownloads, diskOfContainerPath, toHostPath } from '../notify/imports.ts';
import { itemGuids, PlexClient, type PlexItem } from '../plex/plex.ts';
import { duty, fromSite, names, sites } from '../sites/index.ts';
import type { SeedMemory, StoredNames } from '../sites/site.ts';
import { listDisks, volumeMounted, type Disk } from './disks.ts';
import { diskOf } from './librarydisks.ts';
import { sourceDisk } from './migrate.ts';

const run = promisify(execFile);
const GB = 1024 ** 3;
/** Room a move must leave free on its disk (the same 30 GB as a move between library disks, `MARGIN` there). */
export const MOVE_MARGIN = 30e9;
const DAY = 86_400;

/**
 * "How could the library fit in N TB?" — analysis only, nothing is changed. Finds what can go without
 * losing anything (leftovers, duplicate seeding copies, extra versions), what could be replaced by a
 * smaller release, and what was watched long ago and is easy to download again. Hebrew-dubbed and
 * Private site material, and anything not watched yet, is never suggested for archiving.
 */

export interface ShrinkItem {
  /** Which title it is (`movie:<id>` / `tv:<id>`), while the analysis runs: a title that could move is not counted again. */
  ref?: string;
  title: string;
  bytes: number;
  /** Space freed (for a replacement: the estimated difference). */
  saving: number;
  detail?: string;
}

export interface ShrinkCategory {
  /** A private site's downloads that must keep seeding have the stored key the installed site gives (`names().shrinkSeeding`). */
  key: 'leftovers' | 'seedingCopies' | 'duplicates' | 'moveTo' | 'unfinished' | 'oversized' | 'moviesTo1080' | 'tvTo1080' | 'watchedMovies' | 'watchedSeasons' | StoredNames['shrinkSeeding'] | 'tvShows';
  /**
   * lossless: nothing is lost; move: moved to another library disk, nothing lost; replace: kept but downloaded again
   * smaller; archive: removed, can be downloaded again; info: must stay for now.
   */
  kind: 'lossless' | 'move' | 'replace' | 'archive' | 'info';
  saving: number;
  items: ShrinkItem[];
  /** `moveTo` only: the disk, and the room it has for moves (free less the margin and what other moves bring there). */
  to?: { slug: string; name: string; roomBytes: number };
}

export interface ShrinkAnalysis {
  at: string;
  tookSeconds: number;
  /** The library disk analysed (`slug`: "main" or the disk's; an analysis from before this was the main disk's). */
  disk: { slug?: string; name: string; mount: string; sizeBytes: number; usedBytes: number } | null;
  breakdown: { path: string; bytes: number }[];
  categories: ShrinkCategory[];
  protectedCount: number;
  notes: string[];
}

export interface ShrinkStatus {
  running: boolean;
  /** Which disk the running analysis is for (one at a time, whichever disk). */
  disk?: string;
  step?: string;
  error?: string;
  result: ShrinkAnalysis | null;
}

/** Hebrew audio (dubbed) or Israeli releases: hard to find again, never suggested. */
export const HEBREW = /(^|[^a-z])(heb|hebrew|hebdub|heb[ ._-]?dub(bed)?|dubbed|hebtv|yehudos)([^a-z]|$)|מדובב|עברית/i;

/** Rough size of a good smaller release: what replacing a big file would leave. */
export const smallerSize = (resolution: number) => (resolution >= 2160 ? 18 * GB : resolution >= 1080 ? 8 * GB : 3 * GB);

async function du(p: string): Promise<number> {
  const r = await run('du', ['-sk', p], { timeout: 30 * 60_000, maxBuffer: 1 << 20 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }));
  const kb = Number(r.stdout.trim().split(/\s+/)[0]);
  return Number.isFinite(kb) ? kb * 1024 : 0;
}

const VIDEO = /\.(mkv|mp4|avi|m4v|mov|wmv|ts|m2ts|mpg|mpeg|webm)$/i;

interface Movie {
  id: number;
  title: string;
  year?: number;
  tmdbId?: number;
  imdbId?: string;
  path?: string;
  hasFile?: boolean;
  sizeOnDisk?: number;
  movieFile?: { relativePath?: string; size?: number; sceneName?: string; releaseGroup?: string; quality?: { quality?: { resolution?: number; name?: string } }; languages?: { name?: string }[] };
}
interface Series {
  id: number;
  title: string;
  tvdbId?: number;
  path?: string;
  status?: string;
  statistics?: { sizeOnDisk?: number; episodeFileCount?: number };
  seasons?: { seasonNumber: number; statistics?: { sizeOnDisk?: number } }[];
}
interface Torrent {
  hash: string;
  name: string;
  state: string;
  progress: number;
  size: number;
  category?: string;
  tracker?: string;
  content_path?: string;
  save_path?: string;
  seeding_time?: number;
  total_size?: number;
  ratio?: number;
}

/**
 * What a finished private site torrent still owes, in the estimate's words: hours left by the site's rule, or for
 * one downloaded in part "until ratio 1:1" (the site counts no hours for it), or done.
 */
export function siteSeedingDetail(t: { hash?: string; name: string; size: number; total_size?: number; category?: string; ratio?: number; seeding_time?: number }, memory?: SeedMemory | null): string {
  const o = duty().owed({ ...t, ratio: t.ratio ?? 0, seeding_time: t.seeding_time ?? 0 }, memory);
  return o.untilRatio ? 'until ratio 1:1' : o.minutesLeft > 0 ? `seed ${Math.ceil(o.minutesLeft / 60)} h more` : 'seeding done';
}

/** The groups of the downloads folder, which is on the main disk only. */
const downloadGroup = (key: ShrinkCategory['key']) => ['leftovers', 'seedingCopies', 'unfinished', names().shrinkSeeding].includes(key);

/** The stored results, one per library disk (`main` falls back to `shrink.analysis`, the one from before disks were chosen). */
const ANALYSES = 'shrink.analyses';

export class LibraryShrink {
  /** Memory only: the running analysis (one at a time, whichever disk), and each disk's last failure. */
  private running: { disk: string; step: string } | null = null;
  private errors = new Map<string, string>();
  private listDisks: () => Promise<Disk[]> = listDisks;
  /**
   * What plays now (set by server.ts: `playingTitles`, as a move of a title that plays reads it); null when that cannot
   * be read. Nothing until then.
   */
  playingNow: () => Promise<{ page: { kind: 'movie' | 'tv'; id: number } | null }[] | null> = async () => [];

  constructor(
    private state: StateStore,
    private settings: SettingsStore,
    private secrets: SecretsStore,
    private stack: StackManager,
    private log: (m: string) => void,
  ) {}

  /** The last result of one disk (no disk named: the main one). */
  private resultOf(disk: string): ShrinkAnalysis | null {
    const own = this.state.get<Record<string, ShrinkAnalysis>>(ANALYSES)?.[disk];
    return own ?? (disk === 'main' ? this.state.get<ShrinkAnalysis>('shrink.analysis') : null);
  }

  get(disk = 'main'): ShrinkStatus {
    const err = this.errors.get(disk);
    return { running: !!this.running, ...(this.running ? { disk: this.running.disk, step: this.running.step } : {}), ...(err ? { error: err } : {}), result: this.resultOf(disk) };
  }

  start(disk = 'main'): void {
    // One at a time (I1): a second tap, for this disk or another, starts nothing.
    if (this.running) return;
    this.running = { disk, step: 'disk' };
    this.errors.delete(disk);
    const t0 = Date.now();
    this.analyze(disk)
      .then((r) => {
        r.tookSeconds = Math.round((Date.now() - t0) / 1000);
        // Replaced only by a complete new one (I2), each disk its own.
        this.state.set(ANALYSES, { ...(this.state.get<Record<string, ShrinkAnalysis>>(ANALYSES) ?? {}), [disk]: r });
        if (disk === 'main') this.state.set('shrink.analysis', r);
        this.running = null;
        this.log(summarize(r));
      })
      .catch((err) => {
        // A file error (the disk went away under the analysis) is said plainly, with its code only: never its path.
        const code = (err as { code?: unknown })?.code;
        const fileError = typeof code === 'string' && /^E[A-Z]+$/.test(code);
        this.errors.set(disk, fileError ? `disk_unreadable: ${code}` : err instanceof Error ? err.message : String(err));
        this.running = null;
        this.log(`Library size analysis of "${disk}" failed: ${fileError ? `the disk could not be read; it may have been disconnected (${code})` : this.errors.get(disk)}`);
      });
  }

  private step(s: string) {
    if (this.running) this.running.step = s;
    this.log(`Library size analysis: ${s}…`);
  }

  private async analyze(slug: string): Promise<ShrinkAnalysis> {
    const st = this.settings.get();
    const extra = st.libraryDisks ?? [];
    const slugs = extra.map((d) => d.slug);
    if (slug !== 'main' && !slugs.includes(slug)) throw new Error('disk_not_found');
    // The library's own root (Movies, TV, the downloads) is the main disk's; another disk's holds Movies and TV only.
    const libraryRoot = st.libraryRoot;
    const rootOf = (s: string) => (s === 'main' ? libraryRoot : (extra.find((d) => d.slug === s)?.root ?? null));
    const there = (r: string | null | undefined): r is string => !!r && fs.existsSync(r) && volumeMounted(r);
    const root = rootOf(slug);
    if (!libraryRoot || !there(root)) throw new Error('library_offline');
    const isMain = slug === 'main';
    /** A title of this disk: its folder (as the engines see it) is on it. */
    const onThis = (p?: string) => diskOf(p, slugs) === slug;
    const notes: string[] = [];
    const e = this.stack.engines();

    // ---- what takes space on the disk ----
    this.step('disk');
    const listed = await this.listDisks().catch(() => [] as Disk[]);
    const disk = sourceDisk(listed, root);
    const breakdown: { path: string; bytes: number }[] = [];
    const top = disk ? disk.mountPoint : root;
    const entries = fs.readdirSync(top).filter((n) => !/^(\.Spotlight-V100|\.fseventsd|\.Trashes|\.TemporaryItems|\.DocumentRevisions-V100|\$RECYCLE\.BIN|System Volume Information)$/.test(n) && !n.startsWith('._'));
    for (const n of entries) {
      const p = path.join(top, n);
      if (p === root) {
        for (const sub of fs.readdirSync(root).filter((x) => !x.startsWith('._'))) breakdown.push({ path: path.join(root, sub), bytes: await du(path.join(root, sub)) });
      } else breakdown.push({ path: p, bytes: await du(p) });
    }
    breakdown.sort((a, b) => b.bytes - a.bytes);

    // ---- downloads folder: seeding copies and leftovers ----
    this.step('downloads');
    // qBittorrent not answering (VPN or engine restarting) must not make every download look like a
    // leftover "not part of any download", safe to delete: without the list, no leftovers are offered.
    // Each disk reads its own downloads folder (docs 6.25): Main's `.downloads`, another disk's `.disk-downloads` once it
    // takes downloads; each counts only the torrents saved on it. A disk that takes none counts none of it.
    const ownDownloads = isMain || diskDownloads(slug) !== 'off';
    const torrentList = ownDownloads ? ((await e.qbit.torrents().catch(() => null)) as unknown as Torrent[] | null) : [];
    if (!ownDownloads) notes.push('the downloads folder is on the main library disk: not counted here');
    const torrents = (torrentList ?? []).filter((t) => diskOfContainerPath(t.save_path ?? t.content_path) === slug || (isMain && !t.save_path && !t.content_path));
    const downloads = path.join(root, isMain ? LIBRARY.downloads : DISK_DOWNLOADS);
    const owned = new Set<string>();
    const seedingCopies: ShrinkItem[] = [];
    const siteSeeding: ShrinkItem[] = [];
    const memory = duty().memory(this.state);
    const unfinished: ShrinkItem[] = [];
    // A name any torrent bears, on whichever disk, is never offered as a leftover (the careful side).
    for (const t of torrentList ?? []) if (t.content_path) owned.add(path.posix.basename(t.content_path));
    for (const t of torrents) {
      const host = t.content_path ? toHostPath(t.content_path, libraryRoot) : null;
      if (host?.startsWith(`${downloads}/`)) owned.add(host.slice(downloads.length + 1).split('/')[0]);
      if (!host || !fs.existsSync(host)) continue;
      // From the private site, as the seeding guard tells it: the tracker text, one of CineHarbor's own categories, the guard's
      // record of a row with no tracker text (a stopped torrent after qBittorrent restarted), else the torrent's own
      // tracker list. One that cannot be told now is not offered at all: deleting a private site's seed is a hit and run.
      const ofSite =
        duty().followed(t, memory.guard) || (t.category ?? '').startsWith('cineharbor-')
          ? true
          : t.tracker
            ? false
            : await Promise.resolve().then(() => fromSite(e.qbit, t)).catch(() => null);
      if (ofSite === null) continue;
      if (t.progress < 1) {
        // exFAT can't hold sparse files: a half-done download already takes about its full size.
        const bytes = ofSite ? 0 : await du(host);
        if (bytes > 0) unfinished.push({ title: t.name, bytes, saving: bytes, detail: `${Math.round(t.progress * 100)}% downloaded · ${t.state}` });
        continue;
      }
      if (ofSite) siteSeeding.push({ title: t.name, bytes: t.size, saving: 0, detail: siteSeedingDetail(t, memory) });
      else seedingCopies.push({ title: t.name, bytes: t.size, saving: t.size, detail: t.state });
    }
    const leftovers: ShrinkItem[] = [];
    // Leftovers are offered on the main disk only: a file of another disk's downloads folder, or of Core's own folder,
    // is never offered (one a torrent there still seeds would be a hit and run).
    if (isMain && torrentList && fs.existsSync(downloads)) {
      for (const n of fs.readdirSync(downloads)) {
        if (n.startsWith('._') || owned.has(n) || owned.has(n.replace(/\.!qB$/, ''))) continue;
        const bytes = await du(path.join(downloads, n));
        if (bytes > 0) leftovers.push({ title: n, bytes, saving: bytes, detail: 'not part of any download' });
      }
    }

    // ---- watch history from Plex ----
    this.step('plex');
    const watched = new Map<string, PlexItem>();
    const token = this.secrets.get().plexToken;
    const plex = token ? new PlexClient(token, this.secrets.get().plexClientId ?? 'cineharbor') : null;
    if (plex) {
      for (const s of await plex.sections().catch(() => [])) {
        if (s.type !== 'movie' && s.type !== 'show') continue;
        let list: PlexItem[] = [];
        try {
          list = await plex.items(s.key, s.type === 'movie' ? 1 : 2);
        } catch (err) {
          notes.push(`Plex library "${s.title}" could not be read (${err instanceof Error ? err.message : err}) — its watch history is missing`);
        }
        notes.push(`Plex "${s.title}": ${list.length} ${s.type === 'movie' ? 'movies' : 'shows'}, ${list.filter((i) => (i.viewCount ?? 0) > 0 || (i.viewedLeafCount ?? 0) > 0).length} with something watched`);
        for (const it of list) {
          for (const g of itemGuids(it)) {
            // Separate keys per kind: a movie and a show can share an id number.
            const key = `${s.type}|${g}`;
            const prev = watched.get(key);
            // The same title can be in several libraries/versions: keep the most watched one.
            if (!prev || (it.lastViewedAt ?? 0) > (prev.lastViewedAt ?? 0) || (it.viewedLeafCount ?? 0) > (prev.viewedLeafCount ?? 0)) watched.set(key, it);
          }
        }
      }
    } else notes.push('Plex not connected: watch history unknown, nothing suggested for archiving');
    const plexFor = (type: 'movie' | 'show', ids: string[]) => ids.map((g) => watched.get(`${type}|${g}`)).find(Boolean);

    // ---- movies ----
    this.step('movies');
    const movies = await e.radarr.get<Movie[]>('/movie', 120_000);
    const now = Date.now() / 1000;
    const duplicates: ShrinkItem[] = [];
    const oversized: ShrinkItem[] = [];
    const watchedMovies: (ShrinkItem & { id: number; resolution: number })[] = [];
    const moviesTo1080: ShrinkItem[] = [];
    let protectedCount = 0;
    for (const m of movies) {
      if (!m.hasFile || !m.path || !m.movieFile || !onThis(m.path)) continue;
      const f = m.movieFile;
      const size = f.size ?? m.sizeOnDisk ?? 0;
      const label = `${m.title}${m.year ? ` (${m.year})` : ''}`;
      const isProtected = HEBREW.test(`${f.relativePath ?? ''} ${f.sceneName ?? ''} ${f.releaseGroup ?? ''}`) || !!f.languages?.some((l) => /hebrew/i.test(l.name ?? ''));
      if (isProtected) protectedCount++;
      // Other full versions next to the one Radarr uses.
      const dir = toHostPath(m.path, libraryRoot);
      const ref = `movie:${m.id}`;
      try {
        for (const n of fs.readdirSync(dir)) {
          if (n.startsWith('._') || !VIDEO.test(n) || n === f.relativePath) continue;
          const fst = fs.statSync(path.join(dir, n));
          if (fst.isFile() && fst.size > 300 * 1024 ** 2) duplicates.push({ ref, title: label, bytes: fst.size, saving: fst.size, detail: n });
        }
      } catch {}
      if (isProtected) continue;
      const resolution = f.quality?.quality?.resolution ?? 0;
      const p = plexFor('movie', [m.tmdbId ? `tmdb://${m.tmdbId}` : '', m.imdbId ? `imdb://${m.imdbId}` : ''].filter(Boolean));
      if (p?.viewCount && p.lastViewedAt && now - p.lastViewedAt > 60 * DAY) {
        watchedMovies.push({ ref, id: m.id, resolution, title: label, bytes: size, saving: size, detail: `watched ${new Date(p.lastViewedAt * 1000).toISOString().slice(0, 10)}` });
      } else {
        // Not counted twice: a movie suggested for archiving is not also suggested for a smaller copy,
        // and "1080p instead of 4K" only counts what a smaller 4K copy would not already save.
        const big = size > 25 * GB;
        if (big) oversized.push({ ref, title: label, bytes: size, saving: Math.max(0, size - smallerSize(resolution)), detail: f.quality?.quality?.name });
        if (resolution >= 2160) {
          const extra = big ? smallerSize(2160) - smallerSize(1080) : Math.max(0, size - smallerSize(1080));
          if (extra > 2 * GB) moviesTo1080.push({ ref, title: label, bytes: size, saving: extra, detail: f.quality?.quality?.name });
        }
      }
    }

    // How easy is it to download again? Ask the indexers for the biggest candidates only.
    this.step('availability');
    watchedMovies.sort((a, b) => b.bytes - a.bytes);
    for (const m of watchedMovies.slice(0, 25)) {
      const rel = await e.radarr.get<{ seeders?: number; quality?: { quality?: { resolution?: number } } }[]>(`/release?movieId=${m.id}`, 180_000).catch(() => null);
      if (!rel) {
        m.detail += ' · availability: search failed';
        continue;
      }
      const ok = rel.filter((r) => (r.quality?.quality?.resolution ?? 0) >= Math.min(m.resolution, 1080));
      const best = Math.max(0, ...ok.map((r) => r.seeders ?? 0));
      m.detail += ` · ${ok.length} releases, best ${best} seeders`;
    }
    if (watchedMovies.length > 25) notes.push(`availability checked for the 25 biggest of ${watchedMovies.length} watched movies`);

    // ---- TV ----
    this.step('tv');
    const series = await e.sonarr.get<Series[]>('/series', 120_000);
    const watchedSeasons: ShrinkItem[] = [];
    const tvTo1080: ShrinkItem[] = [];
    const tvShows: ShrinkItem[] = [];
    const day = (t?: number) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : '?');
    for (const s of series) {
      const size = s.statistics?.sizeOnDisk ?? 0;
      if (!size || !s.path || !onThis(s.path)) continue;
      const ref = `tv:${s.id}`;
      const p = plexFor('show', s.tvdbId ? [`tvdb://${s.tvdbId}`] : []);
      const ended = s.status === 'ended' ? ' · ended' : '';
      const watchInfo = p ? `${p.viewedLeafCount ?? 0}/${p.leafCount ?? '?'} episodes watched${p.lastViewedAt ? `, last ${day(p.lastViewedAt)}` : ''}` : 'not in Plex';
      if (HEBREW.test(s.path)) {
        protectedCount++;
        tvShows.push({ title: s.title, bytes: size, saving: 0, detail: `protected · ${watchInfo}${ended}` });
        continue;
      }
      tvShows.push({ title: s.title, bytes: size, saving: 0, detail: `${watchInfo}${ended}` });
      // Seasons already watched (all episodes) more than 2 months ago.
      const archived = new Set<number>();
      if (plex && p?.ratingKey && (p.viewedLeafCount ?? 0) > 0) {
        for (const k of await plex.children(p.ratingKey).catch(() => [])) {
          if (k.index == null || !k.leafCount || (k.viewedLeafCount ?? 0) < k.leafCount || !k.lastViewedAt || now - k.lastViewedAt < 60 * DAY) continue;
          const bytes = s.seasons?.find((x) => x.seasonNumber === k.index)?.statistics?.sizeOnDisk ?? 0;
          if (bytes <= 0) continue;
          archived.add(k.index);
          watchedSeasons.push({ ref, title: `${s.title} — ${k.index === 0 ? 'Specials' : `S${String(k.index).padStart(2, '0')}`}`, bytes, saving: bytes, detail: `all ${k.leafCount} watched, last ${day(k.lastViewedAt)}${ended}` });
        }
      }
      // 4K episodes that a 1080p copy (about 40% of the size) could replace.
      const files = await e.sonarr.get<{ seasonNumber: number; size?: number; quality?: { quality?: { resolution?: number } } }[]>(`/episodefile?seriesId=${s.id}`, 60_000).catch(() => []);
      const uhd = files.filter((f) => (f.quality?.quality?.resolution ?? 0) >= 2160 && !archived.has(f.seasonNumber));
      const uhdBytes = uhd.reduce((a, f) => a + (f.size ?? 0), 0);
      if (uhdBytes > 10 * GB) tvTo1080.push({ ref, title: s.title, bytes: uhdBytes, saving: Math.round(uhdBytes * 0.6), detail: `${uhd.length} 4K episodes` });
    }

    // ---- what could move to another library disk (nothing lost) ----
    // Each other library disk that is there, with its free space less the margin a move keeps, and less what running
    // moves and moves that wait (for a viewing, or for a title that plays) will bring there. The biggest titles first,
    // each to the disk with the most room left that takes it. A title already on its way somewhere is left out.
    const sizeOf = new Map<string, number>();
    for (const m of movies) if (m.hasFile) sizeOf.set(`movie:${m.id}`, m.movieFile?.size ?? m.sizeOnDisk ?? 0);
    for (const s of series) sizeOf.set(`tv:${s.id}`, s.statistics?.sizeOnDisk ?? 0);
    type Going = { kind: string; ids: number[]; to: string };
    const running = (this.state.get<(Going & { bytes: number; finishedAt?: number })[]>('disks.moves') ?? []).filter((m) => !m.finishedAt);
    const waiting = [
      ...(this.state.get<(Going & { job: string })[]>('viewing.after') ?? []).filter((x) => x.job === 'move'),
      ...(this.state.get<Going[]>('disks.moveWaits') ?? []),
    ];
    const keyOf = (kind: string, id: number) => `${kind === 'movie' ? 'movie' : 'tv'}:${id}`;
    const going = new Set([...running, ...waiting].flatMap((m) => m.ids.map((id) => keyOf(m.kind, id))));
    // A title that plays now is left out too: its move would wait for that viewing (6.3). What plays cannot be read:
    // nothing is left out for it (this is a suggestion, and moving it would wait anyway), and a note says so.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 15_000)));
    const playing = await Promise.race([Promise.resolve().then(() => this.playingNow()).catch(() => null), late]).finally(() => clearTimeout(timer));
    if (playing) for (const p of playing) if (p.page) going.add(keyOf(p.page.kind, p.page.id));
    if (!playing) notes.push('what plays now could not be read: a title being watched may be in the group of what could move');
    const mountFree = (r: string) => listed.filter((d) => r === d.mountPoint || r.startsWith(`${d.mountPoint}/`)).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0]?.availableBytes;
    const rooms: { slug: string; name: string; roomBytes: number; left: number; items: ShrinkItem[] }[] = [];
    for (const other of ['main', ...slugs].filter((x) => x !== slug)) {
      const r = rootOf(other);
      const free = there(r) ? mountFree(r) : undefined;
      if (free === undefined) continue; // not connected, or the Mac did not say: no room is guessed
      const coming = running.filter((m) => m.to === other).reduce((n, m) => n + m.bytes, 0) + waiting.filter((m) => m.to === other).reduce((n, m) => n + m.ids.reduce((b, id) => b + (sizeOf.get(keyOf(m.kind, id)) ?? 0), 0), 0);
      const roomBytes = free - MOVE_MARGIN - coming;
      const name = other === 'main' ? (sourceDisk(listed, r)?.name ?? path.basename(path.dirname(r!))) : (extra.find((d) => d.slug === other)?.name ?? other);
      if (roomBytes > 0) rooms.push({ slug: other, name, roomBytes, left: roomBytes, items: [] });
    }
    const movable = [
      ...movies.filter((m) => m.hasFile && onThis(m.path)).map((m) => ({ ref: `movie:${m.id}`, title: `${m.title}${m.year ? ` (${m.year})` : ''}`, bytes: m.movieFile?.size ?? m.sizeOnDisk ?? 0 })),
      ...series.filter((s) => onThis(s.path)).map((s) => ({ ref: `tv:${s.id}`, title: s.title, bytes: s.statistics?.sizeOnDisk ?? 0 })),
    ]
      .filter((x) => x.bytes > 0 && !going.has(x.ref))
      .sort((a, b) => b.bytes - a.bytes);
    const moved = new Set<string>();
    for (const x of movable) {
      const to = rooms.filter((d) => d.left >= x.bytes).sort((a, b) => b.left - a.left)[0];
      if (!to) continue;
      to.left -= x.bytes;
      to.items.push({ ref: x.ref, title: x.title, bytes: x.bytes, saving: x.bytes });
      moved.add(x.ref);
    }
    // A title that could move is not counted again in what follows (its extra versions move with it).
    const notMoved = (items: ShrinkItem[]) => items.filter((i) => !i.ref || !moved.has(i.ref));

    const cat = (key: ShrinkCategory['key'], kind: ShrinkCategory['kind'], items: ShrinkItem[]): ShrinkCategory => {
      const kept = (key === 'moveTo' ? items : notMoved(items)).map(({ ref: _ref, ...rest }) => rest);
      kept.sort((a, b) => b.saving - a.saving || b.bytes - a.bytes);
      return { key, kind, saving: kept.reduce((s, i) => s + i.saving, 0), items: kept };
    };
    return {
      at: new Date().toISOString(),
      tookSeconds: 0,
      disk: disk ? { slug, name: disk.name, mount: disk.mountPoint, sizeBytes: disk.sizeBytes, usedBytes: disk.usedBytes } : null,
      breakdown,
      // The downloads folder is on the main disk only: another disk's analysis has none of its groups.
      categories: [
        cat('leftovers', 'lossless', leftovers),
        cat('seedingCopies', 'lossless', seedingCopies),
        cat('duplicates', 'lossless', duplicates),
        ...rooms.filter((d) => d.items.length).map((d) => ({ ...cat('moveTo', 'move', d.items), to: { slug: d.slug, name: d.name, roomBytes: d.roomBytes } })),
        cat('unfinished', 'replace', unfinished),
        cat('oversized', 'replace', oversized),
        cat('moviesTo1080', 'replace', moviesTo1080),
        cat('tvTo1080', 'replace', tvTo1080),
        cat('watchedMovies', 'archive', watchedMovies.map(({ id: _id, resolution: _r, ...rest }) => rest)),
        cat('watchedSeasons', 'archive', watchedSeasons),
        // A private site's downloads that must keep seeding: a group only in a build that has a site (and its words).
        ...(sites().length ? [cat(names().shrinkSeeding, 'info', siteSeeding)] : []),
        { key: 'tvShows', kind: 'info', saving: 0, items: tvShows.map(({ ref: _ref, ...rest }) => rest).sort((a, b) => b.bytes - a.bytes) } as ShrinkCategory,
      ].filter((c) => isMain || (ownDownloads && c.key !== 'leftovers') || !downloadGroup(c.key)),
      protectedCount,
      notes,
    };
  }
}

const tb = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : `${(b / 1e9).toFixed(1)} GB`);

/** Plain-text summary for the log and the system log file. */
export function summarize(r: ShrinkAnalysis, perCategory = 5): string {
  const lines = [
    `Library size analysis (${r.at}, ${r.tookSeconds}s): ${r.disk ? `${r.disk.name} ${tb(r.disk.usedBytes)} used of ${tb(r.disk.sizeBytes)}` : 'disk unknown'}; protected (Hebrew/Israeli): ${r.protectedCount}`,
    `  biggest folders: ${r.breakdown.slice(0, 12).map((b) => `${b.path} ${tb(b.bytes)}`).join(' | ')}`,
  ];
  for (const c of r.categories) {
    lines.push(`  ${c.key}${c.to ? ` → ${c.to.name}` : ''} [${c.kind}]: ${c.items.length} items, frees ${tb(c.saving)}`);
    // What could move is counted, never listed: no more titles in the log than before.
    if (c.kind === 'move') continue;
    for (const i of c.items.slice(0, c.key === 'tvShows' ? Math.max(perCategory, 150) : perCategory)) lines.push(`    ${tb(i.bytes)} → frees ${tb(i.saving)}  ${i.title}${i.detail ? `  (${i.detail})` : ''}`);
  }
  if (r.notes.length) lines.push(`  notes: ${r.notes.join('; ')}`);
  return lines.join('\n');
}
