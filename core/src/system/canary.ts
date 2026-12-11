/**
 * The routing canary (docs 6.25; the plan's A9, design 3.9 stage (a) step 6). Once Main's and the disk's link probes
 * passed and the films' client of the disk is open, one film is sent there, and only one: the newest added film Radarr
 * wants (the likeliest to be found: an old wanted film is often one nobody shares) (monitored, no file, nothing queued, homed on Main) gets the disk's folder and tag in one PUT
 * (`moveFiles=false`: there is no file to move). Then the engine's search for it is read (its release list, asked after
 * the PUT so each release carries the disk's tag) and one public release is taken (`POST /release`): never a release of
 * the private site, nor one whose site is not named (it could be it), so no sharing duty ever lands on the test disk. A
 * film the search finds no public release of is passed over at once. Then Core reads what really happened:
 *   - the grab: Radarr's queue says which client took it (`downloadClient`), qBittorrent's row its category, save path
 *     and automatic management: `CineHarbor qBittorrent <slug>`, `movies-<slug>`, under `/disks/<slug>/.disk-downloads`,
 *     off → the routing proof passed. Grabbed by any other client (Main's): failed, and the disk is closed (no new home);
 *   - the import: the film's file on the disk, `stat` on the Mac: 2 links or more → linked;
 *   - Plex: Core's own refresher asked Plex for the film's folder (the engines' own notice maps only /data).
 * No grab within `canaryGrabHours` (or no public release found): the film goes back to Main (its old folder, the tag
 * taken off) and the next newest wanted film is tried, `canaryFilms` in all; then it ends `failed` (the lead decides).
 * Every step is saved before it is made; a step cut by a restart is made again (each is the same request twice).
 *
 * While no canary can be chosen, the reason is saved and said once each time it changes (log, State now, the report):
 * downloads paused, only new titles, Radarr not answering, no wanted film that fits (with its counts), another step of
 * the stage running. With no wanted film that fits (every one queued, not out yet, or homed off Main), the next film
 * Core adds (the owner's, Discovery's, Telegram's) is the canary: `claim` homes it on the disk with its tag at the add
 * itself, with no search of the engine's own; the canary's own search then takes a public release, as above.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ArrClient } from '../engines/arr.ts';
import { diskClientName, diskTag } from '../engines/diskdownloads.ts';
import { engineCategory } from '../engines/categories.ts';
import { downloadsDir, LIBRARY } from '../stack/layout.ts';
import { publicReleases } from '../engines/stuck.ts';
import type { Release } from '../engines/seasonpacks.ts';
import { STAGE_CLOCK } from './stageclock.ts';

/** How long a canary waits for its grab (or for its search to answer) before the next film is tried. */
const GRAB_MS = STAGE_CLOCK.canaryGrabHours * 3_600_000;

export const CANARY_KEY = 'placement.canary';

export type CanaryPhase = 'chosen' | 'routed' | 'searched' | 'grabbed' | 'imported' | 'routing failed' | 'failed' | 'returned' | 'gone';
export type CanaryRecord = {
  phase: CanaryPhase;
  /** Which film of `canaryFilms` this is (1: the first; the next after one with no grab). */
  n: number;
  /** The films tried before it (never chosen again). */
  tried?: number[];
  slug: string;
  movieId: number;
  title: string;
  /** Its folder on Main before (put back if nobody grabs it). */
  oldPath: string;
  newPath: string;
  since: number;
  searchedAt?: number;
  /** The release taken from the search (a public site's). */
  release?: { title: string; indexer: string; seeders: number };
  grab?: { at: number; client: string; category: string; savePath: string; autoTmm: boolean | null; ok: boolean; why?: string };
  imported?: { at: number; file: string; links: number | null; result: 'linked' | 'copied' | 'not known' };
  plexScan?: { at: number; folder: string };
  why?: string;
  /** Homed on the disk at its add (`claim`): put back where it would have gone, it is searched as it would have been. */
  atAdd?: boolean;
};

/** Why no canary is chosen now (or why the one chosen waits), said once each time it changes. */
export const CANARY_WAIT_KEY = 'placement.canaryWait';
export type CanaryWait = { slug: string; kind: 'quiet' | 'radarr' | 'none' | 'busy'; why: string; since: number; at: number };

/** A film being added as the canary (saved before its POST; the record follows once the POST answered). */
export const CANARY_CLAIM_KEY = 'placement.canaryClaim';
type Claim = { slug: string; tmdbId: number; back: string; n: number; tried: number[]; at: number };
/** An add answers in seconds: a claim older than this was cut by a restart, and is taken up from Radarr's list. */
const CLAIM_MS = 10 * 60_000;
/** A "no wanted film fits" older than this is not trusted for a claim (the stage stopped looking: disk closed, kill switch). */
const WAIT_FRESH_MS = 10 * 60_000;
/** Radarr's whole film list is slow on a big library while the engines are busy: this one read waits 5 minutes. */
const MOVIES_MS = 5 * 60_000;
const QUEUE_MS = 120_000;

type Movie = { id: number; title: string; path: string; tmdbId?: number; added?: string; monitored?: boolean; hasFile?: boolean; isAvailable?: boolean; tags?: number[]; rootFolderPath?: string; movieFile?: { path?: string } };
type Row = { hash?: string; category?: string; save_path?: string; auto_tmm?: boolean };

export interface CanaryDeps {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  radarr: () => Pick<ArrClient, 'get' | 'put' | 'post'>;
  /** qBittorrent's list (null: no answer). */
  torrents: () => Promise<Row[] | null>;
  /** A path inside the engines to the Mac's. */
  toHost: (p: string) => string;
  stat?: (p: string) => Promise<{ nlink: bigint }>;
  /** The disk takes no new home (the stage's `close`). */
  close: (slug: string) => void;
  /** Why no canary may be sent now (downloads paused, only new titles download), null: it may. */
  quiet?: () => string | null;
  /** The disk is still the canary's now (on, its films' client open, the stage on); not given: no film is claimed at its add. */
  ready?: (slug: string) => boolean;
  log: (m: string) => void;
  now?: () => number;
}

const under = (p: string | undefined, dir: string) => !!p && (p.replace(/\/+$/, '') === dir || p.startsWith(`${dir}/`));

export class Canary {
  constructor(private d: CanaryDeps) {}
  private now() {
    return (this.d.now ?? Date.now)();
  }
  get(): CanaryRecord | null {
    return this.d.state.get<CanaryRecord>(CANARY_KEY);
  }
  private save(r: CanaryRecord) {
    this.d.state.set(CANARY_KEY, r);
  }

  /** Radarr's film list and queue (null: one did not answer, and which). */
  private async lists(): Promise<{ movies: Movie[]; queued: Set<number | undefined> } | { why: string }> {
    const r = this.d.radarr();
    const [movies, queue] = await Promise.all([r.get<Movie[]>('/movie', MOVIES_MS).catch(() => null), r.get<{ records?: { movieId?: number }[] }>('/queue?pageSize=1000', QUEUE_MS).catch(() => null)]);
    // Either list missing tells nothing (rule 6): a film "with nothing queued" is known only from a queue really read.
    if (!movies) return { why: `Radarr did not answer (its film list, in ${MOVIES_MS / 60_000} minutes)` };
    if (!queue?.records) return { why: `Radarr did not answer (its queue, in ${QUEUE_MS / 60_000} minutes)` };
    return { movies, queued: new Set(queue.records.map((q) => q.movieId)) };
  }

  /** The newest added film Radarr wants, homed on Main, with nothing queued; else why none (with the counts). */
  private async pick(exclude: number[]): Promise<{ m: Movie } | { kind: 'radarr' | 'none'; why: string }> {
    const l = await this.lists();
    if ('why' in l) return { kind: 'radarr', why: l.why };
    const missing = l.movies.filter((m) => m.monitored !== false && !m.hasFile);
    const tried = missing.filter((m) => exclude.includes(m.id));
    const queued = missing.filter((m) => !exclude.includes(m.id) && l.queued.has(m.id));
    const later = missing.filter((m) => !exclude.includes(m.id) && !l.queued.has(m.id) && m.isAvailable === false);
    const off = missing.filter((m) => !exclude.includes(m.id) && !l.queued.has(m.id) && m.isAvailable !== false && !under(m.path, '/data'));
    const wanted = missing.filter((m) => !exclude.includes(m.id) && !l.queued.has(m.id) && m.isAvailable !== false && under(m.path, '/data'));
    wanted.sort((a, b) => Date.parse(b.added ?? '') - Date.parse(a.added ?? '') || b.id - a.id);
    if (wanted[0]) return { m: wanted[0] };
    const counts = `monitored missing ${missing.length}, of them queued ${queued.length}, not available ${later.length}, not under /data ${off.length}${tried.length ? `, tried before ${tried.length}` : ''}`;
    return { kind: 'none', why: `no wanted film fits (${counts}); the next film added becomes the canary` };
  }

  /** Saves why no canary goes now (null: it goes), said in the log once each time the reason changes. */
  private wait(slug: string, kind: CanaryWait['kind'] | null, why: string | null): void {
    const w = this.d.state.get<CanaryWait>(CANARY_WAIT_KEY);
    if (!kind || !why) {
      if (w) this.d.state.set(CANARY_WAIT_KEY, null);
      return;
    }
    const at = this.now();
    if (w?.why === why && w.slug === slug) return void this.d.state.set(CANARY_WAIT_KEY, { ...w, at });
    this.d.state.set(CANARY_WAIT_KEY, { slug, kind, why, since: at, at } satisfies CanaryWait);
    const c = this.get();
    const active = c && c.phase !== 'returned' && c.phase !== 'gone';
    this.d.log(`Disk placement: ${active ? `the canary "${c.title}" waits` : 'no canary yet'} — ${why}`);
  }

  /** The stage could not look at the canary now (another of its steps runs): said like any other wait. */
  waiting(slug: string, why: string): void {
    const c = this.get();
    if (c && c.phase !== 'returned' && c.phase !== 'gone' && c.phase !== 'chosen' && c.phase !== 'routed') return;
    this.wait(slug, 'busy', why);
  }

  /**
   * A film Core is about to add (engines/library.ts `addMovie`): when the canary waits with no wanted film that fits, it
   * becomes the canary — homed on the disk with its tag in the add's own POST, and no search of the engine's own (the
   * canary searches it and takes a public release only). `back` is the home it would have had (where it goes if passed
   * over). Null: an ordinary add. Saved before the POST (rule 1): a restart before `added` is taken up at the next look.
   */
  claim(tmdbId: number, back: string): { root: string; tag: string; added: (engineId: number, title: string, path: string) => void; dropped: () => void } | null {
    const w = this.d.state.get<CanaryWait>(CANARY_WAIT_KEY);
    if (w?.kind !== 'none' || this.now() - w.at > WAIT_FRESH_MS) return null;
    if (this.d.quiet?.() || !this.d.ready?.(w.slug)) return null;
    const c = this.get();
    if (c && c.phase !== 'returned' && c.phase !== 'gone') return null;
    if (this.d.state.get<Claim>(CANARY_CLAIM_KEY)) return null;
    const claim: Claim = { slug: w.slug, tmdbId, back, n: c?.n ?? 1, tried: c ? [...new Set([...(c.tried ?? []), c.movieId])] : [], at: this.now() };
    this.d.state.set(CANARY_CLAIM_KEY, claim);
    return {
      root: `/disks/${w.slug}/${LIBRARY.movies}`,
      tag: diskTag(w.slug),
      added: (id, title, p) => this.adopt(claim, { id, title, path: p }),
      dropped: () => {
        if (this.d.state.get<Claim>(CANARY_CLAIM_KEY)?.at === claim.at) this.d.state.set(CANARY_CLAIM_KEY, null);
      },
    };
  }

  /** The claimed film, added: it is the canary, routed (homed and tagged at its add); its search comes at the next look. */
  private adopt(claim: Claim, m: Pick<Movie, 'id' | 'title' | 'path'>): void {
    // Read again (rule 3): only the claim still stored is taken up, once.
    if (this.d.state.get<Claim>(CANARY_CLAIM_KEY)?.at !== claim.at) return;
    const oldPath = `${claim.back.replace(/\/+$/, '')}/${path.posix.basename(m.path)}`;
    const c: CanaryRecord = { phase: 'routed', n: claim.n, ...(claim.tried.length ? { tried: claim.tried } : {}), slug: claim.slug, movieId: m.id, title: m.title, oldPath, newPath: m.path, since: this.now(), atAdd: true };
    this.save(c);
    this.d.state.set(CANARY_CLAIM_KEY, null);
    this.wait(claim.slug, null, null);
    this.d.log(`Disk placement: the canary${claim.n > 1 ? ` (film ${claim.n} of ${STAGE_CLOCK.canaryFilms})` : ''} is "${m.title}", added just now (no wanted film fitted): homed on ${claim.slug} at its add, searched by the canary itself`);
  }

  /** A claim whose add never said it answered (Core restarted meanwhile): the film taken up from Radarr's list, or dropped. */
  private async claimLeft(claim: Claim): Promise<'waiting' | 'done'> {
    if (this.now() - claim.at < CLAIM_MS) return 'waiting';
    const l = await this.lists();
    if ('why' in l) return 'waiting';
    const m = l.movies.find((x) => x.tmdbId === claim.tmdbId && under(x.path, `/disks/${claim.slug}`) && !x.hasFile);
    if (m) {
      this.adopt(claim, m);
      return 'done';
    }
    if (this.d.state.get<Claim>(CANARY_CLAIM_KEY)?.at === claim.at) this.d.state.set(CANARY_CLAIM_KEY, null);
    this.d.log(`Disk placement: a film added as the canary is not in Radarr (its add did not end); the canary waits for the next one`);
    return 'done';
  }

  /** A canary homed at its add and put back: the search the engine would have made at its add (the private site allowed on Main). */
  private async searchOnMain(c: CanaryRecord): Promise<void> {
    if (!c.atAdd) return;
    await this.d
      .radarr()
      .post('/command', { name: 'MoviesSearch', movieIds: [c.movieId] })
      .then(
        () => this.d.log(`Disk placement: "${c.title}" is searched on Main, as at its add`),
        (err) => this.d.log(`Disk placement: "${c.title}": its search on Main did not answer (${err instanceof Error ? err.message : String(err)}); the engine finds it by its own lists`),
      );
  }

  /** A film by its id: `gone` when Radarr says it has none (deleted), null when Radarr did not answer (rule 6). */
  private async movie(id: number): Promise<Movie | 'gone' | null> {
    return this.d
      .radarr()
      .get<Movie>(`/movie/${id}`)
      .catch((err: { status?: number; message?: string }) => (err?.status === 404 || /HTTP 404/.test(err?.message ?? '') ? 'gone' : null));
  }

  /** The film was deleted from Radarr: the canary ends, and another one is chosen at the next look. */
  private gone(c: CanaryRecord): null {
    this.save({ ...c, phase: 'gone', since: this.now(), why: 'the film was deleted from Radarr' });
    this.d.log(`Disk placement: the canary "${c.title}" was deleted from Radarr; another one is chosen`);
    return null;
  }

  /** One look: the next step of the canary for this disk. */
  async look(slug: string): Promise<void> {
    let c = this.get();
    if (c && c.slug !== slug && c.phase !== 'returned' && c.phase !== 'gone') return;
    const quiet = this.d.quiet?.() ?? null;
    // A canary that ended without a result (put back, deleted): another one. None while downloads are paused or only new
    // titles download (it would never be grabbed, and its three hours would run for nothing).
    if (!c || c.phase === 'returned' || c.phase === 'gone') {
      if (quiet) return this.wait(slug, 'quiet', quiet);
      // A film being added as the canary: its add answers, or (cut by a restart) it is taken up from Radarr's list.
      const claim = this.d.state.get<Claim>(CANARY_CLAIM_KEY);
      if (claim) {
        if ((await this.claimLeft(claim)) === 'waiting') return;
        c = this.get();
        if (c && c.phase !== 'returned' && c.phase !== 'gone') return; // taken up: its search at the next look
      }
      const before = c;
      const tried = c ? [...new Set([...(c.tried ?? []), c.movieId])] : [];
      const p = await this.pick(tried);
      // Read again (rule 3): an add may have claimed the canary while the lists were read (up to minutes).
      const now = this.get();
      if (this.d.state.get<Claim>(CANARY_CLAIM_KEY) || now?.movieId !== before?.movieId || now?.phase !== before?.phase) return;
      if (!('m' in p)) return this.wait(slug, p.kind, p.why);
      c = this.choose(p.m, slug, c?.n ?? 1, tried);
    }
    if (quiet && (c.phase === 'chosen' || c.phase === 'routed')) return this.wait(slug, 'quiet', quiet);
    this.wait(slug, null, null);
    if (c.phase === 'chosen') c = await this.route(c);
    if (c?.phase === 'routed') c = await this.search(c);
    if (c?.phase === 'searched') c = await this.watchGrab(c);
    if (c?.phase === 'grabbed') await this.watchImport(c);
  }

  private choose(m: Movie, slug: string, n: number, tried: number[]): CanaryRecord {
    const newPath = `/disks/${slug}/${LIBRARY.movies}/${path.posix.basename(m.path)}`;
    const c: CanaryRecord = { phase: 'chosen', n, ...(tried.length ? { tried } : {}), slug, movieId: m.id, title: m.title, oldPath: m.path, newPath, since: this.now() };
    this.save(c);
    this.wait(slug, null, null);
    this.d.log(`Disk placement: the canary${n > 1 ? ` (film ${n} of ${STAGE_CLOCK.canaryFilms})` : ''} is "${m.title}", the newest wanted film with nothing queued; it is sent to ${slug}`);
    return c;
  }

  /** One PUT: the disk's folder and tag, no file moved. Read back. */
  private async route(c: CanaryRecord): Promise<CanaryRecord | null> {
    const r = this.d.radarr();
    const tagId = await r.get<{ id: number; label: string }[]>('/tag').then((t) => t.find((x) => x.label.toLowerCase() === diskTag(c.slug))?.id ?? null, () => null);
    const m = await this.movie(c.movieId);
    if (m === 'gone') return this.gone(c);
    if (tagId == null || !m) return null; // not known now: the next look
    if (m.hasFile) {
      // Its file came meanwhile (on Main): not a canary any more; another one is chosen at the next look.
      this.d.state.set(CANARY_KEY, null);
      return null;
    }
    await r.put(`/movie/${c.movieId}?moveFiles=false`, { ...m, path: c.newPath, rootFolderPath: `/disks/${c.slug}/${LIBRARY.movies}`, tags: [...new Set([...(m.tags ?? []), tagId])] });
    const back = await r.get<Movie>(`/movie/${c.movieId}`).catch(() => null);
    if (back?.path !== c.newPath || !(back.tags ?? []).includes(tagId)) return null;
    const next = { ...c, phase: 'routed' as const, since: this.now() };
    this.save(next);
    return next;
  }

  /**
   * The engine's search for the film, read, and one public release of it taken. No public release: the film is passed
   * over at once. No answer: asked again at the next look, and passed over once its three hours are up.
   */
  private async search(c: CanaryRecord): Promise<CanaryRecord | null> {
    const found = await this.d
      .radarr()
      .get<Release[]>(`/release?movieId=${c.movieId}`, 180_000)
      .catch(() => null);
    // Read again (rule 3): the search takes minutes, and a put back or another look may have moved the canary on.
    const now = this.get();
    if (now?.movieId !== c.movieId || now.phase !== 'routed') return null;
    if (!Array.isArray(found)) {
      if (this.now() - c.since < GRAB_MS) return null;
      return this.passOver(now, `its search did not answer in ${STAGE_CLOCK.canaryGrabHours} hours`);
    }
    const pick = canaryRelease(found);
    if (!pick) return this.passOver(now, found.length ? 'its search found only releases of the private site or of a site not named' : 'its search found no release');
    // The intent first (rule 1): a restart before the grab waits for it, and passes the film over after three hours.
    const next: CanaryRecord = { ...now, phase: 'searched', searchedAt: this.now(), since: this.now(), release: { title: pick.title, indexer: pick.indexer ?? '', seeders: pick.seeders ?? 0 } };
    this.save(next);
    await this.d
      .radarr()
      .post('/release', { guid: pick.guid, indexerId: pick.indexerId }, 60_000)
      .then(
        () => this.d.log(`Disk placement: the canary "${c.title}": "${pick.title}" taken from ${pick.indexer} (${pick.seeders ?? 0} seeders)`),
        (err) => this.d.log(`Disk placement: the canary "${c.title}": taking "${pick.title}" did not answer (${err instanceof Error ? err.message : String(err)}); its grab is waited for ${STAGE_CLOCK.canaryGrabHours} hours`),
      );
    return next;
  }

  /**
   * The film back on Main as it was (its old folder, the disk's tag off), then the next newest wanted film, or the end
   * after `canaryFilms`. Radarr not answering: asked again at the next look.
   */
  private async passOver(c: CanaryRecord, why: string): Promise<CanaryRecord | null> {
    const r = this.d.radarr();
    const back = await this.movie(c.movieId);
    if (back === 'gone') return this.gone(c);
    const tagId = await r.get<{ id: number; label: string }[]>('/tag').then((t) => t.find((x) => x.label.toLowerCase() === diskTag(c.slug))?.id ?? null, () => null);
    if (!back || tagId == null) return null;
    const ok = await r.put(`/movie/${c.movieId}?moveFiles=false`, { ...back, path: c.oldPath, rootFolderPath: path.posix.dirname(c.oldPath), tags: (back.tags ?? []).filter((t) => t !== tagId) }).then(() => true, () => false);
    if (!ok) return null;
    await this.searchOnMain(c);
    const tried = [...new Set([...(c.tried ?? []), c.movieId])];
    if (c.n >= STAGE_CLOCK.canaryFilms) {
      this.save({ ...c, tried, phase: 'failed', since: this.now(), why: `${why}; ${c.n} films tried, none grabbed` });
      this.d.log(`Disk placement: the canary "${c.title}" is back on Main (${why}); ${c.n} films were tried, and the lead decides`);
      return null;
    }
    this.d.log(`Disk placement: the canary "${c.title}" is back on Main (${why}); the next newest wanted film is tried`);
    const m2 = await this.pick(tried);
    if (!('m' in m2)) {
      // None fits now (or Radarr did not answer): the next look picks again, or the canary waits for the next film added.
      this.save({ ...c, tried, n: c.n + 1, phase: 'returned', since: this.now(), why: `${why}; no other wanted film fits now` });
      return null;
    }
    this.choose(m2.m, c.slug, c.n + 1, tried);
    return null;
  }

  /** The grab, read from Radarr's queue and qBittorrent's row; none in time: back to Main and the next film. */
  private async watchGrab(c: CanaryRecord): Promise<CanaryRecord | null> {
    const r = this.d.radarr();
    const queue = await r.get<{ records?: { movieId?: number; downloadClient?: string; downloadId?: string }[] }>('/queue?pageSize=1000', 120_000).catch(() => null);
    if (!queue?.records) return null;
    const q = queue.records.find((x) => x.movieId === c.movieId);
    if (q?.downloadId) {
      const list = await this.d.torrents();
      const row = list?.find((t) => (t.hash ?? '').toLowerCase() === q.downloadId!.toLowerCase());
      if (!row) return null; // not listed yet: the next look
      const want = { client: diskClientName(c.slug), category: engineCategory('movie', c.slug), dir: downloadsDir(c.slug) };
      const wrong = [
        q.downloadClient !== want.client ? `grabbed by "${q.downloadClient ?? 'no client named'}"` : '',
        row.category !== want.category ? `category ${row.category || '(none)'}` : '',
        !under(row.save_path, want.dir) ? `save path ${row.save_path || '(none)'}` : '',
        row.auto_tmm !== false ? `automatic management ${row.auto_tmm === true ? 'on' : 'not said'}` : '',
      ].filter(Boolean);
      const grab = { at: this.now(), client: q.downloadClient ?? '', category: row.category ?? '', savePath: row.save_path ?? '', autoTmm: row.auto_tmm ?? null, ok: !wrong.length, ...(wrong.length ? { why: wrong.join(', ') } : {}) };
      const next: CanaryRecord = { ...c, phase: wrong.length ? 'routing failed' : 'grabbed', grab, since: this.now() };
      this.save(next);
      this.d.log(`Disk placement: ${routingLine(next)}`);
      // Routed elsewhere: the disk takes no new home; the download goes on where it is (never stopped: it may owe sharing).
      if (wrong.length) this.d.close(c.slug);
      return next;
    }
    // Imported before any look saw it queued (a quick download): judged by its file.
    const m = await this.movie(c.movieId);
    if (m === 'gone') return this.gone(c);
    if (m?.hasFile) {
      const next: CanaryRecord = { ...c, phase: 'grabbed', since: this.now() };
      this.save(next);
      return next;
    }
    if (this.now() - (c.searchedAt ?? c.since) < GRAB_MS) return null;
    // Nobody grabbed it in time: put back on Main as it was, then the next film (or the end).
    return this.passOver(c, `not grabbed in ${STAGE_CLOCK.canaryGrabHours} hours`);
  }

  /** Its file on the disk, read on the Mac: two links or more is a link. */
  private async watchImport(c: CanaryRecord): Promise<void> {
    const m = await this.movie(c.movieId);
    if (m === 'gone') return void this.gone(c);
    const file = m?.hasFile ? m.movieFile?.path : undefined;
    if (!file) return;
    const host = this.d.toHost(file);
    const stat = this.d.stat ?? ((p: string) => fs.promises.stat(p, { bigint: true }));
    const st = await stat(host).catch(() => null);
    const links = st ? Number(st.nlink) : null;
    const result = !st ? 'not known' : !under(file, `/disks/${c.slug}`) ? 'copied' : links! >= 2 ? 'linked' : 'copied';
    if (result === 'not known') return; // asked again at the next look
    const next: CanaryRecord = { ...this.get()!, phase: 'imported', imported: { at: this.now(), file: host, links, result }, since: this.now() };
    this.save(next);
    this.d.log(`Disk placement: ${importLine(next)}`);
  }

  /**
   * The film back to Main as it was (its folder there, the disk's tag off): when its disk closes or drains, or the kill
   * switch is turned on. Only before its import (an imported film's file is on the disk; it stays a title there). Radarr
   * not answering: tried again at the next look.
   */
  async putBack(why: string): Promise<void> {
    const c = this.get();
    if (!c || !['chosen', 'routed', 'searched', 'grabbed'].includes(c.phase)) return;
    const r = this.d.radarr();
    const m = await this.movie(c.movieId);
    if (m === 'gone') return void this.gone(c);
    const tagId = await r.get<{ id: number; label: string }[]>('/tag').then((t) => t.find((x) => x.label.toLowerCase() === diskTag(c.slug))?.id ?? null, () => null);
    if (!m || tagId == null) return;
    if (m.path !== c.oldPath || (m.tags ?? []).includes(tagId)) {
      const ok = await r.put(`/movie/${c.movieId}?moveFiles=false`, { ...m, path: c.oldPath, rootFolderPath: path.posix.dirname(c.oldPath), tags: (m.tags ?? []).filter((t) => t !== tagId) }).then(() => true, () => false);
      if (!ok) return;
    }
    // Read again (rule 3): a look that ran meanwhile may have moved it on.
    const now = this.get();
    if (now?.movieId !== c.movieId) return;
    this.save({ ...now, phase: 'returned', since: this.now(), why });
    this.d.log(`Disk placement: the canary "${c.title}" is back on Main (${why})`);
    // Homed at its add and not grabbed yet: the search it would have had at its add.
    if (c.phase === 'chosen' || c.phase === 'routed') await this.searchOnMain(c);
  }

  /** Core's refresher asked Plex for a folder: the canary's own, noted once. */
  scanned(folder: string): void {
    const c = this.get();
    if (!c || c.plexScan || (c.phase !== 'imported' && c.phase !== 'grabbed')) return;
    if (path.resolve(folder) !== path.resolve(this.d.toHost(c.newPath))) return;
    this.save({ ...c, plexScan: { at: this.now(), folder } });
  }
}

/** "Proof: routing: …" (the design's words). */
export function routingLine(c: CanaryRecord | null, wait?: CanaryWait | null): string {
  const waits = wait ? ` (${wait.why}, since ${new Date(wait.since).toISOString()})` : '';
  if (!c) return `Proof: routing: no canary yet${waits}`;
  if (wait && (c.phase === 'returned' || c.phase === 'gone')) return `Proof: routing: no canary yet${waits}; the last one "${c.title}" ${c.phase === 'returned' ? 'went back to Main' : 'was deleted from Radarr'} (${c.why ?? 'not said'})`;
  if (wait && (c.phase === 'chosen' || c.phase === 'routed')) return `Proof: routing: the canary "${c.title}" ${c.phase}, waits${waits}`;
  if (c.phase === 'returned' || c.phase === 'gone') return `Proof: routing: the canary "${c.title}" ${c.phase === 'returned' ? 'went back to Main' : 'was deleted from Radarr'} (${c.why ?? 'not said'})`;
  if (!c.grab) return `Proof: routing: the canary "${c.title}"${c.n > 1 ? ` (film ${c.n} of ${STAGE_CLOCK.canaryFilms})` : ''} ${c.phase}${c.why ? ` (${c.why})` : ''} since ${new Date(c.since).toISOString()}`;
  const g = c.grab;
  return `Proof: routing: the canary "${c.title}" was grabbed by "${g.client}"; category ${g.category}, save path ${g.savePath}, automatic management ${g.autoTmm === false ? 'off' : g.autoTmm ? 'on' : 'not said'} → ${g.ok ? 'passed' : `failed (${g.why})`}`;
}
/** State now's words of the canary (on the "Downloads per disk" line): its phase, or why there is none yet. */
export function canaryWords(c: CanaryRecord | null, wait: CanaryWait | null): string {
  const since = (t: number) => new Date(t).toISOString();
  const ended = !c || c.phase === 'returned' || c.phase === 'gone';
  if (wait && ended) return `no canary yet — ${wait.why} (since ${since(wait.since)})`;
  if (wait) return `"${c!.title}" ${c!.phase}, waits — ${wait.why} (since ${since(wait.since)})`;
  if (!c) return 'no canary yet';
  return `"${c.title}"${c.n > 1 ? ` (film ${c.n} of ${STAGE_CLOCK.canaryFilms})` : ''} ${c.phase} since ${since(c.since)}`;
}
export function importLine(c: CanaryRecord | null): string {
  const i = c?.imported;
  if (!i) return 'Import: the canary is not imported yet';
  return `Import: "${c!.title}" ${i.result}${i.links != null ? ` (links ${i.links})` : ''}`;
}
export function plexLine(c: CanaryRecord | null): string {
  if (!c?.imported) return 'Plex scans: the canary is not imported yet';
  return c.plexScan ? `Plex scans: Core asked Plex for the canary's folder at ${new Date(c.plexScan.at).toISOString()}` : "Plex scans: Core has not asked Plex for the canary's folder yet";
}
/** State now's marks of the canary. */
export function canaryBroken(c: CanaryRecord | null): string[] {
  if (!c) return [];
  if (c.phase === 'routing failed') return [`the canary was not routed to its disk (${c.grab?.why ?? 'not said'}); the disk is closed`];
  if (c.phase === 'failed') return [`the canary ended without a grab (${c.why ?? 'not said'})`];
  if (c.imported && c.imported.result !== 'linked') return [`the canary was imported as a copy (${c.imported.links ?? '?'} links)`];
  return [];
}

/**
 * The release the canary takes from its search: a public site's only (`publicReleases`: never the private site, never
 * one whose site is not named), a torrent the engine accepts, with somebody sharing it. Best format score, then
 * resolution, then seeders. Null: none.
 */
export function canaryRelease(found: Release[]): Release | null {
  const ok = publicReleases(found).filter((r) => (!r.protocol || r.protocol === 'torrent') && !r.rejected && r.approved !== false && (r.seeders ?? 0) > 0);
  const res = (r: Release) => r.quality?.quality?.resolution ?? 0;
  ok.sort((a, b) => (b.customFormatScore ?? 0) - (a.customFormatScore ?? 0) || res(b) - res(a) || (b.seeders ?? 0) - (a.seeders ?? 0));
  return ok[0] ?? null;
}
