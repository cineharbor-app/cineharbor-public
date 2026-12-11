import { movePausing } from '../system/movemac.ts';
import { lowSpaceHeld } from '../system/lowspace.ts';
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { fromSite, rememberedSite, searchRest, siteIndexer, siteTracker } from '../sites/index.ts';
import { PRIVATE_PROFILE } from '../sites/site.ts';
import { engineKindOf, isEngineCategory } from './categories.ts';

/**
 * Pause / resume all downloading. Only torrents that are still downloading are stopped — seeding
 * keeps going (private trackers count seeding time; stopping it could earn a hit-and-run), and so does a
 * torrent qBittorrent is checking, moving or getting ready, and a private site's torrent that was whole once and is mending
 * itself or resting in a state that downloads nothing (`isDownload`) — and new torrents are added stopped while paused. Resume starts every unfinished download that is stopped (what
 * the pause stopped, what arrived stopped meanwhile - and also one the owner had stopped by hand in
 * qBittorrent before the pause: it cannot be told apart); only what "new only" keeps waiting stays.
 */

interface T {
  hash: string;
  state: string;
  progress: number;
  tracker?: string;
  /** When it was whole (unix seconds; 0 or missing: never). */
  completion_on?: number;
}

/**
 * `askMs`: how long the minute round waits for a torrent's trackers (the request's first act asks none: away from home a
 * request over 100 seconds is cut, and qBittorrent's trackers question can hang for 30 s while its list answers). No
 * answer in time is "could not find out": the row is left alone and asked about again at the next round.
 * `minMs`: the least time that must be left of the round for a question to begin.
 * `roundMs`: what all of one round's questions may take together. The round runs in the pause's turn, so a Resume or a pause
 * pressed meanwhile waits behind it (measured: four questions that never answered held one for 20 s). Once it is spent, the
 * rows not asked yet are left alone this round and asked first at the next.
 */
export const PAUSE_LIMITS = { askMs: 5_000, roundMs: 10_000, minMs: 500 };
const STOPPED = /^(stopped|paused)DL$/;
/**
 * qBittorrent is checking the torrent's files, loading it, moving them, allocating its space, or does not say what it is
 * doing: its progress says nothing of how much of it is there, and none of these is a download. Measured on 5.3.0, a stop
 * in the middle of a check ends the check where it is (a whole torrent then reads stoppedDL at 6.9%, at 0% after a restart
 * of qBittorrent), so a pause that stopped it would leave a finished private site torrent stopped, owing hours, and looking like a
 * download. What the row turns into is the minute round's: a download is stopped then, a whole torrent seeds on. One list
 * for the pause and for Stop everything (core/src/system/quietall.ts): what the pause leaves alone, the stop waits for.
 */
export const settling = (t: { state?: string }) => /^(checkingUP|checkingDL|checkingResumeData|moving|allocating|unknown)$/.test(t.state ?? '');
/** Downloading, in any of qBittorrent's words for it except `allocating` (see `settling`). */
const DOWNLOADING = /^(downloading|stalledDL|queuedDL|forcedDL|metaDL|forcedMetaDL)$/;
/**
 * A whole-once torrent missing less than this share is being mended (measured on 5.3.0: a restart of qBittorrent in the
 * middle of a check left one running at 0.992, damaged data at 0.979); missing more, it is being downloaded again (its
 * files gone: measured at 0.000), and that is a download like any other.
 */
export const MEND_SHARE = 0.9;
/**
 * The room left under the bar for qBittorrent's own rounding: it keeps progress as a single-precision number, so a torrent
 * missing exactly a tenth reads 0.8999999761581421 (measured on 5.3.0, for half a second while a recheck begins). Read as
 * under the bar, the round stopped it and cut the check. Far smaller than any piece of any torrent.
 */
export const MEND_ROOM = 1e-6;
/**
 * Whole once, running, and missing less than a tenth: a finished torrent mending itself (a check found pieces missing, or a
 * restart of qBittorrent in the middle of one), not a download. The pause leaves a private site's one alone and Stop everything
 * waits for it. One that is stopped is not mending: it cannot finish by itself.
 */
export const mending = (t: { state?: string; progress: number; completion_on?: number }) =>
  Number(t.completion_on) > 0 && t.progress < 1 && t.progress >= MEND_SHARE - MEND_ROOM && DOWNLOADING.test(t.state ?? '');
/** qBittorrent is still getting the torrent ready (just started): it reads "stopped" a moment later. */
const WAKING = /^(checkingResumeData|checkingDL|checkingUP|moving|missingFiles|unknown)$/;
/**
 * Running: uploading or downloading, in any of qBittorrent's words for it (queued and forced too). Every other state -
 * stopped, the ones of `WAKING` above, an error - says nothing about whether the torrent ran (the seeding guard keeps
 * what it noted of a stop until a row shows the torrent running).
 */
export const RUNNING = /^(uploading|stalledUP|queuedUP|forcedUP|downloading|stalledDL|queuedDL|forcedDL|metaDL|forcedMetaDL|allocating)$/;
/**
 * Paused downloads a resume could not start yet ({hashes, since}): kept apart from 'downloads.paused', whose
 * `at` tells Stop everything and the switch that their pause is still on.
 */
const RESUMING = 'downloads.resuming';

/**
 * One at a time, per set of engines: a pause, a resume and the minute guard each read qBittorrent's list
 * and then act on what they read. Run together they stopped downloads behind a resume, or started them
 * during a pause. (Keyed by the stack: every part of Core shares the one there is.)
 */
const turns = new WeakMap<object, Promise<unknown>>();
function inTurn<R>(stack: StackManager, fn: () => Promise<R>): Promise<R> {
  const run = (turns.get(stack) ?? Promise.resolve()).then(fn);
  turns.set(stack, run.catch(() => {}));
  return run;
}

export const pauseDownloads = (stack: StackManager, state: StateStore): Promise<number> => inTurn(stack, () => doPause(stack, state));
/**
 * `byOwner`: a Resume asked for on the screen (the button, or a download mode picked while paused). It is
 * asked again who holds the pause when its turn comes: the request may have waited behind the guard's round,
 * and Stop everything or the switch that began meanwhile found the downloads "already paused", made no pause
 * of their own, and rely on this one. Then it is refused (`paused_by_...`) and nothing is started.
 * Stop everything and the switch end their pauses without it.
 */
export const resumeDownloads = (stack: StackManager, state: StateStore, opts: { byOwner?: boolean } = {}): Promise<number> =>
  inTurn(stack, () => {
    const owner = opts.byOwner ? pauseOwner(state) : null;
    if (owner) throw new Error(`paused_by_${owner}`);
    return doResume(stack, state);
  });

/**
 * A torrent's trackers, asked with a limit (`ms`): no answer in time fails as no answer does. The call itself is not
 * cancelled, only no longer waited for (its own HTTP limit ends it). Stop everything asks its own questions with it too.
 */
export function trackersWithin(q: Pick<ReturnType<StackManager['engines']>['qbit'], 'trackers'>, hash: string, ms: number): Promise<string[]> {
  return new Promise<string[]>((ok, fail) => {
    const id = setTimeout(() => fail(new Error('trackers_timeout')), ms);
    q.trackers(hash).then(
      (v) => (clearTimeout(id), ok(v)),
      (e) => (clearTimeout(id), fail(e)),
    );
  });
}

/** A torrent's trackers, asked with the round's limit (`ms`). */
function askLimited(q: ReturnType<StackManager['engines']>['qbit'], ms: number): Parameters<typeof fromSite>[0] {
  return { trackers: (hash: string) => trackersWithin(q, hash, ms) };
}

/**
 * A download the pause stops: not finished, not stopped, not `settling` (checked, loaded, moved, allocated: what it turns
 * into is judged by the next round). A torrent never whole is stopped, from a private site too (that question is the owner's). One
 * that was whole once: running and missing a tenth or more, it is being downloaded again and is stopped, with no tracker
 * asked (it does not seed while it downloads); mending itself (`mending`), or resting in a state that downloads nothing
 * (its files missing, an error), it is stopped only when its own trackers say it is public — a private site's one must seed again
 * once it is whole or its disk is back, without anybody starting it. "Could not find out" leaves it alone. `until`: null
 * in the request's first act, which asks no trackers (only what the row or an earlier answer says); the round asks until
 * that time, each question with its limit. 'unasked': the round's budget was spent before this row's question.
 */
async function isDownload(q: ReturnType<StackManager['engines']>['qbit'], t: T, until: number | null): Promise<boolean | 'unasked'> {
  if (!(t.progress < 1) || STOPPED.test(t.state) || settling(t)) return false;
  if (!(Number(t.completion_on) > 0)) return true;
  if (DOWNLOADING.test(t.state) && !mending(t)) return true;
  const known = t.tracker ? siteTracker(t.tracker) : rememberedSite(t.hash);
  if (known !== undefined) return !known;
  if (until === null) return false;
  const left = until - Date.now();
  // A question with almost no time left can get no answer, and would still use up the row's turn (a timer can
  // end a few milliseconds early against the clock, more so on a busy machine): under `minMs` it is not begun.
  if (left < PAUSE_LIMITS.minMs) return 'unasked';
  return (await fromSite(askLimited(q, Math.min(PAUSE_LIMITS.askMs, left)), t)) === false;
}

/**
 * Per set of engines: the round in which each row last had its turn (asked, or told with no question). A round begins with
 * the rows whose turn is oldest, so every row has its turn again before any row has a second one: behind rows whose question
 * never answers no row waits for ever (measured with a one-round memory: a public row behind four that hang was never asked).
 * In memory: a restart only loses the order.
 */
const askTurns = new WeakMap<object, { round: number; last: Map<string, number> }>();

async function doPause(stack: StackManager, state: StateStore): Promise<number> {
  const q = stack.engines().qbit;
  await q.setPreferences({ add_stopped_enabled: true, start_paused_enabled: true });
  let hashes: string[] = [];
  try {
    const list = (await q.torrents()) as unknown as T[];
    for (const t of list) if ((await isDownload(q, t, null)) === true) hashes.push(t.hash);
    if (hashes.length) await q.stopTorrents(hashes);
  } catch (err) {
    // The pause did not happen and nothing records one: qBittorrent must not go on adding every new
    // torrent stopped (unless a pause was already on before this call).
    if (!downloadsPaused(state)) await q.setPreferences({ add_stopped_enabled: false, start_paused_enabled: false }).catch(() => {});
    throw err;
  }
  // A pause that is already on keeps its time: it is the same pause (whoever made it resumes it), and
  // "added since the pause began" keeps meaning that.
  const prev = state.get<{ at?: string; hashes: string[] }>('downloads.paused');
  state.set('downloads.paused', { at: prev?.at ?? new Date().toISOString(), hashes: [...new Set([...(prev?.hashes ?? []), ...hashes])] });
  // A resume still finishing is over: this pause wins (its list keeps what it stops now).
  state.set(RESUMING, null);
  // The searches follow in their own turn: the request must not wait for Prowlarr (it can hang for a minute).
  void quietSearches(stack, state, true).catch(() => false);
  return hashes.length;
}

/**
 * Unfinished downloads another machine keeps stopped on purpose, which a resume leaves as they are: the ones "new only" /
 * "finish started only" keeps waiting (`downloads.newOnly.held`) and the ones the stuck limit keeps waiting their turn
 * (`downloads.stuckLimit.held`, engines/stucklimit.ts), and the ones stopped for low space on their disk
 * (`disks.lowSpace`, system/lowspace.ts). Each owner starts its own.
 */
function keptStopped(state: Pick<StateStore, 'get'>): Set<string> {
  const mode = state.get<{ held?: string[] }>('downloads.newOnly')?.held ?? [];
  const turn = Object.keys(state.get<{ held?: Record<string, unknown> }>('downloads.stuckLimit')?.held ?? {});
  // Stopped for low space on its disk (system/lowspace.ts): started again only once that disk has room.
  const space = [...lowSpaceHeld((k) => state.get(k))];
  return new Set([...mode, ...turn, ...space].map((h) => h.toLowerCase()));
}

async function doResume(stack: StackManager, state: StateStore): Promise<number> {
  const q = stack.engines().qbit;
  await q.setPreferences({ add_stopped_enabled: false, start_paused_enabled: false });
  const paused = state.get<{ hashes: string[] }>('downloads.paused');
  const list = (await q.torrents()) as unknown as T[];
  // What we paused, and what arrived stopped while paused.
  // Not the ones "new only" mode keeps waiting, nor the ones the stuck limit keeps waiting their turn (each its own).
  const held = keptStopped(state);
  const hashes = paused ? list.filter((t) => t.progress < 1 && STOPPED.test(t.state) && !held.has(t.hash.toLowerCase())).map((t) => t.hash) : [];
  // What the start gate held (its disk not there, its row not read: docs 6.25) is not lost: it joins the list the guard
  // finishes below, and starts once it may.
  const gated = hashes.length ? await q.startTorrents(hashes) : null;
  const heldByGate = new Set((gated?.held ?? []).map((x) => x.hash.toLowerCase()));
  // Right after qBittorrent starts (the end of the switch, Stop everything coming back) some of what was paused
  // still reads "checking", or is not listed yet: it reads "stopped" a moment later, and nothing else would
  // start it. Saved for the guard, which starts them once they are ready (finishResume).
  const byHash = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
  const later = [
    ...(paused?.hashes ?? []).filter((h) => {
      const t = byHash.get(h.toLowerCase());
      return !held.has(h.toLowerCase()) && !heldByGate.has(h.toLowerCase()) && (!t || (t.progress < 1 && WAKING.test(t.state)));
    }),
    ...heldByGate,
  ];
  // Only a resume of a real pause replaces the list: a second Resume (a double tap, the other device) finds no
  // pause and nothing to remember, and must not wipe what the first one left for the guard.
  if (paused) state.set(RESUMING, later.length ? { hashes: later, since: new Date().toISOString() } : null);
  state.set('downloads.paused', null);
  void quietSearches(stack, state, false).catch(() => false);
  return hashes.length;
}

/** Still at work in qBittorrent (a recheck, a move): it ends by itself, so the download is worth waiting for. */
const WORKING = /^(checkingResumeData|checkingDL|checkingUP|moving)$/;

/**
 * The guard's step after a resume that found some paused downloads not ready yet: starts each once qBittorrent
 * has it stopped and ready - also long after the resume (the Mac slept, a recheck took an hour). What is still
 * not ready half an hour after the resume is given up, unless qBittorrent is visibly still working on it (a
 * recheck queued behind others on a USB disk); that one is waited for, six hours at most. A give-up is said in
 * the log, with the way out: nothing else would ever start those downloads. Returns how many were started.
 */
export async function finishResume(stack: StackManager, state: StateStore, log: (m: string) => void = () => {}): Promise<number> {
  if (!state.get(RESUMING)) return 0;
  return inTurn(stack, async () => {
    const r = state.get<{ hashes: string[]; since: string }>(RESUMING);
    if (!r) return 0;
    // A new pause wins: its own list keeps what it stopped.
    if (downloadsPaused(state)) {
      state.set(RESUMING, null);
      return 0;
    }
    const q = stack.engines().qbit;
    const list = (await q.torrents().catch(() => null)) as unknown as (T & { name?: string })[] | null;
    if (!list) return 0; // not answering: next round
    const held = keptStopped(state);
    const byHash = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
    const start: string[] = [];
    let later: string[] = [];
    for (const h of r.hashes) {
      const t = byHash.get(h.toLowerCase());
      if (held.has(h.toLowerCase())) continue;
      if (!t || (t.progress < 1 && WAKING.test(t.state))) later.push(h);
      else if (t.progress < 1 && STOPPED.test(t.state)) start.push(t.hash);
    }
    // First what is ready, whatever the time: only then is anything given up.
    // One the start gate held (docs 6.25) stays on the list: it is started once its disk may.
    if (start.length) later = [...later, ...((await q.startTorrents(start))?.held ?? []).map((x) => x.hash)];
    const minutes = (Date.now() - Date.parse(r.since)) / 60_000;
    if (later.length && minutes > 30) {
      const working = (h: string) => WORKING.test(byHash.get(h.toLowerCase())?.state ?? '');
      const dropped = minutes > 6 * 60 ? later : later.filter((h) => !working(h));
      later = later.filter((h) => !dropped.includes(h));
      // One that a list of qBittorrent's (really read, and not empty) no longer has is gone (removed meanwhile):
      // nothing to start, and not "never ready". An empty list says nothing (qBittorrent still loading).
      const gone = list.length ? dropped.filter((h) => !byHash.has(h.toLowerCase())) : [];
      const stuck = dropped.filter((h) => !gone.includes(h));
      const said = [
        stuck.length ? `Downloads resumed, but ${stuck.length} download(s) never became ready to start and stay stopped: ${stuck.map((h) => byHash.get(h.toLowerCase())?.name ?? `${h.slice(0, 8)}… (no longer listed)`).join(', ')}. Pause and then Resume starts whatever is still there` : '',
        gone.length ? `${gone.length} paused download(s) are no longer in qBittorrent (removed meanwhile): nothing to start` : '',
      ].filter(Boolean);
      if (said.length) log(said.join('. '));
    }
    state.set(RESUMING, later.length ? { ...r, hashes: later } : null);
    return start.length;
  });
}

export const downloadsPaused = (state: StateStore) => !!state.get<{ at: string }>('downloads.paused')?.at;

/**
 * Who else holds the pause: "Stop everything" (it waits for the private site seeding, then stops the engines) or the
 * library switch. They end it themselves; a Resume or a download mode picked on Home meanwhile let downloads
 * and private site takers start while they wait. null: only the owner's own Pause. (Read by the routes only: Stop
 * everything and the switch call resumeDownloads themselves.)
 */
export function pauseOwner(state: Pick<StateStore, 'get'>): 'stop_everything' | 'switch' | 'move' | null {
  if ((state.get<{ phase?: string }>('quiet.all')?.phase ?? 'idle') !== 'idle') return 'stop_everything';
  // The move to a new Mac: while it prepares, and on the new Mac until its checks found the disks and the torrents.
  if (movePausing((k) => state.get(k))) return 'move';
  const mig = state.get<{ phase?: string; pausedDownloads?: boolean; engineHold?: boolean; plexStopped?: boolean }>('migrate');
  // During the switch itself, whoever made the pause (the owner may have paused days before, for the copy):
  // its last copy and its stop of the engines need the downloads paused all the same.
  if (mig?.phase === 'switching') return 'switch';
  // After it, while it is still bringing the engines and Plex back: it resumes its own pause right after.
  // Once they are back the pause is the owner's to end, also when the switch never got to resume it: a
  // Resume refused for ever would leave no way to start the downloads.
  if (mig?.pausedDownloads && (mig.engineHold || mig.plexStopped)) return 'switch';
  return null;
}

/**
 * Will whoever holds the pause end it by itself? False: the owner had paused before it began, so the
 * downloads stay paused when it is over, and the screen must not promise that they come back.
 */
export function pauseEndsItself(state: Pick<StateStore, 'get'>): boolean {
  const quiet = state.get<{ phase?: string; wasPaused?: boolean; pausedAt?: string }>('quiet.all');
  if ((quiet?.phase ?? 'idle') !== 'idle') {
    const at = state.get<{ at?: string }>('downloads.paused')?.at;
    // The same rule Stop everything itself uses when it starts everything again (resumeOurPause).
    return !(quiet?.wasPaused || (quiet?.pausedAt !== undefined && quiet.pausedAt !== at));
  }
  // The move to a new Mac counts as an owner only while the pause is its own, which it resumes itself.
  // A preparation that failed waits for the owner (Try again or Cancel): its pause does not end by itself.
  if (movePausing((k) => state.get(k))) return state.get<{ phase?: string }>('move.prepare')?.phase !== 'failed';
  return !!state.get<{ pausedDownloads?: boolean }>('migrate')?.pausedDownloads;
}


/**
 * While paused, a download that started anyway is stopped again. Sonarr/Radarr can add a torrent already
 * started (its own "initial state" wins over qBittorrent's default), and their searches keep grabbing.
 * Seeding is never touched. Returns how many were stopped.
 */
/**
 * Downloads from public sites that were added after the pause began and have barely started (< 5%) are
 * cancelled, not kept stopped: on a disk without sparse files each of them makes macOS write zeros over
 * the whole file (a 4K movie: tens of GB). Sonarr/Radarr search for them again once downloads resume.
 * The private site ones stay (they already count on the site, and deleting one breaks its rules) — also
 * those taken by hand, which Sonarr/Radarr list with no site, and for which qBittorrent names no tracker
 * yet because they were added stopped (`fromSite`). Returns how many were cancelled.
 */
export async function cancelAddedWhilePaused(stack: StackManager, state: StateStore, log: (m: string) => void = () => {}): Promise<number> {
  const paused = state.get<{ at?: string }>('downloads.paused');
  if (!paused?.at) return 0;
  const since = Date.parse(paused.at) / 1000;
  const picked = (state.get<Picked[]>(PICKED) ?? []).filter((x) => Date.now() - x.at < 48 * 3_600_000);
  const e = stack.engines();
  type X = T & { added_on?: number; tracker?: string; category?: string; name?: string };
  const list = ((await e.qbit.torrents().catch(() => [])) as unknown as X[]).filter(
    (t) => (t.added_on ?? 0) >= since && t.progress < 0.05 && isEngineCategory(t.category) && !siteTracker(t.tracker ?? ''),
  );
  if (!list.length) return 0;
  type Q = { id: number; downloadId?: string; indexer?: string; movieId?: number; seriesId?: number; episodeId?: number };
  const byHand = (r: Q) => picked.some((x) => (x.kind === 'movie' && x.id === r.movieId) || (x.kind === 'episode' && x.id === r.episodeId) || (x.kind === 'series' && x.id === r.seriesId));
  let n = 0;
  for (const [c, kind] of [[e.radarr, 'movie'], [e.sonarr, 'tv']] as const) {
    const mine = list.filter((t) => engineKindOf(t.category) === kind);
    if (!mine.length) continue;
    const queue = (await c.get<{ records: Q[] }>('/queue?pageSize=2000', 120_000).catch(() => null))?.records;
    if (!queue) continue; // engine not answering: next round
    for (const t of mine) {
      const recs = queue.filter((r) => r.downloadId?.toLowerCase() === t.hash.toLowerCase());
      if (recs.some((r) => siteIndexer(r.indexer ?? ''))) continue;
      // A version the owner picked by hand: it waits, stopped, and the resume starts it. One the queue does not
      // list yet waits for it when a pick was made shortly before it was added.
      if (recs.some(byHand)) continue;
      if (!recs.length && picked.some((x) => x.at >= ((t.added_on ?? 0) - 600) * 1000)) continue;
      // Not a private site's for certain, or it stays (when it cannot be told now: next round).
      if ((await fromSite(e.qbit, t)) !== false) continue;
      // Decided and done in one turn with pause and resume: this round was asking around for a while (the
      // queue can take minutes), and a resume that lands now must either wait for the delete or be seen here
      // — never start a download that is then deleted behind it.
      const cancelled = await inTurn(stack, async () => {
        if (state.get<{ at?: string }>('downloads.paused')?.at !== paused.at) return false;
        if (recs.length) await c.delete(`/queue/${recs[0].id}?removeFromClient=true&blocklist=false&skipRedownload=true`).catch(() => {});
        else await e.qbit.deleteTorrents([t.hash], true).catch(() => {});
        return true;
      });
      if (!cancelled) return n;
      n++;
      log(`Downloads are paused: cancelled a download added meanwhile (it will be searched for again on resume): ${t.name ?? t.hash}`);
    }
  }
  return n;
}

/** Versions the owner picked by hand on the releases page ({kind, id, at}, kept 48 hours). */
const PICKED = 'downloads.pickedByHand';
type Picked = { kind: 'movie' | 'episode' | 'series'; id: number; at: number };

/** Noted when the owner picks a version by hand: while paused, the guard keeps it (stopped) instead of cancelling it. */
export function pickedByHand(state: StateStore, kind: Picked['kind'], id: number | null | undefined) {
  if (!id) return;
  const now = Date.now();
  const kept = (state.get<Picked[]>(PICKED) ?? []).filter((x) => now - x.at < 48 * 3_600_000 && !(x.kind === kind && x.id === id));
  state.set(PICKED, [...kept, { kind, id, at: now }].slice(-200));
}

export async function enforcePause(stack: StackManager, state: StateStore): Promise<number> {
  // Asked before taking the turn: Docker can take minutes to say how the engines are, and a pause or a
  // resume pressed meanwhile must not wait behind that.
  // Stopping what started anyway only protects: it follows the engines, also after a start that failed.
  if (!downloadsPaused(state)) return 0;
  const st = await stack.status();
  if (st.phase !== 'ready' && !st.enginesUp) return 0;
  return inTurn(stack, () => doEnforce(stack, state));
}

async function doEnforce(stack: StackManager, state: StateStore): Promise<number> {
  // Read again now that it is this round's turn (a resume may have gone first).
  const paused = state.get<{ at?: string; hashes: string[] }>('downloads.paused');
  if (!paused?.at) return 0;
  const q = stack.engines().qbit;
  // qBittorrent must keep adding new torrents stopped for as long as the pause lasts (an engine that was
  // set up again, or a pause that failed half-way next to this one, forgets it).
  try {
    await q.setPreferences({ add_stopped_enabled: true, start_paused_enabled: true });
  } catch {
    /* next round */
  }
  const list = (await q.torrents().catch(() => [])) as unknown as T[];
  // Every round looks at every row in a downloading state: a check that ended as a download, a torrent added running, one
  // started by hand. A row resting in a state that downloads nothing is not looked at (it downloads nothing there); it is
  // judged once it runs. The rows whose turn is oldest come first (one that never had a turn before all the others).
  const turn = askTurns.get(stack) ?? { round: 0, last: new Map<string, number>() };
  askTurns.set(stack, turn);
  turn.round += 1;
  const rows = list.filter((t) => DOWNLOADING.test(t.state));
  rows.sort((a, b) => (turn.last.get(a.hash) ?? 0) - (turn.last.get(b.hash) ?? 0));
  const until = Date.now() + PAUSE_LIMITS.roundMs;
  const hashes: string[] = [];
  for (const t of rows) {
    const is = await isDownload(q, t, until);
    if (is === 'unasked') continue;
    turn.last.set(t.hash, turn.round);
    if (is) hashes.push(t.hash);
  }
  // A torrent that left the list is forgotten (a list that could not be read tells nothing: nothing is forgotten on it).
  if (list.length) {
    const here = new Set(list.map((t) => t.hash));
    for (const h of [...turn.last.keys()]) if (!here.has(h)) turn.last.delete(h);
  }
  if (!hashes.length) return 0;
  // The questions above can take seconds, and the rows move on meanwhile: a private site's download that became whole is now a
  // finished torrent that owes its seeding, and nothing would start it again once stopped. So the rows are judged again on a
  // fresh list, by the rule of the first act (no new question: only the row and the answers already found). A list that
  // could not be read, or no longer holds the row, keeps nothing: an engine that did not answer has told nothing.
  const fresh = (await q.torrents().catch(() => null)) as unknown as T[] | null;
  if (!fresh) return 0;
  const freshRow = new Map(fresh.map((t) => [t.hash, t]));
  const still: string[] = [];
  for (const h of hashes) {
    const t = freshRow.get(h);
    if (t && (await isDownload(q, t, null)) === true) still.push(h);
  }
  hashes.splice(0, hashes.length, ...still);
  if (!hashes.length) return 0;
  // Resumed while this round was still reading (the list takes a moment): they run on purpose now.
  const same = () => state.get<{ at?: string }>('downloads.paused')?.at === paused.at;
  if (!same()) return 0;
  await q.stopTorrents(hashes);
  if (!same()) {
    // …or resumed during the stop itself: put back as the owner left them, nothing recorded. What the start gate holds
    // (its disk not there, docs 6.25) is not dropped: it joins the list the resume's guard finishes once it may.
    const r = await q.startTorrents(hashes).catch(() => undefined);
    const held = r?.held.map((x) => x.hash) ?? [];
    if (held.length) {
      const prev = state.get<{ hashes: string[]; since: string }>(RESUMING);
      state.set(RESUMING, { hashes: [...new Set([...(prev?.hashes ?? []), ...held])], since: prev?.since ?? new Date().toISOString() });
    }
    return 0;
  }
  const now = state.get<{ at?: string; hashes: string[] }>('downloads.paused');
  if (now?.at) state.set('downloads.paused', { ...now, hashes: [...new Set([...(now.hashes ?? []), ...hashes])] });
  return hashes.length;
}

export function startPauseGuard(stack: StackManager, state: StateStore, log: (m: string) => void, everyMs = 60_000) {
  // One round of each kind at a time: with an engine that hangs, rounds must not pile up behind each other.
  let enforcing = false;
  let cancelling = false;
  const id = setInterval(() => {
    // Searches stay off while paused (also when paused before this existed, or after an engine reset),
    // and come back if the pause ended without them (e.g. an older version resumed).
    const paused = !!state.get<{ at?: string }>('downloads.paused')?.at;
    void stack
      .status()
      .then((st) =>
        st.phase === 'ready'
          ? quietSearches(stack, state, 'follow').then(
              (c) => c && log(downloadsPaused(state) ? 'Downloads are paused: automatic searches turned off until they are resumed' : ((why) => (why ? `Automatic searches follow what holds now: ${why}, the other sites are as the owner set them` : 'Automatic searches back on'))(searchRest((k) => state.get(k)))),
              () => {},
            )
          : undefined,
      )
      .catch(() => {});
    if (!enforcing) {
      enforcing = true;
      void enforcePause(stack, state)
        .then(
          (n) => n && log(`Downloads are paused: ${n} download(s) that started anyway were stopped again`),
          () => {},
        )
        .then(() => finishResume(stack, state, log))
        .then(
          (n) => n && log(`Downloads resumed: ${n} more download(s) started once qBittorrent had them ready`),
          () => {},
        )
        .finally(() => (enforcing = false));
    }
    // Cancelling reads Sonarr's and Radarr's queues, which can take minutes while a disk is busy: it runs
    // next to the round above and never holds it back (a download that started anyway must be stopped
    // within the minute, not whenever the queue has answered).
    if (paused && !cancelling) {
      cancelling = true;
      void cancelAddedWhilePaused(stack, state, log)
        .catch(() => 0)
        .finally(() => (cancelling = false));
    }
  }, everyMs);
  return () => clearInterval(id);
}

/**
 * While paused, Sonarr/Radarr must not grab anything either: a new torrent is added (and one from a private site
 * counts there), and on a disk without sparse files (exFAT, HFS+) its first block near the end of a
 * big file makes macOS write zeros over the whole file first — tens of GB that keep the library disk busy
 * (a library copy stood still for an hour behind four 4K movies). Automatic and RSS searches are turned
 * off in Prowlarr's app profiles (synced to Sonarr/Radarr) and put back as they were on resume;
 * searching by hand keeps working.
 */
type Prof = { id: number; name?: string; enableRss: boolean; enableAutomaticSearch: boolean } & Record<string, unknown>;
const SAVED = 'downloads.pausedProfiles';

/** One change to the search settings at a time: a pause, a resume and the minute guard each read, then write. */
const searchTurns = new WeakMap<object, Promise<unknown>>();

/**
 * The ONE owner of the two switches "look for new releases" and "search by itself" of the search program's profiles
 * (rule 2). Two reasons turn them off, and each call works out every profile from both, as they are in its turn:
 *  - the download pause: every profile (`quiet`: true as a pause begins, false as it ends, or 'follow' - whatever the
 *    pause is when this call gets its turn; the guard, asked a moment earlier, could be out of date by then);
 *  - a private site resting (its own reason, `Site.searchRest`, e.g. the day's downloads used up): the private sites' profile
 *    only. Always read from the saved hold and the clock, in the call's own turn.
 * A profile is off while any reason holds for it, and comes back, to the owner's own values saved before the first
 * switch-off, only when none does: lifting one reason never undoes the other's.
 */
export function quietSearches(stack: StackManager, state: StateStore, quiet: boolean | 'follow'): Promise<boolean> {
  const run = (searchTurns.get(stack) ?? Promise.resolve()).then(() => setSearches(stack, state, quiet === 'follow' ? downloadsPaused(state) : quiet));
  searchTurns.set(stack, run.catch(() => {}));
  return run;
}

type Saved = Record<string, { enableRss: boolean; enableAutomaticSearch: boolean }>;

async function setSearches(stack: StackManager, state: StateStore, paused: boolean): Promise<boolean> {
  const p = stack.engines().prowlarr;
  const list = await p.get<Prof[]>('/appprofile');
  const resting = !!searchRest((k) => state.get(k));
  const off = (x: Prof) => paused || (resting && x.name === PRIVATE_PROFILE);
  const saved: Saved = { ...(state.get<Saved>(SAVED) ?? {}) };
  let changed = false;
  // What is on now is remembered before it is turned off - also for a profile that appeared during the pause. A value
  // already saved is never written over: it is the owner's, from before the first reason, not one this code wrote.
  const fresh = list.filter((x) => off(x) && !(String(x.id) in saved) && (x.enableRss || x.enableAutomaticSearch));
  if (fresh.length) {
    for (const x of fresh) saved[String(x.id)] = { enableRss: x.enableRss, enableAutomaticSearch: x.enableAutomaticSearch };
    state.set(SAVED, saved);
  }
  for (const x of list.filter((x) => off(x) && (x.enableRss || x.enableAutomaticSearch))) {
    await p.put(`/appprofile/${x.id}`, { ...x, enableRss: false, enableAutomaticSearch: false });
    changed = true;
  }
  // No reason holds for it any more: back to the owner's values. Its saved values go only once it is back (a put-back
  // that fails keeps them, and the minute guard tries again).
  for (const x of list.filter((x) => !off(x) && String(x.id) in saved)) {
    const was = saved[String(x.id)];
    if (x.enableRss !== was.enableRss || x.enableAutomaticSearch !== was.enableAutomaticSearch) {
      await p.put(`/appprofile/${x.id}`, { ...x, ...was });
      changed = true;
    }
    delete saved[String(x.id)];
    state.set(SAVED, Object.keys(saved).length ? saved : null);
  }
  // Values saved for a profile that is no longer there are dropped once nothing is held off.
  if (!paused && !resting && state.get(SAVED)) state.set(SAVED, null);
  if (changed) await p.post('/command', { name: 'ApplicationIndexerSync', forceSync: true }).catch(() => {});
  return changed;
}
