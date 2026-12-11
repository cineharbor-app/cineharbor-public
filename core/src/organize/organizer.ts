import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Db } from '../db.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import type { ArrClient } from '../engines/arr.ts';
import { PROFILE_NAME } from '../engines/provision.ts';
import { waitFor } from '../engines/http.ts';
import { imdbRating } from '../discovery/imdb.ts';
import { toHostPath } from '../notify/imports.ts';
import { LIBRARY } from '../stack/layout.ts';
import { libraryCopiesIn, makeDirOnDisk, volumeMounted } from '../system/disks.ts';
import { copyTargetMount, type MigrateState } from '../system/migrate.ts';
import { ViewingHeld } from '../system/viewingjobs.ts';
import { fixLibraryExtras } from './libraryfix.ts';
import { isTrialName } from '../engines/rtltrial.ts';
import { isExtra, movieCandidates, titleMatch, tvFromPath, expandShowAlias, stripShowPrefixes } from './naming.ts';
import { identityName, looksLikeEpisode, qualityRank, realPath, scanFolders, SUBTITLE_EXT, VIDEO_EXT } from './scanner.ts';
import { freeName as freeNameIn } from './freename.ts';

export type ItemKind = 'movie' | 'tv' | 'junk' | 'unknown';
export type Action = 'import' | 'delete' | 'keep';
export type Reason =
  | 'meets_rules'
  | 'below_rules'
  | 'excluded_genre'
  | 'duplicate_lower_quality'
  | 'already_in_library'
  | 'junk_file'
  | 'sample'
  | 'extra'
  | 'unidentified';

export interface OrganizeItem {
  id: number;
  kind: ItemKind;
  path: string;
  size: number;
  subtitles: string[];
  title: string | null;
  year: number | null;
  episode: string | null;
  quality: string | null;
  tmdbId: number | null;
  tvdbId: number | null;
  imdbId: string | null;
  poster: string | null;
  imdbRating: number | null;
  imdbVotes: number | null;
  action: Action;
  reason: Reason;
  selected: boolean;
  status: 'pending' | 'done' | 'error';
  error: string | null;
}

export interface OrganizeStatus {
  phase: 'idle' | 'scanning' | 'identifying' | 'ready' | 'applying' | 'done' | 'error';
  progress: { done: number; total: number };
  message: string;
  error: string | null;
  roots: string[];
  /** Which review this is: changes whenever the rows are replaced (a new scan, "start over"). */
  gen: number;
}

type Row = Record<string, unknown>;
/** Engine ids that received files, and the folders files left, in an Apply not finished yet. */
type Touched = { movies: number[]; series: number[]; dirs: string[] };
const fromRow = (r: Row): OrganizeItem => ({
  id: r.id as number,
  kind: r.kind as ItemKind,
  path: r.path as string,
  size: r.size as number,
  subtitles: JSON.parse(r.subtitles as string),
  title: r.title as string | null,
  year: r.year as number | null,
  episode: r.episode as string | null,
  quality: r.quality as string | null,
  tmdbId: r.tmdb_id as number | null,
  tvdbId: r.tvdb_id as number | null,
  imdbId: r.imdb_id as string | null,
  poster: r.poster as string | null,
  imdbRating: r.imdb_rating as number | null,
  imdbVotes: r.imdb_votes as number | null,
  action: r.action as Action,
  reason: r.reason as Reason,
  selected: !!r.selected,
  status: r.status as OrganizeItem['status'],
  error: r.error as string | null,
});

interface Lookup {
  id?: number;
  title: string;
  year: number;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  genres?: string[];
  images?: { coverType: string; remoteUrl?: string }[];
  remotePoster?: string;
  path?: string;
  hasFile?: boolean;
  movieFile?: LibraryFile;
  [k: string]: unknown;
}

/** The library's file of a film, as its record carries it (Radarr 6.4.4). */
type LibraryFile = { path?: string; quality?: { quality: { name: string } } };

type Episode = { seasonNumber: number; episodeNumber: number; hasFile?: boolean; episodeFileId?: number };
/** The library's answers read by an Apply (a film by its TMDB id, the shows, a show's episodes and files), by their path. */
type Reads = Map<string, Promise<unknown>>;

const posterOf = (l: Lookup) => l.images?.find((i) => i.coverType === 'poster')?.remoteUrl ?? l.remotePoster ?? null;

/** Genre names (as Sonarr/Radarr report them) for the TMDB genre ids in the rules. */
const GENRE_IDS: Record<string, number> = {
  Horror: 27, Documentary: 99, Reality: 10764, Talk: 10767, 'Talk Show': 10767, News: 10763, Soap: 10766, Kids: 10762, Children: 10762,
  Animation: 16, Comedy: 35, Crime: 80, Drama: 18, Family: 10751, Fantasy: 14, History: 36, Music: 10402, Mystery: 9648,
  Romance: 10749, 'Science Fiction': 878, Thriller: 53, War: 10752, Western: 37, Action: 28, Adventure: 12,
};

/** A lookup that ran fine but found nothing (as opposed to a network/engine failure). */
class NotFound extends Error {}

/** Retries engine calls on rate limits / server hiccups (identifying hundreds of files at once). */
async function retry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const status = (err as { status?: number }).status;
      if (status && status < 500 && status !== 429) throw err;
      await new Promise((r) => setTimeout(r, 1500 * 2 ** i));
    }
  }
  throw last;
}

async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

/**
 * Organizes media that lives elsewhere on the disk: identifies every video, suggests importing the
 * ones that meet the rules into CineHarbor (moved instantly — same disk — and renamed by the engines),
 * and suggests cleaning up duplicates, low-rated titles, samples and junk files. Nothing happens
 * without the user's confirmation; deleted files go to the macOS Trash.
 */
export class Organizer {
  private phase: OrganizeStatus['phase'] = 'idle';
  private progress = { done: 0, total: 0 };
  private message = '';
  private error: string | null = null;
  private roots: string[] = [];
  private running: Promise<void> | null = null;
  /**
   * Whether viewing mode holds heavy jobs now (set by server.ts). Off until then, so nothing changes for
   * whoever does not set it.
   */
  viewingHold: () => boolean = () => false;
  /**
   * Told of every folder (as the engines see it) whose subtitle files the file-name fix just went over: the tidy of
   * Hebrew files' direction marks looks at them then (routes/submarks.ts), and not only at its next daily pass.
   */
  afterNames: (kind: 'movie' | 'tv', containerFolder: string) => void = () => {};
  /** A listener that throws changes nothing of the Apply. */
  private named(kind: 'movie' | 'tv', containerFolder: string) {
    try {
      this.afterNames(kind, containerFolder);
    } catch {
      // Only a hand-over: the daily pass reaches the folder anyway.
    }
  }
  /** Where Organize says what it decided without a row to show it on (set by server.ts). */
  log: (m: string) => void = () => {};
  /** How long the library's own record of a film may take before the file is left "not identified". */
  private recordReadMs = 30_000;
  /** Whether the disk of a library file is connected (the Mac's side; tests replace it). */
  private mounted = volumeMounted;

  constructor(
    private db: Db,
    private settings: SettingsStore,
    private stack: StackManager,
  ) {
    // After a restart (e.g. an update) pick up the review where it was: the items are in the database.
    const saved = this.db.prepare(`SELECT value FROM state WHERE key = 'organize.roots'`).get() as { value: string } | undefined;
    if (saved) this.roots = JSON.parse(saved.value) as string[];
    // Identifying cut off by a restart (an update does not wait for it): rows it reached carry interim
    // reasons until decided. Deciding needs no engine; what it did not reach stays "not identified".
    if (this.items().some((i) => i.status === 'pending' && /^(genres|already_in_library):/.test(i.reason ?? ''))) this.decide();
    this.untickOldCopies();
    if (this.pendingCount() > 0) this.phase = 'ready';
  }

  /**
   * A review left open by a version before 0.9.233 can hold a copy of a film already in CineHarbor that the
   * version ticked for the Trash itself. CineHarbor never ticks one now (`decide`), so such ticks go, once: the
   * key marks it done before any tick of the owner's can come, and a tick he makes afterwards stays. (Episodes
   * were never ticked: such a tick is the owner's.) When a tick went, the review's number moves: a page left
   * open on it then loads it again, instead of showing the old tick until its Apply is refused as "changed".
   */
  private untickOldCopies() {
    if (this.db.prepare(`SELECT 1 FROM state WHERE key = 'organize.oldTicksCleared'`).get()) return;
    const { changes } = this.db
      .prepare(`UPDATE organize_items SET selected = 0 WHERE status = 'pending' AND kind = 'movie' AND reason = 'already_in_library' AND selected = 1`)
      .run();
    if (Number(changes) > 0) this.setGen(this.gen() + 1);
    this.db.prepare(`INSERT INTO state (key, value) VALUES ('organize.oldTicksCleared', ?)`).run(JSON.stringify(new Date().toISOString()));
  }

  private pendingCount(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM organize_items WHERE status = 'pending'`).get() as { n: number }).n;
  }

  status(): OrganizeStatus {
    return { phase: this.phase, progress: this.progress, message: this.message, error: this.error, roots: this.roots, gen: this.gen() };
  }

  /**
   * Row ids are reused by SQLite once a review is replaced, so a page still showing an earlier review would
   * tick (and apply) files of the new one by those ids. Each review has a number, stored, and a page sends
   * the one it was shown; a different one is refused as "changed". (No number: a page from before this.)
   */
  private gen(): number {
    const r = this.db.prepare(`SELECT value FROM state WHERE key = 'organize.gen'`).get() as { value: string } | undefined;
    return r ? Number(JSON.parse(r.value)) : 0;
  }

  private setGen(gen: number) {
    this.db.prepare(`INSERT INTO state (key, value) VALUES ('organize.gen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(gen));
  }

  private newReview() {
    this.setGen(this.gen() + 1);
    this.db.exec(`DELETE FROM organize_items WHERE status != 'done'`);
  }

  private sameReview(gen: number | undefined) {
    if (gen !== undefined && gen !== this.gen()) throw new Error('changed');
  }

  items(): OrganizeItem[] {
    return (this.db.prepare('SELECT * FROM organize_items ORDER BY kind, title, episode, path').all() as Row[]).map(fromRow);
  }

  /** Whether Organize has files waiting on the disk mounted at `mount` (an open review of a folder there). A disk is not erased under them. */
  onDisk(mount: string): boolean {
    return this.items().some((i) => i.status === 'pending' && (i.path === mount || i.path.startsWith(`${mount}/`)));
  }

  /**
   * Forgets the folders remembered on a disk that was erased (they are gone with it). Organize alone changes what
   * Organize remembers: the erase only says which disk. Never while a job runs: its folders are then in use.
   */
  forget(mount: string): void {
    if (this.running) return;
    const left = this.roots.filter((r) => r !== mount && !r.startsWith(`${mount}/`));
    if (left.length === this.roots.length) return;
    this.roots = left;
    this.db.prepare(`INSERT INTO state (key, value) VALUES ('organize.roots', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(left));
  }

  /** Forget the current review (keeps nothing on disk changed) so a new folder can be chosen. */
  reset() {
    if (this.running) throw new Error('busy');
    this.newReview();
    this.phase = 'idle';
    this.progress = { done: 0, total: 0 };
    this.error = null;
  }

  /**
   * Every folder that holds the library: the main one, the extra library disks, and the disk a library copy
   * is writing to. Organize never looks inside them: a library movie found there would be "already in the
   * library" (itself) and ticked for the Trash.
   */
  private libraryRoots(): string[] {
    return [...this.ownLibraryRoots(), ...this.libraryCopies()];
  }

  /** Where the disks are mounted (replaced in tests). */
  private volumes = '/Volumes';

  /**
   * Copies of a library on other disks: a volume's CineHarbor folder that holds the downloads folder and
   * Movies, and is none of the library's own folders — such as the old disk of a library move, whatever its
   * name. Organize leaves them alone as it leaves the library: an Apply would import from the copy (taking
   * files off it) or send its films to the Trash.
   */
  private libraryCopies(): string[] {
    return libraryCopiesIn(this.volumes, this.ownLibraryRoots());
  }

  /** A path that is a copy of a library or inside one. */
  private inLibraryCopy(p: string): boolean {
    const copies = this.libraryCopies();
    return [path.resolve(p), realPath(p)].some((x) => copies.some((c) => x === c || x.startsWith(`${c}/`)));
  }

  private ownLibraryRoots(): string[] {
    const s = this.settings.get();
    const move = this.db.prepare(`SELECT value FROM state WHERE key = 'migrate'`).get() as { value: string } | undefined;
    const copyTarget = move ? copyTargetMount(JSON.parse(move.value) as MigrateState) : null;
    // Each as written and as its real path: a library folder set through a link is the same folder.
    const roots = [s.libraryRoot, ...(s.libraryDisks ?? []).map((d) => d.root), copyTarget].filter((x): x is string => !!x).map((x) => path.resolve(x));
    return [...new Set(roots.flatMap((r) => [r, realPath(r)]))];
  }

  select(ids: number[], selected: boolean, gen?: number) {
    this.sameReview(gen);
    const st = this.db.prepare(`UPDATE organize_items SET selected = ? WHERE id = ? AND status = 'pending'`);
    for (const id of ids) st.run(selected ? 1 : 0, id);
  }

  /**
   * Folder browser for choosing what to organize. Starts at /Volumes (all disks); hidden and
   * system folders are left out. `sameDisk` tells the UI whether moves will be instant.
   */
  browse(dir?: string): { path: string; parent: string | null; sameDisk: boolean; folders: { path: string; name: string }[] } {
    const start = fs.existsSync('/Volumes') ? '/Volumes' : '/';
    const d = dir && fs.existsSync(dir) ? path.resolve(dir) : start;
    const root = this.settings.get().libraryRoot;
    const library = this.libraryRoots();
    let folders: { path: string; name: string }[] = [];
    try {
      folders = fs
        .readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !['$RECYCLE.BIN', 'System Volume Information', 'Recovery'].includes(e.name))
        .map((e) => ({ path: path.join(d, e.name), name: e.name }))
        .filter((f) => !library.includes(path.resolve(f.path)))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      folders = [];
    }
    return { path: d, parent: d === start || d === '/' ? null : path.dirname(d), sameDisk: !!root && sameDevice(d, root), folders };
  }

  /** Top-level folders of the library disk, as starting points for a scan. */
  suggestRoots(): { path: string; name: string }[] {
    const root = this.settings.get().libraryRoot;
    if (!root) return [];
    const disk = path.dirname(root);
    try {
      return fs
        .readdirSync(disk, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.') && path.join(disk, d.name) !== root && !['$RECYCLE.BIN', 'System Volume Information'].includes(d.name))
        .map((d) => ({ path: path.join(disk, d.name), name: d.name }));
    } catch {
      return [];
    }
  }

  /** `keepReview`: a failed Apply or re-identify leaves the reviewed rows to look at (a scan would wipe them). */
  private run(fn: () => Promise<void>, keepReview = false) {
    if (this.running) throw new Error('busy');
    this.error = null;
    this.running = fn()
      .catch((err) => {
        this.phase = keepReview && this.pendingCount() > 0 ? 'ready' : 'error';
        this.error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        this.running = null;
      });
  }

  async wait() {
    await this.running;
  }

  /** Why no scan may begin now (set by the server: a disk is being erased); null: it may. */
  scanRefused: () => string | null = () => null;

  scan(roots: string[]) {
    // Refused before anything changes (the open review, the remembered folders).
    const refused = this.scanRefused();
    if (refused) throw new Error(refused);
    const library = this.ownLibraryRoots();
    if (roots.some((r) => [path.resolve(r), realPath(r)].some((x) => library.some((l) => x === l || x.startsWith(`${l}/`))))) throw new Error('library_folder');
    if (roots.some((r) => this.inLibraryCopy(r))) throw new Error('library_copy');
    // A folder on a disk that is away would scan as empty and wipe the open review for nothing.
    if (roots.some((r) => !volumeMounted(r) || !isDir(r))) throw new Error('folder_not_found');
    this.run(() => this.doScan(roots));
  }

  /**
   * `ids`: the ticked rows the page counted in its question. Ticks are stored here, so another device (or a
   * tick whose answer was lost) can have changed them since: then the owner is asked again, never surprised.
   */
  apply(gen?: number, ids?: number[], opts: { anyway?: boolean } = {}) {
    this.sameReview(gen);
    if (ids) {
      const ticked = this.items().filter((i) => i.selected && i.status === 'pending').map((i) => i.id);
      if (ticked.length !== new Set(ids).size || ticked.some((id) => !ids.includes(id))) throw new Error('changed');
    }
    // Every other refusal first: a stale page or a busy Organize is told now, not after the film.
    if (this.running) throw new Error('busy');
    // Someone is watching: the Apply moves files on the library disk. The route writes it down instead;
    // "anyway" (the owner's "start now anyway", or the list's own start after the viewing) skips only this.
    if (!opts.anyway && this.viewingHold()) throw new ViewingHeld();
    this.run(() => this.doApply(), true);
  }

  /** Plain-text list of what could not be identified and why — for the user to look at or send for analysis. */
  report(): string {
    const all = this.items();
    const videos = all.filter((i) => i.kind === 'movie' || i.kind === 'tv');
    const left = videos.filter((i) => i.status === 'pending' && i.reason === 'unidentified');
    const extras = all.filter((i) => i.status === 'pending' && i.reason === 'extra');
    const rel = (p: string) => {
      const r = this.roots.find((x) => p.startsWith(`${x}/`));
      return r ? p.slice(r.length + 1) : p;
    };
    const category = (e: string | null) =>
      !e ? 'not tried yet'
      : /could not read/.test(e) ? 'name not readable'
      : /nothing found|no show found/.test(e) ? 'no match in TMDB/TVDB'
      : /fetch failed|ECONN|timeout|abort|5\d\d/i.test(e) ? 'engine / network error'
      : 'other';
    const tally = <T,>(list: T[], key: (t: T) => string) => {
      const m = new Map<string, number>();
      for (const x of list) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
      return [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${v}\t${k}`);
    };
    const mb = (n: number) => Math.round(n / 1024 ** 2);
    const lines = [
      `CineHarbor organize report — ${new Date().toISOString()}`,
      `Phase: ${this.phase}${this.error ? ` (error: ${this.error})` : ''} · progress ${this.progress.done}/${this.progress.total}`,
      `Folders: ${this.roots.join(', ') || '(unknown)'}`,
      `Items: ${all.length} (${videos.length} videos) · pending ${all.filter((i) => i.status === 'pending').length} · done ${all.filter((i) => i.status === 'done').length} · errors ${all.filter((i) => i.status === 'error').length}`,
      '',
      'Pending by action / reason:',
      ...tally(all.filter((i) => i.status === 'pending'), (i) => `${i.action} / ${i.reason.split(':')[0]}${i.selected ? ' (selected)' : ''}`),
      '',
      `Not identified: ${left.length}`,
      ...tally(left, (i) => category(i.error)),
      '',
      'Not identified — files (path · MB · what was tried):',
      ...left.sort((a, b) => a.path.localeCompare(b.path)).map((i) => `${rel(i.path)}\t${mb(i.size)}\t${(i.error ?? '').replace(/^Error: /, '')}`),
      '',
      `Bonus material left in place: ${extras.length}`,
      ...extras.sort((a, b) => a.path.localeCompare(b.path)).map((i) => `${rel(i.path)}\t${mb(i.size)}`),
      '',
      'Decisions (pending):',
      ...all
        .filter((i) => i.status === 'pending' && i.reason !== 'unidentified' && i.reason !== 'extra')
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((i) => `${i.action}${i.selected ? '*' : ''}\t${i.reason.split(':')[0]}\t${i.title ?? ''}${i.year ? ` (${i.year})` : ''}${i.episode ? ` ${i.episode}` : ''}\t${i.imdbRating ?? ''}\t${rel(i.path)}`),
      '',
      'Errors while applying:',
      ...all.filter((i) => i.status === 'error').map((i) => `${rel(i.path)}\t${i.error ?? ''}`),
    ];
    return lines.join('\n') + '\n';
  }

  // ---------- scan + identify ----------

  private async doScan(roots: string[]) {
    const settings = this.settings.get();
    const libraryRoot = settings.libraryRoot;
    if (!libraryRoot) throw new Error('library_not_set');
    this.roots = roots;
    this.db
      .prepare(`INSERT INTO state (key, value) VALUES ('organize.roots', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify(roots));
    this.phase = 'scanning';
    this.message = '';
    this.progress = { done: 0, total: 0 };
    const res = scanFolders(roots, this.libraryRoots());
    this.newReview();
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO organize_items (kind, path, size, subtitles, action, reason, selected) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    // Junk is ticked for the Trash once, here: a later "Try identifying again" leaves the owner's tick alone.
    for (const j of res.junk) insert.run('junk', j.path, j.size, '[]', 'delete', j.reason, 1);
    for (const v of res.videos) insert.run(looksLikeEpisode(v.path) ? 'tv' : 'movie', v.path, v.size, JSON.stringify(v.subtitles), 'keep', 'unidentified', 0);

    this.phase = 'identifying';
    await this.identifyAll(this.items().filter((i) => (i.kind === 'movie' || i.kind === 'tv') && i.status === 'pending'));
    this.phase = 'ready';
  }

  /** Tries again for everything that was not identified (e.g. after a network problem). */
  reidentify() {
    this.run(async () => {
      await this.identifyAll(this.items().filter((i) => i.status === 'pending' && i.reason === 'unidentified' && (i.kind === 'movie' || i.kind === 'tv')));
      this.phase = 'ready';
    }, true);
  }

  private async identifyAll(toIdentify: OrganizeItem[]) {
    this.phase = 'identifying';
    this.progress = { done: 0, total: toIdentify.length };
    const e = this.stack.engines();
    // The engines may be (re)starting, e.g. right after an update: wait for them first.
    this.message = 'Waiting for the engines…';
    await Promise.all([waitFor(() => e.radarr.status(), { timeoutMs: 300_000 }), waitFor(() => e.sonarr.status(), { timeoutMs: 300_000 })]);
    this.message = '';
    const cache = new Map<string, Lookup[]>();
    await mapLimit(toIdentify, 2, async (item) => {
      try {
        await this.identify(item, e.radarr, e.sonarr, cache);
      } catch (err) {
        this.db.prepare('UPDATE organize_items SET error = ? WHERE id = ?').run(String(err), item.id);
      }
      this.progress.done++;
    });
    this.decide();
  }

  private async identify(item: OrganizeItem, radarr: ArrClient, sonarr: ArrClient, cache: Map<string, Lookup[]>) {
    // Bonus material (featurettes, promos, deleted scenes) is never imported as a movie or an episode.
    if (isExtra(item.path, this.roots.find((r) => item.path.startsWith(`${r}/`)), item.size)) {
      this.db.prepare(`UPDATE organize_items SET reason = 'extra', action = 'keep', selected = 0, error = NULL WHERE id = ?`).run(item.id);
      return;
    }
    // A file that doesn't look like an episode may still be one (e.g. "Show/Season 1/03 - Title.mkv" is caught by the
    // path, but "Show/03.mkv" is not): try it as a movie first, then as an episode.
    const order: ('movie' | 'tv')[] = item.kind === 'tv' ? ['tv'] : ['movie', 'tv'];
    const errors: string[] = [];
    for (const kind of order) {
      try {
        if (kind === 'movie' ? await this.identifyMovie(item, radarr, cache) : await this.identifyTv(item, sonarr, cache)) return;
      } catch (err) {
        if ((err as { status?: number }).status === undefined && !(err instanceof NotFound)) throw err; // network / engine down: report as is
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    throw new Error(errors.join(' · ') || 'not recognised');
  }

  /** Lookup results that really are this title (not just the search engine's best guess). */
  private static matching(list: Lookup[], name: string): Lookup[] {
    const names = (l: Lookup) => [l.title, l.originalTitle as string | undefined, ...((l.alternateTitles as { title: string }[] | undefined) ?? []).map((a) => a.title)].filter((x): x is string => !!x);
    return list.filter((l) => Math.max(...names(l).map((n) => titleMatch(name, n))) >= 0.75);
  }

  private async lookupMovie(radarr: ArrClient, cache: Map<string, Lookup[]>, title: string, year: number | null): Promise<Lookup | null> {
    const key = `m:${title.toLowerCase()}:${year ?? ''}`;
    if (!cache.has(key)) cache.set(key, await retry(() => radarr.get<Lookup[]>(`/movie/lookup?term=${encodeURIComponent(`${title} ${year ?? ''}`.trim())}`)));
    const list = Organizer.matching(cache.get(key)!, title);
    // With a year, only accept a close match, the exact year first (a film one year off may be a remake of the same
    // name, listed first by the engine); without one, the best-ranked matching title.
    return year ? (list.find((l) => l.year === year) ?? list.find((l) => Math.abs(l.year - year) <= 1) ?? null) : (list[0] ?? null);
  }

  private async lookupShow(sonarr: ArrClient, cache: Map<string, Lookup[]>, show: string): Promise<Lookup | null> {
    const key = `t:${show.toLowerCase()}`;
    if (!cache.has(key)) cache.set(key, await retry(() => sonarr.get<Lookup[]>(`/series/lookup?term=${encodeURIComponent(show)}`)));
    return Organizer.matching(cache.get(key)!, show)[0] ?? null;
  }

  private async identifyMovie(item: OrganizeItem, radarr: ArrClient, cache: Map<string, Lookup[]>): Promise<boolean> {
    const name = identityName(item.path);
    const p = await retry(() => radarr.get<{ parsedMovieInfo?: { movieTitles?: string[]; year?: number; quality?: { quality: { name: string } } } }>(`/parse?title=${encodeURIComponent(name)}`));
    const info = p.parsedMovieInfo;
    const candidates: { title: string; year: number | null }[] = [];
    if (info?.movieTitles?.[0]) candidates.push({ title: info.movieTitles[0], year: info.year || null });
    for (const c of movieCandidates(item.path)) candidates.push(c);
    // Also try each title without its year (the year in a file name is sometimes wrong).
    for (const c of [...candidates]) if (c.year) candidates.push({ title: c.title, year: null });
    if (!candidates.length) throw new NotFound(`movie: could not read a title from "${name}"`);
    const tried = new Set<string>();
    for (const c of candidates) {
      const k = `${c.title.toLowerCase()}|${c.year ?? ''}`;
      if (tried.has(k)) continue;
      tried.add(k);
      const m = await this.lookupMovie(radarr, cache, c.title, c.year);
      if (!m) continue;
      // The search answers a library film with its id but not with its file: only the library's own record says.
      const record = m.id ? await this.libraryRecord(radarr, cache, m.id, m.tmdbId) : 'gone';
      let inLibrary: string | null = null;
      if (record !== 'gone' && record.hasFile) {
        const seen = this.libraryFileSeen(record.movieFile?.path);
        if (seen === 'missing') {
          // Its disk is there and the file is not: the library does not really have it (as before this check).
          if (!cache.has('log:missing')) {
            cache.set('log:missing', []); // once per run
            this.log(`Organize: the library's record of a film names a file that is not on its disk (the disk is connected); its copy is suggested as a new title`);
          }
        } else {
          // Seen on its disk, or its disk is away: the library has the film. The copy is never ticked for the
          // Trash (a name cannot say it is the same film in the same version): the owner ticks what he looked at.
          inLibrary = record.movieFile?.quality?.quality.name ?? 'yes';
        }
      }
      this.save(item.id, { kind: 'movie', title: m.title, year: m.year, quality: info?.quality?.quality.name ?? null, tmdbId: m.tmdbId ?? null, imdbId: m.imdbId ?? null, poster: posterOf(m), genres: m.genres ?? [], inLibrary });
      return true;
    }
    throw new NotFound(`movie: nothing found for ${[...tried].map((t) => `"${t.replace('|', ' ').trim()}"`).slice(0, 3).join(', ')}`);
  }

  /** Whether `file` is, by its real path, the library's own file at the engine path `p` (never trashed as a copy). */
  private isLibraryFile(file: string, p: string | undefined): boolean {
    const root = this.settings.get().libraryRoot;
    return !!p && !!root && realPath(file) === realPath(toHostPath(p, root));
  }

  /**
   * Whether the library's file of a film or an episode (its engine path `p`) is on its disk now: 'here';
   * 'missing' (its disk is connected, the file is not there); 'away' (its disk is not connected, or its path
   * cannot be brought to the Mac's).
   */
  private libraryFileSeen(p: string | undefined): 'here' | 'missing' | 'away' {
    const root = this.settings.get().libraryRoot;
    if (!p || !root) return 'away';
    const host = toHostPath(p, root);
    if (host === p || !this.mounted(host)) return 'away';
    if (fs.existsSync(host)) return 'here';
    // Asked again: a disk that dropped off right then is away, not a library without the film.
    return this.mounted(host) ? 'missing' : 'away';
  }

  /**
   * The library's own record of a film (`/movie/<id>`), read once per film and run, or 'gone' when the engine
   * says it is no longer there (404). A read that failed, came late or answered another film tells nothing:
   * it throws an error without a status, so the file stays "not identified" (and is not tried as an episode)
   * until "Try identifying again"; taken for "no file" its copy would be imported next to the library's.
   */
  private libraryRecord(radarr: ArrClient, cache: Map<string, Lookup[]>, id: number, tmdbId?: number): Promise<Lookup | 'gone'> {
    const key = `r:${id}`;
    if (!cache.has(key)) {
      // The promise is kept, so two copies of one film identified at the same moment share one read.
      const read = this.readRecord(radarr, id, tmdbId);
      read.catch(() => {});
      cache.set(key, [read] as unknown as Lookup[]);
    }
    return (cache.get(key) as unknown as [Promise<Lookup | 'gone'>])[0];
  }

  private async readRecord(radarr: ArrClient, id: number, tmdbId?: number): Promise<Lookup | 'gone'> {
    let timer: NodeJS.Timeout | undefined;
    const read = retry(() => radarr.get<Lookup>(`/movie/${id}`, this.recordReadMs));
    read.catch(() => {});
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timeout: the library did not answer for movie ${id} within ${this.recordReadMs / 1000} s`)), this.recordReadMs)));
    try {
      const r = await Promise.race([read, late]);
      if (!r || r.id !== id || (tmdbId && r.tmdbId && r.tmdbId !== tmdbId)) throw new Error(`movie: the library answered another film for id ${id}`);
      return r;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return 'gone';
      throw new Error(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private async identifyTv(item: OrganizeItem, sonarr: ArrClient, cache: Map<string, Lookup[]>): Promise<boolean> {
    const name = identityName(item.path);
    const p = await retry(() => sonarr.get<{ parsedEpisodeInfo?: { seriesTitle?: string; seasonNumber?: number; episodeNumbers?: number[]; quality?: { quality: { name: string } } } }>(`/parse?title=${encodeURIComponent(name)}`));
    const info = p.parsedEpisodeInfo;
    const fromPath = tvFromPath(item.path);
    const parsed = info?.seriesTitle ? expandShowAlias(stripShowPrefixes(info.seriesTitle)) : null;
    const shows = [parsed, fromPath?.show, info?.seriesTitle].filter((s): s is string => !!s);
    if (!shows.length) throw new NotFound(`tv: could not read a show/episode from "${name}"`);
    const season = info?.seasonNumber ?? fromPath?.season;
    const episode = info?.episodeNumbers?.[0] ?? fromPath?.episode;
    for (const show of new Set(shows)) {
      const s = await this.lookupShow(sonarr, cache, show);
      if (!s) continue;
      const ep = season != null && episode != null ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}` : null;
      const inLibrary = s.id && season != null && episode != null ? await this.episodeInLibrary(sonarr, cache, s.id, season, episode) : null;
      this.save(item.id, { kind: 'tv', title: s.title, year: s.year, episode: ep, quality: info?.quality?.quality.name ?? null, tvdbId: s.tvdbId ?? null, imdbId: s.imdbId ?? null, poster: posterOf(s), genres: s.genres ?? [], inLibrary });
      return true;
    }
    throw new NotFound(`tv: no show found for ${[...new Set(shows)].map((x) => `"${x}"`).join(', ')}`);
  }

  /**
   * The quality of the library's own file for this episode, when the show is in Sonarr and has one (read
   * once per show and run). Without it a copy of an episode the library has was ticked for import, and
   * Apply put a second copy next to it.
   */
  private async episodeInLibrary(sonarr: ArrClient, cache: Map<string, Lookup[]>, seriesId: number, season: number, episode: number): Promise<string | null> {
    const key = `e:${seriesId}`;
    if (!cache.has(key)) {
      const [episodes, files] = await Promise.all([
        retry(() => sonarr.get<{ seasonNumber: number; episodeNumber: number; hasFile?: boolean; episodeFileId?: number }[]>(`/episode?seriesId=${seriesId}`)),
        retry(() => sonarr.get<{ id: number; quality?: { quality: { name: string } } }[]>(`/episodefile?seriesId=${seriesId}`)),
      ]);
      cache.set(key, [{ episodes, files } as unknown as Lookup]);
    }
    const { episodes, files } = cache.get(key)![0] as unknown as {
      episodes: { seasonNumber: number; episodeNumber: number; hasFile?: boolean; episodeFileId?: number }[];
      files: { id: number; quality?: { quality: { name: string } } }[];
    };
    const e = episodes.find((x) => x.seasonNumber === season && x.episodeNumber === episode && x.hasFile);
    if (!e) return null;
    return files.find((f) => f.id === e.episodeFileId)?.quality?.quality.name ?? 'yes';
  }

  private save(id: number, d: { kind: 'movie' | 'tv'; title: string; year: number; episode?: string | null; quality: string | null; tmdbId?: number | null; tvdbId?: number | null; imdbId: string | null; poster: string | null; genres: string[]; inLibrary: string | null }) {
    const r = imdbRating(this.db, d.imdbId);
    this.db
      .prepare(`UPDATE organize_items SET kind = ?, title = ?, year = ?, episode = ?, quality = ?, tmdb_id = ?, tvdb_id = ?, imdb_id = ?, poster = ?, imdb_rating = ?, imdb_votes = ?, reason = ?, error = NULL WHERE id = ?`)
      .run(d.kind, d.title, d.year, d.episode ?? null, d.quality, d.tmdbId ?? null, d.tvdbId ?? null, d.imdbId, d.poster, r?.rating ?? null, r?.votes ?? null, d.inLibrary ? `already_in_library:${d.inLibrary}` : `genres:${JSON.stringify(d.genres)}`, id);
  }

  /** Applies the rules: what to import, what to suggest deleting (pre-selected), what to leave. */
  private decide() {
    const { rules } = this.settings.get();
    const items = this.items().filter((i) => i.status === 'pending');
    const set = this.db.prepare('UPDATE organize_items SET action = ?, reason = ?, selected = ? WHERE id = ?');

    // Best copy per title/episode; the others are duplicates.
    const best = new Map<string, OrganizeItem>();
    const keyOf = (i: OrganizeItem) => (i.kind === 'movie' ? `m:${i.tmdbId}` : `t:${i.tvdbId}:${i.episode}`);
    for (const i of items) {
      if ((i.kind !== 'movie' && i.kind !== 'tv') || !i.title || (i.kind === 'tv' && !i.episode)) continue;
      const b = best.get(keyOf(i));
      if (!b || qualityRank(i.quality) > qualityRank(b.quality) || (qualityRank(i.quality) === qualityRank(b.quality) && i.size > b.size)) best.set(keyOf(i), i);
    }

    for (const i of items) {
      if (i.kind === 'junk') continue; // ticked by the scan; the owner's choice since then stays
      const fresh = i.reason === 'unidentified' || i.reason.startsWith('genres:') || i.reason.startsWith('already_in_library:');
      if (!fresh) {
        // Decided in an earlier pass (e.g. before a re-identify): keep the owner's view stable, except for a
        // copy suggested for import that is no longer the best of its title (a better one was identified
        // since), or both would be imported. Only while it still has the tick that suggestion gave it (the
        // owner's own choice stays), and offered for the Trash unticked: nothing goes there that did not before.
        const asSuggested = (i.reason === 'meets_rules' && i.selected) || (i.reason === 'excluded_genre' && !i.selected);
        if (i.action === 'import' && asSuggested && best.get(keyOf(i))?.id !== i.id) set.run('delete', 'duplicate_lower_quality', 0, i.id);
        continue;
      }
      if (!i.title || (i.kind === 'tv' && !i.episode)) {
        set.run('keep', 'unidentified', 0, i.id);
        continue;
      }
      const raw = (i.reason ?? '') as string;
      if (raw.startsWith('already_in_library:')) {
        // CineHarbor already has it (the library's file's quality follows the colon): keep the better one, by the
        // resolution in the quality's name. A copy is offered for the Trash, never ticked: whether a file is the
        // same film or episode in the same version cannot be told from its name, so the owner ticks it himself.
        const libQ = raw.slice('already_in_library:'.length);
        if (qualityRank(i.quality) <= qualityRank(libQ)) set.run('delete', 'already_in_library', 0, i.id);
        else set.run('keep', 'already_in_library', 0, i.id);
        continue;
      }
      if (best.get(keyOf(i))?.id !== i.id) {
        set.run('delete', 'duplicate_lower_quality', 1, i.id);
        continue;
      }
      const genres = raw.startsWith('genres:') ? (JSON.parse(raw.slice(7)) as string[]) : [];
      const r = i.kind === 'movie' ? rules.movies : rules.tv;
      const excluded = genres.some((g) => r.excludedGenres.includes(GENRE_IDS[g] ?? -1));
      const rated = i.imdbRating != null && i.imdbRating >= r.minImdbRating && (i.imdbVotes ?? 0) >= r.minImdbVotes;
      // Good → import (pre-selected). Good but a genre you don't auto-download (e.g. horror) → offered
      // for import, not pre-selected. Below the rating rules → suggested for deletion, NOT pre-selected.
      if (rated && !excluded) set.run('import', 'meets_rules', 1, i.id);
      else if (rated) set.run('import', 'excluded_genre', 0, i.id);
      else set.run('delete', 'below_rules', 0, i.id);
    }
  }

  // ---------- apply ----------

  private async doApply() {
    const libraryRoot = this.settings.get().libraryRoot;
    if (!libraryRoot) throw new Error('library_not_set');
    const items = this.items().filter((i) => i.selected && i.status === 'pending');
    const library = this.libraryRoots();
    // Asked before the engines are: while they are held they do not answer, and "fetch failed" would tell
    // the owner nothing (the plain reason is shown above the review).
    const blocked = this.applyBlocked();
    if (blocked) throw new Error(blocked);
    this.phase = 'applying';
    this.progress = { done: 0, total: items.length };
    const e = this.stack.engines();
    const movieProfile = await this.profileId(e.radarr);
    const tvProfile = await this.profileId(e.sonarr);

    // The library's answers, each read once per Apply (a film's record, a show's episodes and files).
    const reads: Reads = new Map();
    // Films and episodes that received a file in this Apply: their records know of it only after the rescan at the
    // end, so a second copy ticked for import would land next to the first.
    const given = new Set<string>();
    let stopped: string | null = null;
    for (const i of items) {
      // Checked before each file, never in the middle of one: the rest stays pending for the next Apply.
      stopped = this.applyBlocked();
      if (stopped) break;
      this.message = i.title ?? path.basename(i.path);
      try {
        // A row from a scan made before the library folders were left out: never touch a library file.
        if ([i.path, realPath(i.path)].some((x) => library.some((l) => x.startsWith(`${l}/`)))) throw new Error(this.inLibraryCopy(i.path) ? 'library_copy' : 'library_folder');
        // Its disk dropped off or was ejected: not "done" (a later scan would never list it again), and no
        // title is added to the engines for a file that is not there.
        if (!fs.existsSync(i.path)) throw new Error('file_missing');
        if (i.action === 'delete') {
          // A copy of something the library had when the review was made: does it still, right now?
          if (i.reason === 'already_in_library') await this.stillInLibrary(i, e.radarr, e.sonarr, reads);
          await this.trash([i.path, ...i.subtitles]);
        } else if (i.action === 'import' && (i.kind === 'movie' || i.kind === 'tv')) {
          const title = i.kind === 'movie' ? `m:${i.tmdbId}` : `t:${i.tvdbId}:${i.episode}`;
          if (given.has(title)) throw new Error('already_in_library');
          if (i.kind === 'movie') this.remember('movies', await this.importMovie(i, e.radarr, movieProfile, libraryRoot));
          else this.remember('series', await this.importEpisode(i, e.sonarr, tvProfile, libraryRoot, reads));
          given.add(title);
        }
        this.remember('dirs', path.dirname(i.path));
        this.db.prepare(`UPDATE organize_items SET status = 'done', error = NULL WHERE id = ?`).run(i.id);
      } catch (err) {
        this.db.prepare(`UPDATE organize_items SET status = 'error', error = ? WHERE id = ?`).run(err instanceof Error ? err.message : String(err), i.id);
      }
      this.progress.done++;
    }

    // Held engines would not take the finishing commands: they wait, stored, for the next Apply.
    if (stopped) this.error = stopped;
    else await this.finish(libraryRoot);
    this.message = '';
    // Still something to look at (not identified, bonus material, unselected)? Keep the review open.
    this.phase = this.pendingCount() > 0 ? 'ready' : 'done';
  }

  /**
   * The titles that received files and the folders files left, stored as each file is done: an Apply cut
   * off by a restart, a crash or held engines still gets its rescan and rename (at the next Apply).
   */
  private touched(): Touched {
    const r = this.db.prepare(`SELECT value FROM state WHERE key = 'organize.touched'`).get() as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as Touched) : { movies: [], series: [], dirs: [] };
  }

  private setTouched(t: Touched | null) {
    if (!t) this.db.prepare(`DELETE FROM state WHERE key = 'organize.touched'`).run();
    else this.db.prepare(`INSERT INTO state (key, value) VALUES ('organize.touched', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(t));
  }

  private remember<K extends keyof Touched>(kind: K, value: Touched[K][number]) {
    const t = this.touched();
    if (!(t[kind] as unknown[]).includes(value)) (t[kind] as unknown[]).push(value);
    this.setTouched(t);
  }

  /** Why going on to the next file now would be wrong: the engines are held stopped, or a library disk is away. */
  private applyBlocked(): string | null {
    if (this.stack.holds().length) return 'engines_held';
    const s = this.settings.get();
    if ([s.libraryRoot, ...(s.libraryDisks ?? []).map((d) => d.root)].some((r) => r && !volumeMounted(r))) return 'disk_missing';
    return null;
  }

  /** Lets the engines pick up the moved files and rename them to the CineHarbor naming scheme. */
  private async finish(libraryRoot: string) {
    const e = this.stack.engines();
    const t = this.touched();
    // What an engine did not take stays stored for the next Apply.
    const left: Touched = { movies: [], series: [], dirs: [] };
    this.message = 'Renaming…';
    for (const id of t.movies) if (!(await this.runCommand(e.radarr, { name: 'RescanMovie', movieId: id }))) left.movies.push(id);
    if (t.movies.length) await this.runCommand(e.radarr, { name: 'RenameMovie', movieIds: t.movies });
    for (const id of t.series) if (!(await this.runCommand(e.sonarr, { name: 'RescanSeries', seriesId: id }))) left.series.push(id);
    for (const id of t.series) {
      const files = await e.sonarr.get<{ id: number }[]>(`/episodefile?seriesId=${id}`).catch(() => []);
      if (files.length) await this.runCommand(e.sonarr, { name: 'RenameFiles', seriesId: id, files: files.map((f) => f.id) });
    }
    // Subtitles moved along keep their old names; give them the video's new name so Plex pairs them.
    let leftAsIs = 0;
    for (const id of t.movies) {
      const m = await e.radarr.get<Lookup>(`/movie/${id}`).catch(() => null);
      if (!m?.path) continue;
      leftAsIs += alignSubtitles(toHostPath(m.path, libraryRoot)).left;
      this.named('movie', m.path);
    }
    for (const id of t.series) {
      const s = await e.sonarr.get<Lookup>(`/series/${id}`).catch(() => null);
      if (!s?.path) continue;
      for (const d of subdirs(toHostPath(s.path, libraryRoot))) {
        leftAsIs += alignSubtitles(d).left;
        this.named('tv', `${s.path.replace(/\/+$/, '')}/${path.basename(d)}`);
      }
    }
    if (leftAsIs) this.log(`Organize: ${leftAsIs} subtitle file(s) kept their old names: no free name was found beside the video (too many files of one language)`);
    // Bonus files that slipped through next to a real movie/episode → into its extras folder.
    await fixLibraryExtras(this.db, this.stack, this.settings, () => {}).catch(() => {});
    // Remove folders left empty by the moves (only truly empty ones).
    for (const d of t.dirs) removeEmptyDirs(d, this.roots);
    this.setTouched(left.movies.length || left.series.length ? left : null);
  }

  private async profileId(c: ArrClient) {
    const p = (await c.get<{ id: number; name: string }[]>('/qualityprofile')).find((x) => x.name === PROFILE_NAME);
    if (!p) throw new Error('engines_not_configured');
    return p.id;
  }

  /** Runs an engine command and waits for it to finish (up to 2 minutes). False: the engine did not take it. */
  private async runCommand(c: ArrClient, body: Record<string, unknown>): Promise<boolean> {
    const cmd = await c.post<{ id: number }>('/command', body).catch(() => null);
    if (!cmd) return false;
    for (let i = 0; i < 60; i++) {
      const st = await c.get<{ status: string }>(`/command/${cmd.id}`).catch(() => ({ status: 'failed' }));
      if (['completed', 'failed', 'aborted'].includes(st.status)) return true;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return true;
  }

  /**
   * Existing media is added unmonitored: it gets organized and renamed, but CineHarbor does not
   * start re-downloading thousands of titles in a higher quality.
   */
  private async importMovie(i: OrganizeItem, radarr: ArrClient, profile: number, libraryRoot: string): Promise<number> {
    let movie = (await radarr.get<Lookup[]>(`/movie?tmdbId=${i.tmdbId}`))[0];
    // The library has the film by now (a review made before, or while it was downloading): the copy stays where
    // it is, and nothing changes in the engine; also when it cannot be told whether the library's file is there.
    // A film there without a file (wanted), or whose file is not on its connected disk, takes the copy: the same
    // question identify asked, or the copy it suggested as a new title would be refused for ever.
    if (movie && (movie.hasFile || movie.movieFile) && this.libraryFileSeen(movie.movieFile?.path) !== 'missing') throw new Error('already_in_library');
    // A file moved in by an Apply cut off before its rescan (stored, so it survives a restart): the record does
    // not know of it yet.
    if (movie?.id && this.touched().movies.includes(movie.id)) throw new Error('already_in_library');
    const added = !movie;
    if (!movie) {
      const found = await radarr.get<Lookup | Lookup[]>(`/movie/lookup/tmdb?tmdbId=${i.tmdbId}`);
      const m = Array.isArray(found) ? found[0] : found;
      movie = await radarr.post<Lookup>('/movie', { ...m, qualityProfileId: profile, rootFolderPath: `/data/${LIBRARY.movies}`, monitored: false, minimumAvailability: 'released', addOptions: { searchForMovie: false } });
    }
    const dest = toHostPath(movie.path!, libraryRoot);
    await this.moveIn(i, dest, 'movies', movie.id!, added ? () => radarr.delete(`/movie/${movie.id}?deleteFiles=false&addImportExclusion=false`) : null);
    return movie.id!;
  }

  private async importEpisode(i: OrganizeItem, sonarr: ArrClient, profile: number, libraryRoot: string, reads: Reads): Promise<number> {
    let series = (await sonarr.get<Lookup[]>('/series')).find((s) => s.tvdbId === i.tvdbId);
    const se = /^S(\d+)E(\d+)/i.exec(i.episode ?? '');
    if (series?.id && se) {
      // The library has the episode by now: a second file in its season folder helps nobody. A read that fails
      // tells nothing, so the copy is not moved either (the row says the engine's error).
      if ((await this.readOnce<Episode[]>(reads, sonarr, `/episode?seriesId=${series.id}`)).some((x) => x.seasonNumber === Number(se[1]) && x.episodeNumber === Number(se[2]) && x.hasFile)) throw new Error('already_in_library');
      // Its season folder holds a video of this episode, whatever the record says: an Apply cut off before the
      // engine's rescan moved one in, and the record does not know of it yet.
      if (series.path && episodeInFolder(path.join(toHostPath(series.path, libraryRoot), `Season ${String(Number(se[1])).padStart(2, '0')}`), Number(se[1]), Number(se[2]))) throw new Error('already_in_library');
    }
    const added = !series;
    if (!series) {
      const [s] = await sonarr.get<Lookup[]>(`/series/lookup?term=tvdb:${i.tvdbId}`);
      series = await sonarr.post<Lookup>('/series', { ...s, qualityProfileId: profile, rootFolderPath: `/data/${LIBRARY.tv}`, monitored: false, seasonFolder: true, seriesType: 'standard', addOptions: { monitor: 'none', searchForMissingEpisodes: false } });
    }
    const season = Number(i.episode?.slice(1, 3) ?? '1');
    const dest = path.join(toHostPath(series.path!, libraryRoot), `Season ${String(season).padStart(2, '0')}`);
    await this.moveIn(i, dest, 'series', series.id!, added ? () => sonarr.delete(`/series/${series.id}?deleteFiles=false&addImportListExclusion=false`) : null);
    return series.id!;
  }

  /**
   * Moves an item's files into the title's folder. When that fails: a title this import had just added
   * gets nothing, so it is taken back (never one that was there before, never with files); a video that
   * did arrive still gets its rescan and rename.
   */
  private async moveIn(i: OrganizeItem, dest: string, kind: 'movies' | 'series', id: number, takeBack: (() => Promise<unknown>) | null) {
    try {
      await moveInto([i.path, ...i.subtitles], dest);
    } catch (err) {
      if (!fs.existsSync(i.path)) this.remember(kind, id);
      else if (takeBack) await takeBack().catch(() => {});
      throw err;
    }
  }

  /**
   * One read of the library's answer at `p` per Apply, `recordReadMs` at most (a failed or late read stays failed
   * for that Apply). Paths of Radarr (`/movie…`) and Sonarr (`/series`, `/episode…`) never clash.
   */
  private readOnce<T>(reads: Reads, c: ArrClient, p: string): Promise<T> {
    if (!reads.has(p)) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timeout: the library did not answer ${p}`)), this.recordReadMs)));
      const read = Promise.race([c.get<T>(p, this.recordReadMs), late]).finally(() => clearTimeout(timer));
      read.catch(() => {});
      reads.set(p, read);
    }
    return reads.get(p) as Promise<T>;
  }

  /**
   * Right before a copy ticked "already in CineHarbor" goes to the Trash: a review can stay open for days, and the
   * film or the episode may have left the library since, or its file. Throws `not_in_library_now` when the library
   * no longer has it on its disk, and `library_not_checked` when that cannot be told (a read failed or came late,
   * the file's place is unknown or its disk is away): the copy then stays where it is.
   */
  private async stillInLibrary(i: OrganizeItem, radarr: ArrClient, sonarr: ArrClient, reads: Reads): Promise<void> {
    const gone = () => new Error('not_in_library_now');
    let file: string | undefined;
    try {
      if (i.kind === 'movie' && i.tmdbId) {
        const list = await this.readOnce<Lookup[]>(reads, radarr, `/movie?tmdbId=${i.tmdbId}`);
        const movie = list.find((m) => m.tmdbId === i.tmdbId);
        if (!movie) throw list.length ? new Error('another film') : gone();
        if (!movie.hasFile && !movie.movieFile) throw gone();
        file = movie.movieFile?.path;
      } else if (i.kind === 'tv' && i.tvdbId && /^S\d+E\d+/i.test(i.episode ?? '')) {
        const [, season, episode] = /^S(\d+)E(\d+)/i.exec(i.episode!)!.map(Number);
        const shows = await this.readOnce<Lookup[]>(reads, sonarr, '/series');
        const series = shows.find((s) => s.tvdbId === i.tvdbId);
        // An empty list of shows is no answer: the library had this one when the review was made.
        if (!series?.id) throw shows.length ? gone() : new Error('no shows');
        const episodes = await this.readOnce<Episode[]>(reads, sonarr, `/episode?seriesId=${series.id}`);
        // No episodes at all is no answer either: a show in the library lists its episodes, with files or without.
        if (!episodes.length) throw new Error('no episodes');
        const ep = episodes.find((x) => x.seasonNumber === season && x.episodeNumber === episode);
        if (!ep?.hasFile) throw gone();
        const files = await this.readOnce<{ id: number; path?: string }[]>(reads, sonarr, `/episodefile?seriesId=${series.id}`);
        file = files.find((f) => f.id === ep.episodeFileId)?.path;
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'not_in_library_now') throw err;
      throw new Error('library_not_checked');
    }
    if (file && this.isLibraryFile(i.path, file)) throw new Error('library_folder');
    const seen = this.libraryFileSeen(file);
    if (seen === 'missing') throw gone();
    if (seen === 'away') throw new Error('library_not_checked');
  }

  /** Moves files to the Trash of the volume they are on (Finder shows them in the Trash). */
  private async trash(files: string[]) {
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      const vol = f.startsWith('/Volumes/') ? f.split('/').slice(0, 3).join('/') : null;
      const trashDir = vol ? path.join(vol, '.Trashes', String(process.getuid?.() ?? 501)) : path.join(os.homedir(), '.Trash');
      fs.mkdirSync(trashDir, { recursive: true });
      fs.renameSync(f, freeNameIn(trashDir, path.basename(f), true));
    }
  }
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function sameDevice(a: string, b: string): boolean {
  try {
    return fs.statSync(a).dev === fs.statSync(b).dev;
  } catch {
    return false;
  }
}

/** A name in `dest` for `f` that no file has yet. */
/** A free name for `f` in `dest` ("x.mkv", "x 2.mkv", …; freename.ts: the clock alone repeated within a millisecond). */
function freeName(f: string, dest: string): string {
  return freeNameIn(dest, path.basename(f), true);
}

/**
 * Moves files into a folder (never overwrites). On the same disk this is an instant rename; from
 * another disk the file is copied, verified by size, and only then removed from the source. The copy
 * runs off the main thread: a film takes minutes, and Core must keep answering meanwhile.
 */
export async function moveInto(files: string[], dest: string) {
  makeDirOnDisk(dest);
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    let target = freeName(f, dest);
    try {
      fs.renameSync(f, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      // A source that could not be removed afterwards is not worth minutes of copying.
      try {
        fs.accessSync(path.dirname(f), fs.constants.W_OK);
      } catch {
        throw new Error(`source_read_only: ${f}`);
      }
      const tmp = `${target}.cineharbor-part`;
      await fs.promises.copyFile(f, tmp);
      if (fs.statSync(tmp).size !== fs.statSync(f).size) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`copy_incomplete: ${f}`);
      }
      // The copy took a while: the name may have been taken meanwhile, and nothing is ever overwritten.
      if (fs.existsSync(target)) target = freeName(f, dest);
      fs.renameSync(tmp, target);
      try {
        fs.rmSync(f);
      } catch (rmErr) {
        // The source cannot be removed (a disk the Mac only reads, e.g. NTFS): take back our copy, or the file
        // would be in both places and every retry would add another one. The source is still there, whole.
        if (fs.existsSync(f)) fs.rmSync(target, { force: true });
        throw rmErr;
      }
    }
  }
}

/**
 * Whether `dir` holds a video of this season and episode, by the SxxEyy in its name (a double episode "S01E01E02"
 * or "S01E01-E02" counts for each episode it spans) or "1x02". A folder that is not there holds none.
 */
function episodeInFolder(dir: string, season: number, episode: number): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return names.some((n) => {
    if (n.startsWith('._') || !VIDEO_EXT.has(path.extname(n).toLowerCase())) return false;
    for (const m of n.matchAll(/S(\d{1,2})((?:[ ._-]?E\d{1,3})+)/gi)) {
      const eps = [...m[2].matchAll(/E(\d{1,3})/gi)].map((x) => Number(x[1]));
      if (Number(m[1]) === season && episode >= Math.min(...eps) && episode <= Math.max(...eps)) return true;
    }
    return [...n.matchAll(/\b(\d{1,2})x(\d{2,3})\b/g)].some((m) => Number(m[1]) === season && Number(m[2]) === episode);
  });
}

/** Removes empty folders from `dir` upwards, never above (or at) the scan roots. */
export function removeEmptyDirs(dir: string, roots: string[]) {
  let d = dir;
  while (roots.some((r) => d.startsWith(`${r}/`))) {
    try {
      const left = fs.readdirSync(d).filter((n) => n !== '.DS_Store' && !n.startsWith('._'));
      if (left.length) return;
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      return;
    }
    d = path.dirname(d);
  }
}

const subdirs = (dir: string) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
};

const LANGS: Record<string, string> = { he: 'he', heb: 'he', hebrew: 'he', iw: 'he', en: 'en', eng: 'en', english: 'en' };

/**
 * Renames subtitle files in a folder to "<video name>.<lang>.<ext>" (Plex's convention). For TV,
 * a subtitle is matched to the episode with the same SxxEyy; for a movie folder, to the single video.
 */
/**
 * A text subtitle file whose lines are mostly Hebrew: read as UTF-8 (2 MB at most), at least a third of its lines
 * that hold a letter hold a Hebrew one. Anything else (another encoding, an image format, unreadable): false.
 */
export function looksHebrew(file: string): boolean {
  try {
    if (!/\.(srt|ass|ssa|vtt)$/i.test(file) || fs.statSync(file).size > 2 * 1024 * 1024) return false;
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)).split('\n').filter((l) => /\p{L}/u.test(l) && !l.includes('-->'));
    return lines.length > 0 && lines.filter((l) => /[\u05D0-\u05EA]/.test(l)).length * 3 >= lines.length;
  } catch {
    return false;
  }
}

/** How many names are tried for a second file of one language ("<video>.2.he.srt" … ) before the file is left where it is. */
const NAME_TRIES = 20;

/** `left`: the files that stayed under their old names because no free name was found for them. */
export function alignSubtitles(dir: string): { left: number } {
  let names: string[];
  let left = 0;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { left };
  }
  const videos = names.filter((n) => VIDEO_EXT.has(path.extname(n).toLowerCase()));
  if (!videos.length) return { left };
  // Anything under the name, a link that leads nowhere too: a rename onto it would take its place.
  const taken = (p: string) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch (err) {
      // Only "no such file" is a free name; a name that cannot be looked at is not known to be free (rule 5).
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  };
  const ep = (n: string) => n.match(/S(\d{1,2})E(\d{1,3})/i)?.slice(1).map(Number).join('x') ?? null;
  for (const sub of names.filter((n) => SUBTITLE_EXT.has(path.extname(n).toLowerCase()))) {
    const video = videos.length === 1 ? videos[0] : videos.find((v) => ep(v) && ep(v) === ep(sub));
    if (!video) continue;
    const base = path.basename(video, path.extname(video));
    // A file of the punctuation trial keeps its name whatever the video is called now: its record removes it by that name.
    if (isTrialName(sub)) continue;
    if (sub.startsWith(`${base}.`)) continue; // already paired
    const parts = path.basename(sub, path.extname(sub)).toLowerCase().split(/[ ._-]/);
    // A name that tells no language: a file whose lines are Hebrew is Hebrew (Plex reads the language from the name
    // alone, and lists a file named "und" as "Unknown" though the subtitle engine, which reads the text, calls it Hebrew).
    const lang = parts.map((x) => LANGS[x]).find(Boolean) ?? (looksHebrew(path.join(dir, sub)) ? 'he' : 'und');
    const forced = parts.includes('forced') ? '.forced' : '';
    const ext = path.extname(sub).toLowerCase();
    // A second file of the same language: its number stands BEFORE the language, which stays the last part before
    // the extension, where Plex looks for it (a part it does not know after the language makes the file "Unknown").
    // Counted up until a name is free, and each name is looked at right before the rename: a rename puts the file in
    // the place of whatever holds the name, so it is never made onto a name that exists (three files of one language
    // in a folder lost one, when the number was the clock's). No free name in a few tries: the file stays as it is.
    let target: string | null = null;
    for (let n = 1; n <= NAME_TRIES && !target; n++) {
      const name = path.join(dir, `${base}.${n === 1 ? '' : `${n}.`}${lang}${forced}${ext}`);
      if (!taken(name)) target = name;
    }
    if (!target) {
      left++;
      continue;
    }
    try {
      fs.renameSync(path.join(dir, sub), target);
    } catch {
      left++;
    }
  }
  return { left };
}
