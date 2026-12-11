/**
 * A move between library disks of a title that plays now waits until that viewing ends (docs/STATE-MACHINES.md 6.3,
 * "Waiting for a title's viewing"). The files would be copied from under the TV, and the player stops with Plex's
 * "Playback Error" when the old folder goes. The plain rules are kept here, with no engine, store or Plex in them;
 * `LibraryDisks` keeps the list and starts what waited.
 *
 * Not the viewing mode's list (`viewing.after`): that one holds every heavy job while anybody watches anything, an
 * owner's "Start now anyway" passes it, and it gives up after 12 hours. This one holds only the titles that play, no
 * tap passes it, and it waits a day.
 */

export const MOVE_WAITS = 'disks.moveWaits';
export const MOVE_WAITS_ENDED = 'disks.moveWaitsEnded';
const MIN = 60_000;
/** Nothing of it played for this long: the viewing is over (a pause is still a viewing; a stop ends it). */
export const CLEAR_FOR = 2 * MIN;
/** Nothing waits for ever (rule 7): the owner's tap was for that viewing, not for next week. */
export const WAIT_MAX = 24 * 60 * MIN;
/** How long an ended wait is kept for the page's plain sentence. */
const ENDED_KEEP = 24 * 60 * MIN;
const ENDED_MAX = 20;
/** Bounded; a phone's taps cannot reach it in practice. */
export const WAITS_MAX = 50;

type Kind = 'movie' | 'tv';

/** What plays now, as `playingTitles` (tv/remote.ts) gives it: only what these rules read. */
export type PlayLook = { name: string; page: { kind: Kind; id: number } | null; item: { kind: 'movie' | 'episode' } | null };

export interface MoveWait {
  id: string;
  kind: Kind;
  ids: number[];
  titles: string[];
  to: string;
  /** When it was tapped: the day is counted from here, also across a start that found it playing again. */
  at: number;
  /** Tapped with "anyway": the viewing mode's hold does not keep it back once its own titles stopped. */
  anyway?: boolean;
  /** Where it was last seen playing; null when that could not be told. */
  tv: string | null;
  /** The last look could not tell whether it plays (Plex did not answer, or a player's title was not known). */
  unknown?: boolean;
  /** The first look of the present run of looks that saw nothing of it; null while it plays or a look told nothing. */
  clearSince: number | null;
  /** Saved before the move is asked for (rule 1): a restart in between is then judged by the jobs saved. */
  starting?: number;
}

export type WaitOutcome = 'started' | 'expired' | 'gone' | 'failed' | 'cancelled';

export interface MoveWaitEnded {
  id: string;
  kind: Kind;
  ids: number[];
  to: string;
  at: number;
  endedAt: number;
  outcome: WaitOutcome;
  /** The move's own refusal code (`failed`). */
  error?: string;
}

/**
 * Does this title play now? `{ tv }` where it plays, `'unknown'` when that cannot be told, null when it does not. Plex
 * that did not answer tells nothing; a player whose page in this app is not known could be playing it, unless Plex
 * itself says it plays the other kind (an episode is never a film, a film is never an episode of a show).
 */
export function playsNow(look: PlayLook[] | null, kind: Kind, id: number): { tv: string } | 'unknown' | null {
  if (!look) return 'unknown';
  const on = look.find((x) => x.page && x.page.kind === kind && x.page.id === id);
  if (on) return { tv: on.name };
  const dim = look.some((x) => !x.page && !(x.item && (x.item.kind === 'movie') !== (kind === 'movie')));
  return dim ? 'unknown' : null;
}

/** The ids of a move split into those that play now (or cannot be told) and the rest; the first TV named. */
export function splitPlaying(look: PlayLook[] | null, kind: Kind, ids: number[]): { wait: number[]; now: number[]; tv: string | null; unknown: boolean } {
  const wait: number[] = [];
  const now: number[] = [];
  let tv: string | null = null;
  let unknown = false;
  for (const id of ids) {
    const p = playsNow(look, kind, id);
    if (!p) now.push(id);
    else {
      wait.push(id);
      if (p === 'unknown') unknown = true;
      else tv ??= p.tv;
    }
  }
  return { wait, now, tv, unknown: unknown && !tv };
}

/** A new look at one waiting move: where it plays, and since when nothing of it has played. */
export function afterLook(w: MoveWait, look: PlayLook[] | null, now: number): MoveWait {
  const s = splitPlaying(look, w.kind, w.ids);
  if (!s.wait.length) return { ...w, unknown: false, clearSince: w.clearSince ?? now };
  // Plays, or cannot be told: the two minutes start over. Where it was last seen is kept when this look told nothing.
  return { ...w, tv: s.tv ?? (s.unknown ? w.tv : null), unknown: s.unknown, clearSince: null };
}

/** Has nothing of it played for two minutes? */
export const viewingOver = (w: MoveWait, now: number) => w.clearSince !== null && now - w.clearSince >= CLEAR_FOR;

/** Too old to start: a day after the tap. */
export const tooOld = (w: MoveWait, now: number) => now - w.at >= WAIT_MAX;

const sorted = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);
/** The same tap again (a double tap, a second device): the same kind, titles and disk. */
export const sameWait = (w: MoveWait, kind: Kind, ids: number[], to: string) => w.kind === kind && w.to === to && sorted(w.ids).join() === sorted(ids).join();

/** The ended list with one more line, the old ones dropped. */
export function withEnded(list: MoveWaitEnded[], e: MoveWaitEnded, now: number): MoveWaitEnded[] {
  return [...list.filter((x) => x.id !== e.id && now - x.endedAt < ENDED_KEEP), e].slice(-ENDED_MAX);
}

/**
 * Refusals of a start that only mean "not now": the wait goes on (the day still counts). A viewing that began during
 * the start (`viewing_now`), and a disk that is away for a moment (`disk_not_connected`: a USB drop comes back within
 * minutes, and the owner should not have to tap again).
 */
export const NOT_NOW = new Set(['stop_everything_on', 'library_move_running', 'busy_disconnecting', 'disk_disconnected', 'disk_not_connected', 'viewing_now']);
