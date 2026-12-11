import type { Store } from './manualimport.ts';
import { atWorkBusy, engineWork, numbered, seasonConfirm, seasonFlightBusy, seasonRunOf, showRunOpen, type AtWork, type SeasonConfirm, type SeasonDeps } from './placeseason.ts';

/**
 * "Put N files in place" while the shows engine is at work for those episodes (Dec 5, the owner's season: E22 was 79 %
 * downloaded, and the OK only said "busy, try again in a few minutes", so the owner had to guess what and come back).
 *
 * Now the OK that `seasonConfirm` refuses with `engine_busy` is kept as a waiting request (rule 1): exactly the files the
 * sheet showed (`paths`, `aside`, `bring`), the episodes they go to, and what the engine was doing (which episode is
 * downloading and until when, or its own work of adding downloads to the library). Nothing is held: the files stay where
 * they are. The season's own tick (`seasonTick`, every 2 minutes while the engines are ready) asks the engine about those
 * episodes; once it is free, `seasonConfirm` is asked again with the very same OK. It plans the season again (rule 3):
 * a plan other than the one the owner OK'd (a download came into a target) moves nothing and the request ends `changed`.
 * While somebody watches (or anything else `deps.busy` names) it does not try. It waits at most `WAIT_MS` (the download
 * may stall), then ends `expired` saying what it waited for (rule 7). One open request per show (rule 4); "Do not wait"
 * ends it. A restart in the middle of a try (`trying`): the season's run, if one was saved, is the outcome; else it waits
 * again.
 */
export const SEASON_WAIT_KEY = 'library.seasonWait';
/** How long the owner's OK waits for the engine at most. */
export const WAIT_MS = 6 * 3_600_000;
/** Past its limit by this much and still open: nothing is ending it (the tick runs only while the engines are ready). */
const LATE_MS = 30 * 60_000;
/** Ended requests are kept a week (the season says the outcome; the report names them). */
const KEEP_MS = 7 * 86_400_000;

export type WaitEnd = 'started' | 'changed' | 'expired' | 'cancelled' | 'failed';
export interface SeasonWait {
  seriesId: number;
  season: number;
  show: string;
  at: number;
  /** The limit: nothing is tried after it. */
  until: number;
  /** The owner's OK, as the sheet sent it. */
  paths: string[];
  aside: string[];
  bring: string[];
  phase: 'waiting' | 'trying' | 'ended';
  phaseAt: number;
  /** What the engine was doing at the last look (the episodes asked about are its `targets`). */
  atWork: AtWork;
  seenAt: number;
  /** Something else keeps it from trying now (`viewing_now`, the library busy, the engine not answering). */
  blocked?: string | null;
  end?: WaitEnd;
  /** `expired`: what it waited for (`downloading`, `engine`, or what blocked it); `failed`: the refusal. */
  why?: string;
  /** `started`: the run it began (its `at`). */
  runAt?: number;
  endedAt?: number;
}

/** What the season and the OK's answer show (the web's `SeasonWaitView`). */
export type WaitView = {
  season: number;
  at: number;
  phase: SeasonWait['phase'];
  until: number;
  files: number;
  bring: number;
  /** The downloads of target episodes, with minutes left as of now (null: not known), and how much is in. */
  downloads: { season: number | null; number: number | null; minutesLeft: number | null; progress: number | null; state: 'downloading' | 'adding' | 'stuck' }[];
  /** The engine's own work (adding downloads to the library), with no download of a target in its queue. */
  engine: boolean;
  blocked: string | null;
  end: WaitEnd | null;
  why: string | null;
  endedAt: number | null;
};
export type WaitAnswer = SeasonConfirm | { ok: true; files: 0; waiting: WaitView; already?: true } | { ok: false; why: 'waiting_other' };

const all = (store: Store) => store.get<SeasonWait[]>(SEASON_WAIT_KEY) ?? [];
const sameWait = (a: SeasonWait, b: SeasonWait) => a.seriesId === b.seriesId && a.season === b.season && a.at === b.at;
const isOpen = (w: SeasonWait) => w.phase !== 'ended';
/** Writes one request back, re-reading the list first (rule 3): only this one changes. */
function put(store: Store, w: SeasonWait, now: number) {
  const others = all(store).filter((x) => !sameWait(x, w) && (isOpen(x) || now - (x.endedAt ?? x.at) < KEEP_MS));
  store.set(SEASON_WAIT_KEY, [...others, w]);
}
/** The request as stored now (null: gone). */
const reread = (store: Store, w: SeasonWait) => all(store).find((x) => sameWait(x, w)) ?? null;
export const openWaitOf = (store: Store, seriesId: number): SeasonWait | null => all(store).find((w) => w.seriesId === seriesId && isOpen(w)) ?? null;
const sNN = (n: number) => `S${String(n).padStart(2, '0')}`;

export function waitView(w: SeasonWait, now: number): WaitView {
  return {
    season: w.season,
    at: w.at,
    phase: w.phase,
    until: w.until,
    files: w.paths.length,
    bring: w.bring.length,
    downloads: w.atWork.downloads.map((d) => ({ season: d.season, number: d.number, minutesLeft: d.endsAt == null ? null : Math.max(0, Math.round((d.endsAt - now) / 60_000)), progress: d.progress, state: d.state })),
    engine: !w.atWork.downloads.length && w.atWork.commands.length > 0,
    blocked: w.blocked ?? null,
    end: w.end ?? null,
    why: w.why ?? null,
    endedAt: w.endedAt ?? null,
  };
}
/**
 * The show's requests the seasons show: each season's latest, while open, or ended in the last day (a cancel only for
 * ten minutes; one that started a run is said by the run's own line).
 */
export function waitViews(store: Store, seriesId: number, now: number): WaitView[] {
  const mine = all(store).filter((w) => w.seriesId === seriesId).sort((a, b) => b.at - a.at);
  const seen = new Set<number>();
  return mine
    .filter((w) => !seen.has(w.season) && !!seen.add(w.season))
    .filter((w) => isOpen(w) || (w.end !== 'started' && now - (w.endedAt ?? w.at) < (w.end === 'cancelled' ? 10 * 60_000 : 86_400_000)))
    .map((w) => waitView(w, now));
}

/**
 * The owner's OK from the season's sheet: carried out now when it can be; refused because the engine is at work for
 * those episodes, it is kept as a waiting request and the answer says what it waits for.
 */
export async function seasonConfirmOrWait(deps: SeasonDeps, seriesId: number, season: number, paths: string[], aside: string[], bring: string[]): Promise<WaitAnswer> {
  const now = deps.now ?? Date.now;
  const waiting = (): WaitAnswer | null => {
    const o = openWaitOf(deps.store, seriesId);
    if (!o) return null;
    // One request per show: the other season waits first (two seasons of a show share the engine's records).
    if (o.season !== season) return { ok: false, why: 'waiting_other' };
    return { ok: true, files: 0, waiting: waitView(o, now()), already: true };
  };
  const before = waiting();
  if (before) return before;
  const a = await seasonConfirm(deps, seriesId, season, paths, aside, bring, 'sheet');
  if (a.ok || a.why !== 'engine_busy' || !('atWork' in a)) return a;
  // Another device may have saved one meanwhile (rule 3).
  const again = waiting();
  if (again) return again;
  const at = now();
  const w: SeasonWait = { seriesId, season, show: a.show, at, until: at + WAIT_MS, paths, aside, bring, phase: 'waiting', phaseAt: at, atWork: a.atWork, seenAt: at };
  put(deps.store, w, at);
  deps.log(`Put each file in its own episode, from the library: ${a.show} ${sNN(season)} - the shows engine is at work for these episodes (${workWords(a.atWork, at)}); the owner's OK waits (until ${new Date(w.until).toISOString().slice(0, 16)}Z at most)`);
  return { ok: true, files: 0, waiting: waitView(w, at) };
}

function workWords(w: AtWork, now: number): string {
  const d = w.downloads.map((x) => `${x.number != null ? `E${String(x.number).padStart(2, '0')}` : `episode ${x.episodeId}`} ${x.state}${x.endsAt != null ? `, ${Math.max(0, Math.round((x.endsAt - now) / 60_000))} min left` : ''}${x.progress != null ? `, ${Math.round(x.progress * 100)} %` : ''}`);
  return [...d, ...(w.commands.length ? [`its own work: ${w.commands.join(', ')}`] : [])].join('; ') || 'nothing named';
}

/** Home's card of a download: how many files a waiting OK of its show waits for it with (0: none). */
export function waitingFor(store: Store, seriesId: number, episodeId: number): number {
  const w = openWaitOf(store, seriesId);
  return w && w.atWork.downloads.some((d) => d.episodeId === episodeId) ? w.paths.length + w.bring.length : 0;
}

/** "Do not wait": the request ends; a try already under way cannot be stopped (`starting`). */
export function seasonWaitCancel(store: Store, seriesId: number, season: number, now: number): { ok: true } | { ok: false; why: 'gone' | 'starting' } {
  const w = all(store).find((x) => x.seriesId === seriesId && x.season === season && isOpen(x));
  if (!w) return { ok: false, why: 'gone' };
  if (w.phase === 'trying') return { ok: false, why: 'starting' };
  put(store, { ...w, phase: 'ended', phaseAt: now, end: 'cancelled', endedAt: now }, now);
  return { ok: true };
}

/** Requests tried in this run of Core (a stored `trying` not here was cut by a restart). */
const tryingNow = new Set<number>();
/** Refusals of `seasonConfirm` that end the request: what it was to do did not happen and cannot by waiting. */
const FAILS = new Set(['move_failed', 'refused', 'disk_unread']);

/** Called by `seasonTick` (inside its single flight), after the open runs were carried on. */
export async function seasonWaitTick(deps: SeasonDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  for (const first of all(deps.store).filter(isOpen)) {
    const w = reread(deps.store, first);
    if (!w || !isOpen(w)) continue;
    const end = (x: SeasonWait, e: WaitEnd, extra: Partial<SeasonWait> = {}) => {
      const t = now();
      put(deps.store, { ...x, ...extra, phase: 'ended', phaseAt: t, end: e, endedAt: t }, t);
      deps.log(`Put each file in its own episode, from the library: ${x.show} ${sNN(x.season)} - the waiting OK ended: ${e}${extra.why ? ` (${extra.why})` : ''}`);
    };
    if (w.phase === 'trying') {
      if (tryingNow.has(w.seriesId)) continue;
      // Cut by a restart: a run saved since the try began is its outcome (it is carried on as a run); else wait again.
      const r = seasonRunOf(deps.store, w.seriesId, w.season);
      if (r && r.at >= w.phaseAt) end(w, 'started', { runAt: r.at });
      else put(deps.store, { ...w, phase: 'waiting', phaseAt: now() }, now());
      continue;
    }
    if (now() >= w.until) {
      end(w, 'expired', { why: w.atWork.downloads.length ? 'downloading' : w.blocked ? w.blocked : 'engine' });
      continue;
    }
    // A run of the show is on its way (this request's own, or another): not now.
    if (seasonFlightBusy(w.seriesId) || showRunOpen(deps.store, w.seriesId)) continue;
    const notNow = deps.busy?.();
    if (notNow) {
      put(deps.store, { ...w, blocked: notNow }, now());
      continue;
    }
    const work = await engineWork(deps.engine, w.seriesId, w.atWork.targets.map((t) => t.id), now());
    const cur = reread(deps.store, w);
    if (!cur || cur.phase !== 'waiting') continue; // "Do not wait" overtook the look
    if (work === 'silent') {
      put(deps.store, { ...cur, blocked: 'engine_silent' }, now());
      continue;
    }
    if (atWorkBusy(work)) {
      put(deps.store, { ...cur, atWork: numbered(work, cur.atWork.targets), seenAt: now(), blocked: null }, now());
      continue;
    }
    // Free: the very same OK, its intent saved first (a restart in the middle is settled above).
    const tryAt = now();
    put(deps.store, { ...cur, phase: 'trying', phaseAt: tryAt, blocked: null }, tryAt);
    tryingNow.add(cur.seriesId);
    let a: SeasonConfirm;
    try {
      a = await seasonConfirm(deps, cur.seriesId, cur.season, cur.paths, cur.aside, cur.bring, 'sheet');
    } catch (err) {
      a = { ok: false, why: err instanceof Error ? err.message : String(err) };
    } finally {
      tryingNow.delete(cur.seriesId);
    }
    const after = reread(deps.store, cur) ?? { ...cur, phase: 'trying' as const, phaseAt: tryAt };
    if (a.ok) {
      const r = seasonRunOf(deps.store, cur.seriesId, cur.season);
      end(after, 'started', r && r.at >= tryAt ? { runAt: r.at } : {});
    } else if (a.why === 'changed' || a.why === 'no_files') end(after, 'changed');
    else if (FAILS.has(a.why)) end(after, 'failed', { why: a.why });
    else if (a.why === 'engine_busy' && 'atWork' in a) put(deps.store, { ...after, phase: 'waiting', phaseAt: now(), atWork: numbered(a.atWork, a.atWork.targets.length ? a.atWork.targets : cur.atWork.targets), seenAt: now() }, now());
    else put(deps.store, { ...after, phase: 'waiting', phaseAt: now(), blocked: a.why }, now());
  }
}

/** State now's line: the open requests; `!!` for one past its limit that nothing ended, or a try stuck. */
export function seasonWaitLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const ws = get<SeasonWait[]>(SEASON_WAIT_KEY) ?? [];
  const open = ws.filter(isOpen);
  const broken: string[] = [];
  for (const w of open) {
    if (now > w.until + LATE_MS) broken.push(`${w.show} ${sNN(w.season)}: the owner's OK is still waiting since ${new Date(w.at).toISOString()}, past its limit (${new Date(w.until).toISOString()}); nothing ended it (the season's tick runs only while the engines are ready)`);
    else if (w.phase === 'trying' && now - w.phaseAt > LATE_MS) broken.push(`${w.show} ${sNN(w.season)}: the waiting OK has been trying since ${new Date(w.phaseAt).toISOString()}`);
  }
  const last = [...ws].sort((a, b) => b.at - a.at)[0];
  return {
    machine: 'Season OKs waiting for the shows engine',
    state: open.length ? open.map((w) => `${w.show} ${sNN(w.season)}: ${w.phase}${w.blocked ? ` (${w.blocked})` : ''}, ${workWords(w.atWork, now)}, until ${new Date(w.until).toISOString().slice(0, 16)}Z`).join(' · ') : last ? `none waiting · last: ${last.show} ${sNN(last.season)} ${last.end ?? last.phase}` : 'none in 7 d',
    ...(open[0] ? { since: new Date(open[0].at).toISOString() } : last ? { since: new Date(last.endedAt ?? last.at).toISOString() } : {}),
    broken,
  };
}

/** The report's lines: each request of the last 7 days. */
export function seasonWaitReport(get: <T>(key: string) => T | null): string {
  const ws = (get<SeasonWait[]>(SEASON_WAIT_KEY) ?? []).sort((a, b) => b.at - a.at);
  if (!ws.length) return 'none in 7 days';
  return ws.map((w) => `${new Date(w.at).toISOString().slice(0, 16)}Z ${w.show} ${sNN(w.season)}: waiting OK for ${w.paths.length} file(s)${w.aside.length ? `, ${w.aside.length} set aside` : ''}${w.bring.length ? `, ${w.bring.length} to bring` : ''} - ${w.phase}${w.end ? ` ${w.end}` : ''}${w.why ? ` (${w.why})` : ''}${w.blocked ? ` (also waiting: ${w.blocked})` : ''} · last look ${new Date(w.seenAt).toISOString().slice(0, 16)}Z: ${workWords(w.atWork, w.seenAt)} · limit ${new Date(w.until).toISOString().slice(0, 16)}Z${w.runAt ? ` · run ${new Date(w.runAt).toISOString().slice(0, 16)}Z` : ''}`).join('\n');
}
