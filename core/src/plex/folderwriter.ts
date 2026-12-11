/**
 * One writer at a time for the folder lists of Plex's libraries.
 *
 * Why: Plex replaces a library's whole folder list on every change, so each writer reads the list, changes it and sends
 * all of it back. Three pieces of code do that — taking a removed disk's folders out (`dropfolders.ts`), taking out a
 * folder on a disk that is gone (`gonefolders.ts`) and adding a library disk's folder (`PlexClient.addFolder`). Two at
 * the same moment read the same list, and the second one's list puts back what the first took out, or drops what the
 * first added. Each writer re-reads the library inside its turn (rule 3), so whoever goes second builds on the first.
 *
 * A queue in this one place, shared by all three. Every wait has its limit (rule 7): a writer that waited longer than
 * `waitMs` gives up with `plex_folders_busy` (said as "try again"), and a turn longer than `holdMs` lets the next one go
 * (each Plex call inside a turn has its own limit, so that is only a safety net).
 */
export const BUSY = 'plex_folders_busy';

let tail: Promise<void> = Promise.resolve();

// Kept referenced: somebody waits on each of them, and each is cleared as soon as its turn ends.
const timer = (ms: number, then: () => void) => setTimeout(then, ms);

/** The limits (a test makes them short). */
export const writerLimits = { waitMs: 90_000, holdMs: 5 * 60_000 };

export async function oneFolderWriter<T>(work: () => Promise<T>, o: { waitMs?: number; holdMs?: number } = {}): Promise<T> {
  const waitMs = o.waitMs ?? writerLimits.waitMs;
  const holdMs = o.holdMs ?? writerLimits.holdMs;
  const before = tail;
  let release!: () => void;
  const done = new Promise<void>((r) => (release = r));
  // The next writer waits for this turn, but never longer than its hold limit, counted from when the turn begins.
  tail = before.then(() => {
    const t = timer(holdMs, release);
    return done.finally(() => clearTimeout(t));
  });
  let w: NodeJS.Timeout | undefined;
  const turn = await Promise.race([before.then(() => true), new Promise<boolean>((r) => (w = timer(waitMs, () => r(false))))]);
  clearTimeout(w);
  if (!turn) {
    // Gave up: the writer after this one waits only for the one before it.
    release();
    throw new Error(BUSY);
  }
  try {
    return await work();
  } finally {
    release();
  }
}
