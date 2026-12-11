/**
 * "What happened last time" lines on the cards (core/src/system/outcomes.ts): an ended outcome is shown for a day,
 * and the owner can dismiss it sooner; the dismissals are kept in Core, so they hold on every device and after a
 * restart. No React, so a test can run it.
 */

/** How long an ended outcome is shown (Core's `OUTCOME_SHOWN_MS` is the same; Core's answer says it too). */
export const OUTCOME_SHOWN_MS = 24 * 3_600_000;

/** A TV the self-test turned on is offered "Turn it off" for an hour after the test (Core refuses it after that too). */
export const WOKE_OFFER_MS = 3_600_000;

/** Each dismissed outcome's id with the time of the newest one dismissed (Core's clock). */
export type Dismissed = Record<string, number>;

/**
 * Whether the outcome `id` that ended at `at` is still shown at `now` (Core's clock): younger than a day, and not
 * dismissed. With no time it cannot age, and is shown. `dismissed` null: Core's list is not read yet (shown; it goes
 * on the next read if it was dismissed).
 */
export function outcomeShown(id: string, at: number | null | undefined, now: number, dismissed: Dismissed | null, shownMs = OUTCOME_SHOWN_MS): boolean {
  if (typeof at !== 'number' || !Number.isFinite(at)) return true;
  if (now - at >= shownMs) return false;
  const d = dismissed?.[id];
  return !(typeof d === 'number' && d >= at);
}
