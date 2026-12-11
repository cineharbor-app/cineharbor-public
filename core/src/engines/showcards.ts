/**
 * The owner's "Hide" on the two grey cards of a show's page (Nov 29, docs/STATE-MACHINES.md 2.9g): the card of how Plex
 * counts the show (2.9e) and the card of "Check every episode" (2.9f). Kept by Core, per show, so a card hidden on the
 * phone stays hidden on the TV's tablet and after every restart. A card comes back by itself only when something new
 * happens to that show: for the numbering card a new run, or Plex counting otherwise again; for the check card a later
 * check that finds an episode wrong or shown otherwise in Plex that the hidden one did not have ("cannot tell" never
 * brings it back). Plain reads and writes of one key, nothing awaited in between (rule 3).
 */
import type { ShowCheck } from './episodecheck.ts';

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

export const cardsKey = (seriesId: number) => `show.cards.${seriesId}`;
/** The episodes kept as "already seen" when the check card is hidden: a show has a few hundred at most. */
const SEEN_MAX = 2000;

export interface HiddenCards {
  /** `run`: the `at` of the show's last numbering run when hidden (0: none). `differs`: whether Plex counted otherwise then (null: not read yet). */
  numbering?: { run: number; differs: boolean | null; at: number };
  /** `check`: the `at` of the check hidden; `seen`: its episodes wrong or shown otherwise ("2x5:wrong"). */
  check?: { check: number; seen: string[]; at: number };
}

const read = (store: Pick<Store, 'get'>, seriesId: number): HiddenCards => {
  const h = store.get<HiddenCards>(cardsKey(seriesId));
  return h && typeof h === 'object' ? h : {};
};
const write = (store: Store, seriesId: number, h: HiddenCards) => store.set(cardsKey(seriesId), h.numbering || h.check ? h : null);

/** An episode the check found wrong or shown otherwise in Plex, as one short word. */
const notRight = (c: ShowCheck | null) => (c?.seasons ?? []).flatMap((s) => s.items.filter((x) => x.state === 'wrong' || x.state === 'plex').map((x) => `${x.season}x${x.number}:${x.state}`));

/** The numbering card hidden, as it stands now (the run it showed). Whether Plex counts otherwise is written by the next read. */
export function hideNumbering(store: Store, seriesId: number, runAt: number | null, now: number) {
  const h = read(store, seriesId);
  write(store, seriesId, { ...h, numbering: { run: runAt ?? 0, differs: null, at: now } });
}

/** The check card hidden, with the episodes its check found wrong or shown otherwise. */
export function hideCheck(store: Store, seriesId: number, check: ShowCheck | null, now: number) {
  const h = read(store, seriesId);
  write(store, seriesId, { ...h, check: { check: check?.at ?? 0, seen: notRight(check).slice(0, SEEN_MAX), at: now } });
}

/** The owner asked for a check himself: he wants to see it, so the check card shows again. */
export function showCheckAgain(store: Store, seriesId: number) {
  const h = read(store, seriesId);
  if (h.check) write(store, seriesId, { ...h, check: undefined });
}

/**
 * Whether the numbering card stays hidden, given the show's last run and (when Plex was read) whether it counts
 * otherwise. A new run brings it back; so does Plex counting otherwise when it did not when hidden. Hidden while it
 * counted otherwise, and then counting the same: noted, so a later difference brings it back.
 */
export function numberingHidden(store: Store, seriesId: number, runAt: number | null, differs: boolean | null): boolean {
  const h = read(store, seriesId);
  const n = h.numbering;
  if (!n) return false;
  if ((runAt ?? 0) !== n.run || (differs === true && n.differs === false)) {
    write(store, seriesId, { ...h, numbering: undefined });
    return false;
  }
  if (differs !== null && differs !== n.differs) write(store, seriesId, { ...h, numbering: { ...n, differs } });
  return true;
}

/** Whether the check card stays hidden: a later check with an episode wrong or shown otherwise that the hidden one did not have brings it back. */
export function checkHidden(store: Store, seriesId: number, check: ShowCheck | null): boolean {
  const h = read(store, seriesId);
  const c = h.check;
  if (!c) return false;
  if (check && check.at > c.check) {
    const seen = new Set(c.seen);
    if (notRight(check).some((k) => !seen.has(k))) {
      write(store, seriesId, { ...h, check: undefined });
      return false;
    }
  }
  return true;
}
