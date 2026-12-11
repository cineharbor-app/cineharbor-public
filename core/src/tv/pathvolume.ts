/**
 * The mini player's volume for a play by Google Cast or AirPlay whose device reaches the screen through a path to an
 * LG TV (section 10.32), by the LG's own volume (cast-lgvol). The owner on 0.9.287: a Google TV Streamer's volume is
 * fixed ("Use a remote to adjust the volume"), so the mini player's buttons did nothing. Now each tap is one step on
 * that LG, mute is the LG's, and the level shown is the LG's own number (0 to 100), read back.
 *
 * Each step is the level asked outright (`setVolume` of the level ± 1), never "one up": a request sent again after a
 * lost answer then cannot move the volume twice (the check of 5be77c64). Taps of one path run one after the other,
 * each counted from the level the one before it left (quick taps add up); a tap given up on (past its limit, the
 * owner told the TV did not answer) is never sent later.
 *
 * Only while the LG shows the path's input (the same check as "Turn off the TV", `ScreenPaths.shows`): on another
 * input or app someone watches something else. The check takes seconds, so "shows our input" is held 10 s, renewed by
 * each tap and never past 30 s from the look, for that path as saved (its TV, input and switcher; a save forgets it);
 * taps at once share one look. Mute always looks again.
 */
export type LgVol = { level: number; muted: boolean };
export type VolAct = 'up' | 'down' | { mute: boolean };
export type VolError = 'not_here' | 'tv_shows_other' | 'tv_not_read' | 'tv_is_off' | 'tv_unreachable';
type Answer = { ok: true; volume: LgVol } | { ok: false; error: VolError };

export interface PathVolumeDeps {
  /** The LG TV of the player's path (by the path's key, `cast-…` / `atv-…`) and the path as saved (`sig`), or null. */
  pathOf: (key: string) => { tv: string; sig: string } | null;
  /** What the screen of the path shows now (ScreenPaths.shows). */
  shows: (key: string) => Promise<'input' | 'other' | 'off' | 'unknown'>;
  /** The LG's level set outright; the level read back (null: the TV did not take it). Nothing sent once `signal` is aborted. */
  set: (tv: string, level: number, signal: AbortSignal) => Promise<LgVol | null>;
  /** The LG's mute; the level read back (null: not taken). Nothing sent once `signal` is aborted. */
  mute: (tv: string, muted: boolean, signal: AbortSignal) => Promise<LgVol | null>;
  /** The LG's level now (null: no answer). */
  read: (tv: string) => Promise<LgVol | null>;
  now?: () => number;
}

/** A wait with its limit: past it, the fallback (rule 7). */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      () => (clearTimeout(t), resolve(fallback)),
    );
  });
}

export class PathVolume {
  limits = { showsMs: 12_000, tapMs: 20_000, readMs: 8000, holdMs: 10_000, holdMaxMs: 30_000, countOnMs: 5000, readEveryMs: 30_000 };
  /** "Shows our input", by path key and the path as saved: when it was looked at, and until when it holds. */
  private shown = new Map<string, { at: number; until: number }>();
  /** One look at what the screen shows per path at a time: taps at once share it. */
  private looking = new Map<string, Promise<'input' | 'other' | 'off' | 'unknown'>>();
  /** The taps of each path, one after the other. */
  private tail = new Map<string, Promise<unknown>>();
  /** The LG's level as last heard, by path key, when; and when it was last asked in the background. */
  private heard = new Map<string, { v: LgVol; at: number }>();
  private readAt = new Map<string, number>();
  private now: () => number;
  constructor(private d: PathVolumeDeps) {
    this.now = d.now ?? Date.now;
  }

  has(key: string): boolean {
    return this.d.pathOf(key) !== null;
  }
  /** The LG's level as last heard (null: not yet). */
  level(key: string): LgVol | null {
    return this.heard.get(key)?.v ?? null;
  }
  /** Asks the LG's level in the background, at most once in 30 s, for the mini player's number. */
  refresh(key: string): void {
    const path = this.d.pathOf(key);
    if (!path || this.now() - (this.readAt.get(key) ?? -Infinity) < this.limits.readEveryMs) return;
    this.readAt.set(key, this.now());
    within(this.d.read(path.tv), this.limits.readMs, null)
      .then((v) => {
        // Rule 3: the path may have been saved anew while the TV was asked.
        if (v && this.d.pathOf(key)?.sig === path.sig) this.heard.set(key, { v, at: this.now() });
      })
      .catch(() => {});
  }

  async act(key: string, act: VolAct): Promise<Answer> {
    if (!this.d.pathOf(key)) return { ok: false, error: 'not_here' };
    const stop = new AbortController();
    const prev = this.tail.get(key) ?? Promise.resolve();
    const mine = prev.then(() => this.run(key, act, stop.signal));
    const done = mine.catch(() => null);
    this.tail.set(key, done);
    void done.then(() => this.tail.get(key) === done && this.tail.delete(key));
    // Past its limit the owner is told the TV did not answer, and this tap is never sent after that.
    const r = await within(mine, this.limits.tapMs, null);
    if (r) return r;
    stop.abort();
    return { ok: false, error: 'tv_unreachable' };
  }

  private async run(key: string, act: VolAct, signal: AbortSignal): Promise<Answer> {
    const path = this.d.pathOf(key);
    if (!path) return { ok: false, error: 'not_here' };
    if (signal.aborted) return { ok: false, error: 'tv_unreachable' };
    const held = `${key}|${path.sig}`;
    const h = this.shown.get(held);
    if (typeof act === 'object' || !h || h.until <= this.now()) {
      const s = await this.look(key, held);
      if (s !== 'input') {
        this.shown.delete(held);
        return { ok: false, error: s === 'other' ? 'tv_shows_other' : s === 'off' ? 'tv_is_off' : 'tv_not_read' };
      }
      this.shown.set(held, { at: this.now(), until: this.now() + this.limits.holdMs });
    } else h.until = Math.min(this.now() + this.limits.holdMs, h.at + this.limits.holdMaxMs);
    // Rule 3: the path may have been saved anew, or the tap given up on, while the TV was asked.
    if (signal.aborted) return { ok: false, error: 'tv_unreachable' };
    if (this.d.pathOf(key)?.sig !== path.sig) return { ok: false, error: 'not_here' };
    let v: LgVol | null;
    if (typeof act === 'object') v = await this.d.mute(path.tv, act.mute, signal).catch(() => null);
    else {
      // Counted from the level the tap before left, when that was a moment ago; else the TV's own, read now.
      const last = this.heard.get(key);
      const base = last && this.now() - last.at <= this.limits.countOnMs ? last.v : await within(this.d.read(path.tv), this.limits.readMs, null);
      if (!base || signal.aborted) return this.notTaken(held);
      v = await this.d.set(path.tv, Math.max(0, Math.min(100, base.level + (act === 'up' ? 1 : -1))), signal).catch(() => null);
    }
    if (!v) return this.notTaken(held);
    if (this.d.pathOf(key)?.sig === path.sig) this.heard.set(key, { v, at: this.now() });
    return { ok: true, volume: v };
  }
  /** Not taken: what the screen shows is looked at again next time. */
  private notTaken(held: string): Answer {
    this.shown.delete(held);
    return { ok: false, error: 'tv_unreachable' };
  }
  private look(key: string, held: string): Promise<'input' | 'other' | 'off' | 'unknown'> {
    const have = this.looking.get(held);
    if (have) return have;
    const p = within(this.d.shows(key), this.limits.showsMs, 'unknown' as const);
    this.looking.set(held, p);
    void p.then(() => this.looking.delete(held));
    return p;
  }
}
