import type { ArrClient } from './arr.ts';
import { compareNumbering, ENGINE_ORDER, isEngineOrder, sameNumbering, type EngineEp } from './numbering.ts';

/**
 * "Count them the same way" (Nov 29): a show's episode ordering in Plex set to TheTVDB's aired order, how the shows
 * engine numbers, so that Plex, the engine and CineHarbor agree and later downloads do not shift. And "Put back Plex's
 * own numbering", which restores exactly the value the show had before.
 *
 * Plex's side, as python-plexapi does it (read from its source, Nov 29): the show's `showOrdering` attribute ('' or
 * absent: the library's default), its allowed values in the show's preferences (GET
 * /library/metadata/{key}?includePreferences=1, read by `parseShowOrdering` in plex/plex.ts). Plex's current TV agent
 * offers `tmdbAiring`, `tvdbAiring` (TheTVDB aired: the shows engine's order), `tvdbDvd`, `tvdbAbsolute`; python-plexapi's
 * docs name the older `aired`, `dvd`, `absolute` (Nov 29: asking for `aired` where Plex offers `tvdbAiring` was refused
 * as "not offered" on the owner's Mac; `engineOrderFor` picks the one Plex offers). Set by
 * PUT /library/metadata/{key}/prefs?showOrdering=…  (`editAdvanced`), then PUT /library/metadata/{key}/refresh.
 *
 * Watched marks: Plex keeps them per episode item, and users report that a change of episode ordering can turn watched
 * episodes unwatched or move marks to other episodes (forums.plex.tv, "Plex Episodes changing from played to unplayed due
 * to online metadata source change", and the TMDB→TVDB switch thread). So each episode's mark and where it was stopped is
 * saved, by its title, in the run BEFORE the change, and once Plex has renumbered they are put back by title
 * (`/:/scrobble`, `/:/unscrobble`, `/:/progress`): an episode watched before is watched again; one unwatched before and
 * marked watched only by the change (not watched since the run began) is unmarked.
 *
 * The run, saved before every step (rule 1): `setting` → `refreshing` → `checking` → `marks` → `done` (or `failed`).
 * One run at a time over all shows (rule 4). Plex that does not answer has told nothing (rule 6): the step is asked again
 * at the next tick, and a run still open after `RUN_MS` is closed as `failed` (rule 7). The request answers at once; the
 * rest runs on the server's tick (rule 8).
 */

export const ORDER_KEY = 'plex.showOrder';
/** How long Plex is given to renumber after the refresh before the result is read as it is. */
export const CHECK_MS = 20 * 60_000;
/** The least wait after the refresh before Plex is read (it renumbers in the background). */
export const SETTLE_MS = 60_000;
/** A run still open this long is closed (`failed`, its reason said): nothing waits for ever. */
export const RUN_MS = 45 * 60_000;
/** The marks are given back for a day at most (Plex silent, or somebody watching all along): then the run is closed. */
export const MARKS_MS = 24 * 3_600_000;
const KEEP_MS = 90 * 86_400_000;

/** An episode in Plex: its item, number, title, the files of its parts (a renumbering moves no file), and its marks. */
export type Leaf = { ratingKey: string; season: number; index: number; title: string; files?: string[]; sizes?: number[]; viewCount: number; viewOffset: number; lastViewedAt: number };
/** One episode's mark before the change, with the files it was on (what the mark follows) and its title (a fallback). */
export type OrderMark = { season: number; index: number; title: string; watched: boolean; offset: number; files?: string[]; sizes?: number[] };
export type OrderPhase = 'setting' | 'refreshing' | 'checking' | 'marks' | 'done' | 'failed';
export interface OrderRun {
  seriesId: number;
  show: string;
  /** Plex's key of the show. */
  key: string;
  at: number;
  phase: OrderPhase;
  phaseAt: number;
  /** The show's ordering before ('' = the library's default): what "Put back Plex's own numbering" restores. */
  from: string;
  to: string;
  /** This run puts back the value saved by an earlier one. */
  restore?: true;
  /** Plex's ordering may have changed (the change was confirmed, or the refresh step reached): "Put back" is offered. */
  changed?: true;
  /** Each episode's watched mark and where it was stopped, before the change. */
  marks: OrderMark[];
  refreshedAt?: number;
  /** Refreshes sent (a second one after 5 minutes when Plex has not renumbered). */
  refreshes?: number;
  setTries?: number;
  /** After: Plex's numbering against the engine's (`same`, `differs`; `notKnown`: not read). */
  verdict?: 'same' | 'differs' | 'notKnown';
  seasons?: { season: number; plex: number; engine: number; differs: boolean }[];
  /** The marks put back by title (`failed`: Plex refused or did not answer). */
  marksBack?: { watched: number; unwatched: number; progress: number; failed: number; unmatched?: number };
  /** Closed before Plex renumbered: the saved marks are given back once a later read sees the new numbering. */
  marksPending?: true;
  lateTryAt?: number;
  why?: string;
  endedAt?: number;
}

/** A show's ordering in Plex: its value, the values allowed, Plex's raw setting (for the log) and the show's agent. */
export type OrderingRead = { value: string; options: string[]; raw?: { id: string; value: string; default: string; enumValues: string } | null; agent?: 'legacy' | 'new' | null };
export interface OrderPlex {
  showKey: (q: { tvdbId: number | null; title: string | null; year: number | null }) => Promise<string | null>;
  ordering: (key: string) => Promise<OrderingRead>;
  setOrdering: (key: string, value: string) => Promise<void>;
  refresh: (key: string) => Promise<void>;
  leaves: (key: string) => Promise<Leaf[]>;
  setWatched: (key: string, watched: boolean) => Promise<void>;
  setProgress: (key: string, ms: number) => Promise<void>;
}
export interface OrderDeps {
  engine: Pick<ArrClient, 'get'>;
  store: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  /** Plex, or null when it is not set up. */
  plex: () => OrderPlex | null;
  /** Why nothing may change now (somebody watching, a library job): the tap is refused. */
  busy?: () => string | null;
  /** Somebody watching: the marks step waits (a mark is never set under a playing episode). */
  watching?: () => boolean;
  log: (m: string) => void;
  now?: () => number;
}

const runs = (s: Pick<OrderDeps['store'], 'get'>) => s.get<OrderRun[]>(ORDER_KEY) ?? [];
const open = (r: OrderRun) => r.phase !== 'done' && r.phase !== 'failed';
const same = (a: OrderRun, b: OrderRun) => a.seriesId === b.seriesId && a.at === b.at;
/** Writes one run back, the list re-read first (rule 3): only this run changes. */
function put(deps: OrderDeps, run: OrderRun) {
  const now = (deps.now ?? Date.now)();
  const others = runs(deps.store).filter((r) => !same(r, run) && (open(r) || now - (r.endedAt ?? r.at) < KEEP_MS));
  deps.store.set(ORDER_KEY, [...others, run]);
}
const step = (deps: OrderDeps, run: OrderRun, phase: OrderPhase, extra: Partial<OrderRun> = {}) => {
  const now = (deps.now ?? Date.now)();
  Object.assign(run, { phase, phaseAt: now, ...extra }, phase === 'done' || phase === 'failed' ? { endedAt: now } : {});
  put(deps, run);
};

/** The last run of a show. */
export const orderRunOf = (store: Pick<OrderDeps['store'], 'get'> | undefined, seriesId: number): OrderRun | null =>
  (store ? runs(store).filter((r) => r.seriesId === seriesId).sort((a, b) => b.at - a.at)[0] : null) ?? null;

/** The owner's earlier value that "Put back" would restore: the last finished change to the engine's order, not put back since. */
export function restorable(store: OrderDeps['store'], seriesId: number): OrderRun | null {
  const mine = runs(store).filter((r) => r.seriesId === seriesId).sort((a, b) => b.at - a.at);
  const last = mine[0];
  // Any finished run whose ordering did change (review, Nov 29): a run closed as failed after the change is put back too.
  return last && !last.restore && isEngineOrder(last.to) && !open(last) && (last.changed || last.phase === 'done') && !isEngineOrder(last.from) ? last : null;
}

const running = new Set<number>();
let ticking = false;

export type OrderAnswer =
  | { ok: true; already?: true }
  | { ok: false; why: 'busy' | 'plex_off' | 'unknown' | 'not_in_plex' | 'plex_silent' | 'not_offered' | 'old_agent' | 'nothing_to_restore' | string };

/** Plex's raw showOrdering setting in one line, word for word (the report proves what Plex offered). */
export const rawSaid = (o: OrderingRead) =>
  o.raw ? `id="${o.raw.id}" value="${o.raw.value}" default="${o.raw.default}" enumValues="${o.raw.enumValues}"` : `no showOrdering setting (agent: ${o.agent ?? 'not told'}; the show's own value "${o.value}")`;

/**
 * The value that makes Plex count like the shows engine, among those Plex offers for this show: the current agent's
 * `tvdbAiring`, else the older `aired`. Plex listing no values: `tvdbAiring`, unless the show is matched with Plex's older
 * agent (its guid com.plexapp.agents.*), which has no per-show ordering at all (`old_agent`). Values listed without
 * either: `not_offered`.
 */
export function engineOrderFor(o: OrderingRead): string | 'not_offered' | 'old_agent' {
  if (!o.options.length) return o.agent === 'legacy' && !o.raw ? 'old_agent' : ENGINE_ORDER;
  return o.options.find((v) => v === 'tvdbAiring') ?? o.options.find((v) => v === 'aired') ?? 'not_offered';
}

/** What a job that may refuse a numbering change is doing now (each read from its own saved record). */
export interface OrderJobs {
  libraryMove: boolean;
  itemsMoving: boolean;
  diskRename: boolean;
  diskErase: boolean;
  organize: boolean;
  stopEverything: boolean;
  diskDisconnected: boolean;
  moveMac: boolean;
  seasonPlace: boolean;
  watching: boolean;
}

/**
 * Why a numbering change may not start now (Nov 29): only a job that is really running and touches what the change
 * touches - Plex's items of the show, their files, or Plex itself. Not the engines starting or held (Sonarr is only
 * read; one that does not answer is `unknown`), nor an update on its way (the run is saved and carried on after the
 * restart), nor the self-test of the ways to watch: those refused the owner's first tap on Nov 29 with "the library is
 * busy" while State now showed nothing running. The code names the job, and the card says it in plain words.
 */
export function orderBusyOf(j: OrderJobs): string | null {
  if (j.watching) return 'viewing_now';
  if (j.libraryMove) return 'library_move_running';
  if (j.itemsMoving) return 'move_running';
  if (j.diskRename) return 'rename_running';
  if (j.diskErase) return 'disk_erase_running';
  if (j.organize) return 'organize_running';
  if (j.stopEverything) return 'stop_everything';
  if (j.diskDisconnected) return 'disk_disconnected';
  if (j.moveMac) return 'move_preparing';
  if (j.seasonPlace) return 'season_place_running';
  return null;
}

/**
 * The owner's tap: "Count them the same way" (`restore` false) or "Put back Plex's own numbering" (`restore` true).
 * Everything is read first; the run is saved with the owner's previous value and the marks before the change is sent.
 */
export async function orderConfirm(deps: OrderDeps, seriesId: number, restore = false): Promise<OrderAnswer> {
  const a = await confirm(deps, seriesId, restore);
  // Every refusal said with its exact reason (Nov 29: a refusal the log did not name could not be told afterwards).
  if (!a.ok) deps.log(`Plex numbering: show ${seriesId}: "${restore ? 'Put back' : 'Count them the same way'}" refused (${a.why}); nothing was changed`);
  return a;
}

async function confirm(deps: OrderDeps, seriesId: number, restore: boolean): Promise<OrderAnswer> {
  const now = deps.now ?? Date.now;
  if (running.has(seriesId)) return { ok: false, why: 'busy' };
  running.add(seriesId);
  try {
    const mine = runs(deps.store).find((r) => r.seriesId === seriesId && open(r));
    if (mine) return { ok: true, already: true };
    // One run at a time over all shows: Plex renumbers one show at a time well, and the tick follows one.
    if (runs(deps.store).some(open)) return { ok: false, why: 'busy' };
    const notNow = deps.busy?.();
    if (notNow) return { ok: false, why: notNow };
    const plex = deps.plex();
    if (!plex) return { ok: false, why: 'plex_off' };
    const earlier = restore ? restorable(deps.store, seriesId) : null;
    if (restore && !earlier) return { ok: false, why: 'nothing_to_restore' };
    const series = await deps.engine.get<{ title?: string; year?: number; tvdbId?: number }>(`/series/${seriesId}`).catch(() => null);
    if (!series) return { ok: false, why: 'unknown' };
    let key: string | null;
    let current: OrderingRead;
    let leaves: Leaf[];
    try {
      key = earlier?.key ?? (await plex.showKey({ tvdbId: series.tvdbId ?? null, title: series.title ?? null, year: series.year ?? null }));
      if (!key) return { ok: false, why: 'not_in_plex' };
      current = await plex.ordering(key);
      leaves = await plex.leaves(key);
    } catch {
      return { ok: false, why: 'plex_silent' };
    }
    const name = `${series.title ?? `show ${seriesId}`}${series.year ? ` (${series.year})` : ''}`;
    // Plex's setting word for word: the next report proves what Plex offered and what was asked.
    deps.log(`Plex numbering: ${name}: Plex's ordering setting: ${rawSaid(current)}; values read: ${current.options.map((v) => `"${v}"`).join(', ') || 'none'}`);
    const want = earlier ? earlier.from : engineOrderFor(current);
    if (want === 'old_agent' || want === 'not_offered') return { ok: false, why: want };
    const to = want;
    // '' (the library's default) is always allowed: Plex may not list it among the values.
    if (current.options.length && to !== '' && !current.options.includes(to)) return { ok: false, why: 'not_offered' };
    if (current.value === to || (!earlier && isEngineOrder(current.value))) return { ok: true, already: true };
    // Re-read after the awaits (rule 3): another device may have started one meanwhile.
    if (runs(deps.store).some(open)) return { ok: false, why: 'busy' };
    const at = now();
    const run: OrderRun = {
      seriesId,
      show: name,
      key,
      at,
      phase: 'setting',
      phaseAt: at,
      from: current.value,
      to,
      ...(restore ? { restore: true as const } : {}),
      marks: leaves.map((l) => ({ season: l.season, index: l.index, title: l.title, watched: l.viewCount > 0, offset: l.viewCount > 0 ? 0 : l.viewOffset, ...(l.files?.length ? { files: l.files } : {}), ...(l.sizes?.length ? { sizes: l.sizes } : {}) })),
      setTries: 1,
    };
    // The intent first (rule 1): a restart from here on finds the run, and the owner's earlier value is never lost.
    put(deps, run);
    deps.log(`Plex numbering: ${run.show} from "${run.from || 'library default'}" to "${run.to || 'library default'}"; ${run.marks.filter((m) => m.watched).length} watched mark(s) and ${run.marks.filter((m) => m.offset > 0).length} stop(s) saved by title first`);
    try {
      await plex.setOrdering(key, to);
    } catch (err) {
      // Not known whether Plex took it: the tick reads the show's ordering and decides.
      deps.log(`Plex numbering: ${run.show}: Plex did not confirm the change (${err instanceof Error ? err.message : String(err)}); asked again at the next round`);
      return { ok: true };
    }
    await refreshStep(deps, plex, run);
    return { ok: true };
  } finally {
    running.delete(seriesId);
  }
}

async function refreshStep(deps: OrderDeps, plex: OrderPlex, run: OrderRun) {
  step(deps, run, 'refreshing', { changed: true });
  try {
    await plex.refresh(run.key);
    step(deps, run, 'checking', { refreshedAt: (deps.now ?? Date.now)(), refreshes: (run.refreshes ?? 0) + 1 });
  } catch (err) {
    deps.log(`Plex numbering: ${run.show}: Plex did not take the refresh (${err instanceof Error ? err.message : String(err)}); asked again at the next round`);
  }
}

/** Plex's seasons against the engine's (null: one of them did not answer). */
async function compare(deps: OrderDeps, plex: OrderPlex, run: OrderRun) {
  const [eps, leaves] = await Promise.all([deps.engine.get<EngineEp[]>(`/episode?seriesId=${run.seriesId}`).catch(() => null), plex.leaves(run.key).catch(() => null)]);
  if (!Array.isArray(eps) || !Array.isArray(leaves)) return null;
  return compareNumbering(eps, leaves.map((l) => ({ season: l.season, index: l.index, title: l.title, sizes: [] })), (deps.now ?? Date.now)());
}

/** A title as marks are matched by it: exact words, part marks kept ("Black Tide (2)" is not "Black Tide (1)"). */
const markTitle = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const meets = (a: (string | number)[] | undefined, b: (string | number)[] | undefined) => !!a?.length && !!b?.length && a.some((x) => b.includes(x));

/**
 * The saved mark of each episode in Plex's order now (re-review, Nov 29): a mark follows the episode's FILE - a
 * renumbering moves no file - by the paths of its parts, else their sizes; the title (exact words, unique in the season
 * on both sides) only for an episode no file tells. Two saved marks of one file that say different things: ambiguous.
 */
function matchMarks(marks: OrderMark[], leaves: Leaf[]): Map<Leaf, OrderMark | 'ambiguous'> {
  const out = new Map<Leaf, OrderMark | 'ambiguous'>();
  const one = (xs: OrderMark[]) => (!xs.length ? null : xs.every((m) => m.watched === xs[0].watched && m.offset === xs[0].offset) ? xs[0] : 'ambiguous' as const);
  for (const l of leaves) {
    const byFile = one(marks.filter((m) => meets(m.files, l.files)));
    const bySize = byFile ? null : one(marks.filter((m) => !m.files?.length && meets(m.sizes, l.sizes)));
    let found = byFile ?? bySize;
    if (!found && !l.files?.length) {
      const t = markTitle(l.title);
      const twice = leaves.filter((x) => x.season === l.season && markTitle(x.title) === t).length > 1;
      const saved = marks.filter((m) => m.season === l.season && markTitle(m.title) === t);
      if (t && !twice && saved.length === 1) found = saved[0];
      else if (t && !twice && saved.length > 1) found = 'ambiguous';
    }
    if (found) out.set(l, found);
  }
  return out;
}

/** Plex's items now hold other files or titles than before the change: the change has reached the episodes. */
export function marksMoved(marks: OrderMark[], leaves: Leaf[]): boolean {
  if (marks.length !== leaves.length) return true;
  return leaves.some((l) => {
    const m = marks.find((x) => x.season === l.season && x.index === l.index);
    if (!m) return true;
    if (m.files?.length && l.files?.length) return !(m.files.length === l.files.length && m.files.every((f) => l.files!.includes(f)));
    return markTitle(m.title) !== markTitle(l.title);
  });
}

/**
 * The marks given back (re-review, Nov 29). Each episode in Plex's order now gets the saved mark of its own file
 * (`matchMarks`): watched or not, and its stop - a stop the change moved onto an episode whose file had none is
 * cleared. An episode the owner changed since the run began (Plex's last view after its start) is left alone. An
 * episode no file or title tells keeps what Plex has, except a mark that plainly moved onto it: the saved mark of its
 * own number belonged to a file now found at another episode (marks stay on Plex's items). The others are counted
 * (`unmatched`) and said on the card.
 */
export async function putMarksBack(plex: Pick<OrderPlex, 'setWatched' | 'setProgress'>, run: Pick<OrderRun, 'key' | 'marks' | 'at'>, leaves: Leaf[]): Promise<NonNullable<OrderRun['marksBack']>> {
  const back = { watched: 0, unwatched: 0, progress: 0, failed: 0, unmatched: 0 };
  const matched = matchMarks(run.marks, leaves);
  const used = new Set([...matched.values()].filter((m): m is OrderMark => m !== 'ambiguous'));
  const set = async (l: Leaf, watched: boolean, offset: number) => {
    const nowWatched = l.viewCount > 0;
    if (watched && !nowWatched) {
      await plex.setWatched(l.ratingKey, true);
      back.watched++;
      return;
    }
    if (!watched && nowWatched) {
      await plex.setWatched(l.ratingKey, false);
      back.unwatched++;
      if (offset > 0) {
        await plex.setProgress(l.ratingKey, offset);
        back.progress++;
      }
      return;
    }
    if (!watched && (l.viewOffset ?? 0) !== offset) {
      await plex.setProgress(l.ratingKey, offset);
      back.progress++;
    }
  };
  for (const l of leaves) {
    if (l.lastViewedAt * 1000 > run.at) continue; // the owner's own change since the start
    const m = matched.get(l);
    try {
      if (m === 'ambiguous') back.unmatched += l.viewCount > 0 || l.viewOffset > 0 ? 1 : 0;
      else if (m) await set(l, m.watched, m.watched ? 0 : m.offset);
      else {
        const before = run.marks.find((x) => x.season === l.season && x.index === l.index);
        const movedHere = !!before && used.has(before) && !matched.has(l) && (before.watched === l.viewCount > 0) && (before.watched || before.offset === l.viewOffset);
        if (movedHere && (l.viewCount > 0 || l.viewOffset > 0)) await set(l, false, 0);
        else if (l.viewCount > 0 || l.viewOffset > 0) back.unmatched++;
      }
    } catch {
      back.failed++;
    }
  }
  return back;
}

/** Carries the open run on: the server's timer (every minute), after a restart, and right after the tap. One at a time. */
export async function orderTick(deps: OrderDeps): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const now = (deps.now ?? Date.now)();
    for (const run of runs(deps.store).filter(open)) {
      if (running.has(run.seriesId)) continue;
      const plex = deps.plex();
      if (!plex) {
        // Plex taken out of the settings meanwhile: nothing can be read or given back.
        if (now - run.at > MARKS_MS) step(deps, run, 'failed', { why: 'plex_off' });
        continue;
      }
      if (now - run.at > RUN_MS && run.phase !== 'marks') {
        // Past the limit (review, Nov 29): a run whose ordering may have changed always gives the saved marks back; only
        // one whose ordering is read back unchanged is closed as failed. Plex silent in `setting`: asked again.
        if (run.phase === 'setting') {
          const o = await plex.ordering(run.key).catch(() => null);
          if (!o) {
            if (now - run.at > MARKS_MS) step(deps, run, 'failed', { why: 'setting_too_long' });
            continue;
          }
          if (o.value !== run.to) {
            step(deps, run, 'failed', { why: 'setting_too_long' });
            continue;
          }
        }
        deps.log(`Plex numbering: ${run.show}: not finished in ${Math.round(RUN_MS / 60_000)} minutes (left in ${run.phase}); the saved marks are given back now`);
        const seasons = isEngineOrder(run.to) ? await compare(deps, plex, run) : null;
        step(deps, run, 'marks', { changed: true, why: `${run.phase}_too_long`, verdict: !seasons ? 'notKnown' : seasons.some((x) => x.differs) ? 'differs' : 'same' });
      }
      if (run.phase === 'setting') {
        const o = await plex.ordering(run.key).catch(() => null);
        if (!o) continue; // not known: asked again
        if (o.value === run.to) await refreshStep(deps, plex, run);
        else if ((run.setTries ?? 0) >= 3) step(deps, run, 'failed', { why: 'not_set' });
        else {
          run.setTries = (run.setTries ?? 0) + 1;
          put(deps, run);
          await plex.setOrdering(run.key, run.to).catch(() => null);
        }
      } else if (run.phase === 'refreshing') await refreshStep(deps, plex, run);
      else if (run.phase === 'checking') {
        const since = now - (run.refreshedAt ?? run.phaseAt);
        if (since < SETTLE_MS) continue;
        const seasons = await compare(deps, plex, run);
        // Put back to Plex's own numbering: nothing to compare with; read once Plex had the time to renumber.
        const settled = isEngineOrder(run.to) ? !!seasons && seasons.length > 0 && seasons.filter((s) => s.comparable).every(sameNumbering) && seasons.some((s) => s.comparable) : since >= 2 * SETTLE_MS;
        if (settled || since >= CHECK_MS) {
          const verdict = !seasons ? 'notKnown' : !isEngineOrder(run.to) ? undefined : seasons.some((s) => s.differs) ? 'differs' : 'same';
          step(deps, run, 'marks', { ...(verdict ? { verdict } : {}), ...(seasons ? { seasons: seasons.map((s) => ({ season: s.season, plex: s.plex, engine: s.engine, differs: s.differs })) } : {}) });
        } else if (since >= 5 * 60_000 && (run.refreshes ?? 0) < 2) await refreshStep(deps, plex, run);
      }
      if (run.phase === 'marks') {
        // Not while somebody watches (a mark set under a playing episode), nor while Plex is silent, nor before Plex has
        // renumbered (the marks would be read where they still are): asked again, for a day at most; then closed with
        // the saved marks kept (`marksPending`), given back once a later read sees the new numbering.
        const watching = !!deps.watching?.();
        const leaves = watching ? null : await plex.leaves(run.key).catch(() => null);
        const reached = leaves ? await renumbered(deps, plex, run, leaves) : false;
        if (!leaves || !reached) {
          if (now - run.at > MARKS_MS) step(deps, run, 'failed', { why: watching ? 'marks_viewing_now' : !leaves ? 'marks_plex_silent' : 'not_renumbered', marksPending: true });
          continue;
        }
        const back = await putMarksBack(plex, run, leaves);
        step(deps, run, 'done', { marksBack: back });
        deps.log(`Plex numbering: ${run.show} now "${run.to || 'library default'}"${run.verdict ? ` (${run.verdict === 'same' ? 'Plex counts as the shows engine' : run.verdict === 'differs' ? 'Plex still counts some seasons otherwise' : 'not read'})` : ''}; marks put back by title: ${back.watched} watched, ${back.unwatched} unmarked, ${back.progress} stop(s)${back.failed ? `, ${back.failed} refused` : ''}`);
      }
    }
    await lateMarks(deps);
  } finally {
    ticking = false;
  }
}

/** The change has reached Plex's episodes: its items hold other files than before, or (to the engine's order) Plex reads as renumbered. */
async function renumbered(deps: OrderDeps, plex: OrderPlex, run: OrderRun, leaves: Leaf[]): Promise<boolean> {
  if (marksMoved(run.marks, leaves)) return true;
  if (!isEngineOrder(run.to)) return false;
  const seasons = await compare(deps, plex, run);
  return !!seasons && seasons.some((x) => x.comparable) && seasons.filter((x) => x.comparable).every(sameNumbering);
}

/**
 * A run closed before Plex renumbered (`marksPending`): every half hour its show is read again, and once the new
 * numbering is there the saved marks are given back (nobody watching). One at a time, with the open runs' round.
 */
export async function lateMarks(deps: OrderDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const plex = deps.plex();
  if (!plex || deps.watching?.()) return;
  for (const run of runs(deps.store).filter((r) => r.marksPending && !open(r))) {
    if (run.lateTryAt && now - run.lateTryAt < 30 * 60_000) continue;
    run.lateTryAt = now;
    put(deps, run);
    const leaves = await plex.leaves(run.key).catch(() => null);
    if (!leaves || !(await renumbered(deps, plex, run, leaves))) continue;
    const back = await putMarksBack(plex, run, leaves);
    delete run.marksPending;
    put(deps, Object.assign(run, { marksBack: back }));
    deps.log(`Plex numbering: ${run.show} renumbered after its run closed; marks given back: ${back.watched} watched, ${back.unwatched} unmarked, ${back.progress} stop(s)`);
  }
}

/** State now's line: the last run; `!!` for a run open past its limit, or marks Plex refused. */
export function orderLine(get: <T>(k: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const all = get<OrderRun[]>(ORDER_KEY) ?? [];
  const last = [...all].sort((a, b) => b.at - a.at)[0];
  const broken: string[] = [];
  for (const r of all) {
    if (open(r) && r.phase !== 'marks' && now - r.at > RUN_MS + 10 * 60_000) broken.push(`${r.show}: Plex numbering still ${r.phase} since ${new Date(r.phaseAt).toISOString()} (the round should have moved it on)`);
    if (open(r) && r.phase === 'marks' && now - r.phaseAt > 3_600_000) broken.push(`${r.show}: the watched marks wait to be given back since ${new Date(r.phaseAt).toISOString()} (Plex silent, or somebody watching)`);
    if (r.marksPending) broken.push(`${r.show}: the watched marks wait for Plex to renumber the show (kept, given back once it has)`);
    if (r.marksBack?.failed) broken.push(`${r.show}: ${r.marksBack.failed} watched mark(s) Plex did not take back after the numbering change`);
  }
  // The shows whose last finished run left Plex counting like the shows engine.
  const lastDone = new Map<number, OrderRun>();
  for (const r of all.filter((x) => x.phase === 'done').sort((a, b) => a.at - b.at)) lastDone.set(r.seriesId, r);
  const counted = [...lastDone.values()].filter((r) => isEngineOrder(r.to)).length;
  return {
    machine: 'Plex numbering changed by CineHarbor',
    state: last ? `${last.show}: ${last.phase}${last.why ? ` (${last.why})` : ''}${last.verdict ? ` · ${last.verdict}` : ''} · ${counted} show(s) counted like the download program` : 'none',
    ...(last ? { since: new Date(last.phaseAt).toISOString() } : {}),
    broken,
  };
}

/** The report's lines: every run kept (90 days), with the earlier value and the marks put back. */
export function orderReport(get: <T>(k: string) => T | null): string {
  const all = (get<OrderRun[]>(ORDER_KEY) ?? []).sort((a, b) => b.at - a.at);
  if (!all.length) return 'none';
  return all
    .map((r) => `${new Date(r.at).toISOString().slice(0, 16)}Z ${r.show}${r.restore ? ' (put back)' : ''}: "${r.from || 'library default'}" → "${r.to || 'library default'}" · ${r.phase}${r.why ? ` (${r.why})` : ''}${r.verdict ? ` · ${r.verdict}` : ''}${r.seasons?.length ? ` · ${r.seasons.map((s) => `S${String(s.season).padStart(2, '0')} ${s.plex}/${s.engine}${s.differs ? ' differs' : ''}`).join(', ')}` : ''} · ${r.marks.filter((m) => m.watched).length} watched saved${r.marksBack ? `; put back: ${r.marksBack.watched} watched, ${r.marksBack.unwatched} unmarked, ${r.marksBack.progress} stops${r.marksBack.failed ? `, ${r.marksBack.failed} refused` : ''}` : ''}`)
    .join('\n');
}

/** For the tests: the single-flight sets emptied (a new Core). */
export const forgetOrderFlights = () => {
  running.clear();
  ticking = false;
};
