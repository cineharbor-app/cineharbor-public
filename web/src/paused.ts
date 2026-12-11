/**
 * Downloads paused by something that is not the owner's own pause: "Stop everything" or the switch to a new
 * library disk. One place decides what the screens say about it, so that a line, a toast and a refusal on
 * the same screen never say different things.
 */

/** As GET /api/downloads/paused answers. `allStopped`: Stop everything is past its waiting stage, so nothing runs or seeds. */
export type Paused = { paused: boolean; owner?: 'stop_everything' | 'switch' | 'move' | null; endsItself?: boolean; allStopped?: boolean };

/** The words for a pause the owner cannot end from Home, by who holds it and whether it ends by itself. */
export function heldPauseKey(p: Pick<Paused, 'owner' | 'endsItself' | 'allStopped'>): string | null {
  if (!p.owner) return null;
  // The owner had paused before it began: the downloads stay paused when it is over, and are resumed on Home.
  const own = p.endsItself === false;
  if (p.owner === 'switch') return own ? 'home.pausedDuringSwitch' : 'home.pausedBySwitch';
  // The move to a new Mac owns its pause only while it is its own: it ends it itself, on the new Mac once the checks pass.
  if (p.owner === 'move') return p.endsItself === false ? 'home.pausedByMoveStopped' : 'home.pausedByMove';
  if (p.allStopped) return own ? 'home.stoppedDuringStopEverything' : 'home.stoppedByStopEverything';
  return own ? 'home.pausedDuringStopEverything' : 'home.pausedByStopEverything';
}

/**
 * An action was refused because downloads are paused. When Stop everything or the switch holds the pause,
 * "resume them first" would point to a button that is not on the screen: say who holds it instead.
 * `own` is the text for the owner's own pause.
 */
export async function pausedRefusalKey(own: string): Promise<string> {
  // (With a limit: this look must never keep a button waiting. No answer in time: the owner's own words.)
  const p = (await fetch('/api/downloads/paused', { signal: AbortSignal.timeout(8_000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)) as Paused | null;
  return (p && heldPauseKey(p)) ?? own;
}
