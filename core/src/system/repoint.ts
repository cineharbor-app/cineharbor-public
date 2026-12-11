/**
 * The one-time re-point (docs 6.25, design 3.5.4 "The one-time re-point"; the plan's B5). Once stage (b) is on, every
 * wanted title that has **no file and nothing in flight** is given a home by `placeFor` (`origin: 're-point'`, with the
 * running tally), as if it were added now: its path and its disk tag in one PUT, `moveFiles=false`. No byte moves (it has
 * none); its later download lands on its new disk and imports as a link. Films and shows alike go by the most room
 * (L1). A title that got a file meanwhile, or whose download is on its way, is left where it is.
 *
 * One title at a time, a few per look of the stage; a saved cursor (`placement.repoint`) so a restart goes on where it
 * stopped. An engine that did not answer: the look ends, asked again at the next one (rule 6).
 */
import path from 'node:path';
import type { StateStore } from '../discovery/candidates.ts';
import { isEngineCategory } from '../engines/categories.ts';
import { PACKS_CATEGORY } from '../engines/seriespacks.ts';
import { tagId } from '../engines/diskdownloads.ts';

export const REPOINT_KEY = 'placement.repoint';
/** Titles looked at per look of the stage (a minute apart): a slow, steady walk, never a burst on the engines. */
export const REPOINT_PER_LOOK = 10;
export type RepointRecord = {
  phase: 'running' | 'done';
  since: number;
  /** The kind being walked, and the last id looked at (ids ascending). */
  kind: 'movie' | 'tv';
  after: number;
  moved: Record<string, number>;
  left: number;
  doneAt?: number;
};

type Arr = { get: <T>(p: string, ms?: number) => Promise<T>; post: <T>(p: string, b: unknown) => Promise<T>; put: <T>(p: string, b: unknown) => Promise<T> };
type Title = { id: number; path?: string; monitored?: boolean; hasFile?: boolean; statistics?: { episodeFileCount?: number }; tags?: number[]; [k: string]: unknown };

export interface RepointDeps {
  state: Pick<StateStore, 'get' | 'set'>;
  radarr: () => Arr;
  sonarr: () => Arr;
  torrents: () => Promise<{ hash: string; category?: string }[] | null>;
  /** `LibraryDisks.newItemsHome(kind, 're-point')`: the root folder and tag (or a refusal: no room, not known). */
  place: (kind: 'movie' | 'tv') => Promise<{ root: string; tag: string | null; settle?: (id: number) => void }>;
  /**
   * Stage (b) is on (the kill switch off, a disk takes downloads). Asked before each title and again after its placement:
   * closed, the look ends with the cursor kept (a placement then is no stage (b) one: place-312's, a copy). Not given: on.
   */
  open?: () => boolean;
  /** The disk of an engine path ('main', a slug, null). */
  diskOf: (p: string) => string | null;
  log: (m: string) => void;
  now?: () => number;
}

const hasNoFile = (kind: 'movie' | 'tv', t: Title) => (kind === 'movie' ? t.hasFile === false : (t.statistics?.episodeFileCount ?? 1) === 0);

export class Repoint {
  private running = false;
  constructor(private d: RepointDeps) {}
  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** One look: up to `REPOINT_PER_LOOK` titles, one at a time. */
  async look(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.once();
    } finally {
      this.running = false;
    }
  }

  private isOpen() {
    return this.d.open?.() ?? true;
  }

  private async once(): Promise<void> {
    if (!this.isOpen()) return;
    let r = this.d.state.get<RepointRecord>(REPOINT_KEY);
    if (r?.phase === 'done') return;
    if (!r) {
      r = { phase: 'running', since: this.now(), kind: 'movie', after: 0, moved: {}, left: 0 };
      this.d.state.set(REPOINT_KEY, r);
      this.d.log('Placement: wanted titles with no file get a home by the most room, a few at a time');
    }
    const c = r.kind === 'movie' ? this.d.radarr() : this.d.sonarr();
    const list = r.kind === 'movie' ? '/movie' : '/series';
    const field = r.kind === 'movie' ? 'movieId' : 'seriesId';
    const [titles, queue, rows] = await Promise.all([
      c.get<Title[]>(list, 120_000).catch(() => null),
      c.get<{ records?: Record<string, unknown>[] }>('/queue?pageSize=1000', 30_000).catch(() => null),
      this.d.torrents().catch(() => null),
    ]);
    if (!titles || !queue?.records || !rows) return;
    const queued = new Set(queue.records.map((x) => Number(x[field])));
    const held = new Set(rows.filter((t) => isEngineCategory(t.category) || t.category === PACKS_CATEGORY).map((t) => t.hash.toLowerCase()));
    const todo = titles
      .filter((t) => t.id > r!.after && t.monitored !== false && hasNoFile(r!.kind, t) && this.d.diskOf(t.path ?? '') === 'main')
      .sort((a, b) => a.id - b.id)
      .slice(0, REPOINT_PER_LOOK);
    for (const t of todo) {
      const out = await this.one(c, r.kind, list, t, queued, held).catch((err) => {
        this.d.log(`Placement: re-point waits (${err instanceof Error ? err.message : String(err)})`);
        return 'stop' as const;
      });
      if (out === 'stop' || out === 'closed') return;
      // The cursor after each title (rule 1): a restart goes on from the next one.
      const cur = this.d.state.get<RepointRecord>(REPOINT_KEY)!;
      const moved = out.startsWith('moved:') ? { ...cur.moved, [out.slice(6)]: (cur.moved[out.slice(6)] ?? 0) + 1 } : cur.moved;
      this.d.state.set(REPOINT_KEY, { ...cur, after: t.id, moved, left: cur.left + (out === 'left' ? 1 : 0) });
    }
    if (todo.length < REPOINT_PER_LOOK) {
      const cur = this.d.state.get<RepointRecord>(REPOINT_KEY)!;
      if (cur.kind === 'movie') this.d.state.set(REPOINT_KEY, { ...cur, kind: 'tv', after: 0 });
      else {
        this.d.state.set(REPOINT_KEY, { ...cur, phase: 'done', doneAt: this.now() });
        this.d.log(`Placement: re-point done (${Object.entries(cur.moved).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing moved'}; ${cur.left} left where they were)`);
      }
    }
  }

  /** One title: read again, nothing in flight, placed, then path and tag in one PUT. */
  private async one(c: Arr, kind: 'movie' | 'tv', list: string, t: Title, queued: Set<number>, held: Set<string>): Promise<string> {
    if (queued.has(t.id)) return 'left';
    type Hist = { eventType?: string; downloadId?: string };
    const h = await c.get<Hist[] | { records?: Hist[] }>(kind === 'movie' ? `/history/movie?movieId=${t.id}` : `/history/series?seriesId=${t.id}`, 30_000);
    const hist = Array.isArray(h) ? h : (h?.records ?? null);
    if (!hist) throw new Error('the history did not come');
    const settled = new Set(hist.filter((x) => /imported|failed|ignored/i.test(x.eventType ?? '') && x.downloadId).map((x) => x.downloadId!.toLowerCase()));
    if (hist.some((x) => x.eventType === 'grabbed' && x.downloadId && held.has(x.downloadId.toLowerCase()) && !settled.has(x.downloadId.toLowerCase()))) return 'left';
    if (!this.isOpen()) return 'closed';
    const home = await this.d.place(kind);
    // Read again after the placement (rule 3): closed meanwhile, its answer is no stage (b) placement.
    if (!this.isOpen()) return 'closed';
    const disk = this.d.diskOf(home.root);
    if (!disk || disk === 'main') {
      home.settle?.(t.id);
      return 'moved:main';
    }
    // Read again right before the PUT (rule 3): a file that came meanwhile keeps it where it is.
    const fresh = await c.get<Title>(`${list}/${t.id}`, 30_000);
    if (!hasNoFile(kind, fresh) || fresh.path !== t.path) return 'left';
    const labels = await c.get<{ id: number; label: string }[]>('/tag', 30_000);
    const ours = new Set(labels.filter((x) => /^(disk|park)-/i.test(x.label)).map((x) => x.id));
    const tag = home.tag ? await tagId(c, home.tag) : null;
    const tags = [...(fresh.tags ?? []).filter((x) => !ours.has(x)), ...(tag == null ? [] : [tag])];
    const newPath = path.posix.join(home.root, path.posix.basename(fresh.path ?? ''));
    await c.put(`${list}/${t.id}?moveFiles=false`, { ...fresh, path: newPath, rootFolderPath: home.root, tags });
    home.settle?.(t.id);
    return `moved:${disk}`;
  }
}

/** The report's line. */
export function repointWords(r: RepointRecord | null): string {
  if (!r) return 'Re-point: not begun';
  const moved = Object.entries(r.moved).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  return r.phase === 'done' ? `Re-point: done ${new Date(r.doneAt ?? r.since).toISOString().slice(0, 16)}Z (homed: ${moved}; left: ${r.left})` : `Re-point: running since ${new Date(r.since).toISOString().slice(0, 16)}Z, ${r.kind === 'movie' ? 'films' : 'shows'} after #${r.after} (homed: ${moved}; left: ${r.left})`;
}
