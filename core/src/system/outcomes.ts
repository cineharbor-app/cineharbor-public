/**
 * "What happened last time" lines on the cards (the last test of a TV, the last order to an Apple TV, how a setup
 * ended, ...): each is shown for a day after it ended, and the owner can dismiss one sooner. The dismissals are kept
 * here, in Core, so a line he dismissed stays gone after a restart and on his other device (Nov 26: week-old results
 * stood on the cards). docs/STATE-MACHINES.md "Past outcomes on the cards".
 *
 * An outcome is named by a fixed id of its card and thing (`atv-act:<box>`, `selftest:<screen>`) and the time it
 * ended (`at`, Core's clock). Dismissing it keeps that time: every outcome of the id that ended at or before it is
 * dismissed, and the next one (a newer `at`) is shown again. Nothing else is changed: the records the lines are read
 * from stay as they were, for the report and for what Core does next.
 */

/** How long an ended outcome is shown on a card (the page's `OUTCOME_SHOWN_MS` is the same). */
export const OUTCOME_SHOWN_MS = 24 * 3_600_000;
const KEY = 'outcomes.dismissed';
/** Kept a day longer than shown: after that the line is gone by its age anyway. */
const KEEP_MS = OUTCOME_SHOWN_MS + 24 * 3_600_000;
/** A bound, so a page gone wrong cannot fill the store. */
const MAX = 300;
const ID = /^[a-z][a-z0-9-]*:[^\s]{1,160}$/i;

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
export type Dismissed = Record<string, number>;

export class Outcomes {
  constructor(
    private state: Store,
    private now: () => number = Date.now,
  ) {}

  /** The dismissed outcomes still worth knowing (younger than a day and a bit). */
  list(): Dismissed {
    const raw = this.state.get<Dismissed>(KEY);
    const now = this.now();
    const out: Dismissed = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [id, at] of Object.entries(raw)) if (typeof at === 'number' && Number.isFinite(at) && now - at < KEEP_MS) out[id] = at;
    return out;
  }

  /**
   * The owner's "x" on a line. Saved at once; a second tap, or the same tap from his other device, changes nothing.
   * An older time never takes the place of a newer one (a late tap on a line a newer outcome has replaced).
   */
  dismiss(id: unknown, at: unknown): { ok: true } | { ok: false; error: 'bad_id' | 'bad_at' } {
    if (typeof id !== 'string' || !ID.test(id)) return { ok: false, error: 'bad_id' };
    const now = this.now();
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || at > now + 3_600_000) return { ok: false, error: 'bad_at' };
    const kept = this.list();
    if ((kept[id] ?? -1) >= at) return { ok: true };
    if (now - at >= KEEP_MS) return { ok: true };
    kept[id] = at;
    const ids = Object.keys(kept);
    if (ids.length > MAX) for (const old of ids.sort((a, b) => kept[a] - kept[b]).slice(0, ids.length - MAX)) delete kept[old];
    this.state.set(KEY, kept);
    return { ok: true };
  }
}

/** For State now and the report: how many lines the owner dismissed in the last day or so. */
export const outcomesLine = (o: Outcomes): string => `dismissed outcome lines kept: ${Object.keys(o.list()).length}`;
