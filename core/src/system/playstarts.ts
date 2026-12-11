/**
 * Play starts, per disk, and Main's play-start baseline (docs 6.23; the disk placement plan's M1, design 9.2).
 *
 * Measuring only. Before any download is born on another disk than Main, the time a play takes to show its picture is
 * measured on Main, and kept as Main's baseline: later stages compare every disk's play starts with it ("starts as fast
 * as today"). Nothing here acts on anything: it reads Plex's session list (a local request, it reads no disk) and
 * writes rows of its own table.
 *
 * How a start is timed. A light look at `/status/sessions` every 5 s; a video session that the last look did not list
 * is a new play. From then it is looked at every 2 s for up to 90 s: the moment its position (`viewOffset`) first
 * moves is the picture. The wait stored is from the last look that did not list it to that moment: an upper bound (the
 * play began after that look; a player reports its position only every few seconds). The same instrument times every
 * disk, so the comparison holds. (The viewing round, every 30 s, is too slow to time a start: by its look most plays
 * have long shown their picture.) A look that fails tells nothing: the next good look only sets what is listed, and
 * starts no timing (its sessions may be minutes old). A start being timed when Core restarts is not stored.
 */
import type { Db } from '../db.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { playingFiles } from '../plex/playingfiles.ts';
import { plexQuitOnPurpose } from './viewing.ts';
import { DAY_MS, STAGE_CLOCK } from './stageclock.ts';

// The table `play_starts` is made by a migration in db.ts (PLAY_STARTS_DDL there).

export const LOOK_EVERY_MS = 5_000;
export const SAMPLE_EVERY_MS = 2_000;
export const SAMPLE_FOR_MS = 90_000;
/** One look's answer is waited for this long; then it counts as failed. */
export const LOOK_LIMIT_MS = 10_000;
/** State now marks a look that has not ended for this long (the instrument stopped). */
export const LOOK_STALE_MS = 10 * 60_000;
export const BASELINE_KEY = 'baselines';

export type Baseline = { closedAt: number; from: number; to: number; n: number; medianMs: number; worstMs: number; halvesMs: [number, number] };
type Track = { key: string; ratingKey: string; kind: string; at: number; seenAt: number; o0: number; movedAt: number | null; buffering: boolean; stalls: number; excluded: string | null };
type Seen = { ratingKey: string; kind: string; state: string; offset: number };
export type Roots = { main: string | null; extra: { slug: string; root: string }[] };

const VIDEO = new Set(['movie', 'episode', 'clip']);
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** The disk a file on the Mac is on: 'main', a library disk's slug, or 'other'. */
export function diskOfFile(file: string, roots: Roots): string {
  const under = (root: string | null) => !!root && (file === root || file.startsWith(`${root.replace(/\/+$/, '')}/`));
  // The longest root first: a library disk mounted under another's folder is still its own.
  const extra = [...roots.extra].sort((a, b) => b.root.length - a.root.length).find((x) => under(x.root));
  if (extra) return extra.slug;
  return under(roots.main) ? 'main' : 'other';
}

/** The report's own label of a disk (L6): Main, then "disk N" by the library disks' order, as the disks list says it. */
export function diskLabel(disk: string | null, roots: Pick<Roots, 'extra'>): string {
  if (disk === null) return 'not known';
  if (disk === 'main') return 'Main';
  if (disk === 'other') return 'outside the library';
  const n = roots.extra.findIndex((x) => x.slug === disk);
  return n >= 0 ? `disk ${n + 2}` : 'a disk no longer in the list';
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/** Where Main's baseline is: stored, or how far its samples are. */
export type BaselineNow = { stored: Baseline | null; from: number | null; n: number; halvesMs: [number, number] | null };

/** The counted play starts on Main: after the switch to the new Main, nothing left out, a picture seen. */
function baselineRows(db: Db, get: <T>(k: string) => T | null): { at: number; wait_ms: number }[] {
  const mig = get<{ phase?: string; finishedAt?: string }>('migrate');
  // Before the library's switch "Main" was another drive: a finished move's time is where the baseline may begin.
  const since = mig?.phase === 'done' && mig.finishedAt ? Date.parse(mig.finishedAt) || 0 : 0;
  return db.prepare(`SELECT at, wait_ms FROM play_starts WHERE disk = 'main' AND excluded IS NULL AND outcome = 'started' AND wait_ms IS NOT NULL AND at >= ? ORDER BY at, id`).all(since) as { at: number; wait_ms: number }[];
}

export function baselineNow(db: Db, get: <T>(k: string) => T | null): BaselineNow {
  const stored = get<{ mainPlayStart?: Baseline }>(BASELINE_KEY)?.mainPlayStart ?? null;
  const rows = baselineRows(db, get);
  const half = Math.floor(rows.length / 2);
  const halvesMs: [number, number] | null = rows.length >= 2 ? [median(rows.slice(0, half).map((r) => r.wait_ms)), median(rows.slice(half).map((r) => r.wait_ms))] : null;
  return { stored, from: rows[0]?.at ?? null, n: rows.length, halvesMs };
}

/**
 * Closes Main's baseline when it has its days, its starts, and halves that agree; else it goes on (extended day by
 * day, by itself). Once stored it is never changed or pruned: the later stages compare with it.
 */
export function maybeCloseBaseline(db: Db, state: Pick<StateStore, 'get' | 'set'>, now: number): Baseline | null {
  const b = baselineNow(db, (k) => state.get(k));
  if (b.stored) return b.stored;
  if (b.from === null || now - b.from < STAGE_CLOCK.baselineDays * DAY_MS || b.n < STAGE_CLOCK.baselineStarts || !b.halvesMs) return null;
  if (Math.abs(b.halvesMs[0] - b.halvesMs[1]) > STAGE_CLOCK.baselineHalvesMs) return null;
  const waits = baselineRows(db, (k) => state.get(k)).map((r) => r.wait_ms);
  const closed: Baseline = { closedAt: now, from: b.from, to: now, n: b.n, medianMs: median(waits), worstMs: Math.max(...waits), halvesMs: b.halvesMs };
  state.set(BASELINE_KEY, { ...(state.get<Record<string, unknown>>(BASELINE_KEY) ?? {}), mainPlayStart: closed });
  return closed;
}

export type PlayStartsDeps = {
  db: Db;
  state: Pick<StateStore, 'get' | 'set'>;
  /** A Plex client, or null when Plex is not connected. */
  plex: () => { raw: <T>(path: string) => Promise<T> } | null;
  /** The library's roots on the Mac now (Settings). */
  roots: () => Roots;
  /** Why a play start now would not count for a baseline (a library copy, an Organize apply, a move), or null. */
  excluded: () => string | null;
  now?: () => number;
  log: (m: string) => void;
};

/** One disk's play starts over a span. */
export type DiskStarts = { disk: string | null; label: string; n: number; medianMs: number | null; worstMs: number | null; ended: number; notStarted: number; buffering: number; stalls: number; excluded: number };
export type PlayStartsNow = { since: number; lastLookEnd: number | null; looking: number | null; disks: DiskStarts[]; excludedBy: Record<string, number>; baseline: BaselineNow };

/** The play starts of the last `spanMs`, per disk (counted ones only in the median and the worst). */
export function startsPerDisk(db: Db, now: number, roots: Pick<Roots, 'extra'>, spanMs = 7 * DAY_MS): { disks: DiskStarts[]; excludedBy: Record<string, number> } {
  const rows = db.prepare('SELECT disk, wait_ms, buffering, stalls, outcome, excluded FROM play_starts WHERE at >= ? ORDER BY at, id').all(now - spanMs) as { disk: string | null; wait_ms: number | null; buffering: number; stalls: number; outcome: string; excluded: string | null }[];
  const by = new Map<string, typeof rows>();
  const excludedBy: Record<string, number> = {};
  for (const r of rows) {
    const k = r.disk ?? '';
    by.set(k, [...(by.get(k) ?? []), r]);
    if (r.excluded) excludedBy[r.excluded] = (excludedBy[r.excluded] ?? 0) + 1;
  }
  const order = (k: string) => (k === 'main' ? 0 : k === '' ? 99 : k === 'other' ? 98 : 1 + roots.extra.findIndex((x) => x.slug === k) + 50 * Number(!roots.extra.some((x) => x.slug === k)));
  const disks = [...by.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]))
    .map(([k, rs]) => {
      const waits = rs.filter((r) => r.outcome === 'started' && r.wait_ms !== null && !r.excluded).map((r) => r.wait_ms!);
      const disk = k === '' ? null : k;
      return {
        disk,
        label: diskLabel(disk, roots),
        n: rs.length,
        medianMs: waits.length ? median(waits) : null,
        worstMs: waits.length ? Math.max(...waits) : null,
        ended: rs.filter((r) => r.outcome === 'ended').length,
        notStarted: rs.filter((r) => r.outcome === 'not-started').length,
        buffering: rs.filter((r) => r.buffering).length,
        stalls: rs.reduce((n, r) => n + r.stalls, 0),
        excluded: rs.filter((r) => r.excluded).length,
      };
    });
  return { disks, excludedBy };
}

export class PlayStarts {
  private tracks = new Map<string, Track>();
  /** What the last good look listed, and when (null: no good look yet, or the last one failed). */
  private prev: Set<string> | null = null;
  private prevAt = 0;
  private looking: number | null = null;
  private lastLookEnd: number | null = null;
  private readonly since: number;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private d: PlayStartsDeps) {
    this.since = this.now();
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** One look (one GET of the session list). One at a time: a look asked while one runs is skipped. */
  async look(): Promise<void> {
    if (this.looking !== null) return;
    this.looking = this.now();
    try {
      await this.lookOnce();
    } finally {
      this.looking = null;
      this.lastLookEnd = this.now();
    }
  }

  private async lookOnce() {
    const plex = this.d.plex();
    if (!plex || plexQuitOnPurpose((k) => this.d.state.get(k))) {
      // Nobody can play: what was being timed is dropped (not stored: nothing is known of it).
      this.tracks.clear();
      this.prev = null;
      return;
    }
    let answer: unknown;
    let timer: NodeJS.Timeout | undefined;
    try {
      answer = await Promise.race([plex.raw<unknown>('/status/sessions'), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), LOOK_LIMIT_MS)))]).finally(() => clearTimeout(timer));
    } catch {
      this.prev = null;
      return;
    }
    const box = isObject(answer) ? answer.MediaContainer : undefined;
    if (!isObject(box) || (box.Metadata !== undefined && !Array.isArray(box.Metadata))) {
      this.prev = null;
      return;
    }
    const t = this.now();
    const cur = new Map<string, Seen>();
    for (const m of (box.Metadata ?? []) as unknown[]) {
      if (!isObject(m) || !VIDEO.has(String(m.type ?? '')) || m.ratingKey == null) continue;
      const player = isObject(m.Player) ? m.Player : {};
      const state = String(player.state ?? '');
      if (state === 'stopped') continue;
      cur.set(`${String(player.machineIdentifier ?? '')}:${String(m.ratingKey)}`, { ratingKey: String(m.ratingKey), kind: String(m.type), state, offset: Number(m.viewOffset ?? 0) });
    }
    for (const tr of [...this.tracks.values()]) {
      const s = cur.get(tr.key);
      if (!s) {
        this.finish(tr, tr.movedAt === null ? 'ended' : 'started');
        continue;
      }
      if (tr.movedAt === null) {
        if (s.offset !== tr.o0) tr.movedAt = t;
        else if (s.state === 'buffering') tr.buffering = true;
      } else if (s.state === 'buffering') tr.stalls++;
      if (t - tr.seenAt >= SAMPLE_FOR_MS) this.finish(tr, tr.movedAt === null ? 'not-started' : 'started');
    }
    if (this.prev) {
      for (const [key, s] of cur) {
        if (this.prev.has(key) || this.tracks.has(key)) continue;
        this.tracks.set(key, { key, ratingKey: s.ratingKey, kind: s.kind, at: this.prevAt, seenAt: t, o0: s.offset, movedAt: null, buffering: s.state === 'buffering', stalls: 0, excluded: this.d.excluded() });
      }
    }
    this.prev = new Set(cur.keys());
    this.prevAt = t;
  }

  private finish(tr: Track, outcome: 'started' | 'ended' | 'not-started') {
    this.tracks.delete(tr.key);
    const excluded = tr.excluded ?? this.d.excluded();
    // Which disk: the title's file as Plex has it (a local request). Not awaited by the look; its failure stores "not known".
    const plex = this.d.plex();
    const files = plex ? playingFiles((p) => plex.raw(p), [tr.ratingKey]).catch(() => null) : Promise.resolve(null);
    void files
      .then((f) => {
        const disk = f?.length ? diskOfFile(f[0], this.d.roots()) : null;
        this.d.db
          .prepare('INSERT INTO play_starts (at, seen_at, wait_ms, disk, kind, buffering, stalls, outcome, excluded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(tr.at, tr.seenAt, tr.movedAt === null ? null : tr.movedAt - tr.at, disk, tr.kind, tr.buffering ? 1 : 0, tr.stalls, outcome, excluded);
        const closed = !this.d.state.get<{ mainPlayStart?: Baseline }>(BASELINE_KEY)?.mainPlayStart && maybeCloseBaseline(this.d.db, this.d.state, this.now());
        if (closed) this.d.log(`Play starts: Main's baseline is stored — median ${(closed.medianMs / 1000).toFixed(1)} s, worst ${(closed.worstMs / 1000).toFixed(1)} s, ${closed.n} starts`);
      })
      .catch((err) => this.d.log(`Play starts: a start could not be stored (${err instanceof Error ? err.message : String(err)})`));
  }

  /** For State now and the report. */
  summary(now = this.now()): PlayStartsNow {
    const roots = this.d.roots();
    return { since: this.since, lastLookEnd: this.lastLookEnd, looking: this.looking, ...startsPerDisk(this.d.db, now, roots), baseline: baselineNow(this.d.db, (k) => this.d.state.get(k)) };
  }

  /** Looks every 5 s, every 2 s while a start is being timed. Also closes a baseline whose last day passed with no play. */
  start(): () => void {
    const next = () => {
      if (this.stopped) return;
      this.timer = setTimeout(
        () =>
          void this.look()
            .then(() => {
              if (!this.d.state.get<{ mainPlayStart?: Baseline }>(BASELINE_KEY)?.mainPlayStart) maybeCloseBaseline(this.d.db, this.d.state, this.now());
            })
            .catch((err) => this.d.log(`Play starts: a look failed (${err instanceof Error ? err.message : String(err)})`))
            .finally(next),
        this.tracks.size ? SAMPLE_EVERY_MS : LOOK_EVERY_MS,
      );
      this.timer.unref();
    };
    next();
    return () => {
      this.stopped = true;
      if (this.timer) clearTimeout(this.timer);
    };
  }
}

/** The instance while Core runs (null in tests). */
export const playStarts: { instance: PlayStarts | null } = { instance: null };

const s1 = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Main's baseline in words. */
export function baselineWords(b: BaselineNow, now: number): string {
  if (b.stored) return `Main's baseline stored ${day(b.stored.closedAt)}: median ${s1(b.stored.medianMs)}, worst ${s1(b.stored.worstMs)}, ${b.stored.n} starts from ${day(b.stored.from)}`;
  if (b.from === null) return "Main's baseline: no counted play start yet";
  const days = Math.floor((now - b.from) / DAY_MS);
  const halves = b.halvesMs ? `, halves ${s1(b.halvesMs[0])} / ${s1(b.halvesMs[1])}` : '';
  // Past its days it goes on, day by day, until it has its starts and its halves agree: said as that, with what it
  // still waits for ("day 3 of 3" stood for ten days and told nobody why it did not close).
  if (days >= STAGE_CLOCK.baselineDays) {
    const waits = [
      b.n < STAGE_CLOCK.baselineStarts ? `${STAGE_CLOCK.baselineStarts - b.n} more start${STAGE_CLOCK.baselineStarts - b.n > 1 ? 's' : ''}` : '',
      !b.halvesMs ? (b.n >= STAGE_CLOCK.baselineStarts ? 'starts in both of its halves' : '') : Math.abs(b.halvesMs[0] - b.halvesMs[1]) > STAGE_CLOCK.baselineHalvesMs ? `its two halves to agree within ${s1(STAGE_CLOCK.baselineHalvesMs)}` : '',
    ].filter(Boolean);
    return `Main's baseline: collecting since ${day(b.from)} — its ${STAGE_CLOCK.baselineDays} days have passed${days > STAGE_CLOCK.baselineDays ? ` (${days} days now)` : ''}, ${b.n} of ${STAGE_CLOCK.baselineStarts} starts${halves}; ${waits.length ? `it still waits for ${waits.join(' and ')}` : 'it closes at the next look'}`;
  }
  return `Main's baseline: collecting since ${day(b.from)} — day ${Math.min(days, STAGE_CLOCK.baselineDays)} of ${STAGE_CLOCK.baselineDays}, ${b.n} of ${STAGE_CLOCK.baselineStarts} starts${halves} (closes when the halves are within ${s1(STAGE_CLOCK.baselineHalvesMs)})`;
}

/** State now's line: "Viewing guard" (play starts per disk, by role). Not running: no line. */
export function viewingGuardLine(p: PlayStartsNow | undefined, now: number, plexConnected?: boolean): { machine: string; state: string; since?: string; detail?: string; broken: string[] } | null {
  if (!p) return null;
  const broken: string[] = [];
  // The look runs every 5 s, each with a 10 s limit: one that has not ended for ten minutes means the instrument stopped.
  const lastEnd = p.lastLookEnd ?? p.since;
  if (plexConnected !== false && p.looking !== null && now - p.looking > LOOK_STALE_MS) broken.push(`the look at Plex's plays has not ended for ${Math.round((now - p.looking) / 60_000)} minutes`);
  else if (plexConnected !== false && p.looking === null && now - lastEnd > LOOK_STALE_MS) broken.push(`no look at Plex's plays for ${Math.round((now - lastEnd) / 60_000)} minutes`);
  const counted = p.disks.map((x) => `${x.label} n=${x.n}${x.medianMs !== null ? `, median ${s1(x.medianMs)}, worst ${s1(x.worstMs)}` : ''}${x.ended ? `, ended before the picture ${x.ended}` : ''}${x.notStarted ? `, no picture in 90 s ${x.notStarted}` : ''}`);
  const left = Object.entries(p.excludedBy).map(([k, n]) => `${k} ${n}`);
  return {
    machine: 'Viewing guard',
    state: counted.length ? `play starts (7 d): ${counted.join('; ')}` : 'play starts (7 d): none seen',
    detail: [baselineWords(p.baseline, now), left.length ? `left out of the baseline (7 d): ${left.join(', ')}` : ''].filter(Boolean).join('; '),
    broken,
  };
}

/** The report's section "Play starts (7 d)". */
export function playStartsSection(p: PlayStartsNow | undefined, now: number): string {
  if (!p) return '(not running)';
  const lines = p.disks.map(
    (x) =>
      `${x.label} n=${x.n}, median ${s1(x.medianMs)}, worst ${s1(x.worstMs)}, buffering before the picture: ${x.buffering}, buffering after start: ${x.stalls}, ended before the picture: ${x.ended}, no picture in 90 s: ${x.notStarted}, left out: ${x.excluded}`,
  );
  return [
    ...(lines.length ? lines : ['no play start seen in 7 days']),
    `Excluded spans (7 d): ${Object.entries(p.excludedBy).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`,
    baselineWords(p.baseline, now),
    `Timed from the last look that did not list the play (every ${LOOK_EVERY_MS / 1000} s) to the first move of its position (every ${SAMPLE_EVERY_MS / 1000} s, up to ${SAMPLE_FOR_MS / 1000} s): an upper bound.`,
  ].join('\n');
}
