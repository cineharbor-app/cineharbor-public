/**
 * "Recently watched": everything opened in Plex, newest first — finished or not — linked to the movie
 * and show pages here. Three sources, merged per title:
 *  - our own log of what was playing (checked every minute, on any device, and every 5 s for two minutes
 *    after a viewing is started from CineHarbor);
 *  - Plex's "continue watching" (started and stopped part way);
 *  - Plex's history (watched to the end).
 */
import { selfTestTitle } from '../tv/selftest.ts';
import type { PlexClient } from './plex.ts';
import type { Engines } from '../engines/provision.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { HttpError } from '../engines/http.ts';
import { displayName, type TvRecord } from '../tv/records.ts';

export interface WatchedItem {
  /** Plex item key (for "continue on TV"). */
  key: string;
  at: string;
  kind: 'movie' | 'episode';
  title: string;
  /** Episodes: "S01E02 · Title". */
  episode: string | null;
  device: string | null;
  /** 0–100 while in progress; null when unknown. */
  progress: number | null;
  finished: boolean;
  /**
   * Where Plex says it was stopped (ms), for the watch button's "Continue from 41:15": two minutes or more and not in
   * the credits, the rule of a play on a TV; null otherwise (finished, just opened, or not known).
   */
  offsetMs: number | null;
  /** Playing right now, on this device/TV. */
  playingOn: string | null;
  /** This app's page for it, when it is in the library. */
  href: string | null;
  thumb: string | null;
}

type M = {
  ratingKey?: string;
  grandparentKey?: string;
  grandparentRatingKey?: string;
  title?: string;
  grandparentTitle?: string;
  parentIndex?: number;
  index?: number;
  type?: string;
  viewedAt?: number;
  lastViewedAt?: number;
  viewOffset?: number;
  viewCount?: number;
  duration?: number;
  deviceID?: number;
  thumb?: string;
  grandparentThumb?: string;
  Player?: { title?: string; product?: string; machineIdentifier?: string };
};

/** One entry of our own play log (state "watch.log"). */
export interface LoggedPlay {
  key: string;
  showKey?: string;
  kind: 'movie' | 'episode';
  title: string;
  episode: string | null;
  device: string | null;
  /** Plex's id of the player (its machine identifier): the device line names it as CineHarbor knows it. */
  player?: string;
  thumb: string | null;
  at: number;
  progress: number | null;
  /** Where it was at this look, by the watch button's rule (`usableOffset`); absent in entries from before 0.9.318. */
  offsetMs?: number | null;
}

const LOG = 'watch.log';
const episodeLabel = (m: M) => `S${String(m.parentIndex ?? 0).padStart(2, '0')}E${String(m.index ?? 0).padStart(2, '0')}${m.title ? ` · ${m.title}` : ''}`;
const pct = (m: M) => (m.viewOffset && m.duration ? Math.min(100, Math.round((m.viewOffset / m.duration) * 100)) : null);
const showKeyOf = (m: M) => m.grandparentRatingKey ?? m.grandparentKey?.split('/').pop();
/**
 * A position the watch button offers ("Continue from 41:15"): two minutes or more and not in the credits, the rule of
 * a play on a TV; null otherwise.
 */
const usableOffset = (m: M) => (m.viewOffset && m.viewOffset >= 120_000 && !(m.duration && m.viewOffset > m.duration * 0.95) ? m.viewOffset : null);

/** Names a Plex player by its id as CineHarbor knows it; null: CineHarbor does not know it (Plex's own name stays). */
type PlayerNamer = (clientId: string | null | undefined) => Promise<string | null>;

/**
 * The name the owner knows for a Plex player, found by Plex's id of it, never by Plex's name (Plex names an LG TV's
 * player by its model number, and Core's own reports "CineHarbor (Google Cast)"): an LG TV by its record (the name the
 * Watch sheet and the mini player show), Core's own report for a TV it follows by that TV, a play Core sent by Google
 * Cast or AirPlay by the device it went to, a player renamed in the TVs card by that name.
 */
function playerNamer(state?: Pick<StateStore, 'get'>): PlayerNamer {
  const tvs = state?.get<TvRecord[]>('tvs') ?? [];
  const names = state?.get<Record<string, string>>('tv.playerNames') ?? {};
  return async (clientId) => {
    if (!clientId) return null;
    // Core's own report for an LG TV whose Plex does not report itself (tv/relay.ts).
    const id = clientId.startsWith('cineharbor-tv-') ? clientId.slice('cineharbor-tv-'.length) : clientId;
    const tv = tvs.find((t) => t.playerId === id);
    if (tv) return displayName(tv);
    if (names[id]) return names[id];
    const { directPlayerName } = await import('../tv/directnow.ts');
    return directPlayerName(clientId);
  };
}

/** Records what is playing right now (any device). Called every minute. */
export async function logPlaying(plex: PlexClient, state: StateStore): Promise<number> {
  const r = await plex.raw<{ MediaContainer: { Metadata?: M[] } }>('/status/sessions');
  const now = Date.now();
  const list = state.get<LoggedPlay[]>(LOG) ?? [];
  let n = 0;
  // The self-test's film while it runs (tv/selftest.ts): a test is nobody watching, never in Recently watched.
  const testing = selfTestTitle((k) => state.get(k), now);
  for (const m of r.MediaContainer.Metadata ?? []) {
    if (!m.ratingKey || (m.type !== 'movie' && m.type !== 'episode')) continue;
    if (m.ratingKey === testing) continue;
    const ep = m.type === 'episode';
    const entry: LoggedPlay = {
      key: m.ratingKey,
      showKey: ep ? showKeyOf(m) : undefined,
      kind: ep ? 'episode' : 'movie',
      title: (ep ? m.grandparentTitle : m.title) ?? '?',
      episode: ep ? episodeLabel(m) : null,
      device: m.Player?.title ?? m.Player?.product ?? null,
      ...(m.Player?.machineIdentifier ? { player: m.Player.machineIdentifier } : {}),
      thumb: (ep ? (m.grandparentThumb ?? m.thumb) : m.thumb) ?? null,
      at: now,
      progress: pct(m),
      offsetMs: usableOffset(m),
    };
    const i = list.findIndex((x) => x.key === entry.key);
    if (i >= 0) list.splice(i, 1);
    list.unshift(entry);
    n++;
  }
  if (n) state.set(LOG, list.slice(0, 300));
  return n;
}

/**
 * After a viewing is started from CineHarbor ("Watch in Plex", "Watch on TV"): a look every 5 s for the next
 * two minutes, so a viewing shorter than the gap between two minute looks is still seen playing.
 */
const BURST_EVERY_MS = 5_000;
const BURST_LOOKS = 24;
/** The running logger's way to start (or lengthen) its burst; null while no logger runs. */
let burstOf: (() => void) | null = null;

export function startPlayLogger(plexOf: () => PlexClient | null, state: StateStore, intervalMs = 60_000) {
  // No guard against two looks at once: each look writes the log in one step after its only await,
  // and Plex calls end within their own limit.
  const tick = () => {
    const p = plexOf();
    if (p) void logPlaying(p, state).catch(() => {});
  };
  const id = setInterval(tick, intervalMs);
  const first = setTimeout(tick, 20_000);
  // One burst at most: a second start only gives the running one its two minutes again.
  let burst: ReturnType<typeof setInterval> | null = null;
  let left = 0;
  const endBurst = () => {
    if (burst) clearInterval(burst);
    burst = null;
    left = 0;
  };
  const soon = () => {
    left = BURST_LOOKS;
    if (burst) return;
    burst = setInterval(() => {
      tick();
      if (--left <= 0) endBurst();
    }, BURST_EVERY_MS);
    // It ends by itself; it must not keep the process alive meanwhile.
    burst.unref?.();
  };
  burstOf = soon;
  return () => {
    clearInterval(id);
    clearTimeout(first);
    endBurst();
    if (burstOf === soon) burstOf = null;
  };
}

/**
 * A viewing was just started from CineHarbor: look at what is playing every 5 s for two minutes. Nothing
 * is written on the tap itself: the list goes on saying only what Plex really played.
 */
export function lookSoon(): void {
  burstOf?.();
}

// Plex item → external ids: they never change, so they are kept for the app's lifetime.
const guidCache = new Map<string, string[]>();
/** The engines' titles by Plex's spelling of their ids; `moviesRead` / `showsRead`: that engine answered. */
type Library = { at: number; movies: Map<string, number>; shows: Map<string, number>; moviesRead: boolean; showsRead: boolean };
let libCache: Library | null = null;
/** Counts the drops of `libCache`: a read that began before a drop must not put back what it read. */
let libDrops = 0;

/**
 * Forgets what the list remembers of the engines' library: called once a title left it, so the next list
 * knows that at once (its row no longer links to a page that is gone) and not five minutes later.
 */
export function forgetLibrary(): void {
  libCache = null;
  libDrops++;
}

/** The read of the engines' library on its way, and the count of drops it began after (see `library`). */
let libReading: { drops: number; read: Promise<Library> } | null = null;

/** How long a read of the engines' library is good for. */
const LIBRARY_MS = 5 * 60_000;
/**
 * A read in which an engine did not answer is kept for half a minute only: long enough that an engine that is
 * down is not asked again at every look of the mini player (every few seconds), short enough that the links come
 * back soon after it answers again (they used to stay away for the whole five minutes).
 */
const FAILED_READ_MS = 30_000;

/**
 * The engines' library, read at most once at a time. `waitOnFailed` false (Recently watched): when the read kept is
 * one in which an engine did not answer and it is under five minutes old, the answer is that read at once (its rows
 * without links this time) and the new read goes on behind; so an engine that takes the connection and never
 * answers makes the page wait once, not at every look. The mini player waits (`titlePage`, within its own limit).
 */
async function library(e: Engines, waitOnFailed = true): Promise<Library> {
  const ok = !!libCache && libCache.moviesRead && libCache.showsRead;
  if (libCache && Date.now() - libCache.at < (ok ? LIBRARY_MS : FAILED_READ_MS)) return libCache;
  // Never one from before a removal: `forgetLibrary` drops it.
  const kept = !waitOnFailed && libCache && !ok && Date.now() - libCache.at < LIBRARY_MS ? libCache : null;
  // One read at a time: the mini player asks every few seconds, and the engines may take long to answer. A read
  // that began before a removal is not joined: it may still hold the removed title.
  let read: Promise<Library>;
  if (libReading && libReading.drops === libDrops) read = libReading.read;
  else {
    const mine = { drops: libDrops, read: readLibrary(e) };
    libReading = mine;
    read = mine.read;
    // Whoever waits or not, the read lets go of its place when it ends.
    void mine.read
      .finally(() => {
        if (libReading === mine) libReading = null;
      })
      .catch(() => {});
  }
  if (kept) {
    // Nobody waits for this read: its failure must not stop Core.
    read.catch(() => {});
    return kept;
  }
  return read;
}

async function readLibrary(e: Engines): Promise<Library> {
  const drops = libDrops;
  // An engine that did not answer has told nothing (it is not an empty library): said per kind.
  const [movies, shows] = await Promise.all([
    e.radarr.get<{ id: number; tmdbId?: number; imdbId?: string }[]>('/movie', 60_000).catch(() => null),
    e.sonarr.get<{ id: number; tvdbId?: number; tmdbId?: number; imdbId?: string }[]>('/series', 60_000).catch(() => null),
  ]);
  const m = new Map<string, number>();
  for (const x of movies ?? []) {
    if (x.tmdbId) m.set(`tmdb://${x.tmdbId}`, x.id);
    if (x.imdbId) m.set(`imdb://${x.imdbId}`, x.id);
  }
  const s = new Map<string, number>();
  for (const x of shows ?? []) {
    if (x.tvdbId) s.set(`tvdb://${x.tvdbId}`, x.id);
    if (x.tmdbId) s.set(`tmdb://${x.tmdbId}`, x.id);
    if (x.imdbId) s.set(`imdb://${x.imdbId}`, x.id);
  }
  const read: Library = { at: Date.now(), movies: m, shows: s, moviesRead: Array.isArray(movies), showsRead: Array.isArray(shows) };
  // A removal while the engines answered: what was read may still hold the removed title.
  if (drops === libDrops) libCache = read;
  return read;
}

async function guids(plex: PlexClient, key: string): Promise<string[]> {
  if (guidCache.has(key)) return guidCache.get(key)!;
  const r = await plex.raw<{ MediaContainer: { Metadata?: { Guid?: { id: string }[] }[] } }>(`/library/metadata/${key}?includeGuids=1`).catch(() => null);
  const ids = (r?.MediaContainer.Metadata?.[0]?.Guid ?? []).map((g) => g.id);
  if (r) guidCache.set(key, ids);
  return ids;
}

/**
 * This app's page for a title, when the engines' library holds it: the film's page, or the show's page at that
 * episode (`episode` is "S01E02 · …"). Found by the ids Plex gives for the film, or for the episode's show. The one
 * way a page is linked from what Plex played: Recently watched and the mini player.
 */
function pageIn(lib: Library, ids: string[], kind: 'movie' | 'episode', episode: string | null): string | null {
  const id = ids.map((g) => (kind === 'episode' ? lib.shows : lib.movies).get(g)).find((v) => v != null);
  if (id == null) return null;
  const se = episode?.match(/^S(\d+)E(\d+)/);
  return `/${kind === 'episode' ? 'tv' : 'movies'}/${id}${se ? `?season=${Number(se[1])}&episode=${Number(se[2])}` : ''}`;
}

/** How long the mini player's read waits for the engines' list or Plex's ids before it answers without a page. */
const PAGE_WAIT_MS = 2_000;

/**
 * The page of what plays (the mini player's `href`), or null when it is not in the library or cannot be told right
 * now (no ids from Plex, an engine that did not answer: never a link on a guess). `linkKey` is the film's Plex key,
 * or the show's for an episode. Costs no request once known: Plex's ids are kept, the engines' list is the one
 * Recently watched keeps. Never waits long: a slow engine is answered without a page this time (or with the list
 * read before, unless a removal dropped it), and its read goes on for the next time.
 */
export async function titlePage(plex: PlexClient, e: Engines, t: { kind: 'movie' | 'episode'; linkKey: string | null; episode: string | null }, waitMs = PAGE_WAIT_MS): Promise<string | null> {
  if (!t.linkKey) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((r) => {
    timer = setTimeout(() => r('late'), waitMs);
  });
  try {
    const [lib, ids] = await Promise.all([Promise.race([library(e), late]), Promise.race([guids(plex, t.linkKey), late])]);
    if (ids === 'late') return null;
    // Read after the wait: a removal meanwhile has dropped the list (rule 3). The list read before is used only
    // while it is younger than a good read is kept: an older one may name a page that is gone.
    const before = libCache && Date.now() - libCache.at < LIBRARY_MS ? libCache : null;
    const read = lib === 'late' ? before : lib;
    return read ? pageIn(read, ids, t.kind, t.episode) : null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is this title still in Plex? A movie or episode deleted (in CineHarbor or in Plex) leaves its plays in
 * Plex's history and in our log; it is no longer there (404) or waits in Plex's trash (deletedAt).
 * Titles seen present are not asked again for 10 minutes.
 */
const presentAt = new Map<string, number>();
async function gone(plex: PlexClient, key: string): Promise<boolean> {
  if (Date.now() - (presentAt.get(key) ?? 0) < 10 * 60_000) return false;
  try {
    const r = await plex.raw<{ MediaContainer: { Metadata?: { deletedAt?: number }[] } }>(`/library/metadata/${key}`);
    const m = r.MediaContainer.Metadata?.[0];
    if (!m || m.deletedAt) return true;
    presentAt.set(key, Date.now());
    return false;
  } catch (err) {
    // Only a clear "not found" counts: Plex being slow or down must not empty the list.
    return err instanceof HttpError && err.status === 404;
  }
}

/** A position the watch button may offer, with when it was read; `plex`: Plex's own (else the play log's last look). */
type Off = { ms: number; at: number; plex: boolean };
/**
 * One title as the sources say it. `doneAt`: the latest time it was watched to the end (Plex's scrobble); `off`: the
 * position to go on from. Whether it is finished is decided from both once every source is in (`finish`).
 */
type Row = Omit<WatchedItem, 'href' | 'thumb' | 'key' | 'playingOn' | 'finished' | 'offsetMs'> & {
  key: string;
  linkKey?: string;
  thumbPath: string | null;
  time: number;
  doneAt: number | null;
  off: Off | null;
  /** Plex's id of the player, when the source gives it. */
  player?: string;
  /** How that id was found: given by the source, or by the name Plex gives the player (a log entry kept no id). */
  playerBy?: 'id' | 'name';
};

/**
 * Plex's position is the item's own and wins over the play log's last look (up to a minute behind it); between two
 * of one kind, the later.
 */
const laterOff = (a: Off | null, b: Off | null) => (!a || !b ? (a ?? b) : a.plex !== b.plex ? (a.plex ? a : b) : b.at > a.at ? b : a);

/**
 * Finished or in progress. Watched to the end (a scrobble) is finished, and offers no position, though Plex may keep
 * one after the scrobble (the owner saw "Watched to the end" with "Continue from 6:59"). It is in progress again only
 * when a position was read after the scrobble by at least that position: a viewing begun from the start after the
 * end needs that long to reach it, so a position read just after the end is a leftover.
 */
function finish(r: Row): { finished: boolean; offsetMs: number | null; progress: number | null } {
  const again = !!r.off && (r.doneAt == null || r.off.at - r.doneAt >= r.off.ms);
  if (r.doneAt != null && !again) return { finished: true, offsetMs: null, progress: 100 };
  return { finished: false, offsetMs: r.off?.ms ?? null, progress: r.progress };
}

/**
 * `heard`: set to whether Plex answered any of the reads the list is made of (the history, "continue watching", the
 * libraries by last viewed). Each failed read is left out of the list, so an empty list alone cannot tell "nothing
 * watched" from "Plex did not answer" (rule 6): the page's kept answer (engines/kept.ts) asks this.
 */
/**
 * `trace`: for the report, one entry per card in the list's order: the first letters of the player id the card was
 * named by and how it was found, or "none" (never a title or a name).
 */
export async function recentlyWatched(plex: PlexClient, e: Engines, state?: StateStore, limit = 60, heard?: { plex: boolean }, trace?: string[]): Promise<WatchedItem[]> {
  // Plex may ignore the sort on its history: ask only for the last 60 days (">>=" is Plex's "after"), sort here.
  const since = Math.floor(Date.now() / 1000) - 60 * 86_400;
  const sections = (await plex.sections().catch(() => [])).filter((x) => x.type === 'movie' || x.type === 'show');
  const lastViewed = await Promise.all(
    sections.map((sec) =>
      plex
        .raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/sections/${sec.key}/all?type=${sec.type === 'movie' ? 1 : 4}&sort=lastViewedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=${limit}`)
        .catch(() => null),
    ),
  );
  const [h, cw, dev] = await Promise.all([
    plex.raw<{ MediaContainer: { Metadata?: M[] } }>(`/status/sessions/history/all?sort=viewedAt:desc&viewedAt%3E%3E=${since}&X-Plex-Container-Start=0&X-Plex-Container-Size=300`).catch(() => null),
    plex
      .raw<{ MediaContainer: { Metadata?: M[] } }>('/hubs/continueWatching/items')
      .catch(() => plex.raw<{ MediaContainer: { Metadata?: M[] } }>('/library/onDeck'))
      .catch(() => null),
    plex.raw<{ MediaContainer: { Device?: { id: number; name?: string; platform?: string; clientIdentifier?: string }[] } }>('/devices').catch(() => null),
  ]);
  if (heard) heard.plex = !!h || !!cw || lastViewed.some((x) => !!x);
  const devices = new Map((dev?.MediaContainer.Device ?? []).map((x) => [x.id, { name: x.name || x.platform || null, clientIdentifier: x.clientIdentifier }]));
  // Plex's player id by the name Plex gives the player, only when one player of its device list has that name: a
  // play-log entry written before the id was kept (0.9.317 and older) holds only that name ("LG OLED55…" for an LG
  // TV), and a TV's record cannot be told by its model ("LG Smart TV" for every LG TV). Two of one name: no guess.
  const idsByName = new Map<string, Set<string>>();
  for (const x of dev?.MediaContainer.Device ?? []) if (x.name && x.clientIdentifier) idsByName.set(x.name, (idsByName.get(x.name) ?? new Set()).add(x.clientIdentifier));
  const idByName = (name: string | null) => {
    const ids = name ? idsByName.get(name) : undefined;
    return ids?.size === 1 ? [...ids][0] : undefined;
  };
  const rows = new Map<string, Row>();
  const add = (r: Row) => {
    const old = rows.get(r.key);
    if (!old) return void rows.set(r.key, r);
    // Keep the latest time, and the most complete facts from any source.
    // The player: the newer source's, else whichever names one (the id and how it was found go together).
    const newer = r.time > old.time ? r : old;
    const who = newer.player ? newer : old.player ? old : r;
    rows.set(r.key, {
      ...(r.time > old.time ? r : old),
      time: Math.max(r.time, old.time),
      doneAt: old.doneAt == null || r.doneAt == null ? (old.doneAt ?? r.doneAt) : Math.max(old.doneAt, r.doneAt),
      off: laterOff(old.off, r.off),
      player: who.player,
      playerBy: who.playerBy,
      progress: (r.time > old.time ? r.progress : old.progress) ?? old.progress ?? r.progress,
      device: (r.time > old.time ? r.device : old.device) ?? old.device ?? r.device,
      thumbPath: old.thumbPath ?? r.thumbPath,
      linkKey: old.linkKey ?? r.linkKey,
    });
  };
  const fromPlex = (m: M, time: number, finished: boolean): Row | null => {
    if (!m.ratingKey || !time || (m.type !== 'movie' && m.type !== 'episode')) return null;
    const ep = m.type === 'episode';
    return {
      key: m.ratingKey,
      linkKey: ep ? showKeyOf(m) : m.ratingKey,
      time,
      at: '',
      kind: ep ? 'episode' : 'movie',
      title: (ep ? m.grandparentTitle : m.title) ?? '?',
      episode: ep ? episodeLabel(m) : null,
      device: m.deviceID != null ? (devices.get(m.deviceID)?.name ?? null) : null,
      ...(m.deviceID != null && devices.get(m.deviceID)?.clientIdentifier ? { player: devices.get(m.deviceID)!.clientIdentifier, playerBy: 'id' as const } : {}),
      progress: finished ? 100 : pct(m),
      doneAt: finished ? time : null,
      off: !finished && usableOffset(m) ? { ms: usableOffset(m)!, at: time, plex: true } : null,
      thumbPath: (ep ? (m.grandparentThumb ?? m.thumb) : m.thumb) ?? null,
    };
  };
  for (const m of h?.MediaContainer.Metadata ?? []) {
    const r = fromPlex(m, (m.viewedAt ?? 0) * 1000, true);
    if (r) add(r);
  }
  for (const m of cw?.MediaContainer.Metadata ?? []) {
    // "Continue watching" also lists the next unwatched episode of a show: only what was actually started.
    if (!m.viewOffset) continue;
    const r = fromPlex(m, (m.lastViewedAt ?? 0) * 1000, false);
    if (r) add(r);
  }
  // Every movie/episode by when it was last opened (finished or not): the most reliable list Plex has.
  for (const m of lastViewed.flatMap((x) => x?.MediaContainer.Metadata ?? [])) {
    if (!m.lastViewedAt) continue;
    const r = fromPlex(m, m.lastViewedAt * 1000, (m.viewCount ?? 0) > 0 && !m.viewOffset);
    if (r) add(r);
  }
  for (const p of state?.get<LoggedPlay[]>(LOG) ?? []) {
    const byName = p.player ? undefined : idByName(p.device);
    add({
      key: p.key,
      linkKey: p.kind === 'episode' ? p.showKey : p.key,
      time: p.at,
      at: '',
      kind: p.kind,
      title: p.title,
      episode: p.episode,
      device: p.device,
      ...(p.player ? { player: p.player, playerBy: 'id' as const } : byName ? { player: byName, playerBy: 'name' as const } : {}),
      progress: p.progress,
      doneAt: (p.progress ?? 0) >= 95 ? p.at : null,
      off: p.offsetMs ? { ms: p.offsetMs, at: p.at, plex: false } : null,
      thumbPath: p.thumb,
    });
  }
  // Removed by the viewer: hidden until opened again after that.
  const clearedAt = state?.get<number>('watch.clearedAt') ?? 0;
  const hidden = state?.get<Record<string, number>>('watch.hidden') ?? {};
  const candidates = [...rows.values()]
    .filter((r) => r.time > clearedAt && !(hidden[r.key] && r.time <= hidden[r.key]))
    .sort((a, b) => b.time - a.time)
    .slice(0, limit);
  // A read in which an engine did not answer is not waited for again at every look (rows without links meanwhile).
  const lib = await library(e, false);
  // Titles removed through CineHarbor with their files leave at once: Plex knows only after its next scan.
  const removed = await removedThrough(plex, state, candidates, lib);
  // Deleted titles leave the list (and our own log).
  const rest = candidates.filter((r) => !removed.byTime.has(r.key));
  const isGone = await Promise.all(rest.map((r) => gone(plex, r.key)));
  const goneKeys = new Set([...removed.byTime, ...rest.filter((_, i) => isGone[i]).map((r) => r.key)]);
  // Re-read: a look may have written the log during the awaits above. A row left out only because its title is not
  // in the library now stays in the log: the title may be listed again, and that play is real.
  if (goneKeys.size && state) state.set(LOG, (state.get<LoggedPlay[]>(LOG) ?? []).filter((x) => !goneKeys.has(x.key)));
  const sorted = candidates.filter((r) => !goneKeys.has(r.key) && !removed.notInLibrary.has(r.key));
  // Playing right now: TVs started from here (we follow them), and anything Plex itself reports.
  const playing = new Map<string, string>();
  const { nowPlayingOnTvs } = await import('../tv/tvs.ts');
  for (const [k, v] of nowPlayingOnTvs()) playing.set(k, v);
  // Plays by Google Cast and straight on an Apple TV, by the device's own name: Plex lists them as Core's reports
  // ("CineHarbor (Google Cast)"), which tell the owner nothing.
  const { directNames, liveSources } = await import('../tv/directnow.ts');
  for (const [k, v] of directNames(await liveSources())) if (!playing.has(k)) playing.set(k, v);
  const nameOf = playerNamer(state);
  const sess = await plex.raw<{ MediaContainer: { Metadata?: M[] } }>('/status/sessions').catch(() => null);
  for (const m of sess?.MediaContainer.Metadata ?? []) if (m.ratingKey && !playing.has(m.ratingKey)) playing.set(m.ratingKey, (await nameOf(m.Player?.machineIdentifier)) ?? m.Player?.title ?? m.Player?.product ?? 'Plex');
  return Promise.all(
    sorted.map(async (r, i): Promise<WatchedItem> => {
      if (trace) trace[i] = r.player ? `${r.player.slice(0, 8)} (${r.playerBy === 'name' ? 'by the name Plex gives the player' : "by Plex's id"})` : 'none';
      const ids = r.linkKey ? await guids(plex, r.linkKey) : [];
      return {
        key: r.key,
        at: new Date(r.time).toISOString(),
        kind: r.kind,
        title: r.title,
        episode: r.episode,
        // Unknown players (a phone, a computer) keep Plex's name.
        device: (await nameOf(r.player)) ?? r.device,
        ...finish(r),
        playingOn: playing.get(r.key) ?? null,
        // Episodes open the show at that episode.
        href: pageIn(lib, ids, r.kind, r.episode),
        thumb: r.thumbPath ? `/api/plex/thumb?path=${encodeURIComponent(r.thumbPath)}` : null,
      };
    }),
  );
}

type Stored = Pick<StateStore, 'get' | 'set'>;

/**
 * Titles removed through CineHarbor with their files (state `watch.removed`), newest first: what the list must
 * leave out although Plex still lists them (Plex knows only after it scanned that folder again).
 */
export interface RemovedRecord {
  kind: 'movie' | 'tv';
  /** Every id of the title, spelled as Plex spells them: `tmdb://900001`, `imdb://tt9000001`, `tvdb://900002`. */
  ids: string[];
  at: number;
}
const REMOVED = 'watch.removed';
const REMOVED_MAX = 200;
const REMOVED_DAYS = 90;

/** The ids of an engine's title, as the list matches them (`library()` spells them the same way). */
export function removedIds(t: { kind: 'movie' | 'tv'; tmdbId?: number; tvdbId?: number; imdbId?: string }): string[] {
  const ids = t.kind === 'tv' ? [t.tvdbId ? `tvdb://${t.tvdbId}` : ''] : [];
  ids.push(t.tmdbId ? `tmdb://${t.tmdbId}` : '', t.imdbId ? `imdb://${t.imdbId}` : '');
  return ids.filter(Boolean);
}

/** Writes the record of a removal: one read-change-write with no await, so two removals keep each other's. */
function rememberRemoved(state: Stored, kind: 'movie' | 'tv', ids: string[], now = Date.now()) {
  if (!ids.length) return;
  const kept = (state.get<RemovedRecord[]>(REMOVED) ?? []).filter((r) => now - r.at <= REMOVED_DAYS * 86_400_000);
  state.set(REMOVED, [{ kind, ids, at: now }, ...kept].slice(0, REMOVED_MAX));
}

/**
 * The rows the removal records take out. A row of a removed title leaves when it was played no later than the
 * removal (`byTime`: for good, its log entry too), or when the title is not in the engines' library now
 * (`notInLibrary`: a paused player left open goes on being logged with new times after the removal; left out of
 * this answer only, its log entry stays, so it shows again once the title is listed again). A library read that
 * failed says nothing (rule 6), and an empty list says nothing either (an engine starting up, a list cut short):
 * then only the time decides. A row whose ids Plex does not give now is not matched this time. With no record,
 * nothing is asked.
 */
async function removedThrough(plex: PlexClient, state: Stored | undefined, rows: Row[], lib: Library): Promise<{ byTime: Set<string>; notInLibrary: Set<string> }> {
  const records = state?.get<RemovedRecord[]>(REMOVED) ?? [];
  const out = { byTime: new Set<string>(), notInLibrary: new Set<string>() };
  if (!records.length) return out;
  await Promise.all(
    rows.map(async (r) => {
      const kind = r.kind === 'episode' ? 'tv' : 'movie';
      const mine = records.filter((x) => x.kind === kind);
      if (!mine.length || !r.linkKey) return;
      // Episodes by their show's ids.
      const ids = await guids(plex, r.linkKey);
      const at = Math.max(...mine.filter((x) => x.ids.some((id) => ids.includes(id))).map((x) => x.at), -1);
      if (at < 0) return;
      const listed = kind === 'tv' ? lib.shows : lib.movies;
      const read = (kind === 'tv' ? lib.showsRead : lib.moviesRead) && listed.size > 0;
      if (r.time <= at) out.byTime.add(r.key);
      else if (read && !ids.some((g) => listed.has(g))) out.notInLibrary.add(r.key);
    }),
  );
  return out;
}

/**
 * When a title that plays was removed through CineHarbor with its files: the newest removal record (`watch.removed`)
 * that has one of the title's ids, matched as Recently watched matches its rows (an episode by its show's ids). Null:
 * no such record, no key, or Plex did not give the ids now (never a guess: only the removal's own record counts).
 */
export async function removedAt(plex: PlexClient, state: Stored | undefined, t: { kind: 'movie' | 'episode'; linkKey: string | null }): Promise<number | null> {
  const kind = t.kind === 'episode' ? 'tv' : 'movie';
  const mine = (state?.get<RemovedRecord[]>(REMOVED) ?? []).filter((x) => x.kind === kind);
  if (!mine.length || !t.linkKey) return null;
  const ids = await guids(plex, t.linkKey);
  const at = Math.max(...mine.filter((x) => x.ids.some((id) => ids.includes(id))).map((x) => x.at), -1);
  return at < 0 ? null : at;
}

/** Whether any removal record is kept: when none is, nothing that plays is asked about. */
export const anyRemoved = (state: Stored | undefined) => (state?.get<RemovedRecord[]>(REMOVED) ?? []).length > 0;

type RemovalScan = (kind: 'movie' | 'tv', folder: string) => Promise<unknown>;
let removalScan: RemovalScan | null = null;
let removalLog: (m: string) => void = () => {};
/** Set once by the server: how Plex is asked to scan a removed title's folder (refresher.ts), and the log. */
export function setRemovalHooks(h: { scan?: RemovalScan | null; log?: (m: string) => void }): void {
  if (h.scan !== undefined) removalScan = h.scan;
  if (h.log) removalLog = h.log;
}

/**
 * A removal that kept the files: the older records of that title (same kind, an id in common) end, since its files
 * are there again and Plex plays them; a record left would take out its newer plays. One read-change-write with no
 * await.
 */
function endRemoved(state: Stored, kind: 'movie' | 'tv', ids: string[]) {
  if (!ids.length) return;
  const list = state.get<RemovedRecord[]>(REMOVED) ?? [];
  const kept = list.filter((r) => r.kind !== kind || !r.ids.some((id) => ids.includes(id)));
  if (kept.length !== list.length) state.set(REMOVED, kept);
}

/**
 * Called by every way Core takes a title out of the engines (the removal route, the clean-up, the wrong-match
 * tool), after the engine let go and its files moved. Always: the list forgets what it knew of the library.
 * When the files left the library's folder (`filesGone`): the list leaves the title out from now on, and Plex
 * is asked to scan the title's folder (`folder`), so it forgets the title too. When they stayed: the older
 * records of the title end (the row stays). Never throws and never waits: the removal is done, and none of this
 * can undo or slow it.
 */
export function titleRemoved(state: Stored | undefined, t: { kind: 'movie' | 'tv'; tmdbId?: number; tvdbId?: number; imdbId?: string; filesGone: boolean; folder: string | null }): void {
  forgetLibrary();
  if (!t.filesGone) {
    if (!state) return;
    try {
      endRemoved(state, t.kind, removedIds(t));
    } catch (err) {
      removalLog(`Recently watched: the older removal of a title whose files stayed could not be ended (${err instanceof Error ? err.message : err}); its newer plays may stay out of the list`);
    }
    return;
  }
  if (state) {
    try {
      rememberRemoved(state, t.kind, removedIds(t));
    } catch (err) {
      removalLog(`Recently watched: the removal could not be written down (${err instanceof Error ? err.message : err}); the title leaves the list once Plex notices it is gone`);
    }
  }
  if (t.folder) askRemovalScan(t.kind, t.folder);
}

/**
 * Asks Plex to scan a folder whose files left the library (through the server's owed-scans path). Not awaited:
 * Plex may take its time or not answer, and its failure must not stop Core nor reach the caller.
 */
export function askRemovalScan(kind: 'movie' | 'tv', folder: string): void {
  const scan = removalScan;
  if (!scan) return;
  void Promise.resolve()
    .then(() => scan(kind, folder))
    .catch((err) => removalLog(`Plex: the scan of ${folder} after a removal could not be asked (${err instanceof Error ? err.message : err}); it is asked again later`));
}

/** One line for the report: how many removal records are kept, and when the newest was written. */
export function removedSummary(state: Stored): string {
  const list = state.get<RemovedRecord[]>(REMOVED) ?? [];
  if (!list.length) return 'Removed through CineHarbor: none';
  const newest = new Date(Math.max(...list.map((r) => r.at))).toISOString().slice(0, 16).replace('T', ' ');
  return `Removed through CineHarbor: ${list.length} record(s), the newest ${newest} (these titles leave the list)`;
}

/** Adds a title to our play log the moment it is sent to a TV (it shows up right away). */
export async function logStarted(plex: PlexClient, state: StateStore, ratingKey: string, device: string): Promise<void> {
  if (selfTestTitle((k) => state.get(k)) === ratingKey) return;
  const r = await plex.raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${ratingKey}`);
  const m = r.MediaContainer.Metadata?.[0];
  if (!m || (m.type !== 'movie' && m.type !== 'episode')) return;
  const ep = m.type === 'episode';
  const list = (state.get<LoggedPlay[]>(LOG) ?? []).filter((x) => x.key !== ratingKey);
  list.unshift({
    key: ratingKey,
    showKey: ep ? showKeyOf(m) : undefined,
    kind: ep ? 'episode' : 'movie',
    title: (ep ? m.grandparentTitle : m.title) ?? '?',
    episode: ep ? episodeLabel(m) : null,
    device,
    thumb: (ep ? (m.grandparentThumb ?? m.thumb) : m.thumb) ?? null,
    at: Date.now(),
    progress: pct(m),
  });
  state.set(LOG, list.slice(0, 300));
}

/**
 * Hides a title from "Recently watched" — or everything (key null) — until it is opened again later.
 * Plex's own history is not touched.
 */
export function hideWatched(state: StateStore, key: string | null) {
  const now = Date.now();
  if (key === null) {
    state.set('watch.clearedAt', now);
    state.set(LOG, []);
    state.set('watch.hidden', {});
    return;
  }
  if (!key) return;
  const hidden = state.get<Record<string, number>>('watch.hidden') ?? {};
  // Keep the list small: entries older than 90 days no longer matter.
  for (const [k, at] of Object.entries(hidden)) if (now - at > 90 * 86_400_000) delete hidden[k];
  state.set('watch.hidden', { ...hidden, [key]: now });
  state.set(LOG, (state.get<LoggedPlay[]>(LOG) ?? []).filter((x) => x.key !== key));
}
