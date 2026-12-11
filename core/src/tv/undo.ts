/**
 * Undo of a play on a TV (the owner's design, 26 November 2026): the play starts at once, as it always did; for 10
 * seconds the page shows "Playing on <TV> · Undo". Undo stops the play there, turns the TV off again when the play
 * turned it on, and puts back what Plex kept for the title (its place, watched or not) as it was before the tap.
 *
 * Each play order gets a record, saved before the play goes out (rule 1): the device, the title, Plex's place and
 * count of views read just before, and (once known) whether the play had to turn the TV on and the player it went
 * to. Undo is a saved phase that runs in the background (rule 8) and is carried on after a restart; a second tap,
 * or one from another device, joins it (rule 4). How a play is stopped and a TV turned off is each way's own
 * (`way`): the LG TVs' (routes/tv.ts), the Apple TVs' (routes/appletv.ts), AirPlay's and Google Cast's.
 */
import { randomBytes } from 'node:crypto';
import type { StateStore } from '../discovery/candidates.ts';

/** How long the page offers Undo after the play was answered. */
export const UNDO_MS = 10_000;
/** A tap on Undo at second 9.9 still travels to Core: taken this much after the 10 seconds. */
export const UNDO_GRACE_MS = 5_000;
/** How long an ended record is kept (the page asks how it ended; the report reads it). */
const KEEP_MS = 30 * 60_000;
const KEY = 'tv.undo';

export type UndoKind = 'tv' | 'atv' | 'air' | 'cast';
/** What Plex keeps for a title: its place and its count of views. */
export type PlexMark = { viewOffsetMs: number; viewCount: number };
export type Stopped = 'yes' | 'no' | 'nothing_playing' | 'newer_play';
export type TurnedOff = 'yes' | 'no' | 'not_needed' | 'cannot';
export type PlexBack = 'put_back' | 'nothing_to_put_back' | 'not_put_back' | 'not_known' | 'newer_play';
export type UndoEnd = { stopped: Stopped; off: TurnedOff; plex: PlexBack };

export type UndoRec = {
  id: string;
  kind: UndoKind;
  /** The device as its way names it (`lg:<id>` / `plex:<player>`, a box's mark, a Cast device's mark). */
  target: string;
  ratingKey: string;
  /** When the play was asked. */
  at: number;
  /** Until when Undo is taken; set when the page was answered (no answer, no bar, no Undo). */
  until?: number;
  /** Plex's mark of the title right before the tap; null: Plex did not answer in time. */
  before: PlexMark | null;
  /** Whether the play turned the device (or its TV) on; null: not known yet. */
  wasOff: boolean | null;
  /** The Plex player the play went to (LG and Plex players), once known. */
  player?: string;
  phase: 'open' | 'undoing' | 'done';
  end?: UndoEnd;
  endedAt?: number;
};

/** One way's stop: stops the play on the device and turns it off when `rec.wasOff` (or what it learns says so). */
export type UndoWay = (rec: UndoRec, log: (m: string) => void) => Promise<{ stopped: Stopped; off: TurnedOff }>;

export type UndoDeps = {
  state: StateStore;
  plex: {
    mark: (ratingKey: string) => Promise<PlexMark | null>;
    /** Plex's place for the title (`/:/progress`). */
    setOffset: (ratingKey: string, ms: number) => Promise<boolean>;
    /** Unwatched, with no place (`/:/unscrobble`). */
    unwatched: (ratingKey: string) => Promise<boolean>;
  };
  log?: (m: string) => void;
  now?: () => number;
  /** After the stop, the wait for the play's last report to Plex, before its place is put back. */
  settleMs?: number;
  /** The read of Plex's mark before a play: never holds the play up longer than this. */
  markMs?: number;
  /** Each way's stop is given this long at most (a TV still turning on ends its play within 3 minutes). */
  stopMs?: number;
};

const within = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((r) => (t = setTimeout(() => r(fallback), ms)))]).finally(() => clearTimeout(t));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class PlayUndo {
  /** The one instance, for the routes of every way. */
  static instance: PlayUndo | null = null;
  private ways = new Map<UndoKind, UndoWay>();
  private running = new Map<string, Promise<void>>();
  private now: () => number;
  private log: (m: string) => void;
  constructor(private d: UndoDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? (() => {});
  }

  /** A way's stop, given by the routes of that way. */
  way(kind: UndoKind, stop: UndoWay): void {
    this.ways.set(kind, stop);
  }

  private all(): Record<string, UndoRec> {
    const all = this.d.state.get<Record<string, UndoRec>>(KEY);
    return all && typeof all === 'object' ? all : {};
  }
  private save(rec: UndoRec): void {
    const now = this.now();
    const all = { ...this.all(), [rec.id]: rec };
    // Old records go: an open one past its window, an ended one after half an hour.
    for (const [k, r] of Object.entries(all)) if (k !== rec.id && r.phase !== 'undoing' && now - (r.endedAt ?? r.until ?? r.at) > KEEP_MS) delete all[k];
    this.d.state.set(KEY, all);
  }
  get(id: string): UndoRec | null {
    return this.all()[id] ?? null;
  }

  /**
   * Right before a play goes out: Plex's mark of the title is read (2 s at most: the play is never held up longer),
   * and the record saved. Returns its id. Never throws: a record that could not be saved means no Undo, not no play.
   */
  async begin(kind: UndoKind, target: string, ratingKey: string, wasOff: boolean | null = null): Promise<string | null> {
    const before = await within(this.d.plex.mark(ratingKey), this.d.markMs ?? 2000, null);
    const rec: UndoRec = { id: randomBytes(8).toString('hex'), kind, target, ratingKey, at: this.now(), before, wasOff, phase: 'open' };
    try {
      this.save(rec);
      return rec.id;
    } catch {
      return null;
    }
  }

  /** The page was answered that the play is on its way: Undo is offered from now for 10 seconds. */
  opened(id: string | null): { id: string; ms: number } | null {
    const rec = id ? this.get(id) : null;
    if (!rec || rec.phase !== 'open') return null;
    try {
      this.save({ ...rec, until: this.now() + UNDO_MS + UNDO_GRACE_MS });
    } catch {
      return null;
    }
    return { id: rec.id, ms: UNDO_MS };
  }

  /** What the play learnt on its way (it turned the TV on; the player it went to), saved for an Undo after a restart. */
  note(id: string | null, patch: { wasOff?: boolean; player?: string }): void {
    const rec = id ? this.get(id) : null;
    if (!rec) return;
    try {
      this.save({ ...rec, ...(patch.wasOff ? { wasOff: true } : patch.wasOff === false && rec.wasOff === null ? { wasOff: false } : {}), ...(patch.player ? { player: patch.player } : {}) });
    } catch {
      /* an Undo then knows less: it still stops */
    }
  }

  /** The owner's Undo. Answers at once; the work runs behind the saved phase `undoing`. */
  undo(id: string): { ok: true; phase: UndoRec['phase']; end?: UndoEnd } | { ok: false; error: 'not_found' | 'too_late' | 'store_failed' } {
    const rec = this.get(id);
    if (!rec) return { ok: false, error: 'not_found' };
    // A second tap, or one from another device: the first one's run.
    if (rec.phase !== 'open') return { ok: true, phase: rec.phase, ...(rec.end ? { end: rec.end } : {}) };
    if (!rec.until || this.now() > rec.until) return { ok: false, error: 'too_late' };
    try {
      this.save({ ...rec, phase: 'undoing' });
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    this.log(`Undo: asked for a play on ${rec.kind} ${rec.target.slice(0, 12)} (key ${rec.ratingKey}), ${Math.round((this.now() - rec.at) / 1000)} s after it`);
    this.start(id);
    return { ok: true, phase: 'undoing' };
  }

  /** After a restart: an Undo that was running is carried on (stopping twice and putting back twice do no harm). */
  recover(): void {
    for (const r of Object.values(this.all())) if (r.phase === 'undoing') this.start(r.id);
  }

  /** Every run ends: resolves once no Undo is running (tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()]);
  }

  private start(id: string): void {
    if (this.running.has(id)) return;
    const run = this.run(id)
      .catch((err) => this.log(`Undo failed: ${err instanceof Error ? err.message : err}`))
      .finally(() => this.running.delete(id));
    this.running.set(id, run);
  }

  /** A play asked later than this one on the same device, or of the same title anywhere. */
  private newer(rec: UndoRec, same: (r: UndoRec) => boolean): boolean {
    return Object.values(this.all()).some((r) => r.id !== rec.id && r.at > rec.at && same(r));
  }

  private async run(id: string): Promise<void> {
    const rec = this.get(id);
    if (!rec || rec.phase !== 'undoing') return;
    let stop: { stopped: Stopped; off: TurnedOff };
    // Another play was asked on this device since: it owns the device now; this Undo leaves it alone.
    if (this.newer(rec, (r) => r.kind === rec.kind && r.target === rec.target)) stop = { stopped: 'newer_play', off: 'not_needed' };
    else {
      const way = this.ways.get(rec.kind);
      stop = way ? await within(way(rec, this.log), this.d.stopMs ?? 200_000, { stopped: 'no' as Stopped, off: 'no' as TurnedOff }) : { stopped: 'no', off: 'no' };
    }
    const plex = await this.putBack(rec);
    // Read again after the waits (rule 3): written only on this very record.
    const now = this.get(id);
    if (!now) return;
    const end: UndoEnd = { ...stop, plex };
    this.save({ ...now, phase: 'done', end, endedAt: this.now() });
    this.log(`Undo: ${rec.kind} ${rec.target.slice(0, 12)} (key ${rec.ratingKey}): stopped ${end.stopped}, turned off ${end.off}, Plex ${end.plex.replace(/_/g, ' ')}`);
  }

  /**
   * Plex's mark of the title put back as it was before the tap. A title unwatched before is made unwatched again,
   * then given its old place; a title watched before gets its old place back, and its count of views is never
   * lowered (Plex has no way to): if it went up, that is said. Every change is read back before it is called done.
   */
  private async putBack(rec: UndoRec): Promise<PlexBack> {
    const before = rec.before;
    if (!before) return 'not_known';
    // The same title asked again since (here or elsewhere): its place belongs to that play now.
    if (this.newer(rec, (r) => r.ratingKey === rec.ratingKey)) return 'newer_play';
    // The play's last report to Plex (as it stops) must land before the old place is written over it.
    await sleep(this.d.settleMs ?? 4000);
    const lim = 10_000;
    const now = await within(this.d.plex.mark(rec.ratingKey), lim, null);
    if (!now) return 'not_known';
    const same = (a: PlexMark) => Math.abs(a.viewOffsetMs - before.viewOffsetMs) < 5000 && a.viewCount === before.viewCount;
    if (same(now)) return 'nothing_to_put_back';
    if (before.viewCount === 0) {
      await within(this.d.plex.unwatched(rec.ratingKey), lim, false);
      if (before.viewOffsetMs) await within(this.d.plex.setOffset(rec.ratingKey, before.viewOffsetMs), lim, false);
    } else if (before.viewOffsetMs && Math.abs(now.viewOffsetMs - before.viewOffsetMs) >= 5000) {
      await within(this.d.plex.setOffset(rec.ratingKey, before.viewOffsetMs), lim, false);
    }
    const after = await within(this.d.plex.mark(rec.ratingKey), lim, null);
    return after ? (same(after) ? 'put_back' : 'not_put_back') : 'not_known';
  }

  /** For the page: how an Undo is going, or ended. */
  view(id: string): { phase: UndoRec['phase']; end?: UndoEnd } | null {
    const rec = this.get(id);
    return rec ? { phase: rec.phase, ...(rec.end ? { end: rec.end } : {}) } : null;
  }

  /** For "State now" and the report: the records of the last half hour, in fixed words. */
  lines(): string[] {
    const now = this.now();
    return Object.values(this.all())
      .sort((a, b) => a.at - b.at)
      .map((r) => `${new Date(r.at).toISOString()} ${r.kind} ${r.target.slice(0, 12)} key ${r.ratingKey}: ${r.phase}${r.end ? ` (stopped ${r.end.stopped}, off ${r.end.off}, Plex ${r.end.plex})` : r.phase === 'open' ? (r.until && now <= r.until ? ' (Undo offered)' : ' (not undone)') : ''}`);
  }
}

/** Whether a device was asleep right before a tap, by a power reading no older than 5 minutes; null: not known. */
export function asleepBefore(power: { at: number; state: string } | null | undefined, now: number): boolean | null {
  if (!power || now - power.at > 5 * 60_000) return null;
  return power.state === 'asleep' ? true : power.state === 'awake' ? false : null;
}

/** The Undo of a play answered "on its way", for the answer's body: `{ undo: { id, ms } }`, or nothing. */
export const undoOf = (u: PlayUndo | null, id: string | null): { undo?: { id: string; ms: number } } => {
  const o = u?.opened(id) ?? null;
  return o ? { undo: o } : {};
};
