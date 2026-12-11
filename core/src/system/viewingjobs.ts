/**
 * Viewing mode, part 3: CineHarbor's own heavy jobs wait for the viewing to end. "ארגון מדיה"'s Apply, a move
 * between library disks and cleanup's move to the Trash read and write the library disks for minutes or hours:
 * tapped during a film, they are written down here instead of started, and started by themselves after it,
 * one every two minutes, oldest first.
 *
 * The list is stored (`viewing.after`), so a restart in the middle of the film loses nothing. A waiting job is
 * running for nobody: "Stop everything", the library switch, a disconnect, an update never read this list, so
 * a tap during a film blocks none of them. An entry leaves the list before its job is started, in one
 * synchronous step, so it is started at most once, also across a restart (then it is shown as "not known").
 * Nothing waits for ever: the owner's yes was for that evening, so an entry is dropped after 12 hours.
 *
 * Every write to `viewing.after` and `viewing.afterDone` is one read-modify-write with no `await` in between,
 * and is done by the functions of this file only.
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { SettingsStore } from '../settings.ts';
import { viewingHold, type DoneLine, type WaitingLine } from './viewing.ts';

/** Thrown by a job's entry point when it is tapped during a viewing: the route writes it down instead. */
export class ViewingHeld extends Error {
  constructor() {
    super('viewing_now');
  }
}

type Kind = 'movie' | 'tv';
export type AfterJob = 'organize' | 'move' | 'cleanup';
/** What a held tap writes down (the list gives it its id and its time). */
export type NewAfter =
  | { job: 'organize'; gen?: number; ids?: number[] }
  | { job: 'move'; kind: Kind; ids: number[]; to: string }
  | { job: 'cleanup'; items: { kind: Kind; id: number }[] };
export type AfterEntry = NewAfter & { id: string; at: number };
export type DoneEntry = {
  id: string;
  job: AfterJob;
  /** When the outcome was written. */
  at: number;
  outcome: 'starting' | 'started' | 'failed' | 'expired' | 'cancelled';
  /** The job's own refusal code. */
  error?: string;
  /** Cleanup only: titles moved to the Trash, and not. */
  summary?: { ok: number; failed: number };
  /** Cleanup only: the distinct refusal codes of the titles that were not moved (five at most). */
  errors?: string[];
};

type Store = Pick<StateStore, 'get' | 'set'>;

const AFTER = 'viewing.after';
const DONE = 'viewing.afterDone';
const MIN = 60_000;
const HOUR = 60 * MIN;
/** Bounded; cannot be reached in practice (one Organize, one cleanup, a few moves). */
export const AFTER_MAX = 20;
const DONE_MAX = 10;
const DONE_KEEP = 24 * HOUR;
/** The owner's yes was for that evening (like a cleanup's pending removal, which keeps a day). */
export const WAIT_LIMIT = 12 * HOUR;
/** One job, then a pause: two heavy jobs started together would be what the viewing was protected from. */
export const RUN_GAP = 2 * MIN;
/** The same as detection's: the engines may still be coming up after a restart. */
export const RUN_NOT_BEFORE_S = 90;
/** A "starting" this old will not get its answer any more: Core restarted in between. */
const STARTING_UNKNOWN = 10 * MIN;

const after = (s: Pick<StateStore, 'get'>) => s.get<AfterEntry[]>(AFTER) ?? [];
const done = (s: Pick<StateStore, 'get'>) => s.get<DoneEntry[]>(DONE) ?? [];
const writeDone = (s: Store, l: DoneEntry[], now: number) => s.set(DONE, l.filter((d) => now - d.at < DONE_KEEP).slice(-DONE_MAX));

/** The owner's words in the log for each job. */
const NAME: Record<AfterJob, string> = { organize: 'Organize', move: 'a move between disks', cleanup: 'moving to the Trash' };

const sortedIds = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);
const sameMove = (a: AfterEntry, b: NewAfter) => a.job === 'move' && b.job === 'move' && a.kind === b.kind && a.to === b.to && sortedIds(a.ids).join() === sortedIds(b.ids).join();

/**
 * Writes a held tap down, once: a second device's identical tap (or a tap whose answer was lost, sent again)
 * gets the same entry back. One Organize (a newer tap replaces the ticks and keeps its id and place), moves by
 * kind + items + disk, one cleanup (the titles of every tap together). Throws `viewing_list_full` at 20.
 */
export function holdForLater(state: Store, e: NewAfter, now: number): { id: string } {
  const list = after(state);
  const i = list.findIndex((x) => (e.job === 'move' ? sameMove(x, e) : x.job === e.job));
  if (i >= 0) {
    const was = list[i];
    if (e.job === 'organize') list[i] = { id: was.id, at: was.at, job: 'organize', ...(e.gen !== undefined ? { gen: e.gen } : {}), ...(e.ids ? { ids: e.ids } : {}) };
    else if (e.job === 'cleanup' && was.job === 'cleanup') {
      const items = [...was.items];
      for (const it of e.items) if (!items.some((x) => x.kind === it.kind && x.id === it.id)) items.push(it);
      list[i] = { ...was, items };
    }
    state.set(AFTER, list);
    return { id: was.id };
  }
  if (list.length >= AFTER_MAX) throw new Error('viewing_list_full');
  // Ids are times (ms): unique among what is listed now, waiting or done.
  const used = new Set([...list, ...done(state)].map((x) => x.id));
  let n = now;
  while (used.has(String(n))) n++;
  const entry = { ...e, ...(e.job === 'move' ? { ids: sortedIds(e.ids) } : {}), id: String(n), at: now } as AfterEntry;
  state.set(AFTER, [...list, entry]);
  return { id: entry.id };
}

/**
 * Takes an entry off the list and writes what became of it ("starting", or "cancelled" for "don't start"), in
 * one synchronous step: whoever finds it is the only one who starts it. Null: not waiting (any more).
 */
export function takeOut(state: Store, id: string, now: number, outcome: 'starting' | 'started' | 'cancelled' = 'starting'): AfterEntry | null {
  const list = after(state);
  const e = list.find((x) => x.id === id);
  if (!e) return null;
  state.set(AFTER, list.filter((x) => x.id !== id));
  writeDone(state, [...done(state).filter((d) => d.id !== id), { id, job: e.job, at: now, outcome }], now);
  return e;
}

/** An entry taken out whose job answered "busy" goes back to its old place; nothing is said about it. */
export function putBack(state: Store, e: AfterEntry) {
  const list = after(state).filter((x) => x.id !== e.id);
  // A newer Organize tap made since stands for it (there is one Organize on the list).
  if (!(e.job === 'organize' && list.some((x) => x.job === 'organize'))) {
    const i = list.findIndex((x) => x.at > e.at);
    list.splice(i < 0 ? list.length : i, 0, e);
    state.set(AFTER, list);
  }
  state.set(DONE, done(state).filter((d) => d.id !== e.id));
}

/** Writes what became of a job that was taken out. */
export function markDone(state: Store, e: { id: string; job: AfterJob }, outcome: DoneEntry['outcome'], now: number, extra: { error?: string; summary?: DoneEntry['summary']; errors?: string[] } = {}) {
  writeDone(state, [...done(state).filter((d) => d.id !== e.id), { id: e.id, job: e.job, at: now, outcome, ...extra }], now);
}

/** Entries older than 12 hours leave the list as "expired". Runs every round, also while nothing may start. */
export function expire(state: Store, now: number): AfterEntry[] {
  const list = after(state);
  const old = list.filter((x) => now - x.at >= WAIT_LIMIT);
  if (!old.length) return [];
  state.set(AFTER, list.filter((x) => now - x.at < WAIT_LIMIT));
  writeDone(state, [...done(state).filter((d) => !old.some((o) => o.id === d.id)), ...old.map((o): DoneEntry => ({ id: o.id, job: o.job, at: now, outcome: 'expired' }))], now);
  return old;
}

/**
 * The jobs' own entry points, each with "anyway" (only the viewing check is skipped: every other refusal of
 * the job still applies). A throw is the job's refusal, by its code. Cleanup answers with its count.
 */
export type Starters = {
  organize: (e: Extract<AfterEntry, { job: 'organize' }>) => void;
  move: (e: Extract<AfterEntry, { job: 'move' }>) => Promise<unknown>;
  cleanup: (e: Extract<AfterEntry, { job: 'cleanup' }>) => Promise<{ summary?: DoneEntry['summary']; errors?: string[] } | void>;
};

/**
 * The three starters, over the jobs' own entry points (wired in server.ts). Organize's Apply is synchronous
 * (its work runs in the background); a move and a cleanup answer when the engine has.
 */
export function jobStarters(d: {
  organizer: { apply(gen?: number, ids?: number[], opts?: { anyway?: boolean }): void };
  disks: { move(kind: Kind, ids: number[], to: string, opts?: { anyway?: boolean }): Promise<unknown> };
  /** Cleanup's move to the Trash (`applyCleanup`), title by title. */
  cleanup: (items: { kind: Kind; id: number }[]) => Promise<{ results: { ok: boolean; error?: string }[] }>;
}): Starters {
  return {
    organize: (e) => d.organizer.apply(e.gen, e.ids, { anyway: true }),
    move: (e) => d.disks.move(e.kind, e.ids, e.to, { anyway: true }),
    cleanup: async (e) => {
      const { results } = await d.cleanup(e.items);
      const ok = results.filter((r) => r.ok).length;
      // Why the titles left in the library were refused, each reason once: the screen says it in its own words.
      const errors = [...new Set(results.filter((r) => !r.ok && r.error).map((r) => String(r.error).slice(0, 100)))].slice(0, 5);
      return { summary: { ok, failed: results.length - ok }, ...(errors.length ? { errors } : {}) };
    },
  };
}

export type AfterDeps = {
  state: Store;
  settings: SettingsStore;
  engines: () => Promise<{ phase: string }>;
  uptimeS: () => number;
  now: () => number;
  log: (m: string) => void;
  /** Titles are being moved between library disks (LibraryDisks.movesRunning): a cleanup then refuses every title. */
  movesRunning: () => boolean;
  /**
   * How long "Start now anyway" and the runner wait for the engines' answer (10 s): with Docker wedged that
   * answer can take minutes, away from home the request is cut at 100 s, and a runner that waits skips the list
   * meanwhile. No answer in time counts as not ready.
   */
  enginesWaitMs?: number;
  starters: Starters;
};

/** The wait for the engines' answer ("Start now anyway" and the runner), by default. */
export const ENGINES_WAIT_MS = 10_000;

/**
 * The engines' phase, or null when they did not answer within `ms` (or failed): told nothing, so not ready
 * (rule 6). The timer is cleared as soon as they answer.
 */
async function enginesPhase(d: AfterDeps, ms: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  try {
    return await Promise.race([Promise.resolve().then(() => d.engines()).then((x) => x?.phase ?? null, () => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Memory only: lost at a restart, where the 90-second rule covers the gap. `inFlight`: the entries whose start
 * is still awaited in this run of Core (id → the entry) — a "starting" not among them was cut off by a restart;
 * a cleanup or a move among them holds the other kind back (`mustWait`).
 */
type RunnerMemory = { lastStart: number | null; running: boolean; last: Promise<void> | null; inFlight: Map<string, AfterEntry> };

/**
 * What the owner asked to finish first, from the store: the screen says it (`waitingFor`). `'move'`: every
 * entry left is a cleanup, and titles are moving between disks (that can take hours, not minutes).
 */
export type AfterBlock = 'viewing' | 'stop_everything' | 'switch' | 'disconnected' | 'move';

/**
 * Why "Start now anyway" left an entry on the list (the start route's 409, never a `waitingFor` of the screen's
 * list): what holds it other than the viewing, `'cleanup'` for a move while a cleanup from the list runs, or
 * `'engines'` while the engines are not ready, or `'busy'` for an Organize that answered busy (the owner's own
 * scan or identify runs) and went back to its place.
 */
export type StartRefusal = Exclude<AfterBlock, 'viewing'> | 'cleanup' | 'engines' | 'busy';

/**
 * Why nothing may be started now, from the store alone, or null: Stop everything, the library switch and its
 * way back, a disk disconnected on purpose, then someone watching. The blocks "Start now anyway" cannot
 * override come first, so the screen never offers it for a job Core would refuse (the runner is blocked all
 * the same: only the name changes).
 */
function heldBy(d: Pick<AfterDeps, 'state' | 'settings'>, now: number): AfterBlock | null {
  return heldOtherwise(d) ?? (viewingHold(d.state, d.settings, now) ? 'viewing' : null);
}

/** The blocks other than the viewing: "Start now anyway" overrides the viewing, and none of these. */
function heldOtherwise(d: Pick<AfterDeps, 'state'>): Exclude<AfterBlock, 'viewing' | 'move'> | null {
  const get = <T>(k: string) => d.state.get<T>(k);
  const quiet = get<{ phase?: string }>('quiet.all')?.phase;
  if (quiet && quiet !== 'idle') return 'stop_everything';
  const mig = get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
  if (mig?.phase === 'switching' || mig?.engineHold || mig?.plexStopped) return 'switch';
  if (get('disks.disconnected')) return 'disconnected';
  return null;
}

/**
 * The runner's blockers (the engines are asked after this): those above, then Core's first 90 seconds and the
 * last start less than 2 minutes ago.
 */
function blocked(d: AfterDeps, mem: RunnerMemory, now: number): string | null {
  return heldBy(d, now) ?? (d.uptimeS() < RUN_NOT_BEFORE_S ? 'just_started' : mem.lastStart !== null && now - mem.lastStart < RUN_GAP ? 'gap' : null);
}

/**
 * Calls the job's entry point and writes its outcome. Never throws. `said` is the "starting" line: for Organize
 * (its start is synchronous) written once it has accepted, for a move or a cleanup as they are asked (their
 * answer may take minutes). Organize answering "busy" (the owner is scanning or identifying again) goes back on
 * the list, at its place, and is answered `'busy'` at once: that was no start.
 */
function startEntry(d: AfterDeps, mem: RunnerMemory, e: AfterEntry, said: string): 'busy' | Promise<void> {
  let busy = false;
  mem.inFlight.set(e.id, e);
  // An async function runs synchronously up to its first await: Organize's whole start, its busy answer
  // included, is over when this returns.
  const run = (async () => {
    try {
      let r: unknown;
      if (e.job === 'organize') {
        d.starters.organize(e);
        d.log(said);
      } else {
        d.log(said);
        r = e.job === 'move' ? await d.starters.move(e) : await d.starters.cleanup(e);
      }
      const c = e.job === 'cleanup' ? (r as { summary?: DoneEntry['summary']; errors?: string[] } | undefined) : undefined;
      markDone(d.state, e, 'started', d.now(), { ...(c?.summary ? { summary: c.summary } : {}), ...(c?.errors?.length ? { errors: c.errors } : {}) });
    } catch (err) {
      const code = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      if (e.job === 'organize' && code === 'busy') {
        putBack(d.state, e);
        busy = true;
        return;
      }
      markDone(d.state, e, 'failed', d.now(), { error: code });
      d.log(`Viewing over: ${NAME[e.job]} did not start: ${code}`);
    } finally {
      mem.inFlight.delete(e.id);
    }
  })();
  return busy ? 'busy' : run;
}

const lostOutcome = (d: AfterDeps, e: AfterEntry) => (err: unknown) => d.log(`Viewing: what became of ${NAME[e.job]} could not be written down (${err instanceof Error ? err.message : err})`);

/**
 * What an entry must wait for whatever else, or null. A cleanup waits while titles are moving between disks
 * (it would refuse every title with move_running, and the owner's yes would be spent), and also while a move
 * from the list is on its way (it saves its job only after reading the engines, seconds later). A move waits
 * while a cleanup from the list is still working through its titles (the move would make it refuse the rest).
 * An Organize never waits here. The entry stays on the list; the 12-hour rule still ends it.
 */
function mustWait(d: AfterDeps, mem: RunnerMemory, e: AfterEntry): 'move' | 'cleanup' | null {
  const inFlight = (job: AfterJob) => [...mem.inFlight.values()].some((x) => x.job === job);
  if (e.job === 'cleanup') return d.movesRunning() || inFlight('move') ? 'move' : null;
  if (e.job === 'move') return inFlight('cleanup') ? 'cleanup' : null;
  return null;
}

/**
 * One round of the runner: expires what waited too long, then starts at most one entry (the oldest that can
 * start) when nothing is in the way. The engines are asked only when something waits and nothing else blocks, and the
 * blockers are read again after that answer, right before the take-out. The job runs in the background.
 */
export async function runAfter(d: AfterDeps, mem: RunnerMemory, now: number): Promise<AfterEntry | null> {
  for (const e of expire(d.state, now)) d.log(`Viewing: ${NAME[e.job]} waited over 12 hours, dropped`);
  if (mem.running || !after(d.state).some((x) => !mustWait(d, mem, x)) || blocked(d, mem, now)) return null;
  mem.running = true;
  try {
    // Bounded as "Start now anyway" is (rule 7): with Docker wedged the runner would stay busy for minutes and
    // every round would skip the list. No answer in time is "not ready" for this round; the next one asks again,
    // and a late answer starts nothing (this round is over by then).
    const phase = await enginesPhase(d, d.enginesWaitMs ?? ENGINES_WAIT_MS);
    if (phase !== 'ready') return null;
    // Read again after the wait (rule 3): a viewing, a stop or a tap may have come meanwhile.
    const t = d.now();
    // The oldest that can start; an Organize that answers "busy" is skipped in this round, and the next one is
    // started instead (no await in between: nothing to read again).
    const busy = new Set<string>();
    for (;;) {
      const first = after(d.state).find((x) => !mustWait(d, mem, x) && !busy.has(x.id));
      if (!first || blocked(d, mem, t)) return null;
      const e = takeOut(d.state, first.id, t);
      if (!e) return null;
      const started = startEntry(d, mem, e, `Viewing over: starting what waited — ${NAME[e.job]}`);
      if (started === 'busy') {
        busy.add(e.id);
        continue;
      }
      // Only a real start opens the two-minute gap.
      mem.lastStart = t;
      mem.last = started.catch(lostOutcome(d, e));
      return e;
    }
  } finally {
    mem.running = false;
  }
}

/** The waiting list with its runner, for the viewing round (`tick`), the routes and the screen. */
export function viewingJobs(d: AfterDeps) {
  const mem: RunnerMemory = { lastStart: null, running: false, last: null, inFlight: new Map() };
  const run = (now: number) => runAfter(d, mem, now);
  return {
    run,
    /** Called by every viewing round. */
    tick: (now: number) => void run(now).catch((err) => d.log(`Viewing: the waiting jobs could not be looked at (${err instanceof Error ? err.message : err})`)),
    /** A held tap: written down (the id the screen follows). Throws `viewing_list_full`. */
    hold: (e: NewAfter) => {
      const r = holdForLater(d.state, e, d.now());
      d.log(`Viewing: ${NAME[e.job]} waits until the viewing ends`);
      return r;
    },
    /**
     * "Start now anyway": taken out and started in the background. False: it was not waiting any more. "Anyway"
     * overrides the viewing only: while something else holds it (Stop everything, the switch, a disconnect, a
     * cleanup while titles move between disks or a move from the list is on its way, a move while a cleanup
     * from the list runs) the job would be refused or would spoil the other, and the owner's yes would be
     * spent, so it stays on the list, untouched, and the answer names what holds it. The engines are asked as
     * the runner asks them: not ready (starting, held, or no answer within `enginesWaitMs`), every title of a
     * cleanup and a move's first read would fail. An Organize that answers busy (the owner's own scan or identify runs) goes back to its
     * place and is answered `'busy'`: nothing started. Core's first 90 seconds and the two-minute gap do not
     * refuse: they are the runner's pace, not the owner's.
     */
    startNow: async (id: string): Promise<boolean | StartRefusal> => {
      const look = (): false | StartRefusal | null => {
        const w = after(d.state).find((x) => x.id === id);
        if (!w) return false;
        return heldOtherwise(d) ?? mustWait(d, mem, w);
      };
      const first = look();
      if (first !== null) return first;
      // Bounded (rule 7): the owner's request must answer, and an answer that comes after the refusal starts
      // nothing — this tap is over by then.
      const phase = await enginesPhase(d, d.enginesWaitMs ?? ENGINES_WAIT_MS);
      // Read again after the wait (rule 3): a second tap, a "don't start", the runner or a block may have come.
      const again = look();
      if (again !== null) return again;
      if (phase !== 'ready') return 'engines';
      const t = d.now();
      // No await since the last look: the entry is still there.
      const e = takeOut(d.state, id, t);
      if (!e) return false;
      const said = viewingHold(d.state, d.settings, t) ? `Viewing: ${NAME[e.job]} started anyway during a viewing` : `Viewing over: starting what waited — ${NAME[e.job]}`;
      const started = startEntry(d, mem, e, said);
      // A busy Organize went back on the list: no start, no gap, and the answer says so.
      if (started === 'busy') return 'busy';
      mem.lastStart = t;
      mem.last = started.catch(lostOutcome(d, e));
      return true;
    },
    /**
     * The owner started Organize's Apply directly (nobody watching any more) while the one tapped during the
     * film still waits: that is the very job, so it leaves the list as started — not refused later as
     * "changed" and shown as a job that did not start. (There is one Organize on the list.)
     */
    startedDirectly: (job: 'organize') => {
      const e = after(d.state).find((x) => x.job === job);
      if (e && takeOut(d.state, e.id, d.now(), 'started')) d.log(`Viewing over: ${NAME[job]} that waited was started by hand`);
    },
    /** "Don't start". False: it was not waiting any more. */
    cancel: (id: string): boolean => !!takeOut(d.state, id, d.now(), 'cancelled'),
    /**
     * For GET /api/viewing: what waits, what became of the last day's, and what keeps the list from starting
     * (null: nothing the store knows of — Core's first 90 seconds and the 2-minute gap are "within minutes"; a
     * cleanup waiting for a move is said for the list only when nothing else on it can start; a move waiting for
     * a cleanup from the list is never said for the list. Each is always said on its own line, `waitsFor`).
     */
    lists: (): { waiting: WaitingLine[]; done: DoneLine[]; waitingFor: AfterBlock | null } => {
      const t = d.now();
      const iso = (x: number) => new Date(x).toISOString();
      const list = after(d.state);
      return {
        waiting: list.map((e): WaitingLine => {
          // A cleanup held behind a move between disks, or a move held behind a cleanup from the list, waits for
          // that job whatever else holds the list ("anyway" is refused): its own line says so.
          const waitsFor = mustWait(d, mem, e);
          return {
            id: e.id,
            job: e.job,
            at: iso(e.at),
            // A move also names its items: a title's own page finds "its" waiting move again after a reload.
            // A cleanup names its titles: the Disk space card marks them as waiting.
            ...(e.job === 'move' ? { kind: e.kind, n: e.ids.length, to: e.to, ids: e.ids } : e.job === 'cleanup' ? { n: e.items.length, items: e.items } : {}),
            ...(waitsFor ? { waitsFor } : {}),
          };
        }),
        done: done(d.state)
          .filter((x) => t - x.at < DONE_KEEP)
          .map((x): DoneLine => ({
            id: x.id,
            job: x.job,
            at: iso(x.at),
            // Only one whose start is not awaited in this run: a long cleanup still running is not "cut off".
            outcome: x.outcome === 'starting' && !mem.inFlight.has(x.id) && t - x.at > STARTING_UNKNOWN ? 'interrupted' : x.outcome,
            ...(x.error ? { error: x.error } : {}),
            ...(x.summary ? { summary: x.summary } : {}),
            ...(x.errors?.length ? { errors: x.errors } : {}),
          })),
        waitingFor: heldBy(d, t) ?? (list.length && list.every((e) => mustWait(d, mem, e) === 'move') ? 'move' : null),
      };
    },
    /** For the tests: the last job started has written its outcome. */
    settled: async () => void (await mem.last),
  };
}
