import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { fromSite, siteIndexer } from '../sites/index.ts';
import { startedAll } from './qbittorrent.ts';

/**
 * "New only": while it is on, only new things download — episodes that aired in the last 21 days and
 * movies from this or last year — plus anything the user asked for by hand (in the app or with
 * "Download now"). Older downloads wait stopped in qBittorrent, so they take no more space. Seeding,
 * private site downloads (stopping them could lead to a hit-and-run) and torrents that are not a movie or
 * episode (a site's own takes) are never touched. "Pause all" wins over this mode.
 */

const KEY = 'downloads.newOnly';
const RECENT_DAYS = 21;

export type HoldMode = 'new' | 'finish';

interface NewOnlyState {
  at: string;
  /** new: recent episodes/movies download; finish: only downloads already started finish, nothing new starts. */
  mode?: HoldMode;
  /** finish mode: the downloads that were already under way when it was turned on. */
  finish?: string[];
  /** Torrents this mode stopped (started again when they become allowed or the mode is turned off). */
  held: string[];
  /** Torrents the user let through with "Download now". */
  allow: string[];
}

interface Q {
  downloadId?: string;
  movieId?: number;
  seriesId?: number;
  episodeId?: number;
  indexer?: string;
  episode?: { airDateUtc?: string };
  movie?: { year?: number };
}

interface T {
  hash: string;
  state: string;
  progress: number;
  tracker?: string;
}

const STOPPED = /^(stopped|paused)DL$/;

export const newOnlyState = (state: StateStore) => state.get<NewOnlyState>(KEY);
export const newOnlyOn = (state: StateStore) => !!newOnlyState(state)?.at;

/** Is this queue record "new"? */
export function isNewRecord(r: Q, now = Date.now()): boolean {
  if (r.episode?.airDateUtc) return now - Date.parse(r.episode.airDateUtc) < RECENT_DAYS * 86_400_000;
  if (r.movie?.year) return r.movie.year >= new Date(now).getFullYear() - 1;
  return false;
}

/** Hash → allowed? for every movie/episode download Sonarr/Radarr know about. A pack is new if any episode in it is new. */
export function classify(records: Q[], requested: { kind: string; id: number }[], now = Date.now(), mode: HoldMode = 'new', finish: Set<string> = new Set()): Map<string, boolean> {
  const asked = (r: Q) =>
    requested.some((x) => (x.kind === 'movie' && x.id === r.movieId) || (x.kind === 'series' && x.id === r.seriesId) || (x.kind === 'episode' && x.id === r.episodeId));
  const out = new Map<string, boolean>();
  for (const r of records) {
    if (!r.downloadId) continue;
    const h = r.downloadId.toLowerCase();
    const own = siteIndexer(r.indexer ?? '');
    const ok = mode === 'finish' ? own || finish.has(h) || asked(r) : isNewRecord(r, now) || asked(r) || own;
    out.set(h, (out.get(h) ?? false) || ok);
  }
  return out;
}

export class NewOnly {
  constructor(
    private stack: StackManager,
    private state: StateStore,
    private log: (m: string) => void,
  ) {}

  private get(): NewOnlyState | null {
    return newOnlyState(this.state);
  }

  /**
   * Turns a mode on (or switches between them). "finish" remembers which downloads are already under
   * way. If all downloads were paused, they are resumed — except what the mode keeps waiting — so
   * A private site and its own takes work again.
   */
  async enable(mode: HoldMode = 'new'): Promise<number> {
    // A round that is running writes its list first (this calls tick() itself, so it only waits here).
    while (this.ticking) await this.ticking.catch(() => 0);
    const prev = this.get();
    let finish: string[] | undefined;
    if (mode === 'finish') {
      const list = ((await this.stack.engines().qbit.torrents().catch(() => [])) as unknown as T[]) ?? [];
      finish = list.filter((t) => t.progress > 0 && t.progress < 1).map((t) => t.hash.toLowerCase());
    }
    this.state.set(KEY, { at: new Date().toISOString(), mode, finish, held: prev?.held ?? [], allow: prev?.allow ?? [] } satisfies NewOnlyState);
    this.log(mode === 'finish' ? `Finish-only mode on: ${finish?.length ?? 0} started download(s) finish, nothing new starts` : 'New-only mode on: older downloads wait');
    if (this.state.get<{ at: string }>('downloads.paused')?.at) {
      await this.tick(true); // decide what waits before resuming, so nothing extra starts
      const { resumeDownloads } = await import('./pause.ts');
      // Asked again who holds the pause when the resume's turn comes: Stop everything or the switch may have
      // begun meanwhile. Then the mode stays stored, and the pause stays theirs.
      await resumeDownloads(this.stack, this.state, { byOwner: true }).catch((err) => {
        if (!(err instanceof Error && /^paused_by_/.test(err.message))) throw err;
      });
    }
    return this.tick();
  }

  disable(): Promise<number> {
    return this.alone(() => this.doDisable());
  }

  private async doDisable(): Promise<number> {
    const s = this.get();
    if (!s?.held.length || this.state.get<{ at: string }>('downloads.paused')?.at) {
      // Nothing waits, or paused: they stay stopped, and "Resume" starts them with everything else.
      this.state.set(KEY, null);
      return 0;
    }
    // The waiting downloads are started before the record goes: the list is the only thing that knows them.
    // When qBittorrent does not answer, the mode stays on (the screen says it did not work) and nothing is lost.
    const q = this.stack.engines().qbit;
    const list = (await q.torrents()) as unknown as T[];
    const start = list.filter((t) => s.held.includes(t.hash.toLowerCase()) && t.progress < 1 && STOPPED.test(t.state)).map((t) => t.hash);
    // A start the gate held (docs 6.25) keeps the mode on, as qBittorrent not answering does: nothing is lost.
    if (start.length && !startedAll(await q.startTorrents(start))) throw new Error('start_held');
    // Turned on again meanwhile (another device): that is the owner's latest word.
    if (this.get()?.at === s.at) this.state.set(KEY, null);
    this.log(`New-only mode off: ${start.length} waiting download(s) started`);
    return start.length;
  }

  /** "Download now" for one waiting download. */
  allow(hash: string): Promise<void> {
    return this.alone(() => this.doAllow(hash));
  }

  private async doAllow(hash: string): Promise<void> {
    const s = this.get();
    if (!s) return;
    const h = hash.toLowerCase();
    this.state.set(KEY, { ...s, allow: [...new Set([...s.allow, h])].slice(-500) });
    // It leaves the waiting list once it runs (or once "Resume" will start it): if qBittorrent did not
    // answer, it stays listed and the next round starts it.
    const paused = !!this.state.get<{ at: string }>('downloads.paused')?.at;
    const started = paused || (await this.stack.engines().qbit.startTorrents([hash]).then(startedAll, () => false));
    const now = this.get();
    if (started && now) this.state.set(KEY, { ...now, held: now.held.filter((x) => x !== h) });
    this.log(`New-only mode: ${hash} allowed by hand`);
  }

  /** Hashes waiting because of this mode (for the Home page). */
  held(): string[] {
    return this.get()?.held ?? [];
  }

  private ticking: Promise<unknown> | null = null;

  /**
   * One at a time: a round, turning the mode off and "Download now" each read the waiting list and act on it.
   * Turned off while a round was stopping a download, that download was on no list and stayed stopped.
   */
  private async alone<R>(fn: () => Promise<R>): Promise<R> {
    while (this.ticking) await this.ticking.catch(() => 0);
    const run = fn().finally(() => (this.ticking = null));
    this.ticking = run;
    return run;
  }

  /** Stops old downloads, starts the ones that became allowed. Returns how many changed. One at a time. */
  async tick(evenIfPaused = false): Promise<number> {
    if (!this.get() || (!evenIfPaused && this.state.get<{ at: string }>('downloads.paused')?.at)) return 0;
    // Asked before taking the turn (as the pause guard does): Docker can take minutes to say how the engines
    // are, and "Download now" or mode off pressed meanwhile must not wait behind that (away from home the
    // request is cut after 100 seconds and the screen would say it failed).
    if ((await this.stack.status()).phase !== 'ready') return 0;
    return this.alone(() => this.doTick(evenIfPaused));
  }

  private async doTick(evenIfPaused: boolean): Promise<number> {
    // Read again now that it is this round's turn (mode off or a pause may have gone first).
    const s = this.get();
    if (!s || (!evenIfPaused && this.state.get<{ at: string }>('downloads.paused')?.at)) return 0;
    const e = this.stack.engines();
    const [tv, movies, list] = await Promise.all([
      e.sonarr.get<{ records: Q[] }>('/queue?pageSize=1000&includeEpisode=true').catch(() => null),
      e.radarr.get<{ records: Q[] }>('/queue?pageSize=1000&includeMovie=true').catch(() => null),
      e.qbit.torrents().catch(() => null) as Promise<T[] | null>,
    ]);
    if (!tv || !movies || !list) return 0; // never act on a partial picture
    const requested = (this.state.get<{ kind: string; id: number; at: number }[]>('priority.requested') ?? []).filter((r) => Date.now() - r.at < 48 * 3_600_000);
    // The mode may have been turned off or changed while the engines were asked (seconds): act on what
    // the user set now, never on the snapshot (it would turn the mode back on).
    const now = this.get();
    if (!now || now.at !== s.at || now.mode !== s.mode) return 0;
    const allowed = classify([...tv.records, ...movies.records], requested, Date.now(), s.mode ?? 'new', new Set(s.finish ?? []));
    for (const h of now.allow) allowed.set(h, true);
    // A private site's download is never held — also one CineHarbor took itself (the site's page, its own takes), which
    // Sonarr/Radarr list with no site: its own trackers tell. When that cannot be told now, it is left as it is.
    const unsure = new Set<string>();
    for (const t of list) {
      const h = t.hash.toLowerCase();
      if (allowed.get(h) !== false || t.progress >= 1) continue;
      const own = await fromSite(e.qbit, t);
      if (own) allowed.set(h, true);
      else if (own === null) unsure.add(h);
    }

    const pausedNow = !!this.state.get<{ at: string }>('downloads.paused')?.at;
    const held = new Set(now.held);
    const stop: string[] = [];
    const start: string[] = [];
    for (const t of list) {
      const h = t.hash.toLowerCase();
      const ok = allowed.get(h);
      if (ok === undefined || t.progress >= 1) {
        // Not a movie/episode download, or finished: not ours to hold. One we hold that the queue does not
        // list right now (Sonarr just restarted, more than 1000 records) stays listed while it is stopped:
        // dropped, it would stay stopped for good once the mode is turned off.
        if (t.progress >= 1 || !STOPPED.test(t.state)) held.delete(h);
        continue;
      }
      if (unsure.has(h)) continue;
      if (!ok) {
        if (!STOPPED.test(t.state)) stop.push(t.hash);
        held.add(h);
      } else if (ok && held.has(h)) {
        // Still listed until its start has worked (below): a failed call leaves it to the next round.
        if (STOPPED.test(t.state) && !pausedNow) start.push(t.hash);
        else held.delete(h);
      }
    }
    // The trackers questions above can take seconds, and the rows move on meanwhile (a download that became whole, one
    // removed): what is stopped is judged again on a fresh list, with no new question. A list that could not be read:
    // nothing is done this round (an engine that did not answer has told nothing), and the next round judges again.
    if (stop.length) {
      const fresh = (await e.qbit.torrents().catch(() => null)) as T[] | null;
      if (!fresh) return 0;
      const row = new Map(fresh.map((t) => [t.hash.toLowerCase(), t]));
      for (const hash of [...stop]) {
        const h = hash.toLowerCase();
        const t = row.get(h);
        if (t && t.progress < 1 && !STOPPED.test(t.state)) continue;
        stop.splice(stop.indexOf(hash), 1);
        // As the loop above: a whole one is not waiting; one no longer listed waits only if it was waiting before.
        if (t ? t.progress >= 1 : !now.held.includes(h)) held.delete(h);
      }
    }
    const starting = new Set(start.map((h) => h.toLowerCase()));
    // "Download now" pressed meanwhile: not stopped again.
    const latest = this.get();
    if (!latest || latest.at !== s.at) return 0;
    const justAllowed = new Set(latest.allow);
    const stopNow = stop.filter((h) => !justAllowed.has(h.toLowerCase()));
    for (const h of justAllowed) if (!starting.has(h)) held.delete(h);
    if (stopNow.length) await e.qbit.stopTorrents(stopNow).catch(() => {});
    // Only what the gate really started leaves the waiting list (docs 6.25): a held one waits on, the next round asks again.
    const begun = start.length ? await e.qbit.startTorrents(start).then((x) => x?.done ?? start, () => null) : null;
    if (begun) for (const h of begun) held.delete(h.toLowerCase());
    // Written on top of the state as it is now (allow list, mode) — only "held" is this round's.
    const after = this.get();
    if (!after || after.at !== s.at) {
      // The mode was changed meanwhile (another device): what this round stopped is on no list. Put back as it
      // was; the new mode's own round decides again.
      if (stopNow.length) await e.qbit.startTorrents(stopNow).catch(() => {});
      return 0;
    }
    this.state.set(KEY, { ...after, held: [...held].filter((h) => !after.allow.includes(h) || starting.has(h)) });
    if (stopNow.length || start.length) this.log(`${s.mode === 'finish' ? 'Finish-only' : 'New-only'} mode: ${stopNow.length} older download(s) waiting, ${start.length} started; ${held.size} waiting in total`);
    return stopNow.length + start.length;
  }

  start(intervalMs = 30_000) {
    const id = setInterval(() => void this.tick().catch(() => {}), intervalMs);
    return () => clearInterval(id);
  }
}
