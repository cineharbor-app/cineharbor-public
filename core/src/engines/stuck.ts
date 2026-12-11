import type { StackManager } from '../stack/manager.ts';
import { movedLately } from '../system/movedlately.ts';
import { roomForGrab } from './roomcheck.ts';
import { diskOfContainerPath } from '../notify/imports.ts';
import { fromSite, names, siteIndexer, sitesLabel } from '../sites/index.ts';
import type { StoredNames } from '../sites/site.ts';
import { HttpError } from './http.ts';
import { isNewRecord } from './newonly.ts';
import { firstThatFits, packChoices, type Release } from './seasonpacks.ts';
import { slowedLately } from '../system/viewingslow.ts';
import { av1Preferred } from '../tv/av1lesson.ts';
import { isAv1 } from './av1name.ts';
import { PACKS_CATEGORY } from './seriespacks.ts';
import { LIMIT, StuckLimit, readLimit } from './stucklimit.ts';
import { engineKindOf, isEngineCategory } from './categories.ts';

/**
 * Downloads with no source (the owner, Nov 20: twenty of twenty-five unfinished torrents sat at a fixed percent with
 * nobody sharing them, the total speed 0.2 MB/s, and nothing said why).
 *
 * Three parts, one stored record (`downloads.stuck`):
 *  1. A watch per torrent: how long qBittorrent has TRIED to download it without it gaining a whole percent. The
 *     clock runs only while the torrent is in a downloading state and downloads are neither paused nor slowed for a
 *     viewing: a download "Finish started only" (or "New only", or qBittorrent's own queue) keeps stopped was never
 *     allowed to start, and is never "stuck" (its clock stands still, at zero if it never ran).
 *  2. Home's group ("N downloads are waiting for a source") and its button, from the watch alone (answers at once).
 *  3. Jobs that look for another version of one stuck download (or of a season's stuck episodes, as a pack): saved
 *     before anything is asked (`search`), then the grab (`waiting`), then the new torrent watched (`trying`), and the
 *     old one removed only once the new one really moves (`removing`) — never a private site's torrent, whatever its state.
 *     The automatic pass makes such jobs by the rule in `RULE`; the owner's button makes them for every one in the
 *     group at once.
 *
 * The numbers come from the owner's reports of Nov 4–22 (444 reports): of the downloads that went 48 hours of trying
 * without gaining a percent, 22 never moved again and 7 did (3 of them by 5 points or more); after 96 hours none
 * did. A search costs only a search: the old torrent stays until a new one moves, so a rule that looks a little
 * early loses nothing.
 */

const H = 3_600_000;
const DAY = 24 * H;

export const STUCK_KEY = 'downloads.stuck';
/** Versions the owner picked by hand ({kind, id, at}), kept 90 days: a hand pick is never replaced by itself. */
export const HAND_PICKS = 'downloads.handPicks';

export const RULE = {
  /** A gain of one point of the whole resets the clock; the trickles seen in the reports (0.1 point a day) do not. */
  gain: 0.01,
  /** A single episode or a film: two days of trying with no gain. */
  limitMs: 48 * H,
  /** A new episode (aired in the last 3 weeks) or a film of this or last year: a day — they normally have many sources. */
  newLimitMs: 24 * H,
  /** A pack (one torrent, several episodes): four days; the reports' pack crept for 68 hours and then moved. */
  packLimitMs: 96 * H,
  /** Home's group: no source for at least an hour of trying (a moment between two peers is not "waiting"). */
  shownAfterMs: 1 * H,
  /** A gap between two looks longer than this (Core was down) is not counted: nobody saw what happened. */
  stepMaxMs: 30 * 60_000,
  /** The automatic pass: every 3 hours, at most 4 new jobs each time. */
  autoEveryMs: 3 * H,
  perPass: 4,
  /** One automatic search per item every 3 days; the owner's button once per download every 6 hours (two taps). */
  cooldownMs: 3 * DAY,
  ownerCooldownMs: 6 * H,
  /** Season-pack instead of single episodes: as the season-pack swap does (seasonpacks.ts), from 4 stuck episodes. */
  packFrom: 4,
  /** A version worth taking has at least this many seeders, and more than the stuck one shows. */
  minSeeders: 3,
  /** The grab: its torrent must turn up within 2 hours. The new torrent must move within a day. A job lives 3 days. */
  grabMs: 2 * H,
  moveMs: DAY,
  jobMs: 3 * DAY,
  /** "Moving": it gained 100 MB, or a twentieth of its size when that is less, or it is done. */
  movedBytes: 100 * 1024 * 1024,
  movedShare: 0.05,
  /** Tries of a step whose engine did not answer before the job gives up (a step is tried once a round). */
  tries: 6,
  /** Home's "slow because of sources": under 1 MB/s with at least half of the trying downloads without a source. */
  slowBytes: 1024 * 1024,
  /** That verdict is renewed every round (10 minutes); one older than this is not said any more. */
  slowFreshMs: 30 * 60_000,
  /**
   * A release this machine blocklisted only because nobody shared it then is taken off the engine's blocklist after a
   * week (the owner, Nov 26), so a later search may pick it again; one that still cannot be matched after 30 days is
   * dropped. The lists are read at most every 6 hours once a record is due (a list that did not answer: next round).
   */
  unblockAfterMs: 7 * DAY,
  unblockGiveUpMs: 30 * DAY,
  unblockEveryMs: 6 * H,
  /** The engine's entry is made by the delete, seconds after the record: one dated outside this window is not ours. */
  unblockBeforeMs: 10 * 60_000,
  unblockAfterAtMs: 2 * H,
  /** The blocklist is read in pages of 250, at most 40 pages (10 000 entries); a longer one is not read to its end. */
  blockPage: 250,
  blockPages: 40,
  /**
   * A download stuck this long (trying with no gain of a point, as the clock counts it) whose episode or film the
   * library already has from another release is removed by itself (the owner, Dec 2): it would never be needed.
   */
  dupAfterMs: 24 * H,
  /** The engines are asked about such downloads at most this often (a removal saved and not done: every round). */
  dupEveryMs: 1 * H,
  /** A removal saved and not seen done for this long is given up (rule 7); State now marks one an hour older. */
  dupGiveUpMs: DAY,
} as const;

export const ACTIVE = /^(downloading|stalledDL|metaDL|forcedDL|forcedMetaDL)$/;

export interface Row {
  hash: string;
  name?: string;
  state: string;
  progress: number;
  size?: number;
  total_size?: number;
  dlspeed?: number;
  num_seeds?: number;
  num_complete?: number;
  /** Copies of the whole the connected peers hold between them (qBittorrent); -1 when it does not say. */
  availability?: number;
  category?: string;
  tracker?: string;
  added_on?: number;
}

/**
 * One torrent's clock. `p`: progress at the last counted gain; `at`: when (ms); `still`: ms of trying since. `lim`,
 * `item`: what the rule says of it (its limit, and the item its 3 days between searches are counted for), as the last
 * automatic pass read them from the queues; absent for a download no queue follows.
 */
export type Watch = {
  p: number;
  at: number;
  still: number;
  seen: number;
  none: boolean;
  act: boolean;
  cat?: string;
  lim?: number;
  item?: string;
  /**
   * As the last look saw it, for Home's row of the download: its progress now (`p` stays at the last whole point), its
   * size and qBittorrent's name for it (said only when Home's own list has no card for it). Never in a report.
   */
  now?: number;
  size?: number;
  name?: string;
};
/**
 * Why the owner's button gets no search for a download of Home's group: a whole-show pack CineHarbor fetches itself,
 * a private site's torrent CineHarbor took by itself (the site's own categories: kept as it is), a torrent that is no film or
 * episode of the engines, one already in a search, one the owner tapped in the last 6 hours.
 */
export type Left = 'pack' | 'kept' | 'outside' | 'job' | 'tapped';
export type Phase = 'search' | 'waiting' | 'trying' | 'removing';
export type Job = {
  id: string;
  by: 'auto' | 'owner';
  kind: 'tv' | 'movie';
  /** The stuck torrents this job may replace (several for a season pack). */
  olds: string[];
  /** Their progress when the job began: one that gained a point since is not stuck any more. */
  base: Record<string, number>;
  movieId?: number;
  seriesId?: number;
  season?: number;
  episodeIds?: number[];
  pack?: boolean;
  phase: Phase;
  at: number;
  phaseAt: number;
  tries: number;
  // The olds that are a private site's torrents (never removed) are kept on the job under the name the installed site
  // gives that list (`names().stuckOlds`): `siteOlds`.
  grab?: { title: string; seeders: number; at: number };
  newHash?: string;
  newBase?: number;
};
/** The job's olds that are a private site's torrents, stored under the name the installed site gives the list. */
const siteOlds = (j: Job): string[] => ((j as Record<string, unknown>)[names().stuckOlds] as string[] | undefined) ?? [];
/** What became of a job, in fixed words (no titles: a report carries these). */
export type Outcome =
  | 'replaced'
  | 'addedKept'
  | 'noBetter'
  | 'moved'
  | 'gone'
  | 'handPicked'
  | 'notFollowed'
  | 'notGrabbed'
  | 'grabRefused'
  | 'newDidNotMove'
  | 'newDidNotMoveKept'
  | 'engineSilent'
  | 'timedOut'
  | 'splitToSingles';
export type Done = { at: number; by: 'auto' | 'owner'; kind: 'tv' | 'movie'; olds: string[]; outcome: Outcome; newHash?: string; seeders?: number; pack?: boolean };
/**
 * A release this machine blocklisted for no source (`removing`: the old download once the new one moves;
 * `newDidNotMove`: a new version that did not move in a day), saved before the delete. `title` is the queue record's
 * release title (what the engine names `sourceTitle` on its blocklist); never in a report.
 */
export type Blocked = { kind: 'tv' | 'movie'; hash: string; title?: string; seriesId?: number; episodeIds?: number[]; movieId?: number; at: number; why: 'replaced' | 'newDidNotMove' };
/**
 * A download removed because its episode or film is already in the library from another release (`removed`), or a
 * removal saved and then not made: its checks no longer held (`kept`), or nothing finished it in a day (`gaveUp`).
 * Hash beginnings and fixed words only (a report carries these).
 */
export type DupDone = { at: number; kind: 'tv' | 'movie'; hash: string; outcome: 'removed' | 'kept' | 'gaveUp'; eps?: number; why?: DupWhy };
/** Why a saved removal was not made after all, in fixed words. */
/** A private site's download is kept with the stored word the installed site gives (`names().dupWhy`). */
export type DupWhy = 'notStuck' | 'notFollowed' | StoredNames['dupWhy'] | 'missing' | 'handPick' | 'ownImport';
/** What the dup check found: removable (with the queue record to remove it by), not (and why), or could not tell. */
type DupVerdict = { ok: true; rec: QueueRec; eps: number } | { ok: false; why: DupWhy } | { ok: null };
/** What became of a record: its entry taken off, no entry found on a list read to its end, or 30 days unmatched. */
export type Unblocked = { at: number; kind: 'tv' | 'movie'; outcome: 'takenOff' | 'notOnList' | 'expired' };
/** An entry of Sonarr's or Radarr's blocklist (`GET /api/v3/blocklist`), with only the fields read here. */
export type BlockEntry = { id: number; sourceTitle?: string; seriesId?: number; episodeIds?: number[]; movieId?: number; date?: string; downloadId?: string; torrentInfoHash?: string };
export type Pass = { at: number; by: 'auto' | 'owner'; looked: number; queued: number; note?: string };
export type Stuck = {
  watch: Record<string, Watch>;
  jobs: Job[];
  done: Done[];
  /** Item → when it was last searched for (automatic cooldown); `hash:<h>` → the owner's last tap for it. */
  tried: Record<string, number>;
  /** Torrents this machine added itself: never taken for a hand pick. */
  ours: string[];
  lastPass?: Pass;
  lastAuto?: number;
  /** Home's speed line: slow because of sources, as of `at`. */
  slow?: { at: number; on: boolean };
  /** Releases this machine blocklisted for no source, waiting for their week (`Blocked`). */
  blocked?: Blocked[];
  /** The last 100 ends of those records. */
  unblocked?: Unblocked[];
  /** When the blocklists were last read to the end for the records due (the 6 hours between two reads). */
  lastUnblock?: number;
  /**
   * Removals of downloads whose item is already in the library, saved before the engine is asked (rule 1): hash →
   * when saved, its kind and how many episodes it covers. Checked again in full before it is made.
   */
  dupWant?: Record<string, { at: number; kind: 'tv' | 'movie'; eps: number }>;
  /** The last 50 ends of those removals. */
  dupDone?: DupDone[];
  /** When the engines were last asked about them (the hour between two looks). */
  lastDup?: number;
};

type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
/** `stuckLimit`: the stuck limit (stucklimit.ts) is on unless it is false. */
type Settings = { get: () => { setupComplete?: boolean; stuckLimit?: boolean } };
type Engines = Pick<ReturnType<StackManager['engines']>, 'qbit' | 'sonarr' | 'radarr'>;
type Stack = { engines: () => Engines; status: () => Promise<{ phase: string }>; holds: () => string[] };
type QueueRec = { id: number; downloadId?: string; title?: string; indexer?: string; movieId?: number; seriesId?: number; episodeId?: number; episode?: { seasonNumber?: number; airDateUtc?: string }; seasonNumber?: number; movie?: { year?: number } };
type HistoryRec = { eventType?: string; downloadId?: string; data?: { releaseSource?: string } };

const empty = (): Stuck => ({ watch: {}, jobs: [], done: [], tried: {} as Record<string, number>, ours: [], blocked: [], unblocked: [] });
export const readStuck = (s: Pick<Store, 'get'>): Stuck => ({ ...empty(), ...(s.get<Stuck>(STUCK_KEY) ?? {}) });

const sizeOf = (t: Row) => t.size || t.total_size || 0;
/** No full copy among the peers (or no seeder connected), and nothing coming in: nobody shares it right now. */
export const noSource = (t: Row) => ACTIVE.test(t.state) && ((typeof t.availability === 'number' && t.availability >= 0 && t.availability < 1) || (t.num_seeds ?? 0) === 0) && (t.dlspeed ?? 0) < 10 * 1024;
const short = (h: string) => h.slice(0, 8).toLowerCase();

/** Noted when the owner picks a version by hand (the releases routes): never replaced by itself. */
export function noteHandPick(state: Store, kind: 'movie' | 'episode' | 'series', id: number | null | undefined, now = Date.now()) {
  if (!id) return;
  const kept = (state.get<{ kind: string; id: number; at: number }[]>(HAND_PICKS) ?? []).filter((x) => now - x.at < 90 * DAY);
  state.set(HAND_PICKS, [...kept, { kind, id, at: now }].slice(-1000));
}

/**
 * A hand pick noted for this torrent's item (movie, episode or show) within 15 minutes of the torrent's arrival in
 * qBittorrent (`added_on`, seconds): the owner chose this very version.
 */
export function handPickNoted(state: Pick<Store, 'get'>, t: { hash: string; added_on?: number }, recs: { downloadId?: string; movieId?: number; episodeId?: number; seriesId?: number }[]): boolean {
  const picks = state.get<{ kind: string; id: number; at: number }[]>(HAND_PICKS) ?? [];
  const added = (t.added_on ?? 0) * 1000;
  const mine = recs.filter((r) => r.downloadId?.toLowerCase() === t.hash.toLowerCase());
  return picks.some((p) => Math.abs(p.at - added) < 15 * 60_000 && mine.some((r) => (p.kind === 'movie' && p.id === r.movieId) || (p.kind === 'episode' && p.id === r.episodeId) || (p.kind === 'series' && p.id === r.seriesId)));
}

/**
 * The clocks, moved on by one look at the list (pure: the caller saves the result). `counting`: false while downloads are
 * paused, slowed for a viewing or the engines held — the clocks then stand still. A torrent the list no longer has, or
 * that is whole, is forgotten; an empty list is never read as "all gone" (the caller does not call this with one).
 */
export function advanceWatch(watch: Record<string, Watch>, rows: Row[], now: number, counting: boolean, turn: ReadonlySet<string> = new Set()): Record<string, Watch> {
  const out: Record<string, Watch> = {};
  for (const t of rows) {
    if (t.progress >= 1) continue;
    const h = t.hash.toLowerCase();
    const w = watch[h];
    // Stopped by the stuck limit to wait its turn (stucklimit.ts): our choice, not the download's fault. It counts as
    // trying with no source, so its clock runs on and the automatic search comes on time (the coordinator, Nov 26).
    const waitsTurn = turn.has(h) && /^(stopped|paused)DL$/.test(t.state);
    const act = waitsTurn || ACTIVE.test(t.state);
    const seen = { seen: now, none: waitsTurn || noSource(t), act, cat: t.category, now: t.progress, ...(sizeOf(t) ? { size: sizeOf(t) } : {}), ...(t.name ? { name: t.name } : {}) };
    if (!w) {
      out[h] = { p: t.progress, at: now, still: 0, ...seen };
      continue;
    }
    const step = Math.max(0, Math.min(now - w.seen, RULE.stepMaxMs));
    if (t.progress >= w.p + RULE.gain) out[h] = { ...w, p: t.progress, at: now, still: 0, ...seen };
    // Only time spent trying counts: a download kept stopped (finish only, new only, paused, its turn in the queue)
    // was not allowed to start, so it cannot be "stuck" — its clock stands still.
    else out[h] = { ...w, still: w.still + (counting && act && w.act ? step : 0), ...seen };
  }
  return out;
}

/** How long a download may try with no gain before the automatic pass looks for another version of it. */
export function limitFor(o: { pack: boolean; isNew: boolean }): number {
  return o.pack ? RULE.packLimitMs : o.isNew ? RULE.newLimitMs : RULE.limitMs;
}

/**
 * The version to take in place of a stuck single: a torrent the engine would accept (the only objection allowed is that
 * the item is already in the queue — the stuck one itself), not the stuck release, not blocklisted, with at least
 * `RULE.minSeeders` seeders and more than the stuck one shows. Best format score, then resolution, then seeders. Not AV1
 * while a TV here does not play it, when something as good that is not AV1 is there.
 */
export function chooseVersion(releases: (Release & { infoHash?: string })[], old: { names: string[]; hashes: string[]; seeds: number }, notAv1 = false): Release | null {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const names = new Set(old.names.map(norm));
  const hashes = new Set(old.hashes.map((h) => h.toLowerCase()));
  const ok = releases.filter((r) => {
    if (r.protocol && r.protocol !== 'torrent') return false;
    if (names.has(norm(r.title ?? '')) || (r.infoHash && hashes.has(r.infoHash.toLowerCase()))) return false;
    if ((r.seeders ?? 0) < Math.max(RULE.minSeeders, old.seeds + 1)) return false;
    if (r.approved || !r.rejected) return true;
    const why = (r.rejections ?? []).map((x) => (typeof x === 'string' ? x : (x.reason ?? '')));
    return why.length > 0 && why.every((w) => /queue/i.test(w));
  });
  const res = (r: Release) => r.quality?.quality?.resolution ?? 0;
  ok.sort((a, b) => (b.customFormatScore ?? 0) - (a.customFormatScore ?? 0) || res(b) - res(a) || (b.seeders ?? 0) - (a.seeders ?? 0));
  const best = ok[0] ?? null;
  if (!best || !notAv1 || !isAv1(best.title ?? '')) return best;
  return ok.find((r) => !isAv1(r.title ?? '') && res(r) >= res(best)) ?? best;
}

/**
 * The releases an automatic job may take: only a public site's, by the release's own site (`indexer`). Never a private site's — a
 * torrent taken from it counts on the site and must be seeded — and never one whose site the answer does not name
 * (it could be the private site). The owner's own tap may take any.
 */
export const publicReleases = <R extends { indexer?: string }>(releases: R[]): R[] => releases.filter((r) => typeof r.indexer === 'string' && r.indexer.trim() !== '' && !siteIndexer(r.indexer));

const inJob = (s: Stuck, hash: string) => s.jobs.some((j) => j.olds.includes(hash) || j.newHash === hash);
/** In Home's group: trying, with no source, for an hour or more. */
const waiting = (w: Watch) => w.act && w.none && w.still >= RULE.shownAfterMs;

/**
 * Why the owner's button leaves this download of Home's group out, or null when it gets a search. The one rule behind
 * the card's count, the question's two numbers and the button itself (the owner, Nov 23: the card said 16, the
 * question 15, and nothing said which one or why).
 */
function leftOut(s: Stuck, hash: string, now: number): Left | null {
  const cat = s.watch[hash]?.cat ?? '';
  if (cat === PACKS_CATEGORY) return 'pack';
  if (cat.startsWith('cineharbor-')) return 'kept';
  if (!isEngineCategory(cat)) return 'outside';
  if (inJob(s, hash)) return 'job';
  if (now - (s.tried[`hash:${hash}`] ?? 0) < RULE.ownerCooldownMs) return 'tapped';
  return null;
}

/**
 * When the automatic pass is due to look for another version of the first of Home's group (ms), from the saved clocks:
 * each download's limit and item as the last pass read them (`lim`, `item`), how long it has tried, its item's 3 days
 * since the last automatic search, and the passes' own 3 hours. Counted from the clock's last look (`seen`), as the
 * next look will count it. Null: the pass takes none of them (no queue follows it, it is in a search already, or it was
 * found to be a version the owner picked himself). The clocks stand still while downloads are paused or slowed, so the
 * page says "about".
 */
export function firstAutoAt(s: Stuck, now: number): number | null {
  const due = autoDue(s, now);
  let first: number | null = null;
  for (const at of due.values()) first = Math.min(first ?? at, at);
  return first;
}

/**
 * The same, per download of the group (hash → ms), for Home's rows: each one's own moment, moved to the first pass at or
 * after it. The earliest of them is `firstAutoAt` (moving to the next pass keeps the order).
 */
function autoDue(s: Stuck, now: number): Map<string, number> {
  const hand = new Set(s.done.filter((d) => d.outcome === 'handPicked').flatMap((d) => d.olds));
  // The passes are 3 hours apart, counted from the last one: the first of them at or after that moment.
  const last = s.lastAuto ?? now;
  const next = Math.max(now, last + RULE.autoEveryMs);
  const toPass = (at: number) => (at <= next ? next : last + Math.ceil((at - last) / RULE.autoEveryMs) * RULE.autoEveryMs);
  const out = new Map<string, number>();
  for (const [hash, w] of Object.entries(s.watch)) {
    if (!waiting(w) || w.lim == null || inJob(s, hash) || hand.has(short(hash))) continue;
    out.set(hash, toPass(Math.max(w.seen + Math.max(0, w.lim - w.still), (s.tried[w.item ?? ''] ?? 0) + RULE.cooldownMs)));
  }
  return out;
}

const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The entry of the engine's blocklist that this machine's own blocklisting made, or null. Dated within minutes of the
 * record (the delete that made it came right after the record was saved), and then: by the torrent when the entry
 * names one (`downloadId`, `torrentInfoHash`: an entry that names another torrent is never ours); else by the release
 * title together with the show and an episode, or the film. An entry with no date is never taken (could not tell).
 * Of several, the one closest in time.
 */
export function blockEntryFor(b: Blocked, entries: BlockEntry[]): BlockEntry | null {
  let best: { e: BlockEntry; gap: number } | null = null;
  for (const e of entries) {
    const at = Date.parse(e.date ?? '');
    if (!Number.isFinite(at) || at < b.at - RULE.unblockBeforeMs || at > b.at + RULE.unblockAfterAtMs) continue;
    const hash = (e.downloadId ?? e.torrentInfoHash ?? '').toLowerCase();
    if (hash) {
      if (hash !== b.hash) continue;
    } else {
      if (!b.title || normTitle(e.sourceTitle ?? '') !== normTitle(b.title)) continue;
      if (b.kind === 'movie' ? !b.movieId || e.movieId !== b.movieId : !b.seriesId || e.seriesId !== b.seriesId) continue;
      if (b.kind === 'tv' && b.episodeIds?.length && !(e.episodeIds ?? []).some((id) => b.episodeIds!.includes(id))) continue;
    }
    const gap = Math.abs(at - b.at);
    if (!best || gap < best.gap) best = { e, gap };
  }
  return best?.e ?? null;
}

/** The counts of the records of releases blocklisted for no source (State now and the report). */
function blockCounts(s: Stuck, now: number) {
  const blocked = s.blocked ?? [];
  return {
    waiting: blocked.length,
    due: blocked.filter((b) => now - b.at >= RULE.unblockAfterMs).length,
    takenOff: (s.unblocked ?? []).filter((u) => u.outcome === 'takenOff' && now - u.at < 7 * DAY).length,
    late: blocked.filter((b) => now - b.at > RULE.unblockGiveUpMs + DAY),
  };
}

/**
 * Home's view of the record, from the store alone (answers at once). `turn`: the downloads the stuck limit stopped to
 * wait their turn (stucklimit.ts): still in the group (nobody shares them), said as waiting their turn; their clocks
 * stand still, so no automatic search is promised for them.
 */
export function stuckView(s: Stuck, now = Date.now(), turn: ReadonlySet<string> = new Set()) {
  const dues = autoDue(s, now);
  const rows = Object.entries(s.watch)
    .filter(([hash, w]) => waiting(w) || turn.has(hash))
    .map(([hash, w]) => {
      const job = s.jobs.find((j) => j.olds.includes(hash) || j.newHash === hash);
      const left = leftOut(s, hash, now);
      const due = dues.get(hash);
      return {
        hash,
        since: w.at,
        triedMs: w.still,
        long: w.still >= RULE.limitMs,
        // What Home's row says of it: how far it got, its size, and a name for one Home's list has no card for.
        progress: w.now ?? w.p,
        ...(w.size ? { size: w.size } : {}),
        ...(w.name ? { name: w.name } : {}),
        /** Until the automatic search for this one is due (ms, about); null when the pass will not take it. */
        autoInMs: due == null ? null : due - now,
        ...(job ? { job: job.newHash === hash ? ('new' as const) : job.phase } : {}),
        ...(left ? { left } : {}),
        ...(turn.has(hash) ? { turn: true as const } : {}),
      };
    });
  // Every row is either one the button searches for or one with its reason: `searchable` and `left` add up to `count`.
  const left: Partial<Record<Left, number>> = {};
  for (const r of rows) if (r.left) left[r.left] = (left[r.left] ?? 0) + 1;
  const due = firstAutoAt(s, now);
  return {
    count: rows.length,
    rows,
    searchable: rows.filter((r) => !r.left).length,
    left,
    jobs: s.jobs.length,
    /**
     * Home's speed line may say "slow because most downloads have no source" beside a download speed under this (bytes
     * a second); null: not at all. The verdict is the last round's and the speed on the page is this moment's: with a
     * bare yes the page said it beside 78 MB/s (Nov 23). The limit is sent, so the page has no number of its own.
     */
    slowUnder: s.slow?.on && now - s.slow.at < RULE.slowFreshMs ? RULE.slowBytes : null,
    lastPass: s.lastPass ?? null,
    /** Until the first automatic search of the waiting ones is due (ms, about); null when none is. */
    autoInMs: due == null ? null : due - now,
    replaced: s.done.filter((d) => d.outcome === 'replaced' && now - d.at < 7 * DAY).length,
    /** How many of the group wait their turn (stopped by the stuck limit), and how many may try at once. */
    turns: rows.filter((r) => r.turn).length,
    turnMost: LIMIT.most,
  };
}

/** The State now line (pure, from the stored record). */
export function stuckStateLine(s: Stuck, now: number): { state: string; since?: string; detail?: string; broken: string[] } {
  const v = stuckView(s, now);
  const broken: string[] = [];
  for (const j of s.jobs) if (now - j.at > RULE.jobMs + 6 * H) broken.push(`a search for another version (${j.phase}, ${short(j.olds[0] ?? '')}) has outlived its 3 days`);
  const phases = s.jobs.reduce<Record<string, number>>((a, j) => ({ ...a, [j.phase]: (a[j.phase] ?? 0) + 1 }), {});
  const state = `${v.count} without a source (${v.rows.filter((r) => r.long).length} for 2 days or more)${s.jobs.length ? ` · searching: ${Object.entries(phases).map(([k, n]) => `${n} ${k}`).join(', ')}` : ''}`;
  const p = s.lastPass;
  const b = blockCounts(s, now);
  // A record past its 30 days that the round did not drop: the round that ends them does not run.
  for (const x of b.late) broken.push(`a release blocklisted for no source (${short(x.hash)}) is still waiting after ${Math.round((now - x.at) / DAY)} days`);
  // A removal saved and not done past its day: the round that ends them does not run.
  for (const [h, x] of Object.entries(s.dupWant ?? {})) if (now - x.at > RULE.dupGiveUpMs + H) broken.push(`a download (${short(h)}) whose item is already in the library was to be removed ${Math.round((now - x.at) / H)} hours ago and still is not`);
  const dupGone = (s.dupDone ?? []).filter((d) => d.outcome === 'removed' && now - d.at < 7 * DAY).length;
  const dupWant = Object.keys(s.dupWant ?? {}).length;
  const parts = [
    p ? `last pass ${new Date(p.at).toISOString().slice(0, 16)} (${p.by}): looked at ${p.looked}, ${p.queued} search(es)${p.note ? `, ${p.note}` : ''}; replaced in 7 days: ${v.replaced}` : '',
    b.waiting || b.takenOff ? `blocklisted for no source: ${b.waiting} waiting, ${b.takenOff} taken off in 7 days` : '',
    dupGone || dupWant ? `already in the library: ${dupGone} removed in 7 days${dupWant ? `, ${dupWant} to remove` : ''}` : '',
  ].filter(Boolean);
  return { state, detail: parts.length ? parts.join('; ') : undefined, broken };
}

/** The report's section: counts, the rule, the jobs and the last decisions, in fixed words (hash beginnings only). */
export function stuckReport(s: Stuck, now = Date.now()): string {
  const v = stuckView(s, now);
  const hours = (ms: number) => `${Math.round(ms / H)} h`;
  const out = [
    `Rule: another version is looked for after ${hours(RULE.limitMs)} of trying with no gain of a point (${hours(RULE.newLimitMs)} for a new episode or film, ${hours(RULE.packLimitMs)} for a pack); a download kept stopped (finish only, new only, paused, waiting its turn) is never counted. Never for a hand pick by itself; a ${sitesLabel()} torrent is never removed, and the automatic pass takes only a public site's release.`,
    `Watched: ${Object.keys(s.watch).length} unfinished · trying now: ${Object.values(s.watch).filter((w) => w.act).length} · without a source for an hour or more: ${v.count} (2 days or more: ${v.rows.filter((r) => r.long).length}) · slow because of sources, by the last round${s.slow ? ` (${new Date(s.slow.at).toISOString().slice(11, 16)})` : ''}: ${v.slowUnder != null ? 'yes' : 'no'}`,
    `The button now: ${v.searchable} of ${v.count}${v.count > v.searchable ? ` (left out: ${Object.entries(v.left).map(([why, n]) => `${n} ${why}`).join(', ')})` : ''} · first automatic search due ${v.autoInMs == null ? 'for none of them' : new Date(now + v.autoInMs).toISOString().slice(0, 16)}`,
    `Last pass: ${s.lastPass ? `${new Date(s.lastPass.at).toISOString()} by ${s.lastPass.by}: looked at ${s.lastPass.looked}, ${s.lastPass.queued} search(es)${s.lastPass.note ? `, ${s.lastPass.note}` : ''}` : 'none yet'}`,
    `Jobs now: ${s.jobs.length ? '' : 'none'}`,
    ...s.jobs.map((j) => `  ${j.phase} since ${new Date(j.phaseAt).toISOString()} · ${j.by} · ${j.kind}${j.pack ? ' (season pack)' : ''} · old ${j.olds.map(short).join(',')}${siteOlds(j).length ? ` (${sitesLabel()}, kept: ${siteOlds(j).map(short).join(',')})` : ''}${j.grab ? ` · took a version with ${j.grab.seeders} seeders` : ''}${j.newHash ? ` · new ${short(j.newHash)}` : ''} · tries ${j.tries}`),
    `Decisions (last ${s.done.length}):`,
    ...s.done.slice(-30).map((d) => `  ${new Date(d.at).toISOString()} ${d.by} ${d.kind}${d.pack ? ' pack' : ''} old ${d.olds.map(short).join(',')}: ${d.outcome}${d.newHash ? ` → ${short(d.newHash)}` : ''}${d.seeders != null ? ` (${d.seeders} seeders)` : ''}`),
    ...blockLines(s, now),
    ...dupLines(s, now),
  ];
  return out.join('\n');
}

/** The report's lines on the downloads removed because their item is already in the library (hash beginnings only). */
function dupLines(s: Stuck, now: number): string[] {
  const done = s.dupDone ?? [];
  const want = Object.entries(s.dupWant ?? {});
  return [
    `Already in the library: a download trying ${Math.round(RULE.dupAfterMs / H)} h with no gain of a point and no source, for an episode or film the engine has a file of from another download (a pack: every episode it covers), is removed with its files, not blocklisted the first time and blocklisted when the same torrent comes back and is removed again. Never a ${sitesLabel()} torrent, a hand pick, one in a search or a pack job, nor while paused, held, Stop everything or a move. Removed in 7 days: ${done.filter((d) => d.outcome === 'removed' && now - d.at < 7 * DAY).length}${want.length ? ` · to remove: ${want.length}` : ''} · last look ${s.lastDup ? new Date(s.lastDup).toISOString().slice(0, 16) : 'never'}`,
    ...want.map(([h, x]) => `  to remove since ${new Date(x.at).toISOString()} ${x.kind} ${short(h)} (${x.eps} item(s))`),
    ...done.slice(-20).map((d) => `  ${new Date(d.at).toISOString()} ${d.kind} ${d.hash}: ${d.outcome}${d.eps ? ` (${d.eps} item(s))` : ''}${d.why ? ` (${d.why})` : ''}`),
  ];
}

/** The report's lines on the releases blocklisted for no source (hash beginnings only, no titles). */
function blockLines(s: Stuck, now: number): string[] {
  const b = blockCounts(s, now);
  const ends = (s.unblocked ?? []).filter((u) => now - u.at < 7 * DAY);
  const by = (o: Unblocked['outcome']) => ends.filter((u) => u.outcome === o).length;
  return [
    `Blocklisted for no source: ${b.waiting} waiting (${b.due} past its week) · taken off in 7 days: ${b.takenOff} (not on the list any more: ${by('notOnList')}, dropped after 30 days: ${by('expired')}) · lists last read ${s.lastUnblock ? new Date(s.lastUnblock).toISOString().slice(0, 16) : 'never'}`,
    ...(s.blocked ?? []).slice(-20).map((x) => `  ${new Date(x.at).toISOString()} ${x.kind} ${short(x.hash)} (${x.why})`),
  ];
}

export class StuckDownloads {
  /** Replaceable by tests: a viewing slows downloads (every one looks stuck then). */
  slowed: () => boolean;
  /** Replaceable by tests: a TV here does not play AV1. */
  notAv1: () => boolean;
  now: () => number = () => Date.now();
  private running: Promise<void> | null = null;
  /** The stuck limit (stucklimit.ts): runs in this machine's round, on the list the clocks moved on with. */
  limit: StuckLimit;

  constructor(
    private stack: Stack,
    private state: Store,
    private settings: Settings,
    private log: (m: string) => void,
    /** The owner's priority list (priority.ts): lets the new version through "finish started only" while it is fetched. */
    private request: (kind: 'movie' | 'episode' | 'series', ids: number[]) => void = () => {},
    /** "Download now" (newonly.ts): keeps the new version allowed once its torrent is known. */
    private allow: (hash: string) => Promise<unknown> = async () => {},
  ) {
    this.slowed = () => slowedLately(state);
    this.notAv1 = () => av1Preferred(state);
    this.limit = new StuckLimit(
      state,
      () => settings.get().stuckLimit !== false,
      () => (this.paused() ? 'downloads are paused' : this.stack.holds().length ? 'the engines are held' : null),
      log,
    );
  }

  private read() {
    return readStuck(this.state);
  }
  /** Every write starts from the record as it is now (rule 3): the change is a function of it. */
  private write(change: (s: Stuck) => Stuck) {
    this.state.set(STUCK_KEY, change(this.read()));
  }
  private paused() {
    // Also while a disk rename's torrent check has not passed: qBittorrent's first states after the start are not yet
    // known to be the disk's (system/diskrename.ts, `torrentsChecked`).
    return !!this.state.get<{ at?: string }>('downloads.paused')?.at || this.state.get<{ torrentsChecked?: boolean }>('disks.rename')?.torrentsChecked === false;
  }

  /**
   * Home's read. What changed since the round's verdict is asked now: paused, the speed is slow because of the pause
   * and the clocks stand still (no "in about N hours"); slowed for a viewing, the speed is slow because of that.
   */
  view() {
    const v = stuckView(this.read(), this.now(), new Set(Object.keys(readLimit(this.state).held)));
    if (this.paused()) return { ...v, rows: v.rows.map((r) => ({ ...r, autoInMs: null })), slowUnder: null, autoInMs: null };
    return this.slowed() ? { ...v, slowUnder: null } : v;
  }

  /** One round at a time: the timer and the owner's button share the round that is running. */
  tick(): Promise<void> {
    this.running ??= this.round()
      .catch((err) => this.log(`No-source downloads: the round stopped (${err instanceof Error ? err.message : String(err)})`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /**
   * The owner's "Look for other versions for all the stuck ones", or, with `hashes`, his tap on one row of Home's list
   * ("Look for another version" of that download alone). A job for every download asked for that the view counts as
   * searchable (`leftOut`: the same rule, on the record as it is now), saved at once (the request answers at once; the
   * round does the work, the same work for both: the old one stays until its new version moves, a private site's one stays for
   * good). A download already searched for by a tap in the last 6 hours, or already in a job, is not asked again
   * (`already`: a second tap, or the other device). A hash that is not in Home's group (`not_stuck`), or that is with
   * a reason no tap changes (`not_searchable`: a pack, kept, outside), refuses the whole request with nothing saved:
   * the page asked about a row that is no longer what it showed.
   */
  searchAll(hashes?: string[]): { queued: number; already: number; refused?: 'not_stuck' | 'not_searchable'; left?: Left } {
    const now = this.now();
    const asked = hashes ? new Set(hashes.map((h) => h.toLowerCase())) : null;
    let queued = 0;
    let already = 0;
    let refused: { refused: 'not_stuck' | 'not_searchable'; left?: Left } | null = null;
    this.write((s) => {
      const v = stuckView(s, now);
      if (asked) {
        const rows = new Map(v.rows.map((r) => [r.hash, r]));
        for (const h of asked) {
          const r = rows.get(h);
          if (!r) refused ??= { refused: 'not_stuck' };
          else if (r.left && r.left !== 'job' && r.left !== 'tapped') refused ??= { refused: 'not_searchable', left: r.left };
        }
        if (refused) return s;
      }
      const jobs = [...s.jobs];
      const tried = { ...s.tried };
      const mine = v.rows.filter((r) => !asked || asked.has(r.hash));
      for (const r of mine) {
        const w = s.watch[r.hash];
        if (r.left) {
          if (r.left === 'job' || r.left === 'tapped') already++;
          continue;
        }
        tried[`hash:${r.hash}`] = now;
        jobs.push(newJob('owner', engineKindOf(w.cat) ?? 'tv', [r.hash], { [r.hash]: w.p }, now));
        queued++;
      }
      return { ...s, jobs, tried, lastPass: { at: now, by: 'owner', looked: mine.length, queued } };
    });
    if (refused) {
      this.log(`No-source downloads: the owner's tap on ${asked!.size} download(s) was refused (${(refused as { refused: string }).refused})`);
      return { queued: 0, already: 0, ...(refused as object) };
    }
    this.log(`No-source downloads: the owner asked for other versions${asked ? ` of ${asked.size} download(s)` : ''} — ${queued} search(es) saved${already ? `, ${already} already searched for or under way` : ''}`);
    if (queued) void this.tick().catch(() => {});
    return { queued, already };
  }

  private async round() {
    if (!this.settings.get().setupComplete) return;
    if ((await this.stack.status()).phase !== 'ready') return;
    const e = this.stack.engines();
    // Taking the week-old blocklistings off (it needs only Sonarr and Radarr): never while the engines are held.
    if (!this.stack.holds().length) await this.unblock(e).catch((err) => this.log(`No-source downloads: taking blocklist entries off stopped, tried again at the next round: ${err instanceof Error ? err.message : String(err)}`));
    const list = (await e.qbit.torrents().catch(() => null)) as unknown as Row[] | null;
    // Not read, or empty while torrents were watched (qBittorrent loading after its restart): it told nothing.
    if (!list || (!list.length && Object.keys(this.read().watch).length)) return;
    const now = this.now();
    const quiet = this.paused() || this.stack.holds().length > 0 || this.slowed();
    // The downloads the stuck limit keeps waiting their turn: their clocks run on as if they tried.
    const turn = new Set(Object.keys(readLimit(this.state).held));
    this.write((s) => ({ ...s, watch: advanceWatch(s.watch, list, now, !quiet, turn) }));
    await this.measureSlow(e, list, now);
    // The stuck limit: at most 30 of the downloads with no source try at once, the others take turns (stucklimit.ts).
    await this.limit.step(e as never, list, now).catch((err) => this.log(`Stuck limit: the round stopped, tried again at the next one (${err instanceof Error ? err.message : String(err)})`));
    // Paused or held: nothing is grabbed, started or removed.
    if (this.paused() || this.stack.holds().length) return;
    for (const job of this.read().jobs) {
      // Asked again before each job (rule 3): a pause or a hold that began meanwhile ends the round.
      if (this.paused() || this.stack.holds().length) return;
      const now2 = this.now();
      const cur = this.read().jobs.find((j) => j.id === job.id);
      if (!cur) continue;
      if (now2 - cur.at > RULE.jobMs) {
        this.finish(cur, 'timedOut');
        continue;
      }
      await this.step(cur, e).catch((err) => this.log(`No-source downloads: a step (${cur.phase}) failed, tried again at the next round: ${err instanceof Error ? err.message : String(err)}`));
    }
    // A download stuck for a day whose episode or film the library already has from another release goes (the owner,
    // Dec 2). Before the automatic pass, so no search is made for what was just removed.
    const gone = await this.dupPass(e, list, turn).catch((err) => {
      this.log(`No-source downloads: the look for downloads already in the library stopped, tried again at the next round (${err instanceof Error ? err.message : String(err)})`);
      return new Set<string>();
    });
    if (!this.slowed() && now - (this.read().lastAuto ?? 0) >= RULE.autoEveryMs) await this.autoPass(e, gone.size ? list.filter((t) => !gone.has(t.hash.toLowerCase())) : list, now, turn);
  }

  /**
   * Why no download may be removed for being in the library already, right now, or null: downloads paused, the engines
   * held, Stop everything on, a library move or a move of titles between disks running, a disk disconnected on purpose.
   * During a move the engines' word on which files they have is in flux; while a disk is away it may be stale.
   */
  private dupQuiet(): string | null {
    if (this.paused()) return 'downloads are paused';
    if (this.stack.holds().length) return 'the engines are held';
    const quiet = this.state.get<{ phase?: string }>('quiet.all')?.phase;
    if (quiet && quiet !== 'idle') return 'Stop everything is on';
    if (['copying', 'copied', 'switching'].includes(this.state.get<{ phase?: string }>('migrate')?.phase ?? '')) return 'a library move runs';
    if ((this.state.get<{ finishedAt?: number }[]>('disks.moves') ?? []).some((m) => !m.finishedAt)) return 'a move runs';
    const all = this.state.get<{ stage?: string; endedAt?: number }>('disks.moveAll');
    if (all && all.stage !== 'done' && !all.endedAt) return 'a move runs';
    if (this.state.get('disks.disconnected')) return 'a disk is disconnected';
    return null;
  }

  /**
   * Whether this download may be one to remove for being in the library already, from what is known without asking:
   * unfinished, a film or an episode of the engines, trying with no source (or waiting its turn) for a day with no gain
   * of a point, not in a search for another version, not let through by hand ("Download now"), not found to be a hand
   * pick by a search, not a one-episode pack job's.
   */
  private dupCandidate(s: Stuck, t: Row, turn: ReadonlySet<string>): boolean {
    const h = t.hash.toLowerCase();
    const w = s.watch[h];
    if (!w || t.progress >= 1 || !isEngineCategory(t.category) || (t.category ?? '').startsWith('cineharbor-')) return false;
    if (w.still < RULE.dupAfterMs || t.progress >= w.p + RULE.gain) return false;
    if (!((ACTIVE.test(t.state) && noSource(t)) || (turn.has(h) && /^(stopped|paused)DL$/.test(t.state)))) return false;
    if (inJob(s, h) || s.done.some((d) => d.outcome === 'handPicked' && d.olds.includes(short(h)))) return false;
    if ((this.state.get<{ allow?: string[] }>('downloads.newOnly')?.allow ?? []).includes(h)) return false;
    if ((this.state.get<{ hash?: string }[]>('packs.partial') ?? []).some((j) => j.hash?.toLowerCase() === h)) return false;
    return true;
  }

  /**
   * The engines' word on one candidate (`dupCandidate`): its queue records (a pack: one per episode), whether the engine
   * has a file of every episode or the film right now, whether that file came from another download (this torrent's
   * own history names no import), not a hand pick, and not a private site's by its site or its own trackers. Any question not
   * answered: could not tell (rule 6), and "could not tell" means "do not" (rule 5).
   */
  private async dupCheck(e: Engines, t: Row, recsOf: Map<string, { kind: 'tv' | 'movie'; recs: QueueRec[] }>): Promise<DupVerdict> {
    const h = t.hash.toLowerCase();
    const q = recsOf.get(h);
    if (!q?.recs.length) return { ok: false, why: 'notFollowed' };
    const { kind, recs } = q;
    if (recs.some((r) => siteIndexer(r.indexer ?? ''))) return { ok: false, why: names().dupWhy };
    const engine = this.engine(e, kind);
    let eps = 1;
    if (kind === 'movie') {
      const id = recs[0].movieId;
      if (!id || recs.some((r) => r.movieId !== id)) return { ok: false, why: 'missing' };
      if (movedLately(this.state as never, 'movie', id)) return { ok: null };
      const film = await engine.get<{ id?: number; hasFile?: boolean }>(`/movie/${id}`, 60_000).catch(() => null);
      if (!film || typeof film.hasFile !== 'boolean') return { ok: null };
      if (!film.hasFile) return { ok: false, why: 'missing' };
    } else {
      const seriesId = recs[0].seriesId;
      const ids = recs.map((r) => r.episodeId);
      // Every record must name its episode, all of one show: a pack is judged by every episode it covers.
      if (!seriesId || recs.some((r) => r.seriesId !== seriesId) || ids.some((x) => x == null)) return { ok: false, why: 'missing' };
      if (movedLately(this.state as never, 'tv', seriesId)) return { ok: null };
      const all = await engine.get<{ id?: number; hasFile?: boolean }[]>(`/episode?seriesId=${seriesId}`, 120_000).catch(() => null);
      if (!Array.isArray(all) || !all.length) return { ok: null };
      const want = new Set(ids as number[]);
      eps = want.size;
      // An episode the answer does not name is not known to be there.
      for (const id of want) if (all.find((x) => x.id === id)?.hasFile !== true) return { ok: false, why: 'missing' };
    }
    if (handPickNoted(this.state, t, recs)) return { ok: false, why: 'handPick' };
    const hist = await engine.get<{ records?: HistoryRec[] }>(`/history?downloadId=${t.hash.toUpperCase()}&pageSize=50`, 60_000).catch(() => null);
    if (!Array.isArray(hist?.records)) return { ok: null };
    if (hist!.records!.some((r) => r.eventType === 'grabbed' && /interactive|push/i.test(r.data?.releaseSource ?? ''))) return { ok: false, why: 'handPick' };
    // The file in the library came from this very download (an import of part of it): not "another release".
    if (hist!.records!.some((r) => /imported/i.test(r.eventType ?? ''))) return { ok: false, why: 'ownImport' };
    const own = await fromSite(e.qbit, t);
    if (own === null) return { ok: null };
    if (own) return { ok: false, why: names().dupWhy };
    return { ok: true, rec: recs[0], eps };
  }

  private endDup(h: string, kind: 'tv' | 'movie', outcome: DupDone['outcome'], extra: { eps?: number; why?: DupWhy } = {}) {
    const now = this.now();
    this.write((s) => {
      const { [h]: _gone, ...rest } = s.dupWant ?? {};
      // Removed: Home's group no longer lists it (the next look would forget it anyway, up to 10 minutes later).
      const { [h]: _w, ...watch } = s.watch;
      return { ...s, ...(outcome === 'removed' ? { watch } : {}), dupWant: rest, dupDone: [...(s.dupDone ?? []), { at: now, kind, hash: short(h), outcome, ...extra }].slice(-50) };
    });
  }

  /**
   * Downloads stuck for a day whose episode or film the library already has from another release are removed through
   * the engine's queue, with their unfinished files and with no blocklist: the release is not bad, it is only not needed
   * (the owner, Dec 2). The intent is saved before the engine is asked (rule 1); a removal saved and not seen done is
   * checked again in full at the next round, and given up after a day (rule 7). Returns the downloads removed.
   */
  private async dupPass(e: Engines, list: Row[], turn: ReadonlySet<string>): Promise<Set<string>> {
    const removed = new Set<string>();
    const now = this.now();
    const inList = new Set(list.map((t) => t.hash.toLowerCase()));
    for (const [h, x] of Object.entries(this.read().dupWant ?? {})) {
      // Gone from a list that answered (the round reads none that failed or came back empty): the removal was made.
      if (!inList.has(h)) {
        this.endDup(h, x.kind, 'removed', { eps: x.eps });
        this.log(`No-source downloads: a download whose ${x.kind === 'movie' ? 'film' : 'episode'} is already in the library (${short(h)}) is gone; its removal is counted as done`);
        removed.add(h);
      } else if (now - x.at > RULE.dupGiveUpMs) {
        this.endDup(h, x.kind, 'gaveUp', { eps: x.eps });
        this.log(`No-source downloads: the removal of a download already in the library (${short(h)}) was not done in a day; given up`);
      }
    }
    if (this.dupQuiet()) return removed;
    const s = this.read();
    const want = s.dupWant ?? {};
    if (!Object.keys(want).length && now - (s.lastDup ?? 0) < RULE.dupEveryMs) return removed;
    const cands = list.filter((t) => this.dupCandidate(s, t, turn));
    // A saved removal whose download is no longer a candidate (it gained, it is in a search now): not made.
    for (const [h, x] of Object.entries(want)) if (!cands.some((t) => t.hash.toLowerCase() === h)) this.endDup(h, x.kind, 'kept', { eps: x.eps, why: 'notStuck' });
    if (!cands.length) {
      this.write((cur) => ({ ...cur, lastDup: now }));
      return removed;
    }
    const kinds = new Set(cands.map((t) => engineKindOf(t.category) ?? 'tv'));
    const recsOf = new Map<string, { kind: 'tv' | 'movie'; recs: QueueRec[] }>();
    for (const kind of kinds) {
      const recs = await this.queue(e, kind);
      // An engine that did not answer told nothing: nothing removed, asked again at the next round (lastDup not moved).
      if (!recs) return removed;
      for (const r of recs) if (r.downloadId) recsOf.set(r.downloadId.toLowerCase(), { kind, recs: [...(recsOf.get(r.downloadId.toLowerCase())?.recs ?? []), r] });
    }
    for (const t of cands) {
      const h = t.hash.toLowerCase();
      const v = await this.dupCheck(e, t, recsOf);
      if (v.ok !== true) {
        // A definite no ends a saved removal; "could not tell" keeps it for the next round (and its day).
        const saved = this.read().dupWant?.[h];
        if (saved && v.ok === false) this.endDup(h, saved.kind, 'kept', { eps: saved.eps, why: v.why });
        continue;
      }
      const kind = recsOf.get(h)!.kind;
      // Rule 3: the questions took seconds. Asked again right before the removal: a pause, a hold or a move that began
      // meanwhile stops the pass; the download read fresh must still be a candidate (no gain, not in a search now).
      if (this.dupQuiet()) return removed;
      const fresh = (await e.qbit.torrents().catch(() => null)) as unknown as Row[] | null;
      if (!fresh?.length) return removed;
      const now2 = fresh.find((x) => x.hash.toLowerCase() === h);
      if (!now2 || !this.dupCandidate(this.read(), now2, turn)) continue;
      if (this.dupQuiet()) return removed;
      // Saved first (rule 1): a restart in between finds it and carries on, after checking everything again.
      this.write((cur) => ({ ...cur, dupWant: { ...(cur.dupWant ?? {}), [h]: cur.dupWant?.[h] ?? { at: this.now(), kind, eps: v.eps } } }));
      // The very torrent removed here before (the engine took the same release again): this time it is blocklisted, or
      // it comes back every day or two (the owner's log, Dec 2026: removed, grabbed, removed…). Never a private one:
      // those are not candidates.
      const again = (this.read().dupDone ?? []).some((d) => d.outcome === 'removed' && d.hash === short(h));
      try {
        // The first time no blocklist: the release is not bad, the item is only there already. Its unfinished files go with it.
        await this.engine(e, kind).delete(`/queue/${v.rec.id}?removeFromClient=true&blocklist=${again ? 'true' : 'false'}&skipRedownload=true`);
      } catch (err) {
        // A refusal, or the record gone meanwhile (404): the saved removal stays; the next round sees whether the
        // download is gone and otherwise checks it again.
        this.log(`No-source downloads: removing a download already in the library (${short(h)}) did not go through (${err instanceof Error ? err.message : String(err)}); checked again at the next round`);
        continue;
      }
      this.endDup(h, kind, 'removed', { eps: v.eps });
      removed.add(h);
      this.log(`No-source downloads: removed a download stuck ${Math.round(((this.read().watch[h]?.still ?? RULE.dupAfterMs) / H))} h with no source (${short(h)}, ${kind === 'movie' ? 'a film' : `${v.eps} episode(s)`}) — already in the library from another release; its unfinished files deleted, ${again ? 'removed a second time, so blocklisted' : 'not blocklisted'}`);
    }
    this.write((cur) => ({ ...cur, lastDup: now }));
    return removed;
  }

  /** Home's speed line: under 1 MB/s, no limit, nobody watching, and at least half of what tries has no source. */
  private async measureSlow(e: Engines, list: Row[], now: number) {
    const trying = list.filter((t) => ACTIVE.test(t.state) && t.progress < 1);
    const none = trying.filter(noSource);
    let on = false;
    if (trying.length && none.length * 2 >= trying.length && !this.slowed()) {
      const info = (await e.qbit.transferInfo(20_000).catch(() => null)) as { dl_info_speed?: number; dl_rate_limit?: number } | null;
      const alt = await e.qbit.speedLimitsMode().catch(() => null);
      // Not known (no answer): not said.
      on = !!info && alt === 0 && !(info.dl_rate_limit && info.dl_rate_limit > 0) && (info.dl_info_speed ?? 0) < RULE.slowBytes;
    }
    this.write((s) => ({ ...s, slow: { at: now, on } }));
  }

  /** The automatic pass: the downloads past the rule's limit get a job (a season's four or more as one pack job). */
  /** `turn`: the downloads the stuck limit kept waiting their turn when `list` was read. */
  private async autoPass(e: Engines, list: Row[], now: number, turn: ReadonlySet<string> = new Set()) {
    const [tv, movies] = await Promise.all([
      e.sonarr.get<{ records: QueueRec[] }>('/queue?pageSize=1000&includeEpisode=true', 120_000).catch(() => null),
      e.radarr.get<{ records: QueueRec[] }>('/queue?pageSize=1000&includeMovie=true', 120_000).catch(() => null),
    ]);
    if (!Array.isArray(tv?.records) || !Array.isArray(movies?.records)) {
      // An engine that did not answer told nothing: no pass, and the next round tries again (lastAuto not moved).
      this.write((s) => ({ ...s, lastPass: { at: now, by: 'auto', looked: 0, queued: 0, note: 'the queues did not answer' } }));
      return;
    }
    const s = this.read();
    const byHash = new Map<string, { kind: 'tv' | 'movie'; recs: QueueRec[] }>();
    for (const [kind, recs] of [['tv', tv!.records], ['movie', movies!.records]] as const)
      for (const r of recs) if (r.downloadId) byHash.set(r.downloadId.toLowerCase(), { kind, recs: [...(byHash.get(r.downloadId.toLowerCase())?.recs ?? []), r] });
    const busy = new Set(s.jobs.flatMap((j) => [...j.olds, ...(j.newHash ? [j.newHash] : [])]));
    type Cand = { hash: string; kind: 'tv' | 'movie'; recs: QueueRec[]; p: number };
    const cands: Cand[] = [];
    // What the rule says of each download a queue follows, kept on its clock: Home says from it when the first search
    // is due, so a pass that saves none ("0 searches") does not read as a fault.
    const rule: Record<string, { lim: number; item: string }> = {};
    let looked = 0;
    for (const t of list) {
      const h = t.hash.toLowerCase();
      const w = s.watch[h];
      if (!w || t.progress >= 1 || !isEngineCategory(t.category)) continue;
      const q = byHash.get(h);
      if (q) rule[h] = { lim: limitFor({ pack: q.recs.length > 1, isNew: q.recs.some((r) => isNewRecord(r, now)) }), item: itemKey(q.kind, q.recs) };
      // One the stuck limit keeps waiting its turn is taken as trying with no source (its clock ran on meanwhile).
      if (!((ACTIVE.test(t.state) && noSource(t)) || (turn.has(h) && /^(stopped|paused)DL$/.test(t.state)))) continue;
      looked++;
      if (!q || busy.has(h)) continue;
      if (w.still < rule[h].lim) continue;
      if (now - (s.tried[rule[h].item] ?? 0) < RULE.cooldownMs) continue;
      cands.push({ hash: h, kind: q.kind, recs: q.recs, p: t.progress });
    }
    // A season's single episodes stuck together: one job for a season pack (the season-pack swap's own threshold).
    const groups = new Map<string, Cand[]>();
    for (const c of cands) {
      const season = c.recs[0].episode?.seasonNumber ?? c.recs[0].seasonNumber;
      if (c.kind !== 'tv' || c.recs.length > 1 || !c.recs[0].seriesId || season == null || season < 1) continue;
      const key = `${c.recs[0].seriesId}:${season}`;
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    const jobs: Job[] = [];
    const inPack = new Set<string>();
    for (const [key, g] of groups) {
      if (g.length < RULE.packFrom || jobs.length >= RULE.perPass) continue;
      const [seriesId, season] = key.split(':').map(Number);
      const j = newJob('auto', 'tv', g.map((c) => c.hash), Object.fromEntries(g.map((c) => [c.hash, c.p])), now);
      jobs.push({ ...j, pack: true, seriesId, season, episodeIds: g.flatMap((c) => c.recs.map((r) => r.episodeId!).filter((x) => x != null)) });
      for (const c of g) inPack.add(c.hash);
    }
    for (const c of cands) {
      if (jobs.length >= RULE.perPass) break;
      if (inPack.has(c.hash)) continue;
      jobs.push({ ...newJob('auto', c.kind, [c.hash], { [c.hash]: c.p }, now), ...idsOf(c.kind, c.recs) });
    }
    this.write((cur) => {
      const tried = { ...cur.tried };
      for (const j of jobs) tried[j.pack ? `season:${j.seriesId}:${j.season}` : j.kind === 'movie' ? `movie:${j.movieId}` : `ep:${[...(j.episodeIds ?? [])].sort().join(',')}`] = now;
      // The groups' singles too: each is counted as searched (a pack that is not found splits into single searches).
      for (const c of cands.filter((x) => inPack.has(x.hash))) tried[itemKey(c.kind, c.recs)] = now;
      // Forgotten after their cooldown: the record does not grow for ever.
      for (const [k, at] of Object.entries(tried)) if (now - at > RULE.cooldownMs + DAY) delete tried[k];
      // A download its queue follows no more loses what the rule said of it. A queue that answered with nothing at all
      // (the engine has just started) told nothing (rule 6): what was known stays until a pass that reads records.
      const told = { tv: tv!.records.length > 0, movie: movies!.records.length > 0 };
      const watch = Object.fromEntries(
        Object.entries(cur.watch).map(([h, w]) => {
          if (rule[h]) return [h, { ...w, ...rule[h] }];
          if (w.item == null || !told[w.item.startsWith('movie:') ? 'movie' : 'tv']) return [h, w];
          const { lim: _lim, item: _item, ...rest } = w;
          return [h, rest];
        }),
      );
      return { ...cur, watch, jobs: [...cur.jobs, ...jobs], tried, lastAuto: now, lastPass: { at: now, by: 'auto', looked, queued: jobs.length } };
    });
    if (jobs.length) this.log(`No-source downloads: automatic pass — ${jobs.length} search(es) for another version saved (${looked} without a source looked at)`);
  }

  private finish(job: Job, outcome: Outcome, extra: Partial<Done> = {}) {
    const now = this.now();
    this.write((s) => ({
      ...s,
      jobs: s.jobs.filter((j) => j.id !== job.id),
      done: [...s.done, { at: now, by: job.by, kind: job.kind, olds: job.olds.map(short), outcome, ...(job.pack ? { pack: true } : {}), ...(job.newHash ? { newHash: short(job.newHash) } : {}), ...extra }].slice(-50),
    }));
    this.log(`No-source downloads: ${job.by === 'owner' ? "the owner's" : 'an automatic'} search for another version ended: ${outcome} (old ${job.olds.map(short).join(',')}${job.newHash ? `, new ${short(job.newHash)}` : ''})`);
  }
  private save(job: Job, change: Partial<Job>) {
    const now = this.now();
    this.write((s) => ({ ...s, jobs: s.jobs.map((j) => (j.id === job.id ? { ...j, ...change, ...(change.phase && change.phase !== j.phase ? { phaseAt: now, tries: 0 } : {}) } : j)) }));
    return { ...job, ...change };
  }
  /** A step whose engine did not answer: the job waits, and gives up after `RULE.tries` rounds. */
  private silent(job: Job, what: string) {
    if (job.tries + 1 >= RULE.tries) return this.finish(job, 'engineSilent');
    this.save(job, { tries: job.tries + 1 });
    this.log(`No-source downloads: ${what} did not answer; the search for another version waits for the next round`);
  }

  private async step(job: Job, e: Engines) {
    if (job.phase === 'search') return this.search(job, e);
    if (job.phase === 'waiting') return this.waiting(job, e);
    if (job.phase === 'trying') return this.trying(job, e);
    return this.removing(job, e);
  }

  private engine(e: Engines, kind: 'tv' | 'movie') {
    return kind === 'movie' ? e.radarr : e.sonarr;
  }
  private queue(e: Engines, kind: 'tv' | 'movie') {
    return this.engine(e, kind)
      .get<{ records: QueueRec[] }>(kind === 'movie' ? '/queue?pageSize=1000&includeMovie=true' : '/queue?pageSize=1000&includeEpisode=true', 120_000)
      .then((q) => (Array.isArray(q?.records) ? q.records : null), () => null);
  }

  private async search(job: Job, e: Engines) {
    const list = (await e.qbit.torrents().catch(() => null)) as unknown as Row[] | null;
    if (!list?.length) return this.silent(job, 'the download list');
    const rows = job.olds.map((h) => list.find((t) => t.hash.toLowerCase() === h)).filter((t): t is Row => !!t && t.progress < 1);
    if (!rows.length) return this.finish(job, 'gone');
    // Moved again since the job was saved (a source came back): not stuck any more.
    if (rows.every((t) => t.progress >= (job.base[t.hash.toLowerCase()] ?? 0) + RULE.gain)) return this.finish(job, 'moved');
    const recs = await this.queue(e, job.kind);
    if (!recs) return this.silent(job, job.kind === 'movie' ? "the films' queue" : "the shows' queue");
    const mine = recs.filter((r) => r.downloadId && job.olds.includes(r.downloadId.toLowerCase()));
    if (!mine.length) return this.finish(job, 'notFollowed');
    // A torrent that holds several episodes is a pack: only a pack may take its place (one episode would lose the rest).
    const ids = job.pack ? {} : idsOf(job.kind, mine);
    let cur = this.save(job, ids);
    // A pack of several seasons (or of a season the queue does not say): no one season's pack can take its place.
    const seasons = new Set(mine.map((r) => r.episode?.seasonNumber ?? r.seasonNumber));
    if (cur.pack && (cur.season == null || !cur.seriesId || (cur.olds.length === 1 && seasons.size > 1))) return this.finish(cur, 'noBetter');
    // A private site's by the queue's site or the torrent's own trackers; "could not tell" waits (rule 5).
    const olds: string[] = [];
    for (const t of rows) {
      const h = t.hash.toLowerCase();
      const site = mine.some((r) => r.downloadId?.toLowerCase() === h && siteIndexer(r.indexer ?? ''));
      const is = site || (await fromSite(e.qbit, t));
      if (is === null) return this.silent(cur, 'the download program (its trackers)');
      if (is) olds.push(h);
    }
    cur = this.save(cur, { [names().stuckOlds]: olds } as Partial<Job>);
    if (cur.by === 'auto') {
      const picked = await this.handPicked(cur, rows, mine, e);
      if (picked === null) return this.silent(cur, 'the history of the grab');
      if (picked) return this.finish(cur, 'handPicked');
    }
    const engine = this.engine(e, cur.kind);
    const path = cur.pack ? `/release?seriesId=${cur.seriesId}&seasonNumber=${cur.season}` : cur.kind === 'movie' ? `/release?movieId=${cur.movieId}` : `/release?episodeId=${cur.episodeIds?.[0]}`;
    const found = await engine.get<(Release & { infoHash?: string })[]>(path, 180_000).catch(() => null);
    if (!Array.isArray(found)) return this.silent(cur, 'the search on the sites');
    // The automatic pass never takes a private site's release (nor one whose site is not named); the owner's tap may.
    const releases = cur.by === 'auto' ? publicReleases(found) : found;
    // Rule 3: the record may have moved on during the search (minutes): the job is read again.
    const fresh = this.read().jobs.find((j) => j.id === cur.id);
    if (!fresh || fresh.phase !== 'search') return;
    const seeds = Math.max(0, ...rows.map((t) => t.num_seeds ?? 0));
    const packs = cur.pack ? packChoices(releases, Math.max(seeds, RULE.minSeeders - 1), this.notAv1()) : null;
    let choice = packs ? (packs[0]?.pack ?? null) : chooseVersion(releases, { names: rows.map((t) => t.name ?? ''), hashes: cur.olds, seeds }, this.notAv1());
    if (!choice) {
      // A pack torrent, or a single: nothing better. A season's singles searched as one pack: each on its own.
      if (!cur.pack || cur.olds.length < 2) return this.finish(cur, 'noBetter');
      // No good season pack: each episode gets its own search, in the next rounds.
      const now = this.now();
      const singles = rows.map((t) => {
        const h = t.hash.toLowerCase();
        return { ...newJob('auto', 'tv', [h], { [h]: cur.base[h] ?? t.progress }, now), ...idsOf('tv', mine.filter((r) => r.downloadId?.toLowerCase() === h)) };
      });
      this.write((s) => ({ ...s, jobs: [...s.jobs, ...singles] }));
      return this.finish(cur, 'splitToSingles');
    }
    // Moved to another disk since its search may have begun: the engine's cached release carries the old disk's tag.
    // Not grabbed; the next round searches again (docs 6.25, system/movedlately.ts).
    if (movedLately(this.state as never, cur.kind, cur.kind === 'movie' ? cur.movieId : cur.seriesId)) return this.finish(cur, 'grabRefused');
    // A version of the private site (the owner's tap may take one): room on its title's disk first (stage (b)).
    const room = await roomForGrab(engine as never, { indexer: (choice as { indexer?: string }).indexer, indexerId: choice.indexerId, size: (choice as { size?: number }).size, movieId: cur.kind === 'movie' ? cur.movieId : null, seriesId: cur.kind === 'tv' ? cur.seriesId : null, episodeId: cur.kind === 'tv' && !cur.seriesId ? cur.episodeIds?.[0] : null }, diskOfContainerPath);
    if (!room.ok) {
      // A season pack: the next in the order of choice that fits (quality first never costs a pack that would have fitted).
      const fit = packs ? await firstThatFits(packs.slice(1), (r) => roomForGrab(engine as never, { indexer: r.indexer, indexerId: r.indexerId, size: r.size, seriesId: cur.seriesId }, diskOfContainerPath)) : null;
      if (!fit?.choice) {
        this.log(`No-source downloads: not taken — ${room.disk} has too little room (${room.why}); nothing was taken from the private site`);
        return this.finish(cur, 'grabRefused');
      }
      choice = fit.choice.pack;
    }
    // The intent first (rule 1): a restart during the grab finds "waiting" and looks for the new torrent.
    cur = this.save(cur, { phase: 'waiting', grab: { title: choice.title, seeders: choice.seeders ?? 0, at: this.now() } });
    if (cur.kind === 'movie' && cur.movieId) this.request('movie', [cur.movieId]);
    else if (cur.pack && cur.seriesId) this.request('series', [cur.seriesId]);
    else this.request('episode', cur.episodeIds ?? []);
    try {
      await engine.post('/release', { guid: choice.guid, indexerId: choice.indexerId }, 60_000);
      this.log(`No-source downloads: took another version (${choice.seeders ?? 0} seeders) in place of ${cur.olds.length} stuck download(s); the old one goes once the new one moves`);
    } catch (err) {
      // An answer from the engine is a refusal; our own time limit is not (the engine usually grabs all the same).
      if (err instanceof HttpError) return this.finish(cur, 'grabRefused');
    }
  }

  /**
   * Picked by hand: added by CineHarbor itself (its own categories: a private site's pick, a pack), a hand pick noted for the
   * item when the torrent was added, or the engine's history saying the grab came from an interactive search. Null:
   * the history could not be read (and nothing else said yes) — then nothing is done this round.
   */
  private async handPicked(job: Job, rows: Row[], recs: QueueRec[], e: Engines): Promise<boolean | null> {
    if (rows.some((t) => (t.category ?? '').startsWith('cineharbor-'))) return true;
    const ours = new Set(this.read().ours);
    if (job.olds.every((h) => ours.has(h))) return false;
    for (const t of rows) if (handPickNoted(this.state, t, recs)) return true;
    for (const t of rows) {
      if (ours.has(t.hash.toLowerCase())) continue;
      const h = await this.engine(e, job.kind)
        .get<{ records?: HistoryRec[] }>(`/history?downloadId=${t.hash.toUpperCase()}&pageSize=50`, 60_000)
        .catch(() => null);
      if (!Array.isArray(h?.records)) return null;
      if (h!.records!.some((r) => r.eventType === 'grabbed' && /interactive|push/i.test(r.data?.releaseSource ?? ''))) return true;
    }
    return false;
  }

  private async waiting(job: Job, e: Engines) {
    const recs = await this.queue(e, job.kind);
    if (!recs) {
      if (this.now() - job.phaseAt > RULE.grabMs) return this.finish(job, 'notGrabbed');
      return;
    }
    const list = (await e.qbit.torrents().catch(() => null)) as unknown as Row[] | null;
    if (!list?.length) return;
    const wants = (r: QueueRec) => (job.kind === 'movie' ? r.movieId === job.movieId : r.episodeId != null && (job.episodeIds ?? []).includes(r.episodeId));
    // Only a torrent that came after our grab is ours: another download of the same item already in the queue (a
    // version the owner picked by hand, a pack) would otherwise be taken for the new one — watched, and removed with
    // a blocklist after a day — and its "moving" would let the old one go for nothing.
    const since = (job.grab?.at ?? job.phaseAt) - 2 * 60_000;
    const after = (r: QueueRec) => {
      const t = list.find((x) => x.hash.toLowerCase() === r.downloadId!.toLowerCase());
      return !!t && (t.added_on ?? 0) * 1000 >= since;
    };
    const rec = recs.find((r) => r.downloadId && !job.olds.includes(r.downloadId.toLowerCase()) && wants(r) && after(r));
    if (!rec) {
      if (this.now() - job.phaseAt > RULE.grabMs) return this.finish(job, 'notGrabbed');
      return;
    }
    const h = rec.downloadId!.toLowerCase();
    const t = list.find((x) => x.hash.toLowerCase() === h);
    // Ours: never taken for a hand pick, and kept let through "finish started only" (one owner: newonly's own allow).
    this.write((s) => ({ ...s, ours: [...new Set([...s.ours, h])].slice(-300) }));
    this.save(job, { phase: 'trying', newHash: h, newBase: t ? t.progress * sizeOf(t) : 0 });
    void this.allow(h).catch(() => {});
  }

  private async trying(job: Job, e: Engines) {
    const list = (await e.qbit.torrents().catch(() => null)) as unknown as Row[] | null;
    if (!list?.length) return;
    const t = list.find((x) => x.hash.toLowerCase() === job.newHash);
    const size = t ? sizeOf(t) : 0;
    const gained = t ? t.progress * size - (job.newBase ?? 0) : 0;
    const moving = !!t && (t.progress >= 1 || (gained > 0 && gained >= Math.min(RULE.movedBytes, RULE.movedShare * size)));
    if (moving) {
      const cur = this.save(job, { phase: 'removing' });
      return this.removing(cur, e);
    }
    if (this.now() - job.phaseAt <= RULE.moveMs) return;
    // A day and it did not move: the new version goes too, unless it is a private site's torrent (or could not be told).
    if (!t) return this.finish(job, 'newDidNotMoveKept');
    const own = await fromSite(e.qbit, t);
    if (own !== false) return this.finish(job, 'newDidNotMoveKept');
    const recs = await this.queue(e, job.kind);
    if (!recs) return;
    // Asked again right before the delete (rule 3): a pause or a hold that began during the questions; the next round
    // looks again.
    if (this.paused() || this.stack.holds().length) return;
    const rec = recs.find((r) => r.downloadId?.toLowerCase() === job.newHash);
    if (rec) {
      // Written down first (rule 1): blocklisted only because nobody shared it, it comes off the list after a week.
      this.noteBlocked(job.kind, job.newHash!, recs, 'newDidNotMove');
      await this.engine(e, job.kind).delete(`/queue/${rec.id}?removeFromClient=true&blocklist=true&skipRedownload=true`);
    }
    return this.finish(job, 'newDidNotMove');
  }

  /**
   * The new version moves: each old one goes — not a private site's one (whatever its state), not one that moved again
   * meanwhile, and only when its trackers say it is not a private site's right now (could not tell: kept). Read fresh first.
   */
  private async removing(job: Job, e: Engines) {
    const list = (await e.qbit.torrents().catch(() => null)) as unknown as Row[] | null;
    if (!list?.length) return;
    const recs = await this.queue(e, job.kind);
    if (!recs) return;
    let removed = 0;
    let kept = 0;
    for (const h of job.olds) {
      const t = list.find((x) => x.hash.toLowerCase() === h);
      if (!t || t.progress >= 1) continue;
      if (siteOlds(job).includes(h) || t.progress >= (job.base[h] ?? 0) + RULE.gain) {
        kept++;
        continue;
      }
      if ((await fromSite(e.qbit, t)) !== false) {
        kept++;
        continue;
      }
      // Asked again right before the delete (rule 3): a pause or a hold that began during the questions.
      if (this.paused() || this.stack.holds().length) return;
      const rec = recs.find((r) => r.downloadId?.toLowerCase() === h);
      if (rec) {
        // Written down first (rule 1): blocklisted only because nobody shared it, it comes off the list after a week.
        this.noteBlocked(job.kind, h, recs, 'replaced');
        await this.engine(e, job.kind).delete(`/queue/${rec.id}?removeFromClient=true&blocklist=true&skipRedownload=true`);
      } else await e.qbit.deleteTorrents([t.hash], true);
      removed++;
    }
    if (kept) this.log(`No-source downloads: ${kept} old download(s) kept beside the new version (${sitesLabel()}, could not tell, or moving again)`);
    return this.finish(job, removed ? 'replaced' : 'addedKept', { seeders: job.grab?.seeders });
  }

  /** The record of a blocklisting this machine is about to make (one per engine and torrent: a second one replaces it). */
  private noteBlocked(kind: 'tv' | 'movie', hash: string, recs: QueueRec[], why: Blocked['why']) {
    const mine = recs.filter((r) => r.downloadId?.toLowerCase() === hash);
    const title = mine.find((r) => r.title)?.title;
    const ids: Partial<Blocked> =
      kind === 'movie'
        ? { movieId: mine.find((r) => r.movieId)?.movieId }
        : { seriesId: mine.find((r) => r.seriesId)?.seriesId, episodeIds: [...new Set(mine.map((r) => r.episodeId).filter((x): x is number => x != null))] };
    const b: Blocked = { kind, hash, ...(title ? { title } : {}), ...ids, at: this.now(), why };
    this.write((s) => ({ ...s, blocked: [...(s.blocked ?? []).filter((x) => !(x.kind === kind && x.hash === hash)), b].slice(-500) }));
  }

  private endBlocked(b: Blocked, outcome: Unblocked['outcome']) {
    const now = this.now();
    this.write((s) => ({
      ...s,
      blocked: (s.blocked ?? []).filter((x) => !(x.kind === b.kind && x.hash === b.hash && x.at === b.at)),
      unblocked: [...(s.unblocked ?? []), { at: now, kind: b.kind, outcome }].slice(-100),
    }));
  }

  /**
   * The engine's whole blocklist, page by page. Null: it did not answer, or answered nothing at all (rule 6: an empty
   * answer is not "not there"). `complete`: every entry was read (a list longer than the pages read is not).
   */
  private async blocklist(e: Engines, kind: 'tv' | 'movie'): Promise<{ entries: BlockEntry[]; complete: boolean } | null> {
    const entries: BlockEntry[] = [];
    for (let page = 1; page <= RULE.blockPages; page++) {
      const got = await this.engine(e, kind)
        .get<{ totalRecords?: number; records?: BlockEntry[] }>(`/blocklist?page=${page}&pageSize=${RULE.blockPage}&sortKey=date&sortDirection=descending`, 60_000)
        .catch(() => null);
      if (!Array.isArray(got?.records)) return null;
      entries.push(...got!.records!);
      const total = got!.totalRecords ?? 0;
      if (got!.records!.length < RULE.blockPage || entries.length >= total) {
        if (!entries.length) return null;
        return { entries, complete: true };
      }
    }
    return { entries, complete: false };
  }

  /**
   * The releases this machine blocklisted for no source a week ago or more come off the engines' blocklists (the owner,
   * Nov 26: nobody shared them then, which is no fault of the release). Only an entry `blockEntryFor` matches to a
   * record is ever removed: an entry blocklisted for a real fault (a bad file, a wrong language, a failed import, the
   * owner's own) has no record and stays. Nothing is grabbed: the release is only a candidate again for the next search.
   */
  private async unblock(e: Engines) {
    const now = this.now();
    // Nothing waits for ever (rule 7): a record not matched in 30 days goes, with a line.
    for (const b of (this.read().blocked ?? []).filter((x) => now - x.at > RULE.unblockGiveUpMs)) {
      this.endBlocked(b, 'expired');
      this.log(`No-source downloads: a ${b.kind === 'movie' ? 'film' : 'show'} release blocklisted for no source (${short(b.hash)}) was not found on the blocklist in 30 days; no longer looked for`);
    }
    const s = this.read();
    const due = (s.blocked ?? []).filter((b) => now - b.at >= RULE.unblockAfterMs);
    if (!due.length || now - (s.lastUnblock ?? 0) < RULE.unblockEveryMs) return;
    let answered = true;
    for (const kind of ['tv', 'movie'] as const) {
      if (!due.some((b) => b.kind === kind)) continue;
      const list = await this.blocklist(e, kind);
      if (!list) {
        // Told nothing: every record stays, and the next round asks again.
        answered = false;
        this.log(`No-source downloads: the ${kind === 'movie' ? "films'" : "shows'"} blocklist did not answer (or answered empty); asked again at the next round`);
        continue;
      }
      for (const b of due.filter((x) => x.kind === kind)) {
        // Read again (rule 3): another round or a restart may have ended it.
        if (!(this.read().blocked ?? []).some((x) => x.kind === b.kind && x.hash === b.hash && x.at === b.at)) continue;
        const entry = blockEntryFor(b, list.entries);
        if (!entry) {
          // Not on a list read to its end: the owner took it off, or it was cleared. On a list not read to its end: not known.
          if (list.complete) this.endBlocked(b, 'notOnList');
          continue;
        }
        if (this.stack.holds().length) return;
        try {
          await this.engine(e, kind).delete(`/blocklist/${entry.id}`);
        } catch (err) {
          if (err instanceof HttpError && err.status === 404) {
            this.endBlocked(b, 'notOnList');
            continue;
          }
          answered = false;
          this.log(`No-source downloads: a blocklist entry (${short(b.hash)}) could not be taken off (${err instanceof Error ? err.message : String(err)}); tried again at the next round`);
          continue;
        }
        this.endBlocked(b, 'takenOff');
        this.log(`No-source downloads: a ${kind === 'movie' ? 'film' : 'show'} release blocklisted ${Math.round((now - b.at) / DAY)} days ago for no source (${short(b.hash)}) was taken off the blocklist; a later search may take it again`);
      }
    }
    if (answered) this.write((cur) => ({ ...cur, lastUnblock: now }));
  }

  start(everyMs = 10 * 60_000, firstMs = 3 * 60_000) {
    const first = setTimeout(() => void this.tick().catch(() => {}), firstMs);
    const id = setInterval(() => void this.tick().catch(() => {}), everyMs);
    first.unref?.();
    id.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }
}

function newJob(by: 'auto' | 'owner', kind: 'tv' | 'movie', olds: string[], base: Record<string, number>, now: number): Job {
  return { id: `${now.toString(36)}-${olds[0]?.slice(0, 8)}`, by, kind, olds, base, phase: 'search', at: now, phaseAt: now, tries: 0 };
}
function idsOf(kind: 'tv' | 'movie', recs: QueueRec[]): Partial<Job> {
  if (kind === 'movie') return { movieId: recs.find((r) => r.movieId)?.movieId };
  const episodeIds = [...new Set(recs.map((r) => r.episodeId).filter((x): x is number => x != null))];
  const seriesId = recs.find((r) => r.seriesId)?.seriesId;
  // Several episodes in one torrent: a pack, searched for as its season's pack.
  if (episodeIds.length > 1) return { seriesId, episodeIds, pack: true, season: recs[0].episode?.seasonNumber ?? recs[0].seasonNumber };
  return { seriesId, episodeIds };
}
function itemKey(kind: 'tv' | 'movie', recs: QueueRec[]): string {
  return kind === 'movie' ? `movie:${recs.find((r) => r.movieId)?.movieId}` : `ep:${[...new Set(recs.map((r) => r.episodeId).filter((x) => x != null))].sort().join(',')}`;
}
