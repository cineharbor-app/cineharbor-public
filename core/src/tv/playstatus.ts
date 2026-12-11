/**
 * How the last "Watch on TV" on each TV ended. Turning a TV on can take two minutes, longer than a request
 * may stay open, so the play route answers "on its way" after 20 s and the job carries on alone. Without
 * this, a TV that then did not turn on was only written in the log, and the page went silent.
 * Kept in memory only: after a restart the page reads "unknown" and says it plainly.
 */
/** `subtitles`: Plex is fixing the title's subtitles before the play (docs 8.20); `off`: it went with none this time. */
type Entry = { key: string; state: 'pending' | 'done' | 'failed'; error?: string; ended?: number; subtitles?: 'fixing' | 'done' | 'off' };

const plays = new Map<string, Entry>();
const KEEP_MS = 5 * 60_000;

/** The short code of a failed play (`tv_off: it did not answer` → `tv_off`): the same one in the route's answer and here. */
export const failCode = (err: unknown) => (err instanceof Error ? err.message : String(err)).split(/[: ]/)[0];

/** Follows one play on a TV; a newer play on the same TV replaces it. */
export function trackPlay(target: string, key: string, job: Promise<unknown>, now: () => number = Date.now) {
  // Plays that ended long ago are of no use to any page: the list does not grow for ever.
  for (const [k, e] of plays) if (e.ended && now() - e.ended > KEEP_MS) plays.delete(k);
  const mine: Entry = { key, state: 'pending' };
  plays.set(target, mine);
  const end = (e: Partial<Entry>) => {
    // A newer play on this TV owns the line now.
    // (`mine` is read as it is now: the subtitles' step noted meanwhile stays.)
    if (plays.get(target) === mine) plays.set(target, { ...mine, ...e, ended: now() });
  };
  job.then(
    () => end({ state: 'done' }),
    (err) => end({ state: 'failed', error: failCode(err) }),
  );
}

/** The subtitles' step of this TV's play of this item (only while that play is the TV's latest). */
export function notePlaySubtitles(target: string, key: string, step: 'fixing' | 'done' | 'off') {
  const e = plays.get(target);
  if (e && e.key === key) e.subtitles = step;
}

/** The state of the last play of this item on this TV, as the page asks for it. */
export function playStatus(target: string, key: string, now: () => number = Date.now): { state: 'pending' | 'done' | 'failed' | 'unknown'; error?: string; subtitles?: 'fixing' | 'done' | 'off' } {
  const e = plays.get(target);
  if (!e || e.key !== key || (e.ended && now() - e.ended > KEEP_MS)) return { state: 'unknown' };
  return { state: e.state, ...(e.error ? { error: e.error } : {}), ...(e.subtitles ? { subtitles: e.subtitles } : {}) };
}
