/**
 * The watcher's question "what does this player play", held back after Plex answered 500 for it.
 *
 * Core asks the server, and the server passes the question on to the player. A TV that is off stays in Plex's
 * list for a while. On Nov 15, with a TV off, one second of Plex's log held about 450 such questions from the
 * server to its own address, each answered 500 (Plex passing one question on to itself again and again), while
 * the watcher (tv/watcher.ts) asked about that TV every 30 seconds. So the watcher, and only the watcher, leaves a
 * player nobody follows alone after a 500: 5 minutes after the first, 15 after a second in a row, then an hour each.
 *
 * Nobody else is held back. A followed TV's relay asks as ever (one 500 in the middle of a film costs nothing),
 * and so does an owner's tap (the play's own questions): a hold never answers in anybody's place.
 * The hold ends when the watcher's question gets an answer (also "nothing plays"), on a play Core itself sends to
 * the player, and when Plex's sessions show the player playing.
 * In memory only: after a restart every player is asked again, once.
 */

/** How long the watcher leaves a player alone after its 1st, 2nd, and every later 500 in a row. */
export const HOLD_STEPS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

/** Per player: when Plex last answered the watcher 500 for it, and how many times in a row. */
const holds = new Map<string, { at: number; count: number }>();

/** Is the watcher leaving this player alone now? */
export function heldBack(playerId: string, now = Date.now()): boolean {
  const h = holds.get(playerId);
  return !!h && now - h.at < HOLD_STEPS_MS[Math.min(h.count, HOLD_STEPS_MS.length) - 1];
}

/** Plex answered the watcher 500 for this player. */
export function refusedWatcher(playerId: string, now = Date.now()) {
  holds.set(playerId, { at: now, count: (holds.get(playerId)?.count ?? 0) + 1 });
}

/** The player answered, or is known to play: the watcher asks about it again as ever. */
export const endHold = (playerId: string) => void holds.delete(playerId);

/** Core is sending a play to this player now: the watcher may ask about it again. */
export const playSent = endHold;

/** Forgets everything (for tests). */
export const forgetHolds = () => holds.clear();
