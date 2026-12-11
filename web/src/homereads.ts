/**
 * Home's two plain reads: whether downloads are paused, and the download mode ("new only"). Home asks them
 * again and again (`usePoll`), which keeps the last answer that came back well. So an answer that is not a
 * good one fails here: read as an answer, an error's body says "not paused" and "all", and Home would offer
 * "Pause" and draw the queue as running while the downloads are paused.
 */
import type { Paused } from './paused.ts';

/** As GET /api/downloads/new-only answers. */
export type NewOnlyAnswer = { on: boolean; mode: 'all' | 'new' | 'finish'; held: string[] };

type Get = (url: string) => Promise<Response>;
type Obj = Record<string, unknown>;

/** The answer, only from a good reply whose body has the shape Core sends; otherwise the read fails. */
async function good<T>(res: Response, ok: (b: Obj) => boolean): Promise<T> {
  if (!res.ok) throw new Error(`http_${res.status}`);
  const body = (await res.json()) as unknown;
  if (!body || typeof body !== 'object' || !ok(body as Obj)) throw new Error('not_an_answer');
  return body as T;
}

export const readPaused = (get: Get = fetch) => get('/api/downloads/paused').then((r) => good<Paused>(r, (b) => typeof b.paused === 'boolean'));

export const readNewOnly = (get: Get = fetch) =>
  get('/api/downloads/new-only').then((r) => good<NewOnlyAnswer>(r, (b) => typeof b.on === 'boolean' && ['all', 'new', 'finish'].includes(b.mode as string) && Array.isArray(b.held)));

/**
 * As GET /api/downloads/stuck answers (core/src/engines/stuck.ts, `stuckView`). `searchable` and the numbers of `left`
 * add up to `count`: the card and the button's question say Core's one count. `slowUnder`: the download speed under
 * which the speed line may say "slow because of sources" (null: not at all). `autoInMs`: until the first automatic
 * search of the waiting ones is due (null: none is).
 */
export type StuckLeft = 'pack' | 'kept' | 'outside' | 'job' | 'tapped';
export type StuckAnswer = {
  count: number;
  /**
   * One per waiting download. `progress` (0–1), `size` (bytes) and `name` (the download program's own, for a row Home
   * has no card for) as Core's last look saw them; `autoInMs`: until the automatic search for this one is due (null:
   * none will come). Absent from a Core of before them.
   */
  rows: {
    hash: string;
    since: number;
    triedMs: number;
    long: boolean;
    progress?: number;
    size?: number;
    name?: string;
    autoInMs?: number | null;
    job?: 'search' | 'waiting' | 'trying' | 'removing' | 'new';
    left?: StuckLeft;
    /** Stopped by the stuck limit (core/src/engines/stucklimit.ts) to wait its turn to look for a source. */
    turn?: true;
  }[];
  searchable: number;
  left: Partial<Record<StuckLeft, number>>;
  jobs: number;
  slowUnder: number | null;
  lastPass: { at: number; by: 'auto' | 'owner'; looked: number; queued: number; note?: string } | null;
  autoInMs: number | null;
  replaced: number;
  /** How many of the group wait their turn, and how many may try at once (the stuck limit). Absent from an older Core. */
  turns?: number;
  turnMost?: number;
};

/** An answer without `left` (a Core from before it) is not this answer: the card's words are built from it. */
export const readStuck = (get: Get = fetch) =>
  get('/api/downloads/stuck').then((r) => good<StuckAnswer>(r, (b) => typeof b.count === 'number' && Array.isArray(b.rows) && !!b.left && typeof b.left === 'object'));
