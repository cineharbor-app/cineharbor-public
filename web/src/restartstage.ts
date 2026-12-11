/** "Restart & reconfigure engines" in Settings: what its button says after the tap, from the engines' status. */
export type RestartStage = 'restarting' | 'up' | 'idle';

/**
 * Restarting while the start it asked for runs (`applying`: Core keeps the last phase until the start reaches
 * Docker, so "ready" alone could be the one from before) or while Core does not answer; then "up" when it
 * ended ready. Any other end (an error, held, or no end within the limit) gives the button back: the engines
 * card above it says why.
 * `leftAt`: when this look at the engines was sent; `answeredAt`: when the restart request was answered (null:
 * not yet). A look sent before that answer can have reached Core before the request did (away from home, on a
 * slow line), and then reads the "ready" from before the restart: it decides nothing.
 */
export function afterRestart(s: { phase: string; applying?: boolean } | null, timedOut: boolean, leftAt: number, answeredAt: number | null): RestartStage {
  if (timedOut) return 'idle';
  if (answeredAt === null || leftAt < answeredAt) return 'restarting';
  if (!s || s.applying) return 'restarting';
  return s.phase === 'ready' ? 'up' : 'idle';
}

/** How long the restart request itself may take (rule 7: nothing waits for ever). */
export const RESTART_REQUEST_LIMIT_MS = 60_000;

/**
 * Sends the restart request with a limit of its own: its answer, or null when it failed or got no answer in
 * time. A request that never settles (a line that hangs with no error) would leave the button on
 * "Restarting…" until the page is left: the look at the engines begins only once the request was answered.
 * At the limit the request is told to stop, and the wait ends whether or not it listens.
 */
export function askRestart<T>(send: (signal: AbortSignal) => Promise<T>, limitMs = RESTART_REQUEST_LIMIT_MS): Promise<T | null> {
  const stop = new AbortController();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      stop.abort();
      resolve(null);
    }, limitMs);
    send(stop.signal)
      .then(
        (r) => resolve(r),
        () => resolve(null),
      )
      .finally(() => clearTimeout(timer));
  });
}
