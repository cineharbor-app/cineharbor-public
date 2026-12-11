import fs from 'node:fs';
import { setListedDisks } from '../engines/disklist.ts';
import path from 'node:path';
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { ArrClient } from '../engines/arr.ts';
import { volumeMounted } from '../system/disks.ts';

/** A file that just landed in the library (new download or upgrade). */
export interface ImportEvent {
  kind: 'movie' | 'tv';
  /** Folder on the Mac. */
  folder: string;
  title: string;
  year: number | null;
  episode: string | null;
  quality: string | null;
  imdbId: string | null;
  tmdbId: number | null;
  tvdbId: number | null;
  poster: string | null;
  libraryId: number | null;
  /** The engine's id of the episode (shows only): the shadow line of subtitles counts it as arrived (engines/subline.ts). */
  episodeId?: number | null;
  /**
   * The imported file and the download it came from, as the Mac names them (from the engine's history: `importedPath`
   * and `droppedPath`), for the read of "linked or copied" (notify/importlinks.ts). `download` null: not in the history.
   */
  files?: { library: string; download: string | null; downloadId?: string | null };
}

interface HistoryRecord {
  id: number;
  eventType: string;
  movieId?: number;
  seriesId?: number;
  episodeId?: number;
  quality?: { quality: { name: string } };
  data?: { importedPath?: string; droppedPath?: string };
  /** The download client's id (a torrent's hash): the key to the grab in the same history. */
  downloadId?: string;
  movie?: { title: string; year: number; imdbId?: string; tmdbId?: number; images?: { coverType: string; remoteUrl?: string }[] };
  series?: { title: string; year: number; imdbId?: string; tvdbId?: number; images?: { coverType: string; remoteUrl?: string }[] };
  episode?: { seasonNumber: number; episodeNumber: number; title: string };
}

/** The extra library disks (set once at start by the server; read on every call so changes apply). */
type ExtraDisk = { slug: string; root: string; downloads?: 'off' | 'on' | 'closed' | 'draining' };
let extraDisks: () => ExtraDisk[] = () => [];
export const registerLibraryDisks = (get: () => ExtraDisk[]) => {
  extraDisks = get;
  // The engine categories of a disk count only for a disk listed now (engines/categories.ts).
  setListedDisks(() => get().map((d) => d.slug));
};

/**
 * The disk a path inside the engines or qBittorrent is on (docs 6.25): `'main'` for `/data`, a disk's slug for
 * `/disks/<slug>` of a disk in the library's list, else null (under no library mount: the container's own layer, a
 * disk no longer listed). Null means "could not find out": a caller writes, starts or deletes nothing there.
 */
export function diskOfContainerPath(p: string | null | undefined): string | null {
  if (typeof p !== 'string' || !p.startsWith('/')) return null;
  const n = path.posix.normalize(p).replace(/\/+$/, '') || '/';
  if (n === '/data' || n.startsWith('/data/')) return 'main';
  for (const d of extraDisks()) {
    const m = `/disks/${d.slug}`;
    if (n === m || n.startsWith(`${m}/`)) return d.slug;
  }
  return null;
}

/** A library disk's download state (docs 6.25): Main is always `on`; a disk not listed, or with none saved, is `off`. */
export function diskDownloads(disk: string): 'off' | 'on' | 'closed' | 'draining' {
  if (disk === 'main') return 'on';
  return extraDisks().find((d) => d.slug === disk)?.downloads ?? 'off';
}

/**
 * Whether a disk (`'main'` or a slug) is there on the Mac now: its library folder exists and its volume is mounted.
 * Each disk on its own: Main there says nothing of another disk that dropped a moment ago.
 */
export function diskThereOnMac(disk: string, libraryRoot: string | null | undefined, mounted: (p: string) => boolean = volumeMounted): boolean {
  const root = disk === 'main' ? libraryRoot : extraDisks().find((d) => d.slug === disk)?.root;
  return !!root && fs.existsSync(root) && mounted(root);
}

/** Why a torrent of this save path may not be started now (docs 6.25, the start gate), or null when it may. */
export function startHoldOf(
  savePath: string | null | undefined,
  libraryRoot: string | null | undefined,
  mounted: (p: string) => boolean = volumeMounted,
  /** The disk was seen from inside qBittorrent since it last started (stack/diskseen.ts); not given: not asked. */
  seenInside: (disk: string) => boolean = () => true,
): 'disk-away' | 'unknown-disk' | null {
  const disk = diskOfContainerPath(savePath);
  // Fails closed: a save path on no library disk, or on a disk that takes no downloads (qBittorrent does not mount it:
  // the path would be the container's own layer), is never started.
  if (!disk || diskDownloads(disk) === 'off') return 'unknown-disk';
  // There on the Mac, and seen from inside the container: a stale view would write into a folder nobody reads.
  return diskThereOnMac(disk, libraryRoot, mounted) && seenInside(disk) ? null : 'disk-away';
}

/** /data/... (main disk) or /disks/<slug>/... (another library disk) inside the engines → the real folder on the Mac. */
export const toHostPath = (p: string, libraryRoot: string) => {
  if (p.startsWith('/data/') || p === '/data') return path.join(libraryRoot, p.slice('/data'.length));
  for (const d of extraDisks()) {
    const m = `/disks/${d.slug}`;
    if (p === m || p.startsWith(`${m}/`)) return path.join(d.root, p.slice(m.length));
  }
  return p;
};

/** The imported file and its download on the Mac (see `ImportEvent.files`). */
const filesOf = (r: HistoryRecord, root: string) => ({ library: toHostPath(r.data!.importedPath!, root), download: r.data!.droppedPath ? toHostPath(r.data!.droppedPath, root) : null, downloadId: r.downloadId ?? null });

const poster = (x?: { images?: { coverType: string; remoteUrl?: string }[] }) => x?.images?.find((i) => i.coverType === 'poster')?.remoteUrl ?? null;

/**
 * Polls Sonarr/Radarr import history every minute and tells listeners about new imports.
 * Used by the Plex refresher and Telegram notifications.
 */
/**
 * Whether the disk of a title's folder (as the engines see it) is there on the Mac: true, false (away), or null when
 * it cannot be told — no library folder set, or a path that maps to no place on the Mac (a disk no longer in the list,
 * a folder outside the engines' own). "Could not find out" means "do not": nothing is written there.
 */
export function folderThereOnMac(containerFolder: string, libraryRoot: string | null | undefined, mounted: (p: string) => boolean = volumeMounted): boolean | null {
  if (!libraryRoot) return null;
  const host = toHostPath(containerFolder, libraryRoot);
  const onMac = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
  // Unchanged by the mapping: a place on the Mac already (under the library or another library disk), or unknown.
  if (host === containerFolder && !onMac(host, libraryRoot) && !extraDisks().some((d) => onMac(host, d.root))) return null;
  return mounted(host);
}

/**
 * Whether a folder (as the engines see it) is on a disk of the library's list at all, connected or not: false when it
 * maps to no place on the Mac (a disk no longer in the list, a folder outside the engines' own), null when no library
 * folder is set. Beside `folderThereOnMac`, whose "cannot be told" covers both.
 */
export function folderInLibrary(containerFolder: string, libraryRoot: string | null | undefined): boolean | null {
  if (!libraryRoot) return null;
  const host = toHostPath(containerFolder, libraryRoot);
  const onMac = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
  return host !== containerFolder || onMac(host, libraryRoot) || extraDisks().some((d) => onMac(host, d.root));
}

export class ImportWatcher {
  private listeners: ((events: ImportEvent[]) => unknown)[] = [];

  constructor(
    private stack: StackManager,
    private settings: SettingsStore,
    private state: StateStore,
  ) {}

  on(fn: (events: ImportEvent[]) => unknown) {
    this.listeners.push(fn);
  }

  private async newImports(c: ArrClient, key: string, extra: string): Promise<HistoryRecord[]> {
    // 250: more than 50 imports between two checks (CineHarbor stopped a while, a big pack) were skipped.
    const res = await c.get<{ records: HistoryRecord[] }>(`/history?pageSize=250&sortKey=date&sortDirection=descending&eventType=3${extra}`);
    const last = this.state.get<number>(key);
    const maxId = Math.max(0, ...res.records.map((r) => r.id));
    // An empty history (a new install) is a start point too (0): otherwise the very first import would
    // be taken for "the past" and get no notice and no Plex scan.
    this.state.set(key, Math.max(maxId, last ?? 0));
    if (last == null) return []; // first run: remember where we are, don't replay the past
    return res.records.filter((r) => r.eventType === 'downloadFolderImported' && r.id > last).reverse();
  }

  async tick(): Promise<ImportEvent[]> {
    const root = this.settings.get().libraryRoot;
    if (!root || (await this.stack.status()).phase !== 'ready') return [];
    const e = this.stack.engines();
    const events: ImportEvent[] = [];
    for (const r of await this.newImports(e.radarr, 'imports.lastRadarr', '&includeMovie=true').catch(() => [])) {
      if (!r.data?.importedPath) continue;
      events.push({
        kind: 'movie',
        folder: path.dirname(toHostPath(r.data.importedPath, root)),
        title: r.movie?.title ?? path.basename(r.data.importedPath),
        year: r.movie?.year ?? null,
        episode: null,
        quality: r.quality?.quality.name ?? null,
        imdbId: r.movie?.imdbId ?? null,
        tmdbId: r.movie?.tmdbId ?? null,
        tvdbId: null,
        poster: poster(r.movie),
        libraryId: r.movieId ?? null,
        files: filesOf(r, root),
      });
    }
    for (const r of await this.newImports(e.sonarr, 'imports.lastSonarr', '&includeSeries=true&includeEpisode=true').catch(() => [])) {
      if (!r.data?.importedPath) continue;
      events.push({
        kind: 'tv',
        folder: path.dirname(toHostPath(r.data.importedPath, root)),
        title: r.series?.title ?? path.basename(r.data.importedPath),
        year: r.series?.year ?? null,
        episode: r.episode ? `S${String(r.episode.seasonNumber).padStart(2, '0')}E${String(r.episode.episodeNumber).padStart(2, '0')} · ${r.episode.title}` : null,
        quality: r.quality?.quality.name ?? null,
        imdbId: r.series?.imdbId ?? null,
        tmdbId: null,
        tvdbId: r.series?.tvdbId ?? null,
        poster: poster(r.series),
        libraryId: r.seriesId ?? null,
        episodeId: r.episodeId ?? null,
        files: filesOf(r, root),
      });
    }
    if (events.length) for (const l of this.listeners) await Promise.resolve(l(events)).catch(() => {});
    return events;
  }

  start(intervalMs = 60_000) {
    const id = setInterval(() => void this.tick().catch(() => {}), intervalMs);
    return () => clearInterval(id);
  }
}
