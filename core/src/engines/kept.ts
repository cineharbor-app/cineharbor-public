// Whether an error says "no answer came" (a time limit, a connection not made in time): the same test as quick.ts.
import { noAnswer } from './quick.ts';
import { MAX_AGE_MS, type KeptDisk } from './keptdisk.ts';

/**
 * The last good answer of a page-loading route, kept in memory, so a page never sits grey waiting on a slow engine.
 *
 * On Nov 18 the engines' host was busy (122% CPU) and every page took two to five seconds to answer: Home's list,
 * Movies, Settings' VPN line stayed grey skeletons, although Core had answered the same questions a minute before.
 * The quick path (engines/quick.ts) already cuts a page's wait at five seconds; this cuts it at about one, when there
 * is something to show: a request is answered with the last good answer while ONE refresh runs in the background,
 * and the next look has the fresh one.
 *
 * - A request with a kept answer waits for its refresh only `fastMs` (one second); then it gets the kept answer.
 *   Kept answers older than `staleAfterMs` (or after a refresh that failed) are said as such (`stale`, `asOf`,
 *   `failed`): the page shows "Updating…" or "Could not update — showing what was known at …". A younger one is given
 *   as it is: every answer is a few seconds old anyway, and a line that blinks at every look says nothing.
 * - One refresh per route and key at a time (requests that come meanwhile share it), with a limit of its own.
 * - Rule 6: only an answer the route judges whole is kept. A refresh that got no answer (or a part of one) keeps the
 *   last good answer, and says the refresh failed: never an empty list from a silent engine. An engine that answered
 *   on its own terms (a refused connection, a "not found", engines stopped on purpose) is the answer: the kept one is
 *   dropped, so it is never shown over what the engine said (the rule of "silent only" in engines/quick.ts).
 * - The first request (nothing kept) waits for its refresh, which ends by the route's own limits.
 * - After the owner changed something (any request that is not a read, `changed()`), a kept answer from before is no
 *   longer given as the page's answer: the next request waits for a refresh begun after the change, as the first
 *   one does. A removed download must not come back on the page that removed it. Only if that refresh fails is the
 *   kept answer shown, said as old.
 *
 * Across a restart (engines/keptdisk.ts): the pages' own answers are also written to the data folder and brought back
 * at the start, said as from before the restart (`restarted`) until a refresh brings a fresh one; they follow the same
 * rules (the 1 s wait, a change makes them no answer). Nothing here acts: it is read by screens and said by State
 * now's line (`counts`).
 */

/** How long a request with a kept answer waits for the fresh one. */
export const FAST_MS = 1_000;
/** A kept answer older than this is said to be old ("Updating…") when it is given. */
export const STALE_AFTER_MS = 15_000;
/** A kept answer this young is given without asking again (two devices, a page and its card asking at once). */
export const QUIET_GAP_MS = 2_000;
/** A refresh's own limit (the routes' engine calls have shorter ones of their own: this is the last guard). */
export const FLIGHT_MS = 30_000;
/** How far back State now's counts reach. */
export const COUNT_WINDOW_MS = 60 * 60_000;
/** How many answers are kept in all (title pages each keep one: the oldest are let go). */
const MAX_ENTRIES = 200;

/**
 * What a route says of a fresh answer: `whole` (keep it, it is the page's answer), `silent` (a part got no answer:
 * the last whole one is better, when there is one), `own` (the engines' own state, e.g. stopped on purpose: it is the
 * answer, and nothing kept may stand over it).
 */
export type Judged = 'whole' | 'silent' | 'own';

/** An answer, and when it came from memory and is old: since when it is known, and whether the last refresh failed. */
export type Served<T> = { value: T; stale?: { asOf: number; failed: boolean; restarted?: boolean } };

type Outcome<T> = { kind: Judged; value?: T; err?: unknown; began: number };

type Entry<T> = {
  value?: T;
  /** When the build of `value` began (what it tells is true at least from then). */
  at: number;
  /** The change count when that build began. */
  change: number;
  /** The last refresh after `value` did not bring a whole answer. */
  failed: boolean;
  /** `value` was brought back from disk at the start: known before Core restarted. */
  restored?: boolean;
  flight?: { p: Promise<Outcome<T>>; change: number };
};

export type KeptLimits = { fastMs: number; staleAfterMs: number; quietGapMs: number; flightMs: number };

export class KeptAnswers {
  private entries = new Map<string, Entry<unknown>>();
  private change = 0;
  /** Per route: when a kept answer was given said as old, and when a refresh failed (the last hour). */
  private events = new Map<string, { stale: number[]; failed: number[] }>();
  readonly limits: KeptLimits;

  constructor(
    private now: () => number = Date.now,
    limits: Partial<KeptLimits> = {},
    /** Off: every request builds its own answer (routes built without a memory, as in most tests). */
    private off = false,
    /** Where the pages' answers are written, to be brought back after a restart (none: memory only). */
    private disk?: KeptDisk,
  ) {
    this.limits = { fastMs: FAST_MS, staleAfterMs: STALE_AFTER_MS, quietGapMs: QUIET_GAP_MS, flightMs: FLIGHT_MS, ...limits };
    if (disk && !off) {
      // What to write of a key, read when it is written (the newest whole answer, never one from before a change).
      disk.read = (k) => {
        const e = this.entries.get(k);
        return e && e.value !== undefined && e.change === this.change && !e.restored ? { value: e.value, at: e.at } : null;
      };
      // Before Core listens: no request can come meanwhile. The oldest first, so the least recently used go first.
      for (const r of disk.load()) this.entries.set(r.key, { value: r.value, at: r.at, change: this.change, failed: false, restored: true });
    }
  }

  /** The answers on disk, and what the start brought back (for State now). */
  diskSaid(): string | null {
    if (!this.disk) return null;
    const { files, bytes } = this.disk.size();
    return `${files} on disk (${Math.round(bytes / 1024)} KB), ${this.disk.stats.restored} brought back at the start`;
  }

  /** A memory that keeps nothing: each request asks for itself (for routes registered without one). */
  static none(): KeptAnswers {
    return new KeptAnswers(Date.now, {}, true);
  }

  /** The owner changed something: kept answers from before are not given as the page's answer any more. */
  changed(): void {
    this.change++;
    // Nor after a restart: what is on disk is from before the change.
    this.disk?.forget();
  }

  /**
   * The answer of `route` for `key`. `build` makes a fresh one (it asks the engines with the route's own limits);
   * `judge` says whether it is whole (see `Judged`). Throws what the build threw when there is nothing to show
   * instead (the first request, or an engine that answered with an error of its own).
   */
  async serve<T>(route: string, key: string, build: () => Promise<T>, judge: (v: T) => Judged = () => 'whole'): Promise<Served<T>> {
    if (this.off) return { value: await build() };
    const k = `${route} ${key}`;
    const entry = this.entry<T>(k);
    this.letGoIfTooOld(entry);
    const usable = entry.value !== undefined && entry.change === this.change;
    if (usable && this.now() - entry.at < this.limits.quietGapMs && !entry.failed && !entry.restored) return { value: entry.value as T };
    // A refresh begun before the owner's change tells nothing of after it: one begun after it is asked for.
    const flight = entry.flight && entry.flight.change === this.change ? entry.flight.p : this.refresh(k, route, build, judge);
    if (!usable) {
      // Nothing to show at once (the first look, or only an answer from before a change): wait for this refresh.
      return this.after(k, route, await flight);
    }
    let timer: NodeJS.Timeout | undefined;
    const soon = await Promise.race([flight, new Promise<null>((r) => (timer = setTimeout(() => r(null), this.limits.fastMs)))]).finally(() => clearTimeout(timer));
    if (soon) return this.after(k, route, soon);
    // Not in time: what is kept now (rule 3: read again after the wait, a refresh may have ended meanwhile).
    return this.keptAnswer(k, route) ?? this.after(k, route, await flight);
  }

  /** What a request gets once a refresh ended. */
  private after<T>(k: string, route: string, o: Outcome<T>): Served<T> {
    if (o.kind === 'whole') return { value: o.value as T };
    if (o.kind === 'silent') {
      const kept = this.keptAnswer<T>(k, route);
      if (kept) return kept;
    }
    // Nothing kept, or the engine's own answer: as the route made it (or its error).
    if (o.value !== undefined) return { value: o.value };
    throw o.err;
  }

  /**
   * An answer from before the restart that no refresh has replaced is let go at twelve hours old (the age it may be
   * brought back at, `MAX_AGE_MS`): the engines silent that long, the page says so rather than show it on.
   */
  private letGoIfTooOld(e: Entry<unknown>) {
    if (e.restored && e.value !== undefined && this.now() - e.at > MAX_AGE_MS) Object.assign(e, { value: undefined, restored: false });
  }

  /** The kept answer as it is given now, said as old when it is (and counted then). */
  private keptAnswer<T>(k: string, route: string): Served<T> | null {
    const e = this.entries.get(k) as Entry<T> | undefined;
    if (e) this.letGoIfTooOld(e);
    if (!e || e.value === undefined) return null;
    const old = e.failed || e.restored || e.change !== this.change || this.now() - e.at >= this.limits.staleAfterMs;
    if (!old) return { value: e.value };
    this.count(route, 'stale');
    return { value: e.value, stale: { asOf: e.at, failed: e.failed, ...(e.restored ? { restarted: true } : {}) } };
  }

  /** Starts the one refresh of this route and key. It always ends (its own limit) and never rejects. */
  private refresh<T>(k: string, route: string, build: () => Promise<T>, judge: (v: T) => Judged): Promise<Outcome<T>> {
    const began = this.now();
    const change = this.change;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<Outcome<T>>((r) => (timer = setTimeout(() => r({ kind: 'silent', err: Object.assign(new Error('engines_unavailable'), { name: 'TimeoutError', statusCode: 503 }), began }), this.limits.flightMs)));
    const asked: Promise<Outcome<T>> = (async () => build())().then(
      (value): Outcome<T> => {
        let kind: Judged = 'whole';
        try {
          kind = judge(value);
        } catch {
          kind = 'silent';
        }
        return { kind, value, began };
      },
      (err): Outcome<T> => ({ kind: noAnswer(err) ? 'silent' : 'own', err, began }),
    );
    // A build that ends after the limit: a whole answer newer than the kept one is still kept (for the next look).
    asked.then((o) => this.settle(k, route, o, change, true)).catch(() => {});
    const p = Promise.race([asked, limit]).finally(() => clearTimeout(timer));
    const flight = { p, change };
    this.entry<T>(k).flight = flight;
    void p
      .then((o) => {
        // Rule 3: the entry as it is now (another refresh may have ended, the entry may have been let go).
        const e = this.entries.get(k);
        if (e?.flight === flight) e.flight = undefined;
        if (o !== undefined) this.settle(k, route, o, change, false);
      })
      .catch(() => {});
    return p;
  }

  /** Keeps what a refresh brought. `late`: the build's own end (it may come after the limit already ended the flight). */
  private settle<T>(k: string, route: string, o: Outcome<T>, change: number, late: boolean) {
    const e = this.entries.get(k) as Entry<T> | undefined;
    if (!e) return;
    if (o.kind === 'whole') {
      // Only an answer begun after the one kept (two refreshes after a change can end in either order).
      if (e.value === undefined || o.began >= e.at) {
        Object.assign(e, { value: o.value, at: o.began, change, failed: false, restored: false });
        this.disk?.offer(k, route);
      }
      return;
    }
    if (late) return;
    if (o.kind === 'silent') {
      this.count(route, 'failed');
      // Only when the kept answer is not newer than this refresh (a whole answer may have come meanwhile).
      if (e.value !== undefined && e.at <= o.began) e.failed = true;
      return;
    }
    // The engine's own answer (refused, not found, stopped): nothing kept may be shown over it.
    if (e.at <= o.began) {
      Object.assign(e, { value: undefined, failed: false, restored: false });
      this.disk?.drop(k);
    }
  }

  private entry<T>(k: string): Entry<T> {
    let e = this.entries.get(k) as Entry<T> | undefined;
    if (e) {
      // The most recently used last: the oldest is let go first.
      this.entries.delete(k);
      this.entries.set(k, e as Entry<unknown>);
      return e;
    }
    e = { at: 0, change: this.change, failed: false };
    this.entries.set(k, e as Entry<unknown>);
    if (this.entries.size > MAX_ENTRIES) {
      for (const [key, old] of this.entries) {
        if (this.entries.size <= MAX_ENTRIES) break;
        if (!old.flight && key !== k) this.entries.delete(key);
      }
    }
    return e;
  }

  private count(route: string, what: 'stale' | 'failed') {
    const now = this.now();
    const ev = this.events.get(route) ?? { stale: [], failed: [] };
    this.events.set(route, ev);
    ev[what].push(now);
    // Old ones go (and a list never grows without end on a long bad hour).
    while (ev[what].length && (now - ev[what][0] > COUNT_WINDOW_MS || ev[what].length > 10_000)) ev[what].shift();
  }

  /** Per route, in the last hour: kept answers given said as old, and refreshes that failed. For State now. */
  counts(): { route: string; stale: number; failed: number }[] {
    const now = this.now();
    const out: { route: string; stale: number; failed: number }[] = [];
    for (const [route, ev] of this.events) {
      const stale = ev.stale.filter((t) => now - t <= COUNT_WINDOW_MS).length;
      const failed = ev.failed.filter((t) => now - t <= COUNT_WINDOW_MS).length;
      if (stale || failed) out.push({ route, stale, failed });
    }
    return out.sort((a, b) => a.route.localeCompare(b.route));
  }

  /** Counts from outside (a card that keeps its own last read, `QuietAll`): the same words in State now. */
  note(route: string, what: 'stale' | 'failed'): void {
    if (!this.off) this.count(route, what);
  }
}

/**
 * The marks of an answer given from memory, for the page: headers on every answer (a list stays a plain list), and
 * on an object the same in its body (`stale`, `asOf`, `updateFailed`, `restarted`).
 */
export function marked<T>(reply: { header: (k: string, v: string) => unknown }, s: Served<T>): T {
  if (!s.stale) return s.value;
  const asOf = new Date(s.stale.asOf).toISOString();
  reply.header('x-cineharbor-stale', '1');
  reply.header('x-cineharbor-as-of', asOf);
  if (s.stale.failed) reply.header('x-cineharbor-update-failed', '1');
  // Known before Core restarted (brought back from disk): the page says so.
  if (s.stale.restarted) reply.header('x-cineharbor-restarted', '1');
  if (s.value && typeof s.value === 'object' && !Array.isArray(s.value)) return { ...s.value, stale: true, asOf, ...(s.stale.failed ? { updateFailed: true } : {}), ...(s.stale.restarted ? { restarted: true } : {}) };
  return s.value;
}
