import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';

const TTL = 48 * 3_600_000;

interface Requested {
  /** radarr movie id, sonarr series id, or sonarr episode id */
  kind: 'movie' | 'series' | 'episode';
  id: number;
  at: number;
}

/**
 * Things the user asked for by hand (Download / Follow in the app, the Telegram bot, a chosen
 * version) jump to the top of the download queue, ahead of what discovery added automatically.
 * Each torrent is moved once, so reordering it later by hand is respected.
 */
export class ManualPriority {
  constructor(
    private stack: StackManager,
    private state: StateStore,
  ) {}

  private list(): Requested[] {
    return (this.state.get<Requested[]>('priority.requested') ?? []).filter((r) => Date.now() - r.at < TTL);
  }

  request(kind: Requested['kind'], ids: (number | null | undefined)[]) {
    const now = Date.now();
    const add = ids.filter((x): x is number => typeof x === 'number' && x > 0).map((id) => ({ kind, id, at: now }));
    if (!add.length) return;
    this.state.set('priority.requested', [...this.list().filter((r) => !add.some((a) => a.kind === r.kind && a.id === r.id)), ...add]);
    // Grabs happen within seconds of the request; check soon rather than waiting for the next tick.
    for (const delay of [5_000, 20_000, 60_000]) setTimeout(() => void this.tick().catch(() => {}), delay).unref?.();
  }

  /**
   * New things before the back catalog: episodes that aired in the last 3 weeks and movies from this
   * or last year jump ahead of old seasons/films (e.g. a whole old series being filled in). Each
   * torrent is moved once; manual requests are moved after, so they still end up on top.
   */
  private async recentFirst() {
    const e = this.stack.engines();
    type Q = { downloadId?: string; status?: string; episode?: { airDateUtc?: string }; movie?: { year?: number } };
    const [tv, movies] = await Promise.all([
      e.sonarr.get<{ records: Q[] }>('/queue?pageSize=2000&includeEpisode=true', 60_000).catch(() => ({ records: [] as Q[] })),
      e.radarr.get<{ records: Q[] }>('/queue?pageSize=2000&includeMovie=true', 60_000).catch(() => ({ records: [] as Q[] })),
    ]);
    const year = new Date().getFullYear();
    const recent = [
      ...tv.records.filter((r) => r.episode?.airDateUtc && Date.now() - Date.parse(r.episode.airDateUtc) < 21 * 86_400_000),
      ...movies.records.filter((r) => (r.movie?.year ?? 0) >= year - 1),
    ].filter((r) => r.downloadId && r.status !== 'completed');
    const done = new Set(this.state.get<string[]>('priority.recentMoved') ?? []);
    for (const r of recent) {
      const hash = r.downloadId!.toLowerCase();
      if (done.has(hash)) continue;
      await e.qbit.move(hash, 'top').catch(() => {});
      done.add(hash);
    }
    this.state.set('priority.recentMoved', [...done].slice(-1000));
  }

  private running: Promise<number> | null = null;

  /**
   * One round at a time: the 30-second timer and the checks right after a request (5, 20 and 60 seconds)
   * can fall together, and each round decides from what was moved before its own waits - two of them moved
   * the same download to the top twice, undoing what the owner had reordered in between. A call during a
   * round gets that round's answer.
   */
  tick(): Promise<number> {
    this.running ??= this.round().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async round(): Promise<number> {
    const req = this.list();
    this.state.set('priority.requested', req);
    if ((await this.stack.status()).phase !== 'ready') return 0;
    await this.recentFirst().catch(() => {});
    if (!req.length) return 0;
    const e = this.stack.engines();
    type Q = { movieId?: number; seriesId?: number; episodeId?: number; downloadId?: string };
    const [movies, tv] = await Promise.all([
      e.radarr.get<{ records: Q[] }>('/queue?pageSize=2000', 60_000).catch(() => ({ records: [] })),
      e.sonarr.get<{ records: Q[] }>('/queue?pageSize=2000', 60_000).catch(() => ({ records: [] })),
    ]);
    const done = new Set(this.state.get<string[]>('priority.moved') ?? []);
    const wanted = (r: Q, isMovie: boolean) =>
      req
        .filter((x) => (isMovie ? x.kind === 'movie' && x.id === r.movieId : (x.kind === 'series' && x.id === r.seriesId) || (x.kind === 'episode' && x.id === r.episodeId)))
        .map((x) => x.at);
    // Oldest request first, so the newest ends up on top.
    const toMove = [...movies.records.map((r) => ({ r, at: wanted(r, true) })), ...tv.records.map((r) => ({ r, at: wanted(r, false) }))]
      .filter((x) => x.at.length && x.r.downloadId && !done.has(x.r.downloadId.toLowerCase()))
      .sort((a, b) => Math.max(...a.at) - Math.max(...b.at));
    let moved = 0;
    for (const { r } of toMove) {
      const hash = r.downloadId!.toLowerCase();
      if (done.has(hash)) continue;
      await e.qbit.move(hash, 'top').catch(() => {});
      done.add(hash);
      moved++;
    }
    this.state.set('priority.moved', [...done].slice(-500));
    return moved;
  }

  start(intervalMs = 30_000) {
    const id = setInterval(() => void this.tick().catch(() => {}), intervalMs);
    return () => clearInterval(id);
  }
}
