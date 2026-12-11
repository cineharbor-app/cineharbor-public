/**
 * A count of AV1 downloads the engines took. It only counts: nothing here writes to an engine, removes, replaces,
 * searches or blocks anything.
 *
 * Why: a TV of the home may not play AV1 as it is (tv/av1lesson.ts). Whether it is worth building something that
 * swaps an AV1 download for another version depends on numbers from this Mac: how many AV1 downloads arrive, from
 * where, who chose them, and how far along they are when Core first hears of them.
 *
 * Every 5 minutes, one round at a time: one read of each engine's history of grabs since the last good read (20 s
 * at most). A read that failed, or is not a list, says nothing: its time does not move and it is asked again next
 * round. Only when a new AV1 grab is seen, the downloads' list is read once, for how far along it is.
 *
 * Stored `av1.grabs` (ONE owner: this file): `{ seen: { shows, films }, readAt, list }` — the time each engine's
 * history was read up to, when both were last read, and the last 200 grabs as kinds only:
 * `{ at, kind: 'film' | 'show', site: <a private site's> | 'public', byHand, early, how? }` (the private one is
 * `names().av1Site`, the literal stored since before the split). No title, no file name, no id.
 * After a restart the stored times carry on; a grab from the last seconds before it may be counted twice.
 */
import { names, siteIndexer, sitesLabel } from '../sites/index.ts';
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { isAv1 } from './av1name.ts';
import { keepAv1 } from '../tv/av1lesson.ts';

export type Av1Grab = {
  at: number;
  kind: 'film' | 'show';
  /** `names().av1Site` for a private site's (sites/index.ts), or 'public'. */
  site: string;
  /** The owner picked a version of this title by hand in the 48 hours before (`downloads.pickedByHand`). */
  byHand: boolean;
  /** Under 10 % when first seen; null: the downloads' list could not be read, or does not list it. */
  early: boolean | null;
  /** How the grab came about, when the engine's history says: one of a few fixed words (`HOW`), never the engine's own text. */
  how?: string;
};
/** `notReadyAt`: when a round last found the engines not ready (or got no word of them): it ran, and had nothing to read. */
type Stored = { seen?: { shows?: string; films?: string }; readAt?: number; notReadyAt?: number; list?: Av1Grab[] };
type Rec = { date?: string; sourceTitle?: string; downloadId?: string; movieId?: number; seriesId?: number; episodeId?: number; data?: { indexer?: string; releaseSource?: unknown } };
type Engines = Pick<ReturnType<StackManager['engines']>, 'sonarr' | 'radarr' | 'qbit'>;

const KEY = 'av1.grabs';
/** The engines' words for how a grab came about, as the words kept. Anything else is "other". */
const HOW: Record<string, string> = { rss: 'feed', search: 'search', userinvokedsearch: 'search asked for', interactivesearch: 'picked from a list', releasepush: 'pushed', unknown: 'not said' };
export const AV1_GRABS_KEPT = 200;
const READ_LIMIT_MS = 20_000;
/** The reads overlap by this much, so that a grab written while the last read was out is not missed. */
const OVERLAP_MS = 5_000;

/** Downloads already counted by this run of Core (the overlap would count them again). */
const counted = new Set<string>();
export const forgetAv1Counted = () => counted.clear();

/**
 * One round of the count. Returns how many new AV1 grabs were counted, or null when no engine's history could be
 * read.
 */
export async function countAv1Grabs(e: Engines, state: StateStore, log: (m: string) => void = () => {}, now: () => number = Date.now): Promise<number | null> {
  const started = now();
  const before = state.get<Stored>(KEY) ?? {};
  // The first look ever starts from now: what was taken before is not counted.
  const since = { shows: before.seen?.shows ?? new Date(started).toISOString(), films: before.seen?.films ?? new Date(started).toISOString() };
  const read = async (c: Engines['sonarr'], from: string): Promise<Rec[] | null> => {
    const recs = await c.get<Rec[]>(`/history/since?date=${encodeURIComponent(from)}&eventType=grabbed`, READ_LIMIT_MS).catch(() => null);
    // An answer that is not a list is not an empty one.
    return Array.isArray(recs) ? recs : null;
  };
  const [shows, films] = await Promise.all([read(e.sonarr, since.shows), read(e.radarr, since.films)]);
  if (!shows && !films) return null;
  const picked = (state.get<{ kind: string; id: number; at: number }[]>('downloads.pickedByHand') ?? []).filter((p) => started - p.at < 48 * 3_600_000);
  const fresh: { rec: Rec; kind: 'film' | 'show' }[] = [];
  for (const [recs, kind] of [[shows, 'show'], [films, 'film']] as const) {
    for (const rec of recs ?? []) {
      // A season pack is one download but one record per episode: counted once.
      if (!rec.downloadId || !isAv1(rec.sourceTitle ?? '') || counted.has(rec.downloadId)) continue;
      counted.add(rec.downloadId);
      fresh.push({ rec, kind });
    }
  }
  if (counted.size > 2000) counted.clear();
  // How far along each is: asked only when there is something to ask about. Could not be read: not known.
  const torrents = fresh.length ? await (e.qbit.torrents() as unknown as Promise<{ hash: string; progress: number }[]>).catch(() => null) : null;
  const progress = new Map((Array.isArray(torrents) ? torrents : []).map((t) => [String(t.hash).toLowerCase(), t.progress]));
  const added: Av1Grab[] = fresh.map(({ rec, kind }) => {
    const p = progress.get(rec.downloadId!.toLowerCase());
    const said = rec.data?.releaseSource;
    const how = said == null || said === '' ? '' : ((typeof said === 'string' ? HOW[said.toLowerCase()] : undefined) ?? 'other');
    return {
      at: rec.date && Number.isFinite(Date.parse(rec.date)) ? Date.parse(rec.date) : started,
      kind,
      site: siteIndexer(rec.data?.indexer ?? '') ? names().av1Site : 'public',
      byHand: picked.some((x) => (kind === 'film' ? x.kind === 'movie' && x.id === rec.movieId : (x.kind === 'episode' && x.id === rec.episodeId) || (x.kind === 'series' && x.id === rec.seriesId))),
      early: typeof p === 'number' ? p < 0.1 : null,
      ...(how ? { how } : {}),
    };
  });
  // Saved on what is stored now (rule 3: the reads took time; this file is the only writer, so it is its own).
  const cur = state.get<Stored>(KEY) ?? {};
  const upTo = new Date(started - OVERLAP_MS).toISOString();
  state.set(KEY, {
    seen: { shows: shows ? upTo : (cur.seen?.shows ?? since.shows), films: films ? upTo : (cur.seen?.films ?? since.films) },
    readAt: shows && films ? started : cur.readAt,
    ...(cur.notReadyAt ? { notReadyAt: cur.notReadyAt } : {}),
    list: [...(cur.list ?? []), ...added].slice(-AV1_GRABS_KEPT),
  } satisfies Stored);
  for (const g of added) {
    log(`AV1 downloads: counted one more (${g.kind === 'film' ? 'a film' : 'episodes of a show'}, ${g.site === names().av1Site ? `from ${sitesLabel()}` : 'from a public site'}, ${g.byHand ? 'picked by hand' : 'taken by itself'}, ${g.early == null ? 'progress not known' : g.early ? 'under 10 % when first seen' : '10 % or more when first seen'}). Nothing was changed.`);
  }
  return added.length;
}

/** The figures of the last 30 days, for State now and the report. */
export function av1GrabSummary(state: { get: <T>(key: string) => T | null }, now = Date.now()) {
  const s = state.get<Stored>(KEY) ?? {};
  const list = (Array.isArray(s.list) ? s.list : []).filter((g) => now - g.at < 30 * 86_400_000);
  const auto = list.filter((g) => !g.byHand);
  const how: Record<string, number> = {};
  for (const g of list) if (g.how) how[g.how] = (how[g.how] ?? 0) + 1;
  return {
    readAt: s.readAt ?? null,
    notReadyAt: s.notReadyAt ?? null,
    all: list.length,
    byHand: list.length - auto.length,
    auto: auto.length,
    private: auto.filter((g) => g.site === names().av1Site).length,
    publicFilms: auto.filter((g) => g.site === 'public' && g.kind === 'film').length,
    publicFilmsEarly: auto.filter((g) => g.site === 'public' && g.kind === 'film' && g.early === true).length,
    publicShows: auto.filter((g) => g.site === 'public' && g.kind === 'show').length,
    notKnown: auto.filter((g) => g.early == null).length,
    how,
  };
}

export function startAv1Count(stack: StackManager, settings: SettingsStore, state: StateStore, log: (m: string) => void, { everyMs = 5 * 60_000, firstDelayMs = 3 * 60_000, statusLimitMs = 30_000 } = {}) {
  let running = false;
  const run = async () => {
    // The lessons' housekeeping first (it asks nobody anything), whatever the engines do.
    keepAv1(state, Date.now(), log);
    if (running || !settings.get().setupComplete) return;
    running = true;
    try {
      // Docker can take minutes to say how the engines are: half a minute at most, then the next round asks again.
      const asked = stack.status();
      asked.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const status = await Promise.race([asked, new Promise<null>((r) => (timer = setTimeout(() => r(null), statusLimitMs)))]).finally(() => clearTimeout(timer));
      if (status?.phase !== 'ready') {
        // Noted, so that State now can tell "the count ran and had nothing to read" from "the count is not running".
        state.set(KEY, { ...(state.get<Stored>(KEY) ?? {}), notReadyAt: Date.now() } satisfies Stored);
        return;
      }
      await countAv1Grabs(stack.engines(), state, log);
    } finally {
      running = false;
    }
  };
  const tick = () => void run().catch((err) => log(`AV1 downloads: the count failed (${err instanceof Error ? err.message : err})`));
  const first = setTimeout(tick, firstDelayMs);
  const timer = setInterval(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
