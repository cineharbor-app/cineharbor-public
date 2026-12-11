/*
 * A move in qBittorrent's queue, and the moment its list shows it. qBittorrent takes a move at once, but the list it
 * gives (`torrents/info`) can go on showing the old places for a moment: it refreshes its own picture of the torrents
 * every second or two. A page that reads the list right after the move's answer then draws the old place, and the
 * owner sees his tap do nothing until the next read. So the move's answer waits, a little, for the list to show it.
 */

export type Where = 'top' | 'bottom' | 'up' | 'down';
type Row = { hash: string; priority: number };
type Qbit = { torrents(): Promise<unknown>; move(hash: string | string[], where: Where): Promise<unknown> };

/** How often the list is read again after the move, and for how long in all (away from home a request is cut at 100 s). */
export const MOVE_STEP_MS = 300;
export const MOVE_WAIT_MS = 3000;
/** The read before the move: no longer than the wait itself, so a slow list delays the move by that at most. */
export const MOVE_READ_MS = 3000;

/** The places in line (1 = next) by hash in lower case; a torrent out of line (seeding, place 0 or -1) has none. */
const placesOf = (rows: Row[]) => new Map(rows.filter((r) => r.priority > 0).map((r) => [r.hash.toLowerCase(), r.priority]));

/** The asked ones that are in line are the first of the line (`top`) or the last (`bottom`). */
function atEnd(end: 'top' | 'bottom', asked: string[], places: Map<string, number>) {
  const mine = asked.map((h) => places.get(h)).filter((p): p is number => p != null);
  const m = mine.length;
  return end === 'top' ? mine.every((p) => p <= m) : mine.every((p) => p > places.size - m);
}

/** The move cannot change anything the list shows: already first for `top` and `up`, already last for `bottom` and `down`. */
export function nothingToChange(where: Where, asked: string[], before: Map<string, number>) {
  return atEnd(where === 'top' || where === 'up' ? 'top' : 'bottom', asked, before);
}

/**
 * The list shows the move: for `top` the moved ones are the first, for `bottom` the last; for `up` and `down` the place
 * of at least one of them changed (one that left the line counts as changed: the list shows that too).
 */
export function moveSeen(where: Where, asked: string[], before: Map<string, number>, after: Map<string, number>) {
  if (where === 'top' || where === 'bottom') return atEnd(where, asked, after);
  return asked.some((h) => before.has(h) && after.get(h) !== before.get(h));
}

/** One read of the list within `ms`: the rows, null when it failed or was not a list, 'late' when it did not come in time. */
async function readWithin(qbit: Qbit, ms: number): Promise<Row[] | null | 'late'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), ms)));
  // The read that comes late still ends by its own limit (http.ts); its failure is caught here, never unhandled.
  const read = qbit.torrents().then(
    (rows) => (Array.isArray(rows) ? (rows as Row[]) : null),
    () => null,
  );
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Asks qBittorrent for the move, the same request as always, and answers whether its list showed it within the limit.
 * A list that cannot be read before the move (or holds none of them in line: nothing to watch) skips the wait; one
 * that cannot be read after it ends the wait. Either way the move stands: `seen` false only means "read again soon".
 * A failed move throws, as it always did. `log` gets one line when the list did not show the move in time.
 */
export async function moveAndWatch(qbit: Qbit, hashes: string[], where: Where, log: (m: string) => void): Promise<{ seen: boolean }> {
  const asked = hashes.map((h) => h.toLowerCase());
  const rows = await readWithin(qbit, MOVE_READ_MS);
  await qbit.move(hashes, where);
  const before = Array.isArray(rows) ? placesOf(rows) : null;
  if (!before || !asked.some((h) => before.has(h))) return { seen: false };
  if (nothingToChange(where, asked, before)) return { seen: true };
  const start = Date.now();
  const deadline = start + MOVE_WAIT_MS;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    await pause(Math.min(MOVE_STEP_MS, left));
    const now = deadline - Date.now();
    if (now <= 0) break;
    const after = await readWithin(qbit, now);
    // A read that failed has told nothing (rule 6): the wait ends there. One that did not come in time used it all up.
    if (after === null) return { seen: false };
    if (after === 'late') break;
    if (moveSeen(where, asked, before, placesOf(after))) return { seen: true };
  }
  log(`Queue move (${where}, ${asked.length} download${asked.length === 1 ? '' : 's'}): qBittorrent's list still showed the old places after ${Date.now() - start} ms; the page reads it again soon`);
  return { seen: false };
}
